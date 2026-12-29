import { useEffect, useId, useRef, useState } from 'react';
import type { ModelAsset, Shot } from '@vmaker/shared';
import type { Editor } from './editor';
import type { ModelBranch } from './modelTree';
import { replaceSource } from './modelSource';
import { errorText, useNativeDialog } from './projectUtils';
import { RenderProgress } from './RenderProgress';
import type { ReplaceProgress } from './replaceProgress';

export function DeleteSource({ e, shot, asset, branch, partStart, close }: {
  e: Editor; shot: Shot; asset: ModelAsset; branch: ModelBranch; partStart?: number; close(): void;
}) {
  const live = shot.placed.animation?.live;
  const dialog = useNativeDialog(close);
  const uid = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<ReplaceProgress | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const controller = useRef<AbortController>();
  const current = useRef(e.project);
  current.current = e.project;
  useEffect(() => () => controller.current?.abort(), []);

  async function confirm() {
    if (controller.current || !branch.sourceIds.length) return;
    const request = controller.current = new AbortController();
    setBusy(true);
    setError('');
    setStartedAt(Date.now());
    setProgress(live ? null : { phase: 'preparing' });
    try {
      const project = await replaceSource(e.project, shot, asset, request.signal, {
        omit: branch.sourceIds, partStart,
        onProgress: next => { if (!request.signal.aborted) setProgress(next); },
      });
      if (request.signal.aborted) return;
      if (current.current !== e.project) throw new Error('项目已改变，请重新选择建模');
      e.commit(project);
      e.toast('已从当前镜头删除「' + branch.name + '」，可撤销。');
      dialog.current?.close();
    } catch (err) {
      if (!request.signal.aborted) setError(errorText(err));
    } finally {
      controller.current = undefined;
      setBusy(false);
      setProgress(null);
    }
  }

  return <dialog className="deleteSource" ref={dialog} aria-labelledby={uid} onCancel={ev => {
    if (busy) { ev.preventDefault(); controller.current?.abort(); }
  }}>
    <header><h1 id={uid}>删除建模</h1></header>
    <p>从当前镜头删除「{branch.name}」{branch.children.length ? '及其全部下属建模' : ''}？</p>
    <p>{live ? '仅修改本镜的实时场景，原片和素材库保持不变，可撤销。'
      : '将从源场景重渲当前镜头。原片保留为候选，素材库和其他镜头保持不变，可撤销。'}</p>
    {busy && !live && <RenderProgress startedAt={startedAt} progress={progress}/>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" autoFocus onClick={() => busy ? controller.current?.abort() : dialog.current?.close()}>
        {busy && !live ? '停止重渲' : '取消'}
      </button>
      <button type="button" className="assetDanger" disabled={busy} onClick={() => void confirm()}>
        {live ? '确认删除' : '确认删除并重渲'}
      </button>
    </footer>
  </dialog>;
}
