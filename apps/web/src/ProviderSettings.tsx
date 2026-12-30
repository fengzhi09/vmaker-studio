import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CHOICE_MODELS, MusicModelNameSchema, MusicSettingsSchema } from '@vmaker/shared';
import type {
  AiRole, AiRoutes, AiSource, LocalKind, ModelChoices, MusicProvider,
  MusicSettings, MusicSettingsSave, ProviderSave, ProviderSettings, UrlMusicProvider,
} from '@vmaker/shared';
import { getModelCards, type ModelCard } from './modelCards';
import { OMNIVOICE_DEFAULT_VOICE, OMNIVOICE_MODEL, OMNIVOICE_URL, isOmnivoiceModel } from './voicePresets';
import { VoicePresetSelect } from './VoicePresetSelect';
import { rpc } from './rpc';
import { PlatformSettings } from './PlatformSettings';
import { TeamSettings } from './TeamSettings';
import { McpSettings } from './McpSettings';
import { Icon } from './ui';
import { useNativeDialog } from './projectUtils';
import './ProviderSettings.css';

type RoleKey = AiRole | 'music';

const AI_ROLES: readonly AiRole[] = ['director', 'code', 'agent', 'reason', 'image', 'tts'];
const LOCAL_KINDS: readonly LocalKind[] = ['text', 'image', 'tts'];
const URL_PROVIDERS: readonly UrlMusicProvider[] = ['ace-step', 'minimax-compatible'];
const SOURCES: readonly AiSource[] = ['local', 'minimax', 'mcode'];
const ALL_ROLES: readonly RoleKey[] = [...AI_ROLES, 'music'];

const ROLE_INFO: Record<RoleKey, { label: string; kind: LocalKind | 'music' }> = {
  director: { label: '编导与导演', kind: 'text' },
  code: { label: '3D 建模', kind: 'text' },
  agent: { label: '剪辑合成', kind: 'text' },
  reason: { label: '编辑助手', kind: 'text' },
  image: { label: '生图', kind: 'image' },
  tts: { label: '配音', kind: 'tts' },
  music: { label: '音乐', kind: 'music' },
};

const SOURCE_LABEL: Record<AiSource, string> = {
  local: '本地模型',
  minimax: 'MiniMax API',
  mcode: 'MCODE Agent',
};

const LOCAL_LABEL: Record<LocalKind | 'music', { title: string; urlHint: string; placeholder: string }> = {
  text: { title: '本地文本服务', urlHint: '四个文本任务共用这一地址和密钥；模型按任务分别保存。', placeholder: 'http://127.0.0.1:11434/v1' },
  image: { title: '本地生图服务', urlHint: '兼容 OpenAI 图像接口，例如 /v1/images/generations。', placeholder: 'http://127.0.0.1:7860' },
  tts: { title: '本地语音服务', urlHint: '兼容 OpenAI 语音接口 /v1/audio/speech。', placeholder: 'http://127.0.0.1:9880' },
  music: { title: '本地音乐连接', urlHint: '使用所选协议档案；不填地址时保存为未配置。', placeholder: 'http://127.0.0.1:8001' },
};

const MUSIC_PROTOCOL_LABEL: Record<UrlMusicProvider, string> = {
  'ace-step': 'ACE-Step 原生',
  'minimax-compatible': '兼容接口 · /v1/music_generation',
};

const ACE_STEP_DEFAULT_URL = 'http://127.0.0.1:8001';
const ACE_STEP_MODEL_PRESETS = [
  { value: '', label: '服务默认（ACE-Step 1.5）' },
  { value: 'acestep-v15-turbo', label: 'acestep-v15-turbo（快速推荐）' },
  { value: 'acestep-v15-sft', label: 'acestep-v15-sft（精调人声）' },
  { value: 'acestep-v15-base', label: 'acestep-v15-base（基础模型）' },
] as const;
const COMPAT_MUSIC_MODEL_PRESETS = [
  { value: 'music-2.6', label: 'music-2.6（默认）' },
  { value: 'music-2.5', label: 'music-2.5' },
] as const;

const URL_ERROR = '服务地址无效：需为不含凭据、查询串和片段的 http(s) 地址，可含 /v1 或反代子路径';
const LOCAL_MODEL_ERROR = '模型 ID 无效：仅支持字母、数字和 _ . / : -，长度不超过 96，且不能像密钥';
const MUSIC_MODEL_ERROR = '模型名无效：仅支持字母、数字和 _ . : -，且不能像密钥';
const KEY_ERROR = 'API Key 长度不能超过 2048 且不能包含控制字符';
const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const KEY_LIKE_RE = /^(?:sk|ak|pk|key|api)[-_]/i;
const VOICE_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._()-]{0,99}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ENV_MINIMAX_GUIDE = '当前 MiniMax API 密钥由环境变量注入提供：优先使用 MINIMAX_CN_API_KEY，其次使用 MINIMAX_API_KEY，并优先于已保存的密钥。密钥值不会在此回显，也不能在此修改或清除；如需手动填写或清除密钥，请先在部署环境中移除这两个变量并重启服务。其它模型、路由与本地连接设置仍可保存。';

function minimaxEnvManaged(settings: ProviderSettings): boolean {
  return settings.minimaxKeySource === 'environment';
}

function otherLocalTextRole(role: AiRole, kind: LocalKind): boolean {
  if (kind !== 'text') return false;
  return AI_ROLES.some(item => item !== role && ROLE_INFO[item].kind === 'text');
}

export function validServiceUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_RE.test(trimmed) || /\s/.test(trimmed)) return false;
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

function validLocalModel(raw: string): boolean {
  const model = raw.trim();
  if (!model || !LOCAL_MODEL_RE.test(model)) return false;
  if (KEY_LIKE_RE.test(model) || /Bearer/i.test(model)) return false;
  return true;
}

function validKey(raw: string): boolean {
  return raw.length <= 2048 && !CONTROL_RE.test(raw);
}

function isUrlProvider(provider: MusicProvider): provider is UrlMusicProvider {
  return provider === 'ace-step' || provider === 'minimax-compatible';
}

function uiSourceOfMusic(provider: MusicProvider): AiSource {
  if (provider === 'mcode') return 'mcode';
  if (provider === 'official') return 'minimax';
  return 'local';
}

function providerOfSource(source: AiSource, protocol: UrlMusicProvider): MusicProvider {
  if (source === 'local') return protocol;
  return source === 'minimax' ? 'official' : 'mcode';
}

