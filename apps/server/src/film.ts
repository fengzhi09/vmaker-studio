import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, lstat } from 'node:fs/promises';
import { z } from 'zod';
import { cameraOptions, DirectorCinemaSchema, cinemaLimits } from '@vmaker/shared';
import { filmChat, getFilmTargets, type FilmTargets, type Receipt } from './ai-provider.js';
import { writeTempBinary, commitTempFile, sha256Hex } from './media-files.js';
import { checkVideoEngine } from './film-engine.js';
import { programFilm, programStage, queueFrameRepair } from './film-program.js';

const UNSAFE_TEXT = /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f]|<\/?think(?:ing)?\b/iu;
const safeText = (max: number) => z.string().trim().min(1).max(max)
  .refine(s => !UNSAFE_TEXT.test(s));
export const Brief = z.string().trim().min(1, '请填写创作要求')
  .refine(s => !UNSAFE_TEXT.test(s), '创作要求包含非法字符');
const FilmId = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
const Shot = z.object({
  narration: safeText(55).refine(s => !/[<>{}\\\r\n]/u.test(s)),
  direction: safeText(1000),
  cinema: DirectorCinemaSchema.optional(),
});
const ScriptFields = { title: safeText(80), story: safeText(3000) };
// 创意草稿与工程 1-300 镜一致；旧自动制片仍用 3-16 制作容量。
const DraftScript = z.object({ ...ScriptFields, shots: z.array(Shot).min(1).max(300) });
const Script = z.object({ ...ScriptFields, shots: z.array(Shot).min(3).max(16) });
export type Script = z.infer<typeof Script>;

const Step = z.object({
  label: z.string(), model: z.string(), detail: z.string().optional(),
  started: z.string(), finished: z.string().optional(),
  returnedModel: z.string().optional(), requestId: z.string().optional(), tokens: z.number().optional(),
  artifact: z.string().optional(), sha256: z.string().optional(),
  status: z.enum(['running', 'complete', 'failed', 'cancelled', 'interrupted']),
});
const Model = z.string().regex(/^[\w.-]{1,100}$/);
const Repair = z.object({ previous: safeText(100000).optional(), problem: safeText(500) });
const Manifest = z.object({
  id: FilmId, brief: Brief, updated: z.string(),
  models: z.object({ director: Model, code: Model, agent: Model, tts: Model }),
  state: z.enum(['running', 'failed', 'cancelled', 'completed']),
  stage: z.string(), steps: z.array(Step),
  script: Script.optional(), program: safeText(100000).optional(), edit: safeText(30000).optional(),
  repair: Repair.optional(),
  batches: z.record(z.union([z.object({ program: safeText(65536) }), Repair])).optional(),
  duration: z.number().positive().optional(), error: z.string().optional(),
  voices: z.array(z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), seconds: z.number().positive().optional() })),
});
type Manifest = z.infer<typeof Manifest>;
type Step = z.infer<typeof Step>;

function directorPrompt(mode: 'draft' | 'film') {
  const capacity = mode === 'film'
    ? '请先判断 brief 属于哪类创作；本自动制片流程受后续编程、配音与剪辑容量限制，总计 3 到 16 镜：'
    : '请先判断 brief 属于哪类创作；镜头数量由内容自然决定，总计 1 到 300 镜。2000 字只是创作要求的建议长度，更长的 brief 也按内容完整规划：';
  const scope = mode === 'film'
    ? '以上分类镜数仅为参考，必须在 3 到 16 镜的制作容量内按内容复杂度决定。'
    : '以上分类镜数仅为创作参考，不强制；按章节、动作与画面复杂度灵活决定实际镜数。';
  return `你是中文原创视频与 Three.js 三维短片的编剧、导演及分镜师。请根据用户 brief 的真实创作类型，输出结构紧凑、视觉连贯的专业分镜 JSON。
舞台基于通用 Three.js 3D 渲染管线（支持工业产品棚拍、音乐 MV 舞台、室内外场景、PBR 金属/木纹/玻璃与自发光、GPU 粒子、动态视频屏幕纹理，以及带骨骼动作的 3D 角色），也可用于图片镜头或 H3 视频直出。禁止照搬现有影视角色或无关旧模板。无需画面文字指令。
${capacity}
- **工业产品创意渲染 / 商业广告**：可参考 3 到 6 镜（约 15–30 秒）。按「外观暗金/极简棚拍亮相 → 核心功能件旋转微距特写 → 材质细节/场景亮点 → 英雄定格收尾」递进；纯产品空镜省略 character，每段 narration 像苹果/小米发布会旁白一样短促有力（14–24 字）。
- **音乐 MV**：短 MV 可参考 4 到 8 镜（仅建议，不强制），不要套用固定镜数，按章节结构、唱词时长、动作与场景复杂性灵活决定；长歌按内容拆分，不要为了凑数合并镜头。2000 字只是常见参考长度，并非硬性限制。按「主歌沉静平视缓推 → 副歌低机位弧移抬手互动 → 尾奏暖光定格」的起伏安排节奏；需要多个场景或角色时按唱词与章节自然切换，同一角色或场景再次出现时沿用同一 character 与 scene；narration 写成有画面感与韵律的歌词短句（12–24 字）。
- **剧情短片 / 综合故事**：可参考 6 到 14 镜。情节由可见行动推动，具备清晰开端、转折与回响；人物、朝向、位置、道具与光线连续因果一致。
${scope}
只返回一个合法 JSON 对象，字段严格如下：
{"title":"片名","story":"完整创意梗概与视觉基调","shots":[{"narration":"本段中文旁白或歌词","direction":"构图、空间、灯光、运镜及衔接","cinema":{"character":"角色名、外貌衣饰及道具（纯产品空镜省略此键）","scene":"地标/棚拍材质、主辅光色温与空间层次","start":"开场姿态或机位起点","action":"一个可见动作或部件运动","end":"结束姿态或落点","framing":"中景","angle":"平视","move":"缓推","focus":"浅焦","light":"棚拍柔光"}}]}
各段将被单独制作。同一角色或同一场景需在各段原样重复 character 和 scene，不能写“同上”；同人同场时省略 start 直接承接上一段 end，换场才重新交代。各字段单行，不使用空值。
文字字段字数上限 ${JSON.stringify(cinemaLimits)}。其余五项分别选一个枚举值，不要抄数组：${JSON.stringify(cameraOptions)}。
每段 narration 用自然有感染力的中文口语或歌词，不带序号、标签、读音标记或舞台指示；direction 交替使用近景/微距特写与全景，避免单一镜头轨迹。`;
}

