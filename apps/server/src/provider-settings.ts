import { constants } from 'node:fs';
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  AI_ROLES, CHOICE_MODELS, MusicModelNameSchema, MusicProviderSchema, MusicSettingsSaveSchema,
  type AiRole, type AiRoutes, type AiSource, type LocalKind, type LocalProfile,
  type ModelChoices, type MusicProvider, type MusicSettings, type ProviderSettings, type UrlMusicProvider,
} from '@vmaker/shared';
import { normalizeMusicUrl } from './music-http.js';
import { queueLibrary } from './library-queue.js';
import { removeFileQuietly, writeTempBinary } from './media-files.js';

const FILE_NAME = 'music-settings.json';
const MAX_BYTES = 64 * 1024;
const CORRUPT = '音乐设置文件已损坏，未覆盖原文件，请修复或移除后重试';
const STALE = '设置已更新，请刷新后重试';
const STALE_MUSIC = '音乐设置已更新，请刷新后重试';
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const KEY_LIKE_RE = /^(sk|ak|pk)-/i;
const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const LOCAL_VOICE_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._()-]{0,99}$/;
const KINDS = ['text', 'image', 'tts'] as const;
const MINIMAX_ENV_KEYS = ['MINIMAX_CN_API_KEY', 'MINIMAX_API_KEY'] as const;
type MinimaxKeySource = 'environment' | 'stored' | 'none';

const StoredProfileSchema = z.object({
  url: z.string().min(1).max(2048),
  model: z.string().max(96),
  apiKey: z.string().min(1).max(2048).optional(),
}).strict();

const StoredProfilesSchema = z.object({
  'ace-step': StoredProfileSchema.optional(),
  'minimax-compatible': StoredProfileSchema.optional(),
}).strict();

const StoredSettingsSchema = z.object({
  revision: z.number().int().min(0).safe(),
  provider: MusicProviderSchema,
  profiles: StoredProfilesSchema,
}).strict();

export type StoredMusicSettings = z.infer<typeof StoredSettingsSchema>;

const SourceSchema = z.enum(['mcode', 'minimax', 'local'] as const, {
  message: '模型来源无效', required_error: '请选择模型来源', invalid_type_error: '模型来源无效',
});

const RoutesSchema = z.object({
  director: SourceSchema,
  code: SourceSchema,
  agent: SourceSchema,
  reason: SourceSchema,
  image: SourceSchema,
  tts: SourceSchema,
}).strict('模型路由含有不支持的字段');

const StoredLocalProfileSchema = z.object({
  url: z.string().min(1).max(2048),
  model: z.string().min(1).max(100),
  apiKey: z.string().min(1).max(2048).optional(),
  voice: z.string().min(1).max(100).optional(),
}).strict();

const StoredLocalSchema = z.object({
  text: StoredLocalProfileSchema.optional(),
  image: StoredLocalProfileSchema.optional(),
  tts: StoredLocalProfileSchema.optional(),
}).strict();

const ChoiceValueSchema = z.string({ message: '模型型号无效' }).min(1, '模型型号无效').max(100, '模型型号过长');
const ChoicesSchema = z.object({
  director: ChoiceValueSchema.optional(),
  code: ChoiceValueSchema.optional(),
  agent: ChoiceValueSchema.optional(),
  reason: ChoiceValueSchema.optional(),
  image: ChoiceValueSchema.optional(),
  tts: ChoiceValueSchema.optional(),
}).strict('模型选择含有不支持的字段');

const StoredDocumentSchema = z.object({
  revision: z.number().int().min(0).safe(),
  provider: MusicProviderSchema,
  profiles: StoredProfilesSchema,
  routes: RoutesSchema.optional(),
  local: StoredLocalSchema.optional(),
  choices: ChoicesSchema.optional(),
  minimaxKey: z.string().min(1).max(2048).optional(),
}).strict();

type StoredDocument = z.infer<typeof StoredDocumentSchema>;
type StoredLocalProfile = z.infer<typeof StoredLocalProfileSchema>;

const LocalSaveProfileSchema = z.object({
  url: z.string({ message: '服务地址无效' }).max(2048, '服务地址过长'),
  model: z.string({ message: '模型名无效' }).max(100, '模型名过长'),
  apiKey: z.string({ message: '密钥无效' }).max(2048, '密钥过长').optional(),
  clearKey: z.boolean({ message: '清除密钥参数无效' }).optional(),
  voice: z.string({ message: '默认音色无效' }).max(100, '默认音色过长').optional(),
}).strict('本地配置含有不支持的字段');

