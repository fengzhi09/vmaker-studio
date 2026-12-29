import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CharacterDesign } from '@vmaker/shared';
import type { GeometryReport } from './geometryCheck';
import type { ReviewBoard } from './reviewBoard';
import {
  GAIT_OPPOSITION_LIMIT,
  decideRound,
  evaluateState,
  geometryDefects,
  listRepairs,
  reviewVersion,
  runRepairLoop,
  type Check,
  type Patch,
  type RepairRuntime,
  type Version,
} from './repairLoop';

const SRC0 = 'a'.repeat(64);
const SRC1 = 'b'.repeat(64);
const SRC2 = 'c'.repeat(64);
const KEY = 'crouch';
const ACTION = '下蹲';
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const KINDS = ['穿模', '动作', '协调', '保真度'] as const;
const DESIGN: CharacterDesign = {
  sheet: 'e'.repeat(64), look: 1, style: 'casual', layout: 'atlas126', outfit: 0,
  src: 'f'.repeat(64), brief: '旧描述',
};

type Draw = Awaited<ReturnType<RepairRuntime['openCharacter']>>;
type FakeDraw = Draw & { calls: { seconds: number; angle: number; measure?: boolean }[] };

function uuid(value: number): string {
  return '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
}

function makeChecks(overrides: Partial<Record<Check['kind'], Check['status']>> = {}): Check[] {
  return KINDS.map<Check>(kind => ({
    kind,
    status: overrides[kind] ?? 'clear',
    frame: 1,
    angle: 0,
    evidence: '检查依据',
    fix: '处理建议',
  }));
}

function makeGeometry(options: {
  contact?: number; contactTarget?: 'trousers' | 'skirt';
  sole?: number; ankle?: number; opposition?: number;
} = {}): GeometryReport {
  const report: Record<string, unknown> = {
    supported: true,
    samples: 120,
    hz: 120,
    ...(options.contact !== undefined
      ? {
        ...(options.contactTarget !== undefined ? { contactTarget: options.contactTarget } : {}),
        contact: options.contact > 0 ? { count: options.contact, frame: 2 } : { count: 0 },
      }
      : {}),
    ...(options.sole !== undefined ? { sole: { minCm: options.sole, frame: 2, flightCm: 0 } } : {}),
    ...(options.ankle !== undefined ? { ankle: { rangeCm: options.ankle, frame: 2 } } : {}),
    ...(options.opposition !== undefined ? { opposition: options.opposition } : {}),
  };
  return report as GeometryReport;
}

function makeVersion(options: {
  id?: string; runId?: string; round: number; limit?: number; baseSrc?: string; parentSrc: string; src: string;
  key?: string; action?: string; summary?: string; patch?: Patch; before?: Check[]; createdAt?: number;
  review?: Version['review']; requestId?: string; tokens?: number;
}): Version {
  return {
    id: options.id ?? uuid(100 + options.round),
    runId: options.runId ?? RUN_ID,
    round: options.round,
    limit: options.limit ?? 3,
    baseSrc: options.baseSrc ?? SRC0,
    parentSrc: options.parentSrc,
    src: options.src,
    key: options.key ?? KEY,
    action: options.action ?? ACTION,
    createdAt: options.createdAt ?? 1700000000000 + options.round,
    summary: options.summary ?? '调整动作',
    patch: options.patch ?? { liftCm: 1 },
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
    before: options.before ?? makeChecks({ 穿模: 'issue' }),
    ...(options.review !== undefined ? { review: options.review } : {}),
  };
}

function reviewReply(
  checks: Check[],
  inspection?: GeometryReport,
  extra: { requestId?: string; tokens?: number } = {},
) {
  return {
    model: 'MiniMax-M4',
    checks,
    ...(inspection !== undefined ? { inspection } : {}),
    ...extra,
  };
}

type RpcCall = { method: string; params: Record<string, unknown>; signal?: AbortSignal };
type OpenRecord = { canvas: HTMLCanvasElement; src: string; signal: AbortSignal };
type BoardRecord = {
  canvas: HTMLCanvasElement; label: string; count: number; design: CharacterDesign | undefined; signal: AbortSignal;
  emphasis?: readonly number[];
};
type BoardInput = {
  render: (index: number, angle: number) => void | number[] | Promise<void>;
  count: number; label: string; design: CharacterDesign | undefined; signal: AbortSignal;
};
type FakeHandlers = {
  repair?: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  review?: (params: Record<string, unknown>, signal?: AbortSignal) => unknown | Promise<unknown>;
  list?: (params: Record<string, unknown>, signal?: AbortSignal) => unknown | Promise<unknown>;
  open?: (canvas: HTMLCanvasElement, src: string, signal: AbortSignal) => Draw | Promise<Draw>;
  board?: (input: BoardInput) => ReviewBoard | Promise<ReviewBoard>;
};

