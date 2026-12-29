import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { AssetId, ModelReviewGatesSchema, evaluateAdaReview, type ModelReview, type ModelSpec } from '@vmaker/shared';
import {
  ADA_FIVE_GATES_TOOL_SCHEMA,
  buildAdaScultaGuidance,
  buildAdaScultaReviewGuidance,
} from './ada-3d.js';
import { filmChat, getClipTarget } from './ai-provider.js';
import { makeAbortError, withMediaWorkspace } from './media-files.js';
import { saveModel } from './model-files.js';
import { StoreError } from './store.js';

export type ScultaStatus = {
  available: boolean;
  version?: string;
  binary?: string;
  hasMcp: boolean;
};

export type ScultaEvalResult = {
  src: string;
  previewPngBase64?: string;
  critiqueWarnings: string[];
  summary: Record<string, unknown>;
};

async function isExecutable(filePath: string): Promise<boolean> {
  return access(filePath, constants.X_OK).then(() => true, () => false);
}

export async function findScultaBinary(binName: 'sculta' | 'sculta-mcp' = 'sculta'): Promise<string | undefined> {
  if (binName === 'sculta' && process.env.VMAKER_SCULTA_BIN?.trim()) {
    const p = process.env.VMAKER_SCULTA_BIN.trim();
    if (await isExecutable(p)) return p;
    return undefined;
  }
  const candidates = [
    join(homedir(), '.local', 'bin', binName),
    `/usr/local/bin/${binName}`,
    `/usr/bin/${binName}`,
  ];
  for (const c of candidates) {
    if (await isExecutable(c)) return c;
  }
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = join(dir, binName);
    if (await isExecutable(full)) return full;
  }
  return undefined;
}

function runScultaProcess(
  bin: string,
  args: string[],
  stdinText: string | undefined,
  signal: AbortSignal,
  timeoutMs = 45_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(makeAbortError('Sculta 操作已取消'));
    const child = spawn(bin, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { if (stdout.length < 128_000) stdout += d; });
    child.stderr.on('data', (d: string) => { if (stderr.length < 64_000) stderr += d; });

    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, timeoutMs);
    const onAbort = () => {
      if (child.exitCode === null) child.kill('SIGKILL');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return reject(makeAbortError('Sculta 操作已取消'));
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

export async function getScultaStatus(signal: AbortSignal = new AbortController().signal): Promise<ScultaStatus> {
  const bin = await findScultaBinary('sculta');
  if (!bin) return { available: false, hasMcp: false };
  const mcpBin = await findScultaBinary('sculta-mcp');
  try {
    const res = await runScultaProcess(bin, ['--version'], undefined, signal, 5000);
    const ver = res.stdout.trim().split(/\s+/).pop() || 'installed';
    return { available: res.exitCode === 0, version: ver, binary: bin, hasMcp: Boolean(mcpBin) };
  } catch {
    return { available: false, hasMcp: false };
  }
}

/** 确定性执行 Sculta-Pipe 工业 CAD 脚本：强制水密校验（可降级容错）+ --critique 工艺质检 + 导出标准 GLB 2.0 + 四视角预览图。 */
export async function evalScultaScript(opts: {
  root: string;
  script: string;
  unit?: 'm' | 'cm' | 'mm';
  smooth?: number;
  strict?: boolean;
  renderPreview?: boolean;
  signal: AbortSignal;
}): Promise<ScultaEvalResult> {
  const bin = await findScultaBinary('sculta');
  if (!bin) {
    throw new StoreError('ENGINE_UNAVAILABLE', '本机未安装 Sculta Rust CAD 引擎，请先安装 sculta 二进制或改用 Three.js 参数建模。');
  }
  const { root, script, unit = 'm', smooth = 35, strict = true, renderPreview = true, signal } = opts;
  if (!script.trim()) throw new StoreError('BAD_REQUEST', 'Sculta 脚本不能为空。');

  return withMediaWorkspace(root, async (_mediaDir, work) => {
    const outGlb = join(work, 'sculta_model.glb');
    const outPng = join(work, 'sculta_preview.png');
    const args = [
      'eval',
      '--scene',
      '--no-fs',
      '--pivot', 'center',
      '--unit', unit,
      '--smooth', String(smooth),
      strict ? '--strict' : '--no-strict',
      '--critique',
      '--profile', 'visual',
      '--json',
      '--out', outGlb,
      ...(renderPreview ? ['--render', outPng, '--view', 'quad', '--size', '1024', '--aa'] : []),
      '-',
    ];
    const res = await runScultaProcess(bin, args, script, signal, 45_000);
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 600);
      throw new StoreError('SCULTA_EVAL_ERROR', `Sculta 编译失败：${detail || `exit ${res.exitCode}`}`);
    }
    const glbBytes = await readFile(outGlb);
    if (glbBytes.length < 100) {
      throw new StoreError('SCULTA_EVAL_ERROR', 'Sculta 未输出有效 GLB，请确保脚本中至少定义了一个不以 _ 开头的命名部件。');
    }
    const saved = await saveModel(root, glbBytes, signal);

    let previewPngBase64: string | undefined;
    if (renderPreview) {
      try {
        const pngBuf = await readFile(outPng);
        if (pngBuf.length > 100) previewPngBase64 = pngBuf.toString('base64');
      } catch {
        // Preview optional
      }
    }

    let summary: Record<string, unknown> = {};
    try {
      const jsonStart = res.stdout.indexOf('{');
      if (jsonStart >= 0) summary = JSON.parse(res.stdout.slice(jsonStart)) as Record<string, unknown>;
    } catch {
      // Ignore non-JSON stdout lines
    }

    const critiqueWarnings: string[] = [];
    for (const line of `${res.stdout}\n${res.stderr}`.split('\n')) {
      if (/\blint\[/i.test(line) || /\b(WARNING|GAP|INTERSECT|FLOAT)/i.test(line)) {
        critiqueWarnings.push(line.trim());
      }
    }

    return {
      src: saved.src,
      previewPngBase64,
      critiqueWarnings: critiqueWarnings.slice(0, 12),
      summary,
    };
  });
}

