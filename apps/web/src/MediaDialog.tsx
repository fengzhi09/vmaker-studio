import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type SyntheticEvent } from 'react';
import {
  AnimationAssetSchema, cameraOptions, LibrarySchema, voiceState,
  type Camera, type Cinema, type ImageAsset, type LibraryAsset, type Project, type Shot, type VoiceAsset,
} from '@vmaker/shared';
import type { Editor } from './editor';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { characterReferenceIds, imageParams } from './cinemaPrompt';
import { ImageReference } from './ImageReference';
import { ClipPreview } from './ui';
import {
  animationParams, attachImage, attachVisual, attachVoice, defaultPrompt, dropVoice,
  FORM_LABELS, placeSelected, sameScene, sceneLabel, shotForm, videoPrompt,
} from './generation';
import { prepareVideoFirstFrame } from './videoConsistency';
import {
  DEFAULT_SPEED, DEFAULT_VOICE, MAX_PROMPT, MAX_VOICE_ID, SAVE_TIP, VOICE_LABEL,
  charLen, currentImagePrompt, errText, formatSec, isAbort, jobText, needsImage,
  parseSpeed, validatePrompt, validateVoiceId, voiceNote,
  type AiStatus, type ConfirmKind, type Job,
} from './MediaDialog.helpers';
import { runBulkImages, runBulkVoices, type ImageItem, type VoiceItem } from './MediaDialog.bulk';
import { VoicePresetSelect, parseOmnivoiceVoiceConfig, type OmnivoiceVoiceConfig } from './VoicePresetSelect';
import './MediaDialog.css';

type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;

function characterVoiceForShot(shot: Shot, libraryChars: CharacterAsset[]): { voice?: string; speed?: number; name?: string } {
  const bound: CharacterAsset[] = [];
  if (shot.cinema?.characterAsset) bound.push(shot.cinema.characterAsset);
  for (const c of shot.cinema?.characterAssets ?? []) {
    if (!bound.some((x) => x.id === c.id)) bound.push(c);
  }
  const speaker = shot.speaker?.trim();
  if (speaker) {
    const matchedBound = bound.find((c) => c.name === speaker && c.voice);
    if (matchedBound) return { voice: matchedBound.voice, speed: matchedBound.speed, name: matchedBound.name };
    const matchedLib = libraryChars.find((c) => c.name === speaker && c.voice);
    if (matchedLib) return { voice: matchedLib.voice, speed: matchedLib.speed, name: matchedLib.name };
  }
  const primary = bound.find((c) => c.voice);
  if (primary) return { voice: primary.voice, speed: primary.speed, name: primary.name };
  return {};
}