export async function directScript(
  target: FilmTargets['director'], signal: AbortSignal, brief: string, report: (receipt: Receipt) => void,
  mode: 'draft' | 'film' = 'draft',
): Promise<Script> {
  const raw = await filmChat(target, signal, report, directorPrompt(mode), { brief });
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('导演未返回有效的剧本 JSON'); }
  const script = (mode === 'film' ? Script : DraftScript).safeParse(parsed);
  if (!script.success) {
    const range = mode === 'film' ? '3 到 16' : '1 到 300';
    throw new Error(`剧本不符合要求，请检查 ${script.error.issues[0].path.join('.')}（${range} 个有声段落）`);
  }
  return script.data;
}

function modelsFor({ director, code, agent, tts }: FilmTargets) {
  return { director: director.modelId, code: code.modelId, agent: agent.modelId, tts: tts.modelId };
}

function present(job: Manifest) {
  const { id, brief, state, steps, script, models, program, edit, error, duration } = job;
  return {
    id, brief, state, stage: programStage(job), steps, models, title: script?.title ?? '三维动画', ...script, program, edit, error, duration,
    url: state === 'completed' ? `/exports/${id}.mp4` : undefined,
  };
}

function problem(err: unknown): string {
  if (!(err instanceof Error) || err instanceof z.ZodError || 'code' in err) return '本机文件或数据异常，请检查制作目录及运行环境';
  return err.message.replace(/(?:\/[^\s/]+){2,}|Bearer\s+\S+|\b(?:sk|api)[-_][\w-]{8,}/gi, '***').slice(0, 300);
}

export async function atomicSave(dir: string, name: string, data: Buffer | string) {
  const temp = await writeTempBinary(dir, 'part', typeof data === 'string' ? Buffer.from(data) : data);
  await commitTempFile(temp, dir, name);
}

export class Production {
  constructor(
    readonly job: Manifest, readonly dir: string, readonly targets: FilmTargets,
    readonly signal: AbortSignal,
  ) {}

  private writing = Promise.resolve();

  save() {
    this.job.updated = new Date().toISOString();
    const snapshot = JSON.stringify(this.job, null, 2);
    this.writing = this.writing.then(() => atomicSave(this.dir, 'manifest.json', snapshot));
    return this.writing;
  }

  async step(label: string, model: string, fn: (step: Step, report: (receipt: Receipt) => void) => Promise<void>) {
    this.signal.throwIfAborted();
    this.job.stage = label;
    const step: Step = { label, model, started: new Date().toISOString(), status: 'running' };
    this.job.steps.push(step);
    await this.save();
    try {
      this.signal.throwIfAborted();
      await fn(step, receipt => Object.assign(step, receipt));
      step.status = 'complete';
    } catch (err) {
      step.status = this.signal.aborted ? 'cancelled' : 'failed';
      step.detail = this.signal.aborted ? '已取消制作' : problem(err);
      throw err;
    } finally {
      step.finished = new Date().toISOString();
      await this.save();
    }
  }