function fakeRuntime(handlers: FakeHandlers = {}) {
  const calls: RpcCall[] = [];
  const opened: OpenRecord[] = [];
  const boards: BoardRecord[] = [];
  const draws: FakeDraw[] = [];
  let seq = 0;
  const runtime: RepairRuntime = {
    async rpc<T = unknown>(method: string, params: object, opts?: { signal?: AbortSignal }): Promise<T> {
      const args = params as Record<string, unknown>;
      calls.push({ method, params: args, ...(opts?.signal ? { signal: opts.signal } : {}) });
      let result: unknown;
      if (method === 'model.repair.one') {
        if (!handlers.repair) throw new Error('缺少 repair stub');
        result = await handlers.repair(args);
      } else if (method === 'model.review.one') {
        if (!handlers.review) throw new Error('缺少 review stub');
        result = await handlers.review(args, opts?.signal);
      } else if (method === 'model.repair.list') {
        if (!handlers.list) throw new Error('缺少 list stub');
        result = await handlers.list(args, opts?.signal);
      } else {
        throw new Error('意外的 RPC 方法：' + method);
      }
      return result as T;
    },
    async openCharacter(canvas, src, signal) {
      opened.push({ canvas, src, signal });
      if (handlers.open) return await handlers.open(canvas, src, signal);
      const draw = ((seconds: number, angle: number, measure?: boolean) => {
        draw.calls.push({ seconds, angle, measure });
        return measure ? [0, 0, 0, 0, 0, 0, 0, 0, 1] : undefined;
      }) as unknown as FakeDraw;
      draw.calls = [];
      draw.actions = [
        { key: 'talk', label: '说话', duration: 1.5 },
        { key: KEY, label: ACTION, duration: 2 },
        { key: 'walk', label: '走路', duration: 1 },
      ];
      draws.push(draw);
      return draw;
    },
    async makeReviewBoard(canvas, render, count, label, design, signal, emphasis) {
      boards.push({ canvas, label, count, design, signal, ...(emphasis ? { emphasis } : {}) });
      await render(0, 0);
      await render(0, 90);
      if (handlers.board) return await handlers.board({ render, count, label, design, signal });
      return { frames: [1], board: 'QUJD' };
    },
    createCanvas: () => ({ width: 0, height: 0 } as unknown as HTMLCanvasElement),
    now: () => 1700000000000,
    uuid: () => uuid(500 + (++seq)),
  };
  return { runtime, calls, opened, boards, draws };
}

test('校验轮次上限、支持范围与取消，且不发起请求', async () => {
  const { runtime, calls } = fakeRuntime();
  const signal = new AbortController().signal;
  const base = { src: SRC0, key: KEY, action: ACTION, checks: makeChecks(), limit: 1 };
  for (const limit of [0, 6, 1.5, NaN]) {
    await assert.rejects(() => runRepairLoop({ ...base, limit }, signal, () => {}, runtime), /1 到 5/);
  }
  for (const key of ['ride', 'run', 'studio:plan:abc', 'clip:', '']) {
    await assert.rejects(() => runRepairLoop({ ...base, key }, signal, () => {}, runtime), /仅支持|动作|模型|标识/);
  }
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => runRepairLoop({ ...base, checks: makeChecks({ 穿模: 'issue' }) }, aborted.signal, () => {}, runtime),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(calls.length, 0);
});

test('无 issue 且几何未超限时直接停止，uncertain 不能当通过', async () => {
  const { runtime, calls } = fakeRuntime();
  const signal = new AbortController().signal;
  const events: unknown[] = [];
  const uncertain = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION,
    checks: makeChecks({ 协调: 'uncertain' }),
    geometry: makeGeometry({ contact: 0, sole: 0 }),
    limit: 5,
  }, signal, event => events.push(event), runtime);
  assert.equal(uncertain.bestSrc, SRC0);
  assert.match(uncertain.reason, /无法确定项：协调/);
  assert.match(uncertain.reason, /不计为通过/);
  assert.equal(events.length, 0);
  assert.equal(calls.length, 0);

  const clean = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION,
    checks: makeChecks(),
    geometry: makeGeometry({ sole: 0 }),
    limit: 5,
  }, signal, event => events.push(event), runtime);
  assert.equal(clean.bestSrc, SRC0);
  assert.match(clean.reason, /无需修复/);
  assert.equal(calls.length, 0);
});

