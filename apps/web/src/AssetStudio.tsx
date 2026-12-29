import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  DENSITY_COLORS, DENSITY_GLOSSES,
  DensityCatalogSchema, DensityGuideSchema, DensityProfileSchema, ModelAssetSchema, ModelLibrarySchema,
  type DensityCatalog, type DensityDesignValue, type DensityGuide, type DensityProfile, type DetailLevel,
  type ModelAsset, type ModelLibrary as Catalog,
} from '@vmaker/shared';
import { editAssetMesh, ASSET_MESH_LIMITS, type AssetMeshAddition, type AssetMeshPatch, type AssetMeshRequest, type AssetMeshResult } from './assetMeshEdit';
import type { AssetMeshWorkerResponse } from './assetMeshWorker';
import { Preview, importGlb } from './ModelGlb';
import {
  formatAspectRatio, loadProjectionGlb, measureGlbProjection,
  type ProjectionMeasurement, type ProjectionViewId, type ProjectionViewResult,
  type ProjectionWorkerRequest, type ProjectionWorkerResponse,
} from './projectionMetrics';
import { errorText, useNativeDialog } from './projectUtils';
import { rpc } from './rpc';
import { Icon } from './ui';
import { DEFAULT_ADD, DEFAULT_PB, isMixedBaseParts, profilePb, resolveAutoP, sameIndexSet, suggestRatio } from './assetStudioLogic';
import './AssetStudio.css';

export type AssetStudioProps = {
  asset: ModelAsset;
  /** 已知同源 GLB 摘要时直接传入；参数模型也可传入或由 scene.build.one 取得。 */
  modelSrc?: string;
  /** 当前模型库快照（用于默认名称；另存时仍会向服务端取最新 revision）。 */
  library?: Catalog;
  onSaved?: (next: Catalog, message: string, saved: ModelAsset) => void;
  onClose: () => void;
};

type Loaded = {
  phase: 'ready';
  src: string;
  bytes: Uint8Array;
  measurement: ProjectionMeasurement;
  guide?: DensityGuide;
};

type LoadState =
  | { phase: 'idle' }
  | { phase: 'loading'; message: string }
  | { phase: 'error'; message: string }
  | Loaded;

type CatalogState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; catalog: DensityCatalog }
  | { phase: 'error'; message: string };

type ProfileState =
  | { phase: 'idle' }
  | { phase: 'loading'; key: string }
  | { phase: 'ready'; key: string; profile: DensityProfile }
  | { phase: 'error'; key: string; message: string };

type Candidate = {
  src: string;
  bytes: Uint8Array;
  before: number;
  after: number;
  note: string;
  baseLabel: string;
  hasPatch: boolean;
  added?: { name: string; faces: number };
};

type WorkingBase = { bytes: Uint8Array; label: string; src: string };
type Busy = '' | 'preview' | 'base' | 'save';

function freshAdd() {
  return {
    enabled: false, name: DEFAULT_ADD.name, size: [...DEFAULT_ADD.size], position: [...DEFAULT_ADD.position], color: DEFAULT_ADD.color,
  };
}

type Design = DensityDesignValue & { gloss: DensityDesignValue['gloss']; color: DensityDesignValue['color'] };

const DETAIL_OPTIONS: Array<{ key: DetailLevel; label: string }> = [
  { key: 'low', label: '低' }, { key: 'medium', label: '一般' }, { key: 'high', label: '高' }, { key: 'ultra', label: '超高' },
];
const GLOSS_LABELS: Record<DensityDesignValue['gloss'], string> = { auto: '自动', matte: '哑光', satin: '缎面', glossy: '高光' };
const COLOR_LABELS: Record<DensityDesignValue['color'], string> = { auto: '自动', plain: '纯色', split: '分色', intricate: '精细' };
const RATIO_TIERS: Array<{ key: keyof DensityProfile['ratios']; label: string }> = [
  { key: 'low', label: '低' }, { key: 'medium', label: '一般' }, { key: 'high', label: '高' }, { key: 'ultra', label: '超高' },
];
const HEX = /^#[0-9a-fA-F]{6}$/;
const ADD_BOX_FACES = 12;

function abortError(): Error {
  const err = new Error('已取消');
  err.name = 'AbortError';
  return err;
}

/** 从已验证 GLB 的 SceneRoot（或根场景）extras 读取 densityGuide，与工业复核同源解析。 */
function readDensityGuide(bytes: Uint8Array): DensityGuide | undefined {
  try {
    if (bytes.byteLength < 20) return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) return undefined;
    const declared = view.getUint32(8, true);
    if (declared < 20 || declared > bytes.byteLength) return undefined;
    const jsonLength = view.getUint32(12, true);
    if (!jsonLength || jsonLength > declared - 20 || jsonLength > 16 * 1024 * 1024) return undefined;
    if (view.getUint32(16, true) !== 0x4e4f534a) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + jsonLength));
    const gltf = JSON.parse(text) as Record<string, unknown>;
    if (!gltf || typeof gltf !== 'object' || Array.isArray(gltf)) return undefined;
    const scenes = Array.isArray(gltf.scenes) ? gltf.scenes as Array<Record<string, unknown>> : [];
    const rawScene = typeof gltf.scene === 'number' && Number.isInteger(gltf.scene) && gltf.scene >= 0 && gltf.scene < scenes.length
      ? gltf.scene : scenes.length > 0 ? 0 : -1;
    const scene = rawScene >= 0 ? scenes[rawScene] : undefined;
    const nodes = Array.isArray(gltf.nodes) ? gltf.nodes as Array<Record<string, unknown>> : [];
    let rootNode: Record<string, unknown> | undefined;
    if (scene && Array.isArray(scene.nodes)) {
      for (const idx of scene.nodes) {
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= nodes.length) continue;
        const node = nodes[idx];
        if (node && typeof node === 'object' && node.name === 'SceneRoot') {
          if (rootNode) return undefined;
          rootNode = node;
        }
      }
    }
    const extras = rootNode && rootNode.extras && typeof rootNode.extras === 'object' && !Array.isArray(rootNode.extras)
      ? rootNode.extras as Record<string, unknown>
      : scene && scene.extras && typeof scene.extras === 'object' && !Array.isArray(scene.extras)
        ? scene.extras as Record<string, unknown> : undefined;
    if (!extras) return undefined;
    const parsed = DensityGuideSchema.safeParse(extras.densityGuide);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function measureViaWorker(bytes: Uint8Array, signal: AbortSignal): Promise<ProjectionMeasurement> {
  if (signal.aborted) throw abortError();
  if (typeof Worker === 'undefined') {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return measureGlbProjection(buffer, { aspect: 1 });
  }
  return new Promise<ProjectionMeasurement>((resolve, reject) => {
    const worker = new Worker(new URL('./projectionWorker.ts', import.meta.url), { type: 'module' });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortError()));
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<ProjectionWorkerResponse>) => {
      const msg = event.data;
      if (msg && msg.type === 'result') finish(() => resolve(msg.result));
      else finish(() => reject(new Error(msg && msg.type === 'error' ? msg.message : '投影测量失败')));
    };
    worker.onerror = () => finish(() => reject(new Error('投影测量失败，请重试。')));
    const payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    worker.postMessage({ type: 'measure', bytes: payload, options: { aspect: 1 } } satisfies ProjectionWorkerRequest, [payload]);
  });
}

