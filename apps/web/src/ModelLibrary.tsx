import { useEffect, useId, useRef, useState } from 'react';
import {
  ADA_GATE_KEYS, ADA_GATE_LABELS, ADA_MIN_GATE_SCORE,
  MAX_MODEL_PARTS, MAX_MODELS_PER_SHOT, ModelAssetSchema, ModelLibrarySchema, ModelSpecSchema, layout,
  type ModelAsset, type ModelLibrary as Catalog, type ModelPart, type ModelSpec,
} from '@vmaker/shared';
import { directorSupported } from '@vmaker/shared/director';
import type { Editor } from './editor';
import { errorText, useNativeDialog } from './projectUtils';
import { newModelClip, nextModelName, patchModel, withModels } from './modelClips';
import { useSourceModel } from './modelPicking';
import { ModelComparison, type Comparison } from './ModelComparison';
import { ModelDirector } from './ModelDirector';
import { CharacterPreview } from './CharacterPreview';
import { Preview, importGlb, isRawGlb } from './ModelGlb';
import { directorCardStatus, directorTargetIndex, type DirectorRecord } from './ModelDirectorClient';
import { TripoForm } from './TripoForm';
import { replaceSource } from './modelSource';
import type { RenderProgress } from './rpc';
import { rpc } from './rpc';
import { AssetPager, useAssetPager } from './AssetPager';
import { ShareModelDialog } from './ShareModelDialog';
import { AssetStudio } from './AssetStudio';
import { Icon } from './ui';
import './Models.css';

const shapes: Record<ModelPart['shape'], string> = {
  box: '立方体', sphere: '球体', cylinder: '圆柱', cone: '圆锥', torus: '圆环',
  rounded_box: '圆角体', lathe: '旋转曲面', extrude: '倒角拉伸', tube: '样条管',
};
type Shape = ModelPart['shape'];

function primitive(shape: Shape, i = 0): ModelPart {
  return {
    shape, name: shapes[shape], color: ['#65dbc2', '#ffb84a', '#96acff'][i % 3],
    position: [0, i, 0], rotation: [0, 0, 0], size: shape === 'torus' ? [1, 1, .25] : [1, 1, 1],
  };
}

type PreviewPage = 'preview' | 'report' | 'repair';
type Task = { mode: 'edit' | 'delete'; asset: ModelAsset; part?: string; initialPage?: PreviewPage } | { mode: 'new' | 'import' | 'prompt' | 'sculta' | 'tripo' };

/** 自动绑骨返回的衍生模型；服务端没给出 profile 或取值未知时按人形显示。 */
type Rigging = { src: string; profile: 'biped' | 'robe'; bones: number; triangles: number; clips: string[] };
const rigKinds = { biped: '人形', robe: '长袍' } as const;

type ModelFormProps = {
  projectId: string; library: Catalog; task: Task; defaultSeries?: string; close(): void;
  updated(next: Catalog, message: string, asset?: ModelAsset): void;
};

