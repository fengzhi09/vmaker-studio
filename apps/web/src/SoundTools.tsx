import { useEffect, useRef, useState } from 'react';
import { FPS, locate, McodeMusicRequestSchema, SoundAssetSchema, totalFrames, type SoundClip } from '@vmaker/shared';
import type { Editor } from './editor';
import { usageContext } from './usage';
import { rpc } from './rpc';
import { format, Icon } from './ui';
import { SoundEditor } from './SoundEditor';
import { AudioLibrary, buildSoundClipFromAsset } from './AudioLibrary';
import { useSoundPreview } from './useSoundPreview';
import {
  isUrlProvider, MusicSettingsPane, providerLabel, useMusicSettings,
  type MusicProvider, type MusicSettingsState, type UrlMusicProvider,
} from './MusicSettings';
import './SoundTools.css';

type Kind = SoundClip['kind'];
type StatusMode = MusicProvider | 'effect';
type CustomMusicRequest = {
  kind: 'music';
  provider: UrlMusicProvider;
  revision: number;
  prompt: string;
  lyrics?: string;
};
type Generation =
  | ReturnType<typeof McodeMusicRequestSchema.parse>
  | { kind: Kind; prompt: string; lyrics?: string }
  | CustomMusicRequest;
type SourceError = { message: string; field?: string };
type ReadyMeta = { prompt?: string; lyrics?: string };

function statusErrorText(mode: StatusMode, message: string) {
  if (mode === 'official' || mode === 'effect') {
    if (message.includes('全本地模式')) return '云端音乐未开放：当前仅使用本地模型。';
    if (message.includes('音乐来源不匹配')) return '云端音乐未开放：当前使用 MCODE 音乐。';
    return '云端音乐未开放：' + message;
  }
  if (mode === 'mcode') {
    if (message.includes('音乐来源不匹配')) return 'MCODE 音乐不可用，请检查本机 MCODE 安装状态。';
    return message;
  }
  return message;
}

function useMusicStatus(mode: StatusMode, enabled: boolean, revision?: number) {
  const [status, setStatus] = useState<{ mode: StatusMode; model: string; error?: string }>();
  useEffect(() => {
    if (!enabled) {
      setStatus(undefined);
      return;
    }
    const controller = new AbortController();
    const params = mode === 'mcode' ? { provider: 'mcode' }
      : mode === 'ace-step' || mode === 'minimax-compatible' ? { provider: mode } : {};
    rpc<{ music: string }>('media.music.status', params, { signal: controller.signal })
      .then(({ music }) => {
        if (!music) throw new Error('音乐来源不匹配，请检查服务版本');
        const matches = mode === 'mcode' ? music === 'mcode-music'
          : mode === 'official' || mode === 'effect' ? music !== 'mcode-music'
          : music.startsWith(mode + ':');
        if (!matches) throw new Error('音乐来源不匹配，请检查服务版本');
        if (!controller.signal.aborted) setStatus({ mode, model: music });
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : '读取音乐服务失败';
          setStatus({ mode, model: '', error: statusErrorText(mode, message) });
        }
      });
    return () => controller.abort();
  }, [mode, enabled, revision]);
  return status?.mode === mode ? status : undefined;
}

async function upload(file: File, signal: AbortSignal) {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error('请选择不超过 64 MiB 的非空音频');
  const response = await fetch('/media/import', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-vmaker-kind': 'audio' },
    body: file, signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '音频导入失败');
  return result.sound;
}