async function runMeshWorker(request: AssetMeshRequest, signal: AbortSignal): Promise<AssetMeshResult> {
  if (signal.aborted) throw abortError();
  if (typeof Worker === 'undefined') {
    if (signal.aborted) throw abortError();
    return editAssetMesh(request);
  }
  return new Promise<AssetMeshResult>((resolve, reject) => {
    const worker = new Worker(new URL('./assetMeshWorker.ts', import.meta.url), { type: 'module' });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortError()));
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<AssetMeshWorkerResponse>) => {
      const msg = event.data;
      if (msg && msg.ok) finish(() => resolve(msg.result));
      else finish(() => reject(new Error(msg && !msg.ok ? msg.error : '网格编辑失败')));
    };
    worker.onerror = () => finish(() => reject(new Error('网格编辑失败，请重试。')));
    const transfer: Transferable[] = [];
    const buffer = request.bytes.buffer;
    if (buffer instanceof ArrayBuffer) transfer.push(buffer);
    worker.postMessage(request, transfer);
  });
}

function parseNumberList(values: string[]): [number, number, number] | undefined {
  const out = values.map(v => Number(v.trim()));
  if (out.length !== 3 || out.some(v => !Number.isFinite(v))) return undefined;
  return [out[0], out[1], out[2]];
}

function fmt(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—';
}

