import type { AiRole, AiSource, AiRoutes, LocalKind } from '@vmaker/shared';
import { loadProviders, resolveMinimaxAuth } from './provider-settings.js';

export type LocalTarget = { url: string; model: string; apiKey?: string; voice?: string };
export type ModelChoices = Partial<Record<AiRole, string>>;
export type StoredMusic = {
  revision: number;
  provider: 'mcode' | 'official' | 'ace-step' | 'minimax-compatible';
  profiles: Partial<Record<'ace-step' | 'minimax-compatible', { url: string; model: string; apiKey?: string }>>;
};
export type RouteConfig = {
  routes: AiRoutes;
  local: Partial<Record<LocalKind, LocalTarget>>;
  choices?: ModelChoices;
  minimaxKey?: string;
  music: StoredMusic;
};

export const AI_ROLES: readonly AiRole[] = ['director', 'code', 'agent', 'reason', 'image', 'tts'];
export const MCODE_TEXT_MODELS = {
  director: 'minimax/MiniMax-M4',
  code: 'minimax/MiniMax-M4',
  agent: 'minimax/MiniMax-M3.1-Flash',
  reason: 'minimax/MiniMax-M3.1-Flash',
} as const;
export const MCODE_IMAGE_MODEL = 'mcode-image';
export const MCODE_VOICE_MODEL = 'mcode-speech';
export const V5_MINIMAX_ROOT = 'https://api.minimaxi.com';
export const V5_MODELS: Record<AiRole, string> = {
  director: 'MiniMax-M4',
  code: 'MiniMax-M4',
  agent: 'MiniMax-M3.1-Flash',
  reason: 'MiniMax-M3.1-Flash',
  image: 'MiniMax-H3-Image',
  tts: 'speech-2.8-hd',
};
export const V5_MUSIC_MODEL = 'music-2.6';

/** 各来源允许选择的正式模型名，顺序即推荐顺序。MCODE 媒体模型由平台自动选择。 */
export const CHOICE_MODELS: Record<'minimax' | 'mcode', Record<AiRole, readonly string[]>> = {
  minimax: {
    director: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    code: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    agent: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    reason: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    image: ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'],
    tts: ['speech-2.8-hd', 'speech-2.8-turbo'],
  },
  mcode: {
    director: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    code: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    agent: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    reason: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    image: [],
    tts: [],
  },
};

const DEFAULT_ROUTES: AiRoutes = {
  director: 'minimax', code: 'minimax', agent: 'minimax',
  reason: 'minimax', image: 'minimax', tts: 'minimax',
};
const EMPTY_MUSIC: StoredMusic = { revision: 0, provider: 'mcode', profiles: {} };
const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,95}$/;
const KEY_LIKE_MODEL_RE = /^(?:sk|ak|pk|key|api)[-_]/i;

/** 读取 v5 路由配置；未传 root 时沿用旧路由默认（六个 minimax，音乐 mcode），但仍解析同一环境授权。 */
export async function loadRouteConfig(root?: string): Promise<RouteConfig> {
  if (!root) {
    const auth = resolveMinimaxAuth();
    return {
      routes: { ...DEFAULT_ROUTES },
      local: {},
      ...(auth.key ? { minimaxKey: auth.key } : {}),
      music: { ...EMPTY_MUSIC, profiles: {} },
    };
  }
  const loaded = await loadProviders(root);
  const key = loaded.minimaxKey?.trim();
  const choices = (loaded as { choices?: ModelChoices }).choices;
  return {
    routes: loaded.routes,
    local: loaded.local,
    ...(choices && typeof choices === 'object' ? { choices: { ...choices } } : {}),
    ...(key ? { minimaxKey: key } : {}),
    music: loaded.music,
  };
}

export function v5Key(config: RouteConfig): string | undefined {
  const key = config.minimaxKey?.trim();
  return key ? key : undefined;
}

export function localKindForRole(role: AiRole): LocalKind {
  if (role === 'image') return 'image';
  if (role === 'tts') return 'tts';
  return 'text';
}

const LOCAL_MISSING: Record<LocalKind, string> = {
  text: '本地文本模型服务未配置，请先在模型服务设置中填写本地服务网址和模型',
  image: '本地生图服务未配置，请先在模型服务设置中填写本地服务网址和模型',
  tts: '本地语音服务未配置，请先在模型服务设置中填写本地服务网址和模型',
};
const LOCAL_BAD_URL = '本地服务地址需为不含凭据、查询和片段的 http(s) 服务根';
const INVALID_CHOICE = '所选模型不受支持，请重新选择';

