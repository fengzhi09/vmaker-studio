import { useEffect, useId, useState, type FormEvent } from 'react';
import { MusicModelNameSchema, MusicSettingsSchema } from '@vmaker/shared';
import type { MusicProvider, MusicSettings, MusicSettingsSave, UrlMusicProvider } from '@vmaker/shared';
import { rpc } from './rpc';
import './MusicSettings.css';

export type { MusicProvider, MusicSettings, MusicSettingsSave, UrlMusicProvider } from '@vmaker/shared';

const urlProviders: UrlMusicProvider[] = ['ace-step', 'minimax-compatible'];
export const isUrlProvider = (provider: MusicProvider): provider is UrlMusicProvider =>
  provider === 'ace-step' || provider === 'minimax-compatible';

const musicCards: { id: 'mcode' | 'official' | 'local'; label: string; hint: string }[] = [
  { id: 'mcode', label: 'MCODE Agent', hint: '使用本机 MCODE Agent · MiniMax 音乐' },
  { id: 'official', label: 'MiniMax API', hint: '使用 MiniMax API 密钥或现有绑定' },
  { id: 'local', label: '本地模型', hint: 'ACE-Step 原生或兼容接口 · 可配置第二种' },
];

const protocolOptions: { id: UrlMusicProvider; label: string }[] = [
  { id: 'ace-step', label: 'ACE-Step 原生' },
  { id: 'minimax-compatible', label: '兼容接口 · /v1/music_generation' },
];

const URL_ERROR = '音乐服务地址无效，仅支持不含凭据、查询串和片段的 HTTP 或 HTTPS 地址';

function validMusicUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  if (!authority || authority.includes('@')) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname
      && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

export function providerLabel(provider: MusicProvider, model?: string) {
  if (provider === 'mcode') return 'MCODE Agent · 音乐';
  if (provider === 'official') return 'MiniMax API · 音乐';
  if (provider === 'minimax-compatible') return '本地模型 · 兼容接口' + (model ? ' · ' + model : '');
  return provider === 'ace-step' ? '本地模型 · ACE-Step 原生' : provider;
}

function parseSettings(raw: unknown): MusicSettings {
  return MusicSettingsSchema.parse(raw);
}

export type MusicSettingsState =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; settings: MusicSettings };

export function useMusicSettings() {
  const [state, setState] = useState<MusicSettingsState>({ kind: 'loading' });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    rpc<unknown>('music.settings.get', {}, { signal: controller.signal })
      .then(raw => {
        if (!controller.signal.aborted) setState({ kind: 'ready', settings: parseSettings(raw) });
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setState({ kind: 'failed', message: err instanceof Error ? err.message : '读取音乐设置失败' });
        }
      });
    return () => controller.abort();
  }, [version]);
  const reload = () => setVersion(value => value + 1);
  const update = (settings: MusicSettings) => setState({ kind: 'ready', settings });
  return { state, reload, update };
}

const ACE_STEP_DEFAULT_URL = 'http://127.0.0.1:8001';
const ACE_STEP_PRESETS = [
  { value: '', label: '服务默认（ACE-Step 1.5）' },
  { value: 'acestep-v15-turbo', label: 'acestep-v15-turbo（快速推荐）' },
  { value: 'acestep-v15-sft', label: 'acestep-v15-sft（精调人声）' },
  { value: 'acestep-v15-base', label: 'acestep-v15-base（基础模型）' },
] as const;

function defaultDrafts(settings: MusicSettings): Record<UrlMusicProvider, { url: string; model: string }> {
  return {
    'ace-step': {
      url: settings.profiles['ace-step']?.url ?? '',
      model: settings.profiles['ace-step']?.model ?? '',
    },
    'minimax-compatible': {
      url: settings.profiles['minimax-compatible']?.url ?? '',
      model: settings.profiles['minimax-compatible']?.model || 'music-2.6',
    },
  };
}

type FieldErrors = { url?: string; model?: string; apiKey?: string };

