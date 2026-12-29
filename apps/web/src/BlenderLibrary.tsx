import { useEffect, useId, useRef, useState } from 'react';

const clips = { survey: '环顾', walk: '散步', run: '奔跑' };

export function BlenderLibrary({ projectId, index, start }: {
  projectId: string; index: number; start: (index: number, file: File) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState('');
  const [message, setMessage] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => {
    controller.current?.abort();
    controller.current = null;
    setLoading('');
  }, [projectId, index, open]);

  async function choose(key: string, label: string) {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setMessage('');
    setLoading(key);
    try {
      const response = await fetch(`/library/fox-${key}.mp4`, { mode: 'same-origin', signal: request.signal });
      if (!response.ok) throw new Error('素材读取失败');
      const file = new File([await response.blob()], `狐狸·${label}.mp4`, { type: 'video/mp4' });
      if (!request.signal.aborted) start(index, file);
    } catch {
      if (!request.signal.aborted) setMessage('无法读取内置片段，请检查本机素材库后重试。');
    } finally {
      if (controller.current === request) {
        controller.current = null;
        setLoading('');
      }
    }
  }

  return <>
    <button type="button" className="openLibrary" aria-controls={id} aria-expanded={open}
      onClick={() => setOpen(!open)}>预置片段</button>
    <div className="blenderLibrary" id={id} hidden={!open}>
      {open && Object.entries(clips).map(([key, label]) =>
        <button type="button" key={key} disabled={!!loading} onClick={() => void choose(key, label)}>
          <img src={`/library/fox-${key}.jpg`} alt="" />狐狸 · {label}{loading === key && ' · 读取中'}
        </button>)}
      <p>本机预渲染的可导入片段 · <a href="/library/credits.txt" target="_blank" rel="noreferrer">模型与动作署名</a></p>
      {message && <span role="alert">{message}</span>}
    </div>
  </>;
}
