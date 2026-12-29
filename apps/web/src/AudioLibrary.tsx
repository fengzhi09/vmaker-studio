import { useEffect, useId, useMemo, useState } from 'react';
import {
  AudioLibrarySchema, FPS, SoundAssetSchema, totalFrames,
  type AudioLibrary as AudioLibraryData, type AudioLibraryAsset, type SoundClip,
} from '@vmaker/shared';
import type { Editor } from './editor';
import { rpc } from './rpc';
import { modelLabel } from './usage';
import { errorText } from './projectUtils';
import { Icon } from './ui';
import './AudioLibrary.css';

function formatSeconds(frames: number): string {
  const sec = frames / FPS;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return mins > 0 ? `${mins}:${String(rem).padStart(2, '0')}` : `${sec.toFixed(1)} 秒`;
}

export function buildSoundClipFromAsset(asset: Pick<AudioLibraryAsset, 'src' | 'sourceFrames' | 'model' | 'name' | 'kind'>, e: Editor): SoundClip {
  const total = totalFrames(e.project.shots);
  const isMusic = asset.kind === 'music';
  const start = isMusic ? 0 : Math.min(e.frame, Math.max(0, total - 1));
  const available = Math.max(1, total - start);
  const frames = isMusic ? available : Math.min(available, 2 * FPS, asset.sourceFrames);
  const fade = Math.min(Math.floor(frames / 3), isMusic ? 15 : 3);
  return {
    id: crypto.randomUUID(),
    src: asset.src,
    sourceFrames: asset.sourceFrames,
    model: asset.model,
    name: Array.from(asset.name).slice(0, 60).join('') || '音乐素材',
    kind: asset.kind,
    start,
    offset: 0,
    frames,
    loop: frames > asset.sourceFrames,
    muted: false,
    gain: isMusic ? 0.25 : 0.8,
    fadeIn: isMusic ? fade : 0,
    fadeOut: fade,
  };
}

async function uploadLocalAudio(file: File, signal: AbortSignal) {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error('请选择不超过 64 MiB 的非空音频');
  const response = await fetch('/media/import', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-vmaker-kind': 'audio' },
    body: file,
    signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '音频导入失败');
  return SoundAssetSchema.parse(result.sound);
}

