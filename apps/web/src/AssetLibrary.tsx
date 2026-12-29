import { ModelLibrary } from './ModelLibrary';
import { AssetStudio } from './AssetStudio';
import { AudioLibrary } from './AudioLibrary';
import { AssetPager, useAssetPager } from './AssetPager';
import { PaidAssets } from './PaidAssets';
import { CharacterStudio } from './CharacterStudio';
import { CharacterDesigner, SaveCharacterModel } from './CharacterDesigner';
import { shortDescription } from './characterDesign';
import type { Editor } from './editor';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  assetKinds, assetLimits, builtinAssets, characterModels, sceneModels, isBuiltin,
  AudioLibrarySchema, LibraryAssetSchema, LibrarySchema, ModelLibrarySchema, WorkspaceListSchema, detailLevels,
  type AssetImage, type AssetPack, type CharacterDesign, type Cinema, type DetailLevel, type ImageAsset, type Library, type LibraryAsset, type ModelAsset, type ModelLibrary as ModelLibraryType, type ModelSpec,
  DEFAULT_DENSITY_DESIGN,
  type DensityDesignSelection, type DensityProfile,
  type PropReconstructionResult, type PropReconstructionViews,
} from '@vmaker/shared';
import { sameAsset } from './cinemaPrompt';
import { errorText, useNativeDialog } from './projectUtils';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { buildModelFromImage, type Model3dEngine } from './imageTo3d';
import {
  aiImageSummary, characterBuildConfirm, characterBuildPaths, checkAiImage, generateConfirmText, sceneBuildConfirm,
  type AiImageCheck, type CharacterPathId,
} from './characterBuild';
import { DraftStudio } from './DraftStudio';
import { MasterAudit } from './MasterAudit';
import { InfoHint } from './InfoHint';
import { PropReconstruction } from './PropReconstruction';
import { DensityDesignFields } from './DensityDesignFields';
import { PROP_STRUCTURE_SHEET_PURPOSE, PROP_STRUCTURE_SHEET_SIZE, PROP_VIEW_SHEET_MAX_CHARS, propStructureSheetPrompt } from './propReconstruction';
import {
  PROP_STRUCTURE_SHEET_HEADER,
  PROP_STRUCTURE_SHEET_LAYOUT_COPY,
  PROP_STRUCTURE_SHEET_START_PROMPT,
} from './propStructureSheetLayout';
import { canAuditAsset } from './masterAudit';
import { assetPackCounts, cloneAssetsToSeries, exportAssetPackDownload, importAssetPackFile, parseAssetPackFile } from './assetPackClient';
import { Icon } from './ui';
import './AssetLibrary.css';

type Kind = LibraryAsset['kind'];
type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;
const labels = { character: '人物', scene: '场景', action: '动作' };
const detailLabels: Record<DetailLevel, string> = { low: '低', medium: '中', high: '高', ultra: '超高' };
const DEFAULT_PROP_DENSITY: DensityDesignSelection = {
  style: DEFAULT_DENSITY_DESIGN.style,
  shell: DEFAULT_DENSITY_DESIGN.shell,
  form: DEFAULT_DENSITY_DESIGN.form,
  gloss: DEFAULT_DENSITY_DESIGN.gloss,
  color: DEFAULT_DENSITY_DESIGN.color,
};
function pickDensitySelection(selection?: DensityDesignSelection): DensityDesignSelection {
  if (!selection) return { ...DEFAULT_PROP_DENSITY };
  return {
    style: selection.style,
    shell: selection.shell,
    form: selection.form,
    gloss: selection.gloss,
    color: selection.color,
  };
}
function sameDensitySelection(a?: DensityDesignSelection, b?: DensityDesignSelection): boolean {
  if (!a || !b) return a === b;
  return a.style === b.style && a.shell === b.shell && a.form === b.form
    && a.gloss === b.gloss && a.color === b.color;
}
const hints = {
  character: '支持 2D 定妆图（用于生图与角色参考）或 3D 设计图建模，可绑定默认配音音色。',
  scene: '支持用生图模型生成或上传场景图（可作跨镜头场景参考图），也保留 3D 基础场景。',
  action: '描述动作方向、节奏和落点。3D 使用舞台已有动作近似，图片取定格。标记色仅用于识别。',
  prop: `支持生成或上传 ${PROP_STRUCTURE_SHEET_HEADER} 后做本机建模；旧参考图需重新生成或导入一张 30 格稿；高度用于统一尺度，精细度越高网格越细。`,
};
const models = { character: characterModels, scene: sceneModels, action: ['pose'] } as const;
const COMMON_VOICES = [
  { id: 'male-qn-qingse', label: '青涩男声 (male-qn-qingse)' },
  { id: 'male-qn-jingying', label: '精英男声 (male-qn-jingying)' },
  { id: 'male-qn-badao', label: '沉稳男声 (male-qn-badao)' },
  { id: 'female-shaonv', label: '少女音色 (female-shaonv)' },
  { id: 'female-yujie', label: '御姐音色 (female-yujie)' },
  { id: 'female-tianmei', label: '甜美女声 (female-tianmei)' },
  { id: 'presenter_male', label: '播音男声 (presenter_male)' },
  { id: 'presenter_female', label: '播音女声 (presenter_female)' },
];

function modelName(model: LibraryAsset['model']) {
  return model === 'pose' ? '动作描述' : builtinAssets.find(a => a.model === model)?.name;
}

type TargetKind = '' | 'existing' | 'new' | 'global';
type AssetTarget = { kind: TargetKind; name: string };
const EMPTY_TARGET: AssetTarget = { kind: '', name: '' };

function resolveAssetTarget(target: AssetTarget): { ok: boolean; series?: string; label: string } {
  if (target.kind === 'global') return { ok: true, series: undefined, label: '全局通用库' };
  const clean = target.name.trim();
  if ((target.kind === 'existing' || target.kind === 'new') && clean) {
    return { ok: true, series: Array.from(clean).slice(0, 40).join(''), label: '项目「' + clean + '」' };
  }
  return { ok: false, series: undefined, label: '' };
}

/** 导入默认目标跟随当前项目资产池；停在「全部项目」时不替用户猜测目标。 */
function defaultImportTarget(series: string): AssetTarget {
  return series ? { kind: 'existing', name: series } : EMPTY_TARGET;
}

function countSummary(counts: { assets: number; models: number; audios: number }): string {
  const total = counts.assets + counts.models + counts.audios;
  const parts = [
    counts.assets ? `素材 ${counts.assets}` : '',
    counts.models ? `3D 模型 ${counts.models}` : '',
    counts.audios ? `音频 ${counts.audios}` : '',
  ].filter(Boolean);
  return parts.length ? `共 ${total} 项（${parts.join('、')}）` : '共 0 项';
}

/** 克隆与导入共用的目标控件：必须显式选择已有项目、输入新项目或选择全局通用库，不留空隐式全局。 */
function TargetField({ id, value, change, seriesList, disabled, legend = '目标' }: {
  id: string; value: AssetTarget; change: (next: AssetTarget) => void;
  seriesList: string[]; disabled?: boolean; legend?: string;
}) {
  const selectValue = value.kind === 'existing' ? 'project:' + value.name : value.kind;
  return <fieldset className="assetTarget" disabled={disabled}>
    <legend>{legend}</legend>
    <label htmlFor={id + 'scope'}>归属
      <select id={id + 'scope'} value={selectValue} aria-label={legend + '归属'} onChange={ev => {
        const v = ev.target.value;
        if (v.startsWith('project:')) change({ kind: 'existing', name: v.slice('project:'.length) });
        else if (v === 'global') change({ kind: 'global', name: '' });
        else if (v === 'new') change({ kind: 'new', name: '' });
        else change(EMPTY_TARGET);
      }}>
        <option value="">请选择目标…</option>
        {seriesList.map(s => <option key={s} value={'project:' + s}>项目 · {s}</option>)}
        <option value="new">＋ 其他项目名…</option>
        <option value="global">全局通用库（不归属任何项目）</option>
      </select>
    </label>
    {value.kind === 'new' && <label htmlFor={id + 'name'}>目标项目名
      <input id={id + 'name'} type="text" maxLength={40} value={value.name} placeholder="如：灯塔"
        onChange={ev => change({ kind: 'new', name: ev.target.value })} />
    </label>}
  </fieldset>;
}

type CatalogSnapshot = {
  bySeries: Map<string, { assets: number; models: number; audios: number; assetNames: Set<string>; modelNames: Set<string>; audioNames: Set<string> }>;
  total: { assets: number; models: number; audios: number };
};

function snapshotCatalog(library: Library | undefined, modelsRaw: unknown, audiosRaw: unknown): CatalogSnapshot {
  const bySeries: CatalogSnapshot['bySeries'] = new Map();
  const get = (key: string) => {
    let entry = bySeries.get(key);
    if (!entry) {
      entry = { assets: 0, models: 0, audios: 0, assetNames: new Set(), modelNames: new Set(), audioNames: new Set() };
      bySeries.set(key, entry);
    }
    return entry;
  };
  const assets = library?.assets ?? [];
  const modelsList = ModelLibrarySchema.safeParse(modelsRaw).success
    ? ModelLibrarySchema.parse(modelsRaw).assets : [];
  const audiosList = AudioLibrarySchema.safeParse(audiosRaw).success
    ? AudioLibrarySchema.parse(audiosRaw).assets : [];
  for (const a of assets) { const e = get(a.series ?? ''); e.assets += 1; e.assetNames.add(a.name); }
  for (const m of modelsList) { const e = get(m.series ?? ''); e.models += 1; e.modelNames.add(m.name); }
  for (const a of audiosList) { const e = get(a.series ?? ''); e.audios += 1; e.audioNames.add(a.name); }
  return { bySeries, total: { assets: assets.length, models: modelsList.length, audios: audiosList.length } };
}

function seriesCountLabel(counts: { assets: number; models: number; audios: number } | undefined): string {
  if (!counts) return '';
  const total = counts.assets + counts.models + counts.audios;
  const detail = [
    counts.assets ? '素材 ' + counts.assets : '',
    counts.models ? '3D 模型 ' + counts.models : '',
    counts.audios ? '音频 ' + counts.audios : '',
  ].filter(Boolean).join('、');
  return '（' + total + ' 项' + (detail ? '：' + detail : '') + '）';
}

function samePropViews(a?: PropReconstructionViews, b?: PropReconstructionViews): boolean {
  if (!a || !b) return a === b;
  if ('sheet' in a && 'sheet' in b) return a.sheet === b.sheet;
  if ('front' in a && 'front' in b) return a.front === b.front && a.left === b.left && a.back === b.back;
  return false;
}

function summarizeText(raw: string, limit: number, fallback: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return Array.from(clean).slice(0, limit).join('');
}

async function importLocalImage(file: File, signal: AbortSignal, isProp = false): Promise<ImageAsset> {
  const limit = isProp ? 24 : 64;
  if (!file.size || file.size > limit * 1024 * 1024) throw new Error(`请选择不超过 ${limit} MiB 的非空图片`);
  const response = await fetch('/media/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      ...(isProp ? { 'x-vmaker-kind': 'prop-reference' } : {}),
    },
    body: file,
    signal,
  });
  const result = await response.json();
  if (!response.ok || !result?.image?.id) throw new Error(result?.error || '图片导入失败');
  return result.image as ImageAsset;
}

function Swatch({ color }: { color: string }) {
  return <i className="assetColor" aria-hidden="true" style={{ background: color }} />;
}

function AssetArt({ asset }: { asset: LibraryAsset }) {
  const photo = asset.model !== 'pose' && isBuiltin(asset.id);
  const isProp = asset.kind === 'character' && asset.assetRole === 'prop';
  const propViews = isProp && asset.kind === 'character' ? asset.propReconstruction?.views : undefined;
  const propImage = propViews ? ('sheet' in propViews ? propViews.sheet : propViews.front) : undefined;
  if (isProp && propImage) return <div className="assetArt characterArt">
    <img src={'/media/' + propImage + '.jpg'} alt={asset.name + '道具参考图'} loading="lazy" />
  </div>;
  if (asset.kind === 'character' && asset.design && !isProp) return <div className="assetArt characterArt">
    <img src={'/media/' + asset.design.sheet + '.jpg'} alt={asset.name + '设计图'} loading="lazy" />
  </div>;
  if (asset.kind === 'character' && asset.portrait) return <div className="assetArt characterArt">
    <img src={'/media/' + asset.portrait.id + '.jpg'} alt={asset.name + (isProp ? '道具参考图' : '定妆图')} loading="lazy" />
  </div>;
  if (asset.kind === 'scene' && asset.image) return <div className="assetArt">
    <img src={'/media/' + asset.image.id + '.jpg'} alt={asset.name + '场景图'} loading="lazy" />
  </div>;
  return <div className="assetArt" aria-hidden="true" style={{ color: asset.color }}>
    <svg viewBox="0 0 100 72">
      {asset.kind === 'character' && !isProp && <><circle cx="50" cy="23" r="14" /><path d="M22 64a28 22 0 0 1 56 0Z" /></>}
      {isProp && <><rect x="22" y="22" width="56" height="42" rx="5" /><path d="M22 35h56M50 22v42" fill="none" strokeWidth="5" /></>}
      {asset.kind === 'scene' && <><circle cx="74" cy="18" r="8"/><path d="m6 62 32-46 19 28 11-12 26 30Z"/></>}
      {asset.kind === 'action' && <path d="M12 36h76M65 13l23 23-23 23M18 20h22M18 52h22" fill="none" strokeWidth="6"/>}
    </svg>
    {photo && <img src={`/library/${asset.model}.jpg`} alt="" width="320" height="180"
      onError={event => { event.currentTarget.hidden = true; }} />}
  </div>;
}