const LocalSaveSchema = z.object({
  text: LocalSaveProfileSchema.optional(),
  image: LocalSaveProfileSchema.optional(),
  tts: LocalSaveProfileSchema.optional(),
}).strict('本地配置含有不支持的渠道');

const MusicUpdateSchema = MusicSettingsSaveSchema.omit({ revision: true });
type MusicUpdate = z.infer<typeof MusicUpdateSchema>;
type LocalSaveInput = z.infer<typeof LocalSaveProfileSchema>;

const ProviderSaveSchema = z.object({
  revision: z.number({ message: '设置修订号无效' }).int('设置修订号无效').min(0, '设置修订号无效').safe(),
  routes: RoutesSchema,
  local: LocalSaveSchema.optional(),
  choices: ChoicesSchema.optional(),
  minimaxKey: z.string({ message: '密钥无效' }).max(2048, '密钥过长').optional(),
  clearMinimaxKey: z.boolean({ message: '清除密钥参数无效' }).optional(),
  music: MusicUpdateSchema.optional(),
}).strict('模型设置请求含有不支持的字段');

const DEFAULT_ROUTES: AiRoutes = {
  director: 'minimax', code: 'minimax', agent: 'minimax',
  reason: 'minimax', image: 'minimax', tts: 'minimax',
};

function corruptError(): Error {
  return new Error(CORRUPT);
}

function defaultRoutes(): AiRoutes {
  return { ...DEFAULT_ROUTES };
}

function validMusicModel(value: string, allowEmpty: boolean) {
  if (value === '') return allowEmpty;
  return MusicModelNameSchema.safeParse(value).success;
}

function validMusicUrl(provider: UrlMusicProvider, value: string) {
  try {
    return normalizeMusicUrl(provider, value) === value;
  } catch {
    return false;
  }
}

function localUrlError(): Error {
  return new Error('本地服务地址无效，仅支持不含凭据、查询串和片段的 HTTP 或 HTTPS 地址');
}

function normalizeLocalUrl(raw: string): string {
  if (typeof raw !== 'string') throw localUrlError();
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) throw localUrlError();
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) throw localUrlError();
  if (!/^https?:\/\//i.test(trimmed)) throw localUrlError();
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  if (!authority || authority.includes('@')) throw localUrlError();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw localUrlError();
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
    || url.username || url.password || url.search || url.hash) {
    throw localUrlError();
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (!path || path === '/') return url.origin;
  return `${url.origin}${path}`;
}

function validStoredLocalUrl(value: string): boolean {
  try {
    return normalizeLocalUrl(value) === value;
  } catch {
    return false;
  }
}

function validLocalModel(value: string): boolean {
  return LOCAL_MODEL_RE.test(value) && !KEY_LIKE_RE.test(value);
}

function validVoice(value: string): boolean {
  return LOCAL_VOICE_RE.test(value) && value === value.trim();
}

function validStoredKey(value: string): boolean {
  return value.length > 0 && value.length <= 2048 && value === value.trim() && !CONTROL_CHAR_RE.test(value);
}

