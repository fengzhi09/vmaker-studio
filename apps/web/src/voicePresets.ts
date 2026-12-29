export type VoicePreset = {
  id: string;
  group: string;
  index: number;
  label: string;
};

export const OMNIVOICE_MODEL = 'omnivoice';
export const OMNIVOICE_URL = 'http://127.0.0.1:8003/v1';
export const OMNIVOICE_DEFAULT_VOICE = 'zh-m-youth-1';

const LANGUAGES = [
  { code: 'zh', label: '中文' },
  { code: 'en', label: '英文' },
] as const;

const GENDERS = [
  { code: 'm', label: '男声' },
  { code: 'f', label: '女声' },
] as const;

const AGES = [
  { code: 'teen', label: '少年' },
  { code: 'youth', label: '青年' },
  { code: 'middle', label: '中年' },
  { code: 'senior', label: '老年' },
] as const;

const presets: VoicePreset[] = [];
for (const language of LANGUAGES) {
  for (const gender of GENDERS) {
    for (const age of AGES) {
      const group = `${language.label} ${gender.label} ${age.label}`;
      for (let index = 1; index <= 4; index += 1) {
        const id = `${language.code}-${gender.code}-${age.code}-${index}`;
        presets.push(Object.freeze({ id, group, index, label: `${group} ${index}` }));
      }
    }
  }
}

export const VOICE_PRESETS: readonly VoicePreset[] = Object.freeze(presets);

export function isOmnivoiceModel(model: string): boolean {
  return model.trim().toLowerCase() === OMNIVOICE_MODEL;
}
