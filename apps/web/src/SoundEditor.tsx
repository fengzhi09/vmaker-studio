import { useEffect, useRef, useState } from 'react';
import { AudioLibrarySchema, FPS, SoundClipSchema, totalFrames, type SoundClip } from '@vmaker/shared';
import type { Editor } from './editor';
import { rpc } from './rpc';
import { errorText } from './projectUtils';
import { modelLabel } from './usage';

type Props = {
  clip: SoundClip;
  pending: boolean;
  e: Editor;
  meta?: { prompt?: string; lyrics?: string };
  commit: (tracks: SoundClip[]) => void;
};

const seconds = (frame: number) => Number((frame / FPS).toFixed(2));
const timing = {
  start: '时间线起点', offset: '源文件入点', frames: '片段时长', fadeIn: '淡入', fadeOut: '淡出',
} as const;

export function SoundEditor({ clip, pending, e, meta, commit }: Props) {
  const [error, setError] = useState('');
  const [libStatus, setLibStatus] = useState('');
  const [savingLib, setSavingLib] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const player = audio.current;
    return () => player?.pause();
  }, []);
  const form = useRef<HTMLFormElement>(null);
  const tracks = e.project.sounds ?? [];
  const total = totalFrames(e.project.shots);
  const src = `/media/${clip.src}.mp3`;
  const source = clip.model === 'local' ? '本机' : modelLabel(clip.model);
  const download = clip.name.replace(/\.(mp3|wav|flac)$/i, '').replace(/[\\/:*?"<>|]/g, '_') + '.mp3';
  const field = (key: string) => form.current!.elements.namedItem(key) as HTMLInputElement;
  const frame = (key: string) => Math.round(field(key).valueAsNumber * FPS);

  function save() {
    const next = SoundClipSchema.safeParse({
      ...clip,
      start: frame('start'), offset: frame('offset'), frames: frame('frames'),
      fadeIn: frame('fadeIn'), fadeOut: frame('fadeOut'),
      gain: field('gain').valueAsNumber / 100, loop: field('loop').checked, muted: field('muted').checked,
    });
    if (!next.success) {
      setError(next.error.issues[0].message);
      return;
    }
    if (next.data.start + next.data.frames > total) {
      setError('片段超出时间线，请缩短时长或选择「铺至片尾」。');
      return;
    }
    if (pending && tracks.length >= 64) {
      setError('最多添加 64 段，请先移除其他声音。');
      return;
    }
    commit(pending ? [...tracks, next.data] : tracks.map(s => s.id === clip.id ? next.data : s));
  }

  function fill() {
    const duration = total - frame('start');
    if (!(duration >= 1)) { setError('请先将起点设在时间线内。'); return; }
    field('frames').value = String(seconds(duration));
    field('loop').checked = duration + frame('offset') > clip.sourceFrames;
    setError('');
  }

  async function saveToLibrary() {
    if (savingLib) return;
    setSavingLib(true);
    setError('');
    setLibStatus('');
    try {
      const current = AudioLibrarySchema.parse(await rpc<unknown>('audio.list.all', {}));
      const baseName = Array.from(clip.name.replace(/\.(mp3|wav|flac)$/i, '').trim() || '背景音乐').slice(0, 56).join('');
      const exists = (name: string) => current.assets.some((a) => a.name === name);
      let finalName = baseName;
      let suffix = 2;
      while (exists(finalName) && suffix < 100) {
        finalName = `${Array.from(baseName).slice(0, 52).join('')} (${suffix})`;
        suffix += 1;
      }
      const series = e.project.series?.name;
      await rpc('audio.save.one', {
        revision: current.revision,
        asset: {
          id: crypto.randomUUID(),
          src: clip.src,
          sourceFrames: clip.sourceFrames,
          model: clip.model,
          kind: clip.kind,
          name: finalName,
          ...(series ? { series } : {}),
          ...(meta?.prompt?.trim() ? { prompt: meta.prompt.trim() } : {}),
          ...(meta?.lyrics?.trim() ? { lyrics: meta.lyrics.trim() } : {}),
        },
      });
      setLibStatus(`已保存到音乐库「${finalName}」，其他分集和项目可直接选用。`);
    } catch (err) {
      setError('保存到音乐库失败：' + errorText(err));
    } finally {
      setSavingLib(false);
    }
  }

  return <form ref={form} method="post" aria-label="声音片段" className="soundEdit"
    onSubmit={event => { event.preventDefault(); save(); }} onInput={() => setError('')}>
    <div className="soundRow">
      <small>{pending ? clip.name + ' · ' : ''}试听原音 · {source} · {seconds(clip.sourceFrames)} 秒</small>
      <div className="soundRow">
        <button type="button" disabled={savingLib} onClick={() => void saveToLibrary()}>
          {savingLib ? '保存中…' : '保存到音乐库'}
        </button>
        <a id="soundDownload" href={src} download={download}>下载完整 MP3</a>
      </div>
    </div>
    {libStatus && <p className="soundLibSaved" role="status">{libStatus}</p>}
    <audio controls preload="metadata" aria-label={'试听原音 ' + clip.name} ref={audio}
      src={src} onError={() => setError('无法试听，请检查声音文件是否存在。')} />
    {pending && <p className="soundPendingNote">
      待添加 · {seconds(clip.frames)} 秒{clip.start + clip.frames >= total ? ' · 铺至片尾' : ' · 截至 ' + seconds(clip.start + clip.frames) + ' 秒'}
      {clip.loop ? ' · 循环' : ''} · 音量 {Math.round(clip.gain * 100)}%
    </p>}
    <details className="soundAdvanced" open={!pending}>
      <summary>高级设置 · 起点、时长、淡入淡出、音量</summary>
    <div className="soundRow">
      <small>以下设置只影响时间线片段</small>
      <button type="button" onClick={() => {
        field('offset').value = String(seconds(Math.min(clip.sourceFrames - 1, Math.round((audio.current?.currentTime ?? 0) * FPS))));
      }}>取试听位置为入点</button>
    </div>
    <div className="soundParams">
      {(Object.keys(timing) as (keyof typeof timing)[]).map(key =>
        <label key={key} htmlFor={'sound-' + key}>{timing[key]}（秒）
          <input id={'sound-' + key} name={key} type="number" inputMode="decimal" required step="0.01"
            min={key === 'frames' ? 0.03 : 0} defaultValue={seconds(clip[key])}
            max={seconds(key === 'offset' ? clip.sourceFrames - 1 : key === 'start' ? total - 1 : total)} />
        </label>)}
      <label htmlFor="sound-gain">音量（%）
        <input id="sound-gain" name="gain" type="number" min="0" max="100" step="any" required
          defaultValue={Number((clip.gain * 100).toFixed(3))} />
      </label>
    </div>
    <div className="soundRow">
      <label htmlFor="sound-loop"><input type="checkbox" id="sound-loop" name="loop" defaultChecked={clip.loop} />从头循环</label>
      <label htmlFor="sound-muted"><input type="checkbox" id="sound-muted" name="muted" defaultChecked={clip.muted} />静音</label>
      <button type="button" onClick={() => { field('start').value = String(seconds(e.frame)); }}>对齐播放头</button>
      <button type="button" onClick={fill}>铺至片尾</button>
    </div>
    </details>
    <div role="status">{error}</div>
    <footer>
      {!pending && <>
        <button type="button" className="soundRemove" onClick={() => commit(tracks.filter(t => t.id !== clip.id))}>移除</button>
        <button type="button" disabled={tracks.length >= 64} className="minor" onClick={() => {
          const frames = Math.min(clip.frames, total - e.frame);
          const fadeIn = Math.min(clip.fadeIn, Math.floor(frames / 2));
          const fadeOut = Math.min(clip.fadeOut, frames - fadeIn);
          commit([...tracks, { ...clip, id: crypto.randomUUID(), start: e.frame, frames, fadeIn, fadeOut }]);
        }}>复制到播放头</button>
      </>}
      <button type="submit" className="primary">{pending ? '加入时间线' : '应用修改'}</button>
    </footer>
  </form>;
}