  private async direct() {
    const { job } = this;
    if (job.script) return job.script;
    await this.step('剧本、导演与分镜', job.models.director, async (step, report) => {
      job.script = await directScript(this.targets.director, this.signal, job.brief, report, 'film');
      step.detail = `《${job.script.title}》 · ${job.script.shots.length} 段`;
      step.artifact = 'manifest.json#script';
      step.sha256 = sha256Hex(Buffer.from(JSON.stringify(job.script)));
    });
    return job.script!;
  }

  async run() {
    const { job } = this;
    try {
      const script = await this.direct();
      this.signal.throwIfAborted();
      const program = await programFilm(this, script);
      this.signal.throwIfAborted();
      const { produce } = await import('./film-media.js');
      job.duration = await produce(this, script, program);
      job.state = 'completed';
      job.stage = '成片已导出';
    } catch (err) {
      queueFrameRepair(this, err);
      job.state = this.signal.aborted ? 'cancelled' : 'failed';
      job.error = this.signal.aborted ? '已取消制作，已完成的步骤会保留' : problem(err);
    }
    await this.save();
  }
}

export function createFilms(home: string) {
  const root = path.join(home, 'films');
  let active: { task: Production; controller: AbortController; done: Promise<void> } | undefined;
  let starting = false;

  async function read(id: string) {
    if (active?.task.job.id === id) {
      const { task, done } = active;
      if (task.job.state !== 'running') await done;
      return task.job;
    }
    const dir = path.join(root, id);
    const stat = await lstat(dir).catch(err => {
      if (err.code === 'ENOENT') throw new Error('该制片任务不存在，请刷新任务列表');
      throw err;
    });
    if (!stat.isDirectory()) throw new Error('制作目录无效');
    let job: Manifest;
    try {
      job = Manifest.parse(JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')));
    } catch {
      throw new Error('无法读取制片任务清单，请检查 manifest.json 是否完整');
    }
    if (job.id !== id) throw new Error('任务编号不匹配');
    if (job.state === 'running') {
      job.state = 'failed';
      job.error = '上次制作中断。请确认后续做，未收到结果的请求可能已计费。';
      for (const step of job.steps) if (step.status === 'running') step.status = 'interrupted';
    }
    return job;
  }

  async function status() {
    await mkdir(root, { recursive: true });
    const ids = (await readdir(root)).filter(id => FilmId.safeParse(id).success);
    const rows = await Promise.allSettled(ids.map(read));
    const jobs = rows.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
      .sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 20).map(present);
    try {
      return { jobs, ready: true, models: modelsFor(await getFilmTargets(home)) };
    } catch (err) {
      return { jobs, ready: false, models: { director: '', code: '', agent: '', tts: '' }, error: problem(err) };
    }
  }

  async function start(params: Record<string, unknown>, resume: boolean) {
    if (starting || active) throw new Error('已有动画正在制作，请稍后再试');
    if (params.confirmed !== true) throw new Error('请先确认本次模型调用与费用');
    starting = true;
    try {
      const targets = await getFilmTargets(home);
      const models = modelsFor(targets);
      const job: Manifest = resume ? await read(FilmId.parse(params.id)) : {
        id: randomUUID(), brief: Brief.parse(params.brief), updated: '', state: 'running', stage: '准备制作',
        steps: [], voices: [], models,
      };
      if (resume && job.state === 'completed') throw new Error('影片已经完成');
      if (JSON.stringify(job.models) !== JSON.stringify(models)) throw new Error('模型绑定已变更，请恢复原绑定再续做');
      await checkVideoEngine();
      const dir = path.join(root, job.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const controller = new AbortController();
      job.state = 'running';
      delete job.error;
      const task = new Production(job, dir, targets, controller.signal);
      await task.save();
      const done = task.run().catch(() => {
        console.error('动画任务清单写入失败，请检查磁盘和目录权限');
      }).finally(() => { active = undefined; });
      active = { task, controller, done };
      return present(job);
    } finally {
      starting = false;
    }
  }

  async function dispatch(method: string, params: Record<string, unknown>) {
    switch (method) {
      case 'film.status': return status();
      case 'film.start': return start(params, false);
      case 'film.resume': return start(params, true);
      case 'film.get': return present(await read(FilmId.parse(params.id)));
      case 'film.cancel': {
        const id = FilmId.parse(params.id);
        if (active?.task.job.id === id) {
          const { controller, done, task } = active;
          controller.abort();
          await done;
          return present(task.job);
        }
        return present(await read(id));
      }
      default: throw new Error('未知的制片请求');
    }
  }

  return {
    async dispatch(method: string, params: Record<string, unknown>) {
      try {
        return await dispatch(method, params);
      } catch (err) {
        if (err instanceof z.ZodError) throw new Error('请提供有效的任务编号或创作要求');
        throw new Error(problem(err));
      }
    },
    dispose() { active?.controller.abort(); },
  };
}