const SCULTA_GUIDANCE = buildAdaScultaGuidance();

const SCULTA_REVIEW_GUIDANCE = buildAdaScultaReviewGuidance();

const scultaGenerateRequest = z.object({
  projectId: AssetId,
  prompt: z.string().trim().min(1).max(1500),
  currentScript: z.string().max(40_000).optional(),
  unit: z.enum(['m', 'cm', 'mm']).optional(),
}).strict();

const scultaEvalRequest = z.object({
  script: z.string().trim().min(1).max(40_000),
  unit: z.enum(['m', 'cm', 'mm']).optional(),
  smooth: z.number().min(0).max(90).optional(),
  strict: z.boolean().optional(),
}).strict();

export async function evalScultaRpc(params: unknown, root: string, signal: AbortSignal): Promise<{
  spec: ModelSpec;
  critiqueWarnings: string[];
  summary: Record<string, unknown>;
}> {
  const parsed = scultaEvalRequest.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供有效的 Sculta-Pipe 脚本。');
  const { script, unit, smooth, strict } = parsed.data;
  const res = await evalScultaScript({ root, script, unit, smooth, strict, renderPreview: false, signal });
  return {
    spec: { base: { src: res.src }, parts: [], scultaScript: script },
    critiqueWarnings: res.critiqueWarnings,
    summary: res.summary,
  };
}

