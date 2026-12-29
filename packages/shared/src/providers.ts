import type { MusicSettings, MusicSettingsSave } from './sound';

export type AiSource = 'mcode' | 'minimax' | 'local';
export type AiRole = 'director' | 'code' | 'agent' | 'reason' | 'image' | 'tts';
export type LocalKind = 'text' | 'image' | 'tts';
export type AiRoutes = Record<AiRole, AiSource>;
export type LocalProfile = { url: string; model: string; hasKey: boolean; voice?: string };
export type ModelChoices = Partial<Record<AiRole, string>>;

export type ProviderSettings = {
  revision: number;
  routes: AiRoutes;
  local: Partial<Record<LocalKind, LocalProfile>>;
  choices?: ModelChoices;
  minimaxKeySource?: 'environment' | 'stored' | 'none';
  minimaxHasKey: boolean;
  mcodeInstalled: boolean;
  music: MusicSettings;
};

export type ProviderSave = {
  revision: number;
  routes: AiRoutes;
  local?: Partial<Record<LocalKind, { url: string; model: string; apiKey?: string; clearKey?: boolean; voice?: string }>>;
  choices?: ModelChoices;
  minimaxKey?: string;
  clearMinimaxKey?: boolean;
  music?: Omit<MusicSettingsSave, 'revision'>;
};

export const AI_SOURCES = ['mcode', 'minimax', 'local'] as const;
export const AI_ROLES = ['director', 'code', 'agent', 'reason', 'image', 'tts'] as const;
export const LOCAL_KINDS = ['text', 'image', 'tts'] as const;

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