function SoundSource({ e, only, onReady, settingsState, onOpenSettings, onReloadSettings }: {
  e: Editor;
  only: 'generate' | 'import';
  onReady: (clip: SoundClip, meta?: ReadyMeta) => void;
  settingsState: MusicSettingsState;
  onOpenSettings: () => void;
  onReloadSettings: () => void;
}) {
  const [kind, setKind] = useState<Kind>('music');
  const [providerChoice, setProviderChoice] = useState<MusicProvider | null>(null);
  const [prompts, setPrompts] = useState<Record<string, string>>({
    mcode: '', official: '', effect: '', 'ace-step': '', 'minimax-compatible': '',
  });
  const [songName, setSongName] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [error, setError] = useState<SourceError>();
  const [busy, setBusy] = useState('');
  const task = useRef<AbortController | null>(null);
  const music = kind === 'music';
  const settings = settingsState.kind === 'ready' ? settingsState.settings : undefined;
  const provider = providerChoice ?? settings?.provider ?? 'mcode';
  const mode: StatusMode = music ? provider : 'effect';
  const mcode = mode === 'mcode';
  const customProvider = music && isUrlProvider(provider);
  const prompt = prompts[mode] ?? '';

  useEffect(() => {
    if (settings) setProviderChoice(settings.provider);
  }, [settings?.revision]);

  useEffect(() => () => task.current?.abort(), []);

  const statusEnabled = music
    ? !!settings && !(isUrlProvider(provider) && !settings.profiles[provider]?.url)
    : true;
  const binding = useMusicStatus(mode, statusEnabled, music && isUrlProvider(provider) ? settings?.revision : undefined);
  const activeProfile = customProvider ? settings?.profiles[provider] : undefined;
  const compatProfile = settings?.profiles['minimax-compatible'];
  const defaultProfile = settings && isUrlProvider(settings.provider) ? settings.profiles[settings.provider] : undefined;
  const labelFor = (p: MusicProvider) => {
    const base = providerLabel(p, p === 'minimax-compatible' ? (compatProfile?.model || 'music-2.6') : undefined);
    return isUrlProvider(p) && !settings?.profiles[p]?.url ? base + '（未配置）' : base;
  };
  const localOptionLabel = (p: UrlMusicProvider) => {
    const profile = settings?.profiles[p];
    const base = p === 'ace-step' ? '本地模型 · ACE-Step 原生' : '本地模型 · 兼容接口';
    const model = p === 'minimax-compatible' && profile?.model ? ' · ' + profile.model : '';
    return base + model + (profile?.url ? ' · 已保存连接' : ' · 未配置');
  };
  const settingsBlocked = music && (
    settingsState.kind !== 'ready' || (customProvider && !activeProfile?.url)
  );

  function focusField(form: HTMLFormElement, field: string) {
    const control = form.elements.namedItem(field);
    if (control instanceof HTMLElement) control.focus();
  }

  function submit(form: HTMLFormElement) {
    if (task.current) return;
    if (!binding?.model) return;
    if (music) {
      if (settingsState.kind === 'loading') return;
      if (settingsState.kind === 'failed') {
        setError({ message: settingsState.message });
        return;
      }
      if (!settings) return;
      if (customProvider) {
        if (!activeProfile?.url) {
          setError({ message: '本地音乐尚未配置，不能改用云端；请先在音乐模型设置或模型设置中填写本地服务地址。' });
          return;
        }
        const cleanPrompt = prompt.trim();
        const promptLength = Array.from(cleanPrompt).length;
        if (promptLength < 1 || promptLength > 1900) {
          setError({ field: 'prompt', message: '音乐描述需为 1 至 1900 字' });
          focusField(form, 'prompt');
          return;
        }
        const cleanLyrics = lyrics.trim();
        if (Array.from(cleanLyrics).length > 3500) {
          setError({ field: 'lyrics', message: '歌词需为 1 至 3500 字' });
          focusField(form, 'lyrics');
          return;
        }
        void create({
          kind: 'music', provider, revision: settings.revision, prompt: cleanPrompt,
          ...(cleanLyrics && { lyrics: cleanLyrics }),
        });
        return;
      }
      if (provider === 'mcode') {
        const result = McodeMusicRequestSchema.safeParse({
          provider, kind, prompt,
          ...(songName.trim() && { songName }), ...(lyrics.trim() && { lyrics }),
        });
        if (result.success) return void create(result.data);
        const { path, message } = result.error.issues[0];
        const field = String(path[0]);
        setError({ field, message });
        focusField(form, field);
        return;
      }
      if (!prompt.trim()) {
        setError({ field: 'prompt', message: '请先填写声音描述' });
        focusField(form, 'prompt');
        return;
      }
      const cleanLyrics = lyrics.trim();
      if (Array.from(cleanLyrics).length > 3500) {
        setError({ field: 'lyrics', message: '歌词需为 1 至 3500 字' });
        focusField(form, 'lyrics');
        return;
      }
      void create({ kind, prompt, ...(cleanLyrics ? { lyrics: cleanLyrics } : {}) });
      return;
    }
    if (!prompt.trim()) {
      setError({ field: 'prompt', message: '请先填写声音描述' });
      focusField(form, 'prompt');
      return;
    }
    void create({ kind, prompt });
  }

  async function create(source: File | Generation) {
    if (task.current) return;
    const controller = new AbortController();
    task.current = controller;
    const signal = controller.signal;
    setBusy(source instanceof File ? '正在导入…' : '正在生成，停止后已发送的请求仍可能计费。');
    setError(undefined);
    try {
      const raw = source instanceof File ? await upload(source, signal)
        : await rpc('media.music.generate', {
          ...source, ...usageContext(e.project.id, locate(e.project.shots, e.frame).index),
        }, { signal });
      if (signal.aborted) return;
      const asset = SoundAssetSchema.safeParse(raw).data;
      if (!asset) throw new Error('返回的声音信息无效');
      const name = source instanceof File ? source.name : ('songName' in source && source.songName) || source.prompt;
      const title = name.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim();
      const total = totalFrames(e.project.shots);
      const start = music ? 0 : e.frame;
      const available = Math.max(1, total - start);
      const frames = music ? available : Math.min(available, 2 * FPS, asset.sourceFrames);
      const fade = Math.min(Math.floor(frames / 3), music ? 15 : 3);
      const meta: ReadyMeta | undefined = source instanceof File
        ? undefined
        : { prompt: source.prompt, ...('lyrics' in source && source.lyrics ? { lyrics: source.lyrics } : {}) };
      onReady({
        ...asset, id: crypto.randomUUID(), name: Array.from(title).slice(0, 40).join('') || '本机音频',
        kind, start, offset: 0, frames, loop: frames > asset.sourceFrames,
        muted: false, gain: music ? 0.25 : 0.8, fadeIn: music ? fade : 0, fadeOut: fade,
      }, meta);
    } catch (err) {
      if (!signal.aborted) setError({ message: err instanceof Error ? err.message : '获取音频失败' });
    } finally {
      if (task.current === controller) {
        task.current = null;
        setBusy('');
      }
    }
  }

  function validation(field: string) {
    const invalid = error?.field === field;
    return { 'aria-invalid': invalid, 'aria-describedby': invalid ? 'soundStatus' : undefined };
  }

  const promptLabel = !music ? `MiniMax${binding?.model ? ' ' + binding.model : ''} · 声音描述（必填）`
    : provider === 'mcode' ? '音乐描述（必填，10 至 300 字）'
    : provider === 'official' ? `MiniMax API${binding?.model ? ' · ' + binding.model : ''} · 音乐描述（必填）`
    : '音乐描述（必填，1 至 1900 字）';
  const promptCounter = provider === 'mcode' ? 300 : customProvider ? 1900 : 0;
  const lyricsLimit = provider === 'mcode' ? 600 : 3500;
  const hasLyrics = music && !!lyrics.trim();
  const statusText = busy || error?.message
    || (music && settingsState.kind === 'loading' ? '正在读取音乐设置…' : '')
    || (music && settingsState.kind === 'failed' ? settingsState.message : '')
    || (music && customProvider && settings && !activeProfile?.url ? '本地音乐尚未配置，不会改用云端；请先在音乐模型设置或模型设置中填写本地服务地址。' : '')
    || binding?.error || (!binding && '正在检查音乐服务…');

  const purpose = <fieldset disabled={!!busy}>
    <legend>声音用途</legend>
    <div className="soundRow">
      {(['music', 'effect'] as const).map(k => <label key={k} htmlFor={'sound-' + k}>
        <input type="radio" id={'sound-' + k} name="kind" checked={kind === k} onChange={() => setKind(k)} />
        {k === 'music' ? '背景音乐' : '音效'}
      </label>)}
    </div>
  </fieldset>;
  const shownStatus = only === 'import' ? (busy || error?.message || '') : statusText;
  return <section className="soundSource" onChange={() => setError(undefined)}>
    {only === 'generate' && <>{purpose}
    <form method="post" noValidate aria-label={music ? '生成音乐' : '生成音效'}
      onSubmit={event => { event.preventDefault(); submit(event.currentTarget); }}>
      {music && <label htmlFor="soundProvider">音乐来源
        <select id="soundProvider" name="provider" value={provider} disabled={!!busy || settingsState.kind !== 'ready'}
          onChange={event => {
            const value = event.target.value;
            if (value === 'mcode' || value === 'official' || value === 'ace-step' || value === 'minimax-compatible') {
              setProviderChoice(value);
              setError(undefined);
            }
          }}>
          <option value="mcode">MCODE Agent · MiniMax 音乐</option>
          <option value="official">MiniMax API · 音乐</option>
          <option value="ace-step">{localOptionLabel('ace-step')}</option>
          <option value="minimax-compatible">{localOptionLabel('minimax-compatible')}</option>
        </select>
      </label>}
      {music && <div className="soundMusicMeta">
        {settingsState.kind === 'loading' && <small>正在读取音乐设置…</small>}
        {settingsState.kind === 'failed' && <small role="alert">音乐设置读取失败，不会改用其他服务：{settingsState.message}</small>}
        {settings && <>
          <small>默认：{labelFor(settings.provider)}{defaultProfile?.url ? ' · ' + defaultProfile.url : ''}</small>
          {customProvider && activeProfile && <small>当前服务：{activeProfile.url}{activeProfile.model ? ' · ' + activeProfile.model : ' · 服务默认'}</small>}
          {provider !== settings.provider && <small className="soundTemp">仅本次临时使用 {labelFor(provider)}；默认仍为 {labelFor(settings.provider)}。</small>}
        </>}
        <div className="soundMetaActions">
          <button type="button" className="minor" disabled={!!busy} onClick={onOpenSettings}>音乐模型设置</button>
          {settingsState.kind === 'failed' && <button type="button" className="minor" disabled={!!busy} onClick={onReloadSettings}>重试读取</button>}
        </div>
      </div>}
      {mcode && <label htmlFor="soundSongName">歌名（选填，最多 200 字）
        <input id="soundSongName" name="songName" type="text" value={songName} disabled={!!busy}
          {...validation('songName')} onChange={event => setSongName(event.target.value)} />
      </label>}
      <label htmlFor="soundPrompt">
        {promptCounter > 0
          ? <span className="soundRow">{promptLabel}
            <small aria-hidden="true">{Array.from(prompt.trim()).length} / {promptCounter}</small>
          </span>
          : promptLabel}
        <textarea id="soundPrompt" name="prompt" value={prompt} disabled={!!busy} rows={mcode ? 2 : 3}
          required maxLength={music && !mcode && !customProvider || !music ? 1900 : undefined} {...validation('prompt')}
          placeholder={music ? '如，清晨的渡口，柔和的钢琴与弦乐' : '如，清脆的两声木琴，尾音轻快'}
          onChange={event => setPrompts({ ...prompts, [mode]: event.target.value })} />
      </label>
      {music && <label htmlFor="soundLyrics">
        <span className="soundRow">
          {provider === 'mcode' ? '歌词（选填，10 至 600 字）' : '歌词（选填，1 至 3500 字，留空生成纯音乐）'}
          <small aria-hidden="true">{Array.from(lyrics.trim()).length} / {lyricsLimit}</small>
        </span>
        <textarea id="soundLyrics" name="lyrics" value={lyrics} rows={3} disabled={!!busy}
          placeholder={'留空生成纯音乐；写歌可分段落，例如：\n[Verse]\n雨夜街角霓虹微亮\n[Chorus]\n重逢在这间星河旅店'}
          {...validation('lyrics')} onChange={event => setLyrics(event.target.value)} />
      </label>}
      <p id="soundCost">{mcode ? '发送至 MCODE Agent，模型由平台选择。'
        : music ? (customProvider ? '发送至当前已保存的本地音乐服务，实际模型由该服务提供，不会自动改用其他来源。' : provider === 'official' ? '发送至 MiniMax API，使用现有音乐绑定，支持填词或纯音乐。' : '仅发送描述。')
        : '发送描述及短乐句要求。默认取开头 2 秒，可改入点和时长。'}
        {customProvider ? '调用 1 次，费用由该服务决定。' : '调用 1 次，可能计费。'}</p>
      <button type="submit" className="minor" aria-describedby="soundCost" disabled={!binding?.model || !!busy || settingsBlocked}>
        确认生成{mode !== 'effect' && hasLyrics ? '歌曲' : music ? '纯音乐' : '短音乐音效'}
      </button>
    </form>
    </>}
    {busy && <button type="button" className="minor" onClick={() => task.current?.abort()}>停止</button>}
    <div id="soundStatus" role="status">{shownStatus}</div>
    {only === 'import' && <>{purpose}
      <label htmlFor="soundImport">导入声音 · MP3、WAV、FLAC
        <input id="soundImport" name="file" type="file" accept=".mp3,.wav,.flac" disabled={!!busy} onChange={ev => {
          const file = ev.target.files?.[0];
          ev.target.value = '';
          if (file) void create(file);
        }} />
        <small>最长 10 分钟，最大 64 MiB。仅在本机处理；读取后先试听再决定是否加入时间线。</small>
      </label>
      <small>背景音乐默认从播放头铺至片尾，音效默认取开头 2 秒；可在右侧调整。</small>
    </>}
  </section>;
}