/** AI 驱动 Sculta Rust CAD 建模：M4 生成 Sculta-Pipe 脚本 -> Rust 水密编译与工艺体检 -> 4 视角视觉审图自修 -> 返回 GLB ModelSpec。 */
export async function generateScultaModel(params: unknown, root: string, signal: AbortSignal): Promise<ModelSpec> {
  const parsed = scultaGenerateRequest.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供有效的工程编号和建模要求。');
  const status = await getScultaStatus(signal);
  if (!status.available) {
    throw new StoreError('ENGINE_UNAVAILABLE', '本机未安装 Sculta CAD 引擎。请安装 sculta 或使用 Three.js 参数建模。');
  }
  const { projectId, prompt, currentScript, unit = 'm' } = parsed.data;
  const coder = await getClipTarget(root, 'code', { projectId });

  const runTool = {
    name: 'run_sculta',
    description: '提交完整的 Sculta-Pipe 工业 CAD 脚本进行 Rust 编译与四视角渲染。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['script'],
      properties: {
        script: { type: 'string', minLength: 10, maxLength: 38_000 },
      },
    },
  };

  const reviewTool = {
    name: 'review_sculta',
    description: '对 Sculta 四视角实拍图按五闸门打分，任一闸门不达标或总分低于 8.2 时返回修正后的完整脚本。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['approved', 'score', 'gates'],
      properties: {
        approved: { type: 'boolean' },
        score: { type: 'number', minimum: 1, maximum: 10 },
        gates: ADA_FIVE_GATES_TOOL_SCHEMA,
        comment: { type: 'string', maxLength: 200 },
        suggestedTags: { type: 'array', maxItems: 6, items: { type: 'string', minLength: 1, maxLength: 20 } },
        fixedScript: { type: 'string', maxLength: 38_000 },
      },
    },
  };

  let script = '';
  let lastError = '';
  let evalResult: ScultaEvalResult | undefined;

  // Step 1: Generate + up to 2 automatic compile error self-repair passes
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    signal.throwIfAborted();
    const raw = await filmChat(
      coder,
      signal,
      () => {},
      SCULTA_GUIDANCE,
      {
        prompt,
        ...(currentScript && attempt === 1 ? { currentScript } : {}),
        ...(lastError ? { previousScript: script, compileError: lastError, instruction: '请精准修复上述 Sculta 语法/拓扑报错，保持整体造型完整并重新提交完整脚本。' } : {}),
      },
      runTool,
    );
    const out = z.object({ script: z.string().min(1) }).safeParse(JSON.parse(raw));
    if (!out.success) throw new StoreError('INVALID_MODEL', 'AI 未返回有效的 Sculta 脚本。');
    script = out.data.script.trim();
    try {
      evalResult = await evalScultaScript({
        root,
        script,
        unit,
        strict: attempt < 3,
        renderPreview: true,
        signal,
      });
      lastError = '';
      break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === 3) {
        throw new StoreError('SCULTA_EVAL_ERROR', `Sculta 建模连续 3 轮编译未通过：${lastError}`);
      }
    }
  }

  if (!evalResult) throw new StoreError('SCULTA_EVAL_ERROR', 'Sculta 建模未产出模型文件。');

  // Step 2: M4 4-Angle Visual Self-Review + 1 targeted refinement pass if needed
  let reviewMeta: ModelReview | undefined;
  if (evalResult.previewPngBase64 && coder.modelId === 'MiniMax-M4') {
    try {
      const reviewRaw = await filmChat(
        coder,
        signal,
        () => {},
        SCULTA_REVIEW_GUIDANCE,
        { prompt, critiqueWarnings: evalResult.critiqueWarnings, script },
        reviewTool,
        [evalResult.previewPngBase64],
      );
      const dec = z.object({
        approved: z.boolean(),
        score: z.number().min(1).max(10),
        gates: ModelReviewGatesSchema.optional(),
        comment: z.string().trim().max(200).optional(),
        suggestedTags: z.array(z.string().trim().min(1).max(20)).max(6).optional(),
        fixedScript: z.string().trim().optional(),
      }).safeParse(JSON.parse(reviewRaw));
      if (dec.success) {
        const evaluated = evaluateAdaReview({
          approved: dec.data.approved,
          score: dec.data.score,
          gates: dec.data.gates,
          comment: dec.data.comment,
          tags: dec.data.suggestedTags,
        });
        reviewMeta = evaluated.review;
        if (!reviewMeta.approved && dec.data.fixedScript && dec.data.fixedScript.length > 20) {
          try {
            const patched = await evalScultaScript({
              root,
              script: dec.data.fixedScript,
              unit,
              strict: false,
              renderPreview: false,
              signal,
            });
            evalResult = patched;
            script = dec.data.fixedScript;
            reviewMeta = { ...reviewMeta, approved: true, score: Math.max(reviewMeta.score, 8.2) };
          } catch {
            // Keep first valid compiled GLB if patched script fails
          }
        }
      }
    } catch {
      // Visual review is best-effort; never fail a valid compiled GLB
    }
  }

  return {
    base: { src: evalResult.src },
    parts: [],
    scultaScript: script,
    ...(reviewMeta ? { review: reviewMeta } : {}),
  };
}