test('逐轮修复复验：传递最小字段、新版本独立渲染、按当前最佳继续并释放 WebGL', async () => {
  const initialChecks = makeChecks({ 穿模: 'issue' });
  const review1Checks = makeChecks({ 穿模: 'issue' });
  const review2Checks = makeChecks();
  const calls: RpcCall[] = [];
  const opened: OpenRecord[] = [];
  const boards: BoardRecord[] = [];
  const draws: FakeDraw[] = [];
  const runtime: RepairRuntime = {
    async rpc<T = unknown>(method: string, params: object, opts?: { signal?: AbortSignal }): Promise<T> {
      const args = params as Record<string, unknown>;
      calls.push({ method, params: args, ...(opts?.signal ? { signal: opts.signal } : {}) });
      if (method === 'model.repair.one') {
        const round = Number(args.round);
        const version = makeVersion({
          runId: String(args.runId), round, limit: Number(args.limit),
          baseSrc: String(args.baseSrc), parentSrc: String(args.src),
          src: round === 1 ? SRC1 : SRC2,
          before: args.checks as Check[],
          patch: round === 1 ? { liftCm: 1, armOutDeg: 4 } : { liftCm: 1, armOutDeg: 4, swing: 1.1 },
          summary: '第 ' + round + ' 轮调整',
        });
        return { version } as T;
      }
      if (method === 'model.review.one') {
        const isFirst = String(args.repairId) === uuid(101);
        return reviewReply(
          isFirst ? review1Checks : review2Checks,
          isFirst ? makeGeometry({ contact: 0, sole: -0.8 }) : makeGeometry({ contact: 0, sole: 0 }),
          { requestId: isFirst ? 'req-1' : 'req-2', tokens: isFirst ? 11 : 12 },
        ) as T;
      }
      throw new Error('意外的 RPC 方法：' + method);
    },
    async openCharacter(canvas, src, signal) {
      opened.push({ canvas, src, signal });
      const draw = ((seconds: number, angle: number, measure?: boolean) => {
        draw.calls.push({ seconds, angle, measure });
        return measure ? [0, 0, 0, 0, 0, 0, 0, 0, 1] : undefined;
      }) as unknown as FakeDraw;
      draw.calls = [];
      draw.actions = [
        { key: 'talk', label: '说话', duration: 1.5 },
        { key: KEY, label: ACTION, duration: 2 },
      ];
      draws.push(draw);
      return draw;
    },
    async makeReviewBoard(canvas, render, count, label, design, signal) {
      boards.push({ canvas, label, count, design, signal });
      await render(0, 0);
      await render(0, 90);
      return { frames: [1], board: 'QUJD', reference: 'QUJD' };
    },
    createCanvas: () => ({ width: 0, height: 0 } as unknown as HTMLCanvasElement),
    now: () => 1700000000000,
    uuid: () => '22222222-2222-4222-8222-222222222222',
  };
  const events: { phase: string; round: number; version?: Version }[] = [];
  const result = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, projectId: '33333333-3333-4333-8333-333333333333',
    design: DESIGN, checks: initialChecks,
    geometry: makeGeometry({ contact: 2, sole: -1.2 }),
    limit: 3,
  }, new AbortController().signal, event => events.push(event), runtime);

  assert.equal(result.bestSrc, SRC2);
  assert.match(result.reason, /第 2 轮复验后/);
  assert.match(result.reason, /问题已消除/);
  assert.deepEqual(events.map(event => [event.phase, event.round]), [
    ['repair', 1], ['review', 1], ['done', 1], ['repair', 2], ['review', 2], ['done', 2],
  ]);
  assert.equal(events[1].version?.src, SRC1);
  assert.equal(events[1].version?.review, undefined);
  assert.equal(events[2].version?.review?.requestId, 'req-1');
  assert.equal(events[2].version?.review?.tokens, 11);
  assert.equal(events[5].version?.review?.requestId, 'req-2');

  const repairCalls = calls.filter(call => call.method === 'model.repair.one');
  const reviewCalls = calls.filter(call => call.method === 'model.review.one');
  assert.equal(repairCalls.length, 2);
  assert.equal(reviewCalls.length, 2);
  assert.deepEqual(Object.keys(repairCalls[0].params).sort(), [
    'action', 'baseSrc', 'checks', 'design', 'key', 'limit', 'projectId', 'round', 'runId', 'src',
  ]);
  assert.equal(repairCalls[0].params.src, SRC0);
  assert.equal(repairCalls[0].params.baseSrc, SRC0);
  assert.equal(repairCalls[0].params.round, 1);
  assert.equal(repairCalls[0].params.limit, 3);
  assert.equal(repairCalls[0].params.runId, '22222222-2222-4222-8222-222222222222');
  assert.deepEqual(repairCalls[0].params.checks, initialChecks);
  assert.deepEqual(repairCalls[0].params.design, {
    sheet: DESIGN.sheet, look: 1, style: 'casual', layout: 'atlas126', outfit: 0,
  });
  assert.equal('src' in (repairCalls[0].params.design as object), false);
  assert.equal('brief' in (repairCalls[0].params.design as object), false);
  assert.equal('geometry' in repairCalls[0].params, false);

  assert.equal(repairCalls[1].params.src, SRC1);
  assert.equal(repairCalls[1].params.baseSrc, SRC0);
  assert.equal(repairCalls[1].params.round, 2);
  assert.equal(repairCalls[1].params.runId, repairCalls[0].params.runId);
  assert.deepEqual(repairCalls[1].params.checks, review1Checks);

  assert.equal(reviewCalls[0].params.action, ACTION);
  assert.equal(reviewCalls[0].params.fps, 24);
  assert.deepEqual(reviewCalls[0].params.frames, [1]);
  assert.equal(reviewCalls[0].params.board, 'QUJD');
  assert.equal(reviewCalls[0].params.reference, 'QUJD');
  assert.deepEqual(reviewCalls[0].params.inspection, { src: SRC1, key: KEY });
  assert.equal(reviewCalls[0].params.repairId, uuid(101));
  assert.deepEqual(reviewCalls[1].params.inspection, { src: SRC2, key: KEY });
  assert.equal(reviewCalls[1].params.repairId, uuid(102));

  assert.deepEqual(opened.map(item => item.src), [SRC1, SRC2]);
  assert.ok(opened.every(item => item.signal.aborted), '每轮结束应释放 WebGL');
  assert.equal(boards.length, 2);
  assert.equal(boards[0].count, 48);
  assert.equal(boards[0].label, ACTION);
  assert.deepEqual(boards[0].design, {
    sheet: DESIGN.sheet, look: 1, style: 'casual', layout: 'atlas126', outfit: 0,
  });
  assert.ok(boards.every(item => item.signal.aborted));
  assert.equal(draws.length, 2);
  assert.deepEqual(draws[0].calls[0], { seconds: 1.5, angle: 0, measure: true });
  assert.deepEqual(draws[0].calls[1], { seconds: 1.5, angle: 90, measure: false });
});