export function parseProviderSettings(raw: unknown): ProviderSettings {
  if (!raw || typeof raw !== 'object') throw new Error('服务端返回的模型设置格式无效');
  const data = raw as Record<string, unknown>;
  const revision = data.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('服务端返回的模型设置格式无效');
  }
  const routesRaw = data.routes;
  if (!routesRaw || typeof routesRaw !== 'object') throw new Error('服务端返回的模型设置格式无效');
  const routes = {} as AiRoutes;
  for (const role of AI_ROLES) {
    const source = (routesRaw as Record<string, unknown>)[role];
    if (typeof source !== 'string' || !SOURCES.includes(source as AiSource)) {
      throw new Error('服务端返回的模型设置格式无效');
    }
    routes[role] = source as AiSource;
  }
  const localRaw = data.local;
  if (localRaw !== undefined && (localRaw === null || typeof localRaw !== 'object')) {
    throw new Error('服务端返回的模型设置格式无效');
  }
  const local: ProviderSettings['local'] = {};
  for (const kind of LOCAL_KINDS) {
    const profile = localRaw ? (localRaw as Record<string, unknown>)[kind] : undefined;
    if (profile === undefined) continue;
    if (!profile || typeof profile !== 'object') throw new Error('服务端返回的模型设置格式无效');
    const row = profile as Record<string, unknown>;
    if (typeof row.url !== 'string' || typeof row.model !== 'string' || typeof row.hasKey !== 'boolean') {
      throw new Error('服务端返回的模型设置格式无效');
    }
    if (row.voice !== undefined && typeof row.voice !== 'string') {
      throw new Error('服务端返回的模型设置格式无效');
    }
    local[kind] = { url: row.url, model: row.model, hasKey: row.hasKey, ...(row.voice ? { voice: row.voice } : {}) };
  }
  let choices: ModelChoices | undefined;
  if (data.choices !== undefined) {
    if (!data.choices || typeof data.choices !== 'object' || Array.isArray(data.choices)) {
      throw new Error('服务端返回的模型设置格式无效');
    }
    const out: ModelChoices = {};
    for (const role of AI_ROLES) {
      const value = (data.choices as Record<string, unknown>)[role];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) throw new Error('服务端返回的模型设置格式无效');
      out[role] = value.trim();
    }
    if (Object.keys(out).length) choices = out;
  }
  if (typeof data.minimaxHasKey !== 'boolean' || typeof data.mcodeInstalled !== 'boolean') {
    throw new Error('服务端返回的模型设置格式无效');
  }
  let minimaxKeySource: ProviderSettings['minimaxKeySource'];
  if (data.minimaxKeySource !== undefined) {
    if (data.minimaxKeySource !== 'environment' && data.minimaxKeySource !== 'stored' && data.minimaxKeySource !== 'none') {
      throw new Error('服务端返回的模型设置格式无效');
    }
    minimaxKeySource = data.minimaxKeySource;
  }
  let music: MusicSettings;
  try {
    music = MusicSettingsSchema.parse(data.music);
  } catch {
    throw new Error('服务端返回的模型设置格式无效');
  }
  return {
    revision,
    routes,
    local,
    ...(choices ? { choices } : {}),
    ...(minimaxKeySource ? { minimaxKeySource } : {}),
    minimaxHasKey: data.minimaxHasKey,
    mcodeInstalled: data.mcodeInstalled,
    music,
  };
}

type LocalDraft = { url: string; model: string; voice: string; apiKey: string; clearKey: boolean };
type MusicDraft = { url: string; model: string; apiKey: string; clearKey: boolean };

function localDraftsFrom(settings: ProviderSettings): Record<LocalKind, LocalDraft> {
  const out = {} as Record<LocalKind, LocalDraft>;
  for (const kind of LOCAL_KINDS) {
    const profile = settings.local[kind];
    out[kind] = {
      url: profile?.url ?? '',
      model: profile?.model ?? '',
      voice: profile?.voice ?? '',
      apiKey: '',
      clearKey: false,
    };
  }
  return out;
}

function musicDraftsFrom(settings: ProviderSettings): Record<UrlMusicProvider, MusicDraft> {
  return {
    'ace-step': {
      url: settings.music.profiles['ace-step']?.url ?? '',
      model: settings.music.profiles['ace-step']?.model ?? '',
      apiKey: '',
      clearKey: false,
    },
    'minimax-compatible': {
      url: settings.music.profiles['minimax-compatible']?.url ?? '',
      model: settings.music.profiles['minimax-compatible']?.model || 'music-2.6',
      apiKey: '',
      clearKey: false,
    },
  };
}

function withOmnivoiceDefaults(kind: LocalKind, model: string, draft: LocalDraft): LocalDraft {
  if (kind !== 'tts' || !isOmnivoiceModel(model)) return draft;
  const url = draft.url.trim() ? draft.url : OMNIVOICE_URL;
  const voice = draft.voice.trim() ? draft.voice : OMNIVOICE_DEFAULT_VOICE;
  const modelId = draft.model.trim() ? draft.model : OMNIVOICE_MODEL;
  if (url === draft.url && voice === draft.voice && modelId === draft.model) return draft;
  return { ...draft, url, voice, model: modelId };
}

function initialMusicProtocol(music: MusicSettings): UrlMusicProvider {
  if (isUrlProvider(music.provider)) return music.provider;
  if (music.profiles['ace-step']?.url) return 'ace-step';
  if (music.profiles['minimax-compatible']?.url) return 'minimax-compatible';
  return 'ace-step';
}

function normalizeChoices(raw?: ModelChoices): ModelChoices {
  const out: ModelChoices = {};
  if (!raw) return out;
  for (const role of AI_ROLES) {
    const value = raw[role]?.trim();
    if (value) out[role] = value;
  }
  return out;
}

function sameChoices(a: ModelChoices, b: ModelChoices): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

type FieldErrors = Record<string, string>;
type FocusRequest = { id: string; seq: number };

export type ProviderSettingsState =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; settings: ProviderSettings };

export function useProviderSettings() {
  const [state, setState] = useState<ProviderSettingsState>({ kind: 'loading' });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    rpc<unknown>('provider.settings.get', {}, { signal: controller.signal })
      .then(raw => {
        if (!controller.signal.aborted) setState({ kind: 'ready', settings: parseProviderSettings(raw) });
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setState({ kind: 'failed', message: err instanceof Error ? err.message : '读取模型设置失败' });
        }
      });
    return () => controller.abort();
  }, [version]);
  const reload = () => setVersion(value => value + 1);
  const update = (settings: ProviderSettings) => setState({ kind: 'ready', settings });
  return { state, reload, update };
}