function validEnvKey(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

let isolatedMinimaxEnvKey: string | undefined;

function minimaxEnvKey(): string | undefined {
  for (const name of MINIMAX_ENV_KEYS) {
    const key = validEnvKey(process.env[name]);
    if (key) return key;
  }
  return undefined;
}

/**
 * 显式把 MiniMax 环境密钥收进进程内存，并清除两个进程环境变量，
 * 防止后续 FFmpeg、Chrome、模型子进程默认继承。可重入，不持久化。
 */
export function isolateMinimaxEnvironment(): void {
  const key = minimaxEnvKey();
  if (key) isolatedMinimaxEnvKey = key;
  for (const name of MINIMAX_ENV_KEYS) delete process.env[name];
}

/** MiniMax 授权唯一来源：非空环境密钥优先（CN 再用通用，含已隔离内存密钥），否则回退有效已保存密钥。 */
export function resolveMinimaxAuth(storedKey?: string): { key?: string; source: MinimaxKeySource } {
  const envKey = minimaxEnvKey() ?? isolatedMinimaxEnvKey;
  if (envKey) return { key: envKey, source: 'environment' };
  if (storedKey) return { key: storedKey, source: 'stored' };
  return { source: 'none' };
}

function validChoiceValue(role: AiRole, source: AiSource, value: string): boolean {
  if (source === 'local') return validLocalModel(value);
  return CHOICE_MODELS[source][role].includes(value);
}

function assertValidChoice(role: AiRole, source: AiSource, value: string) {
  if (validChoiceValue(role, source, value)) return;
  if (source === 'mcode' && (role === 'image' || role === 'tts')) {
    throw new Error('MCODE 图像与语音由平台自动选择，不能指定型号');
  }
  if (source === 'local') throw new Error('本地模型名需为 1 至 100 位字母、数字或 ._:-/，且不能像密钥');
  throw new Error('所选模型不适用于该能力或来源');
}

function validateStoredMusic(profiles: StoredDocument['profiles']) {
  const ace = profiles['ace-step'];
  if (ace && (!validMusicModel(ace.model, true) || !validMusicUrl('ace-step', ace.url))) throw corruptError();
  const compatible = profiles['minimax-compatible'];
  if (compatible && (!validMusicModel(compatible.model, false) || !validMusicUrl('minimax-compatible', compatible.url))) {
    throw corruptError();
  }
}

function validateStored(data: unknown): StoredDocument {
  const parsed = StoredDocumentSchema.safeParse(data);
  if (!parsed.success) throw corruptError();
  const doc = parsed.data;
  validateStoredMusic(doc.profiles);
  if (doc.local) {
    for (const kind of KINDS) {
      const profile = doc.local[kind];
      if (!profile) continue;
      if (!validStoredLocalUrl(profile.url) || !validLocalModel(profile.model)) throw corruptError();
      if (profile.voice !== undefined && (kind !== 'tts' || !validVoice(profile.voice))) throw corruptError();
      if (profile.apiKey !== undefined && !validStoredKey(profile.apiKey)) throw corruptError();
    }
  }
  if (doc.minimaxKey !== undefined && !validStoredKey(doc.minimaxKey)) throw corruptError();
  if (doc.choices) {
    const routes = doc.routes ?? defaultRoutes();
    for (const role of AI_ROLES) {
      const value = doc.choices[role];
      if (value !== undefined && !validChoiceValue(role, routes[role], value)) throw corruptError();
    }
  }
  return doc;
}

async function readStored(root: string): Promise<StoredDocument> {
  const file = resolve(root, FILE_NAME);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { revision: 0, provider: 'mcode', profiles: {} };
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_BYTES) throw corruptError();
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: string;
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw corruptError();
    raw = await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw corruptError();
  }
  return validateStored(data);
}

function publicMusic(stored: StoredMusicSettings): MusicSettings {
  const profiles: MusicSettings['profiles'] = {};
  for (const provider of ['ace-step', 'minimax-compatible'] as const) {
    const profile = stored.profiles[provider];
    if (profile) profiles[provider] = { url: profile.url, model: profile.model, hasKey: !!profile.apiKey };
  }
  return { revision: stored.revision, provider: stored.provider, profiles };
}

function musicFromDocument(doc: StoredDocument): StoredMusicSettings {
  return { revision: doc.revision, provider: doc.provider, profiles: structuredClone(doc.profiles) };
}

function publicLocal(local: StoredDocument['local']): Partial<Record<LocalKind, LocalProfile>> {
  const out: Partial<Record<LocalKind, LocalProfile>> = {};
  if (!local) return out;
  for (const kind of KINDS) {
    const profile = local[kind];
    if (!profile) continue;
    out[kind] = {
      url: profile.url,
      model: profile.model,
      hasKey: !!profile.apiKey,
      ...(profile.voice ? { voice: profile.voice } : {}),
    };
  }
  return out;
}