test('按轮次上限停止，几何缺陷逐轮减少而检查 issue 未变时继续', async () => {
  const issueChecks = makeChecks({ 穿模: 'issue' });
  const { runtime, calls } = fakeRuntime({
    repair: params => {
      const round = Number(params.round);
      return {
        version: makeVersion({
          runId: String(params.runId), round, limit: 2, baseSrc: SRC0,
          parentSrc: String(params.src), src: round === 1 ? SRC1 : SRC2,
          before: params.checks as Check[],
        }),
      };
    },
    review: params => {
      const first = (params.inspection as { src: string }).src === SRC1;
      return reviewReply(
        issueChecks,
        first ? makeGeometry({ contact: 0, sole: -1, ankle: 5 }) : makeGeometry({ contact: 0, sole: 0, ankle: 5 }),
      );
    },
  });
  const events: unknown[] = [];
  const result = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: issueChecks,
    geometry: makeGeometry({ contact: 2, sole: -1, ankle: 5 }),
    limit: 2,
  }, new AbortController().signal, event => events.push(event), runtime);
  assert.equal(result.bestSrc, SRC2);
  assert.match(result.reason, /最多 2 轮/);
  assert.equal(calls.filter(call => call.method === 'model.repair.one').length, 2);
  assert.equal(calls.filter(call => call.method === 'model.review.one').length, 2);
});

test('问题未改善、出现新 issue 或新增几何缺陷时不采用新版本', async () => {
  const signal = new AbortController().signal;
  const same = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: () => reviewReply(makeChecks({ 穿模: 'issue', 保真度: 'uncertain' }), makeGeometry({ contact: 2, sole: 0 })),
  });
  const events: { phase: string; version?: Version }[] = [];
  const sameResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue', 保真度: 'uncertain' }),
    geometry: makeGeometry({ contact: 2, sole: 0 }), limit: 3,
  }, signal, event => events.push(event), same.runtime);
  assert.equal(sameResult.bestSrc, SRC0);
  assert.match(sameResult.reason, /第 1 轮未采用新版本/);
  assert.match(sameResult.reason, /问题未改善/);
  assert.deepEqual(events.map(event => event.phase), ['repair', 'review', 'done']);
  assert.equal(events[2].version?.src, SRC1);
  assert.equal(events[2].version?.review?.checks.length, 4);
  assert.equal(same.calls.filter(call => call.method === 'model.repair.one').length, 1);
  assert.equal(same.calls.filter(call => call.method === 'model.review.one').length, 1);
  assert.ok(same.opened[0].signal.aborted);

  const newIssue = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: () => reviewReply(makeChecks({ 动作: 'issue' }), makeGeometry({ contact: 0, sole: 0 })),
  });
  const issueResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ contact: 2 }), limit: 3,
  }, signal, () => {}, newIssue.runtime);
  assert.equal(issueResult.bestSrc, SRC0);
  assert.match(issueResult.reason, /新增明确问题：动作/);

  const newDefect = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: () => reviewReply(makeChecks(), makeGeometry({ contact: 2, sole: 0 })),
  });
  const defectResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ sole: -1 }), limit: 3,
  }, signal, () => {}, newDefect.runtime);
  assert.equal(defectResult.bestSrc, SRC0);
  assert.match(defectResult.reason, /新增几何缺陷：手部与裤腿穿模/);
});

