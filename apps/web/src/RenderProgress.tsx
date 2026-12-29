import { useEffect, useId, useState } from 'react';
import { describeReplaceProgress, elapsedText, type ReplaceProgress } from './replaceProgress';

/** 比对建模与删除建模共用的紧凑重渲进度。阶段文本只在这里播报一次，已用时间每秒静默刷新。 */
export function RenderProgress({ startedAt, progress }: { startedAt: number; progress: ReplaceProgress | null }) {
  const uid = useId();
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const view = describeReplaceProgress(progress);
  const elapsed = elapsedText(Math.max(0, now - startedAt));
  return <div className="renderProgress">
    <div className="renderProgressHead">
      <span id={uid} role="status" className="renderProgressStage">{view.stage}</span>
      <span className="renderProgressTime">已用 {elapsed}</span>
    </div>
    <progress aria-labelledby={uid} value={view.bar ? view.bar.value : undefined} max={view.bar ? view.bar.max : undefined} />
    <div className="renderProgressMeta">
      <span className="renderProgressFrames">{view.frames}</span>
      <span className="renderProgressPercent">{view.percent}</span>
    </div>
  </div>;
}
