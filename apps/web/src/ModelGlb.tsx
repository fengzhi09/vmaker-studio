import { useEffect, useRef, useState } from 'react';
import { MAX_MODEL_BYTES, ModelSpecSchema, type ModelSpec } from '@vmaker/shared';
import { errorText } from './projectUtils';

export function Preview({ spec, name, angle = 25, pitch = 20, ready }: {
  spec: ModelSpec; name: string; angle?: number; pitch?: number; ready?: (spec?: ModelSpec) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const canvas = ref.current!;
    const observer = new IntersectionObserver(entries => {
      if (!active || !entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      setError('');
      Promise.resolve().then(() => window.previewModel(canvas, spec, [pitch, angle, 0]))
        .then(() => { if (active) ready?.(spec); })
        .catch(err => {
          if (active) { setError(errorText(err)); ready?.(); }
        });
    });
    observer.observe(canvas);
    return () => { active = false; observer.disconnect(); };
  }, [spec, angle, pitch, ready]);
  return <div className="modelPreview">
    <canvas ref={ref} width={640} height={380} role="img" aria-label={(name || '模型') + ' 三维预览'} />
    {error && <p role="alert">模型预览失败 · {error}</p>}
  </div>;
}

export async function importGlb(file: File, signal: AbortSignal): Promise<ModelSpec> {
  if (!file.size || !/\.glb$/i.test(file.name) || file.size > MAX_MODEL_BYTES) {
    throw new Error('请选择大小不超过 300 MiB 的自包含 .glb 模型');
  }
  const reply = await fetch('/models/import', {
    method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal,
  });
  const response = await reply.json();
  if (!reply.ok) throw new Error(response?.error || '导入失败，请检查 GLB 资源');
  return ModelSpecSchema.parse({ base: { src: response?.src }, parts: [] });
}

/** 未调色、未加部件的原始静态 GLB 才提供动作预览、检查和修复入口。 */
export function isRawGlb(spec: ModelSpec) {
  return !!spec.base && Object.keys(spec.base).length === 1 && !spec.parts.length;
}