export function AudioLibrary({ e, onPick, seriesFilter: externalSeriesFilter, onClone }: {
  e?: Editor;
  onPick?: (asset: AudioLibraryAsset) => void;
  seriesFilter?: string;
  onClone?: (asset: AudioLibraryAsset) => void;
}) {
  const uid = useId();
  const [library, setLibrary] = useState<AudioLibraryData>();
  const [query, setQuery] = useState('');
  const [localSeriesFilter, setLocalSeriesFilter] = useState('');
  const controlledSeries = externalSeriesFilter !== undefined;
  const seriesFilter = controlledSeries ? externalSeriesFilter : localSeriesFilter;
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [uploadName, setUploadName] = useState('');
  const [uploadSeries, setUploadSeries] = useState(externalSeriesFilter ?? e?.project.series?.name ?? '');
  const [uploadKind, setUploadKind] = useState<'music' | 'effect'>('music');

  useEffect(() => {
    if (externalSeriesFilter !== undefined) setUploadSeries(externalSeriesFilter);
  }, [externalSeriesFilter]);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    rpc<unknown>('audio.list.all', {}, { signal: controller.signal })
      .then((raw) => {
        if (!controller.signal.aborted) setLibrary(AudioLibrarySchema.parse(raw));
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorText(err));
      });
    return () => controller.abort();
  }, [refresh]);

  const seriesList = useMemo(() => {
    const set = new Set<string>();
    for (const item of library?.assets ?? []) {
      if (item.series) set.add(item.series);
    }
    return [...set];
  }, [library]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (library?.assets ?? []).filter((item) => {
      if (seriesFilter && item.series !== seriesFilter) return false;
      if (!q) return true;
      return [item.name, item.series ?? '', item.prompt ?? '', item.lyrics ?? ''].join(' ').toLowerCase().includes(q);
    });
  }, [library, query, seriesFilter]);

  async function importAndSave(file: File) {
    if (!library || busy) return;
    setBusy(true);
    setError('');
    setStatus('正在导入并保存到音乐库…');
    const controller = new AbortController();
    try {
      const sound = await uploadLocalAudio(file, controller.signal);
      const baseName = uploadName.trim() || file.name.replace(/\.(mp3|wav|flac)$/i, '').trim() || '本机音频';
      const safeName = Array.from(baseName).slice(0, 60).join('');
      const cleanSeries = uploadSeries.trim();
      const raw = await rpc<unknown>('audio.save.one', {
        revision: library.revision,
        asset: {
          ...sound,
          id: crypto.randomUUID(),
          name: safeName,
          kind: uploadKind,
          ...(cleanSeries ? { series: Array.from(cleanSeries).slice(0, 40).join('') } : {}),
        },
      });
      setLibrary(AudioLibrarySchema.parse(raw));
      setUploadName('');
      setStatus(`已将「${safeName}」保存到${cleanSeries ? `项目「${cleanSeries}」` : '全局通用库'}，可在项目内直接选用。`);
    } catch (err) {
      setError(errorText(err));
      setStatus('');
    } finally {
      setBusy(false);
    }
  }

  async function removeAsset(asset: AudioLibraryAsset) {
    if (!library || busy) return;
    setBusy(true);
    setError('');
    try {
      const raw = await rpc<unknown>('audio.delete.one', { revision: library.revision, id: asset.id });
      setLibrary(AudioLibrarySchema.parse(raw));
      setConfirmDelete(null);
      setStatus(`已从音乐库移除「${asset.name}」（不影响已添加到工程时间线的音轨）。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function addToCurrentEpisode(asset: AudioLibraryAsset) {
    if (onPick) {
      onPick(asset);
      return;
    }
    if (!e) return;
    const tracks = e.project.sounds ?? [];
    if (tracks.length >= 64) {
      setError('当前工程音轨已达 64 段上限，请先移除部分音轨。');
      return;
    }
    const clip = buildSoundClipFromAsset(asset, e);
    e.setSounds([...tracks, clip]);
    e.toast(`已将「${asset.name}」加入当前时间线（${asset.kind === 'music' ? '从 00:00 铺至片尾' : '对齐当前播放头，取前 2 秒'}），可撤销。`);
    setStatus(`已将「${asset.name}」加入当前项目「${e.project.name}」的时间线。`);
  }

  return (
    <div className="audioLib">
      <div className="audioLibBar">
        <label htmlFor={uid + 'q'}>搜索</label>
        <input id={uid + 'q'} type="search" value={query} placeholder="曲名、项目、描述或歌词"
          onChange={(ev) => setQuery(ev.target.value)} />
        {!controlledSeries && seriesList.length > 0 && (
          <select aria-label="按项目筛选音乐" value={localSeriesFilter} onChange={(ev) => setLocalSeriesFilter(ev.target.value)}>
            <option value="">全部项目（含全局通用库）</option>
            {seriesList.map((s) => <option key={s} value={s}>项目 · {s}</option>)}
          </select>
        )}
        <button type="button" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>刷新</button>
      </div>

      {!onPick && (
        <div className="audioLibImport">
          <div className="audioLibImportFields">
            <label htmlFor={uid + 'name'}>曲名（选填）
              <input id={uid + 'name'} type="text" maxLength={60} value={uploadName} disabled={busy}
                placeholder="如：星河旅店主题曲" onChange={(ev) => setUploadName(ev.target.value)} />
            </label>
            <label htmlFor={uid + 'series'}>所属项目（选填，留空存入全局通用库）
              <input id={uid + 'series'} type="text" maxLength={40} value={uploadSeries} disabled={busy}
                placeholder="如：星河旅店" onChange={(ev) => setUploadSeries(ev.target.value)} />
            </label>
            <label htmlFor={uid + 'kind'}>用途
              <select id={uid + 'kind'} value={uploadKind} disabled={busy}
                onChange={(ev) => setUploadKind(ev.target.value as 'music' | 'effect')}>
                <option value="music">背景音乐 / 歌曲</option>
                <option value="effect">音效</option>
              </select>
            </label>
          </div>
          <label className="audioLibUploadBtn" htmlFor={uid + 'file'}>
            <Icon name="plus" />导入本地 MP3 / WAV / FLAC 到音乐库
            <input id={uid + 'file'} type="file" accept=".mp3,.wav,.flac" disabled={busy || !library}
              onChange={(ev) => {
                const file = ev.currentTarget.files?.[0];
                ev.currentTarget.value = '';
                if (file) void importAndSave(file);
              }} />
          </label>
          <small>也可在「编辑台 → 音乐与音效」里按歌词生成歌曲后，一键保存到此处供项目内直接复用。</small>
        </div>
      )}

      {error && <p className="audioLibError" role="alert">{error}</p>}
      {status && <p className="audioLibStatus" role="status">{status}</p>}

      {!library ? (
        <p className="audioLibEmpty">正在读取音乐库…</p>
      ) : visible.length === 0 ? (
        <div className="audioLibEmpty">
          <p>{library.assets.length === 0 ? '音乐库暂无素材。' : '没有匹配的音乐素材。'}</p>
          <p>在「编辑台 → 音乐与音效」中按歌词生成主题曲/背景音乐后，点击「保存到音乐库」，即可在项目内一键复用。</p>
        </div>
      ) : (
        <div className="audioLibGrid">
          {visible.map((asset) => {
            const src = `/media/${asset.src}.mp3`;
            const dl = asset.name.replace(/\.(mp3|wav|flac)$/i, '').replace(/[\\/:*?"<>|]/g, '_') + '.mp3';
            return (
              <article key={asset.id} className="audioLibCard">
                <div className="audioLibCardHead">
                  <div>
                    <h3>{asset.name}</h3>
                    <small>
                      {asset.kind === 'music' ? '背景音乐' : '音效'} · {formatSeconds(asset.sourceFrames)} · {asset.model === 'local' ? '本机导入' : modelLabel(asset.model)}
                    </small>
                  </div>
                  {asset.series && <span className="audioLibSeries">{asset.series}</span>}
                </div>
                <audio controls preload="metadata" src={src} aria-label={'试听 ' + asset.name} />
                {asset.prompt && <p className="audioLibNote">风格：{asset.prompt}</p>}
                {asset.lyrics && (
                  <details className="audioLibLyrics">
                    <summary>查看歌词（{Array.from(asset.lyrics).length} 字）</summary>
                    <pre>{asset.lyrics}</pre>
                  </details>
                )}
                <div className="audioLibActions">
                  {(onPick || e) && (
                    <button type="button" className="primary" disabled={busy}
                      onClick={() => addToCurrentEpisode(asset)}>
                      {onPick ? '加入时间线' : '加入当前分集'}
                    </button>
                  )}
                  <a className="audioLibDl" href={src} download={dl}>下载 MP3</a>
                  {!onPick && onClone && <button type="button" disabled={busy} onClick={() => onClone(asset)}>克隆到其他项目</button>}
                  {!onPick && (confirmDelete === asset.id ? (
                    <>
                      <button type="button" className="audioLibDanger" disabled={busy}
                        onClick={() => void removeAsset(asset)}>确认移除</button>
                      <button type="button" disabled={busy} onClick={() => setConfirmDelete(null)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="audioLibDanger" disabled={busy}
                      onClick={() => setConfirmDelete(asset.id)}>移除</button>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
