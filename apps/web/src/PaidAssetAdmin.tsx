import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { ModelSpec } from '@vmaker/shared';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { Preview, importGlb, isRawGlb } from './ModelGlb';
import './PaidAssetAdmin.css';

export type PaidItem = {
  id: string; name: string; kind: 'model' | 'scene';
  priceCents: number; size: number; description: string; owned: boolean; listed: boolean;
  tags?: string[]; sceneName?: string; creditsCost?: number; authorEmail?: string; m4Score?: number;
};

export const kindLabels = { model: '3D 模型', scene: '3D 场景' } as const;

export function formatPrice(priceCents: number) {
  const cents = Number.isFinite(priceCents) ? Math.max(0, Math.round(priceCents)) : 0;
  return '¥' + (cents / 100).toFixed(2);
}

export function formatSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit += 1; } while (value >= 1024 && unit < units.length - 1);
  return (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)) + ' ' + units[unit];
}

export function parseYuanToCents(raw: string): { cents: number } | { error: string } {
  const text = raw.trim();
  if (!text) return { error: '请输入价格。' };
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    return { error: /^\d+\.\d{3,}$/.test(text) ? '价格最多保留两位小数。' : '请输入大于 0 的金额，最多两位小数。' };
  }
  const [whole, fraction = ''] = text.split('.');
  const cents = BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
  if (cents <= 0n) return { error: '价格必须大于 0 元。' };
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return { error: '金额超出可支持范围。' };
  return { cents: Number(cents) };
}

const CONTROL_CHARS = /\p{Cc}/u;

function validateName(raw: string) {
  const value = raw.trim();
  if (!value) return '请输入素材名称（1–120 个字符）。';
  if (CONTROL_CHARS.test(value)) return '素材名称不能包含控制字符。';
  if (value.length > 120) return '素材名称不能超过 120 个字符。';
  return '';
}

function validateDescription(raw: string, required: boolean) {
  const value = raw.trim();
  if (!value) return required ? '请输入素材简介（1–2000 个字符）。' : '';
  if (CONTROL_CHARS.test(value)) return '素材简介不能包含控制字符。';
  if (value.length > 2000) return '素材简介不能超过 2000 个字符。';
  return '';
}

function validatePrice(raw: string) {
  const result = parseYuanToCents(raw);
  return 'error' in result ? result.error : '';
}

function formatYuan(cents: number) {
  return (Math.max(0, Math.round(Number.isFinite(cents) ? cents : 0)) / 100).toFixed(2);
}

type RawModel = { id: string; name: string; src: string };

function extractRawModels(raw: unknown): RawModel[] {
  const assets = raw && typeof raw === 'object' && Array.isArray((raw as { assets?: unknown }).assets)
    ? (raw as { assets: unknown[] }).assets : [];
  const models: RawModel[] = [];
  for (const entry of assets) {
    const asset = entry as { id?: unknown; name?: unknown; spec?: unknown } | null;
    const spec = asset?.spec as ModelSpec | undefined;
    if (!spec || !Array.isArray(spec.parts) || !spec.base) continue;
    if (!isRawGlb(spec)) continue;
    const src = spec.base.src;
    if (!/^[a-f0-9]{64}$/.test(src) || models.some(model => model.src === src)) continue;
    models.push({
      id: typeof asset?.id === 'string' ? asset.id : src,
      name: typeof asset?.name === 'string' && asset.name.trim() ? asset.name : '未命名模型',
      src,
    });
  }
  return models;
}

type PublishField = 'source' | 'name' | 'price' | 'description';
type PublishErrors = Partial<Record<PublishField, string>>;
type EditField = 'name' | 'price' | 'description';
type EditErrors = Partial<Record<EditField, string>>;

