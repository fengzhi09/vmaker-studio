import { filmChat, FilmLimitError } from './ai-provider.js';
import { programmingGuide } from './animation/guide.js';
import { AnimationProgramError, checkProgram } from './animation/program.js';
import type { Production, Script } from './film.js';
import { sha256Hex } from './media-files.js';

const batchSize = 4;
const concurrency = 3;
const batchLabel = '编写三维动画程序 · ';
const shotHeader = /^([^\S\r\n]*shot[^\S\r\n]+)(\d+)/gim;
type Batches = NonNullable<Production['job']['batches']>;
type Range = { first: number; last: number };

function displayRange(label: string) {
  return label.slice(batchLabel.length).replace(/^第 (\d+) 至 \1 段$/, '第 $1 段');
}

export function programStage(job: Production['job']) {
  if (!job.stage.startsWith(batchLabel) || !job.script) return job.stage;
  const steps = job.steps.filter(step => step.label.startsWith(batchLabel));
  const active = steps.filter(s => s.status === 'running').map(s => displayRange(s.label));
  if (active.length) {
    const done = Object.values(job.batches ?? {}).reduce((n, batch) =>
      n + ('program' in batch ? batch.program.match(shotHeader)?.length ?? 0 : 0), 0);
    return `动画编程 · 已完成 ${done}/${job.script.shots.length} 段 · 正在制作${active.join('、')}`;
  }
  if (job.state === 'cancelled') return '动画编程已取消';
  if (job.state === 'failed') {
    const failure = steps.reverse().find(s => s.status === 'failed' || s.status === 'interrupted');
    return failure ? `动画编程 · ${displayRange(failure.label)}未完成` : '动画编程未完成';
  }
  return '动画编程 · 正在校验';
}

function splitForResume(batches: Batches, { first, last }: Range) {
  const feedback = { problem: '上次超时或达到输出上限。本次只写当前 shots，精简运算与布景，立即输出。' };
  batches[first] = feedback;
  if (first < last) batches[Math.ceil((first + last) / 2)] = feedback;
}

function ranges(batches: Batches, count: number): Range[] {
  const starts = new Set(Array.from({ length: Math.ceil(count / batchSize) }, (_, i) => i * batchSize + 1));
  for (const key of Object.keys(batches)) {
    const first = Number(key);
    if (Number.isInteger(first) && first > 0 && first <= count) starts.add(first);
  }
  return [...starts].sort((a, b) => a - b).map((first, i, sorted) => ({
    first, last: (sorted[i + 1] ?? count + 1) - 1,
  }));
}

function renumber(program: string, offset: number) {
  return program.replace(shotHeader, (_, prefix, n) => prefix + (Number(n) + offset));
}

/** 实际帧数取决于配音，某些表达式只在渲染时越界。只退回相应段组。 */
export function queueFrameRepair({ job }: Production, err: unknown) {
  if (!(err instanceof AnimationProgramError) || !job.program) return;
  const headers = [...job.program.matchAll(shotHeader)];
  const batches = job.batches ??= {};
  const command = job.program.split('\n')[err.line - 1]?.slice(0, 180);
  for (const { first, last } of ranges(batches, headers.length)) {
    const fragment = job.program.slice(headers[first - 1].index, headers[last]?.index).trim();
    const program = renumber(fragment, 1 - first);
    if (err.shot < first || err.shot > last) {
      batches[first] ??= { program };
      continue;
    }
    batches[first] = {
      previous: program,
      problem: `本批 shot ${err.shot - first + 1} 实际渲染失败。全片报错为${err.message}。对应指令 ${command}`,
    };
  }
  delete job.program;
  delete job.edit;
}

