import { useEffect, useState } from 'react';
import { OMNIVOICE_DEFAULT_VOICE, VOICE_PRESETS, isOmnivoiceModel, type VoicePreset } from './voicePresets';

export const CUSTOM_VOICE_OPTION = '__custom_voice__';

export type OmnivoiceVoiceConfig = { omnivoice: boolean; defaultVoice: string };

export function parseOmnivoiceVoiceConfig(raw: unknown): OmnivoiceVoiceConfig {
  const disabled = { omnivoice: false, defaultVoice: OMNIVOICE_DEFAULT_VOICE };
  if (!raw || typeof raw !== 'object') return disabled;
  const routes = (raw as Record<string, unknown>).routes;
  if (!routes || typeof routes !== 'object' || (routes as Record<string, unknown>).tts !== 'local') return disabled;
  const local = (raw as Record<string, unknown>).local;
  if (!local || typeof local !== 'object') return disabled;
  const tts = (local as Record<string, unknown>).tts;
  if (!tts || typeof tts !== 'object') return disabled;
  const profile = tts as Record<string, unknown>;
  if (typeof profile.model !== 'string' || !isOmnivoiceModel(profile.model)) return disabled;
  const voice = typeof profile.voice === 'string' ? profile.voice.trim() : '';
  return { omnivoice: true, defaultVoice: voice || OMNIVOICE_DEFAULT_VOICE };
}

export const VOICE_PRESET_GROUPS: readonly { label: string; presets: readonly VoicePreset[] }[] = (() => {
  const groups: { label: string; presets: VoicePreset[] }[] = [];
  for (const preset of VOICE_PRESETS) {
    const last = groups[groups.length - 1];
    if (last && last.label === preset.group) last.presets.push(preset);
    else groups.push({ label: preset.group, presets: [preset] });
  }
  return groups;
})();

const PRESET_BY_ID = new Map(VOICE_PRESETS.map(preset => [preset.id, preset]));

export function isVoicePresetId(value: string): boolean {
  return PRESET_BY_ID.has(value.trim());
}

export type VoicePresetSelectProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  defaultVoice: string;
  name?: string;
  disabled?: boolean;
  maxLength?: number;
  selectClassName?: string;
  inputClassName?: string;
  buttonClassName?: string;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
};

function defaultOptionText(defaultVoice: string): string {
  const preset = PRESET_BY_ID.get(defaultVoice);
  return preset
    ? `默认音色（当前配置：${preset.label} · ${defaultVoice}）`
    : `默认音色（当前配置：${defaultVoice}）`;
}

export function VoicePresetSelect({
  id, value, onChange, defaultVoice, name, disabled, maxLength,
  selectClassName, inputClassName, buttonClassName, invalid, describedBy, placeholder,
}: VoicePresetSelectProps) {
  const raw = value.trim();
  const effective = raw || defaultVoice;
  const known = effective === defaultVoice || isVoicePresetId(effective);
  const [customMode, setCustomMode] = useState(() => raw !== '' && !known);

  useEffect(() => {
    if (!raw) return;
    if (known) setCustomMode(false);
    else setCustomMode(true);
  }, [raw, known]);

  const described = describedBy || undefined;
  const invalidAttr = invalid ? true : undefined;

  if (customMode) {
    return <span className="voicePresetControl" style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}>
      <input
        id={id}
        name={name}
        className={inputClassName}
        type="text"
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={placeholder ?? '输入自定义音色 ID'}
        aria-invalid={invalidAttr}
        aria-describedby={described}
        onChange={event => onChange(event.target.value)}
      />
      <button
        type="button"
        className={buttonClassName}
        disabled={disabled}
        onClick={() => {
          setCustomMode(false);
          if (raw && !known) onChange(defaultVoice);
        }}
      >选择预置音色</button>
    </span>;
  }

  const groups = VOICE_PRESET_GROUPS.map(group => ({
    label: group.label,
    presets: group.presets.filter(preset => preset.id !== defaultVoice),
  })).filter(group => group.presets.length > 0);

  return <select
    id={id}
    name={name}
    className={selectClassName}
    value={effective}
    disabled={disabled}
    aria-invalid={invalidAttr}
    aria-describedby={described}
    onChange={event => {
      const next = event.target.value;
      if (next === CUSTOM_VOICE_OPTION) {
        setCustomMode(true);
        if (!raw) onChange(defaultVoice);
        return;
      }
      onChange(next);
    }}
  >
    <option value={defaultVoice}>{defaultOptionText(defaultVoice)}</option>
    {groups.map(group => <optgroup key={group.label} label={group.label}>
      {group.presets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
    </optgroup>)}
    <option value={CUSTOM_VOICE_OPTION}>自定义音色 ID…</option>
  </select>;
}