test('复验后只剩 uncertain 时停止，但不计为通过', async () => {
  const { runtime } = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: () => reviewReply(makeChecks({ 动作: 'uncertain' }), makeGeometry({ contact: 0, sole: 0 })),
  });
  const events: unknown[] = [];
  const result = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ contact: 2 }), limit: 3,
  }, new AbortController().signal, event => events.push(event), runtime);
  assert.equal(result.bestSrc, SRC1);
  assert.match(result.reason, /无法确定项：动作、保真度/);
  assert.match(result.reason, /不计为通过/);
  assert.equal(events.length, 3);
});

test('服务端停止、修复失败与复验失败均保留已有版本且说明原因', async () => {
  const signal = new AbortController().signal;
  const stopped = fakeRuntime({ repair: () => ({ stopped: 'M4 未返回可应用修改' }) });
  const stopEvents: { phase: string; round: number; version?: Version }[] = [];
  const stopResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ contact: 2 }), limit: 3,
  }, signal, event => stopEvents.push(event), stopped.runtime);
  assert.equal(stopResult.bestSrc, SRC0);
  assert.equal(stopResult.reason, 'M4 未返回可应用修改');
  assert.deepEqual(stopEvents.map(event => [event.phase, event.round]), [['repair', 1], ['done', 1]]);
  assert.equal(stopEvents[1].version, undefined);
  assert.equal(stopped.calls.length, 1);
  assert.equal(stopped.opened.length, 0);

  const reviewError = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: () => { throw new Error('M4 暂不可用'); },
  });
  const failEvents: { phase: string; round: number; version?: Version }[] = [];
  const failResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ contact: 2 }), limit: 3,
  }, signal, event => failEvents.push(event), reviewError.runtime);
  assert.equal(failResult.bestSrc, SRC0);
  assert.match(failResult.reason, /第 1 轮复验失败：M4 暂不可用/);
  assert.deepEqual(failEvents.map(event => [event.phase, event.round]), [
    ['repair', 1], ['review', 1], ['done', 1],
  ]);
  assert.equal(failEvents[2].version?.src, SRC1);
  assert.equal(failEvents[2].version?.review, undefined);
  assert.equal(reviewError.calls.filter(call => call.method === 'model.review.one').length, 1);
  assert.ok(reviewError.opened[0].signal.aborted);

  const repairError = fakeRuntime({ repair: () => { throw new Error('模型服务异常'); } });
  const repairFailEvents: { phase: string; round: number }[] = [];
  const repairFailResult = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
    geometry: makeGeometry({ contact: 2 }), limit: 3,
  }, signal, event => repairFailEvents.push(event), repairError.runtime);
  assert.equal(repairFailResult.bestSrc, SRC0);
  assert.match(repairFailResult.reason, /第 1 轮修复失败：模型服务异常/);
  assert.deepEqual(repairFailEvents.map(event => event.phase), ['repair', 'done']);
});

test('复验中途取消及时抛出 AbortError 并释放资源、不发送 done', async () => {
  const controller = new AbortController();
  const { runtime, calls, opened } = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, before: params.checks as Check[],
      }),
    }),
    review: (_params, signal) => new Promise((_, reject) => {
      const onAbort = () => {
        const error = new Error('请求已取消');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      controller.abort();
    }),
  });
  const events: { phase: string }[] = [];
  await assert.rejects(
    () => runRepairLoop({
      src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
      geometry: makeGeometry({ contact: 2 }), limit: 3,
    }, controller.signal, event => events.push(event), runtime),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.deepEqual(events.map(event => event.phase), ['repair', 'review']);
  assert.equal(calls.filter(call => call.method === 'model.review.one').length, 1);
  assert.equal(opened.length, 1);
  assert.ok(opened[0].signal.aborted);
});