export function MediaDialog({ e, initialId, onClose, onAuto, onOpenSettings }: {
  e: Editor; initialId: string; onClose: () => void; onAuto: () => void;
  /** 缺服务时返回设置；回传当前镜 id，App 可在设置关闭后用同一 initialId 恢复原镜。 */
  onOpenSettings?: (shotId?: string) => void;
}) {
  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [skipBatch, setSkipBatch] = useState<Record<string, boolean>>({});
  const [currentId, setCurrentId] = useState(initialId);
  const [prompts, setPrompts] = useState<Record<string, string | null>>({});
  const [voices, setVoices] = useState<Record<string, string>>({});
  const [speeds, setSpeeds] = useState<Record<string, string>>({});
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [status, setStatus] = useState({ loading: true, image: '', tts: '', reason: '', error: '' });
  const [voiceConfig, setVoiceConfig] = useState<OmnivoiceVoiceConfig>(() => parseOmnivoiceVoiceConfig(null));
  const [libraryChars, setLibraryChars] = useState<CharacterAsset[]>([]);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const aliveRef = useRef(true);
  const runRef = useRef<{ controller: AbortController; projectId: string } | null>(null);
  const switchingRef = useRef(false);
  const projectRef = useRef<Project>(e.project);
  projectRef.current = e.project;
  const busy = job !== null;

  const shots = e.project.shots;
  const shot = shots.find((s) => s.id === currentId) ?? shots.find((s) => s.id === initialId) ?? shots[0];
  const selectedScene = shot.choices[shot.selected] ?? shot.placed;
  const applied = sameScene(selectedScene, shot.placed);
  const promptOf = (s: typeof shot) => {
    const draft = prompts[s.id];
    const previous = shots[shots.findIndex(item => item.id === s.id) - 1];
    if (draft === null) return defaultPrompt(s, previous);
    return draft ?? currentImagePrompt(s, previous);
  };
  const defaultVoice = voiceConfig.omnivoice ? voiceConfig.defaultVoice : DEFAULT_VOICE;
  const charVoice = characterVoiceForShot(shot, libraryChars);
  const voiceOf = (s: typeof shot) => {
    const cv = characterVoiceForShot(s, libraryChars);
    return voices[s.id] ?? s.voice?.voice ?? cv.voice ?? defaultVoice;
  };
  const speedOf = (s: typeof shot) => {
    const cv = characterVoiceForShot(s, libraryChars);
    return speeds[s.id] ?? (s.voice ? String(s.voice.speed) : cv.speed !== undefined ? String(cv.speed) : DEFAULT_SPEED);
  };
  const promptDraft = promptOf(shot);
  const promptLen = charLen(promptDraft);
  const voiceId = voiceOf(shot);
  const speedRaw = speedOf(shot);
  const vState = voiceState(shot);
  const shotIndex = shots.findIndex(s => s.id === shot.id);
  const imageTargets = shots.filter(needsImage);
  const voiceTargets = shots.filter((s) => voiceState(s) !== 'ready');
  const pickedTargets = <T extends Shot>(targets: T[], kind: 'image' | 'voice') => targets.filter(s => !skipBatch[kind + ':' + s.id]);
  const batchImageTargets = pickedTargets(imageTargets, 'image');
  const batchVoiceTargets = pickedTargets(voiceTargets, 'voice');
  const imageCount = imageTargets.length;
  const voiceCount = voiceTargets.length;
  const batchImageCount = batchImageTargets.length;
  const batchVoiceCount = batchVoiceTargets.length;
  const sendsImage = batchImageTargets.some(s => s.cinema?.reference || s.cinema?.sceneReference);
  const hasSpeakers = shots.some((s) => !!s.speaker);
  const draftDiffers = !!shot.draft.caption.trim() && shot.draft.caption.trim() !== shot.placed.caption.trim();
  const imageMissing = !status.loading && !status.error && !status.image;
  const ttsMissing = !status.loading && !status.error && !status.tts;

  useEffect(() => {
    aliveRef.current = true;
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); } }
    return () => {
      aliveRef.current = false;
      runRef.current?.controller.abort();
      runRef.current = null;
      if (dlg?.open) { try { dlg.close(); } catch { /* 已关闭 */ } }
    };
  }, []);

  useEffect(() => {
    if (!confirm) return;
    const dlg = confirmRef.current;
    if (dlg && !dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); } }
  }, [confirm]);

  useEffect(() => {
    if (!hasSpeakers) return;
    const controller = new AbortController();
    rpc<unknown>('library.list.all', {}, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted) return;
        const parsed = LibrarySchema.parse(raw);
        setLibraryChars(parsed.assets.filter((a): a is CharacterAsset => a.kind === 'character' && !!a.voice));
      })
      .catch(() => { /* 忽略素材库读取失败，回退默认音色 */ });
    return () => controller.abort();
  }, [hasSpeakers]);

  useEffect(() => {
    const controller = new AbortController();
    rpc<unknown>('provider.settings.get', {}, { signal: controller.signal })
      .then((raw) => {
        if (!controller.signal.aborted) setVoiceConfig(parseOmnivoiceVoiceConfig(raw));
      })
      .catch(() => { /* 读取失败时保持普通音色输入，工作台默认映射不变 */ });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    rpc<AiStatus>('media.ai.status', {}, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setStatus({
          loading: false,
          image: typeof res?.image === 'string' ? res.image : '',
          tts: typeof res?.tts === 'string' ? res.tts : '',
          reason: typeof res?.reason === 'string' ? res.reason : '',
          error: '',
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbort(err)) return;
        setStatus({ loading: false, image: '', tts: '', reason: '', error: errText(err) });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    runRef.current?.controller.abort();
    setError('');
    setInfo('');
    setConfirm(null);
  }, [e.project.id]);

  const reportError = (message: string, pid: string) => {
    if (aliveRef.current && projectRef.current.id === pid) setError(message);
  };
  const reportInfo = (message: string, pid: string) => {
    if (aliveRef.current && projectRef.current.id === pid) setInfo(message);
  };
  const canCommit = (signal: AbortSignal, pid: string) =>
    !signal.aborted && aliveRef.current && projectRef.current.id === pid;

  const closeConfirm = () => {
    const dlg = confirmRef.current;
    if (dlg?.open) { try { dlg.close(); } catch { /* 已关闭 */ } }
    if (aliveRef.current) setConfirm(null);
  };

  const setBatchScope = (kind: 'image' | 'voice', targets: Shot[], selected: boolean) => {
    setSkipBatch(prev => {
      const next = { ...prev };
      for (const s of targets) {
        if (selected) delete next[kind + ':' + s.id];
        else next[kind + ':' + s.id] = true;
      }
      return next;
    });
  };

  const beginJob = (
    initial: Job,
    task: (signal: AbortSignal, pid: string, patch: (next: Job) => void) => Promise<void>,
  ) => {
    if (runRef.current) return;
    const controller = new AbortController();
    const pid = projectRef.current.id;
    runRef.current = { controller, projectId: pid };
    setError('');
    setInfo('');
    setConfirm(null);
    setJob(initial);
    const patch = (next: Job) => { if (aliveRef.current) setJob(next); };
    void (async () => {
      try {
        await task(controller.signal, pid, patch);
      } catch (err) {
        if (!isAbort(err)) reportError(errText(err), pid);
      } finally {
        if (runRef.current?.controller === controller) runRef.current = null;
        if (aliveRef.current) setJob(null);
      }
    })();
  };

  const closeDialog = () => {
    runRef.current?.controller.abort();
    onClose();
  };
  // 缺服务时只给一个返回原镜的设置入口：携带当前镜 id，设置完成后可回到同一镜。
  const openSettings = () => {
    const targetId = shot.id;
    closeDialog();
    onOpenSettings?.(targetId);
  };
  const stopJob = () => runRef.current?.controller.abort();
  const selectShot = (id: string) => {
    if (runRef.current) return;
    setCurrentId(id);
    setError('');
    setInfo('');
    closeConfirm();
  };

  useEffect(() => {
    switchingRef.current = false;
  }, [shot.id, shot.selected]);

  // 候选 1/2/3 就地切换比较：只改 selected 并走 e.commit（可撤销），不动上片、不触发任何外部调用。
  const pickCandidate = (index: number) => {
    if (runRef.current || switchingRef.current) return;
    const cur = projectRef.current;
    const target = cur.shots.find((s) => s.id === shot.id);
    if (!target || index === target.selected || !Number.isInteger(index) || index < 0 || index >= target.choices.length) return;
    switchingRef.current = true;
    setError('');
    const next: Project = {
      ...cur,
      shots: cur.shots.map((s) => (s.id === target.id ? { ...s, selected: index } : s)),
    };
    e.commit(next);
  };

  const generateImage = () => {
    if (runRef.current) return;
    const target = shot;
    const prompt = promptOf(target).trim();
    const invalid = validatePrompt(prompt);
    if (invalid) { setError(invalid); return; }
    const base = e.project;
    beginJob({ kind: 'image', done: 0, total: 1 }, async (signal, pid, patch) => {
      try {
        const charRefs = characterReferenceIds(target.cinema);
        const asset = await rpc<ImageAsset>('media.image.generate', {
          ...imageParams(prompt, charRefs[0] ?? target.cinema?.reference, target.cinema?.sceneReference, charRefs),
          ...usageContext(pid, shots.indexOf(target)),
        }, { signal });
        if (!canCommit(signal, pid)) return;
        const next = attachImage(base, target.id, asset);
        if (next !== base) e.commit(next);
        patch({ kind: 'image', done: 1, total: 1 });
        reportInfo('图片已追加为新候选并选中；点「用于本镜」才替换上片。', pid);
      } catch (err) {
        if (isAbort(err)) { reportInfo('已取消本次生图，未改动工程。', pid); return; }
        throw err;
      }
    });
  };

  const patchShotCinema = (patch: Partial<Cinema>) => {
    if (runRef.current) return;
    const cur = projectRef.current;
    const nextShots = cur.shots.map((s) => {
      if (s.id !== shot.id) return s;
      const merged: Cinema = { ...s.cinema, ...patch };
      for (const key of Object.keys(merged) as Array<keyof Cinema>) {
        if (merged[key] === '' || merged[key] === undefined) delete merged[key];
      }
      return { ...s, cinema: Object.keys(merged).length ? merged : undefined };
    });
    e.commit({ ...cur, shots: nextShots });
  };

  const patchShotDirection = (direction: string) => {
    if (runRef.current) return;
    const cur = projectRef.current;
    const nextShots = cur.shots.map((s) => (s.id === shot.id ? { ...s, direction: direction || undefined } : s));
    e.commit({ ...cur, shots: nextShots });
  };

  const reshoot3dAnimation = () => {
    if (runRef.current) return;
    const base = projectRef.current;
    const idx = base.shots.findIndex((s) => s.id === shot.id);
    if (idx < 0) return;
    const target = base.shots[idx];
    beginJob({ kind: 'animation', done: 0, total: 1 }, async (signal, pid, patch) => {
      try {
        const raw = await rpc<unknown>('media.animation.generate', {
          ...animationParams(target, target.placed, base.shots[idx - 1]),
          ...usageContext(pid, idx, target.id),
        }, { signal });
        if (!canCommit(signal, pid)) return;
        const parsed = AnimationAssetSchema.parse(raw);
        const latest = projectRef.current;
        const next = attachVisual(latest, target.id, { animation: parsed }, 'candidate');
        if (next !== latest) e.commit(next);
        patch({ kind: 'animation', done: 1, total: 1 });
        reportInfo('3D 重拍完成并已追加为新候选；可就地预览对比，点「用于本镜」立刻上片。', pid);
      } catch (err) {
        if (isAbort(err)) { reportInfo('已取消 3D 重拍，未改动工程。', pid); return; }
        throw err;
      }
    });
  };

  const reshootH3Video = () => {
    if (runRef.current) return;
    const base = projectRef.current;
    const idx = base.shots.findIndex((s) => s.id === shot.id);
    if (idx < 0) return;
    beginJob({ kind: 'video', done: 0, total: 1 }, async (signal, pid, patch) => {
      try {
        const prepared = await prepareVideoFirstFrame(base, idx, signal, {
          usePlaced: true,
          call: rpc,
          syncLibrary: true,
          onProject: async (next) => {
            if (canCommit(signal, pid)) e.commit(next);
            return next;
          },
        });
        if (!canCommit(signal, pid)) return;
        const readyTarget = prepared.project.shots[idx];
        const raw = await rpc<unknown>('media.video.generate', {
          prompt: videoPrompt(readyTarget, prepared.project.shots[idx - 1], true),
          frames: readyTarget.frames,
          ...(prepared.firstFrame ? { firstFrame: prepared.firstFrame } : {}),
          ...usageContext(pid, idx),
        }, { signal });
        if (!canCommit(signal, pid)) return;
        const parsed = AnimationAssetSchema.parse(raw);
        const next = attachVisual(prepared.project, readyTarget.id, { animation: parsed }, 'candidate');
        if (next !== prepared.project) e.commit(next);
        patch({ kind: 'video', done: 1, total: 1 });
        reportInfo('H3 视频重拍完成并已追加为新候选；点「用于本镜」立刻上片。', pid);
      } catch (err) {
        if (isAbort(err)) { reportInfo('已取消视频重拍，未改动工程。', pid); return; }
        throw err;
      }
    });
  };

  const generateVoice = () => {
    if (runRef.current) return;
    const target = shot;
    const voice = voiceOf(target).trim();
    const vErr = validateVoiceId(voice);
    if (vErr) { setError(vErr); return; }
    const sp = parseSpeed(speedOf(target));
    if ('message' in sp) { setError(sp.message); return; }
    const text = target.placed.caption;
    const base = e.project;
    beginJob({ kind: 'voice', done: 0, total: 1 }, async (signal, pid, patch) => {
      try {
        const asset = await rpc<VoiceAsset>('media.voice.generate', {
          text, voice, speed: sp.value, ...usageContext(pid, shots.indexOf(target)),
        }, { signal });
        if (!canCommit(signal, pid)) return;
        const next = attachVoice(base, target.id, asset);
        if (next !== base) e.commit(next);
        patch({ kind: 'voice', done: 1, total: 1 });
        reportInfo('配音已生成并自动加长镜头，可在下方试听。', pid);
      } catch (err) {
        if (isAbort(err)) { reportInfo('已取消本次配音，未改动工程。', pid); return; }
        throw err;
      }
    });
  };

  const applySelected = () => {
    if (runRef.current) return;
    const next = placeSelected(e.project, shot.id);
    if (next === e.project) { setError(''); setInfo('所选候选已用于本镜。'); return; }
    e.commit(next);
    setError('');
    setInfo('已将所选候选用于本镜（可撤销）。');
  };

  const removeVoice = () => {
    if (runRef.current) return;
    const next = dropVoice(e.project, shot.id);
    if (next === e.project) { setInfo('本镜当前没有可移除的配音。'); return; }
    e.commit(next);
    setError('');
    setInfo('已移除本镜配音，导出时本镜静音（可撤销）。');
  };

  const syncDraftCaption = () => {
    if (runRef.current) return;
    const caption = shot.draft.caption.trim();
    const title = shot.draft.title.trim() || shot.placed.title;
    if (!caption) return;
    const cur = projectRef.current;
    const next: Project = {
      ...cur,
      shots: cur.shots.map((s) => s.id !== shot.id ? s : {
        ...s,
        placed: { ...s.placed, title, caption },
        choices: s.choices.map((c, idx) => idx === s.selected ? { ...c, title, caption } : c),
      }),
    };
    e.commit(next);
    setInfo('已将新台词同步到本镜上片，可直接生成配音。');
  };

  const bulkImage = () => {
    if (runRef.current) return;
    closeConfirm();
    const base = e.project;
    const items: ImageItem[] = [];
    const included = batchImageTargets.map(s => s.id);
    for (const s of base.shots.filter(x => needsImage(x) && included.includes(x.id))) {
      const no = base.shots.findIndex((x) => x.id === s.id) + 1;
      const prompt = promptOf(s).trim();
      const invalid = validatePrompt(prompt);
      if (invalid) { setError(`第 ${no} 镜：${invalid}`); return; }
      const charRefs = characterReferenceIds(s.cinema);
      items.push({
        id: s.id,
        no,
        prompt,
        reference: charRefs[0] ?? s.cinema?.reference,
        ...(charRefs.length > 1 ? { characterReferences: charRefs } : {}),
        sceneReference: s.cinema?.sceneReference,
      });
    }
    if (items.length === 0) { setInfo('没有选中的补图镜头。'); return; }
    beginJob({ kind: 'bulk-image', done: 0, total: items.length }, (signal, pid, patch) =>
      runBulkImages(base, items, signal, pid, {
        commit: (p) => e.commit(p),
        canCommit,
        patch: (done, total) => patch({ kind: 'bulk-image', done, total }),
        fail: (m) => reportError(m, pid),
        done: (m) => reportInfo(m, pid),
      }),
    );
  };

  const bulkVoice = () => {
    if (runRef.current) return;
    closeConfirm();
    const base = e.project;
    const items: VoiceItem[] = [];
    const included = batchVoiceTargets.map(s => s.id);
    for (const s of base.shots.filter(x => voiceState(x) !== 'ready' && included.includes(x.id))) {
      const no = base.shots.findIndex((x) => x.id === s.id) + 1;
      const voice = voiceOf(s).trim();
      const vErr = validateVoiceId(voice);
      if (vErr) { setError(`第 ${no} 镜：${vErr}`); return; }
      const sp = parseSpeed(speedOf(s));
      if ('message' in sp) { setError(`第 ${no} 镜：${sp.message}`); return; }
      items.push({ id: s.id, no, text: s.placed.caption, voice, speed: sp.value });
    }
    if (items.length === 0) { setInfo('没有选中的待配音镜头。'); return; }
    beginJob({ kind: 'bulk-voice', done: 0, total: items.length }, (signal, pid, patch) =>
      runBulkVoices(base, items, signal, pid, {
        commit: (p) => e.commit(p),
        canCommit,
        patch: (done, total) => patch({ kind: 'bulk-voice', done, total }),
        fail: (m) => reportError(m, pid),
        done: (m) => reportInfo(m, pid),
      }),
    );
  };

  const confirmBulk = () => {
    if (runRef.current) return;
    if (confirm === 'image') bulkImage();
    else if (confirm === 'voice') bulkVoice();
  };
  const handleCancel = (ev: SyntheticEvent<HTMLDialogElement>) => {
    ev.preventDefault();
    if (!confirm) closeDialog();
  };
  const cancelConfirm = (ev: SyntheticEvent<HTMLDialogElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!runRef.current) closeConfirm();
  };
  const handleBackdrop = (ev: ReactMouseEvent<HTMLDialogElement>) => {
    if (ev.target === dialogRef.current && !runRef.current) closeDialog();
  };

  const statusLine = status.loading
    ? '正在读取模型状态…'
    : status.error
      ? `模型状态读取失败：${status.error}`
      : `生图服务：${status.image || '未配置'} · 语音服务：${status.tts || '未配置'}`;
  const confirmDesc = confirm === 'image'
    ? `处理范围：已选中的 ${batchImageCount} 个镜头（全部待补图 ${imageCount} 镜）。将按各镜提示词逐一发送到已选生图服务（当前：${status.image || '未配置'}），共 ${batchImageCount} 次调用（可能消耗额度）。新图只追加为候选并选中，不自动替换上片；串行可停止，已完成保留。`
    : `处理范围：已选中的 ${batchVoiceCount} 个镜头（全部待配音 ${voiceCount} 镜）。将按各镜上片正文、音色与语速逐一发送到已选语音服务（当前：${status.tts || '未配置'}），共 ${batchVoiceCount} 次调用（可能消耗额度）。串行可停止，已完成保留。`;

  return (
    <dialog ref={dialogRef} className="mdlg" aria-labelledby="mdlg-title" aria-busy={busy} onCancel={handleCancel} onMouseDown={handleBackdrop}>
      <header className="mdlg-head">
        <div className="mdlg-head-row">
          <div>
            <h2 id="mdlg-title" className="mdlg-title">AI 制作</h2>
            <p className="mdlg-sub">{mode === 'single' ? '只配置并生成当前镜头，确认后再发起调用' : '明确勾选范围后串行批处理，确认后再发起调用'}</p>
          </div>
          <div className="mdlg-actions">
            {mode === 'batch' && <button type="button" className="mdlg-btn" onClick={onAuto} disabled={busy}>自动补齐</button>}
            <button type="button" className="mdlg-btn mdlg-btn-ghost" onClick={closeDialog}>关闭</button>
          </div>
        </div>
        <div className="mdlg-modes" role="tablist" aria-label="制作范围">
          <button type="button" role="tab" aria-selected={mode === 'single'} disabled={busy}
            onClick={() => { setMode('single'); setError(''); setInfo(''); }}>当前镜头</button>
          <button type="button" role="tab" aria-selected={mode === 'batch'} disabled={busy}
            onClick={() => { setMode('batch'); setError(''); setInfo(''); }}>整片批处理</button>
        </div>
        <div className={`mdlg-status${status.error || imageMissing || ttsMissing ? ' is-error' : ''}`} role="status" aria-live="polite">
          <span>{statusLine}</span>
          {!status.loading && !status.error && status.reason && <span className="mdlg-status-reason">推理模型：{status.reason}</span>}
        </div>
        {mode === 'single' && <label className="mdlg-shotbar" htmlFor="mdlg-shot">
          <span className="mdlg-label">当前镜头</span>
          <select id="mdlg-shot" className="mdlg-select" value={shot.id} disabled={busy} onChange={(ev) => selectShot(ev.target.value)}>
            {shots.map((s, i) => (
              <option key={s.id} value={s.id}>
                第 {i + 1} 镜 · {FORM_LABELS[shotForm(s)]} · {s.placed.title || '未命名'}（{formatSec(s.frames)} 秒）
              </option>
            ))}
          </select>
        </label>}
      </header>

      {job && (
        <div className="mdlg-progress" role="status" aria-live="polite">
          <div className="mdlg-progress-top">
            <span className="mdlg-progress-text">{jobText(job)}</span>
            <button type="button" className="mdlg-btn mdlg-btn-danger" onClick={stopJob}>
              {job.kind === 'bulk-image' || job.kind === 'bulk-voice' ? '停止' : '取消本次'}
            </button>
          </div>
          <div className="mdlg-bar" role="progressbar" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.done}>
            <span className={job.done === 0 ? 'is-pending' : undefined} style={{ width: `${Math.max(4, Math.round((job.done / job.total) * 100))}%` }} />
          </div>
          <p className="mdlg-progress-note">已锁定其他控件，停止后不再发起新请求。</p>
        </div>
      )}

      {error && (
        <div className="mdlg-banner mdlg-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="mdlg-link" onClick={() => setError('')}>知道了</button>
        </div>
      )}
      {info && !job && (
        <div className="mdlg-banner mdlg-banner-info" role="status">
          <span>{info}</span>
          <button type="button" className="mdlg-link" onClick={() => setInfo('')}>知道了</button>
        </div>
      )}

      <div className="mdlg-body">
        {mode === 'single' && <>
        <div className="mdlg-col">
          <section className="mdlg-card" aria-label="候选画面预览">
            <div className="mdlg-card-head">
              <h3 className="mdlg-h3">当前选中候选预览</h3>
              <span className={`mdlg-state ${applied ? 'mdlg-state-ready' : 'mdlg-state-none'}`}>{applied ? '已用于本镜' : '尚未应用'}</span>
            </div>
            <div className="mdlg-cands" role="group" aria-label="切换候选对比">
              {shot.choices.map((choice, i) => (
                <button
                  key={i}
                  type="button"
                  className="mdlg-cand"
                  aria-pressed={i === shot.selected}
                  title={sameScene(choice, shot.placed) ? '已用于本镜' : undefined}
                  onClick={() => pickCandidate(i)}
                  disabled={busy}
                >
                  候选 {i + 1}
                </button>
              ))}
            </div>
            <div className="mdlg-stage"><ClipPreview shot={shot} scene={selectedScene} id="mediaPreview" /></div>
            <p className="mdlg-muted">
              候选 {shot.selected + 1} / {shot.choices.length}
              {' · '}{sceneLabel(selectedScene)}
              {' · '}就地切换仅本地预览，不改上片
            </p>
            <div className="mdlg-actions">
              <button type="button" className="mdlg-btn mdlg-btn-primary" onClick={applySelected} disabled={busy || applied}>用于本镜</button>
            </div>
            <p className="mdlg-hint">{applied ? '当前候选已用于本镜。' : '点「用于本镜」将选中的画面送到编辑台。'}</p>
          </section>

          <section className="mdlg-card" aria-labelledby="mdlg-image-title">
            <div className="mdlg-card-head">
              <h3 id="mdlg-image-title" className="mdlg-h3">
                {shotForm(shot) === 'animation' ? '本镜 3D 画面' : shotForm(shot) === 'video' ? '本镜视频' : '本镜画面'}
              </h3>
              <span className="mdlg-tag">第 {shotIndex + 1} 镜 · {shotForm(shot) === 'video' ? 'H3' : FORM_LABELS[shotForm(shot)]}</span>
            </div>
            {imageMissing && <div className="mdlg-preflight" role="status">
              <span>{shotForm(shot) === 'video' || shotForm(shot) === 'animation' ? '首帧与视频服务待检查' : '尚未绑定生图服务'}</span>
              {onOpenSettings && <button type="button" className="mdlg-btn" onClick={openSettings}>查看缺少的配置</button>}
            </div>}
            {(shotForm(shot) === 'animation' || shotForm(shot) === 'video') ? (
              <>
                {shotForm(shot) === 'animation' ? (
                  <div className="mdlg-directorBox">
                    <p className="mdlg-hint">
                      就地调整本镜 3D 机位、运镜、灯光与渲染品质并直接重拍，新版本追加为候选对比（修改 3D 模型结构或增删人物请用编辑台右上「对象」页签）。
                    </p>
                    <div className="mdlg-camGrid">
                      {([
                        ['framing', '景别'],
                        ['angle', '机位'],
                        ['move', '运镜'],
                        ['light', '灯光'],
                      ] as Array<[keyof Camera, string]>).map(([key, label]) => (
                        <label key={key} className="mdlg-field">
                          <span className="mdlg-label">{label}</span>
                          <select className="mdlg-select" value={shot.cinema?.[key] ?? ''} disabled={busy}
                            onChange={(ev) => patchShotCinema({ [key]: ev.target.value || undefined })}>
                            <option value="">自动</option>
                            {cameraOptions[key].map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                          </select>
                        </label>
                      ))}
                      <label className="mdlg-field mdlg-span2">
                        <span className="mdlg-label">3D 渲染品质</span>
                        <select className="mdlg-select" value={shot.cinema?.renderQuality ?? ''} disabled={busy}
                          onChange={(ev) => patchShotCinema({ renderQuality: (ev.target.value || undefined) as Cinema['renderQuality'] })}>
                          <option value="">影棚快渲（纯 3D）</option>
                          <option value="ultra">真光追影棚（GPU 光追）</option>
                          <option value="photoreal">实拍质感精修（3D 控结构）</option>
                        </select>
                      </label>
                    </div>
                    <label className="mdlg-label" htmlFor="mdlg-dir3d">导演画面与运镜要求（选填）</label>
                    <textarea
                      id="mdlg-dir3d"
                      className="mdlg-textarea"
                      rows={2}
                      maxLength={1000}
                      value={shot.direction ?? ''}
                      disabled={busy}
                      placeholder={shot.placed.caption || '如：缓慢推近主唱特写，暖琥珀逆光，镜头微仰'}
                      onChange={(ev) => patchShotDirection(ev.target.value)}
                    />
                    <div className="mdlg-actions">
                      <button type="button" className="mdlg-btn mdlg-btn-primary" disabled={busy} onClick={reshoot3dAnimation}>
                        重拍本镜（3D 渲染）
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mdlg-directorBox">
                    <p className="mdlg-hint">
                      就地修改 H3 / Hailuo 视频画面要求并重拍（自动沿用角色与场景参考图生成一致首帧）。
                    </p>
                    <label className="mdlg-label" htmlFor="mdlg-dirVid">H3 视频提示词（选填）</label>
                    <textarea
                      id="mdlg-dirVid"
                      className="mdlg-textarea"
                      rows={2}
                      maxLength={1000}
                      value={shot.direction ?? ''}
                      disabled={busy}
                      placeholder={shot.placed.caption || '描述主体动作、表情与镜头运动…'}
                      onChange={(ev) => patchShotDirection(ev.target.value)}
                    />
                    <div className="mdlg-actions">
                      <button type="button" className="mdlg-btn mdlg-btn-primary" disabled={busy} onClick={reshootH3Video}>
                        重拍本镜（H3 视频）
                      </button>
                    </div>
                  </div>
                )}
                <details className="mdlg-collapse">
                  <summary>备选：手动为本镜生成静态图片候选（1 次调用）</summary>
                  <div className="mdlg-collapseBody">
                    <label className="mdlg-label" htmlFor="mdlg-prompt">图片提示词（仅作背景，画面文字仍在编辑台编辑）</label>
                    <textarea
                      id="mdlg-prompt"
                      className="mdlg-textarea"
                      rows={3}
                      value={promptDraft}
                      disabled={busy}
                      onChange={(ev) => { const value = ev.target.value; setPrompts((prev) => ({ ...prev, [shot.id]: value })); }}
                      placeholder="描述画面主体、风格、色彩与构图…"
                    />
                    <div className="mdlg-meta">
                      <span className={promptLen > MAX_PROMPT ? 'mdlg-over' : undefined}>
                        {promptLen}/{MAX_PROMPT} 字{promptLen > MAX_PROMPT ? '（超出上限）' : ''}
                      </span>
                      <button
                        type="button"
                        className="mdlg-link"
                        onClick={() => setPrompts((prev) => ({ ...prev, [shot.id]: null }))}
                        disabled={busy || prompts[shot.id] === null}
                      >
                        恢复默认提示词
                      </button>
                    </div>
                    <ImageReference id={shot.cinema?.reference} sceneId={shot.cinema?.sceneReference} />
                    <div className="mdlg-actions">
                      <button type="button" className="mdlg-btn mdlg-btn-primary" onClick={generateImage} disabled={busy || imageMissing}>
                        {(shot.cinema?.reference || shot.cinema?.sceneReference) && '上传参考图并'}生成图片（1 次调用）
                      </button>
                    </div>
                  </div>
                </details>
              </>
            ) : (
              <>
                <label className="mdlg-label" htmlFor="mdlg-prompt">图片提示词（仅作背景，画面文字仍在编辑台编辑）</label>
                <textarea
                  id="mdlg-prompt"
                  className="mdlg-textarea"
                  rows={3}
                  value={promptDraft}
                  disabled={busy}
                  onChange={(ev) => { const value = ev.target.value; setPrompts((prev) => ({ ...prev, [shot.id]: value })); }}
                  placeholder="描述画面主体、风格、色彩与构图…"
                />
                <div className="mdlg-meta">
                  <span className={promptLen > MAX_PROMPT ? 'mdlg-over' : undefined}>
                    {promptLen}/{MAX_PROMPT} 字{promptLen > MAX_PROMPT ? '（超出上限）' : ''}
                  </span>
                  <button
                    type="button"
                    className="mdlg-link"
                    onClick={() => setPrompts((prev) => ({ ...prev, [shot.id]: null }))}
                    disabled={busy || prompts[shot.id] === null}
                  >
                    恢复默认提示词
                  </button>
                </div>
                <ImageReference id={shot.cinema?.reference} sceneId={shot.cinema?.sceneReference} />
                <div className="mdlg-actions">
                  <button type="button" className="mdlg-btn mdlg-btn-primary" onClick={generateImage} disabled={busy || imageMissing}>
                    {(shot.cinema?.reference || shot.cinema?.sceneReference) && '上传参考图并'}生成图片（1 次调用）
                  </button>
                </div>
                <p className="mdlg-hint">发送当前提示词到已选生图服务；结果只追加候选并选中，不自动替换上片。</p>
              </>
            )}
          </section>
        </div>

        <div className="mdlg-col">
          <section className="mdlg-card" aria-labelledby="mdlg-voice-title">
            <div className="mdlg-card-head">
              <h3 id="mdlg-voice-title" className="mdlg-h3">第 {shotIndex + 1} 镜配音</h3>
              <span className={`mdlg-state mdlg-state-${vState}`}>{vState === 'none' ? '本镜未配音' : '本镜' + VOICE_LABEL[vState]}</span>
            </div>
            {ttsMissing && <div className="mdlg-preflight" role="status">
              <span>尚未绑定语音服务</span>
              {onOpenSettings && <button type="button" className="mdlg-btn" onClick={openSettings}>设置语音服务</button>}
            </div>}
            <p className="mdlg-quote">
              {shot.speaker ? `角色「${shot.speaker}」台词：` : '按上片正文配音：'}<span>{shot.placed.caption}</span>
            </p>
            {draftDiffers && (
              <div className="mdlg-sync">
                <span>文稿草稿已更新为「{shot.draft.caption.trim()}」，尚未同步到上片。</span>
                <button type="button" className="mdlg-link" disabled={busy} onClick={syncDraftCaption}>同步新台词到本镜</button>
              </div>
            )}
            {charVoice.name && charVoice.voice && !voices[shot.id] && !shot.voice && (
              <p className="mdlg-hint">已按角色「{charVoice.name}」自动匹配默认音色：{charVoice.voice}</p>
            )}
            <div className="mdlg-grid2">
              <div className="mdlg-field">
                <label className="mdlg-label" htmlFor="mdlg-voice">
                  {voiceConfig.omnivoice ? `音色（默认 ${defaultVoice}）` : `音色 id（默认 ${DEFAULT_VOICE}）`}
                </label>
                {voiceConfig.omnivoice ? (
                  <VoicePresetSelect
                    id="mdlg-voice"
                    name="voice"
                    value={voiceId}
                    defaultVoice={defaultVoice}
                    disabled={busy}
                    maxLength={MAX_VOICE_ID}
                    selectClassName="mdlg-select"
                    inputClassName="mdlg-input"
                    buttonClassName="mdlg-link"
                    onChange={(value) => setVoices((prev) => ({ ...prev, [shot.id]: value }))}
                  />
                ) : (
                  <input
                    id="mdlg-voice"
                    name="voice"
                    className="mdlg-input"
                    type="text"
                    value={voiceId}
                    maxLength={MAX_VOICE_ID}
                    disabled={busy}
                    onChange={(ev) => { const value = ev.target.value; setVoices((prev) => ({ ...prev, [shot.id]: value })); }}
                    placeholder={DEFAULT_VOICE}
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
              </div>
              <label className="mdlg-field" htmlFor="mdlg-speed">
                <span className="mdlg-label">语速（0.5–2，默认 1）</span>
                <input
                  id="mdlg-speed"
                  className="mdlg-input"
                  type="number"
                  inputMode="decimal"
                  min={0.5}
                  max={2}
                  step={0.05}
                  value={speedRaw}
                  disabled={busy}
                  onChange={(ev) => { const value = ev.target.value; setSpeeds((prev) => ({ ...prev, [shot.id]: value })); }}
                />
              </label>
            </div>
            <div className="mdlg-actions">
              <button type="button" className="mdlg-btn mdlg-btn-primary" onClick={generateVoice} disabled={busy || ttsMissing}>生成配音（1 次调用）</button>
              {shot.voice && <button type="button" className="mdlg-btn mdlg-btn-danger" onClick={removeVoice} disabled={busy}>移除配音</button>}
            </div>
            <p className="mdlg-hint">发送上片正文、音色与语速到已选语音服务；成功后镜头时长自动加长到配音长度。{voiceConfig.omnivoice && ' OmniVoice 可选 64 个预置音色，也可选择自定义音色 ID。'}</p>
            <p className={`mdlg-note mdlg-note-${vState}`}>{voiceNote(vState, shot)}</p>
            {shot.voice && vState !== 'stale' && (
              <div className="mdlg-audio-wrap">
                <div className="mdlg-audio-head">
                  <span>试听（本地播放）</span>
                  <span className="mdlg-muted">配音约 {formatSec(shot.voice.frames)} 秒 · 镜头 {formatSec(shot.frames)} 秒</span>
                </div>
                <audio key={shot.voice.id} className="mdlg-audio" controls preload="metadata" src={`/media/${encodeURIComponent(shot.voice.id)}.mp3`} />
              </div>
            )}
          </section>

        </div>
        </>}
        {mode === 'batch' && <div className="mdlg-batchPane">
          <p className="mdlg-hint">明确勾选本次要处理的镜头范围。未配置的服务不会发起调用；每次批量仍需二次确认，并标示调用次数与可能费用。</p>
          <section className="mdlg-card" aria-labelledby="mdlg-bulk-image-title">
            <div className="mdlg-card-head">
              <h3 id="mdlg-bulk-image-title" className="mdlg-h3">图片批处理</h3>
              <span className="mdlg-tag">已选 {batchImageCount} / 待补图 {imageCount} 镜</span>
            </div>
            <p className={'mdlg-service' + (imageMissing ? ' is-missing' : '')}>服务要求：{status.image ? '生图服务 · ' + status.image : '尚未绑定生图服务'}</p>
            {imageTargets.length === 0 ? <p className="mdlg-muted">没有需要补图的镜头。</p> : <ul className="mdlg-scopeList">
              {imageTargets.map(s => {
                const i = shots.findIndex(x => x.id === s.id);
                const key = 'image:' + s.id;
                return <li key={s.id}><label>
                  <input type="checkbox" checked={!skipBatch[key]} disabled={busy}
                    onChange={() => setSkipBatch(prev => ({ ...prev, [key]: !prev[key] }))} />
                  <span>第 {i + 1} 镜 · {s.placed.title || '未命名'} · {FORM_LABELS[shotForm(s)]}</span>
                </label></li>;
              })}
            </ul>}
            {imageTargets.length > 0 && <div className="mdlg-actions mdlg-scopeActions" role="group" aria-label="图片批处理范围">
              <button type="button" className="mdlg-btn mdlg-btn-ghost" disabled={busy || batchImageCount === imageTargets.length}
                onClick={() => setBatchScope('image', imageTargets, true)}>全选</button>
              <button type="button" className="mdlg-btn mdlg-btn-ghost" disabled={busy || batchImageCount === 0}
                onClick={() => setBatchScope('image', imageTargets, false)}>取消选择</button>
            </div>}
            <p className="mdlg-muted">共 {batchImageCount} 次调用，可能消耗额度；新图只追加候选并选中，不自动替换上片。</p>
            <div className="mdlg-actions">
              <button type="button" className="mdlg-btn mdlg-btn-primary"
                onClick={() => { setError(''); setInfo(''); setConfirm('image'); }}
                disabled={busy || batchImageCount === 0 || imageMissing}>确认补齐图片（预计 {batchImageCount} 次）</button>
              {imageMissing && onOpenSettings && <button type="button" className="mdlg-btn" onClick={() => { closeDialog(); onOpenSettings?.(shot.id); }}>查看缺少的配置</button>}
            </div>
          </section>
          <section className="mdlg-card" aria-labelledby="mdlg-bulk-voice-title">
            <div className="mdlg-card-head">
              <h3 id="mdlg-bulk-voice-title" className="mdlg-h3">配音批处理</h3>
              <span className="mdlg-tag">已选 {batchVoiceCount} / 待配音 {voiceCount} 镜</span>
            </div>
            <p className={'mdlg-service' + (ttsMissing ? ' is-missing' : '')}>服务要求：{status.tts ? '语音服务 · ' + status.tts : '尚未绑定语音服务'}</p>
            {voiceTargets.length === 0 ? <p className="mdlg-muted">所有镜头配音均可用。</p> : <ul className="mdlg-scopeList">
              {voiceTargets.map(s => {
                const i = shots.findIndex(x => x.id === s.id);
                const key = 'voice:' + s.id;
                return <li key={s.id}><label>
                  <input type="checkbox" checked={!skipBatch[key]} disabled={busy}
                    onChange={() => setSkipBatch(prev => ({ ...prev, [key]: !prev[key] }))} />
                  <span>第 {i + 1} 镜 · {s.placed.title || '未命名'} · {VOICE_LABEL[voiceState(s)]}</span>
                </label></li>;
              })}
            </ul>}
            {voiceTargets.length > 0 && <div className="mdlg-actions mdlg-scopeActions" role="group" aria-label="配音批处理范围">
              <button type="button" className="mdlg-btn mdlg-btn-ghost" disabled={busy || batchVoiceCount === voiceTargets.length}
                onClick={() => setBatchScope('voice', voiceTargets, true)}>全选</button>
              <button type="button" className="mdlg-btn mdlg-btn-ghost" disabled={busy || batchVoiceCount === 0}
                onClick={() => setBatchScope('voice', voiceTargets, false)}>取消选择</button>
            </div>}
            <p className="mdlg-muted">共 {batchVoiceCount} 次调用，可能消耗额度；跳过配音可用的镜头。</p>
            <div className="mdlg-actions">
              <button type="button" className="mdlg-btn mdlg-btn-primary"
                onClick={() => { setError(''); setInfo(''); setConfirm('voice'); }}
                disabled={busy || batchVoiceCount === 0 || ttsMissing}>确认生成配音（预计 {batchVoiceCount} 次）</button>
              {ttsMissing && onOpenSettings && <button type="button" className="mdlg-btn" onClick={() => { closeDialog(); onOpenSettings?.(shot.id); }}>设置语音服务</button>}
            </div>
          </section>
        </div>}
      </div>

      <footer className="mdlg-foot">关闭或停止会取消未完成请求，已完成结果保留。{SAVE_TIP}</footer>

      {confirm && (
        <dialog
          ref={confirmRef}
          className="mdlg-confirm"
          aria-labelledby="mdlg-confirm-title"
          aria-describedby="mdlg-confirm-desc"
          onCancel={cancelConfirm}
          onMouseDown={(ev) => { if (ev.target === confirmRef.current && !runRef.current) closeConfirm(); }}
        >
          <h3 id="mdlg-confirm-title" className="mdlg-h3">
            {confirm === 'image' ? '确认补齐图片镜头？' : '确认整片配音？'}
          </h3>
          <p id="mdlg-confirm-desc" className="mdlg-confirm-text">{confirmDesc}</p>
          {confirm === 'image' && shots.map((s,i) => batchImageTargets.some(x => x.id === s.id) &&
            <ImageReference key={s.id} id={s.cinema?.reference} shot={i + 1} />)}
          <div className="mdlg-actions mdlg-confirm-actions">
            <button type="button" className="mdlg-btn" onClick={closeConfirm} disabled={busy}>再想想</button>
            <button
              type="button"
              className="mdlg-btn mdlg-btn-primary"
              onClick={confirmBulk}
              disabled={busy || (confirm === 'image' ? batchImageCount === 0 : batchVoiceCount === 0)}
            >
              {confirm === 'image' ? `${sendsImage ? '上传参考图并补齐' : '确认补齐图片'}（${batchImageCount} 次）` : `确认生成配音（${batchVoiceCount} 次）`}
            </button>
          </div>
        </dialog>
      )}
    </dialog>
  );
}