function ModelForm({ projectId, task, library, defaultSeries, updated, close }: ModelFormProps) {
  const existing = 'asset' in task ? task.asset : undefined;
  const [id] = useState(() => task.mode === 'delete' ? task.asset.id : crypto.randomUUID());
  const [name, rename] = useState(() => existing && task.mode !== 'delete' ? nextModelName(existing, library.assets) : task.mode === 'new' ? shapes.box : existing?.name ?? '');
  const [series, setSeries] = useState(() => existing?.series ?? (task.mode !== 'delete' ? defaultSeries ?? '' : ''));
  const [spec, setSpec] = useState<ModelSpec | undefined>(() =>
    existing?.spec ?? (task.mode === 'new' ? { parts: [primitive('box')] } : undefined));
  const [checked, ready] = useState<ModelSpec>();
  const [angle, rotate] = useState(25);
  const [pitch, tilt] = useState(20);
  const prefix = task.mode === 'edit' && task.part ? '仅修改「' + task.part + '」，' : '';
  const startPage = task.mode === 'edit' ? task.initialPage : undefined;
  const [prompt, describe] = useState(prefix);
  const [scultaCode, setScultaCode] = useState(() => existing?.spec.scultaScript ?? '');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [response, setResponse] = useState('');
  const [tripoId, setTripoId] = useState('');
  const [filename, setFilename] = useState('');
  const [previous, setPrevious] = useState<{ spec?: ModelSpec }>();
  const [rig, setRig] = useState<Rigging>();
  const controller = useRef<AbortController | null>(null);
  const inputId = useId();
  const rigHelp = useId();
  const dialog = useNativeDialog(close);
  const deleting = task.mode === 'delete';
  const importing = task.mode === 'import';
  const building = task.mode === 'new';
  // 结构部件编辑与绑骨只在编辑已有模型或 Tripo 取回后开放；导入/参数/描述建模只展示各自输入。
  const structure = task.mode === 'edit' || (task.mode === 'tripo' && !!spec);
  const isSculta = task.mode === 'sculta' || Boolean(spec?.scultaScript);
  const saving = busy === '保存中';
  const acquiring = task.mode === 'tripo' && !spec;
  const title = deleting ? '删除 3D 模型' : task.mode === 'edit' ? '编辑 3D 模型'
    : task.mode === 'tripo' ? (acquiring ? 'Tripo AI 建模' : 'Tripo AI · 编辑模型')
    : task.mode === 'sculta' ? 'Sculta Rust 工业 CAD 建模'
    : task.mode === 'import' ? '导入 GLB 模型' : task.mode === 'prompt' ? 'AI 建模' : '新建 3D 模型';
  useEffect(() => () => controller.current?.abort(), []);

  async function run(label: string, operation: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const request = controller.current = new AbortController();
    setError('');
    setResponse('');
    setBusy(label);
    try {
      await operation(request.signal);
    } catch (err) {
      if (!request.signal.aborted) setError(errorText(err));
    } finally {
      if (controller.current === request) {
        controller.current = null;
        setBusy('');
      }
    }
  }

  function preview(next: ModelSpec) {
    setPrevious({ spec });
    setSpec(next);
  }

  function load(file: File) {
    void run('读取模型中', async signal => {
      const next = await importGlb(file, signal);
      if (signal.aborted) return;
      preview(next);
      if (!name.trim()) rename(Array.from(file.name.replace(/\.glb$/i, '')).slice(0, 32).join(''));
      setResponse(file.name + ' · 已读取模型，确认预览后保存到素材库。');
    });
  }

  function generate() {
    const request = prompt.trim();
    if (!request || request === prefix) return;
    void run(isSculta ? 'Sculta Rust CAD 引擎正在编译与四视角质检' : '编程模型正在构建物体', async signal => {
      const next = ModelSpecSchema.parse(await (isSculta
        ? rpc('model.sculta.generate', { projectId, prompt: request, ...(scultaCode.trim() ? { currentScript: scultaCode.trim() } : {}) }, { signal })
        : rpc('model.generate.one', { projectId, prompt: request, spec }, { signal })));
      if (signal.aborted) return;
      preview(next);
      if (next.scultaScript) setScultaCode(next.scultaScript);
      if (!name.trim()) rename(Array.from(request.replace(/\s+/g, ' ')).slice(0, 14).join(''));
      setResponse(isSculta ? 'Sculta 水密 GLB 已编译并完成预览，可继续微调脚本或保存入库。' : '预览已更新。可继续描述细节，或确认保存到素材库。');
      describe(prefix);
    });
  }

  function compileSculta() {
    const code = scultaCode.trim();
    if (!code) return;
    void run('Sculta 正在编译水密 GLB', async signal => {
      const res = await rpc<{ spec: ModelSpec; critiqueWarnings?: string[] }>('model.sculta.eval', { script: code, strict: false }, { signal });
      if (signal.aborted) return;
      const next = ModelSpecSchema.parse(res.spec);
      preview(next);
      const warnCount = res.critiqueWarnings?.length ?? 0;
      setResponse(warnCount ? `编译成功（提示 ${warnCount} 条工艺建议）。` : 'Sculta 水密 GLB 编译通过（0 工艺告警）。');
    });
  }

  function autoRig() {
    const src = spec?.base?.src;
    if (!src) return;
    void run('自动绑骨中', async signal => {
      const reply = await rpc<{ src: string; profile?: unknown; bones: number; triangles: number; clips: string[] }>(
        'model.rig.one', { src }, { signal });
      if (signal.aborted) return;
      if (!/^[a-f0-9]{64}$/.test(reply.src)) throw new Error('自动绑骨返回的模型编号无效');
      const profile = reply.profile === 'robe' ? 'robe' : 'biped';
      preview({ base: { src: reply.src }, parts: [] });
      setRig({ ...reply, profile, clips: Array.isArray(reply.clips) ? reply.clips : [] });
      setResponse('预览已切换为自动绑骨结果（' + rigKinds[profile] + '）。可还原上一步，或确认后保存到素材库。');
    });
  }

  function submit() {
    void run('保存中', async signal => {
      if (!deleting && !name.trim()) throw new Error('请填写模型名称');
      const cleanSeries = series.trim();
      const parsed = ModelAssetSchema.safeParse({ name, id, spec, ...(cleanSeries ? { series: cleanSeries } : {}) });
      if (!parsed.success) throw new Error(parsed.error.issues[0].message);
      if (!deleting && (!spec || spec !== checked)) throw new Error('请等模型预览加载成功');
      const revision = library.revision;
      const next = ModelLibrarySchema.parse(await (deleting
        ? rpc('model.delete.one', { id, revision }, { signal })
        : rpc('model.save.one', { asset: parsed.data, revision }, { signal })));
      if (signal.aborted) return;
      updated(next, deleting ? '已删除素材，已使用它的镜头保持原样。' : '已保存「' + name + '」。', deleting ? undefined : parsed.data);
      dialog.current?.close();
    });
  }

  const parts = spec?.parts ?? [];
  // 未调色、未加部件的原始静态 GLB 才能绑骨：刚导入的和素材库里已保存的都算。
  const riggable = !!spec && isRawGlb(spec);
  const rawGlb = riggable ? spec?.base?.src : undefined;
  const rigged = riggable && rig?.src === spec?.base?.src ? rig : undefined;
  function replacePart(index: number, part?: ModelPart) {
    const next = parts.slice();
    if (part) next[index] = part;
    else next.splice(index, 1);
    setSpec(spec?.base || next.length ? { ...spec, parts: next } : undefined);
  }

  const identityFields = <>
    <label>模型名称<input type="text" autoFocus={(task.mode === 'new' || task.mode === 'tripo') && !startPage} required
      value={name} maxLength={32} placeholder="例如，银色台灯" onChange={ev => rename(ev.target.value)} /></label>
    <label>所属项目（选填，留空为全局通用）<input type="text" value={series} maxLength={40} placeholder="如：极锋 S9 旗舰企划 / 夏雨夜宿"
      onChange={ev => setSeries(ev.target.value)} /></label>
    {tripoId && <small className="tripoId">Tripo 任务 ID <code>{tripoId}</code></small>}
  </>;

  const modelFields = <fieldset className={'modelLayout' + (importing ? ' importing' : '')} disabled={!!busy}>
    <div className="modelLook">
      {spec ? <Preview spec={spec} name={name} angle={angle} pitch={pitch} ready={ready} />
        : <div className="modelPreview empty">{task.mode === 'import' ? '选择 GLB 文件查看模型' : '输入描述后生成三维预览'}</div>}
      <div className="modelAngles"><label>旋转 · {angle}°<input type="range" min="-180" max="180" value={angle}
        disabled={!spec} onChange={ev => rotate(ev.target.valueAsNumber)} /></label>
        <label>俯仰 · {pitch}°<input type="range" min="-90" max="90" value={pitch}
          disabled={!spec} onChange={ev => tilt(ev.target.valueAsNumber)} /></label></div>
      {!importing && identityFields}
    </div>
    {importing && <div className="modelImport">
      <div className="modelFileField">
        <span className="modelFileLabel">自包含 GLB 文件 · 最大 300 MiB</span>
        <label className="modelFilePick">
          <input type="file" className="modelFileInput" accept=".glb,model/gltf-binary" disabled={!!busy} onChange={ev => {
            const file = ev.target.files?.[0];
            ev.target.value = '';
            if (file) { setFilename(file.name); load(file); }
          }} />
          <span className="modelFileBtn">{filename ? '重新选择' : '选择 GLB 文件'}</span>
          <span className={'modelFileName' + (filename ? ' hasFile' : '')}>{filename || '尚未选择文件'}</span>
        </label>
        <small>自包含单文件 GLB 2.0；读取后先检查预览，确认无误再保存到素材库。</small>
      </div>
      {identityFields}
    </div>}
    {!importing && <div className="modelBuild">
      {building ? <label>形状
        <select value={spec?.parts[0]?.shape ?? 'box'} onChange={ev => {
          const shape = ev.target.value as Shape;
          setSpec({ parts: [primitive(shape)] });
          if (!name.trim() || Object.values(shapes).includes(name as typeof shapes[Shape])) rename(shapes[shape]);
        }}>
          {Object.entries(shapes).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
        <small>基础形状可调颜色，保存后可在模型卡片继续编辑部件或绑骨。</small>
      </label> : <>
      <label>{spec ? '用自然语言编辑模型' : '描述想生成的模型'}
        <textarea rows={3} autoFocus={(task.mode === 'prompt' || task.mode === 'edit') && !startPage} value={prompt} maxLength={800}
          placeholder={spec ? '例如，把主体改成铜色，在顶部加一个圆环' : '例如，一座有三片红色扇叶的白色风车'}
          onChange={ev => describe(ev.target.value)} /></label>
      <div className="modelActions">
        <button type="button" className="assetPick" onClick={generate} disabled={!prompt.trim() || prompt.trim() === prefix}>
          {isSculta ? (spec ? 'AI 优化 Sculta CAD' : 'AI 生成 Sculta CAD') : (spec ? 'AI 修改模型' : 'AI 生成模型')}
        </button>
        {previous && <button type="button" onClick={() => {
          setSpec(previous.spec); setPrevious(undefined); setResponse('');
        }}>还原上一步</button>}
      </div>
      </>}
      {isSculta && !building && <details className="scultaEditor" open={Boolean(scultaCode)}>
        <summary>Sculta-Pipe 工业 CAD 脚本（支持 bevel / revolve / cut / radial）</summary>
        <textarea rows={5} value={scultaCode} placeholder={'# 例：revolve + bevel + cut 工业建模\nbody = revolve([(0,0),(0.3,0),(0.28,1.2),(0,1.2)], segs=48) | mat("titanium", color=(0.2,0.25,0.32), metallic=0.9, roughness=0.25) | smooth(35)'}
          onChange={ev => setScultaCode(ev.target.value)} />
        <div className="modelActions">
          <button type="button" disabled={!scultaCode.trim()} onClick={compileSculta}>立即编译 Sculta GLB</button>
        </div>
      </details>}
      {!building && <small>{isSculta ? '基于纯 Rust 水密 CAD 内核（Sculta 0.5），原生支持倒角、布尔挖孔、旋转放样与环形阵列。' : '调用已配置的编程模型先按整体构建工业参数几何（支持 lathe / extrude / rounded_box / polarCount）。'}{structure && spec?.base && '导入网格可调色、变形或添加部件。'}</small>}
      {spec?.review && <div className={'modelReviewBanner' + (spec.review.score >= 8 ? ' good' : '')}>
        <div className="modelReviewHead">
          <strong>★ M4 评价 {spec.review.score.toFixed(1)}/10</strong>
          <span>{spec.review.comment || (spec.review.score >= 8 ? '评价优异，保存后可一键分享上架' : '已完成四视角审查')}</span>
        </div>
        {spec.review.gates && <div className="modelReviewGates">
          {ADA_GATE_KEYS.map(key => {
            const val = spec.review!.gates![key];
            return <span key={key} className={'modelGatePill' + (val < ADA_MIN_GATE_SCORE ? ' warn' : '')}>
              {ADA_GATE_LABELS[key]} {val.toFixed(1)}
            </span>;
          })}
        </div>}
      </div>}
      {structure && riggable && <div className="modelActions">
        {rigged ? <>
          <small>自动绑骨 · {rigKinds[rigged.profile]} · {rigged.bones} 个关节 · {rigged.triangles} 个面 · 动作：{rigged.clips.join('、') || '无'}</small>
          <a className="minor" href={'/models/' + rigged.src + '.glb'}
            download={(name.trim() || '模型').replace(/[\\/:*?"<>|]/g, '_') + '.glb'}>导出 GLB</a>
        </> : <>
          <button type="button" aria-describedby={rigHelp} onClick={autoRig}>自动绑骨</button>
          <small id={rigHelp}>直立的全身人形，双臂斜张或平举。支持分开的衣物、头发和鞋子。原件不改。</small>
        </>}
      </div>}
      {structure && <>
      <div className="modelActions">
        <strong>{spec?.base ? '导入网格' : '几何部件'}{parts.length ? ' · ' + parts.length + (spec?.base ? ' 件附加' : ' 件') : ''}</strong>
        <select value="" aria-label="添加部件" disabled={parts.length >= MAX_MODEL_PARTS} onChange={ev => {
          const part = primitive(ev.target.value as Shape, Math.min(parts.length, 30));
          preview({ ...spec, parts: [...parts, part] });
        }}>
          <option value="" disabled>＋ 添加部件</option>
          {Object.entries(shapes).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
      </div>
      <div className="modelParts">
        {spec?.base && <div>
          <span>GLB 网格</span>
          <input type="color" aria-label="GLB 着色" value={spec.base.tint ?? '#ffffff'} onChange={ev =>
            setSpec({ ...spec, base: { ...spec.base!, tint: ev.target.value } })} />
          <button type="button" onClick={() => setSpec({ ...spec, base: { ...spec.base!, tint: undefined } })}>原色</button>
        </div>}
        {parts.map((part, index) => <div key={index}>
          <select aria-label={part.name + ' 形状'} value={part.shape} onChange={ev => {
            const shape = ev.target.value as Shape;
            const renamed = part.name === shapes[part.shape] ? shapes[shape] : part.name;
            replacePart(index, { ...part, shape, name: renamed });
          }}>
            {Object.entries(shapes).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
          </select>
          <span>{part.name === shapes[part.shape] ? '' : part.name}</span>
          <input type="color" aria-label={part.name + ' 颜色'} value={part.color}
            onChange={ev => replacePart(index, { ...part, color: ev.target.value })} />
          <button type="button" aria-label={'移除' + part.name} className="icon" onClick={() => replacePart(index)}><Icon name="close"/></button>
        </div>)}
      </div>
      </>}
    </div>}
  </fieldset>;

  return <dialog className={'assetForm modelForm' + (deleting ? ' deleting' : acquiring ? ' tripo' : importing ? ' importing' : '')} ref={dialog} aria-labelledby={inputId}
    onCancel={ev => { if (saving) ev.preventDefault(); }}>
    <header><h1 id={inputId}>{title}</h1>
      <button type="button" className="icon" aria-label="关闭模型编辑" disabled={saving} onClick={() => dialog.current?.close()}><Icon name="close"/></button>
    </header>
    {acquiring ? <TripoForm close={() => dialog.current?.close()} preview={({ model, name, taskId, credits }) => {
      setSpec(model);
      rename(name);
      setTripoId(taskId);
      setResponse('已取回 GLB。' + (credits === undefined ? '' : '此任务消耗 ' + credits + ' 积分。') + '确认预览后保存到素材库。');
    }} /> : <form noValidate onSubmit={ev => { ev.preventDefault(); submit(); }}>
      {deleting ? <p>确定删除「{name}」？已使用它的镜头会保留原模型。</p>
        : rawGlb && !importing && !building ? <CharacterPreview src={rawGlb} key={rawGlb} projectId={projectId} settingsLabel="模型编辑"
            startOnSettings={(task.mode === 'edit' || task.mode === 'tripo') && !startPage} initialPage={startPage}>
            {modelFields}
          </CharacterPreview> : modelFields}
      {error && <p role="alert">{error}</p>}
      <p role="status">{busy ? busy + '…' : response}</p>
      <footer>
        {busy && !saving && <button type="button" onClick={() => controller.current?.abort()}>停止</button>}
        <button type="button" disabled={saving} autoFocus={deleting} onClick={() => dialog.current?.close()}>取消</button>
        <button type="submit" className={deleting ? 'assetDanger' : 'primary'}
          disabled={!!busy || (!deleting && (!spec || spec !== checked))}>{deleting ? '确认删除' : existing ? '保存为新版本' : '保存到素材库'}</button>
      </footer>
    </form>}
  </dialog>;
}

const repositories = [
  ['Khronos · GLB 示例', 'KhronosGroup/glTF-Sample-Assets'],
  ['KayKit · 家具', 'KayKit-Game-Assets/KayKit-Furniture-Bits-1.0'],
  ['KayKit · 太空基地', 'KayKit-Game-Assets/KayKit-Space-Base-Bits-1.0'],
];

type Picker = { close(): void; index: number; direct?: { id: string; asset: ModelAsset; part?: string } };

export function ModelLibrary({ e, picker, seriesFilter = '' }: { e: Editor; picker?: Picker; seriesFilter?: string }) {
  const ref = useNativeDialog(() => picker?.close());
  const [library, update] = useState<Catalog>();
  const [error, setError] = useState('');
  const [status, report] = useState('');
  const [query, search] = useState('');
  const [refresh, reload] = useState(0);
  const direct = picker?.direct;
  const [task, edit] = useState<Task | undefined>(() => direct ? { mode: 'edit', asset: direct.asset, part: direct.part } : undefined);
  const uid = useId();
  useEffect(() => {
    const request = new AbortController();
    setError('');
    report('');
    update(undefined);
    rpc('model.list.all', {}, { signal: request.signal })
      .then(data => { if (!request.signal.aborted) update(ModelLibrarySchema.parse(data)); })
      .catch(err => { if (!request.signal.aborted) setError(errorText(err)); });
    return () => request.abort();
  }, [refresh]);
  const [target, setTarget] = useState<string | undefined>(direct?.id);
  const [compare, setCompare] = useState<Comparison>();
  const [director, setDirector] = useState<ModelAsset>();
  const [sharing, setSharing] = useState<ModelAsset>();
  const [studio, setStudio] = useState<ModelAsset>();
  const [directed, recall] = useState<Record<string, DirectorRecord>>({});
  const current = useRef(e);
  current.current = e;
  const index = picker?.index ?? 0;
  const picking = !!picker && !direct;
  // 选择器里的目标是所选镜头，素材库页面则是播放头所在的镜头。
  const directedAt = directorTargetIndex(e.project, e.frame, picker?.index);
  const shot = e.project.shots[index];
  const models = picker ? shot.models3d ?? [] : [];
  const source = useSourceModel(picker ? shot.placed.animation?.id : undefined);
  const live = shot.placed.animation?.live;
  const original = live?.asset ?? source?.meta?.asset ?? (direct?.id === 'source' ? direct.asset : undefined);
  const selected = target ?? (original ? 'source' : models[0]?.id ?? '');
  const instance = models.find(c => c.id === selected);
  const before = selected === 'source' ? original : instance?.asset;
  const full = models.length >= MAX_MODELS_PER_SHOT;
  // 使用场景默认只显示当前项目与全局通用模型，跨项目模型需先在素材库显式克隆；管理页保留所有。
  const projectSeries = seriesFilter || e.project.series?.name || '';
  const inScope = (asset: ModelAsset) => picker
    ? !asset.series || (!!projectSeries && asset.series === projectSeries)
    : !seriesFilter || asset.series === seriesFilter;
  const hiddenOther = (picker && library?.assets.filter(a => !inScope(a)).length) || 0;
  const filtered = library?.assets.filter(a =>
    inScope(a)
    && (a.name + ' ' + (a.series ?? '')).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const paged = useAssetPager(filtered, `models:${filtered?.length ?? 'x'}:${library ? 1 : 0}`);

  function addIndependent(asset: ModelAsset) {
    if (!picker) return;
    if (full) { setError('本镜已有 ' + MAX_MODELS_PER_SHOT + ' 件模型，请先在编辑台移除一个物体。'); return; }
    const project = e.project;
    try {
      const next = withModels(project, shot, [...models, newModelClip(shot, asset)]);
      e.commit(next);
      e.setFrame(layout(project.shots)[index].start + Math.floor(shot.frames / 2));
      e.toast('已将「' + asset.name + '」添加到第 ' + (index + 1) + ' 镜，可撤销。');
      ref.current?.close();
    } catch (err) {
      setError(errorText(err));
    }
  }

  function choose(asset: ModelAsset) {
    // 使用场景默认一步当作独立物体加入并可撤销；只有直接编辑入口的显式替换才进入比对。
    if (picking) { addIndependent(asset); return; }
    const compatible = selected !== 'source' || (original?.spec.base && original.spec.base.src === asset.spec.base?.src);
    const replacing = picker && compatible && before;
    setCompare({ current: replacing || undefined, target: replacing ? selected : undefined, next: asset, shot });
  }

  async function apply(signal: AbortSignal, onProgress?: (progress: RenderProgress) => void) {
    if (!compare || !picker) return;
    const asset = compare.next;
    const project = e.project;
    if (compare.shot !== shot) throw new Error('目标镜头已改变，请重新选择');
    let next;
    if (compare.target === 'source') {
      next = await replaceSource(project, shot, asset, signal, { onProgress });
    } else if (compare.target) {
      next = patchModel(project, shot, compare.target, { asset });
    } else {
      next = withModels(project, shot, [...models, newModelClip(shot, asset)]);
    }
    if (signal.aborted) return;
    if (current.current.project !== project) throw new Error('项目已改变，请重新核对并应用');
    e.commit(next);
    if (!live || compare.target !== 'source') e.setFrame(layout(project.shots)[index].start + Math.floor(shot.frames / 2));
    e.toast('已更新镜头 ' + (index + 1) + ' 的建模，可撤销');
    ref.current?.close();
  }

  const listing = <>
    {picker && !picking && <>
      <div className="modelTarget">
        <label>镜头 {index + 1} · 编辑对象
          <select value={selected} onChange={ev => setTarget(ev.target.value)}>
            {original && <option value="source">原建模 · {original.name}</option>}
            {models.map((c, i) => <option key={c.id} value={c.id}>物体 {i + 1} · {c.asset.name}</option>)}
            <option value="">＋ 添加独立物体</option>
          </select>
        </label>
        {before && <button type="button" className="assetPick" disabled={!library}
          onClick={() => edit({ mode: 'edit', asset: before, part: selected === direct?.id ? direct.part : undefined })}>查看 / 编辑{selected === 'source' ? '原建模' : '模型'}</button>}
      </div>
      {source?.error && <p role="alert">{source.error}</p>}
      {before && <div className="modelCurrent">
        <Preview spec={before.spec} name={before.name} />
        <div><strong>{before.name}</strong>
          <p>查看模型，输入修改要求并保存新版本，再与当前模型比对。</p>
          {instance && <button type="button" className="assetPick" onClick={() => e.commit(patchModel(e.project, shot, instance.id, { hidden: !instance.hidden }))}>
            {instance.hidden ? '显示此模型' : '隐藏此模型'}</button>}
          {selected === 'source' && <small>{live ? '同源版本会直接更新 3D 实时场景。' : '同源版本可重渲原场景，'}其他素材将作为独立物体添加。</small>}
        </div>
      </div>}
      {!before && <p>{full ? '本镜已有 8 件模型，请先选择要替换的物体。' : '选择素材或创建模型，保存后预览并添加到镜头。'}</p>}
    </>}
    {picker && <p className="modelPickSource">来源 · {projectSeries ? `项目「${projectSeries}」与全局通用模型` : '全局通用模型'}{shot ? ' · 第 ' + (index + 1) + ' 镜' : ''}{hiddenOther > 0 ? ` · 已隐藏其他项目 ${hiddenOther} 件` : ''}</p>}
    <div className="assetTools">
      <input type="search" aria-label="搜索 3D 模型" placeholder="搜索 3D 模型" value={query} onChange={ev => { search(ev.target.value); paged.reset(); }}/>
      <button type="button" onClick={() => reload(refresh + 1)}>刷新</button>
      {!picking && <>
      <button type="button" disabled={!library} onClick={() => edit({ mode: 'import' })}>导入 GLB</button>
      <button type="button" className="assetPick" disabled={!library} onClick={() => edit({ mode: 'sculta' })}>Sculta CAD</button>
      <button type="button" className="assetPick" disabled={!library} onClick={() => edit({ mode: 'prompt' })}>AI 建模</button>
      <button type="button" className="assetPick" aria-haspopup="dialog" disabled={!library} onClick={() => edit({ mode: 'tripo' })}>Tripo AI</button>
      <button type="button" className="primary" disabled={!library} onClick={() => edit({ mode: 'new' })}><Icon name="plus"/>新建物体</button>
      </>}
    </div>
    {!picking && <div className="modelLinks">开源模型
      {repositories.map(([name, repo]) => <a key={name} href={'https://github.com/' + repo} target="_blank" rel="noreferrer">{name} ↗</a>)}
      <small>请核对许可，建议导入自包含单文件 GLB 2.0。</small>
    </div>}
    {error ? <p role="alert">{error}</p> : <p role="status">{!library ? '读取中…' : status ||
      (filtered?.length ? (picking ? '选择模型后点「添加到本镜」直接加入，可撤销。' + (hiddenOther ? `其他项目 ${hiddenOther} 件模型请先在素材库克隆到本项目。` : '') : '编辑会保存为新版本，已有镜头保持原样。') : query ? '没有匹配的模型。' : picking ? (hiddenOther ? `当前项目与全局暂无可用模型；其他项目 ${hiddenOther} 件模型请先在素材库克隆到本项目。` : '尚无可用模型，请回模型库创建或导入。') : '尚无模型。可新建基础物体、导入文件或用自然语言生成。')}</p>}
    <AssetPager page={paged.page} pages={paged.pages} change={paged.change} />
    <div className="assetResults" ref={paged.resultsRef}>
      <div className="assetGrid">
        {paged.visible.map(asset => {
          const rawGlb = isRawGlb(asset.spec);
          return <article key={asset.id} className={asset.id === before?.id ? 'assetCurrent' : ''}>
            <Preview spec={asset.spec} name={asset.name} />
            <h3>
              <span>{asset.name}</span>
              {asset.series && <span className="assetSeriesTag">{asset.series}</span>}
            </h3>
            <small>
              {asset.spec.base ? 'GLB · 导入模型' : '参数模型 · ' + asset.spec.parts.length + ' 个部件'}
              {asset.spec.review && <em className={'modelM4Badge' + (asset.spec.review.score >= 8 ? ' good' : '')}> · ★ M4 {asset.spec.review.score.toFixed(1)}</em>}
            </small>
            {directorSupported(asset.spec) && <small className="directorStatus">
              三维导演 · {directorCardStatus(directed[asset.id])}</small>}
            {rawGlb && !picking && <div className="assetActions" role="group" aria-label="预览、检查与修复">
              <button type="button" onClick={() => edit({ mode: 'edit', asset, initialPage: 'preview' })}>预览</button>
              <button type="button" onClick={() => edit({ mode: 'edit', asset, initialPage: 'report' })}>检查</button>
              <button type="button" onClick={() => edit({ mode: 'edit', asset, initialPage: 'repair' })}>修复</button>
            </div>}
            <div className="assetCommands">
              {picking ? <button type="button" className="primary assetPick" disabled={full}
                title={full ? '本镜已有 ' + MAX_MODELS_PER_SHOT + ' 件模型' : undefined}
                onClick={() => choose(asset)}>添加到本镜</button> : <>
              {picker && <button type="button" className="assetPick" disabled={!before && full} onClick={() => choose(asset)}>
                {before && (selected !== 'source' || before.spec.base?.src === asset.spec.base?.src) ? '比对 / 替换' : '查看 / 添加'}
              </button>}
              {directorSupported(asset.spec) && <button type="button" className="assetPick" aria-haspopup="dialog"
                onClick={() => setDirector(asset)}>三维导演</button>}
              <button type="button" aria-haspopup="dialog" onClick={() => setStudio(asset)}>3D 资产编辑台</button>
              <button type="button" aria-haspopup="dialog" onClick={() => setSharing(asset)}>分享上架</button>
              <button type="button" onClick={() => edit({ mode: 'edit', asset })}>查看 / 编辑</button>
              <button type="button" className="assetDelete" onClick={() => edit({ mode: 'delete', asset })}>删除</button>
              </>}
            </div>
          </article>;
        })}
      </div>
    </div>
    {task && library && <ModelForm task={task} library={library} projectId={e.project.id}
      defaultSeries={seriesFilter || e.project.series?.name} close={() => edit(undefined)}
      updated={(next, message, asset) => { update(next); report(message); search(''); if (asset && picker) choose(asset); }} />}
    {director && !picking && <ModelDirector key={director.id} asset={director} e={e} index={directedAt} record={directed[director.id]}
      remember={next => recall({ ...directed, [director.id]: next })} close={() => setDirector(undefined)} />}
    {studio && !picking && <AssetStudio asset={studio} modelSrc={studio.spec.base?.src} library={library}
      onClose={() => setStudio(undefined)}
      onSaved={(next, message) => { update(next); report(message); search(''); }} />}
    {sharing && !picking && <ShareModelDialog asset={sharing} defaultScene={e.project.series?.name || e.project.name}
      close={() => setSharing(undefined)}
      onShared={item => report('已分享上架「' + item.name + '」至服务区' + (item.creditsCost === 0 ? '（免费共享）' : item.creditsCost ? '（' + item.creditsCost + ' 积分档）' : '') + '。')} />}
  </>;
  const body = compare ? <ModelComparison value={compare} close={() => setCompare(undefined)} apply={apply}
    render={(asset, angle, pitch) => <Preview spec={asset.spec} name={asset.name} angle={angle} pitch={pitch} />} /> : listing;
  return picker ? <dialog ref={ref} aria-labelledby={uid} className="assetLibrary modelLibrary">
    <header><h1 id={uid}>{picking ? '添加到第 ' + (index + 1) + ' 镜' : '编辑建模'}</h1><button type="button" className="icon" aria-label="关闭模型库" onClick={() => ref.current?.close()}><Icon name="close"/></button></header>
    {body}
  </dialog> : <div className="modelLibrary">{body}</div>;
}