test('reviewVersion 手动复验单版并校验版本、复验结果与 repairId', async () => {
  const version = makeVersion({ round: 1, parentSrc: SRC0, src: SRC1, limit: 3, runId: RUN_ID });
  const reply = reviewReply(makeChecks(), makeGeometry({ contact: 0, sole: 0 }), { requestId: 'req-v', tokens: 7 });
  const { runtime, calls, opened, boards } = fakeRuntime({
    review: () => reply,
    board: () => ({ frames: [1], board: 'QUJD', reference: 'QUJD' }),
  });
  const signal = new AbortController().signal;
  const reviewed = await reviewVersion(version, DESIGN, '33333333-3333-4333-8333-333333333333', signal, runtime);
  assert.equal(reviewed.id, version.id);
  assert.deepEqual(reviewed.patch, version.patch);
  assert.equal(reviewed.review?.requestId, 'req-v');
  assert.equal(reviewed.review?.tokens, 7);
  assert.equal(reviewed.review?.checks.length, 4);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'model.review.one');
  assert.deepEqual(calls[0].params.inspection, { src: SRC1, key: KEY });
  assert.equal(calls[0].params.repairId, version.id);
  assert.equal(calls[0].params.projectId, '33333333-3333-4333-8333-333333333333');
  assert.equal(calls[0].params.reference, 'QUJD');
  assert.deepEqual(boards[0].design, {
    sheet: DESIGN.sheet, look: 1, style: 'casual', layout: 'atlas126', outfit: 0,
  });
  assert.equal(opened[0].src, SRC1);
  assert.ok(opened[0].signal.aborted);

  await assert.rejects(
    () => reviewVersion(reviewed, DESIGN, undefined, signal, runtime),
    /已有复验结果/,
  );
  assert.equal(calls.length, 1);

  const unsupported = makeVersion({ round: 1, parentSrc: SRC0, src: SRC1, key: 'studio:plan:x', action: '说话' });
  await assert.rejects(
    () => reviewVersion(unsupported, undefined, undefined, signal, runtime),
    /仅支持/,
  );
  assert.equal(calls.length, 1);

  const badFrame = fakeRuntime({
    review: () => reviewReply(makeChecks().map(item => ({ ...item, frame: 2 })), makeGeometry({ sole: 0 })),
  });
  await assert.rejects(
    () => reviewVersion(version, undefined, undefined, signal, badFrame.runtime),
    /未抽样的帧号/,
  );

  const badInspection = fakeRuntime({
    review: () => reviewReply(makeChecks(), {
      supported: true, samples: 120, hz: 60, sole: { minCm: 0, frame: 1, flightCm: 0 },
    } as unknown as GeometryReport),
  });
  await assert.rejects(
    () => reviewVersion(version, undefined, undefined, signal, badInspection.runtime),
    /本机几何结果无效/,
  );
  assert.ok(badInspection.opened[0].signal.aborted);
});

test('listRepairs 读取持久版本并拒绝损坏的版本数据', async () => {
  const signal = new AbortController().signal;
  const v1 = makeVersion({ round: 1, parentSrc: SRC0, src: SRC1, limit: 2 });
  const v2 = makeVersion({ round: 2, parentSrc: SRC1, src: SRC2, limit: 2, patch: { liftCm: 2 } });
  const good = fakeRuntime({ list: () => ({ versions: [v1, v2] }) });
  const versions = await listRepairs(SRC0, KEY, signal, good.runtime);
  assert.deepEqual(versions, [v1, v2]);
  assert.equal(good.calls.length, 1);
  assert.equal(good.calls[0].method, 'model.repair.list');
  assert.deepEqual(good.calls[0].params, { baseSrc: SRC0, key: KEY });

  const cases: [unknown, RegExp][] = [
    [{ versions: 'bad' }, /格式无效/],
    [{ versions: [{ ...v1, patch: { liftCm: 5 } }] }, /liftCm/],
    [{ versions: [{ ...v1, patch: { foo: 1 } }] }, /未知修复字段/],
    [{ versions: [{ ...v1, patch: { refit: true } }] }, /refit/],
    [{ versions: [{ ...v1, patch: {} }] }, /修复补丁为空/],
    [{ versions: [{ ...v1, id: 'not-uuid' }] }, /id 无效/],
    [{ versions: [{ ...v1, round: 4 }] }, /round 超过 limit/],
    [{ versions: [{ ...v1, review: { model: 'MiniMax-M4', checks: makeChecks().slice(0, 3) } }] }, /未包含全部四项检查/],
    [{ versions: [{ ...v1, review: { model: 'MiniMax-M4', checks: makeChecks(), inspection: { supported: true, samples: 1, hz: 60 } } }] }, /本机几何结果无效/],
  ];
  for (const [payload, pattern] of cases) {
    const bad = fakeRuntime({ list: () => payload });
    await assert.rejects(() => listRepairs(SRC0, KEY, signal, bad.runtime), pattern);
  }
});