type PreviewPage = 'preview' | 'report' | 'repair';
type Task = { mode: 'new'; kind: Kind; prop?: boolean } | { mode: 'edit' | 'copy' | 'delete'; asset: LibraryAsset; initialPage?: PreviewPage };
type CharacterMode = 'portrait' | 'design3d' | 'quick';
type SceneMode = 'visual' | 'stage';

function AssetForm({ task, revision, projectId, defaultSeries, updated, close }: {
  task: Task; revision: number; projectId?: string; defaultSeries?: string;
  updated: (library: Library, message: string) => void; close: () => void;
}) {
  const ref = useNativeDialog(close);
  const uid = useId();
  const source = task.mode === 'new' ? undefined : task.asset;
  const kind = task.mode === 'new' ? task.kind : task.asset.kind;
  const newProp = task.mode === 'new' && task.kind === 'character' && task.prop === true;
  const isProp = kind === 'character' && (source?.kind === 'character' ? source.assetRole === 'prop' : newProp);
  const assetRole = source?.kind === 'character' ? source.assetRole : (newProp ? 'prop' : undefined);
  const noun = isProp ? '道具' : labels[kind];
  const sourcePropRecon = source?.kind === 'character' && source.assetRole === 'prop' ? source.propReconstruction : undefined;
  const [id] = useState(() => task.mode === 'edit' || task.mode === 'delete' ? task.asset.id : crypto.randomUUID());
  const [model, setModel] = useState<LibraryAsset['model']>(source?.model ?? models[kind][0]);
  const [color, setColor] = useState(source?.color ?? builtinAssets.find(a => a.kind === kind)!.color);
  const [name, setName] = useState(task.mode === 'copy'
    ? Array.from(task.asset.name).slice(0, assetLimits.name - 2).join('') + '副本' : source?.name ?? '');
  const [series, setSeries] = useState(source?.series ?? (task.mode === 'new' ? defaultSeries ?? '' : ''));
  const [description, describe] = useState(source?.description ?? '');
  const [voice, setVoice] = useState(source?.kind === 'character' ? source.voice ?? '' : '');
  const [speed, setSpeed] = useState(source?.kind === 'character' && source.speed !== undefined ? String(source.speed) : '1');
  const [heightM, setHeightM] = useState(() => {
    if (source?.kind === 'character' && source.heightM !== undefined) return String(source.heightM);
    return isProp ? '1' : '';
  });
  const [detail, setDetail] = useState<DetailLevel | undefined>(source && 'detail' in source ? source.detail : undefined);
  const [propHeightTouched, setPropHeightTouched] = useState(false);
  const initialImage: AssetImage | undefined = source?.kind === 'scene'
    ? source.image
    : source?.kind === 'character' ? source.portrait : undefined;
  const [visualImage, setVisualImage] = useState<AssetImage | undefined>(initialImage);
  const [visualFileName, setVisualFileName] = useState('');
  const [draftSpec, setDraftSpec] = useState<ModelSpec | undefined>();
  const [draftImageId, setDraftImageId] = useState<string | undefined>();
  const [modelSrc, setModelSrc] = useState<string | undefined>(
    source?.kind === 'scene' ? source.modelSrc : source?.kind === 'character' ? source.modelSrc : undefined,
  );
  const [modelEngine, setModelEngine] = useState<Model3dEngine>(kind === 'scene' ? 'threejs' : 'character-rig');
  const [tripoConfigured, setTripoConfigured] = useState(false);
  const [tripoChecking, setTripoChecking] = useState(false);
  const [tripoRegion, setTripoRegion] = useState<'cn' | 'ov'>('ov');
  const [aiImage, setAiImage] = useState<AiImageCheck>({ status: 'idle' });
  const aiAbort = useRef<AbortController | null>(null);
  const [brief, setBrief] = useState(initialImage?.brief ?? (source?.description ?? ''));
  const [imageBusy, setImageBusy] = useState('');
  const [propSheetId, setPropSheetId] = useState(() => {
    const views = sourcePropRecon?.views;
    return views && 'sheet' in views && source?.kind === 'character' && source.portrait?.id === views.sheet ? views.sheet : '';
  });
  const [manualSheet, setManualSheet] = useState(false);
  const [structureSheetId, setStructureSheetId] = useState('');
  const [propViews, setPropViews] = useState<PropReconstructionViews | undefined>(() => sourcePropRecon?.views);
  const propViewsRef = useRef<PropReconstructionViews | undefined>(sourcePropRecon?.views);
  const [propResult, setPropResult] = useState<PropReconstructionResult | undefined>(() => {
    const result = sourcePropRecon?.result;
    if (!result || source?.kind !== 'character' || result.src !== source.modelSrc) return undefined;
    const initialDetail = source && 'detail' in source ? source.detail : undefined;
    return sourcePropRecon?.detail === (initialDetail ?? 'medium') ? result : undefined;
  });
  const [propReconBusy, setPropReconBusy] = useState(false);
  const [densityEnabled, setDensityEnabled] = useState(() =>
    source?.kind === 'character' && source.assetRole === 'prop' && !!source.densitySelection);
  const [densitySelection, setDensitySelection] = useState<DensityDesignSelection>(() =>
    pickDensitySelection(source?.kind === 'character' && source.assetRole === 'prop' ? source.densitySelection : undefined));
  const [densityProfile, setDensityProfile] = useState<DensityProfile | undefined>();
  const imageAbort = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'conflict' | 'review'; message: string }>();
  const [original, setOriginal] = useState(source);
  const initialDesign = original?.kind === 'character' && original.assetRole !== 'prop' ? original.design : undefined;
  const [charMode, setCharMode] = useState<CharacterMode>(() => {
    if (kind !== 'character') return 'quick';
    if (isProp) return 'portrait';
    if (source?.kind === 'character' && source.design) return 'design3d';
    if (source?.kind === 'character' && source.portrait) return 'portrait';
    return task.mode === 'new' ? 'portrait' : 'quick';
  });
  const [localSheet, setLocalSheet] = useState(false);
  const [sceneMode, setSceneMode] = useState<SceneMode>(() => {
    if (kind !== 'scene') return 'stage';
    // 新建场景先只保存名称与描述，参考图与 3D 重建放到下一层。
    if (task.mode === 'new') return 'stage';
    if (source?.kind === 'scene' && !source.image && task.mode === 'edit') return 'stage';
    return 'visual';
  });
  const [confirmAction, setConfirmAction] = useState<null | { kind: 'build'; engine: Model3dEngine } | { kind: 'generate'; mode: 'single' | 'allinone' | 'structure' }>(null);
  const [request, pending] = useState<AbortController>();
  const conflict = feedback?.kind === 'conflict';
  const deleting = task.mode === 'delete';
  const designing3d = !deleting && kind === 'character' && !isProp && charMode === 'design3d';
  const visualScene = !deleting && kind === 'scene' && sceneMode === 'visual';
  const visualChar = !deleting && kind === 'character' && charMode === 'portrait';
  const visualMode = visualScene || visualChar;
  const newCharacter = task.mode === 'new' && kind === 'character' && !newProp;
  const newScene = task.mode === 'new' && kind === 'scene';
  const compactNew = newCharacter || newScene;
  const placeholder = noun + ' ' + id.slice(0, 6);
  const title = { new: '新建', edit: '编辑', copy: '复制', delete: '删除' }[task.mode] + noun;
  const existingKnownSheet = !!visualImage
    && (propSheetId === visualImage.id || (!!propViews && 'sheet' in propViews && propViews.sheet === visualImage.id));

  function changeDensitySelection(next: DensityDesignSelection) {
    const comboChanged = next.style !== densitySelection.style
      || next.shell !== densitySelection.shell
      || next.form !== densitySelection.form;
    setDensitySelection(next);
    // 仅光泽/分色变化不使已查询的建议失效；三键变化立即清掉过期建议并等待重新查询。
    if (comboChanged) setDensityProfile(undefined);
  }

  function changeDensityEnabled(next: boolean) {
    setDensityEnabled(next);
  }

  function changePropResult(next?: PropReconstructionResult) {
    setPropResult(next);
  }

  function changePropViews(next?: PropReconstructionViews) {
    if (samePropViews(propViewsRef.current, next)) return;
    propViewsRef.current = next;
    setPropViews(next);
    changePropResult(undefined);
  }

  function changePropDetail(next: DetailLevel) {
    if (next === detail) return;
    setDetail(next);
    changePropResult(undefined);
  }

  function changePropHeight(next: string) {
    if (next === heightM) return;
    setHeightM(next);
    changePropResult(undefined);
  }

  // 本地参考图默认不自动当作结构设计稿；只有用户明确点击「用作结构设计稿」才确认并记录为 sheet 来源。
  function confirmLocalSheet() {
    if (!visualImage || existingKnownSheet || busy || conflict || !!imageBusy || propReconBusy) return;
    setPropSheetId(visualImage.id);
    setManualSheet(true);
    changePropViews({ sheet: visualImage.id });
    setFeedback({ kind: 'review', message: '已确认将当前参考图用作结构设计稿；结构稿建模会校验 30 格格式，失败不会改动原资产。' });
  }

  function revokeLocalSheet() {
    if (!manualSheet || busy || conflict || !!imageBusy || propReconBusy) return;
    setPropSheetId('');
    setManualSheet(false);
    changePropViews(undefined);
    setFeedback(undefined);
  }

  useEffect(() => () => { imageAbort.current?.abort(); aiAbort.current?.abort(); }, []);
  useEffect(() => {
    if (!visualMode) return;
    const c = new AbortController();
    setTripoChecking(true);
    rpc<{ configured?: boolean; region?: 'cn' | 'ov' }>('tripo.status', {}, { signal: c.signal })
      .then((res) => {
        if (c.signal.aborted) return;
        const ok = Boolean(res?.configured);
        setTripoConfigured(ok);
        if (res?.region === 'cn' || res?.region === 'ov') setTripoRegion(res.region);
        if (kind === 'scene') setModelEngine('threejs');
      })
      .catch(() => {
        if (!c.signal.aborted && kind === 'scene') setModelEngine('threejs');
      })
      .finally(() => {
        if (!c.signal.aborted) setTripoChecking(false);
      });
    return () => c.abort();
  }, [visualMode, kind]);

  async function refreshAiImage() {
    if (imageBusy || busy) return;
    aiAbort.current?.abort();
    const controller = new AbortController();
    aiAbort.current = controller;
    setAiImage({ status: 'loading' });
    try {
      const raw = await rpc<unknown>('media.ai.status', {}, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setAiImage(checkAiImage(raw));
    } catch (err) {
      if (!controller.signal.aborted) setAiImage({ status: 'error', error: errorText(err) });
    } finally {
      if (aiAbort.current === controller) aiAbort.current = null;
    }
  }

  // 已保存人物的普通照片路径：进入定妆图页就读取 media.ai.status，不把检查混进新建人物第一步。
  useEffect(() => {
    if (!visualMode || kind !== 'character' || isProp || newCharacter || !!initialDesign || deleting) return;
    void refreshAiImage();
    return () => aiAbort.current?.abort();
  }, [visualMode, kind, isProp, newCharacter, initialDesign, deleting]);

  const pathOptions = { tripoConfigured, tripoChecking, aiImage };
  const characterPlans = kind === 'character' ? characterBuildPaths(pathOptions) : [];
  const aiSummary = aiImageSummary(aiImage);

  async function generateSceneAllInOne() {
    if (busy || imageBusy || conflict || kind !== 'scene') return;
    const cleanBrief = brief.trim();
    if (!cleanBrief && !draftImageId) {
      setFeedback({ kind: 'error', message: '请先填写场景设定描述，或先导出 Three.js 三视图草稿。' });
      return;
    }
    const controller = new AbortController();
    imageAbort.current = controller;
    setImageBusy('正在生成 2×3 场景 All-in-One 总设计图（三视图 + 不同状态 + 细节）…');
    setFeedback(undefined);
    try {
      const res = await rpc<{ sheet: string; model: string }>('scene.design.one', {
        description: Array.from(cleanBrief).slice(0, 500).join(''),
        ...(draftImageId ? { draftImageId } : {}),
        ...(projectId ? { projectId } : {}),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setVisualImage({
        id: res.sheet,
        ...(cleanBrief ? { brief: Array.from(cleanBrief).slice(0, 500).join('') } : {}),
        model: res.model,
      });
      if (!description.trim()) {
        describe(summarizeText(cleanBrief, assetLimits.scene, name.trim() || '场景总设计图'));
      }
      setFeedback({
        kind: 'review',
        message: 'All-in-One 场景总设计图已生成，可直接点击右侧「重现 3D 场景」用 Three.js 管线导出 GLB。',
      });
    } catch (err) {
      if (!controller.signal.aborted) setFeedback({ kind: 'error', message: errorText(err) });
    } finally {
      if (imageAbort.current === controller) imageAbort.current = null;
      setImageBusy('');
    }
  }

  async function build3dFromVisual(engine: Model3dEngine = modelEngine) {
    if (busy || imageBusy || conflict || !visualImage) return;
    if (isProp && densityEnabled && !densityProfile) {
      setFeedback({ kind: 'error', message: '风格-材质-体形选型建议尚未就绪，已阻止不带选型建模；请等待查询完成、重试或取消勾选。' });
      return;
    }
    const buildEngine: Model3dEngine = isProp ? 'code' : engine;
    const controller = new AbortController();
    imageAbort.current = controller;
    setFeedback(undefined);
    try {
      if (kind === 'character' && buildEngine === 'character-rig') {
        // 生成设定图会真实调用一次生图服务：执行前必须重新读取 media.ai.status 的 image 字段。
        setImageBusy('正在读取生图服务状态（media.ai.status）…');
        let raw: unknown;
        try {
          raw = await rpc<unknown>('media.ai.status', {}, { signal: controller.signal });
        } catch (err) {
          if (!controller.signal.aborted) {
            const state: AiImageCheck = { status: 'error', error: errorText(err) };
            setAiImage(state);
            setFeedback({ kind: 'error', message: aiImageSummary(state).text });
          }
          return;
        }
        if (controller.signal.aborted) return;
        const state = checkAiImage(raw);
        setAiImage(state);
        if (state.status !== 'ready') {
          setFeedback({ kind: 'error', message: '已阻止「生成设定图 + 本机拟合」：' + state.reason });
          return;
        }
      }
      if (kind === 'character' && buildEngine === 'tripo' && !tripoConfigured) {
        setFeedback({ kind: 'error', message: '尚未配置 Tripo API Key，已阻止云端图生 3D。请改用已授权的路径。' });
        return;
      }
      setImageBusy(`正在由当前图片制作 3D ${noun}建模…`);
      const built = await buildModelFromImage({
        kind: kind === 'scene' ? 'scene' : 'character',
        name: name.trim() || noun,
        imageId: visualImage.id,
        brief: brief.trim() || description.trim() || name.trim() || noun,
        engine: buildEngine,
        spec: draftSpec,
        color,
        region: tripoRegion,
        detail: detail ?? 'medium',
        subject: isProp ? 'prop' : kind === 'scene' ? 'scene' : 'person',
        projectId: projectId ?? crypto.randomUUID(),
        signal: controller.signal,
        onProgress: (txt) => setImageBusy(txt),
      });
      if (controller.signal.aborted) return;
      if (built.modelSrc) {
        if (isProp) changePropResult(undefined);
        setModelSrc(built.modelSrc);
      }
      setFeedback({
        kind: 'review',
        message: `3D ${noun}模型「${built.modelName}」已存入 3D 模型库，点击「保存${noun}」即可完成绑定。`,
      });
    } catch (err) {
      if (!controller.signal.aborted) setFeedback({ kind: 'error', message: errorText(err) });
    } finally {
      if (imageAbort.current === controller) imageAbort.current = null;
      setImageBusy('');
    }
  }

  function requestCharacterPath(id: CharacterPathId) {
    if (busy || conflict || !!imageBusy) return;
    setFeedback(undefined);
    if (id === 'import-sheet') {
      setConfirmAction(null);
      setLocalSheet(true);
      setCharMode('design3d');
      return;
    }
    const plan = characterPlans.find(entry => entry.id === id);
    if (!plan?.canRun) {
      setFeedback({ kind: 'error', message: plan?.blockReason || '该路径当前不可用。' });
      return;
    }
    setConfirmAction({ kind: 'build', engine: id });
  }

  function requestSceneBuild() {
    if (busy || conflict || !!imageBusy) return;
    setFeedback(undefined);
    if (modelEngine === 'threejs') {
      void build3dFromVisual('threejs');
      return;
    }
    if (modelEngine === 'tripo' && !tripoConfigured) {
      setFeedback({ kind: 'error', message: '尚未配置 Tripo API Key，已阻止云端图生 3D。' });
      return;
    }
    setConfirmAction({ kind: 'build', engine: modelEngine });
  }

  function requestPropBuild() {
    if (busy || conflict || !!imageBusy || propReconBusy) return;
    if (densityEnabled && !densityProfile) {
      setFeedback({ kind: 'error', message: '风格-材质-体形选型建议尚未就绪，请展开选型区等待查询完成或重试，也可取消勾选后再建模。' });
      return;
    }
    setFeedback(undefined);
    setConfirmAction({ kind: 'build', engine: 'code' });
  }

  function runConfirmed() {
    const action = confirmAction;
    if (!action) return;
    setConfirmAction(null);
    if (action.kind === 'generate') {
      if (action.mode === 'allinone') void generateSceneAllInOne();
      else if (action.mode === 'structure') void generateStructureSheet();
      else void generateVisual();
      return;
    }
    void build3dFromVisual(action.engine);
  }

  async function generateVisual() {
    if (busy || imageBusy || conflict || isProp) return;
    const cleanBrief = brief.trim();
    if (!cleanBrief) {
      setFeedback({ kind: 'error', message: `请先填写${labels[kind]}设定描述，再调用生图模型。` });
      return;
    }
    const prompt = kind === 'scene'
      ? `宽屏 16:9 影视场景概念设定图，纯场景空镜无人物、无文字水印：${cleanBrief}`
      : `宽屏 16:9 影视角色定妆照，人物居中清晰、正面半身至全身、光影自然、无文字水印：${cleanBrief}`;
    const controller = new AbortController();
    imageAbort.current = controller;
    setImageBusy(`正在调用已选生图服务生成${noun}图…`);
    setFeedback(undefined);
    try {
      const asset = await rpc<ImageAsset>('media.image.generate', {
        prompt: Array.from(prompt).slice(0, 1500).join(''),
        ...(projectId ? usageContext(projectId) : {}),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setVisualImage({ id: asset.id, brief: Array.from(cleanBrief).slice(0, 500).join(''), model: asset.model });
      if (!description.trim()) {
        describe(summarizeText(cleanBrief, assetLimits[kind], name.trim() || noun));
      }
      setFeedback({ kind: 'review', message: `${noun}图已生成，核对无误后点击「保存${noun}」。` });
    } catch (err) {
      if (!controller.signal.aborted) {
        setFeedback({ kind: 'error', message: errorText(err) });
      }
    } finally {
      if (imageAbort.current === controller) imageAbort.current = null;
      setImageBusy('');
    }
  }

  /** H3 Image 单次调用生成 5120×3328 横版 30 格结构设计稿；成功自动作为道具结构设计稿来源，失败保留现有参考图。 */
  async function generateStructureSheet() {
    if (!isProp || busy || imageBusy || conflict || propReconBusy) return;
    const cleanBrief = brief.trim();
    if (!cleanBrief) {
      setFeedback({ kind: 'error', message: '请先填写道具外观与材质描述，再调用 H3 Image 生成结构设计稿。' });
      return;
    }
    if (densityEnabled && !densityProfile) {
      setFeedback({ kind: 'error', message: '风格-材质-体形选型建议尚未就绪，请展开选型区等待查询完成或重试，也可取消勾选后再生成。' });
      return;
    }
    const heightNote = heightM.trim() ? `高度 ${heightM.trim()} 米` : undefined;
    const basePrompt = heightNote
      ? propStructureSheetPrompt(cleanBrief, undefined, heightNote)
      : propStructureSheetPrompt(cleanBrief);
    const prompt = densityEnabled && densityProfile
      ? propStructureSheetPrompt(cleanBrief, densityProfile.prompt, heightNote)
      : basePrompt;
    const controller = new AbortController();
    imageAbort.current = controller;
    setImageBusy('正在调用 H3 Image 生成 30 格结构设计稿（仅 1 次，可停止）…');
    setFeedback(undefined);
    try {
      const asset = await rpc<ImageAsset>('media.image.generate', {
        prompt: Array.from(prompt).slice(0, PROP_VIEW_SHEET_MAX_CHARS).join(''),
        purpose: PROP_STRUCTURE_SHEET_PURPOSE,
        ...(projectId ? usageContext(projectId) : {}),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setVisualImage({ id: asset.id, brief: Array.from(cleanBrief).slice(0, 500).join(''), model: asset.model });
      setPropSheetId(asset.id);
      setStructureSheetId(asset.id);
      setManualSheet(false);
      if (!description.trim()) {
        describe(summarizeText(cleanBrief, assetLimits[kind], name.trim() || noun));
      }
      setFeedback({ kind: 'review', message: '已调用 H3 Image 1 次生成 30 格结构设计稿，并自动设为道具结构设计稿来源；下一步：先下载原图核对，再依次点击「结构稿建模」→「机械装配求解」→「从设计稿建模」。' });
    } catch (err) {
      if (!controller.signal.aborted) {
        setFeedback({ kind: 'error', message: errorText(err) });
      }
    } finally {
      if (imageAbort.current === controller) imageAbort.current = null;
      setImageBusy('');
    }
  }

  async function uploadVisual(file: File) {
    if (busy || imageBusy || conflict) return;
    const controller = new AbortController();
    imageAbort.current = controller;
    setImageBusy(`正在本机导入${noun}图…`);
    setFeedback(undefined);
    try {
      const asset = await importLocalImage(file, controller.signal, isProp);
      if (controller.signal.aborted) return;
      const cleanBrief = brief.trim();
      setVisualImage({
        id: asset.id,
        ...(cleanBrief ? { brief: Array.from(cleanBrief).slice(0, 500).join('') } : {}),
        model: 'local',
      });
      setVisualFileName(file.name);
      if (isProp) { setPropSheetId(''); setManualSheet(false); setStructureSheetId(''); }
      // 名称默认取上传文件名（可继续修改），描述留空时由服务端/保存时兜底。
      if (!name.trim()) {
        const stem = file.name.replace(/\.[^.]+$/, '').trim();
        if (stem) setName(Array.from(stem).slice(0, assetLimits.name).join(''));
      }
      if (!description.trim()) {
        describe(summarizeText(cleanBrief || file.name.replace(/\.[^.]+$/, ''), assetLimits[kind], noun + '图'));
      }
      setFeedback({ kind: 'review', message: `已导入本地${noun}图，核对名称后点击「保存${noun}」。` });
    } catch (err) {
      if (!controller.signal.aborted) setFeedback({ kind: 'error', message: errorText(err) });
    } finally {
      if (imageAbort.current === controller) imageAbort.current = null;
      setImageBusy('');
    }
  }

  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      const latest = LibrarySchema.parse(await rpc('library.list.all', {}));
      const current = latest.assets.find(asset => asset.id === id);
      const existing = deleting || task.mode === 'edit';
      if (existing && !current) {
        updated(latest, '此素材已被其他窗口删除，操作已取消。');
        ref.current?.close();
        return;
      }
      if (current && (!existing || current.kind !== kind)) {
        updated(latest, '素材编号已被占用，请重新选择或新建。');
        ref.current?.close();
        return;
      }
      const propChanged = original?.kind === 'character' && current?.kind === 'character'
        && (original.assetRole === 'prop' || current.assetRole === 'prop')
        && (original.assetRole !== current.assetRole || original.detail !== current.detail
          || original.modelSrc !== current.modelSrc || original.heightM !== current.heightM
          || !sameDensitySelection(original.densitySelection, current.densitySelection));
      const changed = current && (propChanged || !sameAsset(original, current));
      if (changed) {
        setOriginal(current);
        setModel(current.model);
        setName(current.name);
        setSeries(current.series ?? '');
        describe(current.description);
        setColor(current.color);
        if (current.kind === 'character') {
          const isCurrentProp = current.assetRole === 'prop';
          setVoice(current.voice ?? '');
          setSpeed(current.speed !== undefined ? String(current.speed) : '1');
          setHeightM(current.heightM !== undefined ? String(current.heightM) : isCurrentProp ? '1' : '');
          setDetail(current.detail);
          setVisualImage(current.portrait);
          const recon = isCurrentProp ? current.propReconstruction : undefined;
          const sheetId = recon && 'sheet' in recon.views && current.portrait?.id === recon.views.sheet ? recon.views.sheet : '';
          setPropSheetId(sheetId);
          setManualSheet(false);
          setPropViews(recon?.views);
          propViewsRef.current = recon?.views;
          const keptResult = recon?.result && recon.result.src === current.modelSrc
            && recon.detail === (current.detail ?? 'medium') ? recon.result : undefined;
          setPropResult(keptResult);
          setBrief(current.portrait?.brief ?? current.description);
          const restoredDensity = isCurrentProp ? current.densitySelection : undefined;
          const nextDensitySelection = pickDensitySelection(restoredDensity);
          const densityUnchanged = densityEnabled === !!restoredDensity
            && sameDensitySelection(densitySelection, nextDensitySelection);
          if (!densityUnchanged) {
            setDensityEnabled(!!restoredDensity);
            setDensitySelection(nextDensitySelection);
            setDensityProfile(undefined);
          }
        } else if (current.kind === 'scene') {
          setDetail(current.detail);
          setVisualImage(current.image);
          setBrief(current.image?.brief ?? current.description);
        }
      }
      const message = changed ? '已载入该素材的最新版本，请核对内容后重新确认。' : '素材库已刷新，请重新确认。';
      updated(latest, message);
      setFeedback({ kind: 'review', message });
    } catch (err) {
      setFeedback({ kind: 'conflict', message: '刷新失败，' + errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function submit(design?: CharacterDesign) {
    if (busy || conflict || request || imageBusy || propReconBusy) return;
    setFeedback(undefined);
    setBusy(true);
    try {
      const cleanSeries = series.trim();
      const cleanVoice = voice.trim();
      const parsedSpeed = Number(speed);
      if (kind === 'character' && cleanVoice && (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.5 || parsedSpeed > 2)) {
        setFeedback({ kind: 'error', message: '默认语速需在 0.5 到 2 之间' });
        return;
      }
      const cleanHeight = heightM.trim();
      const parsedHeight = cleanHeight ? Number(cleanHeight) : undefined;
      if (isProp && !cleanHeight) {
        setPropHeightTouched(true);
        setFeedback({ kind: 'error', message: '请填写道具高度（0.05 到 5 米）' });
        return;
      }
      if (kind === 'character' && cleanHeight && (!Number.isFinite(parsedHeight) || parsedHeight! < 0.05 || parsedHeight! > 5)) {
        if (isProp) setPropHeightTouched(true);
        setFeedback({ kind: 'error', message: '高度需在 0.05 到 5 米之间' });
        return;
      }
      if (isProp && !deleting) {
        const cleanName = name.trim();
        if (!cleanName || Array.from(cleanName).length > assetLimits.name) {
          setFeedback({ kind: 'error', message: '请填写道具名称（1 到 14 字）' });
          return;
        }
        if (!description.trim() && !visualMode) {
          setFeedback({ kind: 'error', message: '请填写道具简短描述（1 到 46 字）' });
          return;
        }
      }
      const cleanBrief = brief.trim();
      const effectiveDetail: DetailLevel = detail ?? 'medium';
      const extraFields = {
        ...(detail ? { detail } : {}),
        ...(kind === 'character' && assetRole ? { assetRole } : {}),
        ...(kind === 'character' && parsedHeight !== undefined ? { heightM: parsedHeight } : {}),
      };
      let normalizedImage: AssetImage | undefined = visualImage
        ? {
          id: visualImage.id,
          ...(cleanBrief ? { brief: Array.from(cleanBrief).slice(0, 500).join('') } : {}),
          ...(visualImage.model ? { model: visualImage.model } : {}),
        }
        : undefined;
      let propReconstruction: CharacterAsset['propReconstruction'];
      if (isProp && !deleting && propViews) {
        const validViews = 'sheet' in propViews
          ? !!visualImage && visualImage.id === propViews.sheet
          : /^[a-f0-9]{64}$/.test(propViews.front) && /^[a-f0-9]{64}$/.test(propViews.left) && /^[a-f0-9]{64}$/.test(propViews.back);
        if (validViews) {
          const validResult = propResult && propResult.src === modelSrc ? propResult : undefined;
          propReconstruction = {
            views: propViews,
            detail: effectiveDetail,
            ...(validResult ? { result: validResult } : {}),
          };
          if ('front' in propViews) {
            const frontId = propViews.front;
            if (!normalizedImage || normalizedImage.id !== frontId) {
              normalizedImage = {
                id: frontId,
                model: 'local',
                ...(cleanBrief ? { brief: Array.from(cleanBrief).slice(0, 500).join('') } : {}),
              };
            }
          }
        }
      }
      const finalDesc = design
        ? (description.trim() || shortDescription(design))
        : visualMode
          ? (description.trim() || summarizeText(cleanBrief, assetLimits[kind], name.trim() || labels[kind]))
          : description;
      const payload = design ? {
        id, kind, name: name.trim() || placeholder, design, model, color,
        description: finalDesc,
        ...extraFields,
        ...(cleanSeries ? { series: cleanSeries } : {}),
        ...(normalizedImage ? { portrait: normalizedImage } : {}),
        ...(modelSrc ? { modelSrc } : {}),
        ...(cleanVoice ? { voice: cleanVoice, speed: parsedSpeed } : {}),
      } : kind === 'scene' ? {
        id, kind, name, description: finalDesc, model, color,
        ...extraFields,
        ...(cleanSeries ? { series: cleanSeries } : {}),
        ...(normalizedImage ? { image: normalizedImage } : {}),
        ...(modelSrc ? { modelSrc } : {}),
      } : kind === 'character' ? {
        id, kind, name, description: finalDesc, model, color,
        ...extraFields,
        ...(cleanSeries ? { series: cleanSeries } : {}),
        ...(normalizedImage ? { portrait: normalizedImage } : {}),
        ...(modelSrc ? { modelSrc } : {}),
        ...(isProp && propReconstruction ? { propReconstruction } : {}),
        ...(isProp && densityEnabled ? { densitySelection: pickDensitySelection(densitySelection) } : {}),
        ...(cleanVoice ? { voice: cleanVoice, speed: parsedSpeed } : {}),
      } : {
        id, kind, name, description: finalDesc, model, color,
        ...(cleanSeries ? { series: cleanSeries } : {}),
      };
      const checked = LibraryAssetSchema.safeParse(payload);
      if (!checked.success) return setFeedback({ kind: 'error', message: checked.error.issues[0].message });
      const result = deleting ? await rpc('library.delete.one', { id, revision })
        : await rpc('library.save.one', { asset: checked.data, revision });
      const message = design && !design.src ? '的设计图，可从人物卡继续建模。' : '';
      updated(LibrarySchema.parse(result), `已${deleting ? '删除' : '保存'}「${checked.data.name}」` + message);
      ref.current?.close();
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'CONFLICT') {
        const warning = task.mode === 'edit' ? '若此素材有改动，刷新将用最新版替换当前草稿。' : '';
        setFeedback({ kind: 'conflict', message: '其他窗口已更新素材库，请刷新后重新确认。' + warning });
      } else {
        setFeedback({ kind: 'error', message: errorText(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  const voiceFields = kind === 'character' && !isProp && (
    <div className="assetVoiceRow">
      <label htmlFor={uid + 'voice'}>默认配音音色（选填）
        <input id={uid + 'voice'} name="voice" type="text" list={uid + 'voiceList'} value={voice}
          maxLength={100} placeholder="如 female-shaonv 或本地音色"
          onChange={e => setVoice(e.target.value)} />
        <datalist id={uid + 'voiceList'}>
          {COMMON_VOICES.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
        </datalist>
      </label>
      <label htmlFor={uid + 'speed'}>默认语速
        <input id={uid + 'speed'} name="speed" type="number" min="0.5" max="2" step="0.1" value={speed}
          onChange={e => setSpeed(e.target.value)} />
      </label>
    </div>
  );

  const detailField = (
    <label htmlFor={uid + 'detail'}>3D 精细度
      <select id={uid + 'detail'} name="detail" value={detail ?? 'medium'}
        onChange={e => isProp ? changePropDetail(e.target.value as DetailLevel) : setDetail(e.target.value as DetailLevel)}>
        {detailLevels.map(level => <option key={level} value={level}>{detailLabels[level]}</option>)}
      </select>
    </label>
  );

  const propHeightNumber = Number(heightM.trim());
  const propHeightOk = heightM.trim() !== '' && Number.isFinite(propHeightNumber) && propHeightNumber >= 0.05 && propHeightNumber <= 5;
  const propSharedFields = isProp && !deleting && (
    <fieldset className="propSharedFields" disabled={busy || conflict || !!imageBusy || propReconBusy}>
      <legend>道具 3D 参数（结构稿建模与代码 3D 共用）</legend>
      <DensityDesignFields
        enabled={densityEnabled}
        selection={densitySelection}
        detail={detail ?? 'medium'}
        disabled={busy || conflict || !!imageBusy || propReconBusy}
        onEnabledChange={changeDensityEnabled}
        onSelectionChange={changeDensitySelection}
        onProfileChange={setDensityProfile}
      />
      {densityEnabled && !densityProfile && <p className="propSharedError" role="status">
        风格-材质-体形选型建议尚未就绪，暂不能建模或生成结构设计稿；可等待查询、重试或取消勾选。
      </p>}
      <div className="propSharedField">
        <div className="propSharedFieldHead">
          <label htmlFor={uid + 'propDetail'}>3D 精细度</label>
          <InfoHint label="网格精细度说明">控制输出网格细分程度：越高越贴近外形，但面数、耗时与文件越大；不改变朝向与比例。</InfoHint>
        </div>
        <select id={uid + 'propDetail'} name="reconDetail" value={detail ?? 'medium'}
          onChange={e => changePropDetail(e.target.value as DetailLevel)}>
          {detailLevels.map(level => <option key={level} value={level}>{detailLabels[level]}</option>)}
        </select>
      </div>
      <div className="propSharedField">
        <div className="propSharedFieldHead">
          <label htmlFor={uid + 'propHeight'}>高度（米）</label>
        </div>
        <input id={uid + 'propHeight'} name="reconHeight" type="number" min="0.05" max="5" step="0.01"
          value={heightM} placeholder="1" required
          aria-invalid={propHeightTouched && !propHeightOk}
          aria-describedby={uid + 'propHeightHint'}
          onBlur={() => setPropHeightTouched(true)}
          onChange={e => changePropHeight(e.target.value)} />
        <p id={uid + 'propHeightHint'} className={propHeightTouched && !propHeightOk ? 'propSharedError' : 'propSharedHint'}>
          {propHeightTouched && !propHeightOk ? '请输入 0.05–5 米之间的高度' : '范围 0.05–5 米'}
        </p>
      </div>
    </fieldset>
  );

  const seriesField = (
    <label htmlFor={uid + 'series'}>所属剧目（选填，便于按剧筛选）
      <input id={uid + 'series'} name="series" type="text" maxLength={40} value={series}
        placeholder="如：星河旅店" onChange={e => setSeries(e.target.value)} />
    </label>
  );

  const settings = <>
    {kind !== 'action' && <>
      <label htmlFor={uid + 'model'}>基础{noun}（3D 舞台用）</label>
      <select id={uid + 'model'} name="model" value={model}
        onChange={e => setModel(e.target.value as LibraryAsset['model'])}>
        {models[kind].map(m => <option value={m} key={m}>{modelName(m)}</option>)}
      </select>
    </>}
    {kind !== 'action' && !isProp && detailField}
    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      <label htmlFor={uid + 'text'}>{noun}简短描述（最多 {assetLimits[kind]} 字）</label>
      <InfoHint label={noun + '填写说明'} id={uid + 'hint'}>
        {designing3d ? '仅用于「角色与摄影」，不改变人物模型。' : isProp ? hints.prop : hints[kind]}
      </InfoHint>
    </div>
    <input id={uid + 'text'} name="description" value={description} required={!designing3d && !visualMode} maxLength={assetLimits[kind]}
      onChange={e => describe(e.target.value)} aria-describedby={uid + 'hint'}/>
    <div className="assetTone">
      <label htmlFor={uid + 'color'}>{kind === 'action' ? '标记色' : '主色'}</label>
      <input id={uid + 'color'} type="color" name="color" value={color} onChange={e => setColor(e.target.value)}/>
      <code>{color}</code>
    </div>
  </>;

  const response = <>
    {feedback && <p role={feedback.kind === 'review' ? 'status' : 'alert'}>{feedback.message}</p>}
    {conflict && <button type="button" className="primary" disabled={busy} onClick={() => void refresh()}>
      {busy ? '刷新中…' : '刷新素材库'}
    </button>}
  </>;

  const uploadVisualButton = (
    <label className="assetUploadBtn" htmlFor={uid + 'upload'}>
      <Icon name="plus" />{newCharacter ? '上传参考图' : '上传本地图'}
      <input id={uid + 'upload'} type="file" accept="image/jpeg,image/png,image/webp"
        disabled={busy || conflict || !!imageBusy}
        onChange={ev => {
          const file = ev.currentTarget.files?.[0];
          ev.currentTarget.value = '';
          if (file && !/^image\/(jpeg|png|webp)$/i.test(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) {
            setFeedback({ kind: 'error', message: '请选择 JPG / PNG / WebP 图片作为参考图（不超过 64 MiB）。' });
            return;
          }
          if (file) void uploadVisual(file);
        }} />
    </label>
  );
  const visualBriefField = (
    <label htmlFor={uid + 'brief'}>
      {isProp ? '道具外观与材质描述（最多 500 字）' : kind === 'scene' ? '场景设定描述（最多 500 字）' : '人物外貌与服饰描述（最多 500 字，选填）'}
      <textarea id={uid + 'brief'} name="brief" rows={3} maxLength={500} value={brief}
        placeholder={isProp
          ? '例如：黄铜复古舞台麦克风，圆形底座，细密金属网罩。'
          : kind === 'scene'
            ? '例如：暖光原木小舞台，暗色调柔和聚光灯，复古麦克风与木吉他。'
            : '例如：26 岁民谣吉他手，微卷黑发，深灰针织开衫，自然柔和光影。'}
        onChange={e => setBrief(e.target.value)} />
    </label>
  );
  const visualGenerateButtons = (
    <>
      {kind === 'scene' && (
        <button type="button" className="primary" disabled={busy || conflict || !!imageBusy}
          onClick={() => setConfirmAction({ kind: 'generate', mode: 'allinone' })}>
          <Icon name="spark" />生成 All-in-One 总图
        </button>
      )}
      {!isProp && (
        <button type="button" className={kind === 'scene' ? 'minor' : 'primary'} disabled={busy || conflict || !!imageBusy}
          onClick={() => setConfirmAction({ kind: 'generate', mode: 'single' })}>
          <Icon name="spark" />{kind === 'scene' ? '单张场景图' : '生图生成定妆照'}
        </button>
      )}
      {isProp && <>
        <button type="button" className="primary" disabled={busy || conflict || !!imageBusy || propReconBusy}
          title={PROP_STRUCTURE_SHEET_START_PROMPT}
          onClick={() => setConfirmAction({ kind: 'generate', mode: 'structure' })}>
          <Icon name="spark" />生成结构设计稿
        </button>
        <InfoHint label="生成结构设计稿说明">
          {PROP_STRUCTURE_SHEET_LAYOUT_COPY}
          单次调用 H3 Image 生成 1 张结构设计稿（可能消耗生图额度，可随时停止，失败保留现有参考图）：使用当前道具描述（最多 500 字完整保留）与高度，不附带其它图片；成功后自动设为结构设计稿来源并可下载原图；下一步依次点击「结构稿建模」→「机械装配求解」→「从设计稿建模」。
        </InfoHint>
      </>}
    </>
  );
  const confirmText = confirmAction?.kind === 'generate'
    ? confirmAction.mode === 'structure'
      ? (isProp ? PROP_STRUCTURE_SHEET_START_PROMPT : '')
      : generateConfirmText(kind, confirmAction.mode)
    : confirmAction?.kind === 'build'
      ? (isProp
        ? sceneBuildConfirm(confirmAction.engine)
        : kind === 'character'
          ? characterBuildConfirm(confirmAction.engine, pathOptions)
          : sceneBuildConfirm(confirmAction.engine))
      : '';
  const confirmPanel = confirmAction && confirmText ? (
    <div className="assetConfirm" role="group" aria-label="调用前确认">
      <p><strong>执行前确认</strong></p>
      <p>{confirmText}</p>
      <div className="assetVisualActions">
        <button type="button" className="primary" disabled={busy || conflict || !!imageBusy} onClick={runConfirmed}>确认并开始</button>
        <button type="button" disabled={busy} onClick={() => setConfirmAction(null)}>取消</button>
      </div>
    </div>
  ) : null;

  return <dialog className={'assetForm' + (designing3d || visualMode ? ' designForm' : '') + (isProp && !deleting ? ' propForm' : '')} ref={ref} aria-labelledby={uid}
    onCancel={event => {
      if (busy) event.preventDefault();
      request?.abort();
      imageAbort.current?.abort();
      aiAbort.current?.abort();
    }}>
    <header>
      <h1 id={uid}>{title}</h1>
      {!deleting && kind === 'character' && !isProp && (task.mode === 'new' || !initialDesign) && (
        <div className="characterModes" role="group" aria-label="人物创建方式">
          {(newCharacter
            ? ([['portrait', '参考图'], ['quick', '文字卡片']] as const)
            : ([['portrait', '定妆图'], ['design3d', '3D 人物建模'], ['quick', '文字卡片']] as const)
          ).map(([m, label]) => (
            <button key={m} type="button" aria-pressed={charMode === m}
              disabled={busy || conflict || !!request || !!imageBusy}
              onClick={() => { setCharMode(m); setLocalSheet(false); setFeedback(undefined); setConfirmAction(null); }}>{label}</button>
          ))}
        </div>
      )}
      {!deleting && isProp && (task.mode === 'new' || !initialDesign) && (
        <div className="characterModes" role="group" aria-label="道具编辑方式">
          {([['portrait', '道具参考图'], ['quick', '文字卡片']] as const).map(([m, label]) => (
            <button key={m} type="button" aria-pressed={charMode === m}
              disabled={busy || conflict || !!request || !!imageBusy}
              onClick={() => { setCharMode(m); setLocalSheet(false); setFeedback(undefined); setConfirmAction(null); }}>{label}</button>
          ))}
        </div>
      )}
      {!deleting && kind === 'scene' && (
        <div className="characterModes" role="group" aria-label="场景创建方式">
          {(newScene
            ? ([['stage', '仅场景资料'], ['visual', '添加参考图 / 3D']] as const)
            : ([['visual', '场景图 / 3D'], ['stage', '基础场景']] as const)
          ).map(([m, label]) => (
            <button key={m} type="button" aria-pressed={sceneMode === m}
              disabled={busy || conflict || !!imageBusy}
              onClick={() => { setSceneMode(m); setFeedback(undefined); setConfirmAction(null); }}>{label}</button>
          ))}
        </div>
      )}
    </header>
    {!deleting && kind === 'character' && !isProp && (charMode === 'design3d' || !!initialDesign) && <div hidden={!designing3d}>
      <CharacterDesigner key={JSON.stringify(initialDesign)} initial={initialDesign} title={uid} projectId={projectId}
        initialPage={task.mode === 'edit' ? task.initialPage : undefined} localImport={localSheet} pending={pending}
        generated={next => { describe(shortDescription(next)); setFeedback(undefined); }}
        disabled={busy || conflict} saving={busy} save={submit} close={() => ref.current?.close()}>
        <label htmlFor={uid + 'characterName'}>人物名称（选填）
          <input id={uid + 'characterName'} name="name" value={name} disabled={busy || conflict} maxLength={assetLimits.name}
            onChange={e => setName(e.target.value)} placeholder={placeholder} />
        </label>
        {seriesField}
        {voiceFields}
        {designing3d && <details>
          <summary>角色与摄影设定</summary>
          <fieldset disabled={busy || conflict || !!request}>
            <legend>分镜生成</legend>
            {settings}
          </fieldset>
        </details>}
        {response}
      </CharacterDesigner>
    </div>}
    {!designing3d && <form aria-labelledby={uid} onSubmit={event => { event.preventDefault(); void submit(); }}>
      {deleting ? <>
        <p>确定从本机素材库删除「{name}」？已选用它的镜头仍保留原设定。</p>
        <p><Swatch color={color} /> {description}</p>
      </> : visualMode ? <>
        <fieldset disabled={busy || conflict || !!imageBusy || propReconBusy} className={'assetVisualFields' + (isProp ? ' propVisualFields' : '')}>
          {confirmPanel}
          <div className="assetVisualCol">
            <label htmlFor={uid + 'name'}>{noun}名称
              <input id={uid + 'name'} name="name" value={name} required autoFocus maxLength={assetLimits.name}
                onChange={e => setName(e.target.value)} placeholder={isProp ? '如：复古麦克风' : kind === 'scene' ? '如：雨夜旅店门口' : '如：民谣主唱'} />
            </label>
            {newCharacter ? <>
              <div className="assetVisualActions">
                {uploadVisualButton}
                {visualImage && <button type="button" className="minor" disabled={busy || !!imageBusy}
                  onClick={() => { setVisualImage(undefined); setVisualFileName(''); setPropSheetId(''); setManualSheet(false); }}>移除参考图</button>}
                {imageBusy && <button type="button" className="minor" onClick={() => imageAbort.current?.abort()}>停止</button>}
              </div>
              {imageBusy && <p role="status">{imageBusy}</p>}
              <details className="assetMore">
                <summary>补充描述（可选）</summary>
                <div className="assetMoreBody">
                  {visualBriefField}
                  <p className="assetNote">新建人物先只保存名称与 2D 参考图；建模与付费生图不在此步骤，保存后可到人物卡的编辑页按路径选择并确认。</p>
                </div>
              </details>
              <details className="assetMore">
                <summary>
                  更多设定（分组 · 默认音色 · 3D 兼容）
                  {(series.trim() || (!isProp && voice.trim())) && <span className="assetMoreTag">{[series.trim(), !isProp ? voice.trim() : ''].filter(Boolean).join(' · ')}</span>}
                </summary>
                <div className="assetMoreBody">
                  {seriesField}
                  {voiceFields}
                  {settings}
                </div>
              </details>
            </> : <>
              {visualBriefField}
              <div className="assetVisualActions">
                {visualGenerateButtons}
                {uploadVisualButton}
                {imageBusy && <button type="button" className="minor" onClick={() => imageAbort.current?.abort()}>停止</button>}
              </div>
              {imageBusy && <p role="status">{imageBusy}</p>}
              <details className="assetMore">
                <summary>
                  更多设定（分组{kind === 'character' && !isProp ? ' · 默认音色' : ''} · 3D 兼容）
                  {(series.trim() || (!isProp && voice.trim())) && <span className="assetMoreTag">{[series.trim(), !isProp ? voice.trim() : ''].filter(Boolean).join(' · ')}</span>}
                </summary>
                <div className="assetMoreBody">
                  {seriesField}
                  {voiceFields}
                  {settings}
                </div>
              </details>
            </>}
          </div>
          <div className="assetVisualCol">
            {visualImage ? (
              <>
                <figure className="assetVisualPreview">
                  <img src={'/media/' + visualImage.id + '.jpg'} alt={(name || labels[kind]) + '预览'} />
                  <figcaption>
                    <span>{isProp
                      ? (existingKnownSheet ? '结构设计稿' : '道具参考图（未标记结构设计稿）')
                      : visualImage.model === 'local' ? (visualFileName ? '参考图 · ' + visualFileName : '本地图 / 草稿图') : 'AI 参考图'} · 自动跨镜锁定</span>
                    <button type="button" className="minor" disabled={busy || !!imageBusy}
                      onClick={() => { setVisualImage(undefined); setVisualFileName(''); setPropSheetId(''); setManualSheet(false); setStructureSheetId(''); }}>移除</button>
                  </figcaption>
                </figure>
                {isProp && (
                  <p className="assetSheetDownload">
                    {structureSheetId === visualImage.id
                      ? <a href={'/media/' + visualImage.id + '.jpg'} download={'prop-structure-' + visualImage.id.slice(0, 8) + '.jpg'}>下载全尺寸 JPG 原图（{PROP_STRUCTURE_SHEET_SIZE.width}×{PROP_STRUCTURE_SHEET_SIZE.height}）核对</a>
                      : <a href={'/media/' + visualImage.id + '.jpg'} download={'prop-sheet-' + visualImage.id.slice(0, 8) + '.jpg'}>下载原图 JPG（全尺寸）核对</a>}
                  </p>
                )}
                {isProp && visualImage && !existingKnownSheet && (
                  <p className="assetNote">当前参考图需重新生成或导入一张 {PROP_STRUCTURE_SHEET_HEADER}，不能直接作为结构稿建模输入。</p>
                )}
                {isProp && propViews && !('sheet' in propViews) && (
                  <p className="assetNote">该道具保留了旧参考图历史记录（只读兼容，不删除）；请重新生成或导入一张 30 格结构设计稿后再建模。</p>
                )}
                {isProp && (!existingKnownSheet || manualSheet) && (
                  <div className="assetVisualActions">
                    {!existingKnownSheet && <button type="button" className="minor"
                      disabled={busy || conflict || !!imageBusy || propReconBusy}
                      onClick={confirmLocalSheet}>用作结构设计稿</button>}
                    {manualSheet && existingKnownSheet && <button type="button" className="minor"
                      disabled={busy || conflict || !!imageBusy || propReconBusy}
                      onClick={revokeLocalSheet}>撤回结构稿标记</button>}
                    <InfoHint label="用作结构设计稿说明">
                      默认不把单张参考图自动标记为结构设计稿。若当前图是 {PROP_STRUCTURE_SHEET_HEADER}，点击「用作结构设计稿」即确认；旧参考图需重新生成或导入一张 30 格稿；结构稿建模会校验格式，失败不会改动原资产。确认后可在保存前撤回。
                    </InfoHint>
                  </div>
                )}
                {newCharacter ? (
                  <p className="assetNote">参考图已就绪，将保留为 2D 参考并自动跨镜锁定。保存人物后可从人物卡的编辑页选择建模路径；建模与付费生图不会在新建步骤自动触发。</p>
                ) : isProp ? (
                <details className="assetMore">
                  <summary>旁路：代码 3D 道具（可动参数，可选）{modelSrc ? ' · 已建 3D GLB' : ''}</summary>
                  <div className="assetMoreBody">
                    <p className="assetNote">优先使用下方「结构稿建模」从 30 格结构设计稿建模；代码 3D 仅作旁路备用。</p>
                    <div className="asset3dBox">
                      <div className="asset3dHead">
                        <strong>代码 3D 道具（可动参数）</strong>
                        {modelSrc && <span className="assetSeriesTag">已建 3D GLB</span>}
                      </div>
                      <div className="assetVisualActions">
                        <button type="button" className="minor" disabled={busy || conflict || !!imageBusy || propReconBusy}
                          onClick={requestPropBuild}>
                          <Icon name="spark" />重建 3D 道具
                        </button>
                      </div>
                      {imageBusy && <button type="button" className="minor" onClick={() => imageAbort.current?.abort()}>停止本次操作</button>}
                    </div>
                  </div>
                </details>
                ) : (
                <div className="asset3dBox">
                  <div className="asset3dHead">
                    <strong>{kind === 'character' ? '建立三维人物（GLB）' : 'Three.js 一键重建 3D 场景（GLB）'}</strong>
                    {modelSrc && <span className="assetSeriesTag">已建 3D GLB</span>}
                  </div>
                  {kind === 'character' ? <>
                    <p className="assetNote">当前图片保留作 2D 参考。下面列出各建模路径的真实依赖；生图、模型额度或云端调用执行前都会再次确认，过程中可随时停止。</p>
                    <div className="assetPathList">
                      {characterPlans.map(plan => (
                        <div className="assetPath" key={plan.id}>
                          <div className="assetPathHead">
                            <strong>{plan.label}</strong>
                            <button type="button" className={plan.id === 'import-sheet' ? 'primary' : 'minor'}
                              disabled={busy || conflict || !!imageBusy || !plan.canRun}
                              aria-describedby={uid + 'path-' + plan.id}
                              onClick={() => requestCharacterPath(plan.id)}>
                              {plan.id === 'import-sheet' ? '选择完整设定图'
                                : plan.id === 'character-rig' ? '生成并拟合'
                                  : plan.id === 'code' ? '开始建模' : '开始云端建模'}
                            </button>
                          </div>
                          <p id={uid + 'path-' + plan.id} className="assetNote">{plan.dependency}</p>
                          {plan.id === 'character-rig' && <p className={aiSummary.ok ? 'assetNote' : 'assetNote assetWarn'} role="status">{aiSummary.text}</p>}
                          {plan.blockReason && plan.id !== 'character-rig' && <p className="assetNote assetWarn">{plan.blockReason}</p>}
                          {plan.retryable && (
                            <button type="button" className="minor" disabled={busy || conflict || !!imageBusy}
                              onClick={() => void refreshAiImage()}>重新检查生图服务</button>
                          )}
                        </div>
                      ))}
                    </div>
                    {imageBusy && <button type="button" className="minor" onClick={() => imageAbort.current?.abort()}>停止本次操作</button>}
                  </> : <>
                    <div className="assetVisualActions">
                      <select aria-label="3D 建模引擎" value={modelEngine} disabled={busy || !!imageBusy}
                        onChange={(ev) => { setModelEngine(ev.target.value as Model3dEngine); setConfirmAction(null); }}>
                        <option value="threejs">Three.js PBR 场景重建（本机 GLB）</option>
                        <option value="tripo" disabled={!tripoConfigured}>
                          Tripo MCP 图生 3D{tripoConfigured ? '（需云端授权 / 积分）' : ' · 未配 Key，不可用'}
                        </option>
                        <option value="code">代码 3D 几何建模（可能调用模型额度）</option>
                      </select>
                      <button type="button" className="primary" disabled={busy || conflict || !!imageBusy}
                        onClick={requestSceneBuild}>
                        <Icon name="spark" />重建 3D {labels[kind]}
                      </button>
                    </div>
                    {imageBusy && <button type="button" className="minor" onClick={() => imageAbort.current?.abort()}>停止本次操作</button>}
                  </>}
                </div>)}
              </>
            ) : isProp ? (
              <div className="assetVisualEmpty propTopEmpty">
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <strong>尚无道具参考图</strong>
                  <InfoHint label="道具参考图说明">
                    可调用 H3 Image 生成或上传一张 {PROP_STRUCTURE_SHEET_HEADER}；旧参考图需重新生成或导入一张 30 格稿。上传后在预览处点「用作结构设计稿」显式确认，默认不会自动标记。
                  </InfoHint>
                </div>
              </div>
            ) : (
              <div className="assetVisualEmpty">
                <strong>{newCharacter ? '参考图预览' : '预览与 3D 重建区'}</strong>
                <span>{newCharacter
                  ? '点击左侧「上传参考图」后在此预览；保存人物后再从人物卡选择建模路径并确认。'
                    : kind === 'character'
                      ? '当前没有人物参考图。可上传普通照片保留作 2D 参考；要建立 3D 人物，请切换到「3D 人物建模」导入完整设定图。'
                      : '点击左侧「生图」或「上传本地图」，即可在此预览并一键重建 3D 模型。'}</span>
              </div>
            )}
            {!newCharacter && !isProp && <details className="assetMore">
              <summary>高级：Three.js 三维草稿设计（导出三视图）</summary>
              <div className="assetMoreBody">
                <DraftStudio
                  kind={kind === 'scene' ? 'scene' : 'character'}
                  spec={draftSpec}
                  onChange={setDraftSpec}
                  disabled={busy || conflict || !!imageBusy}
                  onExported={(imgId, nextSpec) => {
                    setDraftImageId(imgId);
                    setDraftSpec(nextSpec);
                    if (!visualImage) {
                      setVisualImage({
                        id: imgId,
                        ...(brief.trim() ? { brief: Array.from(brief.trim()).slice(0, 500).join('') } : {}),
                        model: 'local',
                      });
                    }
                  }}
                />
              </div>
            </details>}
          </div>
        </fieldset>
        {propSharedFields}
        {isProp && <div className="propReconSlotWrap">
          <PropReconstruction
            heightM={heightM}
            detail={detail ?? 'medium'}
            existingImageId={visualImage?.id}
            existingIsKnownSheet={existingKnownSheet}
            initialViews={propViews}
            modelSrc={modelSrc}
            modelResult={propResult}
            series={series.trim()}
            propName={name.trim()}
            densityDesign={densityEnabled && densityProfile ? densitySelection : undefined}
            disabled={busy || !!conflict || !!request || !!imageBusy || (densityEnabled && !densityProfile)}
            uploadImage={(file, signal) => importLocalImage(file, signal, true)}
            onModelSrcChange={setModelSrc}
            onViewsChange={changePropViews}
            onResultChange={changePropResult}
            onBusyChange={setPropReconBusy}
          />
        </div>}
      </> : compactNew ? <>
        <fieldset disabled={busy || conflict}>
          <label htmlFor={uid + 'name'}>{noun}名称</label>
          <input id={uid + 'name'} name="name" value={name} required autoFocus maxLength={assetLimits.name}
            onChange={e => setName(e.target.value)} placeholder={kind === 'scene' ? '如：港口' : `最多 ${assetLimits.name} 字`} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <label htmlFor={uid + 'text'}>{noun}描述（最多 {assetLimits[kind]} 字）</label>
            <InfoHint label={noun + '填写说明'} id={uid + 'hint'}>{isProp ? hints.prop : hints[kind]}</InfoHint>
          </div>
          <input id={uid + 'text'} name="description" value={description} required maxLength={assetLimits[kind]}
            onChange={e => describe(e.target.value)} placeholder={kind === 'scene' ? '如：傍晚的码头' : '如：民谣主唱歌手'} aria-describedby={uid + 'hint'} />
        </fieldset>
        <details className="assetMore">
          <summary>
            更多设定（分组{kind === 'character' && !isProp ? ' · 默认音色' : ''} · 主色 · 3D 基础模型）
            {(series.trim() || (!isProp && voice.trim())) && <span className="assetMoreTag">{[series.trim(), !isProp ? voice.trim() : ''].filter(Boolean).join(' · ')}</span>}
          </summary>
          <div className="assetMoreBody">
            {seriesField}
            {voiceFields}
            {detailField}
            <label htmlFor={uid + 'model'}>基础{noun}（3D 舞台用）</label>
            <select id={uid + 'model'} name="model" value={model}
              onChange={e => setModel(e.target.value as LibraryAsset['model'])}>
              {models[kind].map(m => <option value={m} key={m}>{modelName(m)}</option>)}
            </select>
            <div className="assetTone">
              <label htmlFor={uid + 'color'}>主色</label>
              <input id={uid + 'color'} type="color" name="color" value={color} onChange={e => setColor(e.target.value)}/>
              <code>{color}</code>
            </div>
          </div>
        </details>
      </> : <>
        <fieldset disabled={busy || conflict}>
          <label htmlFor={uid + 'name'}>{noun}名称</label>
          <input id={uid + 'name'} name="name" value={name} required autoFocus maxLength={assetLimits.name}
            onChange={e => setName(e.target.value)} placeholder={isProp ? '如：复古麦克风' : `最多 ${assetLimits.name} 字`} />
          {seriesField}
          {voiceFields}
          {settings}
        </fieldset>
        {propSharedFields}
      </>}
      {response}
      <footer>
        <button type="button" disabled={busy} autoFocus={deleting} onClick={() => { imageAbort.current?.abort(); aiAbort.current?.abort(); ref.current?.close(); }}>取消</button>
        <button type="submit" formNoValidate={isProp} disabled={busy || conflict || !!imageBusy || propReconBusy} className={deleting ? 'assetDanger' : 'primary'}>
          {busy && !conflict ? '处理中…' : deleting ? '确认删除' : '保存' + noun}
        </button>
      </footer>
    </form>}
  </dialog>;
}

type Selection = {
  close: () => void;
  kind: Kind;
  value: Cinema;
  projectId?: string;
  select: (asset: LibraryAsset) => void;
  selectedIds?: string[];
};

export function AssetLibrary({ picker, e, initialSeries }: { picker?: Selection; e?: Editor; initialSeries?: string }) {
  const ref = useNativeDialog(() => picker?.close());
  const uid = useId();
  const [kind, setKind] = useState<Kind>(picker?.kind ?? 'character');
  const [tab, setTab] = useState<'assets' | 'audio' | 'models' | 'paid'>('assets');
  const modelsTab = tab === 'models';
  const [query, search] = useState('');
  const [seriesFilter, setSeriesFilter] = useState(() => initialSeries ?? e?.project.series?.name ?? '');
  const [library, setLibrary] = useState<Library>();
  const [workspaceNames, setWorkspaceNames] = useState<string[]>([]);
  const [task, open] = useState<Task>();
  const [studio, editParts] = useState<{ name: string; src: string; style: CharacterDesign['style'] }>();
  const [propStudio, setPropStudio] = useState<{ asset: ModelAsset; modelSrc: string; library?: ModelLibraryType }>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [refresh, load] = useState(0);
  const [packBusy, setPackBusy] = useState(false);
  const [dataVersion, setDataVersion] = useState(0);
  const [knownSeries, setKnownSeries] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<{ models?: unknown; audios?: unknown }>();
  const [clonePrompt, setClonePrompt] = useState<{
    sourceSeries?: string; assetIds?: string[]; audioIds?: string[];
    label: string; counts: { assets: number; models: number; audios: number };
  } | null>(null);
  const [cloneTarget, setCloneTarget] = useState<AssetTarget>(EMPTY_TARGET);
  const [importDraft, setImportDraft] = useState<{ file: File; pack: AssetPack; target: AssetTarget; error?: string } | null>(null);
  const packInputRef = useRef<HTMLInputElement>(null);


  const snapshot = useMemo(() => snapshotCatalog(library, catalog?.models, catalog?.audios), [library, catalog]);

  const seriesList = useMemo(() => {
    const set = new Set<string>(workspaceNames);
    for (const s of knownSeries) set.add(s);
    if (initialSeries) set.add(initialSeries);
    if (e?.project.series?.name) set.add(e.project.series.name);
    for (const a of library?.assets ?? []) {
      if (a.series) set.add(a.series);
    }
    for (const key of snapshot.bySeries.keys()) {
      if (key) set.add(key);
    }
    return [...set];
  }, [library, workspaceNames, knownSeries, snapshot, initialSeries, e?.project.series?.name]);

  function rememberSeries(name?: string) {
    if (!name) return;
    setKnownSeries((prev) => prev.includes(name) ? prev : [...prev, name]);
  }

  function openClone(prompt: { sourceSeries?: string; assetIds?: string[]; audioIds?: string[]; label: string; counts?: { assets: number; models: number; audios: number } }) {
    setError('');
    setStatus('');
    let counts = prompt.counts;
    if (!counts) {
      const entry = snapshot.bySeries.get(prompt.sourceSeries ?? '');
      counts = { assets: entry?.assets ?? 0, models: entry?.models ?? 0, audios: entry?.audios ?? 0 };
    }
    setClonePrompt({ sourceSeries: prompt.sourceSeries, assetIds: prompt.assetIds, audioIds: prompt.audioIds, label: prompt.label, counts });
    setCloneTarget(EMPTY_TARGET);
  }

  async function handleExportPack() {
    if (packBusy) return;
    setPackBusy(true);
    setError('');
    try {
      const res = await exportAssetPackDownload(seriesFilter ? { series: seriesFilter } : {});
      setStatus(`已导出${seriesFilter ? `项目「${seriesFilter}」` : '全部项目（含全局通用资产）'}的资产包（${res.count} 项素材/模型/音乐，内嵌 ${res.fileCount} 个媒体/GLB 文件）。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPackBusy(false);
    }
  }

  async function handleImportFile(file: File) {
    if (packBusy) return;
    setPackBusy(true);
    setError('');
    setStatus('');
    try {
      // 先本地预检，不写库；确认目标后才发起导入。
      const pack = await parseAssetPackFile(file);
      rememberSeries(pack.sourceSeries);
      void refreshCatalog();
      setImportDraft({ file, pack, target: defaultImportTarget(seriesFilter) });
    } catch (err) {
      // 预检失败时保留用户已有文件选择（如有），不发起任何写入。
      setError(errorText(err));
    } finally {
      setPackBusy(false);
    }
  }

  async function confirmImport() {
    if (!importDraft || packBusy) return;
    const resolved = resolveAssetTarget(importDraft.target);
    if (!resolved.ok) {
      setImportDraft({ ...importDraft, error: '请先明确选择目标项目或全局通用库，不能留空。' });
      return;
    }
    const currentDraft = importDraft;
    setPackBusy(true);
    setError('');
    setImportDraft({ ...currentDraft, error: undefined });
    try {
      const res = await importAssetPackFile(currentDraft.file, resolved.series ?? null, currentDraft.pack);
      const targetSeries = res.targetSeries ?? undefined;
      rememberSeries(targetSeries);
      const expected = assetPackCounts(currentDraft.pack);
      const counted = res.imported;
      const mismatch = counted.assets !== expected.assets || counted.models !== expected.models || counted.audios !== expected.audios;
      const where = targetSeries ? `项目「${targetSeries}」` : '全局通用库';
      const jumpedTo = targetSeries ? `项目「${targetSeries}」资产池` : '「全部项目（含全局通用资产）」';
      setImportDraft(null);
      setSeriesFilter(targetSeries ?? '');
      setDataVersion((v) => v + 1);
      load((n) => n + 1);
      void refreshCatalog();
      setStatus(mismatch
        ? `导入数量与资产包不一致：期望素材 ${expected.assets} / 模型 ${expected.models} / 音频 ${expected.audios}，实际 ${counted.assets} / ${counted.models} / ${counted.audios}，请核对。`
        : `已导入到${where}，${countSummary(counted)}；已切换到${jumpedTo}。`);
    } catch (err) {
      setImportDraft({ ...currentDraft, error: errorText(err) });
    } finally {
      setPackBusy(false);
    }
  }

  async function confirmClone() {
    if (!clonePrompt || packBusy) return;
    const resolved = resolveAssetTarget(cloneTarget);
    if (!resolved.ok) {
      setError('请先明确选择目标项目或全局通用库，不能留空。');
      return;
    }
    setPackBusy(true);
    setError('');
    try {
      const res = await cloneAssetsToSeries({
        ...(clonePrompt.sourceSeries ? { sourceSeries: clonePrompt.sourceSeries } : {}),
        ...(clonePrompt.assetIds ? { assetIds: clonePrompt.assetIds } : {}),
        ...(clonePrompt.audioIds ? { audioIds: clonePrompt.audioIds } : {}),
        targetSeries: resolved.series ?? null,
      });
      const targetSeries = res.targetSeries ?? undefined;
      rememberSeries(targetSeries);
      setClonePrompt(null);
      setCloneTarget(EMPTY_TARGET);
      setSeriesFilter(targetSeries ?? '');
      setDataVersion((v) => v + 1);
      load((n) => n + 1);
      void refreshCatalog();
      const { assets, models: mCount, audios } = res.cloned;
      const where = targetSeries ? `项目「${targetSeries}」` : '全局通用库';
      const jumpedTo = targetSeries ? `项目「${targetSeries}」资产池` : '「全部项目（含全局通用资产）」';
      setStatus(`已复制到${where}，${countSummary({ assets, models: mCount, audios })}；已切换到${jumpedTo}。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPackBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    Promise.all([
      rpc('library.list.all', {}, { signal: controller.signal }).then((raw) => LibrarySchema.parse(raw)),
      rpc('workspace.list.all', {}, { signal: controller.signal })
        .then((raw) => WorkspaceListSchema.parse(raw).items.map((i) => i.name))
        .catch(() => [] as string[]),
    ])
      .then(([lib, wsNames]) => {
        if (controller.signal.aborted) return;
        setLibrary(lib);
        setWorkspaceNames(wsNames);
      })
      .catch(err => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, [refresh]);

  async function refreshCatalog() {
    const [modelsRaw, audiosRaw] = await Promise.all([
      rpc('model.list.all', {}).catch(() => undefined),
      rpc('audio.list.all', {}).catch(() => undefined),
    ]);
    setCatalog({ models: modelsRaw, audios: audiosRaw });
  }

  async function openPropStudio(a: LibraryAsset) {
    if (a.kind !== 'character' || a.assetRole !== 'prop' || !a.modelSrc) return;
    const modelSrc = a.modelSrc;
    try {
      const raw = await rpc<unknown>('model.list.all', {});
      const parsed = ModelLibrarySchema.safeParse(raw);
      const library = parsed.success ? parsed.data : undefined;
      const found = library?.assets.find(item => item.spec.base?.src === modelSrc);
      const asset: ModelAsset = found ?? {
        id: a.id,
        name: a.name,
        ...(a.series ? { series: a.series } : {}),
        spec: { parts: [], base: { src: modelSrc } },
      };
      setPropStudio({ asset, modelSrc, ...(library ? { library } : {}) });
    } catch (err) {
      setStatus(errorText(err));
    }
  }

  useEffect(() => {
    if (tab !== 'audio' && tab !== 'models') return;
    const controller = new AbortController();
    const method = tab === 'audio' ? 'audio.list.all' : 'model.list.all';
    rpc(method, {}, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted) return;
        setCatalog((prev) => tab === 'audio' ? { ...prev, audios: raw } : { ...prev, models: raw });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [tab, refresh, dataVersion]);


  const selected = picker?.value[`${kind}Asset`];
  const selectedIdSet = useMemo(() => new Set(picker?.selectedIds ?? (selected ? [selected.id] : [])), [picker?.selectedIds, selected]);
  const items = library?.assets.filter(a => a.kind === kind
    && (!seriesFilter || a.series === seriesFilter)
    && [a.name, a.description, a.series ?? '', modelName(a.model),
      a.kind === 'scene' ? a.image?.brief ?? '' : '',
      a.kind === 'character' ? (a.portrait?.brief ?? a.design?.brief ?? '') : '',
    ].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const ordered = items && [...items.filter(a => !isBuiltin(a.id)), ...items.filter(a => isBuiltin(a.id))];
  const paged = useAssetPager(ordered, `${tab}:${kind}:${seriesFilter}:${ordered?.length ?? 'x'}:${library ? 1 : 0}`);

  // 切换项目资产池（含从项目卡再次打开）时，重置依附于旧池的克隆/导入目标，避免目标滞留。
  function changePool(nextSeries: string) {
    setSeriesFilter(nextSeries);
    setStatus('');
    paged.reset();
    setClonePrompt(null);
    setCloneTarget(EMPTY_TARGET);
    setImportDraft((prev) => prev ? { ...prev, target: defaultImportTarget(nextSeries), error: undefined } : prev);
  }

  useEffect(() => {
    if (initialSeries !== undefined) changePool(initialSeries);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSeries]);
  const missing = selected && library && !library.assets.some(a => sameAsset(a, selected));

  const contents = <>
    <header>
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, minInlineSize: 0 }}>
        <h1 id={uid}>素材库</h1>
        <InfoHint label="素材库与项目资产池说明">
          同一项目内（广告 / MV / 短剧）共用一套项目资产池（人物、场景、3D 模型与配乐）；跨项目复用支持显式手动克隆或导出 / 导入自包含资产包。{!picker && tab === 'assets' && '在「角色与摄影」中选用素材。'}
          {!picker && tab !== 'paid' && '「克隆整池到其他项目」将当前项目全部人物/场景/3D模型/音乐复制到新项目或全局通用库；需先选择项目，不会默认写入全局库。'}
        </InfoHint>
      </div>
      {picker && <button type="button" className="icon" aria-label="关闭素材库" onClick={() => ref.current?.close()}><Icon name="close"/></button>}
    </header>
    {!picker && tab !== 'paid' && (
      <div className="assetSeriesBar" role="region" aria-label="项目资产池与跨项目流转">
        <label>
          <span>当前项目资产池</span>
          <select aria-label="切换项目资产池" value={seriesFilter} onChange={ev => changePool(ev.target.value)}>
            <option value="">全部项目（含全局通用资产）</option>
            {seriesList.map(s => <option key={s} value={s}>项目 · {s}{seriesCountLabel(snapshot.bySeries.get(s))}</option>)}
          </select>
        </label>
        <div className="assetPackBtns">
          <button type="button" className="minor" disabled={packBusy || !seriesFilter}
            onClick={() => openClone({ sourceSeries: seriesFilter, label: `项目「${seriesFilter}」` })}>
            克隆整池到其他项目
          </button>
          <button type="button" className="minor" disabled={packBusy} onClick={() => void handleExportPack()}>
            导出资产包
          </button>
          <button type="button" className="minor" disabled={packBusy} onClick={() => packInputRef.current?.click()}>
            导入资产包
          </button>
          <input ref={packInputRef} type="file" accept="application/json,.json" aria-label="选择资产包文件" hidden onChange={(ev) => {
            const f = ev.currentTarget.files?.[0];
            ev.currentTarget.value = '';
            if (f) void handleImportFile(f);
          }} />
        </div>
      </div>
    )}
    {clonePrompt && (() => {
      const resolvedClone = resolveAssetTarget(cloneTarget);
      const total = clonePrompt.counts.assets + clonePrompt.counts.models + clonePrompt.counts.audios;
      return (
      <div className="assetCloneBar" role="region" aria-label="手动克隆资产到目标项目">
        <div className="assetFlowHead">
          <span>来源 · <strong>{clonePrompt.label}</strong>（共 {total} 项：素材 {clonePrompt.counts.assets}、3D 模型 {clonePrompt.counts.models}、音频 {clonePrompt.counts.audios}）</span>
          <span>{resolvedClone.label ? '目标 · ' + resolvedClone.label : '尚未选择目标，不会默认写入全局库'}</span>
        </div>
        <TargetField id={uid + 'cloneTarget'} legend="克隆目标" value={cloneTarget} change={setCloneTarget}
          seriesList={seriesList.filter(s => s !== clonePrompt.sourceSeries)} disabled={packBusy} />
        <div className="assetVisualActions">
          <button type="button" className="primary" disabled={packBusy || !resolvedClone.ok} onClick={() => void confirmClone()}>
            {packBusy ? '克隆中…' : resolvedClone.ok ? `复制 ${total} 项到${resolvedClone.label}` : '请先选择目标'}
          </button>
          <button type="button" className="minor" disabled={packBusy} onClick={() => { setClonePrompt(null); setCloneTarget(EMPTY_TARGET); }}>取消</button>
        </div>
      </div>
      );
    })()}
    {importDraft && (() => {
      const resolvedImport = resolveAssetTarget(importDraft.target);
      const counts = assetPackCounts(importDraft.pack);
      const total = counts.assets + counts.models + counts.audios;
      const targetKey = resolvedImport.ok ? (resolvedImport.series ?? '') : undefined;
      const existing = targetKey !== undefined ? snapshot.bySeries.get(targetKey) : undefined;
      const conflicts = existing
        ? importDraft.pack.assets.filter((a) => existing.assetNames.has(a.name)).length
          + importDraft.pack.models.filter((m) => existing.modelNames.has(m.name)).length
          + importDraft.pack.audios.filter((a) => existing.audioNames.has(a.name)).length
        : 0;
      const targetTotal = existing ? existing.assets + existing.models + existing.audios : 0;
      const fileKb = Math.max(1, Math.round(importDraft.file.size / 1024));
      return (
      <div className="assetCloneBar" role="region" aria-label="检查并导入资产包">
        <div className="assetFlowHead">
          <strong>检查资产包</strong>
          <span>来源 · {importDraft.pack.sourceSeries ? '项目「' + importDraft.pack.sourceSeries + '」' : '未标注来源项目'} · 共 {total} 项（素材 {counts.assets}、3D 模型 {counts.models}、音频 {counts.audios}、内嵌文件 {counts.files} 个）</span>
          <span>文件 · {importDraft.file.name}（{fileKb} KiB）</span>
        </div>
        <TargetField id={uid + 'importTarget'} legend="导入目标" value={importDraft.target}
          change={(target) => setImportDraft((prev) => prev ? { ...prev, target, error: undefined } : prev)}
          seriesList={seriesList} disabled={packBusy} />
        <p className="assetNote" role="status">
          {resolvedImport.ok
            ? `目标${resolvedImport.label}当前共 ${targetTotal} 项；${conflicts > 0
              ? `其中 ${conflicts} 项与本包同名，导入时会自动重命名（如「名称 2」）保留两者。`
              : '无同名冲突。'}`
            : '请选择已有项目、输入新项目名，或明确选择「全局通用库」；不会留空默认写入。'}
        </p>
        {importDraft.error && <p role="alert">导入未完成：{importDraft.error}。文件选择已保留，可修正后重试。</p>}
        <div className="assetVisualActions">
          <button type="button" className="primary" disabled={packBusy || !resolvedImport.ok} onClick={() => void confirmImport()}>
            {packBusy ? '正在导入并核对…' : importDraft.error ? '重试导入' : resolvedImport.ok ? `确认导入 ${total} 项到${resolvedImport.label}` : '请先选择目标'}
          </button>
          <button type="button" className="minor" disabled={packBusy} onClick={() => packInputRef.current?.click()}>更换文件</button>
          <button type="button" className="minor" disabled={packBusy} onClick={() => setImportDraft(null)}>取消导入</button>
        </div>
      </div>
      );
    })()}
    <div className="assetKinds" role="group" aria-label="分类">
      {assetKinds.map(k => <button key={k} type="button" aria-pressed={tab === 'assets' && kind === k}
        onClick={() => { setTab('assets'); setKind(k); search(''); setStatus(''); paged.reset(); }}>{labels[k]}</button>)}
      {!picker && <button type="button" aria-pressed={tab === 'audio'} onClick={() => { setTab('audio'); paged.reset(); }}>音乐</button>}
      {e && <button type="button" aria-pressed={modelsTab} onClick={() => { setTab('models'); paged.reset(); }}>3D 模型</button>}
      <button type="button" aria-pressed={tab === 'paid'} onClick={() => { setTab('paid'); paged.reset(); }}>付费素材</button>
    </div>
    {tab === 'audio' ? <AudioLibrary key={`audio:${dataVersion}:${seriesFilter}`} e={e} seriesFilter={seriesFilter}
      onClone={(asset) => openClone({ audioIds: [asset.id], label: `「${asset.name}」`, counts: { assets: 0, models: 0, audios: 1 } })} /> : modelsTab && e ? <ModelLibrary key={`models:${dataVersion}:${seriesFilter}`} e={e} seriesFilter={seriesFilter} /> : tab === 'paid' ? <PaidAssets /> : <>
    <div className="assetTools">
      <label htmlFor={uid + 'search'}>搜索</label>
      <input autoFocus={!!picker} id={uid + 'search'} type="search" value={query} placeholder="名称、系列、描述或基础模型"
        onChange={event => { search(event.target.value); setStatus(''); paged.reset(); }} />
      {picker && seriesList.length > 0 && (
        <select aria-label="按系列筛选" value={seriesFilter} onChange={ev => { setSeriesFilter(ev.target.value); paged.reset(); }}>
          <option value="">全部系列</option>
          {seriesList.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      )}
      <button type="button" onClick={() => load(refresh + 1)}>刷新</button>
      <div className="assetToolActions">
        <button type="button" className="primary" disabled={!library} onClick={() => open({ mode: 'new', kind })}>
          <Icon name="plus"/>新建{labels[kind]}
        </button>
        {kind === 'character' && <button type="button" className="minor assetNewProp" disabled={!library}
          onClick={() => open({ mode: 'new', kind: 'character', prop: true })}>
          <Icon name="plus"/>新建道具
        </button>}
      </div>
    </div>
    {error ? <p role="alert">{error}</p> : <p role="status">{!library ? '正在读取素材库…' : status || (
      (seriesFilter ? `项目「${seriesFilter}」${seriesCountLabel(snapshot.bySeries.get(seriesFilter)) || '（0 项）'}。` : '') +
      (missing ? `已选「${selected.name}」保留的是旧版，可重新选择更新。` : !items?.length
        ? (query.trim() || seriesFilter ? '没有匹配的素材。' : `当前暂无${labels[kind]}素材，请点击右上角「新建${labels[kind]}」从零创建。`)
        : hints[kind]))}</p>}
    <AssetPager page={paged.page} pages={paged.pages} change={paged.change} />
    <div className="assetResults" ref={paged.resultsRef}>
      {[false, true].map(builtin => {
        const group = paged.visible.filter(a => isBuiltin(a.id) === builtin);
        if (!group.length) return null;
        const count = ordered?.filter(a => isBuiltin(a.id) === builtin).length ?? 0;
        return <section key={String(builtin)}>
          <h2>{builtin ? '内置' : '我创建的'} · {count}</h2>
          <div className="assetGrid">
            {group.map(a => {
              const current = selectedIdSet.has(a.id);
              const isProp = a.kind === 'character' && a.assetRole === 'prop';
              const design = a.kind === 'character' && !isProp && a.design;
              const modeled = !!(design && design.src);
              const hasVisual = (a.kind === 'scene' && !!a.image) || (a.kind === 'character' && !!a.portrait);
              const cardDesc = a.kind === 'scene' && a.image?.brief
                ? a.image.brief
                : a.kind === 'character' && a.portrait?.brief
                  ? a.portrait.brief
                  : a.description;
              return <article key={a.id} className={current ? 'assetCurrent' : ''}>
                <AssetArt asset={a} />
                <h3>
                  {!design && !hasVisual && <Swatch color={a.color} />}
                  <span>{a.name}</span>
                  {a.series && <span className="assetSeriesTag">{a.series}</span>}
                </h3>
                <p>{cardDesc}</p>
                {isProp && a.kind === 'character' ? (
                  a.portrait ? <small>{a.portrait.model === 'local' ? '本地道具参考图' : 'AI 道具参考图'}{a.modelSrc ? ' · 已建 3D 道具' : ' · 可作道具参考图'}{a.heightM !== undefined ? ` · 高度 ${a.heightM} 米` : ''}{a.propReconstruction ? (a.propReconstruction.result ? ' · 本机静态网格' : ' · 结构设计稿来源') : ''}</small>
                    : a.propReconstruction ? <small>{a.propReconstruction.result ? '本机静态道具' : '结构设计稿'}{a.modelSrc ? ' · 已建 3D 道具' : ''}{a.heightM !== undefined ? ` · 高度 ${a.heightM} 米` : ''}</small>
                    : a.modelSrc ? <small>已建 3D 道具{a.heightM !== undefined ? ` · 高度 ${a.heightM} 米` : ''}</small>
                    : <small>文字卡片{a.heightM !== undefined ? ` · 高度 ${a.heightM} 米` : ''}</small>
                ) : design ? <small>{design.src ? '3D 模型' : '3D 设计图草稿'} · 造型 {design.look} · {design.style === 'robe' ? '长袍' : '日常装'}</small>
                  : a.kind === 'scene' && a.image ? <small>{a.image.model === 'local' ? '本地场景图' : 'AI 场景图'}{a.modelSrc ? ' · 已建 3D 场景' : ' · 可作场景参考图'}{a.detail ? ` · ${detailLabels[a.detail]}精细度` : ''}</small>
                  : a.kind === 'character' && a.portrait ? <small>{a.portrait.model === 'local' ? '本地定妆图' : 'AI 定妆图'}{a.modelSrc ? ' · 已建 3D 人物' : ' · 可作角色参考图'}</small>
                  : !builtin && a.kind !== 'action' && <small>基于{modelName(a.model)}</small>}
                {a.kind === 'character' && !isProp && a.voice && <small className="assetVoiceTag">默认音色：{a.voice}{a.speed && a.speed !== 1 ? ` · ${a.speed}x` : ''}</small>}
                {canAuditAsset(a) && <MasterAudit asset={a} />}
                <div className="assetCardFooter">
                  {picker && <button type="button" className="assetPick" disabled={current}
                    onClick={() => { picker.select(a); ref.current?.close(); }}>{current ? '已选用' : design ? '选用设定' : '选用'}</button>}
                  {!builtin && <button type="button" className={picker ? 'minor' : 'assetPick'}
                    onClick={() => open({ mode: 'edit', asset: a })}>
                    {isProp ? '编辑道具' : modeled ? '预览 / 编辑' : design ? '继续建模' : a.kind === 'character' && a.portrait ? '建立三维人物' : '编辑'}
                  </button>}
                  {a.kind === 'character' && a.assetRole === 'prop' && a.modelSrc && <button type="button" className="minor" aria-haspopup="dialog"
                    onClick={() => { void openPropStudio(a); }}>
                    3D 资产编辑台
                  </button>}
                  {design && design.src && !isProp && <button type="button" className="minor" aria-haspopup="dialog"
                    onClick={() => editParts({ name: a.name, src: design.src!, style: design.style })}>
                    换装动作
                  </button>}
                  <details className="assetCardMenu">
                    <summary aria-label={`${a.name} 更多操作`}>更多</summary>
                    <div className="assetCardPopover">
                      {modeled && !builtin && <>
                        <button type="button" onClick={(ev) => { ev.currentTarget.closest('details')?.removeAttribute('open'); open({ mode: 'edit', asset: a, initialPage: 'report' }); }}>检查模型</button>
                        <button type="button" onClick={(ev) => { ev.currentTarget.closest('details')?.removeAttribute('open'); open({ mode: 'edit', asset: a, initialPage: 'repair' }); }}>修复模型</button>
                      </>}
                      {design && design.src && !isProp && <SaveCharacterModel key={design.src} name={a.name} src={design.src} />}
                      <button type="button" onClick={(ev) => { ev.currentTarget.closest('details')?.removeAttribute('open'); open({ mode: 'copy', asset: a }); }}>复制素材</button>
                      {!builtin && (
                        <button type="button" onClick={(ev) => {
                          ev.currentTarget.closest('details')?.removeAttribute('open');
                          openClone({ assetIds: [a.id], label: `「${a.name}」`, counts: { assets: 1, models: 0, audios: 0 } });
                        }}>克隆到其他项目</button>
                      )}
                      {!builtin && <button type="button" className="assetDelete"
                        onClick={(ev) => { ev.currentTarget.closest('details')?.removeAttribute('open'); open({ mode: 'delete', asset: a }); }}>删除素材</button>}
                    </div>
                  </details>
                </div>
              </article>;
            })}
          </div>
        </section>;
      })}
    </div>
    {studio && <CharacterStudio {...studio} projectId={e?.project.id ?? picker?.projectId} close={() => editParts(undefined)} />}
    {propStudio && <AssetStudio key={propStudio.modelSrc} asset={propStudio.asset} modelSrc={propStudio.modelSrc}
      {...(propStudio.library ? { library: propStudio.library } : {})}
      onClose={() => setPropStudio(undefined)}
      onSaved={(_next, message) => { setStatus(message); load(v => v + 1); setDataVersion(v => v + 1); void refreshCatalog(); }} />}
    {task && library && <AssetForm task={task} revision={library.revision} projectId={e?.project.id ?? picker?.projectId}
      defaultSeries={seriesFilter || e?.project.series?.name} close={() => open(undefined)}
      updated={(next, message) => { setLibrary(next); if (task.mode !== 'delete') search(''); setStatus(message); }} />}
    </>}
  </>;
  return picker
    ? <dialog className="assetLibrary" ref={ref} aria-labelledby={uid}>{contents}</dialog>
    : <section className="view assetLibrary" id="libraryView" aria-labelledby={uid}>{contents}</section>;
}

export function selectedCharacters(value: Cinema): CharacterAsset[] {
  const list: CharacterAsset[] = [];
  const seen = new Set<string>();
  const add = (asset?: CharacterAsset) => {
    if (!asset || seen.has(asset.id)) return;
    seen.add(asset.id);
    list.push(asset);
  };
  add(value.characterAsset);
  for (const item of value.characterAssets ?? []) add(item);
  return list;
}

export function AssetSelection({ value, change, disabled, projectId }: {
  value: Cinema; change: (next: Cinema) => void; disabled?: boolean; projectId?: string;
}) {
  const [kind, setKind] = useState<Kind>();
  const chars = selectedCharacters(value);

  function addCharacter(asset: CharacterAsset) {
    const nextChars = chars.some(c => c.id === asset.id) ? chars : [...chars, asset].slice(0, 6);
    const primary = nextChars[0];
    const autoRef = !value.reference ? (asset.portrait?.id ?? asset.design?.sheet) : value.reference;
    change({
      ...value,
      characterAsset: primary,
      characterAssets: nextChars.length > 1 ? nextChars : undefined,
      ...(autoRef ? { reference: autoRef } : {}),
    });
  }

  function removeCharacter(id: string) {
    const removed = chars.find(c => c.id === id);
    const nextChars = chars.filter(c => c.id !== id);
    const removedRefs = [removed?.portrait?.id, removed?.design?.sheet].filter(Boolean);
    const nextRef = value.reference && removedRefs.includes(value.reference)
      ? (nextChars[0]?.portrait?.id ?? nextChars[0]?.design?.sheet)
      : value.reference;
    change({
      ...value,
      characterAsset: nextChars[0],
      characterAssets: nextChars.length > 1 ? nextChars : undefined,
      reference: nextRef,
    });
  }

  function selectAsset(asset: LibraryAsset) {
    if (asset.kind === 'character') {
      addCharacter(asset);
      return;
    }
    if (asset.kind === 'scene') {
      const autoSceneRef = asset.image?.id ?? value.sceneReference;
      change({
        ...value,
        sceneAsset: asset,
        ...(autoSceneRef ? { sceneReference: autoSceneRef } : {}),
      });
      return;
    }
    change({ ...value, actionAsset: asset });
  }

  return <>
    <div className="assetSelection" role="group" aria-label="从素材库选用">
      {chars.map((char, idx) => {
        const isProp = char.assetRole === 'prop';
        return <div key={char.id} className="assetCurrent">
          <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setKind('character')}
            title={char.description + (isProp ? '，点击添加或更换道具' : '，点击添加或更换人物')}>
            <Swatch color={char.color} /><span>{(isProp ? (idx === 0 ? '道具' : `道具 ${idx + 1}`) : (idx === 0 ? '主角' : `人物 ${idx + 1}`))} · {char.name}</span>
          </button>
          <button type="button" className="icon" disabled={disabled} aria-label={`移除${isProp ? '道具' : '人物'} ` + char.name}
            onClick={() => removeCharacter(char.id)}><Icon name="close" /></button>
        </div>;
      })}
      {chars.length < 6 && (
        <div>
          <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setKind('character')}
            title="从素材库选择或新建人物（支持同镜多人物）">
            {chars.length === 0 ? '＋ 选择人物' : '＋ 添加同框人物'}
          </button>
        </div>
      )}
      {(['scene', 'action'] as const).map(k => {
        const key = `${k}Asset` as const;
        const active = value[key];
        return <div key={k} className={active ? 'assetCurrent' : ''}>
          <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setKind(k)}
            title={active ? active.description + '，点击更换' : '从素材库选择或新建'}>
            {active ? <><Swatch color={active.color}/><span>{labels[k]} · {active.name}</span></> : <>＋ 选择{labels[k]}</>}
          </button>
          {active && <button type="button" className="icon" disabled={disabled} aria-label={'取消选用' + labels[k]}
            onClick={() => change({ ...value, [key]: undefined })}><Icon name="close"/></button>}
        </div>;
      })}
    </div>
    {chars.some(c => c.design || c.modelSrc) && <p>此处使用{chars.some(c => c.assetRole === 'prop') ? '人物/道具' : '人物'}描述与参考图。已建 3D 模型的{chars.some(c => c.assetRole === 'prop') ? '人物或道具' : '人物'}，也可在编辑台的「对象」页签加入镜头、调整位置动作或删除。</p>}
    {kind && <AssetLibrary picker={{
      kind, value, projectId,
      selectedIds: kind === 'character' ? chars.map(c => c.id) : value[`${kind}Asset`] ? [value[`${kind}Asset`]!.id] : [],
      close: () => setKind(undefined),
      select: selectAsset,
    }} />}
  </>;
}