function PublishForm({ onPublished }: { onPublished: () => void }) {
  const uid = useId();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'model' | 'scene'>('model');
  const [price, setPrice] = useState('');
  const [description, setDescription] = useState('');
  const [src, setSrc] = useState('');
  const [previewSpec, setPreviewSpec] = useState<ModelSpec>();
  const [sourceLabel, setSourceLabel] = useState('');
  const [reading, setReading] = useState('');
  const [errors, setErrors] = useState<PublishErrors>({});
  const [phase, setPhase] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string }>();
  const [libraryModels, setLibraryModels] = useState<RawModel[]>();
  const [libraryError, setLibraryError] = useState('');
  const [libraryLoading, setLibraryLoading] = useState(false);
  const sourceRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  const descRef = useRef<HTMLTextAreaElement>(null);
  const importRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLibraryLoading(true);
    setLibraryError('');
    rpc<unknown>('model.list.all', {}, { signal: controller.signal })
      .then(raw => { if (!controller.signal.aborted) setLibraryModels(extractRawModels(raw)); })
      .catch(err => {
        if (controller.signal.aborted) return;
        setLibraryModels([]);
        setLibraryError(errorText(err));
      })
      .finally(() => { if (!controller.signal.aborted) setLibraryLoading(false); });
    return () => controller.abort();
  }, []);

  useEffect(() => () => { importRef.current?.abort(); }, []);

  const clearMessage = () => { if (message) setMessage(undefined); };
  const setFieldError = (field: PublishField, text: string) =>
    setErrors(previous => ({ ...previous, [field]: text }));

  const chooseLibrary = (value: string) => {
    if (!value.trim()) return;
    const chosen = libraryModels?.find(model => model.src === value);
    if (!chosen) return;
    importRef.current?.abort();
    importRef.current = null;
    setReading('');
    setSrc(chosen.src);
    setPreviewSpec({ base: { src: chosen.src }, parts: [] });
    setSourceLabel('本机模型库：' + chosen.name);
    setName(Array.from(chosen.name).slice(0, 120).join(''));
    setErrors(previous => ({ ...previous, source: '', name: '' }));
    clearMessage();
  };

  const loadFile = async (file: File) => {
    importRef.current?.abort();
    const controller = new AbortController();
    importRef.current = controller;
    setReading('正在读取并校验 GLB…');
    setErrors(previous => ({ ...previous, source: '' }));
    clearMessage();
    setSrc('');
    setPreviewSpec(undefined);
    setSourceLabel(file.name);
    try {
      const spec = await importGlb(file, controller.signal);
      if (controller.signal.aborted || importRef.current !== controller) return;
      const imported = spec.base?.src;
      if (!imported || !/^[a-f0-9]{64}$/.test(imported)) throw new Error('导入服务返回的 GLB 编号无效');
      setSrc(imported);
      setPreviewSpec(spec);
      setSourceLabel(file.name + ' · ' + formatSize(file.size));
      const base = file.name.replace(/\.glb$/i, '').trim();
      if (base) {
        setName(Array.from(base).slice(0, 120).join(''));
        setErrors(previous => ({ ...previous, name: '' }));
      }
      setReading('');
    } catch (err) {
      if (controller.signal.aborted) return;
      setReading('');
      setSourceLabel('');
      setFieldError('source', errorText(err));
      sourceRef.current?.focus();
    } finally {
      if (importRef.current === controller) importRef.current = null;
    }
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) void loadFile(file);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current) return;
    if (reading) {
      setMessage({ kind: 'error', text: '模型仍在读取校验中，请稍候再上架。' });
      return;
    }
    const trimmedName = name.trim();
    const finalDescription = description.trim() || trimmedName || kindLabels[kind];
    const result = parseYuanToCents(price);
    const nextErrors: PublishErrors = {
      source: src ? '' : '请选择 .glb 文件或本机模型库中的原始 GLB。',
      name: validateName(name),
      price: 'error' in result ? result.error : '',
      description: validateDescription(finalDescription, true),
    };
    setErrors(nextErrors);
    if (nextErrors.source) { sourceRef.current?.focus(); return; }
    if (nextErrors.name) { nameRef.current?.focus(); return; }
    if (nextErrors.price) { priceRef.current?.focus(); return; }
    if (nextErrors.description) { descRef.current?.focus(); return; }
    if ('error' in result) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(undefined);
    setPhase('正在上传 GLB 至 Relay 并上架…');
    try {
      const reply = await rpc<{ item?: { id?: unknown; name?: unknown; priceCents?: unknown } }>(
        'team.admin.publish',
        { src, name: trimmedName, kind, priceCents: result.cents, description: finalDescription },
      );
      const item = reply?.item;
      if (!item || typeof item.id !== 'string' || !item.id) throw new Error('上架服务未返回素材编号');
      const savedName = typeof item.name === 'string' && item.name ? item.name : trimmedName;
      const savedPrice = typeof item.priceCents === 'number' ? item.priceCents : result.cents;
      setMessage({
        kind: 'ok',
        text: '已上架「' + savedName + '」（编号 ' + item.id + '，售价 ' + formatPrice(savedPrice) + '）。',
      });
      setSrc('');
      setPreviewSpec(undefined);
      setSourceLabel('');
      setReading('');
      setName('');
      setKind('model');
      setPrice('');
      setDescription('');
      setErrors({});
      onPublished();
    } catch (err) {
      setMessage({ kind: 'error', text: errorText(err) });
    } finally {
      busyRef.current = false;
      setBusy(false);
      setPhase('');
    }
  };

  const selectedLibrarySrc = previewSpec?.base?.src && libraryModels?.some(model => model.src === previewSpec.base?.src)
    ? previewSpec.base.src : '';
  const fileId = uid + '-file';
  const fileHintId = uid + '-file-hint';
  const sourceErrorId = uid + '-source-error';
  const libraryId = uid + '-library';
  const nameId = uid + '-name';
  const nameErrorId = uid + '-name-error';
  const priceId = uid + '-price';
  const priceHintId = uid + '-price-hint';
  const priceErrorId = uid + '-price-error';
  const descId = uid + '-description';
  const descHintId = uid + '-desc-hint';
  const descErrorId = uid + '-desc-error';
  const headingId = uid + '-heading';

  return <form className="paidAdminForm" onSubmit={submit} noValidate aria-labelledby={headingId}>
    <div className="paidAdminFormHead">
      <h3 id={headingId}>上架新素材</h3>
      <p className="paidAdminHint">上架会把原始 GLB 发送至 Relay 保存；提交后不能更换原件，请核对预览、类别与价格。</p>
    </div>
    <div className="paidAdminField">
      <label htmlFor={fileId}>选择 .glb 文件</label>
      <input ref={sourceRef} id={fileId} name="glbFile" type="file" accept=".glb,model/gltf-binary"
        className="paidAdminFile" disabled={busy}
        aria-invalid={errors.source ? true : undefined}
        aria-describedby={errors.source ? fileHintId + ' ' + sourceErrorId : fileHintId}
        onChange={onFileChange} />
      <p id={fileHintId} className="paidAdminHint">自包含 GLB，最大 300 MiB；选择后立即校验并生成预览。</p>
      {errors.source && <p id={sourceErrorId} className="paidFieldError" role="alert">{errors.source}</p>}
    </div>
    <div className="paidAdminField">
      <label htmlFor={libraryId}>或从本机模型库选择原始 GLB</label>
      <select id={libraryId} name="libraryModel" value={selectedLibrarySrc}
        disabled={busy || !!reading || libraryLoading} onChange={event => chooseLibrary(event.target.value)}>
        <option value="">{libraryLoading ? '正在读取本机模型库…'
          : !libraryModels?.length ? '本机模型库暂无原始 GLB' : '不选择本机模型库'}</option>
        {libraryModels?.map(model => <option key={model.id + model.src} value={model.src}>
          {model.name} · {model.id}
        </option>)}
      </select>
      {libraryError && <p className="paidAdminHint" role="status">本机模型库读取失败：{libraryError}；仍可直接选择 .glb 文件。</p>}
    </div>
    <div className="paidAdminPreviewWrap">
      {previewSpec
        ? <div className="paidAdminPreview"><Preview spec={previewSpec} name={name || '模型'} /></div>
        : <p className="paidAdminNoPreview">选择 GLB 后在此显示三维预览</p>}
      {sourceLabel && <p className="paidAdminHint">当前模型：{sourceLabel}</p>}
      {reading && <p className="paidAdminStatus" role="status">{reading}</p>}
    </div>
    <div className="paidAdminField">
      <label htmlFor={nameId}>名称</label>
      <input ref={nameRef} id={nameId} name="name" type="text" value={name} required
        autoComplete="off" disabled={busy} placeholder="选择文件后自动填写，可修改"
        aria-invalid={errors.name ? true : undefined}
        aria-describedby={errors.name ? nameErrorId : undefined}
        onChange={event => { setName(event.target.value); setFieldError('name', ''); clearMessage(); }}
        />
      {errors.name && <p id={nameErrorId} className="paidFieldError" role="alert">{errors.name}</p>}
    </div>
    <fieldset className="paidAdminField paidKindField">
      <legend>类别</legend>
      <div className="paidKindChoice">
        {(['model', 'scene'] as const).map(value =>
          <label key={value}>
            <input type="radio" name="kind" value={value} checked={kind === value} disabled={busy}
              onChange={() => { setKind(value); clearMessage(); }} />
            {kindLabels[value]}
          </label>)}
      </div>
    </fieldset>
    <div className="paidAdminField">
      <label htmlFor={priceId}>价格（元）</label>
      <input ref={priceRef} id={priceId} name="priceYuan" type="text" inputMode="decimal" value={price}
        required autoComplete="off" disabled={busy} placeholder="例如 19.90，最多两位小数"
        aria-invalid={errors.price ? true : undefined}
        aria-describedby={errors.price ? priceHintId + ' ' + priceErrorId : priceHintId}
        onChange={event => { setPrice(event.target.value); setFieldError('price', ''); clearMessage(); }}
        />
      <p id={priceHintId} className="paidAdminHint">最多两位小数，提交时换算为分。</p>
      {errors.price && <p id={priceErrorId} className="paidFieldError" role="alert">{errors.price}</p>}
    </div>
    <div className="paidAdminField">
      <label htmlFor={descId}>简介（可选）</label>
      <textarea ref={descRef} id={descId} name="description" value={description} rows={3} disabled={busy}
        placeholder="不填时默认使用名称补齐"
        aria-invalid={errors.description ? true : undefined}
        aria-describedby={errors.description ? descHintId + ' ' + descErrorId : descHintId}
        onChange={event => { setDescription(event.target.value); setFieldError('description', ''); clearMessage(); }}
        />
      <p id={descHintId} className="paidAdminHint">留空时默认用名称补齐，最多 2000 个字符。</p>
      {errors.description && <p id={descErrorId} className="paidFieldError" role="alert">{errors.description}</p>}
    </div>
    {phase && <p className="paidAdminStatus" role="status">{phase}</p>}
    {message && <p className={message.kind === 'error' ? 'paidAdminAlert' : 'paidAdminStatus'}
      role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
    <div className="paidAdminSubmitRow">
      <button type="submit" className="primary paidAdminSubmit" disabled={busy || !!reading} aria-busy={busy}>
        {reading ? '校验模型中…' : busy ? '上架中…' : '确认上架'}
      </button>
    </div>
  </form>;
}