export function AssetStudio({ asset, modelSrc, library, onSaved, onClose }: AssetStudioProps) {
  const uid = useId();
  const titleId = uid + '-title';
  const pickerRef = useRef<HTMLCanvasElement | null>(null);
  const rightRef = useRef<HTMLElement | null>(null);
  const candidateRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);
  const loadRef = useRef<AbortController | null>(null);
  const originalRef = useRef<Loaded | undefined>(undefined);
  const busyRef = useRef<Busy>('');
  const dragStartRef = useRef<{ x: number; y: number; cx: number; cy: number } | undefined>(undefined);

  const [load, setLoad] = useState<LoadState>({ phase: 'idle' });
  const [viewId, setViewId] = useState<ProjectionViewId>('front');
  const [previewMode, setPreviewMode] = useState<'id' | 'pbr'>('id');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [history, setHistory] = useState<number[][]>([]);
  const [query, setQuery] = useState('');
  const [dragRect, setDragRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | undefined>();

  const [catalogState, setCatalogState] = useState<CatalogState>({ phase: 'idle' });
  const [design, setDesign] = useState<Design>(() => {
    const d = asset.spec.densityDesign;
    return {
      style: d?.style ?? '',
      shell: d?.shell ?? '',
      form: d?.form ?? '',
      gloss: DENSITY_GLOSSES.includes((d?.gloss ?? 'auto') as never) ? (d?.gloss ?? 'auto') : 'auto',
      color: DENSITY_COLORS.includes((d?.color ?? 'auto') as never) ? (d?.color ?? 'auto') : 'auto',
    };
  });
  const [detail, setDetail] = useState<DetailLevel>(() => asset.spec.densityDesign?.profile?.detail ?? 'medium');
  const [profileState, setProfileState] = useState<ProfileState>({ phase: 'idle' });
  const [pb, setPb] = useState({ ...DEFAULT_PB });
  const [targetMode, setTargetMode] = useState<'ratio' | 'custom' | 'material'>('ratio');
  const [ratio, setRatio] = useState('');
  const [customFaces, setCustomFaces] = useState('');
  const [manualP, setManualP] = useState('');
  const [add, setAdd] = useState(freshAdd);

  const [candidate, setCandidate] = useState<Candidate | undefined>();
  const [workingBase, setWorkingBase] = useState<WorkingBase | undefined>();
  const [busy, setBusy] = useState<Busy>('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [saveName, setSaveName] = useState(() => {
    const base = asset.name.replace(/ · v\d+$/, '').slice(0, 23);
    const names = new Set([asset, ...(library?.assets ?? [])].map(a => a.name));
    let version = 2;
    while (names.has(base + ' · v' + version)) version++;
    return base + ' · v' + version;
  });
  const [saveSeries, setSaveSeries] = useState(() => asset.series ?? '');

  const stopWork = useCallback(() => {
    genRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const dialogRef = useNativeDialog(() => { stopWork(); loadRef.current?.abort(); onClose(); });

  useEffect(() => { busyRef.current = busy; }, [busy]);
  useEffect(() => () => { abortRef.current?.abort(); loadRef.current?.abort(); }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadRef.current = controller;
    stopWork();
    originalRef.current = undefined;
    setWorkingBase(undefined);
    setCandidate(undefined);
    setSelected(new Set());
    setHistory([]);
    setManualP('');
    setAdd(freshAdd());
    setStatus('');
    setError('');
    setPb({ ...DEFAULT_PB });
    setLoad({ phase: 'loading', message: '读取本地 GLB…' });
    if (isMixedBaseParts(asset.spec as { base?: unknown; parts?: unknown })) {
      setLoad({ phase: 'error', message: '该模型同时含基模与部件，编辑台无法完整呈现组合结果，请先导出为单个 GLB 再编辑。' });
      return () => { controller.abort(); };
    }
    let alive = true;
    (async () => {
      try {
        let src = modelSrc ?? asset.spec.base?.src;
        if (!src) {
          const built = await rpc<{ src: string }>('scene.build.one', { name: asset.name, spec: asset.spec, detail: 'medium' }, { signal: controller.signal });
          if (!built || typeof built.src !== 'string') throw new Error('参数模型未能取得同源 GLB。');
          src = built.src;
        }
        const bytes = await loadProjectionGlb(src, controller.signal);
        if (!alive || controller.signal.aborted) return;
        setLoad({ phase: 'loading', message: '计算遮挡部件与视角…' });
        const measurement = await measureViaWorker(bytes, controller.signal);
        if (!alive || controller.signal.aborted) return;
        const guide = readDensityGuide(bytes);
        const loaded: Loaded = { phase: 'ready', src, bytes, measurement, guide };
        originalRef.current = loaded;
        setLoad(loaded);
        if (guide) {
          setDesign(prev => ({
            style: prev.style || guide.design.style,
            shell: prev.shell || guide.design.shell,
            form: prev.form || guide.design.form,
            gloss: prev.gloss === 'auto' ? guide.design.gloss : prev.gloss,
            color: prev.color === 'auto' ? guide.design.color : prev.color,
          }));
          setDetail(prev => (asset.spec.densityDesign?.profile ? prev : guide.design.profile?.detail ?? prev));
        }
      } catch (err) {
        if (!alive || controller.signal.aborted) return;
        setLoad({ phase: 'error', message: errorText(err) });
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [asset.id, asset.name, asset.spec, modelSrc, stopWork]);

  useEffect(() => {
    const controller = new AbortController();
    setCatalogState({ phase: 'loading' });
    rpc('model.density.catalog', {}, { signal: controller.signal })
      .then(raw => {
        if (controller.signal.aborted) return;
        const catalog = DensityCatalogSchema.parse(raw);
        setCatalogState({ phase: 'ready', catalog });
        setDesign(prev => {
          const style = catalog.styles.some(o => o.key === prev.style) ? prev.style
            : catalog.styles.find(o => o.key === 'industrial')?.key ?? catalog.styles[0].key;
          const shell = catalog.materials.some(o => o.key === prev.shell) ? prev.shell
            : catalog.materials.find(o => o.key === 'plastic')?.key ?? catalog.materials[0].key;
          const form = catalog.forms.some(o => o.key === prev.form) ? prev.form
            : catalog.forms.find(o => o.key === 'industrial')?.key ?? catalog.forms[0].key;
          return { ...prev, style, shell, form };
        });
      })
      .catch(err => { if (!controller.signal.aborted) setCatalogState({ phase: 'error', message: errorText(err) }); });
    return () => controller.abort();
  }, []);

  const profileKey = design.style && design.shell && design.form ? design.style + '|' + design.shell + '|' + design.form + '|' + detail : '';
  useEffect(() => {
    if (!profileKey) { setProfileState({ phase: 'idle' }); return; }
    if (catalogState.phase !== 'ready') {
      if (catalogState.phase === 'error') setProfileState({ phase: 'idle' });
      return;
    }
    const controller = new AbortController();
    setProfileState({ phase: 'loading', key: profileKey });
    setRatio('');
    setPb(prev => ({ ...DEFAULT_PB, useColor: prev.useColor, color: prev.color }));
    rpc('model.density.lookup', { style: design.style, shell: design.shell, form: design.form, detail }, { signal: controller.signal })
      .then(raw => {
        if (controller.signal.aborted) return;
        const profile = DensityProfileSchema.parse(raw);
        setProfileState({ phase: 'ready', key: profileKey, profile });
      })
      .catch(err => { if (!controller.signal.aborted) setProfileState({ phase: 'error', key: profileKey, message: errorText(err) }); });
    return () => controller.abort();
  }, [profileKey, catalogState.phase]);

  const profile = profileState.phase === 'ready' && profileState.key === profileKey ? profileState.profile : undefined;
  useEffect(() => {
    if (!profile) return;
    setRatio(String(profile.ratios[profile.detail]));
  }, [profile]);
  useEffect(() => {
    if (!profile) return;
    const next = profilePb(profile, design.gloss);
    setPb(prev => ({ ...prev, roughness: next.roughness, metalness: next.metalness, clearcoat: next.clearcoat }));
  }, [profile, design.gloss]);

  const measurement = load.phase === 'ready' ? load.measurement : undefined;
  const activeView: ProjectionViewResult | undefined = useMemo(
    () => measurement ? (measurement.views.find(v => v.id === viewId) ?? measurement.views[0]) : undefined,
    [measurement, viewId],
  );
  const allParts = measurement?.views[0]?.parts ?? [];
  const parts = activeView?.parts ?? allParts;

  const invalidate = useCallback(() => {
    const current = busyRef.current;
    if (current === 'preview' || current === 'base') {
      stopWork();
      busyRef.current = '';
      setBusy('');
      setCandidate(undefined);
      setStatus('');
      return;
    }
    if (current !== 'save') stopWork();
    setCandidate(undefined);
    setStatus('');
  }, [stopWork]);

  const changeSelection = useCallback((next: Set<number>) => {
    invalidate();
    setManualP('');
    setSelected(prev => {
      if (sameIndexSet(prev, next)) return prev;
      setHistory(h => [...h.slice(-19), Array.from(prev)]);
      return next;
    });
  }, [invalidate]);

  const clearSelection = useCallback(() => {
    if (selected.size === 0) return;
    invalidate();
    setManualP('');
    setSelected(prev => {
      setHistory(h => [...h.slice(-19), Array.from(prev)]);
      return new Set();
    });
  }, [invalidate, selected.size]);

  const undoSelection = useCallback(() => {
    invalidate();
    setManualP('');
    setHistory(h => {
      if (h.length === 0) return h;
      const last = h[h.length - 1];
      setSelected(new Set(last));
      return h.slice(0, -1);
    });
  }, [invalidate]);

  const togglePart = useCallback((index: number) => {
    const next = new Set(selected);
    if (next.has(index)) next.delete(index); else next.add(index);
    changeSelection(next);
  }, [selected, changeSelection]);

  // 原图区域像素 P：仅接受准确名称或完整选中的极轴 N 个实例，可合计多个完整组件。
  const autoP = useMemo(
    () => load.phase === 'ready' && load.guide ? resolveAutoP(allParts, selected, load.guide) : undefined,
    [load, selected, allParts],
  );

  const selectedIndices = useMemo(() => Array.from(selected).sort((a, b) => a - b), [selected]);
  const selectedFaces = useMemo(
    () => selectedIndices.reduce((sum, i) => sum + (allParts[i]?.validTriangles ?? 0), 0),
    [selectedIndices, allParts],
  );
  const manualPNumber = useMemo(() => {
    const trimmed = manualP.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }, [manualP]);
  const pixels = autoP?.pixels ?? manualPNumber;
  const ratioNumber = useMemo(() => {
    const value = Number(ratio.trim());
    return Number.isFinite(value) && value > 0 && value <= ASSET_MESH_LIMITS.maxLocalRatio ? value : undefined;
  }, [ratio]);
  const customNumber = useMemo(() => {
    const trimmed = customFaces.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
  }, [customFaces]);

  const addSize = useMemo(() => parseNumberList(add.size), [add.size]);
  const addPosition = useMemo(() => parseNumberList(add.position), [add.position]);
  const addValid = !add.enabled || (
    add.name.trim().length > 0 && add.name.trim().length <= 96
    && !!addSize && addSize.every(v => v > 0)
    && !!addPosition
    && HEX.test(add.color)
  );
  const hasPatch = selectedIndices.length > 0;
  const hasAdd = add.enabled;
  const activePb = targetMode === 'material' ? pb : profile ? profilePb(profile, design.gloss) : undefined;
  const shownPb = activePb ?? DEFAULT_PB;
  const targetValid = targetMode === 'material'
    || (profile !== undefined && (targetMode === 'custom' ? customNumber !== undefined : (pixels !== undefined && ratioNumber !== undefined)));
  const canPreview = load.phase === 'ready' && busy === '' && (hasPatch || hasAdd) && addValid
    && (!hasPatch || targetValid);
  const suggestedRatio = useMemo(
    () => profile ? suggestRatio(profile, design, detail) : undefined,
    [profile, design, detail],
  );

  const activeSrc = load.phase === 'ready' ? load.src : '';
  const baseSrcRef = useRef('');
  useEffect(() => {
    if (!activeSrc) { baseSrcRef.current = ''; return; }
    if (baseSrcRef.current === activeSrc) return;
    const first = baseSrcRef.current === '';
    baseSrcRef.current = activeSrc;
    if (first) return;
    setSelected(new Set());
    setHistory([]);
    setManualP('');
    setCandidate(undefined);
    setAdd(freshAdd());
    setError('');
  }, [activeSrc]);

  useEffect(() => {
    if (!candidate) return;
    const el = candidateRef.current;
    if (!el) return;
    const right = rightRef.current;
    if (right && right.scrollHeight > right.clientHeight + 2) {
      const delta = el.getBoundingClientRect().top - right.getBoundingClientRect().top;
      right.scrollTo({ top: Math.max(0, right.scrollTop + delta - 8), behavior: 'smooth' });
    } else {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [candidate?.src]);

  const filteredParts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = parts.map(part => ({ part, index: part.index >= 0 ? part.index : 0 }));
    if (!q) return rows;
    return rows.filter(({ part }) => part.name.toLowerCase().includes(q) || String(part.index).includes(q));
  }, [parts, query]);

  // 渲染带深度的前景 ID（选中高亮），切换机位/外观模式不会改动选区。
  useEffect(() => {
    if (previewMode !== 'id' || !activeView) return;
    const canvas = pickerRef.current;
    if (!canvas) return;
    const { width, height, preview } = activeView;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = new ImageData(new Uint8ClampedArray(preview.idRgba), width, height);
    const data = image.data;
    const ids = preview.partIds;
    if (selected.size > 0) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (id > 0 && selected.has(id - 1)) {
          const o = i * 4;
          data[o] = Math.round(data[o] * 0.35 + 116 * 0.65);
          data[o + 1] = Math.round(data[o + 1] * 0.35 + 232 * 0.65);
          data[o + 2] = Math.round(data[o + 2] * 0.35 + 197 * 0.65);
          data[o + 3] = 255;
        }
      }
    }
    ctx.putImageData(image, 0, 0);
  }, [activeView, previewMode, selected]);

  const pointOf = (event: ReactPointerEvent): { x: number; y: number } | undefined => {
    const canvas = pickerRef.current;
    if (!canvas || !activeView) return undefined;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    const x = Math.min(activeView.width - 1, Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * activeView.width)));
    const y = Math.min(activeView.height - 1, Math.max(0, Math.floor((event.clientY - rect.top) / rect.height * activeView.height)));
    return { x, y };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (previewMode !== 'id' || !activeView || event.button !== 0) return;
    const point = pointOf(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = { ...point, cx: event.clientX, cy: event.clientY };
    setDragRect({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!dragStartRef.current || !activeView) return;
    const point = pointOf(event);
    if (!point) return;
    setDragRect({ x0: dragStartRef.current.x, y0: dragStartRef.current.y, x1: point.x, y1: point.y });
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const start = dragStartRef.current;
    dragStartRef.current = undefined;
    setDragRect(undefined);
    if (!start || !activeView || previewMode !== 'id') return;
    const point = pointOf(event);
    if (!point) return;
    const { width, height, preview } = activeView;
    const ids = preview.partIds;
    const moved = Math.abs(event.clientX - start.cx) > 4 || Math.abs(event.clientY - start.cy) > 4
      || Math.abs(point.x - start.x) > 2 || Math.abs(point.y - start.y) > 2;
    if (!moved) {
      const id = ids[point.y * width + point.x];
      if (id && id > 0) togglePart(id - 1);
      return;
    }
    const minX = Math.max(0, Math.min(start.x, point.x));
    const maxX = Math.min(width - 1, Math.max(start.x, point.x));
    const minY = Math.max(0, Math.min(start.y, point.y));
    const maxY = Math.min(height - 1, Math.max(start.y, point.y));
    const next = new Set(selected);
    for (let y = minY; y <= maxY; y++) {
      const row = y * width;
      for (let x = minX; x <= maxX; x++) {
        const id = ids[row + x];
        if (id && id > 0) next.add(id - 1);
      }
    }
    if (!sameIndexSet(next, selected)) changeSelection(next);
  };

  const setDesignField = <K extends keyof Design>(key: K, value: Design[K]) => {
    setDesign(prev => ({ ...prev, [key]: value }));
    invalidate();
  };

  const buildRequest = (baseBytes: Uint8Array): AssetMeshRequest | undefined => {
    if (!hasPatch && !hasAdd) return undefined;
    let patch: AssetMeshPatch | undefined;
    if (hasPatch) {
      if (!targetValid || !activePb) return undefined;
      const color = pb.useColor ? pb.color : undefined;
      patch = {
        indices: selectedIndices,
        roughness: Math.min(1, Math.max(0, activePb.roughness)),
        metalness: Math.min(1, Math.max(0, activePb.metalness)),
        clearcoat: Math.min(1, Math.max(0, activePb.clearcoat)),
        ...(color ? { color } : {}),
        style: design.style,
        material: design.shell,
        form: design.form,
        ...(targetMode === 'ratio' && pixels !== undefined && ratioNumber !== undefined
          ? { pixels, ratio: ratioNumber }
          : targetMode === 'custom' && customNumber !== undefined
            ? { targetFaces: customNumber }
            : {}),
      };
    }
    let addition: AssetMeshAddition | undefined;
    if (add.enabled && addSize && addPosition && addValid) {
      addition = { name: add.name.trim(), size: addSize, position: addPosition, color: add.color };
    }
    return { bytes: baseBytes, patch, add: addition };
  };

  const runPreview = async () => {
    if (load.phase !== 'ready' || busy) return;
    if (!canPreview) return;
    const request = buildRequest(new Uint8Array(load.bytes));
    if (!request) { setError('请先选择部件或启用新增部件。'); return; }
    stopWork();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = genRef.current;
    setBusy('preview');
    setError('');
    setStatus('正在本机重算选区网格与材质…');
    try {
      const result = await runMeshWorker(request, controller.signal);
      if (controller.signal.aborted || token !== genRef.current) return;
      const fileBytes = new Uint8Array(result.bytes.byteLength); fileBytes.set(result.bytes);
      const file = new File([fileBytes.buffer], 'asset-studio-edit.glb', { type: 'model/gltf-binary' });
      const spec = await importGlb(file, controller.signal);
      if (controller.signal.aborted || token !== genRef.current) return;
      const src = spec.base?.src;
      if (!src) throw new Error('隔离候选未取得同源摘要。');
      const bytesCopy = new Uint8Array(result.bytes.byteLength);
      bytesCopy.set(result.bytes);
      setCandidate({
        src, bytes: bytesCopy, before: result.before, after: result.after, note: result.note,
        baseLabel: workingBase ? workingBase.label : '原件',
        hasPatch: !!request.patch,
        added: request.add ? { name: request.add.name, faces: ADD_BOX_FACES } : undefined,
      });
      setStatus('已生成编辑候选（未改动原件）。可继续编辑、对比或另存为新模型。');
    } catch (err) {
      if (controller.signal.aborted || token !== genRef.current) return;
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(errorText(err));
      setStatus('');
    } finally {
      if (token === genRef.current) {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy('');
      }
    }
  };

  const cancelWork = () => {
    stopWork();
    if (busy) {
      busyRef.current = '';
      setBusy('');
      setStatus('已取消，保留旧版本与原件。');
    }
  };

  const saveAsNew = async () => {
    if (!candidate || busy) return;
    const name = saveName.trim();
    const series = saveSeries.trim();
    if (!name) { setError('请填写新模型名称。'); return; }
    if (name === asset.name && series === (asset.series ?? '')) { setError('新模型名称需与原模型区分，避免覆盖原件。'); return; }
    stopWork();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = genRef.current;
    setBusy('save');
    setError('');
    setStatus('正在读取最新模型库版本并另存新模型…');
    try {
      const fresh = ModelLibrarySchema.parse(await rpc('model.list.all', {}, { signal: controller.signal }));
      if (controller.signal.aborted || token !== genRef.current) return;
      const parsed = ModelAssetSchema.safeParse({
        id: crypto.randomUUID(),
        name,
        spec: { base: { src: candidate.src }, parts: [] },
        ...(series ? { series } : {}),
      });
      if (!parsed.success) { setError('模型名称或所属项目不符合要求。'); return; }
      const next = ModelLibrarySchema.parse(await rpc('model.save.one', { asset: parsed.data, revision: fresh.revision }, { signal: controller.signal }));
      if (controller.signal.aborted || token !== genRef.current) return;
      onSaved?.(next, '已另存为「' + parsed.data.name + '」，原件与引用它的镜头保持不变。', parsed.data);
      setStatus('已另存为「' + parsed.data.name + '」。原件与引用它的镜头保持不变。');
    } catch (err) {
      if (controller.signal.aborted || token !== genRef.current) return;
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(errorText(err));
      setStatus('');
    } finally {
      if (token === genRef.current) {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy('');
      }
    }
  };

  const syncPbToProfile = () => {
    setPb(prev => ({ ...DEFAULT_PB, useColor: prev.useColor, color: prev.color, ...(profile ? profilePb(profile, design.gloss) : {}) }));
  };

  const continueFromCandidate = async () => {
    if (!candidate || busy) return;
    const target = candidate;
    stopWork();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = genRef.current;
    busyRef.current = 'base';
    setBusy('base');
    setError('');
    setStatus('正在重测候选网格…');
    try {
      const measurement = await measureViaWorker(target.bytes, controller.signal);
      if (controller.signal.aborted || token !== genRef.current) return;
      const guide = readDensityGuide(target.bytes);
      setLoad({ phase: 'ready', src: target.src, bytes: target.bytes, measurement, guide });
      setWorkingBase({ bytes: target.bytes, label: '候选', src: target.src });
      setCandidate(undefined);
      setHistory([]);
      setSelected(new Set());
      setManualP('');
      setAdd(freshAdd());
      syncPbToProfile();
      setStatus('已切换到候选作为基准，可继续编辑；原件保持不变。');
    } catch (err) {
      if (controller.signal.aborted || token !== genRef.current) return;
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(errorText(err));
      setStatus('');
    } finally {
      if (token === genRef.current) {
        if (abortRef.current === controller) abortRef.current = null;
        busyRef.current = '';
        setBusy('');
      }
    }
  };

  const backToOriginal = () => {
    const original = originalRef.current;
    if (!original) return;
    stopWork();
    busyRef.current = '';
    setBusy('');
    setLoad(original);
    setWorkingBase(undefined);
    setCandidate(undefined);
    setHistory([]);
    setSelected(new Set());
    setManualP('');
    setAdd(freshAdd());
    setError('');
    syncPbToProfile();
    setStatus('已回到原件。');
  };
  const pbrPreviewSpec = useMemo(() => {
    const src = candidate?.src ?? (load.phase === 'ready' ? load.src : undefined);
    return src ? { base: { src }, parts: [] } : undefined;
  }, [candidate, load]);
  const candidatePreviewSpec = useMemo(
    () => (candidate ? { base: { src: candidate.src }, parts: [] } : undefined),
    [candidate?.src],
  );

  const pUnknownHint = !autoP && !manualPNumber;
  const addHint = add.enabled && !addValid ? '请填写合法名称、正数尺寸（米）、有限位置与 #rrggbb 颜色。' : '';

  const closeDialog = () => dialogRef.current?.close();

  return <dialog ref={dialogRef} className="assetStudio" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); closeDialog(); }}>
    <header className="assetStudioHead">
      <div>
        <h1 id={titleId}>3D 资产编辑台</h1>
        <small>{asset.name}{asset.series ? ' · ' + asset.series : ''} · 原件只读，另存为新模型才进入模型库</small>
      </div>
      <button type="button" className="icon" aria-label="关闭 3D 资产编辑台" onClick={closeDialog}><Icon name="close" /></button>
    </header>
    <div className="assetStudioBody">
      <section className="assetStudioLeft" aria-label="模型视窗与工具">
        <div className="assetStudioToolbar">
          <div role="group" aria-label="视角">
            {(['front', 'oblique', 'side'] as ProjectionViewId[]).map(id => {
              const label = measurement?.views.find(v => v.id === id)?.label ?? (id === 'front' ? '正面 +Z' : id === 'oblique' ? '斜前' : '侧面 +X');
              return <button key={id} type="button" aria-pressed={viewId === id} className={viewId === id ? 'active' : ''}
                onClick={() => setViewId(id)}>{label}</button>;
            })}
          </div>
          <div role="group" aria-label="显示模式">
            <button type="button" aria-pressed={previewMode === 'id'} className={previewMode === 'id' ? 'active' : ''}
              onClick={() => setPreviewMode('id')}>部件 ID · 框选</button>
            <button type="button" aria-pressed={previewMode === 'pbr'} className={previewMode === 'pbr' ? 'active' : ''}
              onClick={() => setPreviewMode('pbr')}>真实 PBR 外观</button>
          </div>
        </div>
        <div className={'assetStudioViewport' + (previewMode === 'id' ? ' picking' : '')}>
          {load.phase === 'ready' && activeView ? (previewMode === 'id' ? <>
            <canvas ref={pickerRef} width={activeView.width} height={activeView.height}
              aria-label="带深度的部件 ID 视图：点击切换选中，拖动框选可见部件"
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { dragStartRef.current = undefined; setDragRect(undefined); }} />
            {dragRect && <div className="assetStudioDrag" aria-hidden="true" style={{
              left: (Math.min(dragRect.x0, dragRect.x1) / activeView.width * 100) + '%',
              top: (Math.min(dragRect.y0, dragRect.y1) / activeView.height * 100) + '%',
              width: ((Math.abs(dragRect.x1 - dragRect.x0) + 1) / activeView.width * 100) + '%',
              height: ((Math.abs(dragRect.y1 - dragRect.y0) + 1) / activeView.height * 100) + '%',
            }} />}
          </> : <div className="assetStudioPbr">
            {pbrPreviewSpec && <Preview spec={pbrPreviewSpec} name={candidate ? '编辑候选' : asset.name} />}
            <small>{candidate ? '当前显示编辑候选（隔离导入）' : '当前显示模型原件'}</small>
          </div>) : load.phase === 'loading' ? <div className="assetStudioCenter" role="status"><progress />{load.message}</div>
            : load.phase === 'error' ? <div className="assetStudioCenter error" role="alert">{load.message}</div>
              : <div className="assetStudioCenter">正在准备模型…</div>}
        </div>
        <div className="assetStudioLegend">
          {load.phase === 'ready' && measurement && <>
            <span>画幅 {measurement.width}×{measurement.height} · 比例 {formatAspectRatio(measurement.aspect)}</span>
            <span>整机有效面 {fmt(measurement.summary.validTriangles)}</span>
            <span>部件 {measurement.parts.length} 件</span>
            <span>{previewMode === 'id' ? '点击或拖动框选可见部件（按前景 ID）' : '真实 PBR 预览'}</span>
          </>}
        </div>
        <div className="assetStudioLeftNote">
          <small>原件只读；点「另存为新模型」才写入模型库。全程本机执行，不联网、不调用 AI。</small>
        </div>
      </section>
      <aside ref={rightRef} className="assetStudioRight" aria-label="检索选区与参数">
        <section className="assetStudioPanel">
          <h2>检索与选区 <span>{selected.size} / {allParts.length}</span></h2>
          <div className="assetStudioRow">
            <input type="search" aria-label="按名称检索部件" placeholder="按名称检索部件（含被遮挡件）" value={query}
              onChange={event => setQuery(event.target.value)} />
            <button type="button" onClick={undoSelection} disabled={history.length === 0}>撤销</button>
            <button type="button" onClick={clearSelection} disabled={selected.size === 0}>清空</button>
          </div>
          <div className="assetStudioPartList" role="list" aria-label="部件清单">
            {filteredParts.length === 0 && <small>{allParts.length === 0 ? '模型暂无部件。' : '没有匹配的部件。'}</small>}
            {filteredParts.map(({ part, index }) => {
              const on = selected.has(index);
              return <button key={index} type="button" role="listitem" aria-pressed={on}
                className={'assetStudioPart' + (on ? ' selected' : '')} onClick={() => togglePart(index)}>
                <span className="assetStudioPartName">{part.name} <em>#{index + 1}</em></span>
                <span className="assetStudioPartMeta">有效面 {fmt(part.validTriangles)}
                  {!part.visible && <b> · 当前视角不可见</b>}
                  {part.visible && <i> · 可见面 {fmt(part.visibleFaces)}</i>}
                </span>
              </button>;
            })}
          </div>
          <p className="assetStudioStat">选区有效面 F = <strong>{fmt(selectedFaces)}</strong>（{selected.size} 个部件）
            {activeView && <span> · 本视角覆盖 {fmt(activeView.coveredPixels)} 像素</span>}</p>
        </section>

        <section className="assetStudioPanel">
          <h2>目标档位与材质</h2>
          {catalogState.phase === 'error' && <p className="assetStudioWarn" role="alert">档位目录读取失败：{catalogState.message}（仅材质模式可手调粗糙度、金属度与清漆）</p>}
          {catalogState.phase === 'loading' && <p className="assetStudioNote">读取本地档位目录…</p>}
          {catalogState.phase === 'ready' && <>
            <div className="assetStudioGrid2">
              <label>风格
                <select value={design.style} onChange={event => setDesignField('style', event.target.value)}>
                  {catalogState.catalog.styles.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
                </select>
              </label>
              <label>材质
                <select value={design.shell} onChange={event => setDesignField('shell', event.target.value)}>
                  {catalogState.catalog.materials.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
                </select>
              </label>
              <label>体形
                <select value={design.form} onChange={event => setDesignField('form', event.target.value)}>
                  {catalogState.catalog.forms.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
                </select>
              </label>
              <label>精细档位
                <select value={detail} onChange={event => { setDetail(event.target.value as DetailLevel); invalidate(); }}>
                  {DETAIL_OPTIONS.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
                </select>
              </label>
              <label>质感（光泽）
                <select value={design.gloss} onChange={event => setDesignField('gloss', event.target.value as Design['gloss'])}>
                  {DENSITY_GLOSSES.map(key => <option key={key} value={key}>{GLOSS_LABELS[key] ?? key}</option>)}
                </select>
              </label>
              <label>颜色方案
                <select value={design.color} onChange={event => setDesignField('color', event.target.value as Design['color'])}>
                  {DENSITY_COLORS.map(key => <option key={key} value={key}>{COLOR_LABELS[key] ?? key}</option>)}
                </select>
              </label>
            </div>
            <p className="assetStudioNote">颜色方案仅用于调整「按质感建议」的 F/P，不改写模型已有颜色。</p>
            {profileState.phase === 'loading' && <p className="assetStudioNote" role="status">查询本地组合档位建议…</p>}
            {profileState.phase === 'error' && <p className="assetStudioWarn" role="alert">档位查询失败：{profileState.message}</p>}
            {profile && <div className="assetStudioProfile">
              <strong>{profile.styleLabel} · {profile.materialLabel} · {profile.formLabel} · {DETAIL_OPTIONS.find(d => d.key === profile.detail)?.label ?? profile.detail}</strong>
              <small>粗糙度 {profile.roughness} · 金属度 {profile.metalness} · 清漆 {profile.clearcoat}；系数 材质×{profile.materialFactor} 体形×{profile.formFactor} 风格×{profile.styleFactor}</small>
              <small>建议：{profile.prompt}</small>
            </div>}
          </>}
          <div className="assetStudioPbrFields">
            <label>粗糙度 <input type="range" min={0} max={1} step={0.01} value={shownPb.roughness} aria-label="粗糙度"
              disabled={targetMode !== 'material'}
              onChange={event => { setPb(p => ({ ...p, roughness: event.target.valueAsNumber })); invalidate(); }} />
              <output>{shownPb.roughness.toFixed(2)}</output></label>
            <label>金属度 <input type="range" min={0} max={1} step={0.01} value={shownPb.metalness} aria-label="金属度"
              disabled={targetMode !== 'material'}
              onChange={event => { setPb(p => ({ ...p, metalness: event.target.valueAsNumber })); invalidate(); }} />
              <output>{shownPb.metalness.toFixed(2)}</output></label>
            <label>清漆 <input type="range" min={0} max={1} step={0.01} value={shownPb.clearcoat} aria-label="清漆"
              disabled={targetMode !== 'material'}
              onChange={event => { setPb(p => ({ ...p, clearcoat: event.target.valueAsNumber })); invalidate(); }} />
              <output>{shownPb.clearcoat.toFixed(2)}</output></label>
            <label className="assetStudioCheck"><input type="checkbox" checked={pb.useColor}
              onChange={event => { setPb(p => ({ ...p, useColor: event.target.checked })); invalidate(); }} />覆盖颜色</label>
            {pb.useColor && <input type="color" aria-label="目标颜色" value={pb.color}
              onChange={event => { setPb(p => ({ ...p, color: event.target.value })); invalidate(); }} />}
            <p className="assetStudioNote">{targetMode === 'material' ? '可手调粗糙度、金属度与清漆；未勾选覆盖颜色时保留已有颜色。' : '粗糙度、金属度与清漆按当前档位与光泽应用；未勾选覆盖颜色时保留已有颜色，勾选后可在任意模式改色。'}</p>
          </div>
        </section>

        <section className="assetStudioPanel">
          <h2>目标面素比 F/P</h2>
          <div className="assetStudioMode" role="group" aria-label="编辑方式">
            <button type="button" aria-pressed={targetMode === 'ratio'} className={targetMode === 'ratio' ? 'active' : ''}
              onClick={() => { setTargetMode('ratio'); invalidate(); }}>按推荐/自定义 F/P</button>
            <button type="button" aria-pressed={targetMode === 'custom'} className={targetMode === 'custom' ? 'active' : ''}
              onClick={() => { setTargetMode('custom'); invalidate(); }}>直接指定目标面数</button>
            <button type="button" aria-pressed={targetMode === 'material'} className={targetMode === 'material' ? 'active' : ''}
              onClick={() => { setTargetMode('material'); invalidate(); }}>仅改材质质感</button>
          </div>
          {targetMode === 'ratio' && <>
            {profile && <div className="assetStudioTiers" role="group" aria-label="四档推荐面素比">
              {RATIO_TIERS.map(tier => <button key={tier.key} type="button"
                aria-pressed={ratioNumber === profile.ratios[tier.key]}
                className={ratioNumber === profile.ratios[tier.key] ? 'active' : ''}
                onClick={() => { setRatio(String(profile.ratios[tier.key])); invalidate(); }}>
                {tier.label} {profile.ratios[tier.key]}</button>)}
            </div>}
            {suggestedRatio !== undefined && <div className="assetStudioRow">
              <button type="button" aria-pressed={ratioNumber === suggestedRatio}
                className={ratioNumber === suggestedRatio ? 'active' : ''}
                onClick={() => { setRatio(String(suggestedRatio)); invalidate(); }}>按质感建议 {suggestedRatio}</button>
            </div>}
            <div className="assetStudioRow">
              <label className="assetStudioInline">自定义 F/P
                <input type="number" min={0.01} max={ASSET_MESH_LIMITS.maxLocalRatio} step={0.1} value={ratio}
                  onChange={event => { setRatio(event.target.value); invalidate(); }} />
              </label>
              {ratioNumber === undefined && <small className="assetStudioWarn">F/P 需为 (0, {ASSET_MESH_LIMITS.maxLocalRatio}] 的数值。</small>}
            </div>
            {autoP ? <p className="assetStudioStat">原图 P = <strong>{fmt(autoP.pixels)}</strong> 像素（{autoP.names.join('、')} 全部实例已选中）</p>
              : <div className="assetStudioPInput">
                <p className="assetStudioWarn">无法唯一确定选区原图像素 P。请手工输入原图正整数像素，不能用屏幕像素代替：</p>
                <input type="number" min={1} step={1} inputMode="numeric" aria-label="原图区域像素 P"
                  placeholder="手工输入正整数原图像素 P" value={manualP}
                  onChange={event => { setManualP(event.target.value); invalidate(); }} />
              </div>}
            {pixels !== undefined && ratioNumber !== undefined && <p className="assetStudioStat">目标有效面 = round(P × F/P) = <strong>{Math.max(1, Math.round(pixels * ratioNumber)).toLocaleString('zh-CN')}</strong>（选当前 {fmt(selectedFaces)} 面）</p>}
          </>}
          {targetMode === 'custom' && <div className="assetStudioRow">
            <label className="assetStudioInline">选区合计目标面数
              <input type="number" min={1} step={1} inputMode="numeric" value={customFaces} placeholder="正整数"
                onChange={event => { setCustomFaces(event.target.value); invalidate(); }} />
            </label>
            {customNumber === undefined && <small className="assetStudioWarn">请输入正整数目标面数。</small>}
          </div>}
          {targetMode === 'material' && <p className="assetStudioNote">不重算面数，只修改选区材质与质感；无需原图像素 P。</p>}
          {hasAdd && !hasPatch && <p className="assetStudioNote">当前只新增部件，不修改已有选区。</p>}
        </section>

        <section className="assetStudioPanel">
          <h2>新增几何部件</h2>
          <label className="assetStudioCheck"><input type="checkbox" checked={add.enabled}
            onChange={event => { setAdd(prev => ({ ...prev, enabled: event.target.checked })); invalidate(); }} />新增一个长方体（米、XYZ）</label>
          {add.enabled && <>
            <div className="assetStudioRow">
              <label className="assetStudioInline">名称<input type="text" maxLength={96} value={add.name}
                onChange={event => { setAdd(prev => ({ ...prev, name: event.target.value })); invalidate(); }} /></label>
              <label className="assetStudioInline">颜色<input type="color" value={add.color}
                onChange={event => { setAdd(prev => ({ ...prev, color: event.target.value })); invalidate(); }} /></label>
            </div>
            <div className="assetStudioVec">
              <span>尺寸 (m)</span>
              {(['X', 'Y', 'Z'] as const).map((axis, i) => <input key={axis} type="number" step={0.01} min={0.0001} aria-label={'尺寸 ' + axis}
                value={add.size[i]} onChange={event => { setAdd(prev => { const size = [...prev.size]; size[i] = event.target.value; return { ...prev, size }; }); invalidate(); }} />)}
            </div>
            <div className="assetStudioVec">
              <span>位置 (m)</span>
              {(['X', 'Y', 'Z'] as const).map((axis, i) => <input key={axis} type="number" step={0.01} aria-label={'位置 ' + axis}
                value={add.position[i]} onChange={event => { setAdd(prev => { const position = [...prev.position]; position[i] = event.target.value; return { ...prev, position }; }); invalidate(); }} />)}
            </div>
            {addHint && <p className="assetStudioWarn">{addHint}</p>}
          </>}
        </section>

        <section ref={candidateRef} className="assetStudioPanel assetStudioCandidate">
          <h2>编辑候选与另存</h2>
          {workingBase && <div className="assetStudioBase">
            <span>当前基准：{workingBase.label}（继续编辑，原件不变）</span>
            <button type="button" onClick={backToOriginal} disabled={busy !== ''}>回到原件</button>
          </div>}
          {!candidate && <p className="assetStudioNote">当前以{workingBase ? '上一个候选' : '原件'}为准；点「预览编辑结果」生成新候选，修改参数会清除旧候选。</p>}
          {candidate && candidatePreviewSpec && <div className="assetStudioResult">
            <div className="assetStudioResultPbr"><Preview spec={candidatePreviewSpec} name={asset.name} /></div>
            <dl className="assetStudioDelta">
              <div><dt>基准</dt><dd>{candidate.baseLabel}</dd></div>
              {candidate.hasPatch ? <>
                <div><dt>选区有效面 F</dt><dd>{fmt(candidate.before)} → <strong>{fmt(candidate.after)}</strong></dd></div>
                <div><dt>面素比 F/P</dt><dd>{pixels !== undefined ? fmt(candidate.before / pixels) + ' → ' + fmt(candidate.after / pixels) : '未提供原图像素 P'}</dd></div>
              </> : null}
              {candidate.added && <div><dt>新增部件</dt><dd>长方体 {candidate.added.name} · <strong>+{candidate.added.faces} 面</strong></dd></div>}
              <div><dt>候选文件</dt><dd><code>{candidate.src.slice(0, 12)}…</code> · 原件未改</dd></div>
            </dl>
            {candidate.note && <p className="assetStudioNote">{candidate.note}</p>}
            <div className="assetStudioRow">
              <button type="button" disabled={busy !== ''} onClick={() => { void continueFromCandidate(); }}>{busy === 'base' ? '重测中…' : '以此候选继续编辑'}</button>
            </div>
          </div>}
          <div className="assetStudioSave">
            <label>新模型名称<input type="text" maxLength={40} value={saveName}
              onChange={event => setSaveName(event.target.value)} /></label>
            <label>所属项目（选填，留空为全局）<input type="text" maxLength={40} value={saveSeries}
              onChange={event => setSaveSeries(event.target.value)} /></label>
            <small>另存为新编号写入模型库，所属项目：{saveSeries.trim() || '全局通用'}；原模型与引用它的镜头保持不变。</small>
          </div>
        </section>
      </aside>
    </div>
    <footer className="assetStudioFoot">
      <div className="assetStudioMessages" aria-live="polite">
        {error && <p role="alert">{error}</p>}
        {!error && status && <p role="status">{status}</p>}
        {!error && !status && <p className="assetStudioNote">点击或框选可见部件，隐藏件可在右侧检索。点「预览编辑结果」计算，点「另存为新模型」入库。</p>}
      </div>
      <div className="assetStudioActions">
        {busy && <button type="button" onClick={cancelWork}>停止</button>}
        <button type="button" onClick={closeDialog}>{busy ? '关闭' : '取消'}</button>
        <button type="button" className="primary" disabled={!canPreview} onClick={() => { void runPreview(); }}>
          {busy === 'preview' ? '计算中…' : '预览编辑结果'}
        </button>
        <button type="button" className="primary" disabled={!candidate || busy !== '' || !saveName.trim()} onClick={() => { void saveAsNew(); }}>
          {busy === 'save' ? '另存中…' : '另存为新模型'}
        </button>
      </div>
    </footer>
  </dialog>;
}