type SoundMode = 'generate' | 'import' | 'library';

function SoundPanel({ e, close, initialMode = 'generate' }: { e: Editor; close: () => void; initialMode?: SoundMode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const soundList = useRef<HTMLSelectElement>(null);
  const tracks = e.project.sounds ?? [];
  const [mode, setMode] = useState<SoundMode>(initialMode);
  const [candidate, setCandidate] = useState<SoundClip>();
  const [candidateMeta, setCandidateMeta] = useState<ReadyMeta>();
  const [selection, setSelection] = useState(e.selectedSound ?? tracks[0]?.id);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [panelError, setPanelError] = useState('');
  const { state: settingsState, reload: reloadSettings, update: updateSettings } = useMusicSettings();
  const selected = selection === candidate?.id ? candidate : tracks.find(track => track.id === selection);
  const list = candidate ? [candidate, ...tracks] : tracks;
  useEffect(() => {
    if (candidate) soundList.current?.focus();
  }, [candidate]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => { setPanelError(''); }, [mode]);
  function commit(next: SoundClip[]) {
    e.setSounds(next);
    dialog.current?.close();
  }
  function addFromLibrary(asset: Parameters<typeof buildSoundClipFromAsset>[0]) {
    const total = totalFrames(e.project.shots);
    if (!(total > 0)) { setPanelError('时间线还没有镜头，无法加入声音。'); return; }
    if (tracks.length >= 64) { setPanelError('最多添加 64 段，请先移除其他声音。'); return; }
    const start = Math.min(Math.max(0, e.frame), Math.max(0, total - 1));
    const frames = Math.max(1, total - start);
    const base = buildSoundClipFromAsset(asset, e);
    const fade = Math.min(Math.floor(frames / 3), asset.kind === 'music' ? 15 : 3);
    const clip: SoundClip = {
      ...base, start, offset: 0, frames, loop: frames > asset.sourceFrames,
      fadeIn: asset.kind === 'music' ? fade : Math.min(3, fade), fadeOut: fade,
    };
    try {
      e.setSounds([...tracks, clip]);
      e.selectSound(clip.id);
      if (typeof e.toast === 'function') e.toast('已将「' + clip.name + '」从播放头铺至片尾加入时间线，可撤销。');
      dialog.current?.close();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : '加入时间线失败');
    }
  }
  const tabs: Array<[SoundMode, string]> = [['generate', '生成声音'], ['import', '导入声音'], ['library', '音乐库']];
  return <dialog id="soundDialog" ref={dialog} aria-labelledby="soundHeading"
    onClose={event => { if (!event.currentTarget.open) close(); }}>
    <header>
      <h1 id="soundHeading">{settingsOpen ? '音乐模型设置' : '音乐与音效'}</h1>
      {!settingsOpen && <small>播放头 {format(e.frame)} / {format(totalFrames(e.project.shots))}</small>}
      <button type="button" className="icon" aria-label="关闭" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </header>
    {!settingsOpen && <div className="soundModes" role="tablist" aria-label="声音来源">
      {tabs.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={mode === key}
        onClick={() => setMode(key)}>{label}</button>)}
    </div>}
    {panelError && <p className="soundPanelError" role="alert">{panelError}</p>}
    {mode !== 'library' && (
    <div className="soundGrid" hidden={settingsOpen}>
      <SoundSource e={e} only={mode === 'import' ? 'import' : 'generate'} onReady={(clip, meta) => {
        setCandidate(clip);
        setCandidateMeta(meta);
        setSelection(clip.id);
      }} settingsState={settingsState} onOpenSettings={() => setSettingsOpen(true)} onReloadSettings={reloadSettings} />
      <section className="soundContent">
        <label htmlFor="soundList">试听与剪辑 · 已添加 {tracks.length} / 64 段
          <select id="soundList" ref={soundList} value={selection ?? ''} disabled={!list.length} onChange={ev => setSelection(ev.target.value)}>
            {!list.length && <option value="">暂无声音</option>}
            {list.map(s => <option key={s.id} value={s.id}>
              {s === candidate ? '待添加' : format(s.start)} · {s.kind === 'music' ? '音乐' : '音效'} · {s.name}{s.muted && '（静音）'}
            </option>)}
          </select>
        </label>
        {selected
          ? <SoundEditor key={selected.id} clip={selected} pending={selected === candidate}
              meta={selected === candidate ? candidateMeta : undefined} e={e} commit={commit} />
          : <p className="soundEmpty">生成或导入声音后，可试听、保存到音乐库、下载完整音频，或加入时间线。</p>}
      </section>
    </div>
    )}
    {!settingsOpen && mode === 'library' && (
      <div className="soundLibPane">
        <p className="soundLibHint">点击卡片「加入时间线」即从播放头铺至片尾加入时间线，可撤销；试听、淡入淡出和生成分别按需处理。</p>
        <AudioLibrary e={e} onPick={addFromLibrary} />
      </div>
    )}
    {settingsOpen && <div className="musicSettingsPane">
      <MusicSettingsPane state={settingsState} onReload={reloadSettings} onSaved={updateSettings}
        onBack={() => setSettingsOpen(false)} />
    </div>}
  </dialog>;
}

export function SoundTools({ e, muted }: { e: Editor; muted: boolean }) {
  const [open, setOpen] = useState<SoundMode | null>(null);
  useSoundPreview(e, muted);
  const showing = open !== null || !!e.selectedSound;
  const close = () => {
    setOpen(null);
    e.selectSound(null);
  };
  return <>
    <button id="soundTools" type="button" aria-haspopup="dialog" onClick={() => setOpen('generate')}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l12-3v12M9 10l12-3"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="18" cy="15" rx="3" ry="2.5"/></svg>
      音乐与音效
    </button>
    <button id="soundLibraryQuick" type="button" aria-haspopup="dialog" onClick={() => { e.selectSound(null); setOpen('library'); }}>
      音乐库
    </button>
    {showing && <SoundPanel key={e.project.id + (open ?? '')} e={e} close={close} initialMode={open ?? 'generate'} />}
  </>;
}
