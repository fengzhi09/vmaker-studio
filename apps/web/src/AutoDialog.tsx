import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, SyntheticEvent } from 'react';
import {
  FPS, ImageAssetSchema, LibrarySchema, ModelLibrarySchema, PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M, ProjectSchema, totalFrames,
  type AutoWorkflowOptions, type LibraryAsset, type ModelAsset, type Project, type PropReconstructionViews,
} from '@vmaker/shared';
import { autoExportEnabled, exportNativeMp4, imagePrompt, planAutomatic, planExtensions, runAutomatic, validateSavedProject } from './automatic';
import { buildModelFromImage } from './imageTo3d';
import type { Editor } from './editor';
import { animationLook, animationParams, missingVisual, videoPrompt } from './generation';
import { allCharacters, characterReferenceIds } from './cinemaPrompt';
import { InfoHint } from './InfoHint';
import { ImageReference } from './ImageReference';
import { writeActive } from './projectUtils';
import {
  PROP_MODEL_ENGINE_CHOICES,
  PROP_MODEL_ENGINE_LABELS,
  assertPropEngineAvailable,
  isStaticPropEngine,
  isThreeViewReconstructedProp,
  propEngineHelp,
  propEngineTitle,
  propImageId,
  propReconstructionViewsOf,
  propSheetQualified,
  PROP_STRUCTURE_SHEET_PURPOSE,
  propStructureSheetPrompt,
  reconstructPropMesh,
  resolvePropModelEngine,
  type PropModelEngine,
} from './propReconstruction';
import { rpc } from './rpc';
import { usageContext, type GenerationStart } from './usage';
import { CompletedUsage } from './UsageDialog';
import {
  STAGE_DETAILS,
  STAGE_DETAIL_LABELS,
  isMusicVideoWorkflow,
  isStageWorkflow,
  parseStageBrief,
  stageAssetIdentityMatches,
  stageAssetMatches,
  stageBriefError,
  stageDetailOf,
  stageScopeKey,
  targetSecondsOf,
  type StageDetail,
  type StageWorkflowOptions,
} from './stageBrief';
import {
  assetDetailOf,
  findRepackCandidates,
  initialStageFormState,
  repackBuildPayload,
  replaceProjectAssetReferences,
  targetModelName,
  type RepackableAsset,
} from './autoRepack';
import './AutoDialog.css';

type Phase = 'confirm' | 'running' | 'checkpoint' | 'stopping' | 'done' | 'stopped' | 'error';
type ExportState = 'idle' | 'running' | 'done' | 'error' | 'cancelled';
type AutoWorkflowExt = StageWorkflowOptions & { autoExport?: boolean };
type ExportResult = { url: string; frames: number; projectName: string };
type Status = { image: string; tts: string; reason: string; video?: string; videoEngine?: string };
type Plan = ReturnType<typeof planAutomatic>;
type SceneAsset = Extract<LibraryAsset, { kind: 'scene' }>;
type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;

function collectCheckpointAssets(project: Project): { scenes: SceneAsset[]; characters: CharacterAsset[] } {
  const scenes = new Map<string, SceneAsset>();
  const characters = new Map<string, CharacterAsset>();
  for (const shot of project.shots) {
    if (shot.cinema?.sceneAsset) scenes.set(shot.cinema.sceneAsset.id, shot.cinema.sceneAsset);
    for (const c of allCharacters(shot.cinema)) characters.set(c.id, c);
  }
  return { scenes: [...scenes.values()], characters: [...characters.values()] };
}

const VOICE = 'male-qn-qingse';
const SPEED = 1;
const PLAN_FAIL = '无法计算预计调用次数，请检查工程数据后重试';

function targetSecondsErrorOrHint(target: number | undefined, error: string): string | null {
  if (error || target === undefined) return null;
  return `已填写目标总时长 ${target} 秒；配音优先完整不截断，空间不足时会提示。`;
}

export type ReusableStageAsset = {
  id: string;
  role: '场景' | '人物' | '道具';
  name: string;
  detail: string;
  exact: boolean;
  hasImage: boolean;
  hasModel: boolean;
};

const ROLE_LABEL: Record<'scene' | 'person' | 'prop', ReusableStageAsset['role']> = {
  scene: '场景', person: '人物', prop: '道具',
};

export const UNIFIED_DEFAULT_DETAIL: StageDetail = 'high';

/** 统一布景未指定或非法精细度时统一推断为 high；有效已存档（含 medium）保持原值。 */
export function resolveUnifiedDetail(value: unknown): StageDetail {
  return stageDetailOf(value, UNIFIED_DEFAULT_DETAIL);
}

export function normalizeStageWorkflowDetails(workflow?: StageWorkflowOptions): StageWorkflowOptions | undefined {
  if (!workflow) return undefined;
  return {
    ...workflow,
    ...(workflow.sceneDetail !== undefined ? { sceneDetail: resolveUnifiedDetail(workflow.sceneDetail) } : {}),
    ...(workflow.modelDetail !== undefined ? { modelDetail: resolveUnifiedDetail(workflow.modelDetail) } : {}),
    ...(workflow.propEngine !== undefined ? { propEngine: resolvePropModelEngine(workflow.propEngine) } : {}),
  };
}

/** 同项目（或同剧集）素材库中与本次统一 3D 布景设定匹配、可复用的已入库资产。 */
export function collectReusableStageAssets(
  project: Pick<Project, 'id'> & { series?: { name?: string } },
  workflow: StageWorkflowOptions | undefined,
  assets: LibraryAsset[],
): ReusableStageAsset[] {
  if (!workflow || !isStageWorkflow(workflow)) return [];
  let items: ReturnType<typeof parseStageBrief>;
  try {
    items = parseStageBrief(workflow.stageBrief ?? '');
  } catch {
    return [];
  }
  const scope = stageScopeKey(project, workflow);
  const sceneDetail = resolveUnifiedDetail(workflow.sceneDetail);
  const modelDetail = resolveUnifiedDetail(workflow.modelDetail);
  const seen = new Set<string>();
  const result: ReusableStageAsset[] = [];
  for (const item of items) {
    const detail = item.role === 'scene' ? sceneDetail : modelDetail;
    const asset = assets.find((a) => stageAssetIdentityMatches(a, item, scope));
    if (!asset || seen.has(asset.id)) continue;
    seen.add(asset.id);
    const exact = stageAssetMatches(asset, item, detail, scope);
    const storedDetail = stageDetailOf('detail' in asset ? asset.detail : undefined, 'high');
    if (asset.kind === 'scene') {
      result.push({
        id: asset.id, role: ROLE_LABEL[item.role], name: asset.name, detail: storedDetail,
        exact, hasImage: Boolean(asset.image?.id), hasModel: Boolean(asset.modelSrc),
      });
    } else if (asset.kind === 'character') {
      const isProp = item.role === 'prop' || asset.assetRole === 'prop';
      result.push({
        id: asset.id, role: ROLE_LABEL[item.role], name: asset.name, detail: storedDetail,
        exact,
        hasImage: Boolean(isProp ? propImageId(asset) : (asset.portrait?.id || asset.design?.sheet)),
        hasModel: Boolean(asset.modelSrc || (!isProp && asset.design?.src)),
      });
    }
  }
  return result;
}

/** 统一 3D running 阶段：根据真实步骤文案判断当前阶段（0 参考图 / 1 3D 建模 / 2 逐镜拍摄 / 3 配音或按歌剪辑）。 */
export function unifiedStageStepIndex(step: string): number {
  const s = step.trim();
  if (!s) return -1;
  if (/第\s*\d+\s*镜/.test(s)) return /配音|朗读|语音|延长/.test(s) ? 3 : 2;
  if (/配音|朗读|语音/.test(s)) return 3;
  if (/剪辑|对齐/.test(s)) return 3;
  if (/逐镜|拍摄|3D 动画/.test(s)) return 2;
  if (/参考图|概念图|定妆图|设计图/.test(s)) return 0;
  if (/3D|建模|拟合|重建|构建|模型|骨骼|GLB|CAD|Tripo|道具|场景|人物/.test(s)) return 1;
  return -1;
}

function exportFileName(name: string): string {
  const cleaned = name.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'vmaker').slice(0, 60) + '.mp4';
}

export function formatStageSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0';
  const rounded = Math.round(seconds * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function readPlan(project: Project, workflow?: StageWorkflowOptions): Plan | null {
  try {
    const plan = planAutomatic(project, workflow);
    if (!Object.values(plan).every((count) => Number.isInteger(count) && count >= 0)) return null;
    return plan;
  } catch {
    return null;
  }
}
function readExtensions(project: Project): number {
  try {
    const count = planExtensions(project);
    return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  } catch {
    return 0;
  }
}
function readStatus(raw: unknown): Status | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.image !== 'string' || typeof obj.tts !== 'string') return null;
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  const video = typeof obj.video === 'string' ? obj.video.trim() : undefined;
  const videoEngine = typeof obj.videoEngine === 'string' ? obj.videoEngine.trim() : '';
  return { image: obj.image.trim(), tts: obj.tts.trim(), reason, ...(video !== undefined ? { video } : {}), videoEngine };
}
async function saveProjectFirst(project: Project, signal?: AbortSignal): Promise<Project> {
  const parsed = ProjectSchema.safeParse(project);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error('保存失败：项目数据无效' + (first?.message ? '：' + first.message : ''));
  }
  let raw: unknown;
  try {
    raw = await rpc<unknown>('project.save.one', { project: parsed.data }, signal ? { signal } : {});
  } catch (err) {
    throw new Error('保存失败：' + errorText(err, '未知错误'));
  }
  try {
    return validateSavedProject(raw, project);
  } catch (err) {
    throw new Error('保存失败：' + errorText(err, '服务端返回数据无效'));
  }
}
function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}
function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}
function parseRemoteProject(raw: unknown): Project | null {
  let candidate: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (!('shots' in record) && 'project' in record) candidate = record.project;
  }
  const parsed = ProjectSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