function publicChoices(choices: StoredDocument['choices']): ModelChoices | undefined {
  if (!choices) return undefined;
  const out: ModelChoices = {};
  for (const role of AI_ROLES) {
    const value = choices[role];
    if (value !== undefined) out[role] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function publicProviderSettings(doc: StoredDocument, installed: boolean): ProviderSettings {
  const choices = publicChoices(doc.choices);
  const minimax = resolveMinimaxAuth(doc.minimaxKey);
  return {
    revision: doc.revision,
    routes: doc.routes ? { ...doc.routes } : defaultRoutes(),
    local: publicLocal(doc.local),
    ...(choices ? { choices } : {}),
    minimaxKeySource: minimax.source,
    minimaxHasKey: minimax.source !== 'none',
    mcodeInstalled: installed,
    music: publicMusic(musicFromDocument(doc)),
  };
}

async function writeStored(root: string, doc: StoredDocument) {
  const validated = validateStored(doc);
  const file = resolve(root, FILE_NAME);
  await mkdir(root, { recursive: true });
  const tmp = await writeTempBinary(root, 'json', Buffer.from(JSON.stringify(validated) + '\n', 'utf8'));
  try {
    await rename(tmp, file);
  } catch (error) {
    await removeFileQuietly(tmp);
    throw error;
  }
}

function applyMusicUpdate(current: StoredMusicSettings, input: MusicUpdate, allowUnconfigured: boolean): StoredMusicSettings {
  const provider: MusicProvider = input.provider;
  const profiles = structuredClone(current.profiles);
  if (provider === 'ace-step' || provider === 'minimax-compatible') {
    const rawUrl = typeof input.url === 'string' ? input.url : '';
    if (!rawUrl.trim()) {
      if (!allowUnconfigured) throw new Error('请填写服务地址');
      if (input.apiKey?.trim()) throw new Error('请填写服务地址');
      const existing = profiles[provider];
      if (input.clearKey && existing) delete existing.apiKey;
      return { revision: current.revision, provider, profiles };
    }
    const url = normalizeMusicUrl(provider, rawUrl);
    const rawModel = input.model;
    if (rawModel !== undefined && /\p{Cc}/u.test(rawModel)) throw new Error('模型名包含无效字符');
    const trimmed = rawModel?.trim() ?? '';
    const model = provider === 'ace-step' ? trimmed : trimmed || 'music-2.6';
    if (!validMusicModel(model, provider === 'ace-step')) {
      const checked = MusicModelNameSchema.safeParse(model);
      throw new Error(checked.success ? '模型名无效' : checked.error.issues[0]?.message ?? '模型名无效');
    }
    if (input.apiKey !== undefined && /[\0\r\n]/u.test(input.apiKey)) throw new Error('密钥包含无效字符');
    const suppliedKey = input.apiKey?.trim() ?? '';
    if (input.clearKey && suppliedKey) throw new Error('清除密钥与填写密钥不能同时使用');
    const previous = profiles[provider];
    let apiKey: string | undefined;
    if (input.clearKey) apiKey = undefined;
    else if (suppliedKey) apiKey = suppliedKey;
    else if (previous && previous.url === url) apiKey = previous.apiKey;
    else apiKey = undefined;
    profiles[provider] = { url, model, ...(apiKey ? { apiKey } : {}) };
  }
  return { revision: current.revision, provider, profiles };
}

function normalizeVoice(raw: string): string | undefined {
  if (CONTROL_CHAR_RE.test(raw)) throw new Error('默认音色包含无效字符');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!validVoice(trimmed)) throw new Error('默认音色需为 1 至 100 位有效字符，且首尾不能为空白');
  return trimmed;
}

function buildLocalProfile(previous: StoredLocalProfile | undefined, kind: LocalKind, input: LocalSaveInput): StoredLocalProfile {
  const url = normalizeLocalUrl(input.url);
  const model = input.model.trim();
  if (!model) throw new Error('请填写本地模型名');
  if (!validLocalModel(model)) throw new Error('本地模型名需为 1 至 100 位字母、数字或 ._:-/，且不能像密钥');
  let voice: string | undefined;
  if (kind === 'tts') {
    voice = input.voice === undefined ? previous?.voice : normalizeVoice(input.voice);
  } else if (input.voice !== undefined && input.voice.trim()) {
    throw new Error('仅语音本地配置支持默认音色');
  }
  if (input.apiKey !== undefined && CONTROL_CHAR_RE.test(input.apiKey)) throw new Error('密钥包含无效字符');
  const suppliedKey = input.apiKey?.trim() ?? '';
  if (input.clearKey && suppliedKey) throw new Error('清除密钥与填写密钥不能同时使用');
  let apiKey: string | undefined;
  if (input.clearKey) apiKey = undefined;
  else if (suppliedKey) apiKey = suppliedKey;
  else if (previous && previous.url === url) apiKey = previous.apiKey;
  else apiKey = undefined;
  const profile: StoredLocalProfile = { url, model };
  if (apiKey) profile.apiKey = apiKey;
  if (voice) profile.voice = voice;
  return profile;
}

async function probeMcodeInstalled(): Promise<boolean> {
  try {
    const mod = await import('./mcode-provider.js');
    return (await mod.mcodeInstalled()) === true;
  } catch {
    return false;
  }
}

export async function loadProviders(root: string): Promise<{
  revision: number;
  routes: AiRoutes;
  local: Partial<Record<LocalKind, { url: string; model: string; apiKey?: string; voice?: string }>>;
  choices?: ModelChoices;
  minimaxKey?: string;
  music: StoredMusicSettings;
}> {
  const doc = await readStored(root);
  const local: Partial<Record<LocalKind, { url: string; model: string; apiKey?: string; voice?: string }>> = {};
  if (doc.local) {
    for (const kind of KINDS) {
      const profile = doc.local[kind];
      if (!profile) continue;
      local[kind] = {
        url: profile.url,
        model: profile.model,
        ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
        ...(profile.voice ? { voice: profile.voice } : {}),
      };
    }
  }
  const choices = publicChoices(doc.choices);
  const minimax = resolveMinimaxAuth(doc.minimaxKey);
  return {
    revision: doc.revision,
    routes: doc.routes ? { ...doc.routes } : defaultRoutes(),
    local,
    ...(choices ? { choices } : {}),
    ...(minimax.key ? { minimaxKey: minimax.key } : {}),
    music: musicFromDocument(doc),
  };
}

export async function readProviderSettings(root: string): Promise<ProviderSettings> {
  const doc = await readStored(root);
  return publicProviderSettings(doc, await probeMcodeInstalled());
}

export async function saveProviderSettings(root: string, input: unknown): Promise<ProviderSettings> {
  const parsed = ProviderSaveSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '模型设置参数无效');
  const data = parsed.data;
  const next = await queueLibrary(resolve(root, FILE_NAME), async () => {
    const current = await readStored(root);
    if (data.revision !== current.revision) throw new Error(STALE);
    const currentMusic = musicFromDocument(current);
    const music = data.music ? applyMusicUpdate(currentMusic, data.music, true) : currentMusic;
    let local: StoredDocument['local'];
    if (data.local === undefined) {
      local = current.local ? structuredClone(current.local) : undefined;
    } else {
      local = current.local ? structuredClone(current.local) : {};
      for (const kind of KINDS) {
        const entry = data.local[kind];
        if (!entry) continue;
        local[kind] = buildLocalProfile(current.local?.[kind], kind, entry);
      }
      if (Object.keys(local).length === 0) local = undefined;
    }
    let choices: ModelChoices | undefined;
    if (data.choices !== undefined) {
      const picked: ModelChoices = {};
      for (const role of AI_ROLES) {
        const value = data.choices[role];
        if (value === undefined) continue;
        assertValidChoice(role, data.routes[role], value);
        picked[role] = value;
      }
      choices = Object.keys(picked).length > 0 ? picked : undefined;
    } else if (current.choices) {
      const kept: ModelChoices = {};
      const previousRoutes = current.routes ?? defaultRoutes();
      for (const role of AI_ROLES) {
        const value = current.choices[role];
        if (value === undefined) continue;
        if (data.routes[role] !== previousRoutes[role]) continue;
        kept[role] = value;
      }
      choices = Object.keys(kept).length > 0 ? kept : undefined;
    }
    const suppliedMini = data.minimaxKey === undefined ? '' : (() => {
      if (CONTROL_CHAR_RE.test(data.minimaxKey)) throw new Error('MiniMax 密钥包含无效字符');
      return data.minimaxKey.trim();
    })();
    if (data.clearMinimaxKey && suppliedMini) throw new Error('清除密钥与填写密钥不能同时使用');
    if (resolveMinimaxAuth(current.minimaxKey).source === 'environment'
      && (data.clearMinimaxKey || suppliedMini)) {
      throw new Error('MiniMax API Key 已由环境变量提供，不能在设置中修改或清除');
    }
    let minimaxKey: string | undefined;
    if (data.clearMinimaxKey) minimaxKey = undefined;
    else if (suppliedMini) minimaxKey = suppliedMini;
    else minimaxKey = current.minimaxKey;
    const next: StoredDocument = {
      revision: current.revision + 1,
      provider: music.provider,
      profiles: music.profiles,
      routes: { ...data.routes },
      ...(local ? { local } : {}),
      ...(choices ? { choices } : {}),
      ...(minimaxKey ? { minimaxKey } : {}),
    };
    await writeStored(root, next);
    return next;
  });
  return publicProviderSettings(next, await probeMcodeInstalled());
}

export async function loadMusicSettings(root: string): Promise<StoredMusicSettings> {
  return musicFromDocument(await readStored(root));
}

export async function readMusicSettings(root: string): Promise<MusicSettings> {
  return publicMusic(await loadMusicSettings(root));
}

export async function saveMusicSettings(root: string, input: unknown): Promise<MusicSettings> {
  const parsed = MusicSettingsSaveSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '音乐设置参数无效');
  return await queueLibrary(resolve(root, FILE_NAME), async () => {
    const current = await readStored(root);
    if (parsed.data.revision !== current.revision) throw new Error(STALE_MUSIC);
    const currentMusic = musicFromDocument(current);
    const music = applyMusicUpdate(currentMusic, parsed.data, false);
    const next: StoredDocument = {
      ...current,
      revision: current.revision + 1,
      provider: music.provider,
      profiles: music.profiles,
    };
    await writeStored(root, next);
    return publicMusic(musicFromDocument(next));
  });
}
