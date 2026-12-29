import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CharacterDesign } from '@vmaker/shared';
import {
  briefProblem, buildCharacter, encodePanoramaSheet, generateDesign, importDesign, normalizeOutfit,
  outfitChoices, PANORAMA_FORMATS, preferredLayout, readReferenceFile, saveCharacterModel,
  sheetSize, SHEET_HEIGHT, SHEET_WIDTH, type SheetFormat,
} from './characterDesign';
import { AtlasViewer } from './AtlasPreview';
import { CharacterPreview } from './CharacterPreview';
import { errorText } from './projectUtils';
import { Icon } from './ui';
import './CharacterDesigner.css';

const looks = [[1, '主装', 0], [2, '递物', 4], [3, '跑步', 5], [4, '蹲身', 6]] as const;
const styles = [['robe', '长袍'], ['casual', '日常装']] as const;

type PickedImage = { file: File; url: string; width: number; height: number };

type PreviewPage = 'preview' | 'report' | 'repair';

type DesignProps = {
  title: string; projectId?: string; initial?: CharacterDesign; initialPage?: PreviewPage;
  disabled: boolean; saving: boolean;
  pending: (request?: AbortController) => void;
  generated: (design: CharacterDesign) => void;
  save: (design: CharacterDesign) => void;
  close: () => void;
  localImport?: boolean;
  children: ReactNode;
};