async function verifySavedRevision(project: Project, signal: AbortSignal): Promise<void> {
  const guide = '请关闭后重新打开该工程，再确认自动制作；本次不会调用模型。';
  let raw: unknown;
  try {
    raw = await rpc<unknown>('project.get.one', { id: project.id }, { signal });
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new Error('读取工程版本失败：' + errorText(err, '未知错误') + '。' + guide);
  }
  const remote = parseRemoteProject(raw);
  if (!remote) throw new Error('读取到的工程数据无效，无法确认当前版本。' + guide);
  if (remote.id !== project.id) throw new Error('服务端返回了其他工程的数据。' + guide);
  if (remote.revision !== project.revision) throw new Error('工程已在其他窗口更新，当前版本已过期。' + guide);
}
export function AutoDialog({ e, startNow, startedAt, workflow: workflowProp, onEnterCut3d, onClose }: {
  e: Editor; startNow: boolean; startedAt?: number; workflow?: AutoWorkflowExt; onEnterCut3d?: (openObjects: boolean) => void; onClose: () => void;
}) {
  const normalizedWorkflowProp = normalizeStageWorkflowDetails(workflowProp);
  const [stageInit] = useState(() => initialStageFormState(e.project, normalizedWorkflowProp));
  const [stageEnabled, setStageEnabled] = useState(() => stageInit.stageEnabled);
  const [stageText, setStageText] = useState(() => stageInit.stageBrief);
  const [stageTarget, setStageTarget] = useState(() => stageInit.targetSeconds);
  const [stageSceneDetail, setStageSceneDetail] = useState<StageDetail>(() => stageInit.sceneDetail);
  const [stageModelDetail, setStageModelDetail] = useState<StageDetail>(() => stageInit.modelDetail);
  const [stageSinglePortrait, setStageSinglePortrait] = useState(() => stageInit.singlePortrait);
  const [stagePropEngine, setStagePropEngine] = useState<PropModelEngine>(() => resolvePropModelEngine(workflowProp?.propEngine));
  const [stageAutoExport, setStageAutoExport] = useState(() => workflowProp?.autoExport === true);
  const stageError = stageEnabled ? stageBriefError(stageText) : '';
  const stageTargetTrim = stageTarget.trim();
  const stageTargetNum = stageTargetTrim === '' ? undefined : Number(stageTargetTrim);
  const stageTargetError = stageTargetTrim !== '' && (stageTargetNum === undefined || !Number.isFinite(stageTargetNum) || stageTargetNum < 1 || stageTargetNum > 600)
    ? '目标总时长需为 1 到 600 秒，或留空自动'
    : '';
  const stageBlocked = stageEnabled && (Boolean(stageError) || Boolean(stageTargetError));
  const workflow: AutoWorkflowExt | undefined = normalizedWorkflowProp || stageEnabled
    ? {
        ...(normalizedWorkflowProp ?? { modeId: stageInit.modeId, scriptText: '' }),
        autoExport: stageAutoExport,
        ...(stageEnabled
          ? {
              stageBrief: stageText,
              sceneDetail: stageSceneDetail,
              modelDetail: stageModelDetail,
              singlePortrait: stageSinglePortrait,
              propEngine: stagePropEngine,
              ...(stageTargetNum !== undefined && !stageTargetError ? { targetSeconds: stageTargetNum } : {}),
            }
          : { stageBrief: undefined, targetSeconds: undefined, singlePortrait: undefined, propEngine: undefined }),
      }
    : undefined;
  const [generation, setGeneration] = useState<GenerationStart>();
  const [snap] = useState(() => ({ id: e.project.id, name: e.project.name, shots: e.project.shots.length }));
  const [phase, setPhase] = useState<Phase>(startNow ? 'running' : 'confirm');
  const [initialPlan] = useState<Plan | null>(() => readPlan(e.project, workflow));
  // 确认页清单必须与当前表单同一次 render 同步更新，不能等 effect 异步回填。
  const confirmPlan = useMemo(
    () => (phase === 'confirm' ? readPlan(e.project, workflow) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [phase, e.project, stageEnabled, stageText, stageTarget, stageSceneDetail, stageModelDetail, stageSinglePortrait, stagePropEngine],
  );
  // 进入运行后冻结确认时的计划快照，避免制作进度变化改写总调用数。
  const planSnapshotRef = useRef<Plan | null>(initialPlan);
  if (phase === 'confirm') planSnapshotRef.current = confirmPlan;
  const plan = phase === 'confirm' ? confirmPlan : planSnapshotRef.current;
  const [extensions, setExtensions] = useState(() => readExtensions(e.project));
  const planError = phase === 'confirm' && !confirmPlan ? (stageEnabled ? (stageError || stageTargetError || PLAN_FAIL) : PLAN_FAIL) : '';
  const [step, setStep] = useState(startNow ? '正在准备自动制作…' : '');
  const [completed, setCompleted] = useState(0);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState('');
  const [checkpointProject, setCheckpointProject] = useState<Project | null>(null);
  const [checkpointPaused, setCheckpointPaused] = useState(false);
  const [checkpointLeft, setCheckpointLeft] = useState(workflow?.checkpointSeconds ?? 15);
  const [checkpointBusy, setCheckpointBusy] = useState('');
  const [checkpointErr, setCheckpointErr] = useState('');
  const [checkpointNote, setCheckpointNote] = useState('');
  const [repacking, setRepacking] = useState(false);
  const [repackPick, setRepackPick] = useState<{ kind: 'scene' | 'prop'; assetId: string; assetName: string; candidates: ModelAsset[] } | null>(null);
  const [libraryAssets, setLibraryAssets] = useState<LibraryAsset[] | null>(null);
  const [libraryErr, setLibraryErr] = useState('');
  const [exportState, setExportState] = useState<ExportState>('idle');
  const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(null);
  const [exportQueuePosition, setExportQueuePosition] = useState<number | null>(null);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [exportError, setExportError] = useState('');

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const eRef = useRef(e);
  const onCloseRef = useRef(onClose);
  const workflowRef = useRef(workflow);
  workflowRef.current = workflow;
  const projectIdRef = useRef(snap.id);
  const controllerRef = useRef<AbortController | null>(null);
  const exportControllerRef = useRef<AbortController | null>(null);
  const repackControllerRef = useRef<AbortController | null>(null);
  const checkpointResolverRef = useRef<((verdict: Project | 'stop') => void) | null>(null);
  const checkpointProjectRef = useRef<Project | null>(null);
  checkpointProjectRef.current = checkpointProject;
  const startedRef = useRef(false);
  const mountedRef = useRef(false);
  const phaseRef = useRef<Phase>(phase);

  useEffect(() => {
    eRef.current = e;
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  const cancelAutoExport = useCallback(() => {
    const controller = exportControllerRef.current;
    if (!controller || controller.signal.aborted) return;
    controller.abort();
  }, []);
  const startAutoExport = useCallback(async (target: Project) => {
    if (exportControllerRef.current) return;
    if (eRef.current.project.id !== target.id) return;
    const controller = new AbortController();
    exportControllerRef.current = controller;
    setExportState('running');
    setExportResult(null);
    setExportError('');
    setExportQueuePosition(null);
    setExportProgress({ done: 0, total: totalFrames(target.shots) });
    try {
      const res = await exportNativeMp4(target, controller.signal, (done, total) => {
        if (!mountedRef.current || exportControllerRef.current !== controller) return;
        setExportQueuePosition(null);
        setExportProgress({ done, total });
      }, rpc, (position) => {
        if (!mountedRef.current || exportControllerRef.current !== controller) return;
        setExportQueuePosition(position);
      });
      if (controller.signal.aborted || !mountedRef.current || exportControllerRef.current !== controller) return;
      setExportResult({ url: res.url, frames: res.frames, projectName: target.name });
      setExportState('done');
      setExportQueuePosition(null);
      setExportProgress(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (controller.signal.aborted || isAbort(err)) {
        setExportState('cancelled');
        setExportQueuePosition(null);
        setExportProgress(null);
        return;
      }
      setExportError(errorText(err, '自动导出失败，请重试'));
      setExportState('error');
      setExportQueuePosition(null);
      setExportProgress(null);
    } finally {
      if (exportControllerRef.current === controller) exportControllerRef.current = null;
    }
  }, []);
  const begin = useCallback((skipVersionCheck = false) => {
    if (controllerRef.current) return;
    const editor = eRef.current;
    if (editor.project.id !== projectIdRef.current) {
      phaseRef.current = 'error';
      setPhase('error');
      setError('当前工程已切换，无法继续自动制作，请回到原工程重试');
      return;
    }
    startedRef.current = true;
    const start = startedAt ?? Date.now();
    setGeneration(previous => previous ?? { before: editor.project, startedAt: start });
    exportControllerRef.current?.abort();
    exportControllerRef.current = null;
    setExportState('idle');
    setExportQueuePosition(null);
    setExportProgress(null);
    setExportResult(null);
    setExportError('');
    const controller = new AbortController();
    controllerRef.current = controller;
    const projectId = projectIdRef.current;
    const startEditor = editor;
    phaseRef.current = 'running';
    setError('');
    setStep('正在准备自动制作…');
    setPhase('running');

    void (async () => {
      try {
        let current = startEditor.project;
        const needsSave = startEditor.dirty || current.revision === 0;
        if (needsSave) {
          if (mountedRef.current) setStep('正在保存当前工程…');
          current = await saveProjectFirst(current);
          if (eRef.current.project.id !== projectId) {
            controller.abort();
            if (mountedRef.current) {
              setStep('');
              phaseRef.current = 'stopped';
              setPhase('stopped');
              setError('当前工程已切换，自动制作已停止。');
            }
            return;
          }
          eRef.current.markSaved(current);
          writeActive(current.id);
          if (controller.signal.aborted) {
            if (!mountedRef.current) return;
            setStep('');
            phaseRef.current = 'stopped';
            setPhase('stopped');
            return;
          }
          if (mountedRef.current) setStep('正在检查模型绑定…');
        } else if (!(startNow && skipVersionCheck)) {
          if (mountedRef.current) setStep('正在核对工程版本…');
          await verifySavedRevision(current, controller.signal);
        }
        const result = await runAutomatic(
          current,
          controller.signal,
          (label) => {
            if (!controller.signal.aborted && mountedRef.current) setStep(label || '正在处理…');
          },
          (next, saved) => {
            if (next.id !== projectId || eRef.current.project.id !== projectId) return;
            if (saved) {
              eRef.current.markSaved(next);
              writeActive(next.id);
              if (mountedRef.current) setCompleted((n) => n + 1);
            } else {
              eRef.current.commit(next);
            }
          },
          rpc,
          workflowRef.current,
          (readyProject) => new Promise<Project | 'stop'>((resolve) => {
            if (!mountedRef.current || controller.signal.aborted) {
              resolve('stop');
              return;
            }
            const sec = Math.max(5, Math.min(120, Math.trunc(workflowRef.current?.checkpointSeconds ?? 15)));
            checkpointProjectRef.current = readyProject;
            setCheckpointProject(readyProject);
            setCheckpointPaused(false);
            setCheckpointLeft(sec);
            setCheckpointBusy('');
            setCheckpointErr('');
            setCheckpointNote('');
            setRepackPick(null);
            checkpointResolverRef.current = resolve;
            phaseRef.current = 'checkpoint';
            setPhase('checkpoint');
          }),
        );
        if (!mountedRef.current) return;
        setStep('');
        if (controller.signal.aborted || phaseRef.current === 'stopped') {
          phaseRef.current = 'stopped';
          setPhase('stopped');
          if (eRef.current.project.id !== projectId) setError('当前工程已切换，自动制作已停止。');
          return;
        }
        if (!result || result.id !== projectId) {
          phaseRef.current = 'error';
          setPhase('error');
          setError('自动制作返回了其他工程的结果，已拒绝写入当前工程');
          return;
        }
        phaseRef.current = 'done';
        setPhase('done');
        if (autoExportEnabled(workflowRef.current)) {
          // 自动导出以 runAutomatic 完整返回的 result 为准（含最后一镜与时长对齐）；
          // React 可能尚未把最终结果提交到编辑器，不能用 eRef.current.project 的旧同 ID 值。
          if (result.id !== projectId || eRef.current.project.id !== result.id) return;
          void startAutoExport(result);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setStep('');
        if (isAbort(err)) {
          phaseRef.current = 'stopped';
          setPhase('stopped');
          if (eRef.current.project.id !== projectId) setError('当前工程已切换，自动制作已停止。');
          return;
        }
        phaseRef.current = 'error';
        setPhase('error');
        setError(errorText(err, '自动制作失败，请稍后重试'));
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    })();
  }, [startedAt]);
  const stop = useCallback(() => {
    if (checkpointResolverRef.current) {
      const resolve = checkpointResolverRef.current;
      checkpointResolverRef.current = null;
      repackControllerRef.current?.abort();
      repackControllerRef.current = null;
      phaseRef.current = 'stopped';
      setPhase('stopped');
      controllerRef.current?.abort();
      resolve('stop');
      return;
    }
    const controller = controllerRef.current;
    if (!controller || controller.signal.aborted || phaseRef.current !== 'running') return;
    phaseRef.current = 'stopping';
    setPhase('stopping');
    setStep('正在停止，等待当前保存或请求结束…');
    controller.abort();
  }, []);
  const resumeFromCheckpoint = useCallback(() => {
    const resolve = checkpointResolverRef.current;
    const latest = checkpointProjectRef.current;
    if (!resolve || !latest) return;
    checkpointResolverRef.current = null;
    phaseRef.current = 'running';
    setPhase('running');
    setStep('资产已确认，正在逐镜拍摄 3D 画面…');
    resolve(latest);
  }, []);
  const pauseToScriptFromCheckpoint = useCallback(() => {
    const resolve = checkpointResolverRef.current;
    checkpointResolverRef.current = null;
    repackControllerRef.current?.abort();
    repackControllerRef.current = null;
    phaseRef.current = 'stopped';
    controllerRef.current?.abort();
    resolve?.('stop');
    eRef.current.setView('script');
    onCloseRef.current();
  }, []);
  useEffect(() => {
    if (phase !== 'checkpoint' || checkpointPaused || checkpointBusy) return;
    if (checkpointLeft <= 0) {
      resumeFromCheckpoint();
      return;
    }
    const timer = window.setTimeout(() => {
      setCheckpointLeft((n) => n - 1);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [phase, checkpointPaused, checkpointBusy, checkpointLeft, resumeFromCheckpoint]);

  const regenerateCheckpointAsset = useCallback(async (kind: 'scene' | 'character', assetId: string, rebuild3d: boolean) => {
    const cur = checkpointProjectRef.current;
    if (!cur || checkpointBusy) return;
    setCheckpointPaused(true);
    setCheckpointErr('');
    const { scenes, characters } = collectCheckpointAssets(cur);
    const target = kind === 'scene'
      ? scenes.find((s) => s.id === assetId)
      : characters.find((c) => c.id === assetId);
    if (!target) return;
    const req = new AbortController();
    try {
      let lib = LibrarySchema.parse(await rpc<unknown>('library.list.all', {}, { signal: req.signal }));
      let nextAsset: LibraryAsset = target;
      const activeWorkflow = workflowRef.current;
      if (kind === 'scene') {
        const sc = target as SceneAsset;
        const brief = sc.image?.brief ?? sc.description;
        let imageId = sc.image?.id;
        let imageModel = sc.image?.model;
        if (!rebuild3d || !imageId) {
          setCheckpointBusy(`正在重抽场景/产品图「${sc.name}」…`);
          const productSheet = activeWorkflow?.modeId === 'product-3d-cad' && !isStageWorkflow(activeWorkflow);
          const prompt = productSheet
            ? propStructureSheetPrompt(`${sc.name}：${brief}`)
            : `宽屏 16:9 影视舞台场景概念设定图，纯场景空镜无人物、无文字水印：${sc.name}，${brief}`;
          const img = ImageAssetSchema.parse(await rpc<unknown>('media.image.generate', {
            ...(productSheet ? { purpose: PROP_STRUCTURE_SHEET_PURPOSE } : {}),
            prompt: productSheet ? prompt : Array.from(prompt).slice(0, 1500).join(''),
            ...usageContext(cur.id),
          }, { signal: req.signal }));
          imageId = img.id;
          imageModel = img.model;
        }
        let modelSrc = sc.modelSrc;
        if (rebuild3d) {
          setCheckpointBusy(`正在重新构建「${sc.name}」3D 模型…`);
          const scDetail = resolveUnifiedDetail((sc as { detail?: unknown }).detail ?? activeWorkflow?.sceneDetail);
          const built = await buildModelFromImage({
            kind: 'scene',
            name: sc.name,
            ...(imageId ? { imageId } : {}),
            brief,
            engine: activeWorkflow?.sceneEngine ?? 'code',
            detail: scDetail,
            subject: 'scene',
            review: false,
            ...(sc.series ? { series: sc.series } : {}),
            projectId: cur.id,
            signal: req.signal,
            onProgress: (txt) => setCheckpointBusy(txt),
          });
          if (built.modelSrc) modelSrc = built.modelSrc;
        }
        nextAsset = {
          ...sc,
          ...(imageId ? { image: { id: imageId, model: imageModel ?? 'local', brief } } : {}),
          ...(modelSrc ? { modelSrc } : {}),
        };
      } else {
        const ch = target as CharacterAsset;
        const isProp = ch.assetRole === 'prop';
        const propEngine = resolvePropModelEngine(activeWorkflow?.propEngine);
        const staticProp = isProp && isStaticPropEngine(propEngine);
        const brief = ch.portrait?.brief ?? (isProp ? undefined : ch.design?.brief) ?? ch.description;
        const priorViews = isProp ? propReconstructionViewsOf(ch) : undefined;
        let portraitId = propImageId(ch);
        let portraitModel = ch.portrait?.model;
        const sheetQualified = propSheetQualified(ch, portraitId);
        let propViews: PropReconstructionViews | undefined = staticProp && sheetQualified ? priorViews : undefined;
        if (!rebuild3d || !portraitId || (staticProp && !sheetQualified)) {
          setCheckpointBusy(`正在重抽${isProp ? '道具结构设计稿' : '角色定妆图'}「${ch.name}」…`);
          const prompt = isProp
            ? propStructureSheetPrompt(`${ch.name}${ch.heightM !== undefined ? `，高度 ${ch.heightM} 米` : ''}：${brief}`)
            : `宽屏 16:9 影视人物全身正面定妆设定图，光线干净清晰、五官立体、服装完整无文字水印：${ch.name}，${brief}`;
          const img = ImageAssetSchema.parse(await rpc<unknown>('media.image.generate', {
            ...(isProp ? { purpose: PROP_STRUCTURE_SHEET_PURPOSE } : {}),
            prompt: isProp ? prompt : Array.from(prompt).slice(0, 1500).join(''),
            ...usageContext(cur.id),
          }, { signal: req.signal }));
          portraitId = img.id;
          portraitModel = img.model;
          propViews = staticProp ? { sheet: portraitId } : undefined;
        }
        let modelSrc = ch.modelSrc;
        let design = isProp ? undefined : ch.design;
        let nextPropReconstruction: CharacterAsset['propReconstruction'] = isProp ? ch.propReconstruction : undefined;
        const singlePerson = !isProp && activeWorkflow?.singlePortrait === true;
        const chDetail = resolveUnifiedDetail((ch as { detail?: unknown }).detail ?? activeWorkflow?.modelDetail);
        if (isProp) {
          if (staticProp && !rebuild3d) {
            // 只重抽结构设计稿时，旧模型不再对应当前结构设计稿，不冒充已解算结果；资产本身保留。
            modelSrc = undefined;
            nextPropReconstruction = portraitId ? { views: { sheet: portraitId }, detail: chDetail } : undefined;
          } else if (staticProp && rebuild3d) {
            if (!portraitId || !propViews) throw new Error('本机道具结构稿建模需要结构设计稿。');
            await assertPropEngineAvailable(propEngine, rpc, req.signal);
            setCheckpointBusy(`正在本机以「${propEngineTitle(propEngine)}」对道具「${ch.name}」做结构稿建模…`);
            const heightM = ch.heightM ?? PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M;
            const rec = await reconstructPropMesh({
              engine: propEngine, detail: chDetail, heightM, views: propViews, call: rpc, signal: req.signal,
            });
            const firstWarning = rec.warnings[0]?.trim().slice(0, 120);
            setCheckpointNote(`已本机重建道具「${ch.name}」静态网格（${rec.triangles} 三角面；回投 IoU 正 ${rec.iou.front.toFixed(2)} / 左 ${rec.iou.left.toFixed(2)} / 背 ${rec.iou.back.toFixed(2)}${rec.warnings.length ? `；提示 ${rec.warnings.length} 条${firstWarning ? `：${firstWarning}` : ''}` : ''}）。静态网格不代表动作/关节还原通过。`);
            modelSrc = rec.src;
            nextPropReconstruction = { views: propViews, detail: chDetail, result: rec };
          } else {
            // 切回可动参数或参数化重建：不沿用结构设计稿解算来源标记。
            nextPropReconstruction = undefined;
            if (rebuild3d) {
              setCheckpointBusy(`正在重新构建「${ch.name}」3D 道具…`);
              const built = await buildModelFromImage({
                kind: 'character',
                name: ch.name,
                ...(portraitId ? { imageId: portraitId } : {}),
                brief,
                engine: 'code',
                detail: chDetail,
                subject: 'prop',
                review: false,
                singlePortrait: false,
                ...(ch.series ? { series: ch.series } : {}),
                projectId: cur.id,
                signal: req.signal,
                onProgress: (txt) => setCheckpointBusy(txt),
              });
              if (built.modelSrc) modelSrc = built.modelSrc;
            }
          }
        } else if (rebuild3d) {
          setCheckpointBusy(singlePerson
            ? `正在以单张定妆图本机拟合「${ch.name}」3D 人物（不调用付费多视角）…`
            : `正在重新拟合「${ch.name}」3D 骨骼人物…`);
          const built = await buildModelFromImage({
            kind: 'character',
            name: ch.name,
            ...(portraitId ? { imageId: portraitId } : {}),
            brief,
            engine: 'character-rig',
            detail: chDetail,
            subject: 'person',
            review: false,
            singlePortrait: singlePerson,
            ...(ch.series ? { series: ch.series } : {}),
            projectId: cur.id,
            signal: req.signal,
            onProgress: (txt) => setCheckpointBusy(txt),
          });
          if (built.modelSrc) modelSrc = built.modelSrc;
          if (built.design) design = built.design;
          if (singlePerson) design = undefined;
        }
        const { design: _priorDesign, propReconstruction: _priorPropReconstruction, modelSrc: _priorModelSrc, ...chBase } = ch;
        const keepPriorDesign = !isProp && !singlePerson;
        nextAsset = {
          ...(keepPriorDesign ? ch : chBase),
          ...(portraitId ? { portrait: { id: portraitId, model: portraitModel ?? 'local', brief } } : {}),
          ...(keepPriorDesign && design ? { design } : {}),
          ...(modelSrc ? { modelSrc } : {}),
          ...(isProp && nextPropReconstruction ? { propReconstruction: nextPropReconstruction } : {}),
        };
      }
      lib = LibrarySchema.parse(await rpc<unknown>('library.save.one', { revision: lib.revision, asset: nextAsset }, { signal: req.signal }));
      void lib;
      const updatedShots = cur.shots.map((shot) => {
        if (!shot.cinema) return shot;
        if (kind === 'scene' && shot.cinema.sceneAsset?.id === assetId) {
          const sc = nextAsset as SceneAsset;
          return {
            ...shot,
            cinema: {
              ...shot.cinema,
              sceneAsset: sc,
              ...(sc.image?.id ? { sceneReference: sc.image.id } : {}),
            },
          };
        }
        if (kind === 'character') {
          const ch = nextAsset as CharacterAsset;
          const chIsProp = ch.assetRole === 'prop';
          const chRef = chIsProp ? propImageId(ch) : (ch.portrait?.id ?? ch.design?.sheet);
          const matchesPrimary = shot.cinema.characterAsset?.id === assetId;
          const matchesList = shot.cinema.characterAssets?.some((c) => c.id === assetId);
          if (!matchesPrimary && !matchesList) return shot;
          const nextChars = shot.cinema.characterAssets?.map((c) => c.id === assetId ? ch : c);
          return {
            ...shot,
            cinema: {
              ...shot.cinema,
              ...(matchesPrimary ? { characterAsset: ch } : {}),
              ...(nextChars ? { characterAssets: nextChars } : {}),
              ...(matchesPrimary && chRef ? { reference: chRef } : {}),
            },
          };
        }
        return shot;
      });
      const saved = await saveProjectFirst({ ...cur, shots: updatedShots });
      eRef.current.markSaved(saved);
      writeActive(saved.id);
      checkpointProjectRef.current = saved;
      setCheckpointProject(saved);
    } catch (err) {
      setCheckpointErr(errorText(err, '重新生成资产失败'));
    } finally {
      setCheckpointBusy('');
    }
  }, [checkpointBusy]);

  const cancelRepack = useCallback(() => {
    const controller = repackControllerRef.current;
    repackControllerRef.current = null;
    controller?.abort();
    setRepacking(false);
    setCheckpointBusy('');
    setCheckpointErr('');
    setRepackPick(null);
    setCheckpointNote('已取消本机重新打包，资产与工程未改动；计时保持暂停。');
  }, []);

  const repackCheckpointAsset = useCallback(async (kind: 'scene' | 'prop', assetId: string, chosen?: ModelAsset) => {
    const cur = checkpointProjectRef.current;
    if (!cur || repackControllerRef.current || checkpointBusy) return;
    const { scenes, characters } = collectCheckpointAssets(cur);
    const asset: RepackableAsset | undefined = kind === 'scene'
      ? scenes.find((s) => s.id === assetId)
      : characters.find((c) => c.id === assetId && c.assetRole === 'prop') as RepackableAsset | undefined;
    if (!asset) {
      setCheckpointPaused(true);
      setCheckpointErr('未找到可重新打包的场景或道具，请刷新后重试');
      return;
    }
    setCheckpointPaused(true);
    setCheckpointErr('');
    setCheckpointNote('');
    setRepackPick(null);
    const controller = new AbortController();
    repackControllerRef.current = controller;
    setRepacking(true);
    const scope = stageScopeKey(cur, workflowRef.current);
    try {
      let candidate = chosen;
      if (!candidate) {
        setCheckpointBusy(`正在查找「${asset.name}」的已有建模方案…`);
        const library = ModelLibrarySchema.parse(await rpc<unknown>('model.list.all', {}, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        const candidates = findRepackCandidates(library.assets, asset, scope);
        if (candidates.length === 0) {
          if (mountedRef.current) {
            setCheckpointErr(`当前项目范围「${scope}」未找到「${targetModelName(asset)}」含建模部件（parts）的同名模型，无法本机重新打包；未调用付费模型。`);
          }
          return;
        }
        if (candidates.length > 1) {
          if (mountedRef.current) {
            setRepackPick({ kind, assetId, assetName: asset.name, candidates });
            setCheckpointNote(`找到 ${candidates.length} 个同名候选模型，请选择要复用的建模方案；计时已暂停。`);
          }
          return;
        }
        candidate = candidates[0]!;
      }
      setCheckpointBusy(`正在本机重新打包「${asset.name}」3D（不调用付费模型）…`);
      const built = await rpc<{ src?: string }>('scene.build.one', repackBuildPayload(asset, candidate, assetDetailOf(asset, workflowRef.current)), { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!built?.src || !/^[0-9a-f]{64}$/.test(built.src)) throw new Error('本机重新打包未返回有效的 GLB 模型编号');
      setCheckpointBusy(`正在保存「${asset.name}」重新打包后的模型与工程引用…`);
      const lib = LibrarySchema.parse(await rpc<unknown>('library.list.all', {}, { signal: controller.signal }));
      if (controller.signal.aborted) return;
      const libAsset = lib.assets.find((a) => a.id === asset.id);
      if (!libAsset) throw new Error(`素材库中未找到「${asset.name}」，可能已被移除，无法更新引用`);
      const updatedAsset = { ...libAsset, modelSrc: built.src };
      await rpc<unknown>('library.save.one', { revision: lib.revision, asset: updatedAsset }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const latest = checkpointProjectRef.current;
      if (!latest || latest.id !== cur.id) throw new Error('当前工程已切换，已取消保存重新打包结果');
      const patched = replaceProjectAssetReferences(latest, asset.id, updatedAsset);
      const saved = await saveProjectFirst(patched.project, controller.signal);
      if (controller.signal.aborted) return;
      eRef.current.markSaved(saved);
      writeActive(saved.id);
      checkpointProjectRef.current = saved;
      setCheckpointProject(saved);
      setLibraryAssets((prev) => prev ? prev.map((a) => a.id === asset.id ? updatedAsset : a) : prev);
      if (mountedRef.current) {
        setCheckpointNote(`已用已有建模方案「${candidate.name}」本机重新打包「${asset.name}」3D，未调用付费模型；已更新当前工程引用并保留原参考与元数据。`);
      }
    } catch (err) {
      if (controller.signal.aborted || isAbort(err)) return;
      if (mountedRef.current) setCheckpointErr(errorText(err, '本机重新打包失败，资产未改动，可重试或恢复倒计时'));
    } finally {
      if (repackControllerRef.current === controller) repackControllerRef.current = null;
      if (mountedRef.current) {
        setRepacking(false);
        setCheckpointBusy('');
      }
    }
  }, [checkpointBusy]);

  const requestClose = useCallback(() => {
    const current = phaseRef.current;
    if (current === 'running' || current === 'checkpoint') {
      stop();
      return;
    }
    if (current === 'stopping') return;
    if (exportControllerRef.current) {
      exportControllerRef.current.abort();
      exportControllerRef.current = null;
    }
    onCloseRef.current();
  }, [stop]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      checkpointResolverRef.current?.('stop');
      checkpointResolverRef.current = null;
      repackControllerRef.current?.abort();
      repackControllerRef.current = null;
      exportControllerRef.current?.abort();
      exportControllerRef.current = null;
      controllerRef.current?.abort();
    };
  }, []);
  // StrictMode 首次挂载的 timeout 会被清理，只有第二轮真正启动，避免重复计费。
  useEffect(() => {
    if (!startNow) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || startedRef.current) return;
      begin(true);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [startNow, begin]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  useEffect(() => {
    if (e.project.id === projectIdRef.current) return;
    const exportController = exportControllerRef.current;
    if (exportController && !exportController.signal.aborted) {
      exportController.abort();
      setExportState('cancelled');
      setExportQueuePosition(null);
      setExportProgress(null);
    }
    const controller = controllerRef.current;
    if (!controller || controller.signal.aborted) return;
    if (phaseRef.current === 'running') {
      phaseRef.current = 'stopping';
      setPhase('stopping');
      setStep('当前工程已切换，正在停止…');
    }
    controller.abort();
  }, [e.project.id]);
  useEffect(() => {
    if (phase !== 'confirm') return;
    let alive = true;
    const controller = new AbortController();
    setStatusError('');
    const appearance = animationLook(eRef.current.project.shots.filter(s => missingVisual(s) === 'animation'));
    rpc<Status>('media.ai.status', appearance, { signal: controller.signal })
      .then((raw) => {
        if (!alive) return;
        const next = readStatus(raw);
        if (!next) {
          setStatusError('模型绑定状态格式异常，无法读取绑定情况');
          return;
        }
        setStatus(next);
      })
      .catch((err) => {
        if (!alive || controller.signal.aborted || isAbort(err)) return;
        setStatusError(errorText(err, '读取模型绑定状态失败，请检查服务后重试'));
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [phase]);
  const needLibrary = stageEnabled || isStageWorkflow(workflowProp as StageWorkflowOptions | undefined);
  useEffect(() => {
    if (!needLibrary) return;
    let alive = true;
    const controller = new AbortController();
    setLibraryErr('');
    rpc<unknown>('library.list.all', {}, { signal: controller.signal })
      .then((raw) => {
        if (!alive) return;
        try {
          setLibraryAssets(LibrarySchema.parse(raw).assets);
        } catch {
          setLibraryErr('素材库数据格式异常，无法显示可复用素材');
        }
      })
      .catch((err) => {
        if (!alive || controller.signal.aborted || isAbort(err)) return;
        setLibraryErr(errorText(err, '读取素材库失败，不影响继续制作'));
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [needLibrary, snap.id]);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (phaseRef.current === 'running') {
        ev.preventDefault();
        ev.stopPropagation();
        stop();
      } else if (phaseRef.current === 'stopping') {
        ev.preventDefault();
        ev.stopPropagation();
      } else if (phaseRef.current === 'done' && exportControllerRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        cancelAutoExport();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [stop, cancelAutoExport]);
  const handleCancel = (ev: SyntheticEvent<HTMLDialogElement>) => {
    ev.preventDefault();
    requestClose();
  };
  const handleBackdrop = (ev: MouseEvent<HTMLDialogElement>) => {
    if (ev.target !== dialogRef.current) return;
    if (phaseRef.current === 'running' || phaseRef.current === 'stopping' || phaseRef.current === 'checkpoint') return;
    if (exportControllerRef.current) return;
    onCloseRef.current();
  };
  const retry = useCallback(() => {
    exportControllerRef.current?.abort();
    exportControllerRef.current = null;
    setExportState('idle');
    setExportQueuePosition(null);
    setExportProgress(null);
    setExportResult(null);
    setExportError('');
    const project = eRef.current.project;
    setExtensions(readExtensions(project));
    setCompleted(0);
    setError('');
    setStep('');
    setStatus(null);
    setStatusError('');
    phaseRef.current = 'confirm';
    setPhase('confirm');
  }, []);
  const enterCut = useCallback((openObjects = false) => {
    const editor = eRef.current;
    editor.setPlaying(false);
    editor.setView('cut');
    editor.setFrame(0);
    onEnterCut3d?.(openObjects);
    onCloseRef.current();
  }, [onEnterCut3d]);

  const musicCount = plan?.music ?? 0;
  const prepImageCount = plan?.prepImages ?? 0;
  const prep3dCount = plan?.prep3d ?? 0;
  const videoCount = plan?.videos ?? 0;
  const videoPrepImages = plan?.videoPrepImages ?? 0;
  const total = plan ? plan.images + plan.animations + musicCount + prepImageCount + prep3dCount + videoCount + videoPrepImages + plan.voices : 0;
  const needsImage = plan ? plan.images + videoPrepImages + prepImageCount > 0 : false;
  const sendsImage = e.project.shots.some((s) => {
    const v = missingVisual(s);
    if (v !== 'image' && v !== 'video') return false;
    return characterReferenceIds(s.cinema).length > 0 || Boolean(s.cinema?.sceneReference);
  });
  const totalTasks = total + extensions;
  const totalShown = Math.max(totalTasks, completed);
  const percent = phase === 'done' ? 100 : totalShown > 0 ? Math.min(100, Math.round((completed / totalShown) * 100)) : 0;
  const busy = phase === 'running' || phase === 'stopping';
  const checkpointAssets = checkpointProject ? collectCheckpointAssets(checkpointProject) : null;
  const checkpointMusic = checkpointProject?.sounds?.find((s) => s.kind === 'music');
  const checkpointTotalSec = Math.max(5, Math.min(120, Math.trunc(workflow?.checkpointSeconds ?? 15)));
  const needsSave = e.dirty || e.project.revision === 0;
  const canProceed = total > 0 || extensions > 0 || needsSave;
  const unified3d = stageEnabled || isStageWorkflow(workflow) || isStageWorkflow(workflowProp as StageWorkflowOptions | undefined);
  const autoExportOn = unified3d && stageAutoExport;
  const exporting = exportState === 'running';
  const exportPercent = exportProgress && exportProgress.total > 0
    ? Math.min(100, Math.floor((exportProgress.done / exportProgress.total) * 100))
    : 0;
  const isMvMode = isMusicVideoWorkflow(workflow);
  const activeSceneDetail = resolveUnifiedDetail(workflow?.sceneDetail ?? stageSceneDetail);
  const activeModelDetail = resolveUnifiedDetail(workflow?.modelDetail ?? stageModelDetail);
  const stageSceneLabel = STAGE_DETAIL_LABELS[activeSceneDetail];
  const stageModelLabel = STAGE_DETAIL_LABELS[activeModelDetail];
  const projectSeconds = formatStageSeconds(totalFrames(e.project.shots) / FPS);
  const targetSec = targetSecondsOf(workflow);
  const durationText = targetSec !== undefined
    ? `当前时长：本工程 ${projectSeconds} 秒（目标总时长 ${formatStageSeconds(targetSec)} 秒）`
    : `当前时长：本工程 ${projectSeconds} 秒`;
  const singlePortraitOn = unified3d && Boolean(workflow?.singlePortrait);
  const stagePersonCount = (() => {
    if (!unified3d) return 0;
    try {
      return parseStageBrief(workflow?.stageBrief ?? stageText ?? '').filter((item) => item.role === 'person').length;
    } catch {
      return 0;
    }
  })();
  const activePropEngine = resolvePropModelEngine(workflow?.propEngine ?? stagePropEngine);
  const detailText = `场景精细度：${stageSceneLabel} · 模型精细度：${stageModelLabel}（人物与道具）${singlePortraitOn ? ' · 人物：单张定妆图本机拟合（免付费多视角）' : ''} · 道具引擎：${propEngineTitle(activePropEngine)}`;
  const scopeKey = workflow ? stageScopeKey(e.project, workflow) : '';
  const scopeAssets = libraryAssets && scopeKey ? libraryAssets.filter((a) => (a.series ?? '') === scopeKey) : [];
  const reusableAssets = unified3d && libraryAssets && workflow
    ? collectReusableStageAssets(e.project, workflow, libraryAssets)
    : [];
  const stageSteps = ['参考图', '3D 建模', '逐镜拍摄', isMvMode ? '按歌剪辑' : '配音'];
  const activeStageStep = unifiedStageStepIndex(step);
  const showReusablePanel = unified3d;

  const reusablePanel = showReusablePanel ? (
    <section className="autoCard autoReuseCard" aria-label="同项目已入库素材可复用">
      <div className="autoCardHead">
        <h2>同项目已入库素材可复用</h2>
        <InfoHint label="素材复用说明">
          同项目按名称 + 类别 + 精细度复用，不逐镜重复生成；已就绪的 GLB 不因切换单张 / 126 格重建或额外计费，只有新建或显式重建才按当前所选方式调用付费模型。
        </InfoHint>
      </div>
      {libraryErr ? (
        <p className="autoHint">{libraryErr}</p>
      ) : libraryAssets === null ? (
        <p className="autoHint">正在读取同项目素材库…</p>
      ) : reusableAssets.length > 0 ? (
        <>
          <ul className="autoReuseList">
            {reusableAssets.map((item) => (
              <li key={item.id}>
                <span>{item.role} · {item.name}</span>
                <b>
                  {item.exact
                    ? (item.hasModel
                      ? (item.role === '道具' && isStaticPropEngine(workflow?.propEngine)
                        ? '按已有资产复用（不重新解算结构设计稿）'
                        : '3D 模型已就绪，可直接复用')
                      : item.hasImage ? '参考图已就绪，可复用' : '已入库，可复用')
                    : `已有旧精细度资产，将按${STAGE_DETAIL_LABELS[item.detail as StageDetail] ?? item.detail}重建`}
                </b>
              </li>
            ))}
          </ul>
          {scopeAssets.length > reusableAssets.length && (
            <p className="autoHint">同项目素材库另有 {scopeAssets.length - reusableAssets.length} 项已入库素材。</p>
          )}
        </>
      ) : (
        <p className="autoHint">
          {scopeAssets.length > 0
            ? `同项目素材库已有 ${scopeAssets.length} 项已入库素材（${scopeAssets.slice(0, 6).map((a) => a.name).join('、')}${scopeAssets.length > 6 ? ' 等' : ''}），与本次设定不匹配，将按本次设定新建。`
            : '同项目素材库暂无与本次设定匹配的已入库素材，将按本次设定新建。'}
        </p>
      )}
    </section>
  ) : null;

  const renderRepackChoices = (kind: 'scene' | 'prop', assetId: string) => {
    if (!repackPick || repackPick.kind !== kind || repackPick.assetId !== assetId) return null;
    return (
      <div className="autoRepackChoices" role="group" aria-label={`选择「${repackPick.assetName}」的已有建模方案`}>
        <p className="autoHint">找到 {repackPick.candidates.length} 个同名模型，请选择要复用的建模方案（本机免费，不调用付费模型）：</p>
        <ul className="autoRepackList">
          {repackPick.candidates.map((model, index) => (
            <li key={model.id}>
              <span>{model.name}</span>
              <b>{model.spec.parts.length} 个建模部件 · {model.id.slice(0, 8)}</b>
              <button type="button" className="minor" disabled={!!checkpointBusy}
                onClick={() => void repackCheckpointAsset(kind, assetId, model)}>
                选择候选 {index + 1} · {model.name} · {model.spec.parts.length} 部件 · {model.id.slice(0, 8)}
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="minor" disabled={!!checkpointBusy}
          onClick={() => { setRepackPick(null); setCheckpointNote(''); }}>
          取消选择
        </button>
      </div>
    );
  };

  return (
    <dialog ref={dialogRef} className="autoDialog" aria-labelledby="autoDialogTitle" onCancel={handleCancel} onClick={handleBackdrop}>
      <header className="autoHead">
        <div>
          <h1 id="autoDialogTitle">自动制作</h1>
          <p className="autoSub">工程「{snap.name}」 · {snap.shots} 个分镜 · {unified3d ? '统一 3D 并发拍摄（最多 2 路）' : '按镜顺序制作'}</p>
        </div>
        <button type="button" className="icon autoClose" aria-label="关闭自动制作" disabled={busy || exporting} onClick={requestClose}>×</button>
      </header>

      {phase === 'confirm' && (
        <>
          <div className="autoBody">
            {needsSave ? (
              <p className="autoWarn">
                当前工程{e.dirty ? '有未保存修改' : '尚未保存'}，确认后将先自动保存再开始制作。
              </p>
            ) : (
              <p className="autoHint">工程已保存，制作过程中每个镜头完成后会自动保存。</p>
            )}
            {planError && <p className="autoError autoMsg">{planError}</p>}
            <section className="autoCard">
              <details className="autoStage" open={stageEnabled || undefined}>
                <summary>统一 3D 布景（可选）</summary>
                <div className="autoStageBody">
                  <div className="autoStageCheck">
                    <input type="checkbox" id="autoStageEnabled" name="stageEnabled" checked={stageEnabled}
                      onChange={(ev) => {
                        const on = ev.target.checked;
                        setStageEnabled(on);
                        if (on && !stageText.trim()) {
                          setStageText('场景 舞台：干净开阔的影视舞台，柔和主光与清晰景深\n人物 主角：全身造型清晰，服装完整，五官立体\n道具 桌椅 0.75：结构清晰、比例准确的道具');
                        }
                      }} />
                    <label htmlFor="autoStageEnabled">启用统一 3D 布景（全部镜头改为 3D 动画 studio 逐帧拍摄，禁用 H3 精修）</label>
                  </div>
                  {stageEnabled && (
                    <>
                      <div className="autoStageField">
                        <div className="autoLabelRow">
                          <label htmlFor="autoStageTarget">目标总时长（秒，可留空自动）</label>
                          <InfoHint label="目标总时长说明" id="autoStageTargetHelp">
                            填写 1–600 秒；歌曲会用该时长精确对齐，配音优先不截断。
                          </InfoHint>
                        </div>
                        <input id="autoStageTarget" name="stageTargetSeconds" type="text" inputMode="decimal"
                          autoComplete="off" placeholder="留空表示跟随歌曲或分镜时长"
                          value={stageTarget} aria-invalid={stageTargetError ? 'true' : undefined}
                          aria-describedby="autoStageTargetHelp"
                          onChange={(ev) => setStageTarget(ev.target.value)} />
                      </div>
                      {stageTargetError && <p className="autoError autoMsg" role="alert">{stageTargetError}</p>}
                      <div className="autoStageField">
                        <div className="autoLabelRow">
                          <label htmlFor="autoStageBrief">布景设定</label>
                          <InfoHint label="布景设定格式说明" id="autoStageBriefHelp">
                            每行一项：场景 名称：描述 / 人物 姓名：描述 / 道具 名称 0.45：描述。必有 1 个场景，人物与道具合计至多 6 个；道具数字为高度（米，0.05–5，可省略）；支持全角或半角冒号。同项目内按名称+类别+精细度复用，不逐镜重复生成。
                          </InfoHint>
                        </div>
                        <textarea id="autoStageBrief" name="stageBrief" rows={5} spellCheck={false}
                          placeholder="每行一项，如：场景 名称：描述 / 道具 名称 0.45：描述"
                          value={stageText} aria-invalid={stageError ? 'true' : undefined}
                          aria-describedby="autoStageBriefHelp autoStageBriefError"
                          onChange={(ev) => setStageText(ev.target.value)} />
                        {stageError && <span id="autoStageBriefError" className="autoError autoMsg" role="alert" aria-live="polite">{stageError}</span>}
                      </div>
                      <div className="autoStageDetails">
                        <div className="autoStageField">
                          <label htmlFor="autoStageSceneDetail">场景精细度</label>
                          <select id="autoStageSceneDetail" name="sceneDetail" value={stageSceneDetail}
                            onChange={(ev) => setStageSceneDetail(ev.target.value as StageDetail)}>
                            {STAGE_DETAILS.map((level) => <option key={level} value={level}>{STAGE_DETAIL_LABELS[level]}（{level}）</option>)}
                          </select>
                        </div>
                        <div className="autoStageField">
                          <label htmlFor="autoStageModelDetail">模型精细度（人物与道具）</label>
                          <select id="autoStageModelDetail" name="modelDetail" value={stageModelDetail}
                            onChange={(ev) => setStageModelDetail(ev.target.value as StageDetail)}>
                            {STAGE_DETAILS.map((level) => <option key={level} value={level}>{STAGE_DETAIL_LABELS[level]}（{level}）</option>)}
                          </select>
                        </div>
                        <div className="autoStageField">
                          <div className="autoLabelRow">
                            <label htmlFor="autoStagePropEngine">道具 3D 重建引擎</label>
                            <InfoHint label="道具重建引擎说明" id="autoStagePropEngineHelp">
                              {propEngineHelp(stagePropEngine)}
                            </InfoHint>
                          </div>
                          <select id="autoStagePropEngine" name="propEngine" value={stagePropEngine}
                            aria-describedby="autoStagePropEngineHelp"
                            onChange={(ev) => setStagePropEngine(resolvePropModelEngine(ev.target.value))}>
                            {PROP_MODEL_ENGINE_CHOICES.map((engine) => (
                              <option key={engine} value={engine}>{PROP_MODEL_ENGINE_LABELS[engine].title}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="autoStageSingle">
                        <div className="autoStageCheck">
                          <input type="checkbox" id="autoSinglePortrait" name="singlePortrait" checked={stageSinglePortrait}
                            aria-describedby="autoSinglePortraitHelp"
                            onChange={(ev) => setStageSinglePortrait(ev.target.checked)} />
                          <label htmlFor="autoSinglePortrait">单张定妆图本机拟合</label>
                          <InfoHint label="单张定妆图本机拟合说明">
                            仅对人物生效：人物直接复用已保存的定妆图在本机拟合骨骼人物并正常入模型库，跳过 126 格付费多视角衍生。单视角在背面、遮挡与侧面细节上真实度有限；关闭后恢复 126 格路径，场景与道具不受影响；已就绪 GLB 直接复用。
                          </InfoHint>
                        </div>
                        <p id="autoSinglePortraitHelp" className="autoHint">切换本选项不会重建或额外计费；显式重抽/重建才按当前方式付费：126 格对每个未建模人物另调 1 次多视角生图，单张与道具不调用。</p>
                      </div>
                      <div className="autoStageSingle">
                        <div className="autoStageCheck">
                          <input type="checkbox" id="autoStageAutoExport" name="autoExport" checked={stageAutoExport}
                            aria-describedby="autoStageAutoExportHelp"
                            onChange={(ev) => setStageAutoExport(ev.target.checked)} />
                          <label htmlFor="autoStageAutoExport">完成后自动导出本机有声 MP4</label>
                          <InfoHint label="自动导出说明" id="autoStageAutoExportHelp">
                            本机渲染并导出 720p 有声 MP4（含配音与音乐音效），不调用付费 AI 混音，不自动上传；导出中可取消，不修改工程时间线，不静默重试；取消、失败或关闭本开关后仍可在完成弹窗或编辑台手动导出。
                          </InfoHint>
                        </div>
                      </div>
                      {!stageError && (() => {
                        try {
                          const parsed = parseStageBrief(stageText);
                          const scenes = parsed.filter((i) => i.role === 'scene').length;
                          const persons = parsed.filter((i) => i.role === 'person').length;
                          const props = parsed.filter((i) => i.role === 'prop').length;
                          return <p className="autoHint" aria-live="polite">已识别 {scenes} 个场景、{persons} 位人物、{props} 个道具；场景精细度 {STAGE_DETAIL_LABELS[stageSceneDetail]}，模型精细度 {STAGE_DETAIL_LABELS[stageModelDetail]}，道具引擎 {PROP_MODEL_ENGINE_LABELS[stagePropEngine].title}。</p>;
                        } catch {
                          return null;
                        }
                      })()}
                      {targetSecondsErrorOrHint(stageTargetNum, stageTargetError)}
                    </>
                  )}
                </div>
              </details>
            </section>
            <section className="autoCard">
              <div className="autoCardHead">
                <h2>本次制作清单</h2>
                {unified3d && (
                  <InfoHint label="制作清单与复用计费说明">
                    {[
                      !singlePortraitOn && stagePersonCount > 0 ? '定妆图超过 4 MiB 或衍生失败时会改用单张本机拟合，届时少调 1 次多视角生图。' : '',
                      `已有资产按资产复用，不冒充本次结构设计稿解算；只有新建资产或显式重建才按所选方式调用付费模型：${isStaticPropEngine(activePropEngine) ? `道具使用「${propEngineTitle(activePropEngine)}」结构稿建模，不调用付费建模模型，仍可能调用 1 次 H3 单张结构设计稿；产物为静态网格，不自动绑定轮子/关节。` : '道具保持可动参数（AI 场景图 3D），新参考图同样为单张结构设计稿。'}`,
                    ].filter(Boolean).join('')}
                  </InfoHint>
                )}
              </div>
              <ul className="autoList">
                {musicCount > 0 && (
                  <li><span>按歌词自动生成完整歌曲</span><b>{musicCount} 首</b></li>
                )}
                {prepImageCount > 0 && (
                  <li>
                    <span>{unified3d
                      ? singlePortraitOn
                        ? '先生成场景 / 人物 / 道具设计参考图（人物单张本机拟合，不含多视角）'
                        : stagePersonCount > 0
                          ? '先生成场景 / 人物 / 道具设计参考图与未建模人物 126 格多视角贴图'
                          : '先生成场景 / 道具设计参考图'
                      : '先生成场景 / 产品 / 主角概念设定图'}</span>
                    <b>{prepImageCount} 张</b>
                  </li>
                )}
                {prep3dCount > 0 && (
                  <li><span>{unified3d
                    ? singlePortraitOn
                      ? '参考图复刻为 3D GLB（场景 / 道具照常；人物单张定妆图本机拟合，免付费多视角）'
                      : '参考图复刻为 3D GLB（场景 / 道具 / 骨骼人物）'
                    : '3D 复现可编辑场景 / 产品 / 骨骼角色'}</span><b>{prep3dCount} 项</b></li>
                )}
                {(!unified3d || (plan?.images ?? 0) > 0) && (
                  <li><span>生成图片并上片</span><b>{plan ? plan.images : '—'} 镜</b></li>
                )}
                <li><span>{unified3d ? '逐镜拍摄 3D 画面并上片' : '生成 3D 动画并上片'}</span><b>{plan ? plan.animations : '—'} 镜</b></li>
                {videoPrepImages > 0 && (
                  <li><span>先生成视频参考图与首帧（保证人物一致）</span><b>{videoPrepImages} 张</b></li>
                )}
                {videoCount > 0 && (
                  <li><span>生成 H3 / Hailuo 视频并上片</span><b>{videoCount} 镜</b></li>
                )}
                <li><span>为缺少配音的镜头生成配音</span><b>{plan ? plan.voices : '—'} 镜</b></li>
                {extensions > 0 && (
                  <li><span>本机自动延长短镜头以适配配音</span><b>{extensions} 项免费</b></li>
                )}
              </ul>
              <div className="autoTotal"><span>预计共调用</span><b>{plan ? total : '—'} 次</b></div>
              <p className="autoHint">仅补齐缺失画面与配音，保留已有素材；默认音色 {VOICE}。</p>
              {singlePortraitOn ? (
                <p className="autoHint">单张定妆图本机拟合已启用：人物单张本机拟合，不含多视角（多视角生图 0 次）；场景、道具与逐镜拍摄费用不变，复用已有 GLB 不重复生成。</p>
              ) : unified3d && stagePersonCount > 0 ? (
                <p className="autoHint">126 格多视角贴图：每个未建模人物除 1 张参考图外另调用 1 次 character.design.one（按人物各计 1 张，已计入上方「张」数）；道具不计、已有 GLB 不重复计数。</p>
              ) : null}
              {unified3d && (
                <>
                  <p className="autoHint">同项目同名称 + 类别 + 精细度的已入库 3D GLB 直接复用；切换单张/126 格不会重建或额外计费；切换道具引擎同样不会重建或额外计费。</p>
                  <p className="autoWarn">检查点手动「重抽概念图 / 重抽定妆图 / 重建 3D」是显式重建，会额外调用付费模型（126 格人物另含 character.design.one，单张与道具不调用）；「本机重新打包」不调用付费模型。</p>
                </>
              )}
            </section>
            {reusablePanel}
            <section className="autoCard">
              <h2>模型绑定</h2>
              {statusError ? (
                <p className="autoWarn">{statusError}</p>
              ) : !status ? (
                <p className="autoHint">正在检查模型绑定…</p>
              ) : (
                <>
                  <ul className="autoList">
                    <li><span>已选生图服务</span><b>{status.image || '未配置'}</b></li>
                    {videoCount > 0 && <li><span>H3 / Hailuo 视频服务</span><b>{status.video || '未配置（需填 MiniMax API Key）'}</b></li>}
                    <li><span>已选语音服务</span><b>{status.tts || '未配置'}</b></li>
                    <li><span>已选推理模型</span><b>{status.reason || '未配置'}</b></li>
                    {unified3d
                      ? <li><span>本机 3D 引擎</span><b>Three.js 原生逐帧</b></li>
                      : status.videoEngine && <li><span>本机 3D 引擎</span><b>{status.videoEngine}</b></li>}
                  </ul>
                  {plan && ((needsImage && !status.image) || (videoCount > 0 && status.video === '') || (plan.voices > 0 && !status.tts)) && (
                    <p className="autoWarn">
                      所需服务未配置：{[
                        needsImage && !status.image ? '生图服务' : '',
                        videoCount > 0 && status.video === '' ? 'H3 视频服务（MiniMax API Key）' : '',
                        plan.voices > 0 && !status.tts ? '语音服务' : '',
                      ].filter(Boolean).join('、')}
                      。配置后才能调用对应服务。
                    </p>
                  )}
                </>
              )}
              {e.project.shots.map((s, i) => {
                const v = missingVisual(s);
                if (v !== 'image' && v !== 'video') return null;
                const charRefs = characterReferenceIds(s.cinema);
                return <ImageReference key={s.id} id={charRefs[0] ?? s.cinema?.reference} charIds={charRefs} sceneId={s.cinema?.sceneReference} shot={i + 1} />;
              })}
              {plan && plan.images + plan.animations + videoCount > 0 && <details className="cinePreview">
                <summary>查看发送给模型的画面要求</summary>
                <ol className="clipRequests">
                  {e.project.shots.map((s, i, shots) => {
                    const visual = missingVisual(s);
                    if (!visual) return null;
                    const prompt = visual === 'image' ? imagePrompt(s, shots[i - 1])
                      : visual === 'video' ? videoPrompt(s, shots[i - 1], true)
                        : animationParams(s, s.placed, shots[i - 1]).prompt;
                    return <li key={s.id}><b>第 {i + 1} 镜 · {s.placed.title}</b>
                      {visual === 'animation' && <>{s.frames} 帧 · {s.placed.caption}<br /></>}{prompt}</li>;
                  })}
                </ol>
              </details>}
              {unified3d && (
                <p className="autoHint">{autoExportOn
                  ? '完成后将自动用本机渲染导出有声 MP4（不调用付费混音、不上传，可在导出中取消）；制作中可随时停止，已生成的镜头会自动保留。'
                  : '完成后可在完成弹窗手动用本机渲染导出有声 MP4；不会自动上传。制作中可随时停止，已生成的镜头会自动保留。'}</p>
              )}
              {!unified3d && <p className="autoHint">制作完成不会自动导出，可随时停止，已生成的镜头会自动保留。</p>}
            </section>
            {plan && !canProceed && <p className="autoOk">所有镜头素材均已就绪，无需补齐。</p>}
            {plan && total === 0 && extensions === 0 && needsSave && (
              <p className="autoHint">所有镜头已就绪，确认后将仅保存当前工程。</p>
            )}
          </div>
          <footer className="autoFoot">
            {plan && !canProceed ? (
              <button type="button" className="minor" onClick={requestClose}>关闭</button>
            ) : (
              <>
                <button type="button" className="minor" onClick={requestClose}>取消</button>
                <button type="button" className="primary autoGo" disabled={!plan} onClick={() => begin()}>
                  {plan
                    ? total > 0
                      ? `${sendsImage ? '开始制作（含参考图' : '确认并开始（预计 '}${total} 次${extensions > 0 ? ` + 免费延长 ${extensions} 项` : ''}）`
                      : extensions > 0
                        ? `确认并免费延长（${extensions} 项）`
                        : '确认并保存工程'
                    : '确认并开始'}
                </button>
              </>
            )}
          </footer>
        </>
      )}

      {busy && (
        <>
          <div className="autoBody">
            {unified3d ? (
              <>
                <div className="autoProgressTop">
                  <div className="autoProgressTitle">
                    {phase === 'stopping' ? '正在停止…' : (isMvMode ? '3D 音乐 MV 自动制作中' : '统一 3D 自动制作中')} · 最多 2 路并发
                    <InfoHint label="自动制作流程说明">
                      {[
                        singlePortraitOn ? '单张定妆图本机拟合：人物直接复用定妆图在本机拟合 3D（单视角复刻），不调用付费多视角；已就绪的参考图与 GLB 复用，切换方式不重建不额外计费，不覆盖已完成 3D 镜头。' : '',
                        isStaticPropEngine(activePropEngine) ? `道具使用「${propEngineTitle(activePropEngine)}」结构稿建模：不调用付费建模模型，不自动绑定轮子/关节；静态网格与回投 IoU 不等于动作/细节还原通过。` : '',
                        `流程：参考图 → 3D 建模 → 逐镜拍摄 → ${isMvMode ? '按歌剪辑' : '配音'}；分镜按顺序两两成组，组内拍摄与配音最多 2 路并发，组间保持顺序；成功项自动保存，异常时保留已成功项；按 Esc 可停止，停止不撤回已完成结果。`,
                      ].filter(Boolean).join('')}
                    </InfoHint>
                  </div>
                  <b>已保存 {completed} 项</b>
                </div>
                <ol className="autoStageSteps" aria-label="3D 制作阶段">
                  {stageSteps.map((label, idx) => (
                    <li key={label} className={idx < activeStageStep ? 'done' : idx === activeStageStep ? 'active' : ''}
                      aria-current={idx === activeStageStep ? 'step' : undefined}>
                      <span>{idx + 1}</span>{label}
                    </li>
                  ))}
                </ol>
                <p className="autoStep"><span className="autoSpin" aria-hidden="true" />{step || '正在处理…'}</p>
                <div className="autoStageFacts">
                  <p className="autoHint">{durationText}</p>
                  <p className="autoHint">{detailText}</p>
                </div>
                {reusablePanel}
              </>
            ) : (
              <>
                <div className="autoProgressTop">
                  <div className="autoProgressTitle">
                    {phase === 'stopping' ? '正在停止…' : '自动制作中'}
                    <InfoHint label="自动制作流程说明">
                      先按镜生成图片并上片，再按上片正文配音；镜头短于配音时仅在本地延长时长。每次结果立即保存；按 Esc 也可停止。
                    </InfoHint>
                  </div>
                  <b>{totalShown > 0 ? `${Math.min(completed, totalShown)} / ${totalShown}` : `已完成 ${completed} 项`}</b>
                </div>
                <div className="autoBar" role="progressbar" aria-label="自动制作进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                  <i style={{ width: `${percent}%` }} />
                </div>
                <p className="autoStep"><span className="autoSpin" aria-hidden="true" />{step || '正在处理…'}</p>
                <p className="autoHint">停止不撤回已完成结果，已发出的请求可能计费。</p>
              </>
            )}
          </div>
          <footer className="autoFoot">
            <span className="autoCount">已保存 {completed} 项</span>
            <button type="button" className="minor autoStop" disabled={phase === 'stopping'} onClick={stop}>
              {phase === 'stopping' ? '正在停止…' : '停止'}
            </button>
          </footer>
        </>
      )}

      {phase === 'checkpoint' && checkpointProject && checkpointAssets && (
        <>
          <div className="autoBody">
            <div className={'autoCheckpointBanner' + (checkpointPaused ? ' paused' : '')} role="status" aria-live="polite">
              <div className="autoCheckpointTop">
                <div className="autoCheckpointTitle">
                  <strong>
                    {checkpointBusy
                      ? checkpointBusy
                      : checkpointPaused
                        ? '已暂停自动计时 · 你可以检查、重抽或微调资产'
                        : `资产已就绪，${checkpointLeft} 秒后自动确认并开始拍片…`}
                  </strong>
                  <InfoHint label="检查点资产与重抽说明">
                    {`下方图片为设计参考图（不是成片）；3D 模型仅表示模型文件已就绪，还原度未核验。已就绪的 3D GLB 直接复用，不会因所选人物拟合方式自动重建；${isStaticPropEngine(activePropEngine) ? `道具重建走本机「${propEngineTitle(activePropEngine)}」静态网格结构稿建模（单张结构设计稿解算），先检查可用性，不可用即阻止且不切换引擎` : '场景/道具重建调用统一建模流程'}。`}
                  </InfoHint>
                </div>
                {repacking ? (
                  <button type="button" className="minor autoStop" onClick={cancelRepack}>
                    取消重打包
                  </button>
                ) : !checkpointPaused ? (
                  <button type="button" className="minor autoPauseTimerBtn" onClick={() => setCheckpointPaused(true)}>
                    暂停计时 · 手动干预
                  </button>
                ) : (
                  <button type="button" className="minor" disabled={!!checkpointBusy}
                    onClick={() => {
                      setRepackPick(null);
                      setCheckpointNote('');
                      setCheckpointLeft(checkpointTotalSec);
                      setCheckpointPaused(false);
                    }}>
                    恢复倒计时
                  </button>
                )}
              </div>
              {!checkpointPaused && (
                <div className="autoBar" aria-hidden="true">
                  <i style={{ width: `${Math.max(0, Math.min(100, Math.round((checkpointLeft / checkpointTotalSec) * 100)))}%` }} />
                </div>
              )}
              <p className="autoHint">
                {checkpointPaused
                  ? '计时已停止，不操作不会自动扣费继续；满意后点击下方「确认满意，继续拍片」。'
                  : '确认歌曲、场景、人物、道具与 3D 模型是否符合预期；如无需修改，倒计时结束将自动开拍。'}
              </p>
              <p className="autoWarn">检查点手动「重抽概念图 / 重抽定妆图 / 重建 3D」是显式重建，按当前所选方式发起付费调用（人物 126 格另含多视角生图 character.design.one，单张模式与道具不调用）；「本机重新打包」不调用付费模型。</p>
            </div>
            {checkpointErr && <p className="autoError autoMsg" role="alert">{checkpointErr}</p>}
            {checkpointNote && <p className="autoOk" role="status" aria-live="polite">{checkpointNote}</p>}
            {checkpointMusic && (
              <section className="autoCard">
                <h2>已生成 / 绑定配乐 · {checkpointMusic.name}</h2>
                <audio controls preload="metadata" src={`/media/${checkpointMusic.src}.mp3`} className="autoCheckpointAudio" />
              </section>
            )}
            {(checkpointAssets.scenes.length > 0 || checkpointAssets.characters.length > 0) && (
              <section className="autoCard">
                <h2>已就绪场景、人物与道具资产（{checkpointAssets.scenes.length + checkpointAssets.characters.length} 项 · 图片为设计参考图，不是成片；3D 还原度未核验）</h2>
                <div className="autoCheckpointGrid">
                  {checkpointAssets.scenes.map((sc) => (
                    <article key={sc.id} className="autoCpItem">
                      {sc.image?.id
                        ? <div className="autoCpArt"><img src={`/media/${sc.image.id}.jpg`} alt={`场景设计参考图：${sc.name}`} loading="lazy" /><span className="autoCpBadge">设计参考图</span></div>
                        : <div className="autoCpNoImg">暂无设计参考图</div>}
                      <div className="autoCpMeta">
                        <strong>场景 · {sc.name}</strong>
                        <span>{sc.modelSrc ? '✦ 3D 场景模型文件已就绪（未核验还原度）' : '仅设计参考图'}</span>
                      </div>
                      <div className="autoCpBtns">
                        <button type="button" className="minor" disabled={!!checkpointBusy}
                          onClick={() => void regenerateCheckpointAsset('scene', sc.id, false)}>重抽概念图</button>
                        <button type="button" className="minor" disabled={!!checkpointBusy}
                          onClick={() => void regenerateCheckpointAsset('scene', sc.id, true)}>重建 3D</button>
                        <button type="button" className="minor autoRepackBtn" disabled={!!checkpointBusy}
                          onClick={() => void repackCheckpointAsset('scene', sc.id)}>本机重新打包</button>
                      </div>
                      {renderRepackChoices('scene', sc.id)}
                    </article>
                  ))}
                  {checkpointAssets.characters.map((ch) => {
                    const isProp = ch.assetRole === 'prop';
                    const imgId = isProp ? propImageId(ch) : (ch.portrait?.id ?? ch.design?.sheet);
                    const roleLabel = isProp ? '道具' : '人物';
                    const modelReady = isProp ? Boolean(ch.modelSrc) : Boolean(ch.modelSrc || ch.design?.src);
                    return (
                      <article key={ch.id} className="autoCpItem">
                        {imgId
                          ? <div className="autoCpArt"><img src={`/media/${imgId}.jpg`} alt={`${roleLabel}设计参考图：${ch.name}`} loading="lazy" /><span className="autoCpBadge">设计参考图</span></div>
                          : <div className="autoCpNoImg">暂无设计参考图</div>}
                        <div className="autoCpMeta">
                          <strong>{roleLabel} · {ch.name}</strong>
                          <span>
                            {modelReady
                              ? (isProp
                                ? (isThreeViewReconstructedProp(ch) ? '✦ 3D 道具静态网格文件已就绪（未核验还原度）' : '✦ 3D 道具模型已就绪（未核验还原度）')
                                : '✦ 3D 骨骼人物已就绪（未核验还原度）')
                              : '仅设计参考图'}
                          </span>
                        </div>
                        <div className="autoCpBtns">
                          <button type="button" className="minor" disabled={!!checkpointBusy}
                            onClick={() => void regenerateCheckpointAsset('character', ch.id, false)}>{isProp ? '重抽参考图' : '重抽定妆图'}</button>
                          <button type="button" className="minor" disabled={!!checkpointBusy}
                            onClick={() => void regenerateCheckpointAsset('character', ch.id, true)}>重建 3D</button>
                          {isProp && (
                            <button type="button" className="minor autoRepackBtn" disabled={!!checkpointBusy}
                              onClick={() => void repackCheckpointAsset('prop', ch.id)}>本机重新打包</button>
                          )}
                        </div>
                        {isProp && renderRepackChoices('prop', ch.id)}
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
          <footer className="autoFoot">
            <button type="button" className="minor" disabled={!!checkpointBusy} onClick={pauseToScriptFromCheckpoint}>
              留到分镜稿细调
            </button>
            <button type="button" className="minor autoStop" disabled={!!checkpointBusy} onClick={stop}>
              停止
            </button>
            <button type="button" className="primary autoGo" disabled={!!checkpointBusy} onClick={resumeFromCheckpoint}>
              {checkpointPaused ? '确认满意，继续拍片' : `立即继续拍片 (${checkpointLeft}s)`}
            </button>
          </footer>
        </>
      )}

      {phase === 'done' && (
        <>
          <div className="autoBody">
            <p className="autoOk">自动制作已完成{completed > 0 ? `，已保存 ${completed} 项结果` : ''}。</p>
            {e.project.id === snap.id && <CompletedUsage project={e.project} generation={generation} />}
            {totalShown === 0 && <p className="autoHint">当前工程无需生成新图片或配音。</p>}
            {unified3d && (
              <section className="autoCard autoExportCard" aria-label="成片导出">
                <h2>本机有声 MP4</h2>
                {exportState === 'running' && (
                  <>
                    {exportQueuePosition !== null ? (
                      <>
                        <p className="autoStep"><span className="autoSpin" aria-hidden="true" />已排队等待本机渲染（第 {exportQueuePosition} 位）…</p>
                        <p className="autoHint">前一个本机导出结束后会自动开始，无需重复点击；等待期间可取消。仅本机渲染画面与工程已保存的配音、音乐音效，不调用付费模型、不上传。</p>
                      </>
                    ) : (
                      <>
                        <p className="autoStep"><span className="autoSpin" aria-hidden="true" />正在本机导出有声 MP4 {exportPercent}%（{exportProgress?.done ?? 0} / {exportProgress?.total ?? 0} 帧）…</p>
                        <div className="autoBar" role="progressbar" aria-label="成片导出进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={exportPercent}>
                          <i style={{ width: `${exportPercent}%` }} />
                        </div>
                        <p className="autoHint">仅本机渲染画面与工程已保存的配音、音乐音效，不调用付费模型、不上传；取消导出不会修改工程时间线，已保存内容保持不变。</p>
                      </>
                    )}
                    <div className="autoExportActions">
                      <button type="button" className="minor autoStop" onClick={cancelAutoExport}>取消导出</button>
                    </div>
                  </>
                )}
                {exportState === 'done' && exportResult && (
                  <>
                    <p className="autoOk">本机有声 MP4 已导出：共 {exportResult.frames} 帧（{formatStageSeconds(exportResult.frames / FPS)} 秒），含工程已保存的配音与音乐音效。</p>
                    <div className="autoExportActions">
                      <a className="primary autoDownload" href={exportResult.url} download={exportFileName(exportResult.projectName)}>下载本机有声 MP4</a>
                      <button type="button" className="minor" onClick={() => void startAutoExport(eRef.current.project)}>重新导出</button>
                    </div>
                    <p className="autoHint">也可进入编辑台继续修改或使用导出页重新导出；工程时间线未因导出改变。</p>
                  </>
                )}
                {(exportState === 'idle' || exportState === 'cancelled' || exportState === 'error') && (
                  <>
                    {exportState === 'error' && <p className="autoError autoMsg" role="alert">{exportError || '自动导出失败'}</p>}
                    {exportState === 'cancelled' && <p className="autoStopNote">已取消自动导出，工程时间线与已保存内容均未丢失。</p>}
                    {exportState === 'idle' && (
                      <p className="autoHint">{autoExportOn
                        ? '自动导出尚未完成，可手动本机导出有声 MP4。'
                        : '本机导出有声 MP4（含已保存配音与音乐音效，不调用付费模型、不上传）。'}</p>
                    )}
                    <div className="autoExportActions">
                      <button type="button" className="primary autoGo" onClick={() => void startAutoExport(eRef.current.project)}>
                        {exportState === 'idle' ? '本机导出有声 MP4' : '重新本机导出'}
                      </button>
                    </div>
                    {exportState === 'error' && <p className="autoHint">导出失败不会静默重试或产生付费调用；可检查本机渲染环境后手动重试，或进入编辑台导出页处理。</p>}
                  </>
                )}
              </section>
            )}
            {e.project.shots.some((s) => Boolean(s.placed.animation)) ? (
              <p className="autoHint">3D 场景、产品与人物均保留可编辑拾取层：进入编辑台点击右上「对象」或在暂停画面拖框，即可修改 3D 建模并重渲。</p>
            ) : (
              <p className="autoHint">{unified3d ? '进入编辑台会回到第 0 帧，可预览、继续编辑并在导出页导出成片。' : '不会自动导出成片。进入编辑台会回到第 0 帧，可预览后自行决定是否导出。'}</p>
            )}
          </div>
          <footer className="autoFoot">
            <button type="button" className="minor" disabled={exporting} onClick={requestClose}>关闭</button>
            {e.project.shots.some((s) => Boolean(s.placed.animation)) && (
              <button type="button" className="minor" disabled={exporting} onClick={() => enterCut(true)}>直接改 3D 对象</button>
            )}
            <button type="button" className="primary autoGo" disabled={exporting} onClick={() => enterCut(false)}>进入编辑台看成片</button>
          </footer>
        </>
      )}

      {phase === 'stopped' && (
        <>
          <div className="autoBody">
            <p className="autoStopNote">已停止自动制作。</p>
            {error && <p className="autoWarn">{error}</p>}
            <p className="autoHint">已完成并保存的 {completed} 项保留在当前工程中，未完成部分不会继续发请求；已发出的请求可能计费。可稍后在「AI 制作」中继续自动补齐。</p>
          </div>
          <footer className="autoFoot">
            <button type="button" className="primary" onClick={requestClose}>关闭</button>
          </footer>
        </>
      )}

      {phase === 'error' && (
        <>
          <div className="autoBody">
            <p className="autoError autoMsg">{error || '自动制作失败，请稍后重试'}</p>
            <p className="autoHint">已成功保存的 {completed} 项保留在当前工程中，不会丢失已有修改。请检查模型绑定或网络后重试；若人物定妆图已生成但多视角衍生失败，可在重试确认页的统一 3D 布景中勾选「单张定妆图本机拟合」。</p>
          </div>
          <footer className="autoFoot">
            <button type="button" className="minor" onClick={requestClose}>关闭</button>
            <button type="button" className="primary autoGo" onClick={retry}>重试</button>
          </footer>
        </>
      )}
    </dialog>
  );
}
