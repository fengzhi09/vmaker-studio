import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { type ModelAsset, type Shot } from '@vmaker/shared';
import { errorText } from './projectUtils';
import { RenderProgress } from './RenderProgress';
import type { ReplaceProgress } from './replaceProgress';

export type Comparison = { current?: ModelAsset; next: ModelAsset; target?: string; shot: Shot };

export function ModelComparison({ value, apply, close, render }: {
  value: Comparison; apply(signal: AbortSignal, onProgress?: (progress: ReplaceProgress) => void): Promise<void>; close(): void;
  render(asset: ModelAsset, angle: number, pitch: number): ReactNode;
}) {
  const uid = useId();
  const [angle, rotate] = useState(25);
  const [pitch, tilt] = useState(20);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const [progress, setProgress] = useState<ReplaceProgress | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const controller = useRef<AbortController>();
  const live = value.target === 'source' && value.shot.placed.animation?.live;
  const rerender = value.target === 'source' && !live;
  useEffect(() => () => controller.current?.abort(), []);

  async function accept() {
    if (controller.current) return;
    const request = controller.current = new AbortController();
    wait(true);
    report('');
    setStartedAt(Date.now());
    setProgress(rerender ? { phase: 'preparing' } : null);
    try {
      await apply(request.signal, next => { if (!request.signal.aborted) setProgress(next); });
    } catch (err) {
      if (!request.signal.aborted) report(errorText(err));
    } finally {
      controller.current = undefined;
      wait(false);
      setProgress(null);
    }
  }
  return <section className="modelCompare modelCompareInline" aria-labelledby={uid}>
    <header><h2 id={uid}>{value.current ? '比对建模' : '查看建模'}</h2></header>
    <div className="modelPair">
      {value.current && <figure><figcaption>当前 · {value.current.name}</figcaption>{render(value.current, angle, pitch)}</figure>}
      <figure><figcaption>已保存 · {value.next.name}</figcaption>{render(value.next, angle, pitch)}</figure>
    </div>
    <div className="modelAngles"><label>旋转 · {angle}°<input type="range" min="-180" max="180" value={angle} onChange={ev => rotate(ev.target.valueAsNumber)} /></label>
      <label>俯仰 · {pitch}°<input type="range" min="-90" max="90" value={pitch} onChange={ev => tilt(ev.target.valueAsNumber)} /></label></div>
    {busy && rerender ? <RenderProgress startedAt={startedAt} progress={progress}/>
      : <p role="status">{live ? '立即更新本镜的 3D 实时场景，保留原片、剪辑和声音。'
        : rerender ? '仅重渲当前镜头，原片保留为候选，剪辑与声音保持不变。'
          : value.current ? '仅替换选中的模型，保留原位置、大小和旋转。' : '将已保存的素材作为独立物体添加到当前镜头。'}</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      {busy ? <button type="button" onClick={() => controller.current?.abort()}>{rerender ? '停止重渲' : '取消'}</button>
        : <button type="button" onClick={close}>返回</button>}
      <button type="button" className="primary" disabled={busy} onClick={() => void accept()}>
        {value.target === 'source' ? '替换此镜头建模' : value.current ? '替换此模型' : '添加到本镜'}
      </button>
    </footer>
  </section>;
}