export function localTargetFor(config: RouteConfig, kind: LocalKind): LocalTarget {
  const profile = config.local[kind];
  if (!profile || typeof profile.url !== 'string' || typeof profile.model !== 'string'
    || !profile.url.trim() || !profile.model.trim()) {
    throw new Error(LOCAL_MISSING[kind]);
  }
  const url = profile.url.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(LOCAL_BAD_URL);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(LOCAL_BAD_URL);
  }
  const apiKey = typeof profile.apiKey === 'string' && profile.apiKey.trim() ? profile.apiKey.trim() : undefined;
  const voice = typeof profile.voice === 'string' && profile.voice.trim() ? profile.voice.trim() : undefined;
  return { url, model: profile.model.trim(), ...(apiKey ? { apiKey } : {}), ...(voice ? { voice } : {}) };
}

/** 校验并返回指定来源下该角色的模型选择；未选择时返回 undefined。 */
export function choiceFor(config: RouteConfig, role: AiRole, source: AiSource): string | undefined {
  const raw = config.choices?.[role];
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (source === 'minimax' || source === 'mcode') {
    if (!CHOICE_MODELS[source][role].includes(value)) throw new Error(INVALID_CHOICE);
    return value;
  }
  if (source === 'local') {
    if (value.length > 96 || !LOCAL_MODEL_RE.test(value) || KEY_LIKE_MODEL_RE.test(value) || /Bearer/i.test(value)) {
      throw new Error('本地模型名无效，不能填写疑似密钥');
    }
    return value;
  }
  return undefined;
}

/** 本地模型名按角色覆盖，未指定时沿用该服务保存的默认型号。 */
export function localModelForRole(config: RouteConfig, role: AiRole): string {
  const target = localTargetFor(config, localKindForRole(role));
  return choiceFor(config, role, 'local') ?? target.model;
}

export function localRoleTarget(config: RouteConfig, role: AiRole): LocalTarget {
  const target = localTargetFor(config, localKindForRole(role));
  const model = choiceFor(config, role, 'local') ?? target.model;
  return { ...target, model };
}

/** MCODE 文本模型映射为宿主支持的正式标识；媒体角色不接受型号覆盖。 */
export function mcodeTextModel(config: RouteConfig, role: 'director' | 'code' | 'agent' | 'reason'): string {
  const choice = choiceFor(config, role, 'mcode');
  return choice ? `minimax/${choice}` : MCODE_TEXT_MODELS[role];
}

const USAGE_MODEL_RE = /^[\w.:-]{1,180}$/;
const LOCAL_MODEL_MAX = 100;
const safePart = (value: string): string => value.replace(/[^\w.:-]/g, '-').slice(0, 150);

/** 本地媒体与用量共用带来源的模型名，长度不超过媒体模型限制。 */
export function localModelFor(actualModel: string): string {
  const safe = safePart(actualModel) || 'model';
  return `local:${safe}`.slice(0, LOCAL_MODEL_MAX);
}

/** 用量模型名区分来源，且不伪造版本或报价。 */
export function usageModelFor(source: AiSource, actualModel: string): string {
  let value: string;
  if (source === 'mcode') {
    value = actualModel.startsWith('mcode-') ? actualModel : `mcode:${safePart(actualModel.split('/').pop() || actualModel)}`;
  } else if (source === 'local') {
    value = localModelFor(actualModel);
  } else {
    value = actualModel;
  }
  return USAGE_MODEL_RE.test(value) ? value : 'unknown';
}

const manifestSafe = (value: string): string => value.replace(/[^\w.-]/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '');

/** 制片清单用可区分的来源标识，避免切换来源后错误续做。 */
export function filmModelId(source: AiSource, role: AiRole, actualModel: string): string {
  if (source === 'minimax') return actualModel;
  let id: string;
  if (source === 'mcode') {
    if (role === 'tts') id = MCODE_VOICE_MODEL;
    else if (actualModel.includes('MiniMax-M4')) id = 'mcode-MiniMax-M4';
    else if (actualModel.includes('M3.1')) id = 'mcode-MiniMax-M3.1-Flash';
    else id = `mcode-${manifestSafe(actualModel)}`;
  } else {
    id = `local-${manifestSafe(actualModel) || 'model'}`;
  }
  return id.slice(0, 100).replace(/[-.]+$/, '') || 'local';
}

/** 供官方调用判断返回模型是否与约定一致。 */
export function isM4Model(model: string): boolean {
  return model === 'MiniMax-M4' || model === 'minimax/MiniMax-M4';
}