export function MusicSettingsEditor({
  settings, onSaved, onBack,
}: {
  settings: MusicSettings;
  onSaved: (settings: MusicSettings) => void;
  onBack?: () => void;
}) {
  const id = useId();
  const [provider, setProvider] = useState<MusicProvider>(settings.provider);
  const [protocol, setProtocol] = useState<UrlMusicProvider>(isUrlProvider(settings.provider) ? settings.provider : 'ace-step');
  const [profiles, setProfiles] = useState<MusicSettings['profiles']>(settings.profiles);
  const [drafts, setDrafts] = useState(() => defaultDrafts({ ...settings, profiles: settings.profiles }));
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState('');
  const [saved, setSaved] = useState('');
  const [saving, setSaving] = useState(false);

  const custom = isUrlProvider(provider);
  const draft = custom ? drafts[provider] : undefined;
  const savedProfile = custom ? profiles[provider] : undefined;
  const urlChanged = !!(custom && savedProfile?.url && draft?.url.trim() !== savedProfile.url);

  function selectProvider(next: MusicProvider) {
    setProvider(next);
    if (next === 'ace-step' && !drafts['ace-step'].url.trim()) {
      setDrafts(prev => ({ ...prev, 'ace-step': { ...prev['ace-step'], url: ACE_STEP_DEFAULT_URL } }));
    }
    setApiKey('');
    setClearKey(false);
    setErrors({});
    setFormError('');
    setSaved('');
  }

  function selectProtocol(next: UrlMusicProvider) {
    setProtocol(next);
    if (isUrlProvider(provider)) selectProvider(next);
  }

  function editDraft(field: 'url' | 'model', value: string) {
    if (!isUrlProvider(provider)) return;
    setDrafts(prev => ({ ...prev, [provider]: { ...prev[provider], [field]: value } }));
    setErrors(prev => ({ ...prev, [field]: undefined }));
    setFormError('');
    setSaved('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaved('');
    setFormError('');
    const form = event.currentTarget;
    const nextErrors: FieldErrors = {};
    if (isUrlProvider(provider)) {
      const current = drafts[provider];
      if (!current.url.trim()) nextErrors.url = '请填写服务地址';
      else if (!validMusicUrl(current.url)) nextErrors.url = URL_ERROR;
      const model = current.model.trim();
      if (model && !MusicModelNameSchema.safeParse(model).success) {
        nextErrors.model = '模型名只能包含字母、数字、点、下划线、冒号和连字符，且不能像密钥';
      }
    }
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      const first = (['url', 'model', 'apiKey'] as const).find(field => nextErrors[field]);
      if (first) (form.elements.namedItem(first) as HTMLElement | null)?.focus();
      return;
    }
    setErrors({});
    const payload: MusicSettingsSave = { revision: settings.revision, provider };
    if (isUrlProvider(provider)) {
      const current = drafts[provider];
      const url = current.url.trim();
      const model = current.model.trim() || (provider === 'minimax-compatible' ? 'music-2.6' : '');
      payload.url = url;
      payload.model = model;
      const key = apiKey.trim();
      if (key) payload.apiKey = key;
      else if (clearKey) payload.clearKey = true;
    }
    setSaving(true);
    try {
      const updated = parseSettings(await rpc<unknown>('music.settings.save', payload));
      setProfiles(updated.profiles);
      setDrafts(defaultDrafts(updated));
      setProvider(updated.provider);
      if (isUrlProvider(updated.provider)) setProtocol(updated.provider);
      setApiKey('');
      setClearKey(false);
      setErrors({});
      const updatedModel = updated.provider === 'minimax-compatible'
        ? (updated.profiles['minimax-compatible']?.model || 'music-2.6') : undefined;
      setSaved('已保存并设为默认：' + providerLabel(updated.provider, updatedModel));
      onSaved(updated);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存音乐设置失败');
    } finally {
      setSaving(false);
    }
  }

  const describedBy = (field: 'url' | 'model') => {
    const parts = [id + '-' + field + '-hint'];
    if (errors[field]) parts.push(id + '-' + field + '-error');
    return parts.join(' ');
  };

  return <form className="musicSettings" method="post" noValidate aria-label="音乐模型设置" onSubmit={save}>
    <fieldset className="musicProviders">
      <legend>音乐来源</legend>
      <div className="musicProviderGrid">
        {musicCards.map(option => {
          const local = option.id === 'local';
          const active = local ? custom : provider === option.id;
          const connected = local && !!(profiles['ace-step']?.url || profiles['minimax-compatible']?.url);
          return <label key={option.id} className={'musicProviderCard' + (active ? ' active' : '')}>
            <input type="radio" name={id + '-provider'} value={option.id} checked={active}
              autoFocus={active} disabled={saving}
              onChange={() => selectProvider(option.id === 'mcode' ? 'mcode' : option.id === 'official' ? 'official' : protocol)} />
            <span>
              <b>{option.label}</b>
              <small>{option.hint}</small>
            </span>
            {connected && <em>已保存</em>}
          </label>;
        })}
      </div>
    </fieldset>
    {provider === 'official' && <p className="musicHint" role="status">
      MiniMax API、MCODE Agent 与本地模型均可选择，保存后按所选来源切换。
    </p>}
    {custom && <div className="musicProtocol">
      <label htmlFor={id + '-protocol'}>服务协议
        <select id={id + '-protocol'} name="protocol" value={protocol} disabled={saving}
          onChange={event => selectProtocol(event.target.value as UrlMusicProvider)}>
          {protocolOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </label>
    </div>}
    {custom && draft && <>
      <div className="musicFields">
        <label htmlFor={id + '-url'}>服务地址（必填）
          <input id={id + '-url'} name="url" type="url" required inputMode="url" autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="none"
            value={draft.url} disabled={saving} aria-invalid={!!errors.url} aria-describedby={describedBy('url')}
            placeholder={provider === 'ace-step' ? 'http://127.0.0.1:8001' : 'http://127.0.0.1:8002'}
            onChange={event => editDraft('url', event.target.value)} />
        </label>
        <small id={id + '-url-hint'} className="musicHint">
          {provider === 'ace-step'
            ? '例如 http://127.0.0.1:8001，可填写 ACE-Step 服务根地址或反向代理地址。'
            : '按 /v1/music_generation 协议调用，例如 http://127.0.0.1:8002，或完整生成地址 https://api.example.com/v1/music_generation；支持反向代理。'}
        </small>
        {errors.url && <p id={id + '-url-error'} className="musicError" role="alert">{errors.url}</p>}
        {provider === 'ace-step' && (
          <label htmlFor={id + '-model-preset'}>常用模型预设
            <select id={id + '-model-preset'} disabled={saving}
              value={ACE_STEP_PRESETS.some(p => p.value === draft.model.trim()) ? draft.model.trim() : '__custom__'}
              onChange={event => {
                if (event.target.value !== '__custom__') editDraft('model', event.target.value);
              }}>
              {ACE_STEP_PRESETS.map(item => <option key={item.value || 'default'} value={item.value}>{item.label}</option>)}
              {!ACE_STEP_PRESETS.some(p => p.value === draft.model.trim()) && <option value="__custom__">自定义：{draft.model.trim()}</option>}
            </select>
          </label>
        )}
        <label htmlFor={id + '-model'}>{provider === 'ace-step' ? '模型（选填）' : '模型（默认 music-2.6）'}
          <input id={id + '-model'} name="model" type="text" autoComplete="off" spellCheck={false}
            value={draft.model} disabled={saving} aria-invalid={!!errors.model} aria-describedby={describedBy('model')}
            placeholder={provider === 'ace-step' ? '留空使用服务默认' : 'music-2.6'}
            onChange={event => editDraft('model', event.target.value)} />
        </label>
        <small id={id + '-model-hint'} className="musicHint">
          {provider === 'ace-step' ? '留空即使用 ACE-Step 服务默认模型。' : '实际模型由该服务提供；留空保存时按默认 music-2.6 处理。'}
        </small>
        {errors.model && <p id={id + '-model-error'} className="musicError" role="alert">{errors.model}</p>}
        <label htmlFor={id + '-key'}>API Key（选填）
          <input id={id + '-key'} name="apiKey" type="password" autoComplete="off" spellCheck={false}
            value={apiKey} disabled={saving}
            placeholder={savedProfile?.hasKey && !clearKey ? '已保存，留空保持不变；输入新值可替换' : '可留空，仅提交到本机服务保存'}
            onChange={event => { setApiKey(event.target.value); if (event.target.value) setClearKey(false); setFormError(''); setSaved(''); }} />
        </label>
        <small className="musicHint">API Key 只提交给本机服务保存，不写入浏览器存储、工程文件或日志。</small>
      </div>
      {savedProfile && <div className="musicSavedBox" role="status">
        <p><strong>已保存连接</strong><span>{savedProfile.url}</span></p>
        <p><small>模型：{savedProfile.model || '服务默认'} · {savedProfile.hasKey ? '已保存密钥' : '未保存密钥'}</small></p>
        {savedProfile.hasKey && !clearKey && <button type="button" className="musicLink" disabled={saving}
          onClick={() => { setClearKey(true); setApiKey(''); }}>清除已保存密钥</button>}
        {clearKey && <p className="musicWarn"><span>保存后将清除该连接已保存的密钥。</span>
          <button type="button" className="musicLink" disabled={saving} onClick={() => setClearKey(false)}>撤销清除</button>
        </p>}
      </div>}
      {urlChanged && <p className="musicWarn" role="status">地址已变更，保存后由本机服务按规范化地址处理已保存的密钥。</p>}
    </>}
    {formError && <p className="musicError" role="alert">{formError}</p>}
    {saved && <p className="musicSavedMsg" role="status">{saved}</p>}
    <div className="musicActions">
      {onBack && <button type="button" className="minor" disabled={saving} onClick={onBack}>返回音乐与音效</button>}
      <button type="submit" className="primary" disabled={saving}>{saving ? '正在保存…' : '保存并设为默认'}</button>
    </div>
  </form>;
}

export function MusicSettingsPane({
  state, onReload, onSaved, onBack,
}: {
  state: MusicSettingsState;
  onReload: () => void;
  onSaved: (settings: MusicSettings) => void;
  onBack?: () => void;
}) {
  if (state.kind === 'loading') return <div className="musicPane">
    <p role="status">正在读取音乐设置…</p>
    {onBack && <button type="button" className="minor" onClick={onBack}>返回音乐与音效</button>}
  </div>;
  if (state.kind === 'failed') return <div className="musicPane">
    <p className="musicError" role="alert">{state.message}</p>
    <div className="musicActions">
      {onBack && <button type="button" className="minor" onClick={onBack}>返回音乐与音效</button>}
      <button type="button" className="minor" onClick={onReload}>重试读取</button>
    </div>
  </div>;
  return <div className="musicPane">
    {onBack && <div className="musicPaneTop">
      <button type="button" className="minor" onClick={onBack}>返回音乐与音效</button>
    </div>}
    <MusicSettingsEditor settings={state.settings} onSaved={onSaved} />
  </div>;
}