export function ProviderSettingsEditor({ settings, onSaved, onClose }: {
  settings: ProviderSettings;
  onSaved?: (settings: ProviderSettings) => void;
  onClose?: () => void;
}) {
  const id = useId();
  const [base, setBase] = useState<ProviderSettings>(settings);
  const [routes, setRoutes] = useState<AiRoutes>(() => ({ ...settings.routes }));
  const [choices, setChoices] = useState<ModelChoices>(() => ({ ...settings.choices }));
  const [localDrafts, setLocalDrafts] = useState(() => localDraftsFrom(settings));
  const [musicDrafts, setMusicDrafts] = useState(() => musicDraftsFrom(settings));
  const [musicProvider, setMusicProvider] = useState<MusicProvider>(settings.music.provider);
  const [musicProtocol, setMusicProtocol] = useState<UrlMusicProvider>(() => initialMusicProtocol(settings.music));
  const [activeRole, setActiveRole] = useState<RoleKey>('director');
  const [authSource, setAuthSource] = useState<AiSource>(() => settings.routes.director);
  const [minimaxKey, setMinimaxKey] = useState('');
  const [clearMinimaxKey, setClearMinimaxKey] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState('');
  const [saved, setSaved] = useState('');
  const [saving, setSaving] = useState(false);
  const [focusRequest, setFocusRequest] = useState<FocusRequest>();
  const focusSeq = useRef(0);
  const memory = useRef<Partial<Record<RoleKey, Partial<Record<AiSource, string | undefined>>>>>({});

  useEffect(() => {
    if (!focusRequest) return;
    const el = document.getElementById(focusRequest.id);
    el?.focus();
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [focusRequest]);

  const activeKind = ROLE_INFO[activeRole].kind;
  const musicSource = uiSourceOfMusic(musicProvider);
  const activeSource = sourceOf(activeRole);

  function sourceOf(role: RoleKey): AiSource {
    return role === 'music' ? uiSourceOfMusic(musicProvider) : routes[role];
  }

  function clearMessages() {
    setSaved('');
    setFormError('');
  }

  function clearError(key: string) {
    setErrors(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function inputId(kind: LocalKind, field: 'url' | 'model' | 'voice') {
    return id + '-local-' + kind + '-' + field;
  }

  const musicUrlId = id + '-music-url';
  const musicModelId = id + '-music-model';
  const minimaxKeyId = id + '-auth-minimax-key';
  const localKeyId = id + '-auth-local-key';

  function errorDomId(key: string) {
    return id + '-err-' + key.replace(/[^a-z0-9]/gi, '-');
  }

  function recommendedCard(role: RoleKey, source: AiSource): ModelCard | undefined {
    const cards = getModelCards(role, source);
    return cards.find(card => card.recommended) ?? cards[0];
  }

  function recommendedPick(role: RoleKey, source: AiSource): string | undefined {
    const card = recommendedCard(role, source);
    if (!card || card.id === 'auto' || card.id === 'default') return undefined;
    return card.id;
  }

  function explicitChoice(role: AiRole): string | undefined {
    const value = choices[role]?.trim();
    return value ? value : undefined;
  }

  function hasV5KeyPreview(): boolean {
    if (minimaxEnvManaged(base)) return true;
    return !!minimaxKey.trim() || (!clearMinimaxKey && base.minimaxHasKey);
  }

  function minimaxEffectiveModel(role: AiRole): string {
    const explicit = explicitChoice(role);
    if (explicit) return explicit;
    return CHOICE_MODELS.minimax[role][0];
  }

  function mcodeEffectiveModel(role: AiRole): string {
    if (role === 'image' || role === 'tts') return '平台自动选择';
    return explicitChoice(role) ?? CHOICE_MODELS.mcode[role][0];
  }

  function localEffectiveModel(role: AiRole): string {
    const kind = ROLE_INFO[role].kind as LocalKind;
    return explicitChoice(role) ?? localDrafts[kind].model.trim();
  }

  function abilityModelLabel(role: RoleKey): string {
    const source = sourceOf(role);
    if (role === 'music') {
      if (source === 'mcode') return '平台自动选择';
      if (source === 'minimax') {
        if (!hasV5KeyPreview()) return '待授权';
        return 'music-2.6';
      }
      const draft = musicDrafts[musicProtocol];
      if (!draft.url.trim()) return '未配置';
      if (musicProtocol === 'ace-step') return draft.model.trim() || '服务默认';
      return draft.model.trim() || 'music-2.6';
    }
    if (source === 'mcode') return mcodeEffectiveModel(role);
    if (source === 'minimax') return minimaxEffectiveModel(role);
    const kind = ROLE_INFO[role].kind as LocalKind;
    if (!localDrafts[kind].url.trim()) return '未配置';
    return localEffectiveModel(role) || '未配置';
  }

  function minimaxAuthStatus(): { ready: boolean; badge: string; text: string; short: string } {
    if (minimaxEnvManaged(base)) {
      return { ready: true, badge: '环境变量', text: '已由环境变量提供（所有 API 任务共用）', short: '已由环境变量提供' };
    }
    if (minimaxKey.trim()) {
      return { ready: true, badge: '已填写', text: '保存后使用新输入的 API Key（所有 API 任务共用）', short: '保存后生效' };
    }
    if (clearMinimaxKey) {
      return { ready: false, badge: '待授权', text: '保存后将清除已保存的 API Key，请填写新 Key 后再使用 MiniMax API', short: '保存后将清除已保存的 API Key，请填写新 Key' };
    }
    if (base.minimaxHasKey) {
      return { ready: true, badge: '已填写', text: '使用已保存的 API Key（所有 API 任务共用）', short: '使用已保存密钥' };
    }
    return { ready: false, badge: '待授权', text: '未保存 API Key，请填写', short: '未保存 API Key，请填写' };
  }

  function localAuthLabel(kind: LocalKind | 'music'): string {
    if (kind === 'music') return `本地音乐连接 · ${MUSIC_PROTOCOL_LABEL[musicProtocol]}`;
    return LOCAL_LABEL[kind].title;
  }

  function selectAbility(role: RoleKey) {
    setActiveRole(role);
    setAuthSource(sourceOf(role));
  }

  function otherLocalRoleSameKind(role: AiRole, kind: LocalKind): boolean {
    if (!otherLocalTextRole(role, kind)) return false;
    return AI_ROLES.some(item => item !== role && ROLE_INFO[item].kind === kind && routes[item] === 'local');
  }

  function chooseLocalModel(role: AiRole, model: string) {
    const kind = ROLE_INFO[role].kind as LocalKind;
    const updateDefault = !base.local[kind] && !otherLocalRoleSameKind(role, kind);
    setChoices(prev => ({ ...prev, [role]: model }));
    if (kind === 'tts' || updateDefault) {
      setLocalDrafts(prev => {
        let draft = prev[kind];
        if (kind === 'tts') draft = { ...draft, model };
        else if (!draft.model.trim()) draft = { ...draft, model };
        draft = withOmnivoiceDefaults(kind, model, draft);
        return draft === prev[kind] ? prev : { ...prev, [kind]: draft };
      });
    }
    clearError(`local.${kind}.model`);
    clearMessages();
  }

  function chooseSource(role: RoleKey, source: AiSource) {
    if (saving) return;
    if (role === 'music') {
      if (source === 'local') {
        setMusicProvider(musicProtocol);
        if (musicProtocol === 'ace-step' && !musicDrafts['ace-step'].url.trim()) {
          setMusicDrafts(prev => ({ ...prev, 'ace-step': { ...prev['ace-step'], url: ACE_STEP_DEFAULT_URL } }));
        }
      } else {
        setMusicProvider(source === 'minimax' ? 'official' : 'mcode');
      }
      setActiveRole('music');
      setAuthSource(source);
      clearMessages();
      return;
    }
    const prevSource = routes[role];
    if (prevSource === source) {
      setAuthSource(source);
      return;
    }
    const roleMem = memory.current[role] ?? {};
    const current = choices[role]?.trim();
    roleMem[prevSource] = current ? current : undefined;
    memory.current[role] = roleMem;
    let pick = source in roleMem ? roleMem[source] : recommendedPick(role, source);
    if (source === 'local' && role === 'tts' && base.local.tts?.model.trim()) {
      pick = base.local.tts.model.trim();
    }
    setRoutes(prev => ({ ...prev, [role]: source }));
    setChoices(prev => {
      const next = { ...prev };
      if (pick !== undefined) next[role] = pick;
      else delete next[role];
      return next;
    });
    if (source === 'local' && pick !== undefined) {
      const kind = ROLE_INFO[role].kind as LocalKind;
      const updateDefault = !base.local[kind] && !otherLocalRoleSameKind(role, kind);
      if (updateDefault || kind === 'tts') {
        setLocalDrafts(prev => {
          let draft = prev[kind];
          if (kind === 'tts' || !draft.model.trim()) draft = { ...draft, model: pick };
          draft = withOmnivoiceDefaults(kind, pick, draft);
          return draft === prev[kind] ? prev : { ...prev, [kind]: draft };
        });
      }
    }
    setAuthSource(source);
    clearMessages();
  }

  function editLocal(kind: LocalKind, field: 'url' | 'model' | 'voice' | 'apiKey', value: string) {
    setLocalDrafts(prev => ({
      ...prev,
      [kind]: {
        ...prev[kind], [field]: value,
        ...(field === 'apiKey' && value ? { clearKey: false } : {}),
      },
    }));
    clearError(`local.${kind}.${field}`);
    clearMessages();
  }

  function editLocalModel(role: AiRole, value: string) {
    const kind = ROLE_INFO[role].kind as LocalKind;
    const updateDefault = !base.local[kind] && !otherLocalRoleSameKind(role, kind);
    setChoices(prev => ({ ...prev, [role]: value }));
    if (kind === 'tts' || updateDefault) {
      setLocalDrafts(prev => ({ ...prev, [kind]: { ...prev[kind], model: value } }));
    }
    clearError(`local.${kind}.model`);
    clearMessages();
  }

  function editMusic(field: 'url' | 'model' | 'apiKey', value: string) {
    setMusicDrafts(prev => ({
      ...prev,
      [musicProtocol]: {
        ...prev[musicProtocol], [field]: value,
        ...(field === 'apiKey' && value ? { clearKey: false } : {}),
      },
    }));
    clearError(`music.${field}`);
    clearMessages();
  }

  function pickCard(card: ModelCard) {
    if (saving) return;
    if (activeRole === 'music') {
      if (activeSource === 'local' && URL_PROVIDERS.includes(card.id as UrlMusicProvider)) {
        const protocol = card.id as UrlMusicProvider;
        if (protocol === 'ace-step' && !musicDrafts['ace-step'].url.trim()) {
          setMusicDrafts(prev => ({ ...prev, 'ace-step': { ...prev['ace-step'], url: ACE_STEP_DEFAULT_URL } }));
        }
        if (musicProtocol !== protocol || musicProvider !== protocol) {
          setMusicProtocol(protocol);
          setMusicProvider(protocol);
          clearError('music.url');
          clearError('music.model');
          clearError('music.apiKey');
          clearMessages();
        }
      }
      return;
    }
    if (card.id === 'auto' || card.id === 'default') return;
    if (activeSource === 'local') {
      chooseLocalModel(activeRole, card.id);
      return;
    }
    if (choices[activeRole] === card.id) return;
    setChoices(prev => ({ ...prev, [activeRole]: card.id }));
    clearMessages();
  }

  function cardSelected(card: ModelCard): boolean {
    if (activeRole === 'music') {
      if (activeSource === 'local') return card.id === musicProtocol;
      return true;
    }
    if (activeSource === 'local') {
      const kind = ROLE_INFO[activeRole].kind as LocalKind;
      const value = (choices[activeRole] !== undefined ? choices[activeRole] : localDrafts[kind].model).trim();
      return value === card.id;
    }
    if (card.id === 'auto' || card.id === 'default') return true;
    if (activeSource === 'mcode') return mcodeEffectiveModel(activeRole) === card.id;
    return minimaxEffectiveModel(activeRole) === card.id;
  }

  function focusMinimaxKey() {
    if (minimaxEnvManaged(base)) return;
    setAuthSource('minimax');
    focusSeq.current += 1;
    setFocusRequest({ id: minimaxKeyId, seq: focusSeq.current });
  }

  function updateLocalAuthKey(value: string) {
    const kind = activeKind;
    if (kind === 'music') editMusic('apiKey', value);
    else editLocal(kind, 'apiKey', value);
  }

  function setLocalAuthClear(clear: boolean) {
    const kind = activeKind;
    if (kind === 'music') {
      setMusicDrafts(prev => ({ ...prev, [musicProtocol]: { ...prev[musicProtocol], clearKey: clear, apiKey: '' } }));
      clearError('music.apiKey');
    } else {
      setLocalDrafts(prev => ({ ...prev, [kind]: { ...prev[kind], clearKey: clear, apiKey: '' } }));
      clearError(`local.${kind}.apiKey`);
    }
    clearMessages();
  }

  function localProfileChanged(kind: LocalKind): boolean {
    const prev = base.local[kind];
    const draft = localDrafts[kind];
    const url = draft.url.trim();
    const model = draft.model.trim();
    const voice = draft.voice.trim();
    const key = draft.apiKey.trim();
    if (!prev) return !!(url || model || key || draft.clearKey || (kind === 'tts' && voice));
    if (prev.url !== url || prev.model !== model || !!key || draft.clearKey) return true;
    return kind === 'tts' && (prev.voice ?? '') !== voice;
  }

  function minimaxKeyChanged(): boolean {
    if (minimaxEnvManaged(base)) return false;
    return !!minimaxKey.trim() || (clearMinimaxKey && base.minimaxHasKey);
  }

  function musicWouldChange(): boolean {
    const desired = providerOfSource(musicSource, musicProtocol);
    if (desired !== base.music.provider) return true;
    if (musicSource !== 'local') return false;
    const prev = base.music.profiles[musicProtocol];
    const draft = musicDrafts[musicProtocol];
    const url = draft.url.trim();
    const model = draft.model.trim() || (musicProtocol === 'minimax-compatible' ? 'music-2.6' : '');
    const key = draft.apiKey.trim();
    if (!prev) return !!(url || key || draft.clearKey);
    return prev.url !== url || (prev.model || '') !== model || !!key || draft.clearKey;
  }

  function finalChoicesMap(): ModelChoices {
    const out = normalizeChoices(choices);
    for (const role of ['image', 'tts'] as const) {
      if (routes[role] === 'mcode') delete out[role];
    }
    return out;
  }

  function describeImpact(): string[] {
    const tasks: string[] = [];
    const changedKinds = LOCAL_KINDS.filter(kind => localProfileChanged(kind));
    for (const role of ALL_ROLES) {
      if (role === 'music') {
        if (musicWouldChange()) tasks.push('音乐');
        continue;
      }
      const routeChanged = routes[role] !== base.routes[role];
      const choiceChanged = (choices[role]?.trim() ?? '') !== (base.choices?.[role]?.trim() ?? '');
      const kind = ROLE_INFO[role].kind as LocalKind;
      const localAffected = changedKinds.includes(kind) && (routes[role] === 'local' || base.routes[role] === 'local');
      if (routeChanged || choiceChanged || localAffected) tasks.push(ROLE_INFO[role].label);
    }
    if (minimaxKeyChanged()) tasks.push('MiniMax API 授权');
    for (const kind of changedKinds) {
      const covered = AI_ROLES.some(role => ROLE_INFO[role].kind === kind && tasks.includes(ROLE_INFO[role].label));
      if (!covered) tasks.push(LOCAL_LABEL[kind].title + ' 连接');
    }
    return tasks;
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaved('');
    setFormError('');
    const nextErrors: FieldErrors = {};
    const problems: { key: string; fieldId: string; role?: RoleKey; authSource?: AiSource }[] = [];

    function addProblem(key: string, message: string, fieldId: string, extra?: { role?: RoleKey; authSource?: AiSource }) {
      if (nextErrors[key]) return;
      nextErrors[key] = message;
      problems.push({ key, fieldId, ...extra });
    }

    function roleForKind(kind: LocalKind | 'music'): RoleKey {
      if (kind === 'music') return 'music';
      if (ROLE_INFO[activeRole].kind === kind) return activeRole;
      return AI_ROLES.find(role => ROLE_INFO[role].kind === kind) ?? 'director';
    }

    for (const kind of LOCAL_KINDS) {
      const draft = localDrafts[kind];
      const prev = base.local[kind];
      const url = draft.url.trim();
      const model = draft.model.trim();
      const voice = draft.voice.trim();
      const key = draft.apiKey.trim();
      const hasContent = !!url || !!model || !!key || draft.clearKey || (kind === 'tts' && !!voice);
      if (!prev && !hasContent) continue;
      const role = roleForKind(kind);
      if (!url) {
        if (prev) addProblem(`local.${kind}.url`, '请填写服务地址', inputId(kind, 'url'), { role });
        else if (key) addProblem(`local.${kind}.url`, '请先填写服务地址再填写密钥', inputId(kind, 'url'), { role });
      } else if (!validServiceUrl(url)) {
        addProblem(`local.${kind}.url`, URL_ERROR, inputId(kind, 'url'), { role });
      }
      if (url) {
        if (!model) addProblem(`local.${kind}.model`, '请填写模型 ID', inputId(kind, 'model'), { role });
        else if (!validLocalModel(model)) addProblem(`local.${kind}.model`, LOCAL_MODEL_ERROR, inputId(kind, 'model'), { role });
      } else if (model && !validLocalModel(model)) {
        addProblem(`local.${kind}.model`, LOCAL_MODEL_ERROR, inputId(kind, 'model'), { role });
      }
      if (kind === 'tts' && voice && (voice.length > 100 || !VOICE_RE.test(voice))) {
        addProblem('local.tts.voice', '默认音色需为 1 至 100 位有效字符，且首尾不能为空白', inputId(kind, 'voice'), { role });
      }
      if (key && !validKey(key)) {
        addProblem(`local.${kind}.apiKey`, KEY_ERROR, localKeyId, { role, authSource: 'local' });
      }
    }

    for (const role of AI_ROLES) {
      const value = choices[role]?.trim() ?? '';
      if (!value) continue;
      const source = routes[role];
      if (source === 'local') {
        if (!validLocalModel(value)) {
          const kind = ROLE_INFO[role].kind as LocalKind;
          addProblem(`local.${kind}.model`, LOCAL_MODEL_ERROR, inputId(kind, 'model'), { role });
        }
      } else if (!CHOICE_MODELS[source][role].includes(value)) {
        addProblem(`choice.${role}`, '所选模型不适用于该能力或来源', inputId(ROLE_INFO[role].kind as LocalKind, 'model'), { role });
      }
    }

    const envMinimax = minimaxEnvManaged(base);
    const trimmedMinimaxKey = envMinimax ? '' : minimaxKey.trim();
    if (trimmedMinimaxKey && !validKey(trimmedMinimaxKey)) {
      addProblem('minimaxKey', KEY_ERROR, minimaxKeyId, { authSource: 'minimax' });
    }

    const desiredProvider = providerOfSource(musicSource, musicProtocol);
    if (musicSource === 'local') {
      const draft = musicDrafts[musicProtocol];
      const prev = base.music.profiles[musicProtocol];
      const url = draft.url.trim();
      const rawModel = draft.model.trim();
      const model = musicProtocol === 'minimax-compatible' ? (rawModel || 'music-2.6') : rawModel;
      const key = draft.apiKey.trim();
      if (!url) {
        if (prev) addProblem('music.url', '请填写服务地址', musicUrlId, { role: 'music' });
        else if (key) addProblem('music.url', '请先填写服务地址再填写密钥', musicUrlId, { role: 'music' });
      } else if (!validServiceUrl(url)) {
        addProblem('music.url', URL_ERROR, musicUrlId, { role: 'music' });
      }
      if (url) {
        if (model && !MusicModelNameSchema.safeParse(model).success) {
          addProblem('music.model', MUSIC_MODEL_ERROR, musicModelId, { role: 'music' });
        }
      } else if (rawModel && !MusicModelNameSchema.safeParse(rawModel).success) {
        addProblem('music.model', MUSIC_MODEL_ERROR, musicModelId, { role: 'music' });
      }
      if (key && !validKey(key)) {
        addProblem('music.apiKey', KEY_ERROR, localKeyId, { role: 'music', authSource: 'local' });
      }
    }

    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      const first = problems[0];
      if (first) {
        if (first.role) setActiveRole(first.role);
        if (first.authSource) setAuthSource(first.authSource);
        focusSeq.current += 1;
        setFocusRequest({ id: first.fieldId, seq: focusSeq.current });
      }
      return;
    }
    setErrors({});

    const localPayload: NonNullable<ProviderSave['local']> = {};
    for (const kind of LOCAL_KINDS) {
      const draft = localDrafts[kind];
      const prev = base.local[kind];
      const url = draft.url.trim();
      if (!url) continue;
      const model = draft.model.trim();
      const voice = kind === 'tts' ? draft.voice.trim() : '';
      const key = draft.apiKey.trim();
      const changed = !prev || prev.url !== url || prev.model !== model || !!key || draft.clearKey
        || (kind === 'tts' && (prev.voice ?? '') !== voice);
      if (!changed) continue;
      const entry: { url: string; model: string; apiKey?: string; clearKey?: boolean; voice?: string } = { url, model };
      if (key) entry.apiKey = key;
      else if (draft.clearKey) entry.clearKey = true;
      if (kind === 'tts' && (voice || prev?.voice)) entry.voice = voice;
      localPayload[kind] = entry;
    }

    const finalChoices = finalChoicesMap();
    const routesChanged = AI_ROLES.some(role => routes[role] !== base.routes[role]);
    const choicesChanged = !sameChoices(finalChoices, normalizeChoices(base.choices));

    let musicPayload: Omit<MusicSettingsSave, 'revision'> | undefined;
    if (musicWouldChange()) {
      if (musicSource === 'local') {
        const draft = musicDrafts[musicProtocol];
        const prev = base.music.profiles[musicProtocol];
        const url = draft.url.trim();
        const rawModel = draft.model.trim();
        const key = draft.apiKey.trim();
        if (url) {
          const model = musicProtocol === 'minimax-compatible' ? (rawModel || 'music-2.6') : rawModel;
          musicPayload = {
            provider: musicProtocol, url, model,
            ...(key ? { apiKey: key } : {}),
            ...(draft.clearKey ? { clearKey: true } : {}),
          };
        } else {
          musicPayload = {
            provider: musicProtocol,
            ...(draft.clearKey && prev ? { clearKey: true } : {}),
          };
        }
      } else {
        musicPayload = { provider: desiredProvider };
      }
    }

    const payload: ProviderSave = {
      revision: base.revision,
      routes: { ...routes },
      ...(Object.keys(localPayload).length ? { local: localPayload } : {}),
      ...(routesChanged || choicesChanged ? { choices: { ...finalChoices } } : {}),
      ...(envMinimax ? {} : trimmedMinimaxKey ? { minimaxKey: trimmedMinimaxKey } : clearMinimaxKey ? { clearMinimaxKey: true } : {}),
      ...(musicPayload ? { music: musicPayload } : {}),
    };

    setSaving(true);
    try {
      const updated = parseProviderSettings(await rpc<unknown>('provider.settings.save', payload));
      setBase(updated);
      setRoutes({ ...updated.routes });
      setChoices({ ...updated.choices });
      setLocalDrafts(localDraftsFrom(updated));
      setMusicDrafts(musicDraftsFrom(updated));
      setMusicProvider(updated.music.provider);
      if (isUrlProvider(updated.music.provider)) setMusicProtocol(updated.music.provider);
      setMinimaxKey('');
      setClearMinimaxKey(false);
      setErrors({});
      setFormError('');
      setSaved('设置已保存（仅配置已写入本机，未验证服务连通）');
      memory.current = {};
      onSaved?.(updated);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存模型设置失败');
    } finally {
      setSaving(false);
    }
  }

  const impact = describeImpact();
  const dirty = impact.length > 0;

  function renderCards() {
    const cards = getModelCards(activeRole, activeSource);
    if (!cards.length) {
      return <div className="providerCards one">
        <div className="providerCard providerCardEmpty">
          <div className="providerCardBody">
            <span className="providerCardTitle"><b>该来源没有可选型号</b></span>
            <small>保留当前来源，不指定具体型号。</small>
          </div>
        </div>
      </div>;
    }
    return <div className={'providerCards' + (cards.length === 1 ? ' one' : '')} role="group" aria-label="模型选择">
      {cards.map(card => {
        const selected = cardSelected(card);
        return <div key={card.id} className={'providerCard' + (selected ? ' selected' : '')}>
          <button type="button" className="providerCardBody" aria-pressed={selected} disabled={saving}
            onClick={() => pickCard(card)}>
            <span className="providerCardTitle">
              <b>{card.title}</b>
              {card.recommended && <em>推荐</em>}
              {selected && <span className="providerCardPicked">已选</span>}
            </span>
            <small>{card.description}</small>
          </button>
          {card.href && <a className="providerCardLink" href={card.href} target="_blank" rel="noreferrer noopener">
            {card.linkLabel ?? '官方资料'}
          </a>}
        </div>;
      })}
    </div>;
  }

  function renderLocalFields() {
    const role: AiRole = activeRole === 'music' ? 'director' : activeRole;
    const kind = ROLE_INFO[role].kind as LocalKind;
    const draft = localDrafts[kind];
    const savedProfile = base.local[kind];
    const urlKey = `local.${kind}.url`;
    const modelKey = `local.${kind}.model`;
    const modelValue = choices[role] !== undefined ? choices[role] : draft.model;
    const omniVoice = kind === 'tts' && isOmnivoiceModel(modelValue);
    return <div className="providerConfig">
      <p className="providerHint">{LOCAL_LABEL[kind].urlHint}</p>
      <div className="providerFields">
        <label htmlFor={inputId(kind, 'url')}>服务地址（root URL）
          <input id={inputId(kind, 'url')} name={kind + 'Url'} type="url" inputMode="url" required
            autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="none"
            value={draft.url} disabled={saving}
            aria-invalid={!!errors[urlKey]} aria-describedby={errors[urlKey] ? errorDomId(urlKey) : undefined}
            placeholder={LOCAL_LABEL[kind].placeholder}
            onChange={event => editLocal(kind, 'url', event.target.value)} />
        </label>
        <label htmlFor={inputId(kind, 'model')}>模型 ID
          <input id={inputId(kind, 'model')} name={kind + 'Model'} type="text" autoComplete="off" spellCheck={false}
            value={modelValue} disabled={saving}
            aria-invalid={!!errors[modelKey]} aria-describedby={errors[modelKey] ? errorDomId(modelKey) : undefined}
            placeholder="可选用推荐卡片或填写实际部署的模型 ID"
            onChange={event => editLocalModel(role, event.target.value)} />
        </label>
        {kind === 'tts' && (omniVoice ? <div className="providerVoiceField">
          <label htmlFor={inputId(kind, 'voice')}>默认音色（选填）</label>
          <VoicePresetSelect
            id={inputId(kind, 'voice')}
            name="ttsVoice"
            value={draft.voice}
            defaultVoice={OMNIVOICE_DEFAULT_VOICE}
            disabled={saving}
            maxLength={100}
            buttonClassName="providerLink"
            invalid={!!errors['local.tts.voice']}
            describedBy={errors['local.tts.voice'] ? errorDomId('local.tts.voice') : undefined}
            onChange={value => editLocal(kind, 'voice', value)}
          />
        </div> : <label htmlFor={inputId(kind, 'voice')}>默认音色（选填）
          <input id={inputId(kind, 'voice')} name="ttsVoice" type="text" autoComplete="off" spellCheck={false}
            value={draft.voice} disabled={saving}
            aria-invalid={!!errors['local.tts.voice']}
            aria-describedby={errors['local.tts.voice'] ? errorDomId('local.tts.voice') : undefined}
            placeholder="留空使用服务默认音色，如 male-qn-qingse"
            onChange={event => editLocal(kind, 'voice', event.target.value)} />
        </label>)}
      </div>
      {errors[urlKey] && <p id={errorDomId(urlKey)} className="providerError" role="alert">{errors[urlKey]}</p>}
      {errors[modelKey] && <p id={errorDomId(modelKey)} className="providerError" role="alert">{errors[modelKey]}</p>}
      {errors['local.tts.voice'] && <p id={errorDomId('local.tts.voice')} className="providerError" role="alert">{errors['local.tts.voice']}</p>}
      {omniVoice && <p className="providerHint">OmniVoice 预置 64 个中英男女老中青少音色（每组 4 个按 1-4 编号），也可在「自定义音色 ID…」中输入自定义音色。</p>}
      {savedProfile && <p className="providerSavedLine">
        已保存连接：{savedProfile.url} · 模型 {savedProfile.model || '服务默认'} · {savedProfile.hasKey ? '已保存密钥' : '未保存密钥'}
      </p>}
      {!savedProfile && !draft.url.trim() && <p className="providerHint">未填写地址时保存为未配置；本地缺配置不会改用云端。</p>}
    </div>;
  }

  function renderMusicLocal() {
    const draft = musicDrafts[musicProtocol];
    const savedProfile = base.music.profiles[musicProtocol];
    const presets = musicProtocol === 'ace-step' ? ACE_STEP_MODEL_PRESETS : COMPAT_MUSIC_MODEL_PRESETS;
    const presetMatched = presets.some(p => p.value === draft.model.trim());
    return <div className="providerConfig">
      <p className="providerHint">当前协议：{MUSIC_PROTOCOL_LABEL[musicProtocol]}。{LOCAL_LABEL.music.urlHint}</p>
      <div className="providerFields">
        <label htmlFor={musicUrlId}>服务地址（root URL）
          <input id={musicUrlId} name="musicUrl" type="url" inputMode="url" required
            autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="none"
            value={draft.url} disabled={saving}
            aria-invalid={!!errors['music.url']}
            aria-describedby={errors['music.url'] ? errorDomId('music.url') : undefined}
            placeholder={musicProtocol === 'ace-step' ? 'http://127.0.0.1:8001' : 'http://127.0.0.1:8002'}
            onChange={event => editMusic('url', event.target.value)} />
        </label>
        <label htmlFor={musicModelId + '-preset'}>常用模型预设
          <select id={musicModelId + '-preset'} disabled={saving}
            value={presetMatched ? draft.model.trim() : '__custom__'}
            onChange={event => {
              const v = event.target.value;
              if (v !== '__custom__') editMusic('model', v);
            }}>
            {presets.map(item => <option key={item.value || 'default'} value={item.value}>{item.label}</option>)}
            {!presetMatched && <option value="__custom__">自定义：{draft.model.trim()}</option>}
          </select>
        </label>
        <label htmlFor={musicModelId}>{musicProtocol === 'ace-step' ? '模型（选填）' : '模型（默认 music-2.6）'}
          <input id={musicModelId} name="musicModel" type="text" autoComplete="off" spellCheck={false}
            value={draft.model} disabled={saving}
            aria-invalid={!!errors['music.model']}
            aria-describedby={errors['music.model'] ? errorDomId('music.model') : undefined}
            placeholder={musicProtocol === 'ace-step' ? '留空使用服务默认，或选择上方预设' : 'music-2.6'}
            onChange={event => editMusic('model', event.target.value)} />
        </label>
      </div>
      {errors['music.url'] && <p id={errorDomId('music.url')} className="providerError" role="alert">{errors['music.url']}</p>}
      {errors['music.model'] && <p id={errorDomId('music.model')} className="providerError" role="alert">{errors['music.model']}</p>}
      {savedProfile && <p className="providerSavedLine">
        已保存连接：{savedProfile.url} · 模型 {savedProfile.model || '服务默认'} · {savedProfile.hasKey ? '已保存密钥' : '未保存密钥'}
      </p>}
      {!savedProfile && !draft.url.trim() && <p className="providerHint">未填写地址时保存为未配置，不会改用云端。</p>}
    </div>;
  }

  function renderMinimaxDetail() {
    const auth = minimaxAuthStatus();
    return <div className="providerConfig">
      <div className={'providerAuthInline' + (auth.ready ? '' : ' missing')} role="status">
        <span>{auth.ready ? '授权：' : '待授权：'}{auth.short}</span>
        {!auth.ready && <button type="button" className="providerLink" disabled={saving} onClick={focusMinimaxKey}>填写 API Key</button>}
      </div>
    </div>;
  }

  function renderMcodeDetail() {
    return <div className="providerConfig">
      <div className={'providerAuthInline' + (base.mcodeInstalled ? '' : ' missing')} role="status">
        <span>{base.mcodeInstalled ? '本机已安装 MCODE Agent。' : '未检测到本机 MCODE Agent。'}登录与授权由本机 MCODE Agent 管理，不在此填写 API Key。</span>
      </div>
    </div>;
  }

  function renderSourceDetail() {
    if (activeSource === 'local') return activeRole === 'music' ? renderMusicLocal() : renderLocalFields();
    if (activeSource === 'minimax') return renderMinimaxDetail();
    return renderMcodeDetail();
  }

  function renderAuth() {
    const auth = minimaxAuthStatus();
    const envMinimax = minimaxEnvManaged(base);
    const kind = activeKind;
    const localMusicDisabled = kind === 'music' && musicSource !== 'local';
    const localDraft = kind === 'music' ? musicDrafts[musicProtocol] : localDrafts[kind];
    const savedProfile = kind === 'music' ? base.music.profiles[musicProtocol] : base.local[kind];
    const keyError = kind === 'music' ? errors['music.apiKey'] : errors[`local.${kind}.apiKey`];
    const localUrl = localDraft.url.trim();
    const urlChanged = !!savedProfile && savedProfile.url !== localUrl;
    const localKeyPlaceholder = localMusicDisabled
      ? '当前音乐来源不是本地模型'
      : savedProfile?.hasKey && !localDraft.clearKey && !urlChanged
        ? '已保存，留空保持不变；输入新值可替换'
        : localUrl ? '可留空，仅提交到本机服务保存' : '先填写服务地址后填写密钥';
    return <section className="providerAuth" aria-labelledby={id + '-auth-heading'}>
      <div className="providerAuthHead">
        <h2 id={id + '-auth-heading'}>授权管理</h2>
        <div className="providerAuthTabs" role="tablist" aria-label="授权管理来源">
          {SOURCES.map(source => <button key={source} type="button" role="tab"
            aria-selected={authSource === source}
            className={'providerAuthTab' + (authSource === source ? ' active' : '')}
            disabled={saving} onClick={() => setAuthSource(source)}>{SOURCE_LABEL[source]}</button>)}
        </div>
      </div>
      {authSource === 'minimax' && <div className="providerAuthBody">
        <div className="providerAuthStatus">
          <span className={'providerBadge' + (auth.ready ? ' ok' : ' pending')}>{auth.badge}</span>
          <span>{auth.text}</span>
        </div>
        {envMinimax ? <p className="providerHint">{ENV_MINIMAX_GUIDE}</p> : <>
          <div className="providerFields">
            <label htmlFor={minimaxKeyId}>MiniMax API Key
              <input id={minimaxKeyId} name="minimaxKey" type="password" autoComplete="new-password"
                spellCheck={false} value={minimaxKey} disabled={saving}
                aria-invalid={!!errors.minimaxKey}
                aria-describedby={errors.minimaxKey ? errorDomId('minimaxKey') : undefined}
                placeholder={base.minimaxHasKey && !clearMinimaxKey
                  ? '已保存，留空保持不变；输入新值可替换'
                  : '输入 API Key，保存后用于 MiniMax API 任务'}
                onChange={event => {
                  setMinimaxKey(event.target.value);
                  if (event.target.value) setClearMinimaxKey(false);
                  clearError('minimaxKey');
                  clearMessages();
                }} />
            </label>
          </div>
          {errors.minimaxKey && <p id={errorDomId('minimaxKey')} className="providerError" role="alert">{errors.minimaxKey}</p>}
          <p className="providerHint">密钥只提交本机服务保存，不回显、不写入浏览器存储或日志。</p>
          {base.minimaxHasKey && !clearMinimaxKey && <button type="button" className="providerLink" disabled={saving}
            onClick={() => {
              setClearMinimaxKey(true);
              setMinimaxKey('');
              clearError('minimaxKey');
              clearMessages();
            }}>清除已保存的 API Key</button>}
          {clearMinimaxKey && <p className="providerWarn">
            <span>保存后将清除已保存的 API Key；清除后 MiniMax API 任务显示待授权，直到填写新 Key 并保存。</span>
            <button type="button" className="providerLink" disabled={saving}
              onClick={() => { setClearMinimaxKey(false); clearMessages(); }}>撤销清除</button>
          </p>}
        </>}
      </div>}
      {authSource === 'local' && <div className="providerAuthBody">
        <div className="providerAuthStatus">
          <span className={'providerBadge' + ((savedProfile?.hasKey && !localDraft.clearKey) || localDraft.apiKey.trim() ? ' ok' : ' pending')}>
            {localDraft.clearKey ? '保存后清除' : savedProfile?.hasKey || localDraft.apiKey.trim() ? '已保存/已填写密钥' : '未设置密钥'}
          </span>
          <span>{localAuthLabel(kind)}：{localUrl || '尚未填写服务地址'}</span>
          {savedProfile && <small>已保存连接：{savedProfile.url} · 模型 {savedProfile.model || '服务默认'} · {savedProfile.hasKey ? '已保存密钥' : '未保存密钥'}</small>}
        </div>
        {localMusicDisabled && <p className="providerHint">当前音乐来源不是本地模型；选择本地模型后可管理本地连接密钥。</p>}
        <div className="providerFields">
          <label htmlFor={localKeyId}>{localAuthLabel(kind)} API Key（选填）
            <input id={localKeyId} name={kind + 'ApiKey'} type="password" autoComplete="new-password" spellCheck={false}
              value={localDraft.apiKey} disabled={saving || localMusicDisabled}
              aria-invalid={!!keyError} aria-describedby={keyError ? errorDomId(kind === 'music' ? 'music.apiKey' : `local.${kind}.apiKey`) : undefined}
              placeholder={localKeyPlaceholder}
              onChange={event => updateLocalAuthKey(event.target.value)} />
          </label>
        </div>
        {keyError && <p id={errorDomId(kind === 'music' ? 'music.apiKey' : `local.${kind}.apiKey`)} className="providerError" role="alert">{keyError}</p>}
        {urlChanged && savedProfile?.hasKey && !localDraft.apiKey.trim() && !localMusicDisabled
          && <p className="providerHint">地址已更改，保存后不会沿用原地址的密钥。</p>}
        <p className="providerHint">密钥只提交本机服务保存，不回显；不同本地连接分别保存。</p>
        {savedProfile?.hasKey && !localDraft.clearKey && !localMusicDisabled
          && <button type="button" className="providerLink" disabled={saving}
            onClick={() => setLocalAuthClear(true)}>清除该连接已保存的密钥</button>}
        {localDraft.clearKey && <p className="providerWarn">
          <span>保存后将清除该本地连接已保存的密钥。</span>
          <button type="button" className="providerLink" disabled={saving}
            onClick={() => setLocalAuthClear(false)}>撤销清除</button>
        </p>}
      </div>}
      {authSource === 'mcode' && <div className="providerAuthBody">
        <div className="providerAuthStatus">
          <span className={'providerBadge' + (base.mcodeInstalled ? ' ok' : ' pending')}>{base.mcodeInstalled ? '已安装' : '未安装'}</span>
          <span>MCODE Agent 复用本机登录，仅检测安装状态；不能在此填写 API Key。</span>
        </div>
      </div>}
    </section>;
  }

  const activeAuth = minimaxAuthStatus();

  return <form className="providerSettings" method="post" noValidate aria-label="模型设置" onSubmit={save}>
    <div className="providerLayout">
      <section className="providerAbilities" aria-label="任务与引擎">
        <h2 className="providerSectionTitle">任务与引擎（只选择来源与模型）</h2>
        <div className="providerAbilityList">
          {ALL_ROLES.map(role => {
            const selected = activeRole === role;
            const source = sourceOf(role);
            return <button key={role} type="button"
              className={'providerAbilityRow' + (selected ? ' active' : '')}
              aria-pressed={selected} onClick={() => selectAbility(role)}>
              <span className="providerAbilityName">{ROLE_INFO[role].label}</span>
              <span className="providerAbilityMeta" title={SOURCE_LABEL[source] + ' · ' + abilityModelLabel(role)}>{SOURCE_LABEL[source]} · {abilityModelLabel(role)}</span>
            </button>;
          })}
        </div>
      </section>
      <section className="providerDetail" aria-label={ROLE_INFO[activeRole].label + '设置'}>
        <h2 className="providerSectionTitle">连接信息（服务地址与密钥，集中管理）</h2>
        <div className="providerDetailHead">
          <h2>{ROLE_INFO[activeRole].label}</h2>
          <span className="providerCurrent">
            当前：{SOURCE_LABEL[activeSource]}{activeSource === 'minimax' && !activeAuth.ready ? ' · 待授权' : ''}
          </span>
        </div>
        <fieldset className="providerSources">
          <legend>来源</legend>
          <div className="providerSourceGroup">
            {SOURCES.map(source => {
              const checked = activeSource === source;
              return <label key={source} className={'providerSourceOption' + (checked ? ' selected' : '')}>
                <input type="radio" name={id + '-source'} value={source} checked={checked} disabled={saving}
                  onChange={() => chooseSource(activeRole, source)} />
                <span>{SOURCE_LABEL[source]}</span>
              </label>;
            })}
          </div>
        </fieldset>
        {renderCards()}
        {renderSourceDetail()}
      </section>
    </div>
    {renderAuth()}
    <p className="providerNotes">H3 / Hailuo 视频使用 MiniMax API Key（自动先出人物参考图与首帧图）· 3D 动画在本机 Three.js 渲染</p>
    {formError && <p className="providerError" role="alert">{formError}</p>}
    {saved && <p className="providerSavedMsg" role="status">{saved}</p>}
    <div className="providerFooter">
      <div className="providerImpact" role="status">
        <strong>保存影响 · 连通状态未检查</strong>
        <span>{impact.length ? '本次将更新：' + impact.join('、') : '尚未修改'}</span>
        <small>保存后对新请求生效</small>
      </div>
      <div className="providerActions">
        {onClose && <button type="button" className="minor" disabled={saving} onClick={onClose}>关闭</button>}
        <button type="submit" className="primary" disabled={saving || !dirty}>{saving ? '正在保存…' : '保存设置'}</button>
      </div>
    </div>
  </form>;
}

export function ProviderSettingsPane({ state, onReload, onSaved, onClose }: {
  state: ProviderSettingsState;
  onReload: () => void;
  onSaved?: (settings: ProviderSettings) => void;
  onClose?: () => void;
}) {
  if (state.kind === 'loading') return <div className="providerPane">
    <p role="status">正在读取模型设置…</p>
  </div>;
  if (state.kind === 'failed') return <div className="providerPane">
    <p className="providerError" role="alert">{state.message}</p>
    <div className="providerActions">
      <button type="button" className="minor" onClick={onReload}>重试读取</button>
    </div>
  </div>;
  return <div className="providerPane">
    <ProviderSettingsEditor settings={state.settings} onSaved={onSaved} onClose={onClose} />
  </div>;
}

export type SettingsTab = 'model' | 'platform' | 'team' | 'mcp';

const SETTINGS_TABS: readonly { id: SettingsTab; label: string }[] = [
  { id: 'model', label: '模型设置' },
  { id: 'platform', label: '平台设置' },
  { id: 'team', label: '团队设置' },
  { id: 'mcp', label: 'MCP' },
];

const SETTINGS_TAB_SUBTITLE: Record<SettingsTab, string> = {
  model: '按能力选择来源与模型',
  platform: '集中绑定与管理发布平台',
  team: '账号、成员与项目分享',
  mcp: '本地 MCP 桥接与访问令牌',
};

export function ProviderSettingsDialog({ close, initialTab = 'model', inviteCode = '' }: {
  close: () => void;
  initialTab?: SettingsTab;
  inviteCode?: string;
}) {
  const ref = useNativeDialog(close);
  const heading = useId();
  const { state, reload, update } = useProviderSettings();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const closeDialog = () => ref.current?.close();
  const tabId = (id: SettingsTab) => heading + '-tab-' + id;
  const panelId = (id: SettingsTab) => heading + '-panel-' + id;

  useEffect(() => {
    tabRefs.current[tab]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % SETTINGS_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = SETTINGS_TABS.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const next = SETTINGS_TABS[nextIndex].id;
    setTab(next);
    tabRefs.current[next]?.focus();
  }

  return <dialog className="providerSettingsDialog" ref={ref} aria-labelledby={heading}>
    <header>
      <h1 id={heading}>设置</h1>
      <small>{SETTINGS_TAB_SUBTITLE[tab]}</small>
      <button type="button" className="icon" aria-label="关闭" onClick={closeDialog}>
        <Icon name="close" />
      </button>
    </header>
    <div className="providerTabs" role="tablist" aria-label="设置分类">
      {SETTINGS_TABS.map((item, index) => {
        const selected = tab === item.id;
        return <button key={item.id} type="button" role="tab"
          ref={el => { tabRefs.current[item.id] = el; }}
          id={tabId(item.id)} aria-selected={selected} aria-controls={panelId(item.id)}
          tabIndex={selected ? 0 : -1}
          className={'providerTab' + (selected ? ' active' : '')}
          onClick={() => setTab(item.id)}
          onKeyDown={event => onTabKeyDown(event, index)}>
          {item.label}
        </button>;
      })}
    </div>
    <div className="providerTabPanel" role="tabpanel" id={panelId('model')} aria-labelledby={tabId('model')} hidden={tab !== 'model'}>
      <ProviderSettingsPane state={state} onReload={reload} onSaved={update} onClose={closeDialog} />
    </div>
    <div className="providerTabPanel" role="tabpanel" id={panelId('platform')} aria-labelledby={tabId('platform')} hidden={tab !== 'platform'}>
      {tab === 'platform' && <PlatformSettings />}
    </div>
    <div className="providerTabPanel" role="tabpanel" id={panelId('team')} aria-labelledby={tabId('team')} hidden={tab !== 'team'}>
      {tab === 'team' && <TeamSettings inviteCode={inviteCode} />}
    </div>
    <div className="providerTabPanel" role="tabpanel" id={panelId('mcp')} aria-labelledby={tabId('mcp')} hidden={tab !== 'mcp'}>
      {tab === 'mcp' && <McpSettings />}
    </div>
  </dialog>;
}
