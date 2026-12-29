import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLibrarySchema,
  extractScriptPrep,
  fitShotFrames,
  formatSeriesCode,
  FPS,
  looksLikeDramaScript,
  makeDemo,
  makeProject,
  modeForRoute,
  MusicSettingsSchema,
  normalizeProductScript,
  MASTER_PROFILES,
  parseQuick3dDocument,
  parseScriptProject,
  parseStageBrief,
  ProjectSchema,
  readMvSource,
  seriesKindOf,
  SeriesMetaSchema,
  SoundAssetSchema,
  summarizeProjectKinds,
  totalFrames,
  WorkspaceListSchema,
  STAGE_BRIEF_DEFAULT_DETAIL,
  STAGE_BRIEF_DESCRIPTION_MAX,
  STAGE_BRIEF_MAX_CHARS,
  STAGE_BRIEF_MAX_REST,
  STAGE_BRIEF_NAME_MAX,
  STAGE_TARGET_SECONDS_MAX,
  STAGE_TARGET_SECONDS_MIN,
  type Asset3dEngine,
  type AudioLibraryAsset,
  type AutoWorkflowOptions,
  type Cinema,
  type DetailLevel,
  type MusicProvider,
  type MusicSettings,
  type Project,
  type SeriesKind,
  type SeriesMeta,
  type MasterProfile,
  type ShotForm,
  type SoundClip,
  type StageBriefItem,
  type StoryboardRequest,
  type WorkspaceContainer,
} from '@vmaker/shared';
import { ScriptPrepPanel } from './ScriptPrepPanel';
import { useStoryboardPlanner } from './StoryboardPlanner';
import { autoSongLyricError } from './autoPrep';
import type { Editor, View } from './editor';
import { imagePrompt, planAutomatic } from './automatic';
import {
  PROP_MODEL_ENGINE_CHOICES,
  PROP_MODEL_ENGINE_LABELS,
  isStaticPropEngine,
  propEngineHelp,
  resolvePropModelEngine,
  type PropModelEngine,
} from './propReconstruction';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { FormPicker } from './ShotTools';
import { AssetSelection } from './AssetLibrary';
import { CinemaFields } from './CinemaTools';
import { cleanCinema, mergeCinema } from './cinemaPrompt';
import { directedProject } from './shotCreation';
import { animationParams } from './generation';
import {
  autoAuthorizeBlocker,
  createCallSummary,
  createPlanTotal,
  describePlanModels,
  DRAFT_PAGE_SIZE,
  draftPageSlice,
  namingSummary,
  parseModelStatus,
  parseTripoStatus,
  routeHeading,
  withEditedShot,
  type ModelBindingStatus,
} from './createPlan';
import { Icon } from './ui';
import { InfoHint } from './InfoHint';
import { ACTIVE_KEY, clipName, errorText, parseSummaries, rememberNote, type Summary, useNativeDialog, writeActive } from './projectUtils';
import './CreateMode.css';
import './ProjectDialogs.css';
import './CreateDialog.css';

export { ACTIVE_KEY, errorText };