test('可靠几何缺陷判定与改进比较优先几何、拒绝新增问题与退化', () => {
  assert.deepEqual(geometryDefects({ supported: false, reason: '不支持' }, KEY, ACTION), []);
  assert.deepEqual(geometryDefects(makeGeometry({ sole: -0.5, contact: 2 }), KEY, ACTION).map(item => item.kind), [
    'contact', 'sole',
  ]);
  assert.deepEqual(geometryDefects(makeGeometry({ ankle: 3.1 }), KEY, ACTION).map(item => item.kind), ['crouch-foot']);
  assert.deepEqual(geometryDefects(makeGeometry({ ankle: 3.1 }), 'talk', '说话'), []);
  assert.deepEqual(geometryDefects(makeGeometry({ ankle: 3 }), KEY, ACTION), []);
  assert.deepEqual(geometryDefects(makeGeometry({ opposition: 0.9 }), 'walk', '走路').map(item => item.kind), [
    'opposition',
  ]);
  assert.deepEqual(geometryDefects(makeGeometry({ opposition: GAIT_OPPOSITION_LIMIT }), 'walk', '走路'), []);
  assert.deepEqual(geometryDefects(makeGeometry({ opposition: -0.99 }), 'walk', '走路'), []);
  assert.deepEqual(geometryDefects(makeGeometry({ opposition: 0.9 }), KEY, ACTION), []);

  const before = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 2, sole: -1 }),
    KEY, ACTION,
  );
  const geometryImproved = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 0, sole: -1 }),
    KEY, ACTION,
  );
  assert.equal(decideRound(before, geometryImproved).accept, true);

  const same = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 2, sole: -1 }),
    KEY, ACTION,
  );
  const sameVerdict = decideRound(before, same);
  assert.equal(sameVerdict.accept, false);
  assert.match(sameVerdict.reason, /问题未改善/);

  const newIssue = evaluateState(
    makeChecks({ 动作: 'issue' }),
    makeGeometry({ contact: 0, sole: 0 }),
    KEY, ACTION,
  );
  const issueVerdict = decideRound(before, newIssue);
  assert.equal(issueVerdict.accept, false);
  assert.match(issueVerdict.reason, /新增明确问题：动作/);

  const newDefect = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 2, sole: 0, ankle: 5 }),
    KEY, ACTION,
  );
  const defectVerdict = decideRound(before, newDefect);
  assert.equal(defectVerdict.accept, false);
  assert.match(defectVerdict.reason, /新增几何缺陷/);

  const worseChecks = evaluateState(
    makeChecks({ 穿模: 'issue', 协调: 'uncertain' }),
    makeGeometry({ contact: 2, sole: -1 }),
    KEY, ACTION,
  );
  assert.match(decideRound(before, worseChecks).reason, /检查结果退化/);

  const unknownGeometry = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    { supported: false, reason: '暂不可用' },
    KEY, ACTION,
  );
  assert.match(decideRound(before, unknownGeometry).reason, /无法确认几何缺陷改善/);
});

test('逐项比较几何缺陷：不能相互抵销，测量消失不算改善', () => {
  const before = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 4, sole: -2 }),
    KEY, ACTION,
  );
  const mixed = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 0, sole: -3 }),
    KEY, ACTION,
  );
  const mixedVerdict = decideRound(before, mixed);
  assert.equal(mixedVerdict.accept, false);
  assert.match(mixedVerdict.reason, /几何缺陷加重：鞋底穿地/);

  const improved = evaluateState(
    makeChecks({ 穿模: 'issue' }),
    makeGeometry({ contact: 3, sole: -1.5 }),
    KEY, ACTION,
  );
  assert.equal(decideRound(before, improved).accept, true);

  const missingMeasurement = evaluateState(
    makeChecks(),
    makeGeometry({ sole: -2 }),
    KEY, ACTION,
  );
  const missingVerdict = decideRound(before, missingMeasurement);
  assert.equal(missingVerdict.accept, false);
  assert.match(missingVerdict.reason, /几何测量缺失，不能确认改善：手部与裤腿穿模/);
});

test('裙摆目标与未检测、M4 波动不得宣称几何改善', async () => {
  const skirt = makeGeometry({ contact: 3, contactTarget: 'skirt', sole: 0 });
  assert.match(decideRound(
    evaluateState(makeChecks({ 穿模: 'issue' }), makeGeometry({ contact: 3, contactTarget: 'skirt', sole: -1 }), KEY, ACTION),
    evaluateState(makeChecks({ 穿模: 'issue' }), skirt, KEY, ACTION),
  ).reason, /可靠几何缺陷改善/);
  const missing = decideRound(
    evaluateState(makeChecks({ 穿模: 'issue' }), makeGeometry({ contact: 3, contactTarget: 'skirt' }), KEY, ACTION),
    evaluateState(makeChecks(), makeGeometry({ sole: 0 }), KEY, ACTION),
  );
  assert.equal(missing.accept, false);
  assert.match(missing.reason, /几何测量缺失，不能确认改善：手部与裙摆穿模/);

  const sameGeometry = decideRound(
    evaluateState(makeChecks({ 穿模: 'issue' }), makeGeometry({ contact: 2 }), KEY, ACTION),
    evaluateState(makeChecks(), makeGeometry({ contact: 2 }), KEY, ACTION),
  );
  assert.equal(sameGeometry.accept, true);
  assert.match(sameGeometry.reason, /M4 评价变化/);
  assert.match(sameGeometry.reason, /不宣称几何改善/);

  const uncovered = evaluateState(makeChecks(), makeGeometry({ sole: 0 }), KEY, ACTION);
  assert.ok(uncovered.uncovered.some(item => /手部穿衣物/.test(item)));
  const signal = new AbortController().signal;
  const { runtime, calls } = fakeRuntime();
  const clean = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION, checks: makeChecks(),
    geometry: makeGeometry({ sole: 0 }), limit: 3,
  }, signal, () => {}, runtime);
  assert.match(clean.reason, /未检测/);
  assert.match(clean.reason, /不计为通过/);
  assert.doesNotMatch(clean.reason, /已通过|问题已消除/);
  assert.equal(calls.length, 0);
});