function instructions(count: number) {
  return `${programmingGuide}
只实现 shots 中的 ${count} 段，本批从 shot 1 写到 shot ${count}。before 和 after 仅供动作衔接，不要为它们写镜头。repair 是本批上次校验错误，若有请修正并重交本批完整程序。
每段约五秒，用 t 和 u 编排明确的人物动作与反应。保持角色、朝向、船和道具位置连贯。镜头有电影感，注意景别变化、视线和遮挡，动作转折时可切镜，切镜后重画场景和人物。复杂抓握、传递等用能实现的身体动作、道具位移和反应镜头表达。船上人物用 deck，分开站在可见的甲板上。
直接写紧凑简明的程序，不反复推敲，不写注释，每镜只保留关键元素。每段开始重新定义所需变量。不要修改 pi、t、u、s。`;
}

async function programBatch(p: Production, script: Script, batches: Batches, { first, last }: Range) {
  const { job, signal } = p;
  const saved = batches[first];
  if (saved && 'program' in saved) return;
  const shots = script.shots.slice(first - 1, last);
  const label = `${batchLabel}第 ${first} 至 ${last} 段`;
  await p.step(label, job.models.code, async (step, report) => {
    const raw = await filmChat(p.targets.code, signal, report, instructions(shots.length), {
      title: script.title, story: script.story, shots,
      before: script.shots[first - 2]?.direction, after: script.shots[last]?.direction,
      repair: saved ?? (job.repair && { problem: job.repair.problem }),
    }).catch(err => {
      if (err instanceof FilmLimitError) splitForResume(batches, { first, last });
      throw err;
    });
    step.sha256 = sha256Hex(Buffer.from(raw));
    step.artifact = `manifest.json#batches.${first}`;
    const max = 4000 * shots.length;
    if (raw.length > max) {
      splitForResume(batches, { first, last });
      throw new Error(`本批程序过长，请精简到 ${max} 字符以内`);
    }
    try {
      checkProgram(raw, shots.length);
    } catch (err) {
      const problem = err instanceof Error ? err.message : '动画程序无效';
      batches[first] = { previous: raw, problem };
      throw new Error(`第 ${first} 至 ${last} 段校验失败。确认续做时将交给编程模型修正。\n${problem}`);
    }
    batches[first] = { program: raw };
    step.detail = `${raw.split('\n').length} 行 · 校验通过`;
  });
}

export async function programFilm(p: Production, script: Script) {
  const { job } = p;
  if (job.program) {
    checkProgram(job.program, script.shots.length);
    return job.program;
  }
  const batches: Batches = job.batches ??= {};
  // 早期分批清单只在回执记录超时与截断。新清单直接保存下一次的段组边界。
  for (const step of job.steps) {
    if (step.status !== 'failed' || !/^(模型输出超出长度限制|MiniMax 请求超时)/.test(step.detail ?? '')) continue;
    const match = /^编写三维动画程序 · 第 (\d+) 至 (\d+) 段$/.exec(step.label);
    if (!match) continue;
    const first = Number(match[1]), last = Number(match[2]);
    if (!batches[first] && last <= script.shots.length) splitForResume(batches, { first, last });
  }
  const plan = ranges(batches, script.shots.length);
  const missing = plan.filter(({ first }) => !batches[first] || !('program' in batches[first]));
  const reserve = script.shots.length - job.voices.length + (job.edit ? 0 : 1);
  const capacity = Math.max(0, p.targets.code.remainingRequests() - reserve);
  const pending = missing.slice(0, capacity).values();
  async function worker() {
    for (const range of pending) {
      p.signal.throwIfAborted();
      await programBatch(p, script, batches, range);
    }
  }
  // 所有在途请求都落盘后才能结束任务，避免续做时重发仍在处理的请求。
  const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  if (missing.length > capacity) {
    job.stage = '动画编程 · 剩余批次待确认续做';
    throw new Error('本次模型调用额度无法覆盖剩余编程、配音和剪辑，请确认后续做');
  }
  const program = plan.map(({ first }) => {
    const batch = batches[first];
    if (!batch || !('program' in batch)) throw new Error('动画程序不完整');
    return renumber(batch.program, first - 1);
  }).join('\n');
  checkProgram(program, script.shots.length);
  job.program = program;
  delete job.repair;
  await p.save();
  return program;
}