export function CharacterDesigner({ title, projectId, initial, initialPage, disabled, saving, pending, generated, save, close, localImport = false, children }: DesignProps) {
  const uid = useId();
  const [brief, describe] = useState(initial?.brief ?? '');
  const [reference, setReference] = useState<string>();
  const [picked, setPicked] = useState<PickedImage>();
  const [design, review] = useState(initial);
  const [editing, edit] = useState(!initial);
  const [look, setLook] = useState<CharacterDesign['look']>(initial?.look ?? 1);
  const [style, setStyle] = useState<CharacterDesign['style']>(initial?.style ?? 'robe');
  const [outfit, setOutfit] = useState<number>(() =>
    initial?.layout ? normalizeOutfit(initial.layout, initial.outfit) : 0);
  const [format, setFormat] = useState<SheetFormat>(() =>
    initial ? (initial.layout ?? 'basic') : 'atlas126');
  const [layoutPreset, setLayoutPreset] = useState(false);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [notice, report] = useState('');
  const text = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const active = useRef<AbortController>();
  const previewUrl = useRef('');
  const designLayout = design?.layout;
  const savedSheetSize = sheetSize(designLayout);
  const sheet = design ? '/media/' + design.sheet + '.jpg' : '';
  const changed = design ? !!design.src && (design.layout
    ? outfit !== normalizeOutfit(design.layout, design.outfit)
    : look !== design.look || style !== design.style) : false;
  const src = changed ? undefined : design?.src;
  const input = !design || editing;
  const locked = disabled || !!busy;
  const localMode = localImport && input && !design;
  const formatOptions: { value: SheetFormat; label: string }[] = localMode
    ? [
      { value: 'atlas126', label: PANORAMA_FORMATS.atlas126 },
      { value: 'legacy108', label: PANORAMA_FORMATS.legacy108 },
    ]
    : [
      { value: 'atlas126', label: PANORAMA_FORMATS.atlas126 },
      ...((picked || format === 'legacy108') ? [{ value: 'legacy108' as const, label: PANORAMA_FORMATS.legacy108 }] : []),
      { value: 'basic', label: PANORAMA_FORMATS.basic },
    ];
  const formatHint = localMode
    ? format === 'legacy108'
      ? '108 格为 12 列 × 9 行全景图（4096×3072），仅本机导入。'
      : '126 格为 18 列 × 7 行全景图（5120×3328），仅本机导入。'
    : format === 'legacy108'
      ? '108 格仅支持本机导入。已选生图服务将生成 126 格。'
      : format === 'basic'
        ? '基础设计图保留原 7×3 版式，仅由已选生图服务生成，不支持本机直接导入。'
        : '126 格为 18 列 × 7 行全景图。';

  useEffect(() => () => {
    active.current?.abort();
    if (previewUrl.current) {
      URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = '';
    }
  }, []);
  useEffect(() => {
    if (input) text.current?.focus();
    else heading.current?.focus();
  }, [input]);

  async function run(message: string, operation: (signal: AbortSignal) => Promise<void>) {
    if (disabled || active.current) return;
    const request = active.current = new AbortController();
    pending(request);
    setBusy(message);
    setProblem('');
    report('');
    try {
      await operation(request.signal);
    } catch (err) {
      if (!request.signal.aborted) report(errorText(err));
    } finally {
      active.current = undefined;
      pending();
      setBusy('');
    }
  }

  function releasePreview() {
    if (!previewUrl.current) return;
    URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = '';
  }

  function applyDesign(next: CharacterDesign) {
    review(next);
    setLook(next.look);
    setStyle(next.style);
    setFormat(next.layout ?? 'basic');
    setOutfit(next.layout ? normalizeOutfit(next.layout, next.outfit) : 0);
    setLayoutPreset(false);
  }

  function selectedDesign(): CharacterDesign | undefined {
    if (!design) return undefined;
    const layout = design.layout;
    if (layout) {
      return {
        ...design, style: 'casual', look: 1, layout,
        outfit: normalizeOutfit(layout, outfit),
      };
    }
    return { ...design, look, style };
  }

  function upload(file: File) {
    void run('正在本机读取参考图', async signal => {
      const preview = await readReferenceFile(file);
      if (signal.aborted) return;
      const url = URL.createObjectURL(file);
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = url;
      setPicked({ file, url, width: preview.width, height: preview.height });
      setReference(preview.reference);
      setFormat(preferredLayout(preview.width, preview.height));
      setLayoutPreset(true);
      setProblem('');
    });
  }

  function removeReference() {
    releasePreview();
    setPicked(undefined);
    setReference(undefined);
    setProblem('');
    report('');
    setFormat(design?.layout ?? (design ? 'basic' : 'atlas126'));
    setLayoutPreset(false);
  }

  function directUse() {
    if (!picked || (format !== 'atlas126' && format !== 'legacy108')) return;
    const layout = format;
    const file = picked.file;
    void run('正在本机处理全景图', async signal => {
      const imported = await encodePanoramaSheet(file, signal, layout);
      if (signal.aborted) return;
      const next = await importDesign(layout, imported, signal, brief);
      if (signal.aborted) return;
      applyDesign(next);
      generated(next);
      edit(false);
    });
  }

  function generate() {
    if (locked) return;
    const reason = briefProblem(brief, reference);
    if (reason) {
      setProblem(reason);
      text.current?.focus();
      return;
    }
    const h3Layout = format === 'basic' ? undefined : 'atlas126';
    void run('已选生图服务正在生成设计图', async signal => {
      const next = await generateDesign(brief, reference, projectId, signal, h3Layout);
      if (signal.aborted) return;
      applyDesign(next);
      generated(next);
      edit(false);
    });
  }

  function build() {
    const current = selectedDesign();
    if (!current) return;
    void run('正在本机拟合人物并验证动作', async signal => {
      const next = await buildCharacter(current, signal);
      if (signal.aborted) return;
      review(next);
      if (next.layout) {
        setFormat(next.layout);
        setOutfit(normalizeOutfit(next.layout, next.outfit));
      }
    });
  }

  function changeOutfit(value: number) {
    if (!designLayout) return;
    setOutfit(normalizeOutfit(designLayout, value));
    report('');
  }

  function restoreModel() {
    if (!design) return;
    if (design.layout) setOutfit(normalizeOutfit(design.layout, design.outfit));
    else { setLook(design.look); setStyle(design.style); }
    report('');
  }

  const descriptionField = <>
    <label htmlFor={uid + 'brief'}>人物描述（最多 500 字）</label>
    <textarea ref={text} name="brief" id={uid + 'brief'} rows={picked ? 2 : 4} value={brief} maxLength={500}
      aria-invalid={!!problem} aria-describedby={uid + (problem ? 'problem' : 'help')}
      placeholder="例如，年轻女剑客，黑发高束，穿月白长袍，腰系深蓝织带。"
      onChange={e => { describe(e.target.value); setProblem(''); }}/>
    {problem && <p id={uid + 'problem'} role="alert">{problem}</p>}
  </>;
  const formatField = <div className="characterFormat">
    <label htmlFor={uid + 'format'}>设计图格式</label>
    <select id={uid + 'format'} name="layout" value={format}
      aria-describedby={uid + 'formatHint' + (layoutPreset ? ' ' + uid + 'layoutPreset' : '')}
      onChange={event => { setFormat(event.target.value as SheetFormat); setLayoutPreset(false); setProblem(''); report(''); }}>
      {formatOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
    {layoutPreset && <p id={uid + 'layoutPreset'}>已按图片比例预选，请核对分组；可直接修改。</p>}
    <p id={uid + 'formatHint'}>{formatHint}</p>
  </div>;
  const feeNote = <p id={uid + 'fee'} className="characterFee">
    {localMode ? '仅在本机读取设定图并拟合骨骼，不调用生图模型，不消耗额度。'
      : picked ? '本地导入不消耗额度；AI 生成设定图调用 1 次生图模型。' : 'AI 生成设定图调用 1 次生图模型，3D 拟合在本机完成。'}
  </p>;

  const fields = designLayout ? <fieldset className="characterOutfit" disabled={locked}>
    <legend>选择服装</legend>
    <label htmlFor={uid + 'outfit'}>服装套装</label>
    <select id={uid + 'outfit'} name="outfit" value={outfit}
      onChange={event => changeOutfit(Number(event.target.value))}>
      {outfitChoices(designLayout).map(option =>
        <option key={option.value} value={option.value}>{option.value} {option.label}</option>)}
    </select>
    <p>取自全景图对应服装三视图；更换服装后需重新建模再保存。</p>
  </fieldset> : <>
    <fieldset className="characterLooks" disabled={locked}>
      <legend>选择造型</legend>
      {looks.map(([n, name, column]) => <label key={n} htmlFor={uid + n}>
        <span style={{ backgroundImage: 'url(' + sheet + ')', backgroundPositionX: column * 100 / 6 + '%' }} />
        <input type="radio" id={uid + n} name="look" value={n} checked={look === n}
          onChange={() => { setLook(n); report(''); }} />{n} {name}
      </label>)}
    </fieldset>
    <fieldset className="characterStyles" disabled={locked}>
      <legend>服装类型</legend>
      {styles.map(([key, name]) => <label key={key} htmlFor={uid + key}>
        <input type="radio" id={uid + key} name="style" value={key} checked={style === key}
          onChange={() => { setStyle(key); report(''); }} />{name}
      </label>)}
    </fieldset>
  </>;
  const buildActions = <>
    {changed && <button type="button" disabled={locked} onClick={restoreModel}>恢复原模型</button>}
    <button type="button" className={src ? 'minor' : 'primary'} disabled={locked} onClick={build}>
      {design?.src ? '重新在本地建模' : '确认设计图，本地建模'}
    </button>
    <p>{src ? '保存人物后，在编辑台的「对象」页签添加人物，再为当前镜头选择动作。'
      : changed ? (designLayout ? '已更换服装，请重新建模后保存。' : '已更换造型或服装类型，请重新建模后保存。') : '也可以先保存设计图，稍后再从人物卡继续建模。'}</p>
  </>;
  const sheetView = designLayout ? <AtlasViewer src={sheet} width={savedSheetSize.width} height={savedSheetSize.height}
    layout={designLayout} alt="人物全景设计图，打开原图查看细节" />
    : !src && <a className="characterSheet" href={sheet} target="_blank" rel="noreferrer">
      <img src={sheet} width={SHEET_WIDTH} height={SHEET_HEIGHT} alt="人物设计图，打开原图查看细节" />
    </a>;
  const sheetLinks = <div className="characterLinks">
    <a href={sheet} target="_blank" rel="noreferrer"><Icon name="full" />放大设计图</a>
    {src && <a href={'/models/' + src + '.glb'} download>下载 GLB</a>}
    <button type="button" disabled={locked} onClick={() => { edit(true); report(''); }}>修改设定并重绘</button>
  </div>;

  return <form className="characterDesigner" aria-labelledby={title} onSubmit={event => {
    event.preventDefault();
    if (locked || input || changed) return;
    const next = selectedDesign();
    if (next) save(next);
  }}>
    {input ? <fieldset disabled={locked} className="characterInput">
      <legend>{localMode ? '导入本机完整设定图' : '人物设定'}</legend>
      {!localMode && <p id={uid + 'help'} className="characterHelp">整张设定图可直接建模。普通照片可交给已选生图服务补全视角。</p>}
      {localMode && !picked ? <div className="characterLocalImport">
        <p id={uid + 'help'} className="characterHelp">仅在本机读取完整全景人物设定图并继续建模，不调用生图模型、不消耗额度。仅支持 126 格（18 列 × 7 行，5120×3328）或旧 108 格（12 列 × 9 行，4096×3072）；普通照片或定妆照不是完整设定图。</p>
        <label htmlFor={uid + 'localSheet'}>完整设定图文件（JPG、PNG 或 WebP）</label>
        <input id={uid + 'localSheet'} name="localSheet" type="file" accept="image/jpeg,image/png,image/webp"
          aria-describedby={uid + 'help'}
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) upload(file);
          }}/>
      </div> : picked ? <div className="characterPicked">
        <div className="characterReference">
          <AtlasViewer src={picked.url} width={picked.width} height={picked.height}
            layout={format === 'atlas126' || format === 'legacy108' ? format : undefined}
            alt="人物全景参考图预览，打开原图查看细节" />
          <div className="characterReferenceInfo">
            <p title={picked.file.name}>{picked.file.name}</p>
            <button type="button" onClick={removeReference}>移除参考图</button>
          </div>
        </div>
        <div className="characterControls">
          {localMode ? <>
            {formatField}
            <div className="characterImportActions">
              <button type="button" className="primary" disabled={format === 'basic'}
                aria-describedby={uid + 'fee'} onClick={directUse}>直接用这张图</button>
            </div>
            {feeNote}
          </> : <>
            {descriptionField}
            {formatField}
            <div className="characterImportActions">
              <button type="button" className="primary" disabled={format === 'basic'}
                aria-describedby={uid + (format === 'basic' ? 'formatHint' : 'fee')} onClick={directUse}>直接用这张图</button>
              <button type="button" aria-describedby={uid + 'fee'} onClick={generate}>
                <Icon name="spark"/>用已选生图服务生成设计图
              </button>
            </div>
            {feeNote}
          </>}
          {design?.src && <p>重绘成功后，需根据新图重新建模。</p>}
        </div>
      </div> : <>
        {descriptionField}
        <label htmlFor={uid + 'reference'}>人物参考图（JPG、PNG 或 WebP，可选全景图或人物照片）</label>
        <input id={uid + 'reference'} name="reference" type="file" accept="image/jpeg,image/png,image/webp"
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) upload(file);
          }}/>
        {initial && <p>素材库不保存参考图，按原图重绘时请重新选择文件。</p>}
        {formatField}
        {feeNote}
        {design?.src && <p>重绘成功后，需根据新图重新建模。</p>}
      </>}
    </fieldset> : src ? <>
      <h2 ref={heading} tabIndex={-1} className="srOnly">3D 人物预览</h2>
      <CharacterPreview src={src} key={src} design={design && design.src === src ? design : undefined}
        projectId={projectId} settingsLabel="人物设定" initialPage={initialPage}>
        <div className="characterOptions">
          {fields}
          {buildActions}
          {children}
          <div className="characterSheetBlock">
            {sheetView}
            {sheetLinks}
          </div>
        </div>
      </CharacterPreview>
    </> : <div className="characterReview">
      <div>
        <h2 ref={heading} tabIndex={-1}>确认设计图</h2>
        {sheetView}
        {sheetLinks}
      </div>
      <div className="characterOptions">
        {fields}
        {buildActions}
        {children}
      </div>
    </div>}
    {notice && <p role="alert">{notice}</p>}
    <div role="status">{busy && <><progress aria-label={busy}/>{busy}…</>}</div>
    <footer>
      {busy ? <button type="button" className="minor" onClick={() => active.current?.abort()}>取消本次操作</button> : <>
        <button type="button" disabled={saving} onClick={close}>取消</button>
        {input && design && <button type="button" onClick={() => { edit(false); report(''); }}>返回原设计</button>}
        {input ? (picked || localMode ? null : <button type="button" disabled={locked} className="primary" aria-describedby={uid + 'fee'} onClick={generate}>
          <Icon name="spark"/>{design ? '用已选生图服务重绘设计图' : '用已选生图服务生成设计图'}
        </button>) : <button type="submit" disabled={locked || !!changed} className={src ? 'primary' : 'minor'}>
          {saving ? '保存中…' : design?.src ? '保存人物' : '保存设计图草稿'}
        </button>}
      </>}
    </footer>
  </form>;
}

export function SaveCharacterModel({ name, src }: { name: string; src: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  async function store() {
    if (active.current) return;
    const request = active.current = new AbortController();
    setBusy(true);
    setError('');
    try {
      const result = await saveCharacterModel(name, src, request.signal);
      if (!request.signal.aborted) setSaved(result);
    } catch (err) {
      if (!request.signal.aborted) setError(errorText(err));
    } finally {
      setBusy(false);
      active.current = undefined;
    }
  }
  return <>
    <button type="button" className="assetPick" disabled={busy} onClick={() => void store()}>
      {busy ? '转存中…' : '存入 3D 模型库'}
    </button>
    {error ? <p role="alert">{error}</p> : saved && <p role="status">已存为「{saved}」。在分镜稿中点击「编辑建模」即可添加。</p>}
  </>;
}