function EditForm({ item, onCancel, onSaved }: {
  item: PaidItem; onCancel: () => void; onSaved: (name: string) => void;
}) {
  const uid = useId();
  const [name, setName] = useState(item.name);
  const [kind, setKind] = useState<'model' | 'scene'>(item.kind);
  const [price, setPrice] = useState(formatYuan(item.priceCents));
  const [description, setDescription] = useState(item.description);
  const [errors, setErrors] = useState<EditErrors>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string }>();
  const nameRef = useRef<HTMLInputElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  const descRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);

  const setFieldError = (field: EditField, text: string) =>
    setErrors(previous => ({ ...previous, [field]: text }));

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    const result = parseYuanToCents(price);
    const nextErrors: EditErrors = {
      name: validateName(name),
      price: 'error' in result ? result.error : '',
      description: validateDescription(description, true),
    };
    setErrors(nextErrors);
    if (nextErrors.name) { nameRef.current?.focus(); return; }
    if (nextErrors.price) { priceRef.current?.focus(); return; }
    if (nextErrors.description) { descRef.current?.focus(); return; }
    if ('error' in result) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const reply = await rpc<{ ok?: unknown }>('team.admin.edit', {
        itemId: item.id, name: trimmedName, kind, priceCents: result.cents, description: trimmedDescription,
      });
      if (!reply || reply.ok !== true) throw new Error('保存失败，服务未确认修改');
      onSaved(trimmedName);
    } catch (err) {
      setMessage({ kind: 'error', text: errorText(err) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const headingId = uid + '-edit-heading';
  const nameId = uid + '-edit-name';
  const nameErrorId = uid + '-edit-name-error';
  const priceId = uid + '-edit-price';
  const priceHintId = uid + '-edit-price-hint';
  const priceErrorId = uid + '-edit-price-error';
  const descId = uid + '-edit-description';
  const descHintId = uid + '-edit-desc-hint';
  const descErrorId = uid + '-edit-desc-error';

  return <form className="paidAdminForm" onSubmit={submit} noValidate aria-labelledby={headingId}>
    <div className="paidAdminFormHead">
      <h3 id={headingId}>编辑素材</h3>
      <p className="paidAdminHint">编号 {item.id} · {formatSize(item.size)}。无需重新上传文件，已售原件不可更换。</p>
    </div>
    <div className="paidAdminField">
      <label htmlFor={nameId}>名称</label>
      <input ref={nameRef} id={nameId} name="name" type="text" value={name} required
        autoComplete="off" disabled={busy} aria-invalid={errors.name ? true : undefined}
        aria-describedby={errors.name ? nameErrorId : undefined}
        onChange={event => { setName(event.target.value); setFieldError('name', ''); if (message) setMessage(undefined); }}
        />
      {errors.name && <p id={nameErrorId} className="paidFieldError" role="alert">{errors.name}</p>}
    </div>
    <fieldset className="paidAdminField paidKindField">
      <legend>类别</legend>
      <div className="paidKindChoice">
        {(['model', 'scene'] as const).map(value =>
          <label key={value}>
            <input type="radio" name="kind" value={value} checked={kind === value} disabled={busy}
              onChange={() => { setKind(value); if (message) setMessage(undefined); }} />
            {kindLabels[value]}
          </label>)}
      </div>
    </fieldset>
    <div className="paidAdminField">
      <label htmlFor={priceId}>价格（元）</label>
      <input ref={priceRef} id={priceId} name="priceYuan" type="text" inputMode="decimal" value={price}
        required autoComplete="off" disabled={busy} aria-invalid={errors.price ? true : undefined}
        aria-describedby={errors.price ? priceHintId + ' ' + priceErrorId : priceHintId}
        onChange={event => { setPrice(event.target.value); setFieldError('price', ''); if (message) setMessage(undefined); }}
        />
      <p id={priceHintId} className="paidAdminHint">最多两位小数，提交时换算为分。</p>
      {errors.price && <p id={priceErrorId} className="paidFieldError" role="alert">{errors.price}</p>}
    </div>
    <div className="paidAdminField">
      <label htmlFor={descId}>简介</label>
      <textarea ref={descRef} id={descId} name="description" value={description} rows={3} required disabled={busy}
        aria-invalid={errors.description ? true : undefined}
        aria-describedby={errors.description ? descHintId + ' ' + descErrorId : descHintId}
        onChange={event => { setDescription(event.target.value); setFieldError('description', ''); if (message) setMessage(undefined); }}
        />
      <p id={descHintId} className="paidAdminHint">1–2000 个字符。</p>
      {errors.description && <p id={descErrorId} className="paidFieldError" role="alert">{errors.description}</p>}
    </div>
    {message && <p className="paidAdminAlert" role="alert">{message.text}</p>}
    <div className="paidAdminSubmitRow">
      <button type="submit" className="primary paidAdminSubmit" disabled={busy} aria-busy={busy}>
        {busy ? '保存中…' : '保存修改'}
      </button>
      <button type="button" disabled={busy} onClick={onCancel}>取消编辑</button>
    </div>
  </form>;
}

function CreditsTopUpForm() {
  const uid = useId();
  const [email, setEmail] = useState('');
  const [delta, setDelta] = useState(100);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string }>();

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const trimmed = email.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed)) {
      setMsg({ kind: 'error', text: '请输入有效的用户邮箱。' });
      return;
    }
    setBusy(true);
    setMsg(undefined);
    try {
      const res = await rpc<{ ok: true; credits: number }>('team.admin.credits', {
        email: trimmed, delta, reason: '管理员充值',
      });
      setMsg({ kind: 'ok', text: `已为 ${trimmed} 充值 ${delta} 积分，当前余额 ${res.credits} 积分。` });
      setEmail('');
    } catch (err) {
      setMsg({ kind: 'error', text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return <form className="paidAdminForm" style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--edge)' }} onSubmit={submit} noValidate>
    <div className="paidAdminFormHead">
      <h3>用户积分充值</h3>
      <p className="paidAdminHint">按邮箱发放积分，用户可直接兑换创作者分享的 3D 模型与场景。</p>
    </div>
    <div className="paidAdminField">
      <label htmlFor={uid + '-email'}>用户邮箱</label>
      <input id={uid + '-email'} type="email" value={email} disabled={busy} placeholder="user@example.com"
        onChange={ev => { setEmail(ev.target.value); setMsg(undefined); }} />
    </div>
    <div className="paidAdminActions">
      {[50, 100, 500].map(val => (
        <button key={val} type="button" className={delta === val ? 'primary' : ''} disabled={busy}
          onClick={() => setDelta(val)}>+{val} 积分</button>
      ))}
      <button type="submit" className="primary" disabled={busy || !email.trim()}>
        {busy ? '充值中…' : `确认充值 +${delta}`}
      </button>
    </div>
    {msg && <p className={msg.kind === 'error' ? 'paidAdminAlert' : 'paidAdminStatus'} role={msg.kind === 'error' ? 'alert' : 'status'}>{msg.text}</p>}
  </form>;
}

export function PaidAssetAdmin({ items, catalogError, refreshing, onRefresh, onBack }: {
  items: PaidItem[] | undefined; catalogError: string; refreshing: boolean;
  onRefresh: () => void; onBack: () => void;
}) {
  const uid = useId();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<PaidItem | null>(null);
  const [pendingUnlistId, setPendingUnlistId] = useState<string | null>(null);
  const [listingId, setListingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string }>();
  const listingRef = useRef(false);

  const listedCount = items?.filter(item => item.listed).length ?? 0;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = items?.filter(item =>
    !normalizedQuery
    || item.name.toLocaleLowerCase().includes(normalizedQuery)
    || item.id.toLocaleLowerCase().includes(normalizedQuery));
  const searchId = uid + '-search';
  const listHeadingId = uid + '-list-heading';

  const setListed = async (item: PaidItem, listed: boolean) => {
    if (listingRef.current) return;
    listingRef.current = true;
    setListingId(item.id);
    setNotice(undefined);
    try {
      const reply = await rpc<{ ok?: unknown }>('team.admin.listing', { itemId: item.id, listed });
      if (!reply || reply.ok !== true) throw new Error('操作失败，服务未确认上架状态');
      setPendingUnlistId(null);
      setNotice(listed
        ? { kind: 'ok', text: '已重新上架「' + item.name + '」，新买家可见并可开通。' }
        : { kind: 'ok', text: '已下架「' + item.name + '」，已购用户保留授权并可继续下载。' });
      onRefresh();
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err) });
    } finally {
      listingRef.current = false;
      setListingId(null);
    }
  };

  return <div className="paidAdminPage">
    <header className="paidAdminHead">
      <div>
        <h2>上架管理</h2>
        <p>发布 GLB 模型与场景，编辑名称、类别、价格和简介；已购授权保留，已售原件不可更换。</p>
      </div>
      <div className="paidAdminHeadActions">
        <button type="button" disabled={refreshing} onClick={onRefresh}>{refreshing ? '刷新中…' : '刷新目录'}</button>
        <button type="button" onClick={onBack}>返回付费素材</button>
      </div>
    </header>
    <div className="paidAdminLayout">
      <section className="paidAdminPanel" aria-labelledby={listHeadingId}>
        <div className="paidAdminPanelHead">
          <h3 id={listHeadingId}>目录素材</h3>
          <span className="paidAdminCount">{items
            ? '共 ' + items.length + ' 件 · 在售 ' + listedCount + ' · 已下架 ' + (items.length - listedCount)
            : '正在读取'}</span>
        </div>
        <search className="paidAdminSearch">
          <label htmlFor={searchId}>检索名称或编号</label>
          <input id={searchId} name="catalogSearch" type="search" value={query}
            placeholder="输入名称或素材编号" autoComplete="off"
            onChange={event => { setQuery(event.target.value); }} />
        </search>
        {notice && <p className={notice.kind === 'error' ? 'paidAdminAlert' : 'paidAdminStatus'}
          role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>}
        {catalogError && <p className="paidAdminAlert" role="alert">付费素材目录读取失败：{catalogError}</p>}
        {!items && !catalogError && <p className="paidAdminStatus" role="status">正在读取付费素材目录…</p>}
        {items?.length === 0 && <div className="paidAdminEmpty">
          <p role="status">目录中还没有付费素材。</p>
          <p>在右侧选择 GLB 并填写价格即可首次上架。</p>
        </div>}
        {!!items?.length && filtered?.length === 0 && <p className="paidAdminHint" role="status">没有匹配的素材，请调整名称或编号。</p>}
        {!!filtered?.length && <ul className="paidAdminList">
          {filtered.map(item => {
            const unlisted = !item.listed;
            const rowBusy = listingId === item.id;
            const anyBusy = listingId !== null;
            return <li key={item.id} className={'paidAdminItem' + (unlisted ? ' paidAdminItemOff' : '')}>
              <div className="paidAdminItemTop">
                <div className="paidAdminItemInfo">
                  <strong>{item.name}</strong>
                  <p className="paidAdminItemMeta">
                    {kindLabels[item.kind]} · {formatPrice(item.priceCents)} · {formatSize(item.size)} · 编号 {item.id}
                  </p>
                  <p className="paidAdminItemDesc">{item.description}</p>
                </div>
                <span className={unlisted ? 'paidBadge paidBadgeUnlisted' : 'paidBadge paidBadgeOwned'}>
                  {unlisted ? '已下架' : '在售'}
                </span>
              </div>
              {pendingUnlistId === item.id ? <div className="paidAdminConfirm" role="group" aria-label={'确认下架 ' + item.name}>
                <p>下架「{item.name}」后，新买家将看不到且不能新开通授权；已购用户保留授权并仍可继续下载。确认下架？</p>
                <div className="paidAdminActions">
                  <button type="button" className="assetDanger" disabled={anyBusy}
                    onClick={() => { void setListed(item, false); }}>
                    {rowBusy ? '处理中…' : '确认下架'}
                  </button>
                  <button type="button" disabled={anyBusy} onClick={() => setPendingUnlistId(null)}>取消</button>
                </div>
              </div> : <div className="paidAdminItemActions">
                <button type="button" disabled={anyBusy}
                  onClick={() => { setEditing(item); setPendingUnlistId(null); setNotice(undefined); }}>编辑</button>
                {unlisted
                  ? <button type="button" disabled={anyBusy}
                    onClick={() => { void setListed(item, true); }}>
                    {rowBusy ? '处理中…' : '重新上架'}
                  </button>
                  : <button type="button" className="assetDanger" disabled={anyBusy}
                    onClick={() => { setPendingUnlistId(item.id); setNotice(undefined); }}>下架</button>}
              </div>}
            </li>;
          })}
        </ul>}
      </section>
      <section className="paidAdminPanel" aria-label="素材录入">
        {editing
          ? <EditForm key={editing.id} item={editing} onCancel={() => setEditing(null)}
            onSaved={savedName => {
              setEditing(null);
              setNotice({ kind: 'ok', text: '已保存「' + savedName + '」的修改。' });
              onRefresh();
            }} />
          : <PublishForm onPublished={onRefresh} />}
        <CreditsTopUpForm />
      </section>
    </div>
  </div>;
}