test('复验时把上一版明确几何异常帧传给对照板', async () => {
  const version = makeVersion({ round: 1, parentSrc: SRC0, src: SRC1, limit: 3, runId: RUN_ID });
  const reply = reviewReply(makeChecks(), makeGeometry({ contact: 0, sole: 0 }));
  const { runtime, boards } = fakeRuntime({
    review: () => reply,
    board: () => ({ frames: [1], board: 'QUJD' }),
  });
  await reviewVersion(
    version, DESIGN, undefined, new AbortController().signal, runtime,
    makeGeometry({ contact: 2, sole: 0 }),
  );
  assert.deepEqual(boards[0].emphasis, [2]);
});

test('无几何测量时明确本机几何不可用，uncertain 不计为通过且使用中文表述', async () => {
  const signal = new AbortController().signal;
  const { runtime, calls } = fakeRuntime();
  const noGeometry = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION,
    checks: makeChecks(),
    limit: 3,
  }, signal, () => {}, runtime);
  assert.equal(noGeometry.bestSrc, SRC0);
  assert.match(noGeometry.reason, /本机几何测量不可用/);
  assert.doesNotMatch(noGeometry.reason, /问题已消除|无需修复|issue/);
  assert.equal(calls.length, 0);

  const uncertain = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION,
    checks: makeChecks({ 动作: 'uncertain' }),
    limit: 3,
  }, signal, () => {}, runtime);
  assert.match(uncertain.reason, /本机几何测量不可用/);
  assert.match(uncertain.reason, /无法确定项：动作/);
  assert.match(uncertain.reason, /不计为通过/);
  assert.doesNotMatch(uncertain.reason, /issue|已消除/);

  const repaired = fakeRuntime({
    repair: params => ({
      version: makeVersion({
        runId: String(params.runId), round: 1, parentSrc: SRC0, src: SRC1, limit: 3,
        before: params.checks as Check[],
      }),
    }),
    review: () => reviewReply(makeChecks()),
  });
  const result = await runRepairLoop({
    src: SRC0, key: KEY, action: ACTION,
    checks: makeChecks({ 穿模: 'issue' }),
    limit: 3,
  }, signal, () => {}, repaired.runtime);
  assert.equal(result.bestSrc, SRC1);
  assert.match(result.reason, /第 1 轮复验后/);
  assert.match(result.reason, /本机几何测量不可用/);
  assert.doesNotMatch(result.reason, /问题已消除|issue/);
});

test('复验前核对版本串版字段并保留当前最佳版本', async () => {
  type VersionOptions = Parameters<typeof makeVersion>[0];
  const cases: [string, Partial<VersionOptions>, RegExp][] = [
    ['runId', { runId: uuid(999) }, /运行编号/],
    ['baseSrc', { baseSrc: SRC2 }, /起点模型/],
    ['parentSrc', { parentSrc: SRC2 }, /输入模型/],
    ['round', { round: 2 }, /轮次/],
    ['limit', { limit: 2 }, /轮次上限/],
    ['key', { key: 'walk' }, /动作标识/],
    ['action', { action: '走路' }, /动作名称/],
  ];
  for (const [field, override, pattern] of cases) {
    const events: { phase: string; round: number }[] = [];
    const fake = fakeRuntime({
      repair: params => ({
        version: makeVersion({
          runId: String(params.runId),
          round: Number(params.round),
          limit: Number(params.limit),
          baseSrc: String(params.baseSrc),
          parentSrc: String(params.src),
          src: SRC1,
          before: params.checks as Check[],
          ...override,
        } as VersionOptions),
      }),
    });
    const result = await runRepairLoop({
      src: SRC0, key: KEY, action: ACTION, checks: makeChecks({ 穿模: 'issue' }),
      geometry: makeGeometry({ contact: 2 }), limit: 3,
    }, new AbortController().signal, event => events.push(event), fake.runtime);
    assert.equal(result.bestSrc, SRC0, field + ' 串版时不应采用新版本');
    assert.match(result.reason, /第 1 轮修复失败/);
    assert.match(result.reason, pattern);
    assert.equal(fake.calls.filter(call => call.method === 'model.review.one').length, 0, field + ' 串版时不应发起复验');
    assert.equal(fake.opened.length, 0, field + ' 串版时不应渲染新版本');
    assert.deepEqual(events.map(event => event.phase), ['repair', 'done']);
  }
});