/** 极简「新建项目」弹窗：只创建项目容器与独立项目资产池，绝不强迫先建一集视频。 */
export function NewProjectDialog({
  onCreated,
  onClose,
}: {
  onCreated: (workspace: WorkspaceContainer) => void;
  onClose: () => void;
}) {
  const ref = useNativeDialog(onClose);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    if (!cleanName) {
      setError('请输入项目名称');
      return;
    }
    if (Array.from(cleanName).length > 40) {
      setError('项目名称最多 40 字');
      return;
    }
    const cleanDesc = description.trim();
    if (Array.from(cleanDesc).length > 160) {
      setError('项目简介最多 160 字');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const current = WorkspaceListSchema.parse(await rpc<unknown>('workspace.list.all', {}));
      const item: WorkspaceContainer = {
        id: crypto.randomUUID(),
        name: cleanName,
        ...(cleanDesc ? { description: cleanDesc } : {}),
        createdAt: new Date().toISOString(),
      };
      await rpc<unknown>('workspace.save.one', { revision: current.revision, item });
      onCreated(item);
      ref.current?.close('created');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog id="newProjectDialog" className="cmCreate cmNewProjectOnly" ref={ref} aria-labelledby="newProjectHeading"
      onCancel={(ev) => { if (busy) ev.preventDefault(); }}>
      <header>
        <h1 id="newProjectHeading">新建项目</h1>
        <button type="button" className="icon" aria-label="关闭" disabled={busy} onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <form onSubmit={(ev) => void submit(ev)} noValidate>
        <div className="cm-scrollBody">
          <p className="cm-hint" style={{ margin: 0 }}>
            先建项目容器与独立资产池。建好后你可以先准备 3D 模型、角色和场景，也可以随时往项目里自由新增产品广告、音乐 MV 或短剧。
          </p>
          <div className="cm-field">
            <label htmlFor="npName">项目名称</label>
            <input
              id="npName"
              type="text"
              maxLength={40}
              required
              autoFocus
              disabled={busy}
              value={name}
              placeholder="如：极锋 S9 旗舰企划 / 深夜民谣专辑"
              onChange={(ev) => { setName(ev.target.value); setError(''); }}
            />
          </div>
          <div className="cm-field">
            <label htmlFor="npDesc">项目简介（选填）</label>
            <textarea
              id="npDesc"
              rows={2}
              maxLength={160}
              disabled={busy}
              value={description}
              placeholder="如：包含 2 条产品广告、3 首主题 MV 与 5 集品牌微短剧"
              onChange={(ev) => { setDescription(ev.target.value); setError(''); }}
            />
          </div>
          {error && <div role="alert" id="pasteError">{error}</div>}
        </div>
        <footer>
          <button type="button" className="minor" disabled={busy} onClick={() => ref.current?.close()}>取消</button>
          <button type="submit" className="primary" id="confirmNewProject" disabled={busy}>
            {busy ? '创建中…' : '创建项目'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function ConfirmDialog({ message, onChoice }: { message: string; onChoice: (ok: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const choiceRef = useRef(onChoice);
  choiceRef.current = onChoice;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const handleClose = () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      choiceRef.current(confirmed);
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);
  return (
    <dialog id="confirmDialog" ref={ref} aria-labelledby="confirmHeading">
      <header>
        <h1 id="confirmHeading">未保存的修改</h1>
      </header>
      <p>{message}</p>
      <footer>
        <button type="button" className="minor" id="confirmCancel" autoFocus onClick={() => ref.current?.close('cancel')}>
          取消
        </button>
        <button type="button" className="primary" id="confirmDiscard" onClick={() => ref.current?.close('confirm')}>
          放弃修改并继续
        </button>
      </footer>
    </dialog>
  );
}

export type CreateResult = { done: boolean; error?: string };

type DraftProject =
  | { kind: 'idle' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; project: Project; plan: ReturnType<typeof planAutomatic> };

type CreateRoute = 'mv' | 'product' | 'custom';

const MV_MOODS = [
  { id: 'folk', label: '暖光民谣舞台', scene: '场景1：暖光木质小舞台，微尘光束与琥珀聚光灯氛围' },
  { id: 'neon', label: '雨夜霓虹街角', scene: '场景1：雨夜霓虹街角，湿润地面倒映冷暖霓虹灯光' },
  { id: 'sunset', label: '海边落日露台', scene: '场景1：海边落日木质露台，金色余晖与轻柔海风氛围' },
] as const;

const PRODUCT_STYLES = [
  { id: 'tech', label: '暗金科技棚拍', scene: '场景1：暗金冷光商业科技棚拍，深空灰拉丝金属机身与冰蓝 LED 光环微距' },
  { id: 'minimal', label: '极简白棚质感', scene: '场景1：极简柔和白棚静物摄影，清晰轮廓光与干净倒影质感' },
  { id: 'wood', label: '暖木生活美学', scene: '场景1：原木桌面暖阳生活美学棚拍，浅景深自然光影与温暖质感' },
] as const;

const DETAIL_IDS: readonly DetailLevel[] = ['low', 'medium', 'high', 'ultra'];
const DETAIL_OPTIONS: ReadonlyArray<{ id: DetailLevel; label: string; hint: string }> = [
  { id: 'low', label: '低', hint: '基础体块与纯色材质，最快最省' },
  { id: 'medium', label: '中', hint: '标准分件与常用材质' },
  { id: 'high', label: '高', hint: '完整分层场景图与材质分区（默认）' },
  { id: 'ultra', label: '超高', hint: '最细构件与表面细节，耗时与开销最高' },
];
const DETAIL_LABEL: Record<DetailLevel, string> = { low: '低', medium: '中', high: '高', ultra: '超高' };
const ADR006_VERTEX_RANGE: Record<DetailLevel, string> = {
  low: '少于 1 万',
  medium: '1 万至不足 2 万',
  high: '2 万至不足 4 万',
  ultra: '4 万及以上',
};
function adr006Profile(level: DetailLevel): MasterProfile {
  return MASTER_PROFILES[level];
}
function adr006LevelText(level: DetailLevel): string {
  const p = adr006Profile(level);
  const vertex = level === 'low' ? ADR006_VERTEX_RANGE.low : `${ADR006_VERTEX_RANGE[level]}（下限 ${p.minVertices}）`;
  return `${DETAIL_LABEL[level]}档：硬表面弦高 ≤ D/${p.chordRatio}、转角 ≤ ${p.angleDeg}°；写实人物头部/身体/服装顶点 ${vertex}；场景显式凹凸结构边长 ≥ ${p.sceneFeatureMm} mm`;
}
const ADR006_THRESHOLDS_TEXT = (() => {
  const levels: DetailLevel[] = ['low', 'medium', 'high', 'ultra'];
  const ps = levels.map(adr006Profile);
  return `ADR-006 母版门槛（低/中/高/超高）：弦高 ≤ D/${ps.map((p) => p.chordRatio).join('/')}、转角 ≤ ${ps.map((p) => p.angleDeg).join('/')}°；场景显式凹凸结构边长 ≥ ${ps.map((p) => p.sceneFeatureMm).join('/')} mm；写实人物头部/身体/服装顶点 ${levels.map((l) => ADR006_VERTEX_RANGE[l]).join(' / ')}。仅为制作与验收门槛，自动生成资产不保证达标。`;
})();
const STAGE_DETAIL_HINT = `${ADR006_THRESHOLDS_TEXT} 场景与模型各自独立。`;
const QUICK3D_EXAMPLES: Record<CreateRoute, string> = {
  mv: [
    '【标题】我的第一首 MV',
    '【时长】60秒',
    '【精细度】超高',
    '【布景】',
    '场景 主舞台：暖光舞台，木地板与柔和聚光',
    '人物 主唱：白色衬衫，肩背木吉他',
    '道具 麦克风 1.1：金属支架与复古网头',
    '【正文】',
    '[Verse]',
    '第一句歌词',
    '第二句歌词',
    '[Chorus]',
    '副歌第一句',
  ].join('\n'),
  product: [
    '【标题】我的产品广告',
    '【时长】60秒',
    '【精细度】超高',
    '【布景】',
    '场景 棚拍台：深色极简背景与冷色轮廓光',
    '人物 旁白主持人：深色西装，正面出镜',
    '道具 主产品 0.32：哑光外壳与金属按键细节',
    '【正文】',
    '第一行：产品核心卖点',
    '第二行：关键结构与材质工艺',
    '第三行：使用场景与行动号召',
  ].join('\n'),
  custom: [
    '【标题】我的短剧第 1 集',
    '【时长】120秒',
    '【精细度】超高',
    '【布景】',
    '场景 街角小店：雨夜霓虹与暖黄门灯',
    '人物 林姐：围裙，干练短发',
    '人物 阿哲：黑风衣，年轻旅人',
    '道具 招牌 1.2：旧木牌与手写字体',
    '【正文】',
    '场景1：街角小店，雨夜霓虹',
    '林姐：这么晚还开门？',
    '阿哲：灯亮着，就说明有人在等。',
  ].join('\n'),
};
const STAGE_BRIEF_PLACEHOLDER = '场景 主舞台：灯光、材质与氛围描述\n人物 主角：外貌、服装与体态描述\n道具 核心道具 0.45：造型与材质描述（0.45 为高度米，可省略）';
const STAGE_DRAFT_PREFIX = 'vmaker.v5.stageDraft.v1:';
type StageDraft = {
  stageEnabled: boolean;
  stageBrief: string;
  sceneDetail: DetailLevel;
  modelDetail: DetailLevel;
  propEngine?: PropModelEngine;
  targetMode: 'auto' | 'fixed';
  targetSeconds: string;
  singlePortrait?: boolean;
};
function isDetailId(value: unknown): value is DetailLevel {
  return typeof value === 'string' && (DETAIL_IDS as readonly string[]).includes(value);
}
function readStageDraft(projectName: string): StageDraft | null {
  const key = projectName.trim();
  if (!key) return null;
  try {
    const raw = localStorage.getItem(STAGE_DRAFT_PREFIX + key);
    if (!raw) return null;
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== 'object') return null;
    if (typeof data.stageBrief !== 'string' || data.stageBrief.length > STAGE_BRIEF_MAX_CHARS) return null;
    if (!isDetailId(data.sceneDetail) || !isDetailId(data.modelDetail)) return null;
    if (data.targetMode !== 'auto' && data.targetMode !== 'fixed') return null;
    const seconds = typeof data.targetSeconds === 'number' ? String(data.targetSeconds) : data.targetSeconds;
    if (typeof seconds !== 'string' || seconds.length > 16) return null;
    return {
      stageEnabled: data.stageEnabled === true,
      stageBrief: data.stageBrief,
      sceneDetail: data.sceneDetail,
      modelDetail: data.modelDetail,
      propEngine: resolvePropModelEngine(data.propEngine),
      targetMode: data.targetMode,
      targetSeconds: seconds,
      singlePortrait: typeof data.singlePortrait === 'boolean' ? data.singlePortrait : true,
    };
  } catch {
    return null;
  }
}
function writeStageDraft(projectName: string, draft: StageDraft): void {
  const key = projectName.trim();
  if (!key) return;
  try {
    localStorage.setItem(STAGE_DRAFT_PREFIX + key, JSON.stringify(draft));
  } catch {
    // 本地存储不可用时仅不记忆草稿，不影响创建流程
  }
}

const SAMPLE_CONTENT = {
  mv: {
    name: '深夜民谣',
    text:
      '[Verse]\n' +
      '晚风吹过旧街巷，这一刻不必匆忙\n' +
      '吉他声落进夜色里，点亮窗前温柔微光\n' +
      '[Chorus]\n' +
      '抬起手和夜空干杯，把想念唱给明天\n' +
      '灯火渐远歌声不散，我们在光里重逢',
  },
  product: {
    name: '极锋 S9 旗舰剃须刀',
    text:
      '航空级精雕钛合金机身，一眼惊艳的极简工业美学\n' +
      '三刀头独立浮动，24 齿 CNC 精钢高速贴面旋转\n' +
      '磁吸快充底座一放即合，从容开启旗舰级体验',
  },
  custom: {
    name: '雨夜重逢',
    text:
      '场景1：雨夜霓虹街角，老旅店暖黄木门\n' +
      '林深：这间旅店，三年前不是已经关门了吗？\n' +
      '周姐：灯还亮着，说明等你的人一直没走。',
  },
} as const;

type RouteDraft = {
  name: string;
  text: string;
  automatic: boolean;
  checkpointSeconds: number;
  choice?: ShotForm;
  settings: Cinema;
  sceneEngine: Exclude<Asset3dEngine, 'character-rig'>;
  smartHint: string;
  season: string;
  episode: string;
};

type KnownProjectGroup = {
  name: string;
  summaryText: string;
  nextByKind: Record<SeriesKind, { season: number; episode: number }>;
};

function routeForSeriesKind(kind: SeriesKind): CreateRoute {
  if (kind === 'mv') return 'mv';
  if (kind === 'product') return 'product';
  return 'custom';
}

function seriesKindForRoute(route: CreateRoute): SeriesKind {
  if (route === 'mv') return 'mv';
  if (route === 'product') return 'product';
  return 'drama';
}

export function CreateDialog({
  initialSeries,
  initialCreative = false,
  initialPreset,
  onCreate,
  onOpenSettings,
  settingsCloseSeq = 0,
  onClose,
}: {
  initialSeries?: SeriesMeta;
  initialCreative?: boolean;
  initialPreset?: 'mv' | 'product';
  onCreate: (project: Project, automatic: boolean, view: View, startedAt?: number, workflow?: AutoWorkflowOptions) => Promise<CreateResult>;
  onOpenSettings?: () => void;
  settingsCloseSeq?: number;
  onClose: () => void;
}) {
  const ref = useNativeDialog(onClose);
  const lockedToProject = Boolean(initialSeries);
  const initialRoute: CreateRoute = initialSeries ? routeForSeriesKind(seriesKindOf(initialSeries)) : initialCreative ? 'custom' : (initialPreset ?? 'product');
  const [route, setRoute] = useState<CreateRoute>(initialRoute);

  // Project container (shared across ALL video types: Ads + MVs + Drama can freely live in the SAME project!)
  const [useProjectGroup, setUseProjectGroup] = useState(true);
  const [projectGroupName, setProjectGroupName] = useState(initialSeries?.name ?? '');
  const [knownProjects, setKnownProjects] = useState<KnownProjectGroup[]>([]);

  // Per-video-type isolated drafts (never leak lyrics / selling points / drama script across tabs)
  const [drafts, setDrafts] = useState<Record<CreateRoute, RouteDraft>>(() => ({
    mv: {
      name: '',
      text: '',
      automatic: false,
      checkpointSeconds: 15,
      choice: 'animation',
      settings: { renderQuality: 'studio' },
      sceneEngine: 'code',
      smartHint: '',
      season: '1',
      episode: String(initialRoute === 'mv' && initialSeries ? initialSeries.episode : 1),
    },
    product: {
      name: '',
      text: '',
      automatic: false,
      checkpointSeconds: 15,
      choice: 'animation',
      settings: { renderQuality: 'photoreal' },
      sceneEngine: 'sculta',
      smartHint: '',
      season: '1',
      episode: String(initialRoute === 'product' && initialSeries ? initialSeries.episode : 1),
    },
    custom: {
      name: '',
      text: '',
      automatic: false,
      checkpointSeconds: 15,
      choice: undefined,
      settings: {},
      sceneEngine: 'code',
      smartHint: '',
      season: String(initialRoute === 'custom' && initialSeries ? initialSeries.season : 1),
      episode: String(initialRoute === 'custom' && initialSeries ? initialSeries.episode : 1),
    },
  }));

  const [parseDrama, setParseDrama] = useState(true);
  const [creative, setCreative] = useState(initialCreative);
  const [brief, setBrief] = useState('');
  const [script, setScript] = useState<Project | null>(null);
  const [scriptAdopted, setScriptAdopted] = useState(false);
  const [confirmMode, setConfirmMode] = useState<'none' | 'auto' | 'script'>('none');
  const [authorized, setAuthorized] = useState(false);
  const [modelStatus, setModelStatus] = useState<ModelBindingStatus | null | undefined>(undefined);
  const [tripoStatus, setTripoStatus] = useState<{ configured: boolean } | null | undefined>(undefined);
  const [statusTick, setStatusTick] = useState(0);
  const [musicTick, setMusicTick] = useState(0);
  const [musicState, setMusicState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [draftLimit, setDraftLimit] = useState(DRAFT_PAGE_SIZE);

  // MV-only state
  const [mvMood, setMvMood] = useState<string>(MV_MOODS[0].id);
  const [audioTracks, setAudioTracks] = useState<AudioLibraryAsset[]>([]);
  const [musicSettings, setMusicSettings] = useState<MusicSettings | null>(null);
  const [mvAudioMode, setMvAudioMode] = useState<'generate' | 'existing'>('generate');
  const [mvMusicProvider, setMvMusicProvider] = useState<MusicProvider>('ace-step');
  const musicProviderTouched = useRef(false);
  const [mvTrack, setMvTrack] = useState<AudioLibraryAsset | null>(null);
  const [uploadingAudio, setUploadingAudio] = useState(false);

  // Product-only state
  const [prodStyle, setProdStyle] = useState<string>(PRODUCT_STYLES[0].id);

  // 一键自动成片 · 统一 3D 布景（项目级本地草稿只存布景字段，不含任何密钥）
  const [stageEnabled, setStageEnabled] = useState(false);
  const [stageBrief, setStageBrief] = useState('');
  const [sceneDetail, setSceneDetail] = useState<DetailLevel>(STAGE_BRIEF_DEFAULT_DETAIL);
  const [modelDetail, setModelDetail] = useState<DetailLevel>(STAGE_BRIEF_DEFAULT_DETAIL);
  const [propEngine, setPropEngine] = useState<PropModelEngine>('code');
  const [targetMode, setTargetMode] = useState<'auto' | 'fixed'>('auto');
  const [targetSeconds, setTargetSeconds] = useState('30');
  // 新建视频统一布景默认单张定妆图本机拟合（仅对人物生效）；用户可改选 126 格，选择不被自动改写。
  const [singlePortrait, setSinglePortrait] = useState(true);
  const [quick3d, setQuick3d] = useState(false);
  const [autoExport, setAutoExport] = useState(false);
  const quickStageRef = useRef<string | null>(null);
  const quickTitleRef = useRef<string | null>(null);
  const quickSecondsRef = useRef<string | null>(null);
  const quickDetailRef = useRef<DetailLevel | null>(null);
  const [stageAttempted, setStageAttempted] = useState(false);
  const [stageBriefTouched, setStageBriefTouched] = useState(false);
  const [targetTouched, setTargetTouched] = useState(false);
  const [bgmEnabled, setBgmEnabled] = useState(false);
  const stageBriefRef = useRef<HTMLTextAreaElement>(null);
  const stageTargetRef = useRef<HTMLInputElement>(null);
  const stageLoadedRef = useRef('');
  const stageSuppressSaveRef = useRef(false);

  const firstScriptAt = useRef<number>();
  const [scriptProjectId] = useState(() => crypto.randomUUID());
  const [prepStep, setPrepStep] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef<AbortController | null>(null);

  const cur = drafts[route];
  const patchCur = useCallback((patch: Partial<RouteDraft>) => {
    setDrafts((prev) => ({ ...prev, [route]: { ...prev[route], ...patch } }));
  }, [route]);

  const isCustom = route === 'custom';
  const activeCreative = isCustom && creative;
  const directed = activeCreative && scriptAdopted ? script : null;
  const activeMoodObj = MV_MOODS.find((m) => m.id === mvMood) ?? MV_MOODS[0];
  const activeProdStyleObj = PRODUCT_STYLES.find((s) => s.id === prodStyle) ?? PRODUCT_STYLES[0];
  const activeMode = modeForRoute(route);

  const quickDoc = useMemo(() => (quick3d ? parseQuick3dDocument(cur.text) : null), [quick3d, cur.text]);
  const effectiveInputText = quickDoc ? quickDoc.body : cur.text;

  const normalizedScriptText = useMemo(() => {
    if (activeCreative) return cur.text;
    if (route === 'product') return normalizeProductScript(effectiveInputText, activeProdStyleObj.scene);
    return effectiveInputText;
  }, [route, activeCreative, effectiveInputText, activeProdStyleObj.scene]);

  const mvSource = useMemo(() => {
    if (route !== 'mv' || activeCreative) return null;
    try {
      return readMvSource(effectiveInputText);
    } catch {
      return { structured: false, lyrics: '', lines: [], chapters: [] };
    }
  }, [route, activeCreative, effectiveInputText]);

  const storyboardKind = route === 'mv' ? 'mv' : route === 'product' ? 'product' : 'drama';
  const storyRequest = useMemo<StoryboardRequest>(() => ({
    kind: storyboardKind,
    raw: activeCreative ? '' : effectiveInputText,
    ...(route === 'mv' && mvAudioMode === 'existing' && mvTrack ? { trackFrames: mvTrack.sourceFrames } : {}),
    ...(route === 'mv' ? { style: activeMoodObj.label } : route === 'product' ? { style: activeProdStyleObj.label } : {}),
  }), [storyboardKind, activeCreative, effectiveInputText, route, mvAudioMode, mvTrack, activeMoodObj.label, activeProdStyleObj.label]);
  const previewTargetTrim = targetSeconds.trim();
  const previewTargetNum = Number(previewTargetTrim);
  const previewTargetFrames = cur.automatic && stageEnabled && targetMode === 'fixed'
    && previewTargetTrim !== '' && Number.isInteger(previewTargetNum)
    && previewTargetNum >= STAGE_TARGET_SECONDS_MIN && previewTargetNum <= STAGE_TARGET_SECONDS_MAX
    ? Math.round(previewTargetNum * FPS)
    : null;
  const planner = useStoryboardPlanner(storyRequest, scriptProjectId, onOpenSettings, previewTargetFrames);
  const requiresPlan = !activeCreative && planner.requiresPlan;
  const storyResult = !activeCreative ? planner.result : null;
  const hasStoryResult = Boolean(storyResult && storyResult.shots.length > 0);

  // 预览成功或改稿后不再残留「请先…」提示
  useEffect(() => {
    if (!error) return;
    if (hasStoryResult && error.startsWith('请先')) setError('');
  }, [error, hasStoryResult]);
  const baseScriptText = storyResult ? storyResult.scriptText : normalizedScriptText;
  const mvTrackShort = route === 'mv' && mvAudioMode === 'existing' && mvTrack && storyResult
    ? mvTrack.sourceFrames < storyResult.shots.length * 30
    : false;

  const detectedDrama = !activeCreative && parseDrama && (
    storyResult ? true : requiresPlan ? false : (route === 'product' || looksLikeDramaScript(normalizedScriptText))
  );
  const prepPreview = useMemo(() => (detectedDrama ? extractScriptPrep(baseScriptText) : null), [detectedDrama, baseScriptText]);
  const canPrep = Boolean(prepPreview && (prepPreview.scenes.length > 0 || prepPreview.characters.length > 0) && !cur.automatic && !activeCreative);
  const form = cur.choice ?? (directed ? 'animation' : (route !== 'custom' ? 'animation' : (cur.automatic || detectedDrama) ? 'image' : 'template'));
  const needsScript = activeCreative && !directed;
  const stageInlineCandidate = !needsScript && cur.automatic && stageEnabled && hasStoryResult;

  useEffect(() => () => writing.current?.abort(), []);

  // 自动成片确认页读取本机模型绑定与 Tripo 配置状态（只读本地配置，不发起付费请求）
  useEffect(() => {
    if (confirmMode !== 'auto' && !stageInlineCandidate) return;
    const c = new AbortController();
    setModelStatus(undefined);
    rpc<unknown>('media.ai.status', {}, { signal: c.signal })
      .then((raw) => { if (!c.signal.aborted) setModelStatus(parseModelStatus(raw)); })
      .catch(() => { if (!c.signal.aborted) setModelStatus(null); });
    const needsTripo = route === 'product' && cur.sceneEngine === 'tripo';
    setTripoStatus(undefined);
    if (needsTripo) {
      rpc<unknown>('tripo.status', {}, { signal: c.signal })
        .then((raw) => { if (!c.signal.aborted) setTripoStatus(parseTripoStatus(raw)); })
        .catch(() => { if (!c.signal.aborted) setTripoStatus(null); });
    } else {
      setTripoStatus({ configured: false });
    }
    return () => c.abort();
  }, [confirmMode, stageInlineCandidate, statusTick, route, cur.sceneEngine]);

  // 核对页打开后把滚动位置拉回顶部，确保移动端首屏可见核对结果。
  useEffect(() => {
    if (confirmMode === 'none' && !prepStep) return;
    const body = ref.current?.querySelector<HTMLElement>('.cm-scrollBody');
    if (body) body.scrollTop = 0;
  }, [confirmMode, prepStep]);

  // Load MV tracks & music settings（所有类型都读取配乐设置，非 MV 用于 ACE-Step 纯配乐开关）
  useEffect(() => {
    const c = new AbortController();
    setMusicState('loading');
    if (route === 'mv') {
      rpc<unknown>('audio.list.all', {}, { signal: c.signal })
        .then((raw) => AudioLibrarySchema.parse(raw))
        .then((audioLib) => { if (!c.signal.aborted) setAudioTracks(audioLib.assets.filter((a) => a.kind === 'music')); })
        .catch(() => {});
    }
    rpc<unknown>('music.settings.get', {}, { signal: c.signal })
      .then((raw) => {
        if (c.signal.aborted) return;
        const ms = MusicSettingsSchema.parse(raw);
        setMusicSettings(ms);
        if (route === 'mv' && !musicProviderTouched.current) {
          setMvMusicProvider(ms.profiles['ace-step']?.url ? 'ace-step' : ms.provider);
        }
        setMusicState('ready');
      })
      .catch(() => { if (!c.signal.aborted) setMusicState('error'); });
    return () => c.abort();
  }, [route, musicTick, settingsCloseSeq]);

  // 按项目名自动带入上次填写的布景设定（可覆盖）
  const stageDraftName = projectGroupName.trim();
  useEffect(() => {
    if (!stageDraftName || stageLoadedRef.current === stageDraftName) return;
    stageLoadedRef.current = stageDraftName;
    stageSuppressSaveRef.current = true;
    const draft = readStageDraft(stageDraftName);
    if (!draft) return;
    setStageEnabled(draft.stageEnabled);
    setStageBrief(draft.stageBrief);
    setSceneDetail(draft.sceneDetail);
    setModelDetail(draft.modelDetail);
    setPropEngine(draft.propEngine ?? 'code');
    setTargetMode(draft.targetMode);
    setTargetSeconds(draft.targetSeconds);
    setSinglePortrait(draft.singlePortrait !== false);
    setStageAttempted(false);
    setStageBriefTouched(false);
    setTargetTouched(false);
    setError('');
  }, [stageDraftName]);

  useEffect(() => {
    if (!stageDraftName) return;
    if (stageSuppressSaveRef.current) {
      stageSuppressSaveRef.current = false;
      return;
    }
    writeStageDraft(stageDraftName, { stageEnabled, stageBrief, sceneDetail, modelDetail, propEngine, targetMode, targetSeconds, singlePortrait });
  }, [stageDraftName, stageEnabled, stageBrief, sceneDetail, modelDetail, propEngine, targetMode, targetSeconds, singlePortrait]);

  // 快捷 3D 制作稿：独行标记字段自动带入（仅在标记内容变化时同步，用户手改标题/布景不被覆盖）
  useEffect(() => {
    quickStageRef.current = null;
    quickTitleRef.current = null;
    quickSecondsRef.current = null;
    quickDetailRef.current = null;
  }, [route, quick3d]);

  useEffect(() => {
    if (!quick3d || !quickDoc) return;
    if (quickDoc.title !== undefined && quickDoc.title !== quickTitleRef.current) {
      quickTitleRef.current = quickDoc.title;
      patchCur({ name: quickDoc.title });
    }
    if (quickDoc.seconds !== undefined && String(quickDoc.seconds) !== quickSecondsRef.current) {
      quickSecondsRef.current = String(quickDoc.seconds);
      setTargetMode('fixed');
      setTargetSeconds(String(quickDoc.seconds));
      setTargetTouched(false);
    }
    if (quickDoc.detail !== undefined && quickDoc.detail !== quickDetailRef.current) {
      quickDetailRef.current = quickDoc.detail;
      setSceneDetail(quickDoc.detail);
      setModelDetail(quickDoc.detail);
    }
    if (quickDoc.stage !== undefined && quickDoc.stage !== quickStageRef.current) {
      quickStageRef.current = quickDoc.stage;
      setStageBrief(quickDoc.stage);
    }
  }, [quick3d, quickDoc, patchCur]);

  useEffect(() => {
    if (settingsCloseSeq === 0) return;
    setStatusTick((n) => n + 1);
  }, [settingsCloseSeq]);

  // Load ALL existing project containers (both saved workspaces incl. 0-video projects, and series from existing videos)
  useEffect(() => {
    const c = new AbortController();
    Promise.all([
      rpc<unknown>('project.list.all', { detailed: true }, { signal: c.signal }).then(parseSummaries).catch(() => [] as Summary[]),
      rpc<unknown>('workspace.list.all', {}, { signal: c.signal }).then((raw) => WorkspaceListSchema.parse(raw).items).catch(() => [] as WorkspaceContainer[]),
    ])
      .then(([list, workspaces]) => {
        if (c.signal.aborted) return;
        const byName = new Map<string, Summary[]>();
        for (const ws of workspaces) {
          if (!byName.has(ws.name)) byName.set(ws.name, []);
        }
        for (const item of list) {
          if (!item.series) continue;
          const arr = byName.get(item.series.name) ?? [];
          arr.push(item);
          byName.set(item.series.name, arr);
        }
        const groups: KnownProjectGroup[] = [...byName.entries()].map(([name, items]) => {
          const nextOf = (kind: SeriesKind) => {
            const matched = items.filter((i) => seriesKindOf(i.series) === kind);
            if (matched.length === 0) return { season: 1, episode: 1 };
            let maxS = 1;
            let maxE = 0;
            for (const m of matched) {
              const s = m.series?.season ?? 1;
              const ep = m.series?.episode ?? 0;
              if (s > maxS || (s === maxS && ep > maxE)) { maxS = s; maxE = ep; }
            }
            return { season: maxS, episode: Math.min(999, maxE + 1) };
          };
          return {
            name,
            summaryText: items.length > 0 ? summarizeProjectKinds(items).text : '0 条视频',
            nextByKind: {
              product: nextOf('product'),
              mv: nextOf('mv'),
              drama: nextOf('drama'),
            },
          };
        });
        setKnownProjects(groups);
        if (initialSeries?.name) {
          const matched = groups.find((g) => g.name === initialSeries.name);
          if (matched) {
            setDrafts((prev) => ({
              product: { ...prev.product, season: '1', episode: String(matched.nextByKind.product.episode) },
              mv: { ...prev.mv, season: '1', episode: String(matched.nextByKind.mv.episode) },
              custom: { ...prev.custom, season: String(matched.nextByKind.drama.season), episode: String(matched.nextByKind.drama.episode) },
            }));
          }
        }
      })
      .catch(() => {});
    return () => c.abort();
  }, [initialSeries?.name]);

  async function uploadMvSong(file: File) {
    if (busy || uploadingAudio) return;
    if (!file.size || file.size > 64 * 1024 * 1024) {
      setError('请选择不超过 64 MiB 的音频文件（MP3 / WAV / FLAC）');
      return;
    }
    setUploadingAudio(true);
    setError('');
    try {
      const response = await fetch('/media/import', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-vmaker-kind': 'audio' },
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || '音频导入失败');
      const sound = SoundAssetSchema.parse(result.sound);
      const trackName = Array.from(file.name.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'MV 歌曲').slice(0, 40).join('');
      const created: AudioLibraryAsset = {
        id: crypto.randomUUID(),
        name: trackName,
        kind: 'music',
        src: sound.src,
        sourceFrames: sound.sourceFrames,
        model: sound.model,
      };
      planner.reset();
      setMvTrack(created);
      setMvAudioMode('existing');
      setAudioTracks((prev) => [created, ...prev.filter((x) => x.src !== created.src)]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setUploadingAudio(false);
    }
  }

  function applyQuickMusicDefaults(target: CreateRoute) {
    if (target === 'mv') {
      planner.reset();
      setMvTrack(null);
      setMvAudioMode('generate');
    } else {
      setBgmEnabled(true);
    }
  }

  function enableQuick3d() {
    if (busy) return;
    setQuick3d(true);
    patchCur({ automatic: true });
    setStageEnabled(true);
    setAutoExport(true);
    setStageAttempted(false);
    setStageBriefTouched(false);
    setTargetTouched(false);
    if (route === 'custom') setCreative(false);
    applyQuickMusicDefaults(route);
    setError('');
  }

  function exitQuick3d() {
    if (!quick3d) return;
    setQuick3d(false);
    setAutoExport(false);
    setAuthorized(false);
    setError('');
  }

  function switchRoute(next: CreateRoute) {
    if (busy || next === route) return;
    setError('');
    if (quick3d) applyQuickMusicDefaults(next);
    setRoute(next);
  }

  function selectProjectGroupName(val: string) {
    setProjectGroupName(val);
    const matched = knownProjects.find((k) => k.name === val.trim());
    if (matched) {
      setDrafts((prev) => ({
        product: { ...prev.product, season: '1', episode: String(matched.nextByKind.product.episode) },
        mv: { ...prev.mv, season: '1', episode: String(matched.nextByKind.mv.episode) },
        custom: { ...prev.custom, season: String(matched.nextByKind.drama.season), episode: String(matched.nextByKind.drama.episode) },
      }));
    }
  }

  function fillSample() {
    if (busy) return;
    const sample = SAMPLE_CONTENT[route];
    patchCur({
      name: cur.name.trim() ? cur.name : sample.name,
      text: sample.text,
    });
    setError('');
  }

  // Project container metadata: ANY video (Product Ad / MV / Drama) can live in ANY project and share its asset pool!
  const parsedSeries = useMemo<SeriesMeta | undefined>(() => {
    if (!useProjectGroup) return undefined;
    const clean = projectGroupName.trim();
    if (!clean) return undefined;
    const kind = seriesKindForRoute(route);
    const s = kind === 'drama' ? Math.max(1, Math.min(99, Math.trunc(Number(cur.season) || 1))) : 1;
    const ep = Math.max(1, Math.min(999, Math.trunc(Number(cur.episode) || 1)));
    const checked = SeriesMetaSchema.safeParse({ name: clean, kind, season: s, episode: ep });
    return checked.success ? checked.data : undefined;
  }, [route, useProjectGroup, projectGroupName, cur.season, cur.episode]);

  const stageOn = cur.automatic && stageEnabled;
  const stageBriefTrim = stageBrief.trim();
  const stageValidation = useMemo(
    () => (stageOn ? (() => { try { const items = parseStageBrief(stageBrief); return { ok: true as const, items, error: null as string | null }; } catch (err) { return { ok: false as const, items: null, error: err instanceof Error && err.message ? err.message : '布景设定无效' }; } })() : null),
    [stageOn, stageBrief],
  );
  const parsedStage: StageBriefItem[] | null = stageValidation?.ok ? stageValidation.items : null;
  const stageScene = parsedStage?.find((item) => item.role === 'scene');
  const stagePersons = parsedStage?.filter((item) => item.role === 'person') ?? [];
  const stageProps = parsedStage?.filter((item) => item.role === 'prop') ?? [];
  const stageBriefErrorMsg = stageOn
    ? (stageBriefTrim ? (stageValidation && !stageValidation.ok ? stageValidation.error : null) : '统一 3D 布景至少需要 1 行「场景 名称：描述」')
    : null;
  const targetSecondsTrim = targetSeconds.trim();
  const targetSecondsNum = Number(targetSecondsTrim);
  const targetIsInteger = targetSecondsTrim !== '' && Number.isInteger(targetSecondsNum);
  const targetBaseError = stageOn && targetMode === 'fixed' && (!targetIsInteger || targetSecondsNum < STAGE_TARGET_SECONDS_MIN || targetSecondsNum > STAGE_TARGET_SECONDS_MAX)
    ? `目标总时长需为 ${STAGE_TARGET_SECONDS_MIN}-${STAGE_TARGET_SECONDS_MAX} 的整数秒`
    : null;
  const effectiveForm: ShotForm = stageOn ? 'animation' : form;
  const effectiveSceneEngine = stageOn ? 'code' : cur.sceneEngine;
  const effectiveCharacterEngine = stageOn ? 'character-rig' : activeMode.characterEngine;
  const wantsAutoBgmNow = cur.automatic && route !== 'mv' && bgmEnabled && !needsScript;

  const activeWorkflow = useMemo<AutoWorkflowOptions | undefined>(() => {
    if (!cur.automatic || needsScript || !normalizedScriptText.trim()) return undefined;
    if (requiresPlan && !hasStoryResult) return undefined;
    const cleanLyrics = route === 'mv' ? (mvSource?.lyrics ?? '') : '';
    const wantsAutoSong = route === 'mv' && mvAudioMode === 'generate' && !mvTrack;
    const stageActive = stageOn && stageBrief.trim().length > 0;
    const explicitTarget = stageOn && targetMode === 'fixed' && targetBaseError === null ? targetSecondsNum : undefined;
    return {
      modeId: activeMode.id,
      scriptText: storyResult ? storyResult.scriptText : normalizedScriptText,
      ...(parsedSeries?.name ? { seriesName: parsedSeries.name } : {}),
      sceneEngine: stageOn ? 'code' : cur.sceneEngine,
      characterEngine: stageOn ? 'character-rig' : activeMode.characterEngine,
      generateConceptImageFirst: stageOn ? true : activeMode.generateConceptImageFirst,
      checkpointSeconds: cur.checkpointSeconds,
      ...(stageActive ? {
        stageBrief: stageBrief.trim(),
        sceneDetail,
        modelDetail,
        singlePortrait,
        propEngine,
        ...(explicitTarget !== undefined ? { targetSeconds: explicitTarget } : {}),
      } : {}),
      ...(autoExport ? { autoExport: true } : {}),
      ...(wantsAutoSong ? {
        autoMusic: {
          provider: mvMusicProvider,
          ...(musicSettings ? { revision: musicSettings.revision } : {}),
          prompt: `${activeMoodObj.label}，${activeMoodObj.scene.replace(/^场景\d*[：:]/, '')}`,
          lyrics: cleanLyrics,
          songName: cur.name.trim() || activeMoodObj.label,
        },
      } : (route !== 'mv' && bgmEnabled) ? {
        autoMusic: {
          provider: 'ace-step',
          ...(musicSettings ? { revision: musicSettings.revision } : {}),
          prompt: route === 'product'
            ? `${activeProdStyleObj.label}，纯音乐产品广告配乐，无人声`
            : '剧集短片纯音乐配乐，无人声',
          lyrics: '',
          songName: cur.name.trim() || (route === 'product' ? activeProdStyleObj.label : '纯音乐配乐'),
        },
      } : {}),
      ...(route === 'mv' && (wantsAutoSong || mvTrack) ? { skipVoiceover: true } : {}),
    };
  }, [cur.automatic, cur.checkpointSeconds, cur.text, cur.sceneEngine, cur.name, needsScript, normalizedScriptText, route, mvAudioMode, mvTrack, activeMode, parsedSeries, mvMusicProvider, musicSettings, activeMoodObj, storyResult, hasStoryResult, mvSource, requiresPlan, stageOn, stageBrief, sceneDetail, modelDetail, singlePortrait, propEngine, targetMode, targetBaseError, targetSecondsNum, bgmEnabled, activeProdStyleObj, autoExport]);

  const wantsAutoSongNow = cur.automatic && route === 'mv' && mvAudioMode === 'generate' && !mvTrack;
  const autoSongLyricErrorText = wantsAutoSongNow ? autoSongLyricError(mvMusicProvider, mvSource?.lyrics ?? '') : null;
  const mvMusicNeedsUrl = mvMusicProvider === 'ace-step' || mvMusicProvider === 'minimax-compatible';
  const musicChecking = ((wantsAutoSongNow && mvMusicNeedsUrl) || wantsAutoBgmNow) && (musicState === 'idle' || musicState === 'loading');
  const musicCheckFailed = ((wantsAutoSongNow && mvMusicNeedsUrl) || wantsAutoBgmNow) && musicState === 'error';
  const mvMusicUnconfigured = wantsAutoSongNow
    && mvMusicNeedsUrl
    && musicState === 'ready'
    && !musicSettings?.profiles[mvMusicProvider]?.url;
  const bgmMusicCheckFailed = wantsAutoBgmNow && musicState === 'error';
  const bgmMusicUnconfigured = wantsAutoBgmNow
    && musicState === 'ready'
    && !musicSettings?.profiles['ace-step']?.url;

  const estimate = useMemo<DraftProject>(() => {
    if (needsScript || (!directed && !normalizedScriptText.trim())) return { kind: 'idle' };
    if (requiresPlan && !hasStoryResult) return { kind: 'idle' };
    const seriesDefault = parsedSeries
      ? `${parsedSeries.name} ${formatSeriesCode(parsedSeries)}`
      : '';
    const fallbackName = seriesDefault
      || (route === 'mv'
        ? `${activeMoodObj.label} MV`
        : route === 'product'
          ? `${activeProdStyleObj.label}产品广告`
          : '未命名短片');
    const finalName = cur.name.trim() || directed?.name || fallbackName;
    if (Array.from(finalName).length > 60) return { kind: 'error', message: '项目名需为 1-60 字' };
    try {
      const base = directed
        ?? (storyResult
          ? { id: scriptProjectId, name: finalName, revision: 0, shots: storyResult.shots, ...(parsedSeries ? { series: parsedSeries } : {}) }
          : detectedDrama ? parseScriptProject(finalName, normalizedScriptText, parsedSeries) : makeProject(finalName, normalizedScriptText));
      const defaults = cleanCinema(cur.settings);
      const preShots = base.shots.map((shot) => {
        const merged = defaults ? mergeCinema(shot.cinema, defaults) : shot.cinema;
        const cinema = stageOn ? { ...(merged ?? {}), renderQuality: 'studio' as const } : merged;
        return { ...shot, form: effectiveForm, ...(cinema && { cinema }) };
      });
      const targetFrames = stageOn && targetMode === 'fixed' && targetBaseError === null
        ? Math.round(targetSecondsNum * FPS)
        : null;
      let shots = preShots;
      if (targetFrames !== null) {
        try {
          const fitted = fitShotFrames(preShots.map((shot) => shot.frames), targetFrames);
          shots = preShots.map((shot, index) => ({ ...shot, frames: fitted[index]! }));
        } catch {
          // 目标时长超出镜头物理范围时保留原时长，由字段错误阻止提交并提示可操作原因。
          shots = preShots;
        }
      }
      const mvSounds: SoundClip[] | undefined = route === 'mv' && mvAudioMode === 'existing' && mvTrack ? (() => {
        const total = Math.max(1, totalFrames(shots));
        const fade = Math.min(Math.floor(total / 3), 15);
        return [{
          id: crypto.randomUUID(),
          src: mvTrack.src,
          sourceFrames: mvTrack.sourceFrames,
          model: mvTrack.model,
          name: Array.from(mvTrack.name).slice(0, 60).join('') || 'MV 歌曲',
          kind: 'music',
          start: 0,
          offset: 0,
          frames: total,
          loop: false,
          muted: false,
          gain: 0.85,
          fadeIn: fade,
          fadeOut: fade,
        }];
      })() : undefined;
      const project: Project = {
        ...base,
        name: finalName,
        ...(parsedSeries ? { series: parsedSeries } : {}),
        shots,
        ...(mvSounds ? { sounds: mvSounds } : {}),
      };
      const planWorkflow = stageOn && !parsedStage && activeWorkflow
        ? { ...activeWorkflow, stageBrief: undefined }
        : activeWorkflow;
      return { kind: 'ready', project, plan: planAutomatic(project, planWorkflow) };
    } catch (err) {
      return { kind: 'error', message: errorText(err) };
    }
  }, [needsScript, directed, cur.name, cur.settings, normalizedScriptText, effectiveForm, detectedDrama, parsedSeries, route, mvAudioMode, mvTrack, activeWorkflow, activeMoodObj.label, activeProdStyleObj.label, hasStoryResult, storyResult, scriptProjectId, requiresPlan, stageOn, parsedStage, targetMode, targetBaseError, targetSecondsNum]);

  const targetErrorMsg = (() => {
    if (!stageOn || targetMode !== 'fixed') return null;
    if (targetBaseError) return targetBaseError;
    if (estimate.kind !== 'ready') return null;
    const count = estimate.project.shots.length;
    const frames = Math.round(targetSecondsNum * FPS);
    const minTotal = count * 30;
    const maxTotal = count * 1800;
    if (frames < minTotal || frames > maxTotal) {
      return `目标总时长 ${targetSecondsNum} 秒无法与 ${count} 个镜头对齐：每镜需 1-60 秒，总计需在 ${count}-${count * 60} 秒之间`;
    }
    return null;
  })();
  const showBriefError = Boolean(stageOn && (stageAttempted || stageBriefTouched || (quick3d && (stageBrief.trim().length > 0 || (quickDoc?.body.trim().length ?? 0) > 0))) && stageBriefErrorMsg);
  const showTargetError = Boolean(stageOn && (stageAttempted || targetTouched) && targetErrorMsg);

  function guardStage(): boolean {
    if (quick3d && quickDoc && quickDoc.errors.length > 0) {
      setStageAttempted(true);
      setError(quickDoc.errors[0] ?? '快捷制作稿格式有误');
      return false;
    }
    if (!stageOn) return true;
    const briefIssue = stageBriefErrorMsg;
    const targetIssue = targetErrorMsg;
    if (!briefIssue && !targetIssue) return true;
    setStageAttempted(true);
    setError(briefIssue || targetIssue || '请先修正统一 3D 布景设定');
    if (briefIssue) requestAnimationFrame(() => stageBriefRef.current?.focus());
    else requestAnimationFrame(() => stageTargetRef.current?.focus());
    return false;
  }

  async function writeScript() {
    if (busy || writing.current) return;
    if (!brief.trim()) return setError('请输入视频创意');
    const controller = new AbortController();
    writing.current = controller;
    setBusy(true);
    setError('');
    try {
      firstScriptAt.current ??= Date.now();
      const raw = await rpc('media.script.generate', {
        brief: brief.trim(), ...usageContext(scriptProjectId),
      }, { signal: controller.signal });
      const project = directedProject(raw, scriptProjectId);
      setScript(project);
      setScriptAdopted(false);
      setDraftLimit(DRAFT_PAGE_SIZE);
    } catch (err) {
      if (!controller.signal.aborted) setError(errorText(err));
    } finally {
      writing.current = null;
      setBusy(false);
      setConfirmMode('none');
    }
  }

  function updateDraftShot(index: number, patch: { caption?: string; direction?: string }) {
    if (busy) return;
    setScript((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        shots: prev.shots.map((shot, i) => (i === index ? withEditedShot(shot, patch) : shot)),
      };
    });
    setError('');
  }

  function adoptDraft() {
    if (busy || !script) return;
    if (!script.name.trim()) return setError('请填写草稿标题');
    if (script.shots.some((shot) => !shot.draft.caption.trim())) return setError('请补全草稿中每一镜的旁白');
    if (script.shots.some((shot) => !(shot.direction ?? '').trim())) return setError('请补全草稿中每一镜的画面说明');
    setScriptAdopted(true);
    setDraftLimit(DRAFT_PAGE_SIZE);
    patchCur({ choice: 'animation', ...(!cur.name.trim() ? { name: script.name } : {}) });
    setError('');
  }

  function openConfirm(mode: 'auto' | 'script') {
    if (busy || planner.busy) return;
    setError('');
    setAuthorized(false);
    setModelStatus(undefined);
    setTripoStatus(undefined);
    setConfirmMode(mode);
  }

  function closeConfirm() {
    if (busy) return;
    setAuthorized(false);
    setConfirmMode('none');
  }

  function startAuto() {
    if (busy || estimate.kind !== 'ready' || !plan) return;
    if (!guardStage()) return;
    const blocker = autoAuthorizeBlocker({ authorized, checklist });
    if (blocker) {
      setError(blocker);
      return;
    }
    void submitProject(estimate.project);
  }

  async function submitProject(project: Project) {
    if (busy) return;
    if (cur.automatic && wantsAutoSongNow) {
      const lyricError = autoSongLyricError(mvMusicProvider, mvSource?.lyrics ?? '');
      if (lyricError) {
        setError(lyricError);
        return;
      }
    }
    if (cur.automatic) {
      const blocker = autoAuthorizeBlocker({ authorized, checklist });
      if (blocker) {
        setError(blocker);
        return;
      }
    }
    if (cur.automatic && mvMusicUnconfigured) {
      setError('当前选择的本机音乐服务尚未保存地址，请点上方「配置本机音乐」或改选其他音乐来源。');
      return;
    }
    if (cur.automatic && wantsAutoBgmNow && bgmMusicUnconfigured) {
      setError('ACE-Step 纯配乐尚未保存本机音乐服务地址，请点「配置本机音乐」或关闭纯配乐开关。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await onCreate(project, cur.automatic, (directed || detectedDrama) ? 'script' : 'board',
        directed ? firstScriptAt.current : undefined, cur.automatic ? activeWorkflow : undefined);
      if (result.done) ref.current?.close('created');
      else if (result.error) setError(result.error);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function pendingHint(): string {
    if (quick3d) {
      if (quickDoc && quickDoc.errors.length > 0) return quickDoc.errors[0]!;
      if (!(quickDoc?.body ?? '').trim()) return '请粘贴正文；可连同【布景】【时长】【精细度】一起粘贴，或粘贴正文后在下方单独填布景';
      if (stageBriefErrorMsg) return stageBriefErrorMsg;
      return '请先点上方「AI 分镜」生成分镜结果，再明确授权开始制作';
    }
    if (requiresPlan && cur.text.trim()) return '请先点「AI 分镜」或「本地按段分镜」生成分镜结果，再创建分镜';
    return route === 'mv' ? '请先输入或填入示例歌词' : route === 'product' ? '请先输入产品卖点或点「填入示例」' : '请先粘贴或输入剧本';
  }

  async function submit() {
    if (busy) return;
    if (planner.busy) return setError('AI 正在分镜，请等待完成或先停止分镜，避免提交本地估算');
    if (estimate.kind !== 'ready') {
      return setError(estimate.kind === 'error' ? estimate.message : pendingHint());
    }
    await submitProject(estimate.project);
  }

  function requestAutoPlan() {
    if (busy) return;
    if (planner.busy) return setError('AI 正在分镜，请等待完成或先停止分镜，避免提交本地估算');
    if (!guardStage()) return;
    if (estimate.kind !== 'ready' || !plan) {
      setError(estimate.kind === 'error' ? estimate.message : pendingHint());
      return;
    }
    if (wantsAutoSongNow) {
      const lyricError = autoSongLyricError(mvMusicProvider, mvSource?.lyrics ?? '');
      if (lyricError) {
        setError(lyricError);
        return;
      }
    }
    openConfirm('auto');
  }

  function smartFillFromInput() {
    const raw = (activeCreative ? brief : cur.text).trim();
    const firstLine = raw.split(/\n+/).map(l => l.replace(/^(?:场景\d*[：:]|镜头\d*[：:]|[^：:]{1,8}[：:])\s*/, '').trim()).find(Boolean) ?? '';
    const inferredName = firstLine
      ? Array.from(firstLine.replace(/[，。！？、；;.,!?].*$/, '').trim()).slice(0, 18).join('')
      : (route === 'mv' ? '音乐 MV' : route === 'product' ? '产品广告' : '新短片');

    const isProductText = route === 'product' || /(剃须刀|耳机|音箱|手表|手机|相机|咖啡机|家电|产品|工业|棚拍|科技|金属)/.test(raw);
    const isRainNight = /(雨夜|大雨|霓虹|夜雨|夜景|深夜|赛博|街头)/.test(raw);
    const isWarmIndoor = /(木质|民谣|旅店|房间|客厅|咖啡|暖光|篝火|酒馆|室内|舞台)/.test(raw);
    const isSunset = /(夕阳|黄昏|落日|余晖|海边)/.test(raw);
    const isMvText = route === 'mv' || /(歌曲|民谣|主唱|副歌|乐队|舞台|演唱|MV)/i.test(raw);

    const stageLocked = cur.automatic && stageEnabled;
    const nextCamera: Cinema = {
      ...cur.settings,
      framing: isProductText ? '近景' : '全景',
      angle: '平视',
      move: isProductText ? '弧移' : '缓推',
      light: isProductText || isRainNight ? '冷调侧光' : isSunset ? '夕阳逆光' : isWarmIndoor ? '暖调侧光' : '正午顺光',
      renderQuality: stageLocked ? 'studio' : isProductText ? 'photoreal' : 'studio',
    };
    const qualityLabel = stageLocked ? '影棚快渲（统一 3D 逐帧）' : nextCamera.renderQuality === 'photoreal' ? '实拍质感精修' : '影棚快渲';
    const genreLabel = isProductText ? '产品广告' : isMvText ? '音乐 MV' : '剧集短片';
    patchCur({
      ...(!cur.name.trim() && inferredName ? { name: inferredName } : {}),
      choice: 'animation',
      settings: nextCamera,
      smartHint: `已按「${genreLabel}」智能填参：3D 动画 · ${qualityLabel} · ${nextCamera.move} · ${nextCamera.light}`,
    });
    setError('');
  }

  // estimate.plan 已按 activeWorkflow.singlePortrait 计入 126 格多视角生图（未建模人物每人 1 次），此处不得重复叠加。
  const plan = estimate.kind === 'ready' ? estimate.plan : null;
  const planTotal = plan ? createPlanTotal(plan) : 0;
  const planSummary = plan ? createCallSummary(plan) : '';
  const formLabel = effectiveForm === 'animation' ? '3D 动画' : effectiveForm === 'video' ? 'H3 视频' : effectiveForm === 'image' ? '图片镜头' : '本地模板';
  const primaryCta = '创建分镜';
  const dialogTitle = prepStep
    ? '通读剧本 · 场景与人物筹备确认'
    : confirmMode === 'auto'
      ? '自动成片前核对'
      : confirmMode === 'script'
        ? '生成创意草稿前核对'
        : routeHeading(route);
  const epFieldLabel = route === 'mv' ? 'MV 序号' : route === 'product' ? '广告序号' : '第几集';
  const matchedExistingProject = knownProjects.find((k) => k.name === projectGroupName.trim());
  const inputLineCount = (quickDoc ? quickDoc.body : cur.text).split(/\r?\n/).filter((line) => line.trim()).length;
  const quickBodyLineCount = (quickDoc ? quickDoc.body : cur.text).split(/\r?\n/).filter((line) => line.trim()).length;
  const quickParsedBits = quickDoc ? [
    quickDoc.title !== undefined ? `标题「${quickDoc.title}」` : '',
    quickDoc.seconds !== undefined ? `时长 ${quickDoc.seconds} 秒` : '',
    quickDoc.detail !== undefined ? `精细度 ${DETAIL_LABEL[quickDoc.detail]}` : '',
    quickDoc.stage !== undefined ? '布景已带入' : '',
  ].filter(Boolean) : [];
  const namingLabel = namingSummary(
    projectGroupName,
    parsedSeries ? formatSeriesCode(parsedSeries) : '',
    cur.name,
    estimate.kind === 'ready' ? estimate.project.name : '未命名',
  );
  const checklist = useMemo(() => {
    if (!plan) return null;
    return describePlanModels({
      route,
      modeTitle: activeMode.title,
      steps: activeMode.steps,
      sceneEngine: effectiveSceneEngine,
      characterEngine: effectiveCharacterEngine,
      plan,
      mvAudioMode,
      mvTrackName: mvTrack?.name,
      mvMusicProvider: route === 'mv' ? mvMusicProvider : (wantsAutoBgmNow ? 'ace-step' : undefined),
      musicUnconfigured: mvMusicUnconfigured || bgmMusicUnconfigured,
      musicChecking,
      musicCheckFailed,
      status: modelStatus,
      tripoStatus,
    });
  }, [plan, route, activeMode, effectiveSceneEngine, effectiveCharacterEngine, mvAudioMode, mvTrack, mvMusicProvider, wantsAutoBgmNow, mvMusicUnconfigured, bgmMusicUnconfigured, musicChecking, musicCheckFailed, modelStatus, tripoStatus]);
  const authorizationBlocker = autoAuthorizeBlocker({ authorized, checklist });
  const draftSlice = script ? draftPageSlice(script.shots, draftLimit) : null;
  const inlineConfirmActive = !needsScript && cur.automatic && stageEnabled && hasStoryResult
    && estimate.kind === 'ready' && plan !== null && confirmMode === 'none'
    && (!stageOn || (parsedStage !== null && targetBaseError === null))
    && (!quick3d || (quickDoc !== null && quickDoc.errors.length === 0));
  const inlineAuthKey = inlineConfirmActive
    ? [
        route, quick3d ? 'quick' : '', autoExport ? 'autoexport' : '',
        stageBrief, sceneDetail, modelDetail, singlePortrait ? 'single' : 'multi', targetMode, targetSeconds, storyResult?.scriptText ?? '',
        planTotal, planSummary,
        mvAudioMode, mvTrack?.src ?? '', mvTrack?.sourceFrames ?? '',
        mvMusicProvider, bgmEnabled ? 'bgm' : '', musicState, musicSettings?.revision ?? '',
      ].join('\u0001')
    : '';
  useEffect(() => {
    setAuthorized(false);
  }, [inlineAuthKey]);

  return (
    <dialog id="pasteDialog" className={'cmCreate' + (prepStep ? ' cmPrepWide' : '') + (quick3d ? ' cmQuick3d' : '')} ref={ref} aria-labelledby="pasteHeading"
      onCancel={(ev) => { if (busy) { ev.preventDefault(); writing.current?.abort(); } }}>
      <header>
        <h1 id="pasteHeading">{dialogTitle}</h1>
        <button type="button" className="icon" aria-label="关闭" disabled={busy} onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      {prepStep && estimate.kind === 'ready' ? (
        <ScriptPrepPanel
          scriptText={baseScriptText}
          baseProject={estimate.project}
          seriesName={parsedSeries?.name}
          route={route}
          onBack={() => setPrepStep(false)}
          onComplete={submitProject}
        />
      ) : confirmMode === 'auto' && estimate.kind === 'ready' && plan ? (
        <>
          <div className="cm-scrollBody cm-confirmBody">
            <section className="cm-confirmSummary" aria-label="调用次数与范围">
              <div className="cm-confirmHead">
                <strong>{estimate.project.shots.length} 镜 · {planTotal} 次调用</strong>
                <span>{planSummary || '无需模型调用'}</span>
              </div>
              <p className="cm-hint">确认后会按以下范围调用模型；绑定检查失败或缺少配置时不会发起模型调用。</p>
            </section>
            {stageOn && parsedStage && (
              <section className="cm-auto cm-stageConfirm" id="stageConfirmSummary" aria-label="统一 3D 布景">
                <h2>统一 3D 布景</h2>
                <ul className="cm-modelList">
                  <li>全部 {estimate.project.shots.length} 镜：原生 3D 动画逐帧拍摄（studio），H3 视频精修 0 次</li>
                  <li>
                    布景资产 {parsedStage.length} 个：场景 1 个{stageScene ? `（「${stageScene.name}」）` : ''}；
                    人物 {stagePersons.length} 个{stagePersons.length ? `（${stagePersons.map((item) => item.name).join('、')}）` : ''}；
                    道具 {stageProps.length} 个{stageProps.length ? `（${stageProps.map((item) => `${item.name}${item.heightM !== undefined ? ` ${item.heightM}m` : ''}`).join('、')}）` : ''}
                  </li>
                  <li>精细度：场景 {DETAIL_LABEL[sceneDetail]} · 人物与道具模型 {DETAIL_LABEL[modelDetail]} · 人物拟合：{singlePortrait ? '单张定妆图本机拟合（免付费多视角）' : '126 格多视角贴图'}；同项目按 名称+类别+精细度 复用，不按镜头重复生成</li>
                  {singlePortrait ? (
                    <li>调用次数为上限：仅缺失资产才发起调用；人物采用单张定妆图本机拟合，不调用 126 格多视角贴图（多视角生图 0 次，已计入上方调用上限），同项目可复用</li>
                  ) : (
                    <li>调用次数为上限：仅缺失资产才发起调用；每个未建模人物除 1 张参考图外，另调用 1 张 126 格多视角贴图（按人物各计 1 次生图，均已计入上方调用上限），同项目可复用</li>
                  )}
                  <li>
                    目标总时长：{targetMode === 'fixed' && targetBaseError === null
                      ? `${targetSecondsNum} 秒（已按镜头权重对齐为 ${totalFrames(estimate.project.shots)} 帧）`
                      : '自动（沿用分镜 / 歌曲时长）'}
                  </li>
                </ul>
              </section>
            )}
            <section className="cm-auto" aria-label="调用范围">
              <h2>调用范围</h2>
              <ol className="cm-preview cm-confirmScope">
                {estimate.project.shots.map((shot, index) => (
                  <li key={shot.id}>
                    <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                    <span>{shot.placed.caption}</span>
                    <span>{formLabel}{plan.voices > 0 ? ' · 含配音' : ''}</span>
                  </li>
                ))}
              </ol>
              <details>
                <summary>查看发送给模型的内容</summary>
                <ol className="cm-preview">
                  {estimate.project.shots.map((shot, index) => (
                    <li key={shot.id}>
                      <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                      <span>配音文本　{shot.placed.caption}</span>
                      {effectiveForm === 'image' && <span>{imagePrompt(shot, estimate.project.shots[index - 1])}</span>}
                      {effectiveForm === 'animation' && <span>动画　{shot.frames} 帧 · {animationParams(shot, shot.placed, estimate.project.shots[index - 1]).prompt}</span>}
                    </li>
                  ))}
                </ol>
              </details>
            </section>
            <section className="cm-auto" aria-label="模型与配置">
              <h2>模型与配置</h2>
              <ul className="cm-modelList">
                <li>流程：{checklist?.modeTitle || activeMode.title}</li>
                <li>步骤：{(checklist?.steps ?? activeMode.steps).join(' → ')}</li>
                {checklist?.models.map((item) => <li key={item}>{item}</li>)}
              </ul>
              {checklist && checklist.missing.length > 0 && (
                <div className="cm-warn" role="alert">
                  <strong>缺少的配置：</strong>
                  <ul>
                    {checklist.missing.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                </div>
              )}
              {checklist?.note && <p className="cm-hint">{checklist.note}</p>}
              {checklist?.failed && (
                <button type="button" className="minor" id="retryConfirmChecks" disabled={busy}
                  onClick={() => {
                    setAuthorized(false);
                    setStatusTick((n) => n + 1);
                    setMusicTick((n) => n + 1);
                  }}>
                  重新检查配置
                </button>
              )}
            </section>
            <section className="cm-auto" aria-label="暂停点与授权">
              <label className="cm-checkpointPick cm-checkpointWide" title="资产（歌曲/定妆图/3D模型）生成后弹出预览确认框，超时自动继续，可随时暂停手动干预">
                <span>资产确认暂停</span>
                <select id="checkpointSeconds" aria-label="一键成片资产确认计时" value={String(cur.checkpointSeconds)} disabled={busy}
                  onChange={(ev) => patchCur({ checkpointSeconds: Number(ev.target.value) })}>
                  <option value="15">15 秒后自动确认（推荐）</option>
                  <option value="30">30 秒后自动确认</option>
                  <option value="0">不暂停，一路跑完</option>
                </select>
              </label>
              <label className="cm-dramaToggle cm-autoExport" htmlFor="autoExportMp4">
                <input id="autoExportMp4" type="checkbox" checked={autoExport} disabled={busy}
                  onChange={(ev) => { setAutoExport(ev.target.checked); setAuthorized(false); }} />
                <span>完成后导出有声 MP4（仅本机导出，不新增付费调用；未勾选仍可在编辑台导出）</span>
              </label>
              <label className="cm-authorize" htmlFor="authorizeAuto">
                <input id="authorizeAuto" type="checkbox" checked={authorized}
                  disabled={busy || !checklist || checklist.loading || checklist.failed}
                  onChange={(ev) => setAuthorized(ev.target.checked)} />
                <span>我已知晓将按以上 {planTotal} 次调用范围发起模型请求并可能产生费用，明确授权开始。</span>
              </label>
              {authorizationBlocker && checklist && !checklist.loading && !checklist.failed && checklist.missing.length === 0 && (
                <p className="cm-hint" id="authorizeStatus">{authorizationBlocker}</p>
              )}
              {checklist && checklist.missing.length > 0 && (
                <p className="cm-warn">请先补齐上述缺少的配置后再授权开始。</p>
              )}
            </section>
            {error && <div role="alert" id="pasteError">{error}</div>}
          </div>
          <footer>
            <button type="button" className="minor" disabled={busy} onClick={closeConfirm}>返回修改</button>
            <button type="button" className="primary" id="authorizeAutoStart"
              disabled={busy || authorizationBlocker !== null}
              onClick={startAuto}>
              {busy ? '保存中…' : `明确授权并开始（${planTotal} 次调用）`}
            </button>
          </footer>
        </>
      ) : confirmMode === 'script' ? (
        <>
          <div className="cm-scrollBody cm-confirmBody">
            <section className="cm-confirmSummary" aria-label="生成草稿调用参考">
              <div className="cm-confirmHead">
                <strong>编导模型 · 1 次调用</strong>
                <span>只生成文字剧本与分镜草稿</span>
              </div>
              <p className="cm-hint">不会生成画面、3D 或配音；生成后先显示可修改草稿，只有你点「采用草稿」后才会创建分镜。</p>
            </section>
            <section className="cm-auto" aria-label="创意范围">
              <h2>本次创意</h2>
              <p className="cm-briefEcho">{brief.trim()}</p>
              <p className="cm-hint">若编导模型未配置，调用会失败且不会产生费用；生成过程中可随时停止。</p>
            </section>
            <section className="cm-auto" aria-label="明确授权">
              <label className="cm-authorize" htmlFor="authorizeScript">
                <input id="authorizeScript" type="checkbox" checked={authorized} disabled={busy}
                  onChange={(ev) => setAuthorized(ev.target.checked)} />
                <span>我确认调用 1 次编导模型生成文字草稿（可能产生费用）。</span>
              </label>
            </section>
            {error && <div role="alert" id="pasteError">{error}</div>}
          </div>
          <footer>
            <button type="button" className="minor" disabled={busy} onClick={closeConfirm}>返回修改</button>
            {busy ? (
              <button type="button" className="primary" onClick={() => writing.current?.abort()}>停止生成</button>
            ) : (
              <button type="button" className="primary" id="authorizeScriptStart"
                disabled={busy || !authorized || !brief.trim()} onClick={() => { if (authorized && brief.trim()) void writeScript(); }}>
                授权并生成草稿（1 次调用）
              </button>
            )}
          </footer>
        </>
      ) : (
        <>
          <div className="cm-scrollBody">
            {/* 1. 本条视频类型（永远全部开放自由切换） */}
            <div className="cm-routes" role="tablist" aria-label="本条视频类型">
              <button type="button" role="tab" aria-selected={route === 'product'} disabled={busy} onClick={() => switchRoute('product')}>
                <Icon name="film" />产品广告
              </button>
              <button type="button" role="tab" aria-selected={route === 'mv'} disabled={busy} onClick={() => switchRoute('mv')}>
                <Icon name="spark" />音乐 MV
              </button>
              <button type="button" role="tab" aria-selected={route === 'custom'} disabled={busy} onClick={() => switchRoute('custom')}>
                <Icon name="script" />剧集 / 短片
              </button>
            </div>

            <div className="cm-quick3dBar">
              <button type="button" id="quick3dAuto" className={'cm-quick3dBtn' + (quick3d ? ' active' : '')}
                aria-pressed={quick3d} disabled={busy} onClick={enableQuick3d}
                title="直接启用统一 3D 布景 + 自动成片，粘贴一份制作稿后只需 AI 分镜与授权开拍">
                <Icon name="spark" />3D 自动成片
              </button>
              {quick3d && (
                <button type="button" id="quick3dExit" className="minor cm-quick3dExit" disabled={busy} onClick={exitQuick3d}>
                  退出快捷
                </button>
              )}
              <span className="cm-quick3dHint">
                {quick3d
                  ? `已启用：统一 3D 布景 · 自动成片 · ${route === 'mv' ? '按歌词生歌' : '默认纯配乐'}；可随时退出快捷`
                  : '粘贴一份含正文 + 布景 + 时长 → AI 分镜 → 明确授权后开拍'}
              </span>
            </div>

            {isCustom && !quick3d && (
              <div className="cm-subToggle" role="group" aria-label="文稿来源">
                <button type="button" disabled={busy} aria-pressed={!creative} onClick={() => { if (!creative) return; setCreative(false); setError(''); }}>
                  粘贴剧本
                </button>
                <button type="button" disabled={busy} aria-pressed={creative} onClick={() => { if (creative) return; setCreative(true); setError(''); }}>
                  用创意起稿
                </button>
              </div>
            )}

            {quick3d && !activeCreative && (
              <section className="cm-quickPanel" id="quick3dPanel" aria-label="3D 自动成片快捷设置">
                <div className="cm-field">
                  <div className="cm-fieldHead">
                    <span className="infoHintHeading">
                      <label htmlFor="pasteInput">完整制作稿</label>
                      <InfoHint label="制作稿格式说明" id="quick3dFormatHint">
                        一份粘贴即可包含正文、布景与时长。独行标记：【标题】/【时长】/【精细度】/【布景】/【正文】；也可只贴正文再在下方单填布景，AI 分镜只读【正文】。
                      </InfoHint>
                    </span>
                    <span className="cm-quickTag">统一 3D 布景 · {route === 'mv' ? '按歌词生歌' : '默认纯音乐配乐'}</span>
                  </div>
                  <textarea id="pasteInput" rows={4} value={cur.text} disabled={busy} autoFocus
                    placeholder={QUICK3D_EXAMPLES[route]}
                    onChange={(ev) => { patchCur({ text: ev.target.value }); setError(''); }} />
                  {quickDoc && quickDoc.errors.length > 0 && (
                    <p className="cm-warn" id="quick3dParseError" role="alert">{quickDoc.errors.join('；')}</p>
                  )}
                  {cur.text.trim() && (
                    <p className="cm-stageSummary" id="quick3dParsed" role="status">
                      {quickParsedBits.length > 0 ? `已识别：${quickParsedBits.join(' · ')} · ` : ''}
                      正文 {quickBodyLineCount} 行{quickDoc && !quickDoc.stage && !stageBrief.trim() ? ' · 尚未填布景' : ''}
                    </p>
                  )}
                  <details className="cm-quickFold" id="quick3dExampleFold">
                    <summary>查看制作稿范例（标记与格式）</summary>
                    <pre className="cm-quickExample" id="quick3dExample" aria-label="输入格式与使用示例">{QUICK3D_EXAMPLES[route]}</pre>
                  </details>
                </div>
                <div className="cm-field">
                  <span className="infoHintHeading">
                    <label htmlFor="stageBriefInput">布景设定</label>
                    <InfoHint label="布景格式与限制" id="stageBriefHelp">
                      <p>【布景】段自动带入；也可只填正文后在这里单填。</p>
                      <p>每行：场景 名称：描述 ／ 人物 姓名：描述 ／ 道具 名称 0.45：描述（高度米，可省略）；恰好 1 个场景。</p>
                      <p>人物与道具合计 ≤{STAGE_BRIEF_MAX_REST} 个；名称 ≤{STAGE_BRIEF_NAME_MAX} 字、描述 ≤{STAGE_BRIEF_DESCRIPTION_MAX} 字、全文 ≤{STAGE_BRIEF_MAX_CHARS} 字。</p>
                    </InfoHint>
                  </span>
                  <textarea ref={stageBriefRef} id="stageBriefInput" name="stageBrief" rows={3}
                    maxLength={STAGE_BRIEF_MAX_CHARS} value={stageBrief} disabled={busy} required
                    aria-invalid={showBriefError}
                    aria-describedby={showBriefError ? 'stageBriefHelp stageBriefError' : 'stageBriefHelp'}
                    placeholder={STAGE_BRIEF_PLACEHOLDER}
                    onChange={(ev) => { setStageBrief(ev.target.value); setStageBriefTouched(false); setError(''); }}
                    onBlur={() => setStageBriefTouched(true)} />
                  {showBriefError && <p className="cm-warn" id="stageBriefError" role="alert">{stageBriefErrorMsg}</p>}
                  {parsedStage && (
                    <p className="cm-stageSummary" id="stageBriefSummary" role="status">
                      已识别 {parsedStage.filter((item) => item.role === 'scene').length} 个场景 · {stagePersons.length} 个人物 · {stageProps.length} 个道具
                      {stageProps.some((item) => item.heightM !== undefined)
                        ? `（道具高度：${stageProps.filter((item) => item.heightM !== undefined).map((item) => `${item.name} ${item.heightM}m`).join('、')}）`
                        : ''}
                    </p>
                  )}
                </div>
                <div className="cm-quickOptions">
                  <fieldset className="cm-stageGroup">
                    <legend>目标总时长
                      <InfoHint label="目标总时长说明" id="stageTargetHelp">
                        {STAGE_TARGET_SECONDS_MIN}-{STAGE_TARGET_SECONDS_MAX} 秒，按镜头权重精确对齐总帧数；ACE-Step 生歌会透传时长。
                      </InfoHint>
                    </legend>
                    <div className="cm-stageRadios cm-stageTargetModes">
                      <label htmlFor="stageTargetAuto">
                        <input id="stageTargetAuto" type="radio" name="stageTargetMode" value="auto"
                          checked={targetMode === 'auto'} disabled={busy}
                          onChange={() => { setTargetMode('auto'); setTargetTouched(false); setError(''); }} />
                        <span>自动（沿用分镜 / 歌曲时长）</span>
                      </label>
                      <label htmlFor="stageTargetFixed">
                        <input id="stageTargetFixed" type="radio" name="stageTargetMode" value="fixed"
                          checked={targetMode === 'fixed'} disabled={busy}
                          onChange={() => { setTargetMode('fixed'); setStageAttempted(false); setError(''); }} />
                        <span>指定秒数</span>
                      </label>
                    </div>
                    {targetMode === 'fixed' && (
                      <div className="cm-stageTargetRow">
                        <label htmlFor="stageTargetSeconds">目标总时长（秒）</label>
                        <input ref={stageTargetRef} id="stageTargetSeconds" name="stageTargetSeconds" type="number"
                          inputMode="numeric" min={STAGE_TARGET_SECONDS_MIN} max={STAGE_TARGET_SECONDS_MAX} step={1}
                          value={targetSeconds} disabled={busy} required
                          aria-invalid={showTargetError}
                          aria-describedby={showTargetError ? 'stageTargetHelp stageTargetError' : 'stageTargetHelp'}
                          onChange={(ev) => { setTargetSeconds(ev.target.value); setTargetTouched(false); setError(''); }}
                          onBlur={() => setTargetTouched(true)} />
                      </div>
                    )}
                    {showTargetError && <p className="cm-warn" id="stageTargetError" role="alert">{targetErrorMsg}</p>}
                  </fieldset>
                  <fieldset className="cm-stageGroup cm-quickDetailGroup">
                    <legend>精细度
                      <InfoHint label="精细度四档依据" id="quickDetailThresholds">
                        <p>场景、人物与道具同档。{adr006LevelText(modelDetail)}{sceneDetail !== modelDetail ? ` ／ 场景：${adr006LevelText(sceneDetail)}` : ''}。自动生成资产不保证达标，需按 ADR-006 逐项验收。</p>
                        <p className="cm-detailThresholdsAll">{ADR006_THRESHOLDS_TEXT}</p>
                      </InfoHint>
                    </legend>
                    <div className="cm-stageRadios cm-stageDetailRadios">
                      {DETAIL_OPTIONS.map((opt) => (
                        <label key={opt.id} htmlFor={`quickDetail-${opt.id}`} title={opt.hint}>
                          <input id={`quickDetail-${opt.id}`} type="radio" name="quickDetail" value={opt.id}
                            checked={modelDetail === opt.id} disabled={busy}
                            aria-describedby="quickDetailThresholds"
                            onChange={() => { setSceneDetail(opt.id); setModelDetail(opt.id); setError(''); }} />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <fieldset className="cm-stageGroup cm-stagePropEngineGroup" style={{ gridColumn: '1 / -1' }}>
                    <legend>道具 3D 重建引擎
                      <InfoHint label="道具重建引擎说明" id="quickPropEngineHelp">
                        {propEngineHelp(propEngine)}
                      </InfoHint>
                    </legend>
                    <select id="quickPropEngine" name="propEngine" value={propEngine} disabled={busy}
                      aria-describedby="quickPropEngineHelp"
                      onChange={(ev) => { setPropEngine(resolvePropModelEngine(ev.target.value)); setError(''); }}>
                      {PROP_MODEL_ENGINE_CHOICES.map((engine) => (
                        <option key={engine} value={engine}>{PROP_MODEL_ENGINE_LABELS[engine].title}</option>
                      ))}
                    </select>
                  </fieldset>
                </div>
                {route === 'mv' ? (
                  <>
                    <div className="cm-mvModelRow cm-quickMusicRow">
                      <span className="cm-moodLabel">按歌词生歌
                        <InfoHint label="歌词字幕模式说明" id="quick3dMvCaptionNote">
                          自动导出时：按歌词生歌没有逐句时间码，歌词字幕默认隐藏；原文保留，可在编辑台复原显示。
                        </InfoHint>
                      </span>
                      <select aria-label="选择音乐模型" value={mvMusicProvider} disabled={busy}
                        aria-describedby={autoSongLyricErrorText ? 'mvSongLyricLimitHint' : undefined}
                        onChange={(ev) => { musicProviderTouched.current = true; setMvMusicProvider(ev.target.value as MusicProvider); setError(''); }}>
                        <option value="ace-step">本机 ACE-Step 1.5{musicSettings?.profiles['ace-step']?.url ? '（已配置）' : '（未配置地址）'}</option>
                        <option value="mcode">MCODE Agent · MiniMax 音乐</option>
                        <option value="official">MiniMax API · 音乐</option>
                        <option value="minimax-compatible">本机兼容音乐{musicSettings?.profiles['minimax-compatible']?.url ? '（已配置）' : '（未配置地址）'}</option>
                      </select>
                      {mvMusicUnconfigured && onOpenSettings && (
                        <button type="button" className="minor cm-cfgLink" onClick={onOpenSettings}>配置本机音乐</button>
                      )}
                    </div>
                    {autoSongLyricErrorText && (
                      <p className="cm-warn" id="mvSongLyricLimitHint" role="status">{autoSongLyricErrorText}</p>
                    )}
                  </>
                ) : (
                  <div className="cm-bgmRow">
                    <label className="cm-dramaToggle" htmlFor="autoBgmEnabled">
                      <input id="autoBgmEnabled" type="checkbox" checked={bgmEnabled} disabled={busy}
                        onChange={(ev) => { setBgmEnabled(ev.target.checked); setError(''); }} />
                      <span>默认生成 ACE-Step 纯音乐配乐（额外 1 次生歌调用，不跳过旁白 / 台词配音；可关闭）</span>
                    </label>
                    {wantsAutoBgmNow && bgmMusicUnconfigured && onOpenSettings && (
                      <button type="button" className="minor cm-cfgLink" onClick={onOpenSettings}>配置本机音乐</button>
                    )}
                    {wantsAutoBgmNow && bgmMusicCheckFailed && (
                      <p className="cm-warn" role="status">读取本机音乐设置失败，请重试检查或关闭纯配乐开关。</p>
                    )}
                  </div>
                )}
                {hasStoryResult ? planner.controls : null}
              </section>
            )}

            {/* 2. 按视频类型优先收集核心内容（歌词 / 卖点 / 剧本或创意） */}
            {route === 'mv' && !activeCreative && !quick3d && (
              <>
                <div className="cm-field">
                  <div className="cm-fieldHead">
                    <span className="infoHintHeading">
                      <label htmlFor="pasteInput">歌词或分段制作稿</label>
                      <InfoHint label="歌词与制作稿说明" id="mvInputHint">
                        景/人/曲说明不进歌词；2,000 字为建议，不是上限。
                      </InfoHint>
                    </span>
                    <button type="button" className="cm-sampleBtn" disabled={busy} onClick={fillSample}>填入示例歌词</button>
                  </div>
                  <textarea id="pasteInput" rows={4} value={cur.text} disabled={busy} autoFocus
                    onChange={(ev) => { patchCur({ text: ev.target.value }); setError(''); }}
                    placeholder={'纯歌词：[Verse]\n晚风吹过旧街巷，这一刻不必匆忙\n\n分段制作稿：\n## 第一段\n景：雨夜霓虹街角\n人：主唱 抬头望向招牌\n词：\n晚风吹过旧街巷\n曲：慢板民谣'} />
                  {cur.text.trim() && (
                    <p className="cm-hint cm-mvStats" id="mvSourceStats">
                      {mvSource ? `已识别 ${mvSource.chapters.length} 章 · ${mvSource.lines.length} 行歌词` : '已识别 0 章 · 0 行歌词'}
                    </p>
                  )}
                </div>
                <div className="cm-moodBar" role="group" aria-label="选择曲风与舞台氛围">
                  <span className="cm-moodLabel">曲风</span>
                  {MV_MOODS.map((m) => (
                    <button key={m.id} type="button" className="cm-moodPill" aria-pressed={mvMood === m.id} disabled={busy}
                      onClick={() => { setMvMood(m.id); patchCur({ choice: 'animation' }); }}>
                      {m.label}
                    </button>
                  ))}
                </div>
                <div className="cm-mvAudioRow cm-mvAudioStack">
                  <div className="cm-mvMusicPills" role="group" aria-label="MV 配乐方式">
                    <span className="cm-moodLabel">配乐
                      {!cur.automatic && (
                        <InfoHint label="配乐方式说明" id="mvManualAudioHint">
                          {mvTrack
                            ? `《${mvTrack.name}》会带入编辑台配乐；先建分镜不会自动生歌。`
                            : '先建分镜不会自动生歌：可上传或选择已有曲目带入编辑台。'}
                        </InfoHint>
                      )}
                    </span>
                    {cur.automatic && (
                      <button type="button" className="cm-moodPill" aria-pressed={mvAudioMode === 'generate'} disabled={busy}
                        onClick={() => { planner.reset(); setMvAudioMode('generate'); setMvTrack(null); setError(''); }}>
                        ✨ 按歌词生歌
                      </button>
                    )}
                    <button type="button" className="cm-moodPill" aria-pressed={mvAudioMode === 'existing'} disabled={busy}
                      onClick={() => { setMvAudioMode('existing'); setError(''); }}>
                      已有曲目
                    </button>
                  </div>
                  <div className="cm-mvModelRow">
                    <label className="cm-uploadAudioBtn">
                      <Icon name="plus" />{uploadingAudio ? '导入中…' : '选择本地音频'}
                      <input id="mvAudioFile" type="file" accept="audio/mpeg,audio/wav,audio/flac,.mp3,.wav,.flac" disabled={busy || uploadingAudio}
                        onChange={(ev) => {
                          const file = ev.currentTarget.files?.[0];
                          ev.currentTarget.value = '';
                          if (file) void uploadMvSong(file);
                        }} />
                    </label>
                    <select aria-label="选择已有歌曲" value={mvTrack?.src ?? ''} disabled={busy || uploadingAudio}
                      onChange={(ev) => {
                        const picked = audioTracks.find((a) => a.src === ev.target.value) ?? null;
                        planner.reset();
                        setMvTrack(picked);
                        if (picked) setMvAudioMode('existing');
                        setError('');
                      }}>
                      <option value="">{audioTracks.length ? '暂不绑定（稍后在编辑台配乐）' : '曲库暂无歌曲 · 可直接选本地音频'}</option>
                      {audioTracks.map((t) => (
                        <option key={t.id} value={t.src}>{t.name}</option>
                      ))}
                    </select>
                  </div>
                  {mvTrack && <p className="cm-trackPicked" id="mvTrackPicked">{mvTrack.name} · 已选</p>}
                  {mvTrackShort && (
                    <p className="cm-warn" id="mvTrackShortHint" role="status">
                      音轨仅 {(mvTrack!.sourceFrames / 30).toFixed(1)} 秒，短于 {storyResult!.shots.length} 镜最短 {storyResult!.shots.length} 秒；不会循环播放，请换更长音轨或减少镜头。
                    </p>
                  )}
                  {cur.automatic && mvAudioMode === 'generate' && (
                    <div className="cm-mvModelRow">
                      <select aria-label="选择音乐模型" value={mvMusicProvider} disabled={busy}
                        aria-describedby={autoSongLyricErrorText ? 'mvSongLyricLimitHint' : undefined}
                        onChange={(ev) => { musicProviderTouched.current = true; setMvMusicProvider(ev.target.value as MusicProvider); setError(''); }}>
                        <option value="ace-step">
                          本机 ACE-Step 1.5{musicSettings?.profiles['ace-step']?.url ? '（已配置）' : '（未配置地址）'}
                        </option>
                        <option value="mcode">MCODE Agent · MiniMax 音乐</option>
                        <option value="official">MiniMax API · 音乐</option>
                        <option value="minimax-compatible">
                          本机兼容音乐{musicSettings?.profiles['minimax-compatible']?.url ? '（已配置）' : '（未配置地址）'}
                        </option>
                      </select>
                      {mvMusicUnconfigured && onOpenSettings && (
                        <button type="button" className="minor cm-cfgLink" onClick={onOpenSettings}>
                          配置本机音乐
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {autoSongLyricErrorText && (
                  <p className="cm-warn" id="mvSongLyricLimitHint" role="status">
                    {autoSongLyricErrorText}
                  </p>
                )}
                <p className="cm-hint" id="mvDurationHint">
                  {mvTrack
                    ? `镜头时长按《${mvTrack.name}》${(mvTrack.sourceFrames / 30).toFixed(1)} 秒对齐`
                    : '未绑定音轨：镜头时长为预计值'}
                </p>
                {planner.controls}
              </>
            )}

            {route === 'product' && !activeCreative && !quick3d && (
              <>
                <div className="cm-field">
                  <div className="cm-fieldHead">
                    <label htmlFor="pasteInput">产品核心卖点（每行一镜）</label>
                    <button type="button" className="cm-sampleBtn" disabled={busy} onClick={fillSample}>填入示例卖点</button>
                  </div>
                  <textarea id="pasteInput" aria-label="分镜文稿" rows={4} value={cur.text} disabled={busy} autoFocus
                    onChange={(ev) => { patchCur({ text: ev.target.value }); setError(''); }}
                    placeholder={'航空级精雕钛合金机身，一眼惊艳的极简工业美学\n三刀头独立浮动，24 齿 CNC 精钢高速旋转\n磁吸快充底座一放即合'} />
                </div>
                {planner.controls}
                <div className="cm-moodBar" role="group" aria-label="选择棚拍风格">
                  <span className="cm-moodLabel">棚拍风格</span>
                  {PRODUCT_STYLES.map((s) => (
                    <button key={s.id} type="button" className="cm-moodPill" aria-pressed={prodStyle === s.id} disabled={busy}
                      onClick={() => { setProdStyle(s.id); patchCur({ choice: 'animation' }); }}>
                      {s.label}
                    </button>
                  ))}
                </div>
              </>
            )}

            {isCustom && !activeCreative && !quick3d && (
              <div className="cm-field">
                <div className="cm-fieldHead">
                  <label htmlFor="pasteInput">剧本或分镜文稿（支持「场景1：」「人物：台词」）</label>
                  <button type="button" className="cm-sampleBtn" disabled={busy} onClick={fillSample}>填入示例剧本</button>
                </div>
                <textarea id="pasteInput" aria-label="分镜文稿" rows={5} value={cur.text} disabled={busy} autoFocus
                  onChange={(ev) => { patchCur({ text: ev.target.value }); setError(''); }}
                  placeholder={'场景1：雨夜霓虹街角，旅店门口\n林深：这间旅店，三年前不是已经关门了吗？'} />
                {planner.controls}
              </div>
            )}

            {activeCreative && (!script ? (
              <div className="cm-field">
                <span className="infoHintHeading">
                  <label htmlFor="scriptBrief">创意｜输入故事主题与氛围</label>
                  <InfoHint label="创意起稿说明" id="scriptBriefHint">
                    建议 2,000 字以内，长稿可输入。
                  </InfoHint>
                </span>
                <textarea id="scriptBrief" rows={4} value={brief} disabled={busy} autoFocus
                  placeholder="提示故事、人物、氛围，由编导模型写出分镜草稿；生成后仍可修改，采用后才进入分镜"
                  onChange={(ev) => { setBrief(ev.target.value); setError(''); }} />
                <div className="cm-scriptCost">
                  <span>编导模型 · 1 次调用</span>
                  <span>只生成文字草稿，不生成画面、3D 或配音</span>
                </div>
              </div>
            ) : !scriptAdopted ? (
              <section className="cm-script">
                <div>
                  <h2>可修改草稿 · {script.shots.length} 镜</h2>
                  <button type="button" className="minor" disabled={busy}
                    onClick={() => { setScript(null); setScriptAdopted(false); setDraftLimit(DRAFT_PAGE_SIZE); setError(''); }}>重新生成</button>
                </div>
                <div className="cm-field">
                  <label htmlFor="creativeDraftName">草稿标题</label>
                  <input id="creativeDraftName" type="text" maxLength={60} value={script.name} disabled={busy}
                    onChange={(ev) => setScript((prev) => (prev ? { ...prev, name: ev.target.value } : prev))} />
                </div>
                <ol className="cm-draftShots">
                  {(draftSlice?.visible ?? []).map((shot, index) => (
                    <li key={shot.id} className="cm-draftShot">
                      <label htmlFor={`creativeDraftCaption${index}`}>第 {index + 1} 镜旁白 / 字幕</label>
                      <textarea id={`creativeDraftCaption${index}`} rows={2} value={shot.draft.caption} disabled={busy}
                        onChange={(ev) => updateDraftShot(index, { caption: ev.target.value })} />
                      <label htmlFor={`creativeDraftDirection${index}`}>画面说明</label>
                      <input id={`creativeDraftDirection${index}`} type="text" value={shot.direction ?? ''} disabled={busy}
                        onChange={(ev) => updateDraftShot(index, { direction: ev.target.value })} />
                    </li>
                  ))}
                </ol>
                {draftSlice && draftSlice.remaining > 0 && (
                  <button type="button" className="minor cm-draftMore" id="showMoreDraftShots" disabled={busy}
                    onClick={() => setDraftLimit((n) => n + DRAFT_PAGE_SIZE)}>
                    显示更多草稿（还有 {draftSlice.remaining} 镜）
                  </button>
                )}
                <p className="cm-hint">这是草稿，尚未创建分镜。可任意修改，点「采用草稿」后才会进入分镜。</p>
              </section>
            ) : (
              <section className="cm-script">
                <div>
                  <h2>已采用草稿 · {script.shots.length} 镜</h2>
                  <button type="button" className="minor" disabled={busy}
                    onClick={() => { setScriptAdopted(false); setError(''); }}>修改草稿</button>
                </div>
                <ol className="cm-preview">
                  {(draftSlice?.visible ?? []).map((shot, i) => (
                    <li key={shot.id}>
                      <span className="cm-preview-head">{i + 1}. {shot.draft.caption}</span>
                      <span>{shot.direction}</span>
                    </li>
                  ))}
                </ol>
                {draftSlice && draftSlice.remaining > 0 && (
                  <button type="button" className="minor cm-draftMore" id="showMoreAdoptedShots" disabled={busy}
                    onClick={() => setDraftLimit((n) => n + DRAFT_PAGE_SIZE)}>
                    显示更多（还有 {draftSlice.remaining} 镜）
                  </button>
                )}
              </section>
            ))}

            {!needsScript && !activeCreative && !quick3d && route !== 'mv' && estimate.kind === 'ready' && normalizedScriptText.trim() && (
              <p className="cm-dramaInfo">
                {hasStoryResult
                  ? <>AI 分镜结果 <strong>{estimate.project.shots.length} 镜</strong></>
                  : route === 'product'
                    ? <>{inputLineCount} 行 · 预计 <strong>{estimate.project.shots.length} 镜</strong></>
                    : <>已拆出 <strong>{estimate.project.shots.length} 镜</strong></>}{' · '}
                {prepPreview && prepPreview.characters.length > 0
                  ? `角色：${prepPreview.characters.map(c => c.name).join('、')}`
                  : route === 'custom' && !detectedDrama ? '纯文本逐镜拆分' : '纯场景 / 产品画面'}
                {' · '}{formLabel}
              </p>
            )}

            {!needsScript && !quick3d && (
              <div className="cm-quickLaunch" role="group" aria-label="创建方式">
                <span className="cm-moodLabel">创建方式</span>
                <div>
                  <button type="button" className="cm-moodPill" id="manualCreateMode" aria-pressed={!cur.automatic} disabled={busy}
                    onClick={() => { exitQuick3d(); patchCur({ automatic: false }); setError(''); }}>
                    先建分镜稿
                  </button>
                  <button type="button" className="cm-moodPill" id="autoCreateMode" aria-pressed={cur.automatic} disabled={busy}
                    onClick={() => {
                      exitQuick3d();
                      patchCur({ automatic: true });
                      if (route === 'mv' && !mvTrack) setMvAudioMode('generate');
                      setError('');
                    }}>
                    一键自动成片
                  </button>
                </div>
              </div>
            )}

            {!needsScript && cur.automatic && !quick3d && (
              <div className="cm-modeStrip" role="status">
                <strong>{activeMode.title}</strong>
                <span>{activeMode.steps.join(' → ')} · 提交前会先列出调用次数、模型、缺少的配置与暂停点，由你明确授权后再开始</span>
              </div>
            )}

            {!needsScript && cur.automatic && !quick3d && (
              <>
                <details className="cm-more cm-stage" id="stageUnifiedSection">
                  <summary>
                    统一 3D 布景（选填）
                    <span>
                      {stageEnabled
                        ? `已开启 · 场景 ${DETAIL_LABEL[sceneDetail]} · 模型 ${DETAIL_LABEL[modelDetail]} · 人物${singlePortrait ? '单图拟合' : '126 格'} · 全片原生 3D 逐帧`
                        : '同一套布景资产跨镜头复用，逐帧原生 3D 拍摄'}
                    </span>
                  </summary>
                  <div className="cm-moreBody">
                    <div className="infoHintCheckRow">
                      <label className="cm-dramaToggle cm-stageToggle" htmlFor="stageUnifiedEnabled">
                        <input id="stageUnifiedEnabled" type="checkbox" checked={stageEnabled} disabled={busy}
                          onChange={(ev) => {
                            setStageEnabled(ev.target.checked);
                            setStageAttempted(false);
                            setStageBriefTouched(false);
                            setTargetTouched(false);
                            setError('');
                          }} />
                        <span>启用统一 3D 布景</span>
                      </label>
                      <InfoHint label="统一 3D 布景说明">
                        同项目同名同类别同精细度复用，不按镜头重复生成。勾选后全片强制原生 3D 动画逐帧拍摄（studio），禁用 H3 视频精修；场景走 AI 场景图 3D，人物与道具走骨骼 / 图生 3D。
                      </InfoHint>
                    </div>
                    {stageEnabled && (
                      <div className="cm-stagePanel">
                        <fieldset className="cm-stageGroup">
                          <legend>目标总时长（选填）
                            <InfoHint label="目标总时长说明" id="stageTargetHelp">
                              {STAGE_TARGET_SECONDS_MIN}-{STAGE_TARGET_SECONDS_MAX} 秒。创建时按镜头权重精确分配总帧数；ACE-Step 生歌会透传该时长并精确对齐。
                            </InfoHint>
                          </legend>
                          <div className="cm-stageRadios cm-stageTargetModes">
                            <label htmlFor="stageTargetAuto">
                              <input id="stageTargetAuto" type="radio" name="stageTargetMode" value="auto"
                                checked={targetMode === 'auto'} disabled={busy}
                                onChange={() => { setTargetMode('auto'); setTargetTouched(false); setError(''); }} />
                              <span>自动（沿用分镜 / 歌曲时长）</span>
                            </label>
                            <label htmlFor="stageTargetFixed">
                              <input id="stageTargetFixed" type="radio" name="stageTargetMode" value="fixed"
                                checked={targetMode === 'fixed'} disabled={busy}
                                onChange={() => { setTargetMode('fixed'); setStageAttempted(false); setError(''); }} />
                              <span>指定秒数</span>
                            </label>
                          </div>
                          {targetMode === 'fixed' && (
                            <div className="cm-stageTargetRow">
                              <label htmlFor="stageTargetSeconds">目标总时长（秒）</label>
                              <input ref={stageTargetRef} id="stageTargetSeconds" name="stageTargetSeconds" type="number"
                                inputMode="numeric" min={STAGE_TARGET_SECONDS_MIN} max={STAGE_TARGET_SECONDS_MAX} step={1}
                                value={targetSeconds} disabled={busy} required
                                aria-invalid={showTargetError}
                                aria-describedby={showTargetError ? 'stageTargetHelp stageTargetError' : 'stageTargetHelp'}
                                onChange={(ev) => { setTargetSeconds(ev.target.value); setTargetTouched(false); setError(''); }}
                                onBlur={() => setTargetTouched(true)} />
                            </div>
                          )}
                          {showTargetError && <p className="cm-warn" id="stageTargetError" role="alert">{targetErrorMsg}</p>}
                        </fieldset>

                        <div className="cm-field">
                          <span className="infoHintHeading">
                            <label htmlFor="stageBriefInput">布景设定（必填）</label>
                            <InfoHint label="布景格式与限制" id="stageBriefHelp">
                              <p>每行：场景 名称：描述 ／ 人物 姓名：描述 ／ 道具 名称 0.45：描述（数字为高度米，可省略）。恰好 1 个场景，人物与道具合计 ≤{STAGE_BRIEF_MAX_REST} 个。</p>
                              <p>名称 ≤{STAGE_BRIEF_NAME_MAX} 字、描述 ≤{STAGE_BRIEF_DESCRIPTION_MAX} 字、全文 ≤{STAGE_BRIEF_MAX_CHARS} 字。</p>
                            </InfoHint>
                          </span>
                          <textarea ref={stageBriefRef} id="stageBriefInput" name="stageBrief" rows={5}
                            maxLength={STAGE_BRIEF_MAX_CHARS} value={stageBrief} disabled={busy} required
                            aria-invalid={showBriefError}
                            aria-describedby={showBriefError ? 'stageBriefHelp stageBriefError' : 'stageBriefHelp'}
                            placeholder={STAGE_BRIEF_PLACEHOLDER}
                            onChange={(ev) => { setStageBrief(ev.target.value); setStageBriefTouched(false); setError(''); }}
                            onBlur={() => setStageBriefTouched(true)} />
                          {showBriefError && <p className="cm-warn" id="stageBriefError" role="alert">{stageBriefErrorMsg}</p>}
                        </div>

                        <div className="cm-stageDetails">
                          <fieldset className="cm-stageGroup">
                            <legend>场景精细度（默认高）
                              <InfoHint label="场景精细度说明" id="stageDetailHelp">
                                <p>{STAGE_DETAIL_HINT}</p>
                                <p id="stageDetailThresholds">{adr006LevelText(sceneDetail)}；模型：{adr006LevelText(modelDetail)}。自动生成资产不保证达标，以逐资产验收记录为准。</p>
                              </InfoHint>
                            </legend>
                            <div className="cm-stageRadios cm-stageDetailRadios">
                              {DETAIL_OPTIONS.map((opt) => (
                                <label key={opt.id} htmlFor={`stageSceneDetail-${opt.id}`} title={opt.hint}>
                                  <input id={`stageSceneDetail-${opt.id}`} type="radio" name="stageSceneDetail" value={opt.id}
                                    checked={sceneDetail === opt.id} disabled={busy}
                                    aria-describedby="stageDetailHelp"
                                    onChange={() => { setSceneDetail(opt.id); setError(''); }} />
                                  <span>{opt.label}</span>
                                </label>
                              ))}
                            </div>
                          </fieldset>
                          <fieldset className="cm-stageGroup">
                            <legend>人物与道具模型精细度（默认高）
                              <InfoHint label="模型精细度说明">
                                <p>{STAGE_DETAIL_HINT}</p>
                                <p>{adr006LevelText(modelDetail)}。自动生成资产不保证达标，以逐资产验收记录为准。</p>
                              </InfoHint>
                            </legend>
                            <div className="cm-stageRadios cm-stageDetailRadios">
                              {DETAIL_OPTIONS.map((opt) => (
                                <label key={opt.id} htmlFor={`stageModelDetail-${opt.id}`} title={opt.hint}>
                                  <input id={`stageModelDetail-${opt.id}`} type="radio" name="stageModelDetail" value={opt.id}
                                    checked={modelDetail === opt.id} disabled={busy}
                                    aria-describedby="stageDetailHelp"
                                    onChange={() => { setModelDetail(opt.id); setError(''); }} />
                                  <span>{opt.label}</span>
                                </label>
                              ))}
                            </div>
                          </fieldset>
                        </div>
                        <fieldset className="cm-stageGroup cm-stagePropEngineGroup">
                          <legend>道具 3D 重建引擎
                            <InfoHint label="道具重建引擎说明" id="stagePropEngineHelp">
                              {propEngineHelp(propEngine)}
                            </InfoHint>
                          </legend>
                          <select id="stagePropEngine" name="propEngine" value={propEngine} disabled={busy}
                            aria-describedby="stagePropEngineHelp"
                            onChange={(ev) => { setPropEngine(resolvePropModelEngine(ev.target.value)); setError(''); }}>
                            {PROP_MODEL_ENGINE_CHOICES.map((engine) => (
                              <option key={engine} value={engine}>{PROP_MODEL_ENGINE_LABELS[engine].title}</option>
                            ))}
                          </select>
                        </fieldset>
                        <fieldset className="cm-stageGroup cm-stagePersonMode">
                          <legend>人物 3D 拟合方式（仅对人物生效）
                            <InfoHint label="人物 3D 拟合方式说明" id="stagePersonModeHelp">
                              单张定妆图本机拟合直接复用定妆图在本机拟合 3D，背面、遮挡与侧面细节真实度受限；改选 126 格多视角贴图时，每个未建模人物会多调用 1 次生图，且 126 格位须准确才能本机拟合成功。场景与道具不受影响。
                            </InfoHint>
                          </legend>
                          <div className="cm-stageRadios cm-stagePersonRadios">
                            <label htmlFor="stagePersonModeSingle">
                              <input id="stagePersonModeSingle" type="radio" name="stagePersonMode" value="single"
                                checked={singlePortrait} disabled={busy}
                                aria-describedby="stagePersonModeHelp"
                                onChange={() => { setSinglePortrait(true); setError(''); }} />
                              <span>单张定妆图本机拟合（默认，免付费多视角）</span>
                            </label>
                            <label htmlFor="stagePersonModeAtlas">
                              <input id="stagePersonModeAtlas" type="radio" name="stagePersonMode" value="atlas"
                                checked={!singlePortrait} disabled={busy}
                                aria-describedby="stagePersonModeHelp"
                                onChange={() => { setSinglePortrait(false); setError(''); }} />
                              <span>126 格多视角贴图（每人物多 1 次生图）</span>
                            </label>
                          </div>
                        </fieldset>
                        {parsedStage && (
                          <p className="cm-stageSummary" id="stageBriefSummary" role="status">
                            已识别 {parsedStage.filter((item) => item.role === 'scene').length} 个场景 · {stagePersons.length} 个人物 · {stageProps.length} 个道具
                            {stageProps.some((item) => item.heightM !== undefined)
                              ? `（道具高度：${stageProps.filter((item) => item.heightM !== undefined).map((item) => `${item.name} ${item.heightM}m`).join('、')}）`
                              : ''}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </details>
                {route !== 'mv' && (
                  <div className="cm-bgmRow">
                    <label className="cm-dramaToggle" htmlFor="autoBgmEnabled">
                      <input id="autoBgmEnabled" type="checkbox" checked={bgmEnabled} disabled={busy}
                        onChange={(ev) => { setBgmEnabled(ev.target.checked); setError(''); }} />
                      <span>同时生成 ACE-Step 纯音乐配乐（默认关，可选；开启后额外 1 次生歌调用，不跳过旁白 / 台词配音）</span>
                    </label>
                    {wantsAutoBgmNow && bgmMusicUnconfigured && onOpenSettings && (
                      <button type="button" className="minor cm-cfgLink" onClick={onOpenSettings}>配置本机音乐</button>
                    )}
                    {wantsAutoBgmNow && bgmMusicCheckFailed && (
                      <p className="cm-warn" role="status">读取本机音乐设置失败，请重试检查或关闭纯配乐开关。</p>
                    )}
                  </div>
                )}
              </>
            )}

            {inlineConfirmActive && plan && !quick3d && (
              <section className="cm-auto cm-stageInline" id="stageInlineConfirm" aria-label="统一 3D 布景开拍确认">
                <div className="cm-confirmHead">
                  <strong>{estimate.project.shots.length} 镜 · 调用上限 {planTotal} 次</strong>
                  <span>{planSummary || '无需模型调用'}</span>
                </div>
                <p className="cm-hint">
                  调用次数为上限（{planTotal} 次），同名同类别同精细度同项目复用；{singlePortrait
                    ? '人物采用单张定妆图本机拟合，不调用 126 格多视角贴图（多视角生图 0 次）'
                    : '每个未建模人物除 1 张参考图外，另调用 1 张 126 格多视角贴图，已计入上方调用上限'}。道具参考图由 H3 Image 生成，仅 1 次调用并已计入上限，不暗中额外扣费；旧三视图或旧单张需重新生成或导入一张 30 格结构设计稿。可查看上方分镜，或点「返回原稿」调整后重新 AI 分镜。
                </p>
                <details className="cm-more cm-inlineScope">
                  <summary>
                    费用与调用范围（上限 {planTotal} 次）
                    <span>{formLabel} · {estimate.project.shots.length} 镜</span>
                  </summary>
                  <div className="cm-moreBody cm-inlineScopeBody">
                    {stageOn && parsedStage && (
                      <div id="stageConfirmSummary" aria-label="统一 3D 布景">
                        <ul className="cm-modelList">
                          <li>全部 {estimate.project.shots.length} 镜：原生 3D 动画逐帧拍摄（studio），H3 视频精修 0 次</li>
                          <li>
                            布景资产 {parsedStage.length} 个：场景 1 个{stageScene ? `（「${stageScene.name}」）` : ''}；
                            人物 {stagePersons.length} 个{stagePersons.length ? `（${stagePersons.map((item) => item.name).join('、')}）` : ''}；
                            道具 {stageProps.length} 个{stageProps.length ? `（${stageProps.map((item) => `${item.name}${item.heightM !== undefined ? ` ${item.heightM}m` : ''}`).join('、')}）` : ''}
                          </li>
                          <li>精细度：场景 {DETAIL_LABEL[sceneDetail]} · 人物与道具模型 {DETAIL_LABEL[modelDetail]} · 人物拟合：{singlePortrait ? '单张定妆图本机拟合（免付费多视角）' : '126 格多视角贴图'}；同项目按 名称+类别+精细度 复用，不按镜头重复生成</li>
                          <li>
                            {isStaticPropEngine(propEngine)
                              ? '道具使用本机结构稿建模：不调用付费建模模型，开始后先只读检查引擎状态，不可用即阻止且不切换引擎；产物为静态网格且不自动绑定轮子或关节。'
                              : '道具保留可动参数（AI 场景图 3D），不自动绑定轮子或关节。'}
                          </li>
                          {singlePortrait ? (
                            <li>人物 3D 拟合：单张定妆图本机拟合（{stagePersons.length} 位人物均不调用 126 格多视角贴图，多视角生图 0 次；侧背与遮挡细节真实度有限）</li>
                          ) : (
                            <li>人物 126 格多视角贴图：{stagePersons.length} 张（每人物单独 1 张，与参考图各计 1 次生图并已计入调用上限；格位须准确，同项目可复用）</li>
                          )}
                          <li>
                            目标总时长：{targetMode === 'fixed' && targetBaseError === null
                              ? `${targetSecondsNum} 秒（已按镜头权重对齐为 ${totalFrames(estimate.project.shots)} 帧）`
                              : '自动（沿用分镜 / 歌曲时长）'}
                          </li>
                        </ul>
                      </div>
                    )}
                    <ol className="cm-preview cm-confirmScope">
                      {estimate.project.shots.map((shot, index) => (
                        <li key={shot.id}>
                          <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                          <span>{shot.placed.caption}</span>
                          <span>{formLabel}{plan.voices > 0 ? ' · 含配音' : ''}</span>
                        </li>
                      ))}
                    </ol>
                    <details>
                      <summary>查看发送给模型的内容</summary>
                      <ol className="cm-preview">
                        {estimate.project.shots.map((shot, index) => (
                          <li key={shot.id}>
                            <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                            <span>配音文本　{shot.placed.caption}</span>
                            {effectiveForm === 'image' && <span>{imagePrompt(shot, estimate.project.shots[index - 1])}</span>}
                            {effectiveForm === 'animation' && <span>动画　{shot.frames} 帧 · {animationParams(shot, shot.placed, estimate.project.shots[index - 1]).prompt}</span>}
                          </li>
                        ))}
                      </ol>
                    </details>
                  </div>
                </details>
                <ul className="cm-modelList">
                  <li>流程：{checklist?.modeTitle || activeMode.title}</li>
                  <li>步骤：{(checklist?.steps ?? activeMode.steps).join(' → ')}</li>
                  {checklist?.models.map((item) => <li key={item}>{item}</li>)}
                </ul>
                {checklist && checklist.missing.length > 0 && (
                  <div className="cm-warn" role="alert">
                    <strong>缺少的配置：</strong>
                    <ul>
                      {checklist.missing.map((item) => <li key={item}>{item}</li>)}
                    </ul>
                  </div>
                )}
                {checklist?.note && <p className="cm-hint">{checklist.note}</p>}
                {checklist?.failed && (
                  <button type="button" className="minor" id="retryConfirmChecks" disabled={busy}
                    onClick={() => {
                      setAuthorized(false);
                      setStatusTick((n) => n + 1);
                      setMusicTick((n) => n + 1);
                    }}>
                    重新检查配置
                  </button>
                )}
                <label className="cm-checkpointPick cm-checkpointWide" title="资产（歌曲/定妆图/3D模型）生成后弹出预览确认框，超时自动继续，可随时暂停手动干预">
                  <span>资产确认暂停</span>
                  <select id="checkpointSeconds" aria-label="一键成片资产确认计时" value={String(cur.checkpointSeconds)} disabled={busy}
                    onChange={(ev) => patchCur({ checkpointSeconds: Number(ev.target.value) })}>
                    <option value="15">15 秒后自动确认（推荐）</option>
                    <option value="30">30 秒后自动确认</option>
                    <option value="0">不暂停，一路跑完</option>
                  </select>
                </label>
                <label className="cm-dramaToggle cm-autoExport" htmlFor="autoExportMp4">
                  <input id="autoExportMp4" type="checkbox" checked={autoExport} disabled={busy}
                    onChange={(ev) => { setAutoExport(ev.target.checked); setAuthorized(false); }} />
                  <span>完成后导出有声 MP4（仅本机导出，不新增付费调用；未勾选仍可在编辑台导出）</span>
                </label>
                <label className="cm-authorize" htmlFor="authorizeAuto">
                  <input id="authorizeAuto" type="checkbox" checked={authorized}
                    disabled={busy || !checklist || checklist.loading || checklist.failed}
                    onChange={(ev) => setAuthorized(ev.target.checked)} />
                  <span>我已知晓将按以上上限 {planTotal} 次调用范围发起模型请求并可能产生费用，明确授权开始。</span>
                </label>
                {authorizationBlocker && checklist && !checklist.loading && !checklist.failed && checklist.missing.length === 0 && (
                  <p className="cm-hint" id="authorizeStatus">{authorizationBlocker}</p>
                )}
                {checklist && checklist.missing.length > 0 && (
                  <p className="cm-warn">请先补齐上述缺少的配置后再授权开始。</p>
                )}
                <button type="button" className="primary cm-inlineStart" id="authorizeAutoStart"
                  disabled={busy || authorizationBlocker !== null}
                  onClick={startAuto}>
                  {busy ? '保存中…' : `确认并开始制作（上限 ${planTotal} 次调用）`}
                </button>
              </section>
            )}

            {!needsScript && (
              <details className="cm-more cm-naming">
                <summary>
                  标题与序号（选填）
                  <span>{namingLabel}</span>
                </summary>
                <div className="cm-moreBody">
                  <div className="cm-seriesStrip">
                    <div className="cm-dramaKindRow">
                      <span className="cm-moodLabel">所属项目
                        <InfoHint label="所属项目说明">
                          同一项目可自由混放广告、MV 与短剧并共享资产池；留空项目名将作为独立视频创建。
                        </InfoHint>
                      </span>
                      {!lockedToProject ? (
                        <>
                          <button type="button" className="cm-moodPill" aria-pressed={useProjectGroup} disabled={busy}
                            onClick={() => setUseProjectGroup(true)}>
                            新建 / 归入项目
                          </button>
                          <button type="button" className="cm-moodPill" aria-pressed={!useProjectGroup} disabled={busy}
                            onClick={() => setUseProjectGroup(false)}>
                            暂不归类独立视频
                          </button>
                        </>
                      ) : (
                        <span className="cm-seriesStripHead">
                          项目「{projectGroupName}」{matchedExistingProject ? `（已有 ${matchedExistingProject.summaryText}）` : ''}
                        </span>
                      )}
                    </div>
                    {useProjectGroup && (
                      <>
                        <div className="cm-seriesRow">
                          <label htmlFor="newSeries">项目名称
                            <input type="text" id="newSeries" list="knownProjectList" maxLength={40} value={projectGroupName} disabled={busy || lockedToProject}
                              placeholder="如：极锋 S9 旗舰企划（可新建或选任意已有项目）"
                              onChange={(ev) => selectProjectGroupName(ev.target.value)} />
                            {knownProjects.length > 0 && (
                              <datalist id="knownProjectList">
                                {knownProjects.map((k) => <option key={k.name} value={k.name}>{k.name}（{k.summaryText}）</option>)}
                              </datalist>
                            )}
                          </label>
                          {isCustom && (
                            <label htmlFor="newSeason">第几季
                              <input type="number" id="newSeason" min={1} max={99} value={cur.season} disabled={busy || !projectGroupName.trim()}
                                onChange={(ev) => patchCur({ season: ev.target.value })} />
                            </label>
                          )}
                          <label htmlFor="newEpisode">{epFieldLabel}
                            <input type="number" id="newEpisode" min={1} max={999} value={cur.episode} disabled={busy || !projectGroupName.trim()}
                              onChange={(ev) => patchCur({ episode: ev.target.value })} />
                          </label>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="cm-field">
                    <div className="cm-fieldHead">
                      <label htmlFor="newName">{route === 'mv' ? '本首 MV 标题' : route === 'product' ? '本条广告标题' : '本集 / 短片标题'}</label>
                      <button type="button" className="cm-smartFillBtn" disabled={busy} onClick={smartFillFromInput}
                        title="按当前文稿自动补全标题、画面方式、运镜灯光与 3D 渲染品质（不消耗额度）">
                        <Icon name="spark" />AI 智能填参
                      </button>
                    </div>
                    <input type="text" id="newName" maxLength={60} value={cur.name} disabled={busy}
                      onChange={(ev) => patchCur({ name: ev.target.value })}
                      placeholder={parsedSeries
                        ? `${parsedSeries.name} ${formatSeriesCode(parsedSeries)}（留空自动命名）`
                        : route === 'mv'
                          ? '如：深夜民谣（可留空自动命名）'
                          : route === 'product'
                            ? '如：极锋 S9 三刀头微距篇（可留空自动命名）'
                            : '输入本集或短片标题（可留空自动命名）'} />
                    {cur.smartHint && <p className="cm-smartHint">{cur.smartHint}</p>}
                  </div>
                </div>
              </details>
            )}

            {!needsScript && !quick3d && (
              <details className="cm-more" id="advancedSettings">
                <summary>
                  更多高级设定（选填）
                  <span>
                    {stageOn
                      ? `${formLabel} · 统一 3D 逐帧 · 影棚快渲`
                      : <>
                          {formLabel}
                          {cur.settings.renderQuality === 'photoreal' ? ' · 实拍精修' : cur.settings.renderQuality === 'ultra' ? ' · GPU 光追' : ''}
                        </>}
                  </span>
                </summary>
                <div className="cm-moreBody">
                  {route === 'product' && !stageOn && (
                    <div className="cm-field">
                      <label htmlFor="productSceneEngine">3D 建模方式（需改模型时再选）</label>
                      <select id="productSceneEngine" value={cur.sceneEngine} disabled={busy}
                        onChange={(ev) => patchCur({ sceneEngine: ev.target.value as Exclude<Asset3dEngine, 'character-rig'> })}>
                        <option value="sculta">Sculta 精密 CAD + 五闸门自审（推荐 · 先概念生图）</option>
                        <option value="code">AI 场景图 3D + 五闸门自审（通用 · 先概念生图）</option>
                        <option value="tripo">Tripo 图生 3D（需配置 Tripo Key）</option>
                      </select>
                    </div>
                  )}
                  <FormPicker form={effectiveForm} change={(next) => patchCur({ choice: next })} disabled={busy || stageOn} />
                  {stageOn && (
                    <p className="cm-hint">统一 3D 布景已锁定：全片 3D 动画 · 影棚快渲逐帧，不提供 H3 / 实拍精修选项。</p>
                  )}
                  {!activeCreative && (
                    <label className="cm-dramaToggle" htmlFor="parseDramaScript">
                      <input type="checkbox" id="parseDramaScript" checked={parseDrama} disabled={busy}
                        onChange={(ev) => setParseDrama(ev.target.checked)} />
                      <span>智能解析剧本格式（自动剥离「场景：」「人物：」不读入配音）</span>
                    </label>
                  )}
                  <details className="cinePreview">
                    <summary>全片素材与摄影预设（选填）</summary>
                    {effectiveForm === 'template' && <p>本地模板只保存设定，切换到图片或 3D 后生效。</p>}
                    <AssetSelection value={cur.settings} change={(next) => patchCur({ settings: next })} disabled={busy} />
                    {!stageOn && <CinemaFields shots={directed?.shots ?? []} value={cur.settings} change={(next) => patchCur({ settings: next })} disabled={busy} section="camera" />}
                    <details className="cinePreview cm-expertOverride">
                      <summary>专家文字与参考图覆盖（选填）</summary>
                      <CinemaFields shots={directed?.shots ?? []} value={cur.settings} change={(next) => patchCur({ settings: next })} disabled={busy} section="advanced" />
                    </details>
                  </details>
                  {canPrep && estimate.kind === 'ready' && prepPreview && (
                    <div className="cm-prepEntry">
                      <button type="button" className="minor" disabled={busy} onClick={() => setPrepStep(true)}>
                        {prepPreview.characters.length > 0
                          ? `筹备场景与人物资产（${prepPreview.scenes.length} 场 / ${prepPreview.characters.length} 人，可选）`
                          : `筹备 3D 资产（${prepPreview.scenes.length} 项，可选）`}
                      </button>
                      <span className="cm-hint">分镜落地后也可以在编辑台逐镜准备；此处可提前检查素材与模型配置。</span>
                    </div>
                  )}
                </div>
              </details>
            )}

            {estimate.kind === 'error' && <p className="cm-warn">{estimate.message}</p>}
            {error && <div role="alert" id="pasteError">{error}</div>}
          </div>
          <footer className={quick3d ? 'cm-quickFooter' : undefined}>
            {quick3d ? (
              !hasStoryResult ? (
                <>
                  <button type="button" className="minor cm-quickCancel" disabled={busy} onClick={() => ref.current?.close()}>取消</button>
                  <div className="cm-quickFootPlan">{planner.controls}</div>
                </>
              ) : inlineConfirmActive && plan ? (
                <>
                  <section className="cm-auto cm-stageInline cm-quickConfirm" id="stageInlineConfirm" aria-label="统一 3D 布景开拍确认">
                    <div className="cm-confirmHead">
                      <strong>{estimate.project.shots.length} 镜 · 调用上限 {planTotal} 次</strong>
                      <span>{planSummary || '无需模型调用'}</span>
                    </div>
                    <details className="cm-more cm-inlineScope">
                      <summary>
                        费用与调用范围（上限 {planTotal} 次）
                        <span>{formLabel} · {estimate.project.shots.length} 镜</span>
                      </summary>
                      <div className="cm-moreBody cm-inlineScopeBody">
                        {stageOn && parsedStage && (
                          <div id="stageConfirmSummary" aria-label="统一 3D 布景">
                            <ul className="cm-modelList">
                              <li>全部 {estimate.project.shots.length} 镜：原生 3D 动画逐帧拍摄（studio），H3 视频精修 0 次</li>
                              <li>
                                布景资产 {parsedStage.length} 个：场景 1 个{stageScene ? `（「${stageScene.name}」）` : ''}；
                                人物 {stagePersons.length} 个{stagePersons.length ? `（${stagePersons.map((item) => item.name).join('、')}）` : ''}；
                                道具 {stageProps.length} 个{stageProps.length ? `（${stageProps.map((item) => `${item.name}${item.heightM !== undefined ? ` ${item.heightM}m` : ''}`).join('、')}）` : ''}
                              </li>
                              <li>精细度：场景 {DETAIL_LABEL[sceneDetail]} · 人物与道具模型 {DETAIL_LABEL[modelDetail]} · 人物拟合：{singlePortrait ? '单张定妆图本机拟合（免付费多视角）' : '126 格多视角贴图'}；同项目按 名称+类别+精细度 复用，不按镜头重复生成</li>
                              <li>
                                {isStaticPropEngine(propEngine)
                                  ? '道具使用本机结构稿建模：不调用付费建模模型，开始后先只读检查引擎状态，不可用即阻止且不切换引擎；产物为静态网格且不自动绑定轮子或关节。'
                                  : '道具保留可动参数（AI 场景图 3D），不自动绑定轮子或关节。'}
                              </li>
                              {singlePortrait ? (
                                <li>人物 3D 拟合：单张定妆图本机拟合（{stagePersons.length} 位人物均不调用 126 格多视角贴图，多视角生图 0 次；侧背与遮挡细节真实度有限）</li>
                              ) : (
                                <li>人物 126 格多视角贴图：{stagePersons.length} 张（每人物单独 1 张，与参考图各计 1 次生图并已计入调用上限；格位须准确，同项目可复用）</li>
                              )}
                              <li>
                                目标总时长：{targetMode === 'fixed' && targetBaseError === null
                                  ? `${targetSecondsNum} 秒（已按镜头权重对齐为 ${totalFrames(estimate.project.shots)} 帧）`
                                  : '自动（沿用分镜 / 歌曲时长）'}
                              </li>
                            </ul>
                          </div>
                        )}
                        <ol className="cm-preview cm-confirmScope">
                          {estimate.project.shots.map((shot, index) => (
                            <li key={shot.id}>
                              <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                              <span>{shot.placed.caption}</span>
                              <span>{formLabel}{plan.voices > 0 ? ' · 含配音' : ''}</span>
                            </li>
                          ))}
                        </ol>
                        <details>
                          <summary>查看发送给模型的内容</summary>
                          <ol className="cm-preview">
                            {estimate.project.shots.map((shot, index) => (
                              <li key={shot.id}>
                                <span className="cm-preview-head">镜头 {index + 1} · {shot.placed.title}</span>
                                <span>配音文本　{shot.placed.caption}</span>
                                {effectiveForm === 'image' && <span>{imagePrompt(shot, estimate.project.shots[index - 1])}</span>}
                                {effectiveForm === 'animation' && <span>动画　{shot.frames} 帧 · {animationParams(shot, shot.placed, estimate.project.shots[index - 1]).prompt}</span>}
                              </li>
                            ))}
                          </ol>
                        </details>
                        <ul className="cm-modelList">
                          <li>流程：{checklist?.modeTitle || activeMode.title}</li>
                          <li>步骤：{(checklist?.steps ?? activeMode.steps).join(' → ')}</li>
                          {checklist?.models.map((item) => <li key={item}>{item}</li>)}
                        </ul>
                        <label className="cm-checkpointPick cm-checkpointWide" title="资产（歌曲/定妆图/3D模型）生成后弹出预览确认框，超时自动继续，可随时暂停手动干预">
                          <span>资产确认暂停</span>
                          <select id="checkpointSeconds" aria-label="一键成片资产确认计时" value={String(cur.checkpointSeconds)} disabled={busy}
                            onChange={(ev) => patchCur({ checkpointSeconds: Number(ev.target.value) })}>
                            <option value="15">15 秒后自动确认（推荐）</option>
                            <option value="30">30 秒后自动确认</option>
                            <option value="0">不暂停，一路跑完</option>
                          </select>
                        </label>
                      </div>
                    </details>
                    {checklist && checklist.missing.length > 0 && (
                      <div className="cm-warn" role="alert">
                        <strong>缺少的配置：</strong>
                        <ul>
                          {checklist.missing.map((item) => <li key={item}>{item}</li>)}
                        </ul>
                      </div>
                    )}
                    {checklist?.note && <p className="cm-hint">{checklist.note}</p>}
                    {checklist?.failed && (
                      <button type="button" className="minor" id="retryConfirmChecks" disabled={busy}
                        onClick={() => {
                          setAuthorized(false);
                          setStatusTick((n) => n + 1);
                          setMusicTick((n) => n + 1);
                        }}>
                        重新检查配置
                      </button>
                    )}
                    <div className="infoHintCheckRow">
                      <label className="cm-dramaToggle cm-autoExport" htmlFor="autoExportMp4">
                        <input id="autoExportMp4" type="checkbox" checked={autoExport} disabled={busy}
                          onChange={(ev) => { setAutoExport(ev.target.checked); setAuthorized(false); }} />
                        <span>完成后导出有声 MP4（仅本机导出，不新增付费调用；未勾选仍可在编辑台导出）</span>
                      </label>
                      {route === 'mv' && (
                        <InfoHint label="自动导出字幕模式说明">
                          自动导出时，无逐句时间码的歌词字幕默认隐藏；原文保留，可在编辑台复原显示。
                        </InfoHint>
                      )}
                    </div>
                    <label className="cm-authorize" htmlFor="authorizeAuto">
                      <input id="authorizeAuto" type="checkbox" checked={authorized}
                        disabled={busy || !checklist || checklist.loading || checklist.failed}
                        onChange={(ev) => setAuthorized(ev.target.checked)} />
                      <span>我已知晓将按以上上限 {planTotal} 次调用范围发起模型请求并可能产生费用，明确授权开始。</span>
                    </label>
                    {authorizationBlocker && checklist && !checklist.loading && !checklist.failed && checklist.missing.length === 0 && (
                      <p className="cm-hint" id="authorizeStatus">{authorizationBlocker}</p>
                    )}
                    {checklist && checklist.missing.length > 0 && (
                      <p className="cm-warn">请先补齐上述缺少的配置后再授权开始。</p>
                    )}
                  </section>
                  <div className="cm-quickFootBtns">
                    <button type="button" className="minor" disabled={busy} onClick={() => ref.current?.close()}>取消</button>
                    <button type="button" className="primary" id="authorizeAutoStart"
                      disabled={busy || authorizationBlocker !== null}
                      onClick={startAuto}>
                      {busy ? '保存中…' : `明确授权并开始（上限 ${planTotal} 次调用）`}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <button type="button" className="minor cm-quickCancel" disabled={busy} onClick={() => ref.current?.close()}>取消</button>
                  <p className="cm-hint cm-quickFootHint" role="status">请先修正上方布景 / 时长后再授权</p>
                </>
              )
            ) : (
              <>
                <button type="button" className="minor" disabled={busy} onClick={() => ref.current?.close()}>取消</button>
                {needsScript ? (
                  activeCreative && script && !scriptAdopted ? (
                    <button type="button" className="primary" id="adoptScript" disabled={busy} onClick={adoptDraft}>采用草稿</button>
                  ) : busy ? (
                    <button type="button" className="minor" onClick={() => writing.current?.abort()}>停止生成</button>
                  ) : (
                    <button type="button" className="primary" id="generateScript" disabled={busy}
                      onClick={() => {
                        if (!brief.trim()) { setError('请输入视频创意'); return; }
                        openConfirm('script');
                      }}>
                      核对并生成草稿
                    </button>
                  )
                ) : cur.automatic ? (
                  inlineConfirmActive ? null : (
                    <button type="button" className="primary" id="newStory"
                      disabled={busy || planner.busy || estimate.kind === 'error' || (requiresPlan && Boolean(cur.text.trim()) && !hasStoryResult)}
                      onClick={requestAutoPlan}>
                      {busy ? '保存中…' : planner.busy ? '分镜处理中…' : '核对自动成片计划'}
                    </button>
                  )
                ) : (
                  <button type="button" className="primary" id="newStory"
                    disabled={busy || planner.busy || estimate.kind === 'error' || (requiresPlan && Boolean(cur.text.trim()) && !hasStoryResult)}
                    onClick={() => void submit()}>
                    {busy ? '保存中…' : planner.busy ? '分镜处理中…' : primaryCta}
                  </button>
                )}
              </>
            )}
          </footer>
        </>
      )}
    </dialog>
  );
}

import { createImportedProject } from './projectImportFlow';

export function ProjectDialog({
  e,
  askConfirm,
  onOpenCreate,
  onOpenProject,
  onImportProject,
  onGoHome,
  onClose,
}: {
  e: Editor;
  askConfirm: (message: string) => Promise<boolean>;
  onOpenCreate: (series?: SeriesMeta) => void;
  onOpenProject?: (project: Project) => void;
  onImportProject: (project: Project) => void;
  onGoHome?: () => void;
  onClose: () => void;
}) {
  const ref = useNativeDialog(onClose);
  const eRef = useRef(e);
  eRef.current = e;
  const fileRef = useRef<HTMLInputElement>(null);
  const [projects, setProjects] = useState<Summary[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const raw = await rpc<unknown>('project.list.all', { detailed: true });
      setProjects(parseSummaries(raw));
    } catch (err) {
      const message = errorText(err);
      setError('读取项目列表失败：' + message);
      eRef.current.toast('读取项目列表失败：' + message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const confirmDirty = useCallback(
    async (action: string) => {
      if (!eRef.current.dirty) return true;
      return askConfirm('当前项目有未保存的修改，继续' + action + '将丢失这些草稿。确定继续吗？');
    },
    [askConfirm]
  );

  const openProject = useCallback(
    async (id: string) => {
      if (busy) return;
      if (id === eRef.current.project.id) {
        onClose();
        return;
      }
      eRef.current.setPlaying(false);
      if (!(await confirmDirty('切换其他项目'))) return;
      setBusy(true);
      setError('');
      try {
        const raw = await rpc<unknown>('project.get.one', { id });
        const project = ProjectSchema.parse(raw);
        if (onOpenProject) {
          onOpenProject(project);
        } else {
          eRef.current.replace(project, eRef.current.view);
          const remembered = writeActive(project.id);
          eRef.current.toast(rememberNote('已切换到「' + project.name + '」', remembered));
        }
        onClose();
      } catch (err) {
        const message = '打开项目失败：' + errorText(err);
        setError(message);
        eRef.current.toast(message);
      } finally {
        setBusy(false);
      }
    },
    [busy, confirmDirty, onClose, onOpenProject]
  );

  const openDemo = useCallback(async () => {
    if (busy) return;
    if (!(await confirmDirty('打开纸盒示例'))) return;
    setBusy(true);
    try {
      const demo = makeDemo();
      writeActive(null);
      eRef.current.replace(demo, eRef.current.view);
      eRef.current.toast('已打开纸盒示例');
      onClose();
    } catch (err) {
      const message = '打开示例失败：' + errorText(err);
      setError(message);
      eRef.current.toast(message);
    } finally {
      setBusy(false);
    }
  }, [busy, confirmDirty, onClose]);

  const reloadSaved = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const raw = await rpc<unknown>('project.get.one', { id: eRef.current.project.id });
      const project = ProjectSchema.parse(raw);
      if (!(await confirmDirty('重新载入已保存版本'))) return;
      const remembered = writeActive(project.id);
      eRef.current.replace(project, eRef.current.view);
      eRef.current.toast(rememberNote('已重新载入已保存版本', remembered));
    } catch (err) {
      const message = '重新载入失败：' + errorText(err);
      setError(message);
      eRef.current.toast(message);
    } finally {
      setBusy(false);
    }
  }, [busy, confirmDirty]);

  const importFile = useCallback(
    async (file: File) => {
      if (busy) return;
      setBusy(true);
      setError('');
      try {
        const text = await file.text();
        const imported = createImportedProject(text, crypto.randomUUID());
        setBusy(false);
        onImportProject(imported);
      } catch (err) {
        const message = '导入失败：' + errorText(err);
        setError(message);
        eRef.current.toast(message);
        setBusy(false);
      }
    },
    [busy, onImportProject]
  );

  const activeId = e.project.id;

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = projects.filter((item) => {
      if (!q) return true;
      const s = item.series ? `${item.series.name} s${item.series.season}e${item.series.episode} 第${item.series.season}季 第${item.series.episode}集` : '';
      return `${item.name} ${s}`.toLowerCase().includes(q);
    });
    const seriesMap = new Map<string, Summary[]>();
    const standalone: Summary[] = [];
    for (const item of filtered) {
      if (item.series) {
        const list = seriesMap.get(item.series.name) ?? [];
        list.push(item);
        seriesMap.set(item.series.name, list);
      } else {
        standalone.push(item);
      }
    }
    const KIND_ORDER: Record<SeriesKind, number> = { product: 0, mv: 1, drama: 2 };
    const seriesGroups = [...seriesMap.entries()].map(([projectName, items]) => {
      const sorted = [...items].sort((a, b) => {
        const ka = KIND_ORDER[seriesKindOf(a.series)];
        const kb = KIND_ORDER[seriesKindOf(b.series)];
        if (ka !== kb) return ka - kb;
        const sa = a.series?.season ?? 1;
        const sb = b.series?.season ?? 1;
        if (sa !== sb) return sa - sb;
        return (a.series?.episode ?? 0) - (b.series?.episode ?? 0);
      });
      const summary = summarizeProjectKinds(sorted);
      const primaryKind: SeriesKind = summary.product > 0 ? 'product' : summary.mv > 0 ? 'mv' : 'drama';
      const sameKindItems = sorted.filter((x) => seriesKindOf(x.series) === primaryKind);
      const lastItem = sameKindItems[sameKindItems.length - 1] ?? sorted[sorted.length - 1]!;
      const next: SeriesMeta = {
        name: projectName,
        kind: primaryKind,
        season: lastItem.series?.season ?? 1,
        episode: Math.min(999, (lastItem.series?.episode ?? 0) + 1),
      };
      return { name: projectName, items: sorted, summary, next };
    });
    return { seriesGroups, standalone, total: filtered.length };
  }, [projects, query]);

  const renderRow = (item: Summary) => {
    const epCode = formatSeriesCode(item.series);
    const hasEpInName = epCode ? item.name.toUpperCase().includes(epCode.toUpperCase()) : false;
    const isCurrent = item.id === activeId;
    return (
    <div key={item.id} className={'projectRowWrap' + (isCurrent ? ' active' : '')}>
      <button
        type="button"
        className={'projectRow' + (isCurrent ? ' active' : '')}
        disabled={busy}
        onClick={() => void openProject(item.id)}
      >
        <span className="projectRowName">
          {epCode && !hasEpInName && <span className="projectEpTag">{epCode}</span>}
          {item.name}
          {isCurrent && <span className="projectCurrentTag">当前</span>}
        </span>
        <span className="projectRowMeta">
          {typeof item.shotCount === 'number'
            ? `${item.shotCount} 镜 · 配音 ${item.voicedCount ?? 0}/${item.shotCount}`
            : `版本 ${item.revision}`}
        </span>
      </button>
    </div>
    );
  };

  return (
    <>
    <dialog id="projectDialog" className="wideDialog" ref={ref} aria-labelledby="projectHeading">
      <header>
        <h1 id="projectHeading">切换剧集与项目</h1>
        <button type="button" className="icon" title="关闭" aria-label="关闭" onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <section className="projectSection" aria-label="已保存项目">
        <div className="projectListHead">
          <span>选择后保持当前视图（共 {projects.length} 个）</span>
          <div className="projectListTools">
            <input type="search" className="projectSearch" value={query} placeholder="搜索剧名、季/集或项目名"
              aria-label="搜索项目" onChange={(ev) => setQuery(ev.target.value)} />
            <button type="button" className="minor" disabled={busy || loading} onClick={() => void loadList()}>
              刷新
            </button>
          </div>
        </div>
        <div className="projectList" id="projectList">
          {loading && <p className="projectEmpty">正在加载项目列表…</p>}
          {!loading && projects.length === 0 && (
            <p className="projectEmpty">还没有已保存的项目，可以点击下方「新建项目」开始创作。</p>
          )}
          {!loading && projects.length > 0 && grouped.total === 0 && (
            <p className="projectEmpty">没有匹配「{query}」的剧集或项目。</p>
          )}
          {!loading && grouped.seriesGroups.map((group) => (
            <details key={group.name} className="seriesGroup" open>
              <summary className="seriesGroupHead">
                <span className="seriesGroupName">{group.name}</span>
                <span className="seriesGroupMeta">{group.summary.text}</span>
                <button type="button" className="minor seriesNextBtn" disabled={busy}
                  onClick={(ev) => { ev.preventDefault(); onOpenCreate(group.next); }}>
                  + 新增视频
                </button>
              </summary>
              <div className="seriesSeasons">
                <div className="seasonBlock">
                  {group.items.map(renderRow)}
                </div>
              </div>
            </details>
          ))}
          {!loading && grouped.standalone.length > 0 && (
            <div className="standaloneGroup">
              {grouped.seriesGroups.length > 0 && <div className="seasonHead"><span>未归类视频（{grouped.standalone.length}）</span></div>}
              {grouped.standalone.map(renderRow)}
            </div>
          )}
        </div>
      </section>

      <section className="projectSection" aria-label="当前项目操作">
        <div className="projectOps">
          <button type="button" className="primary" disabled={busy} onClick={() => onOpenCreate()}>
            <Icon name="plus" />
            新建项目
          </button>
          {onGoHome ? (
            <button type="button" className="minor" disabled={busy} onClick={() => { ref.current?.close(); onGoHome(); }}>
              <Icon name="list" />
              返回项目空间
            </button>
          ) : (
            <button type="button" className="minor" id="openDemo" disabled={busy} onClick={() => void openDemo()}>
              <Icon name="film" />
              打开纸盒示例
            </button>
          )}
        </div>
        <details className="projectMoreOps">
          <summary>更多操作（本地重开 / 导入 JSON）</summary>
          <div className="projectOps">
            <button type="button" className="minor" disabled={busy} onClick={() => void reloadSaved()}>
              <Icon name="reset" />
              本地重开
            </button>
            <button type="button" className="minor" disabled={busy} onClick={() => fileRef.current?.click()}>
              <Icon name="export" />
              导入 JSON
            </button>
          </div>
        </details>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(ev) => {
            const file = ev.target.files?.[0];
            ev.target.value = '';
            if (file) void importFile(file);
          }}
        />
      </section>
      {error && (
        <div role="status" id="pasteError">
          {error}
        </div>
      )}
    </dialog>
    </>
  );
}
