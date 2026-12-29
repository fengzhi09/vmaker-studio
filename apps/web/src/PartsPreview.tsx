import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FPS, type CharacterParts, type Outfit } from '@vmaker/shared';
import { characterActions, rideAction } from '../model-actions';
import { type Action, type ActionStudy, type Rows, type Run, generateStudy, imageUrl, planSeconds, readStudy } from './characterParts';
import { ActionSelect } from './PartSelect';
import { errorText, useNativeDialog } from './projectUtils';
import { Icon } from './ui';
import { MotionReview, reviewScope } from './MotionReview';
import { contentRevision } from './reviewBoard';

const choices = [...characterActions, rideAction];

function abortError(): Error {
  const err = new Error('审查采样已取消');
  err.name = 'AbortError';
  return err;
}
const studyNotice = '仅向 H3 发送正脸裁片、空白格线以及动作和服装描述。不上传模型或旧动作图，参考图不会套入骨架。';

function ConfirmStudy({ input, confirm, close }: { input: ActionStudy; confirm(): void; close(): void }) {
  const ref = useNativeDialog(close);
  const uid = useId();
  const sequence = input.actions.map(key => choices.find(item => item.key === key)?.label).join(' → ');
  return <dialog ref={ref} className="partStudyConfirm" aria-labelledby={uid} aria-describedby={uid + 'fee ' + uid + 'limits'}>
    <h1 id={uid}>生成 H3 动作参考？</h1>
    <p>{sequence} · {input.rows} 行<br/>{input.style === 'robe' ? '长袍' : '日常装'}{input.fabric && ' · ' + input.fabric}</p>
    <p id={uid + 'fee'}>{studyNotice}每次生成都会单独计费。</p>
    <p id={uid + 'limits'} className="partWarn">H3 可能漏画角度或重复姿态。精确角度请用本机总图。</p>
    <footer>
      <button type="button" className="minor" autoFocus onClick={() => ref.current?.close()}>取消</button>
      <button type="button" className="primary" onClick={() => { ref.current?.close(); confirm(); }}>确认付费生成</button>
    </footer>
  </dialog>;
}

export function SheetView({ src, title, close }: { src: string; title: string; close(): void }) {
  const ref = useNativeDialog(close);
  const uid = useId();
  const [large, zoom] = useState(false);
  const [failed, fail] = useState(false);
  return <dialog ref={ref} className="sheetView" aria-labelledby={uid}>
    <header>
      <h1 id={uid}>{title}</h1>
      <button type="button" className="minor" autoFocus disabled={failed} onClick={() => zoom(!large)}>{large ? '适应窗口' : '原始尺寸'}</button>
      {!failed && <a href={src} download={title + '.jpg'} className="assetPick minor">下载原图</a>}
      <button type="button" className="icon" aria-label="关闭总图" onClick={() => ref.current?.close()}><Icon name="close" /></button>
    </header>
    <div>{failed ? <div className="sheetRetry">
      <p role="alert">无法读取原图，请检查连接后重试。重新加载不会产生费用。</p>
      <button type="button" className="minor" onClick={() => fail(false)}>重新加载图片</button>
    </div> : <img src={src} alt={title} className={large ? 'sheetLarge' : ''} onError={() => fail(true)} />}</div>
  </dialog>;
}

function Pose({ src, action, outfit, frame, yaw, title }: {
  src: string; action: Action; outfit?: Outfit; frame: number; yaw: number; title: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, fail] = useState('');
  const [ready, loaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    window.drawCharacterPart(canvas.current!, src, action, outfit, frame, yaw).then(() => {
      if (cancelled) return;
      loaded(true);
      fail('');
    }).catch(err => { if (!cancelled) fail(errorText(err)); });
    return () => { cancelled = true; };
  }, [src, action, outfit, frame, yaw]);
  return <div className="partFigure">
    <canvas role="img" aria-label={title} width={action?.key === 'ride' ? 930 : 660} height={660} ref={canvas} />
    {error ? <span role="alert">{error}</span> : !ready ? <progress aria-label="正在载入人物骨模" /> : <span>{title}</span>}
  </div>;
}

type PreviewProps = {
  name: string; src: string; style: Outfit['style']; outfit?: Outfit; action: Action; projectId?: string;
  parts?: CharacterParts; rows: Rows; changeRows(rows: Rows): void; select(action: Action): void;
  show(src: string, title: string): void; run: Run; shotSeconds?: number;
};

export function PartsPreview({ name, src, style, outfit, action, projectId, parts, rows, changeRows, select, show, run, shotSeconds }: PreviewProps) {
  const uid = useId();
  const [compare, toggle] = useState(false);
  const [angle, rotate] = useState(0);
  const [frame, seek] = useState(0);
  const [start, play] = useState<number>();
  const [confirming, ask] = useState(false);
  const [studies, remember] = useState<Record<string, string>>({});
  const figures = useRef<HTMLDivElement>(null);
  const playback = useRef(0);
  const actionKeyRef = useRef<string | undefined>(action?.key);
  actionKeyRef.current = action?.key;
  const playing = start !== undefined;
  const option = choices.find(item => item.key === action?.key);
  const seconds = action?.plan ? planSeconds(action.plan.steps) : option?.duration ?? 0;
  const max = Math.max(0, Math.round(seconds * FPS) - 1);
  const current = Math.min(frame, max);
  const sample = useMemo(() => action && { ...action, speed: 1, loop: false }, [action]);
  const reviewVersion = useMemo(
    () => 'studio:' + (action?.key ?? 'none') + ':' + contentRevision(action ?? null, outfit ?? null),
    [action, outfit],
  );
  const reviewKey = useMemo(() => reviewScope(src, reviewVersion), [src, reviewVersion]);
  const canReview = !!action && seconds > 0;
  const label = action?.plan?.name || option?.label || '下蹲';
  const actions = action?.plan?.steps.map(step => step.key) ?? (option ? [option.key] : []);
  const fabric = outfit && [outfit.name.trim(), '主色 ' + outfit.color].filter(Boolean).join('，');
  const study = { projectId, src, style, rows, actions, fabric };
  const key = 'vmaker.v5.study.' + JSON.stringify(study);
  const saved = useMemo(() => readStudy(key), [key]);
  const previous = studies[key] ?? saved;
  const title = name + ' · ' + label + ' · H3 动作参考';

  function pauseAt(next: number) {
    playback.current++;
    play(undefined);
    seek(next);
  }
  useEffect(() => { pauseAt(0); }, [action?.key, action?.plan?.id]);
  useEffect(() => {
    if (start === undefined) return;
    const time = performance.now() - start * 1000 / FPS;
    let handle = requestAnimationFrame(tick);
    function tick(now: number) {
      const next = Math.floor(Math.max(0, now - time) * FPS / 1000);
      seek(Math.min(max, next));
      if (next < max) handle = requestAnimationFrame(tick);
      else play(undefined);
    }
    return () => cancelAnimationFrame(handle);
  }, [start, max]);

  async function openReviewRenderer(canvas: HTMLCanvasElement, signal: AbortSignal) {
    if (!sample) throw new Error('当前动作无法生成检查图');
    return async (frameIndex: number, yaw: number) => {
      if (signal.aborted) throw abortError();
      await window.drawCharacterPart(canvas, src, sample, outfit, frameIndex, yaw);
      if (signal.aborted) throw abortError();
    };
  }

  function beginReview() {
    const resumeAt = playing ? current : undefined;
    const key = action?.key;
    const version = playback.current;
    if (playing) play(undefined);
    return (resume: boolean) => {
      if (resume && resumeAt !== undefined && actionKeyRef.current === key && playback.current === version) play(resumeAt);
    };
  }

  function locateReview(target: number, targetAngle: 0 | 90) {
    pauseAt(Math.max(0, Math.min(max, target - 1)));
    rotate(targetAngle);
    const node = figures.current;
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  function exportSheet() {
    play(undefined);
    run('本机正在渲染 ' + rows * 24 + ' 个视图', async signal => {
      const jpg = await window.characterBoard(src, action, rows, signal, outfit);
      if (!signal.aborted) show('data:image/jpeg;base64,' + jpg, name + ' · ' + label + ' · 360° 总图');
    });
  }

  function generate() {
    run('H3 正在生成动作参考', async signal => {
      const sheet = await generateStudy(study, signal);
      if (signal.aborted) return;
      remember(current => ({ ...current, [key]: sheet }));
      show(imageUrl(sheet), title);
      try {
        localStorage.setItem(key, sheet);
      } catch {
        return '浏览器未能保存参考图记录，请在关闭工作室前下载原图。';
      }
    });
  }

  return <div className="partsPreview">
    <div className="partLine">
      <strong>人物骨模 · {name}</strong>
      <small>{style === 'robe' ? '长袍' : '日常装'}</small>
      {outfit && <button type="button" className="minor" aria-pressed={compare} onClick={() => toggle(!compare)}>
        {compare ? '结束对照' : '对照原装'}
      </button>}
    </div>
    <div className="partFigures" ref={figures}>
      {outfit && compare && <Pose title="原装" action={sample} src={src} frame={current} yaw={angle} />}
      <Pose title={outfit?.name || '原装'} action={sample} src={src} outfit={outfit} frame={current} yaw={angle} />
    </div>
    <div className="partLine partPlay">
      <ActionSelect label="预览动作" options={choices} parts={parts} action={action} change={select} />
      <button type="button" className="minor" disabled={!action} onClick={() => play(playing ? undefined : current >= max ? 0 : current)}>
        <Icon name={playing ? 'pause' : 'play'} />{playing ? '暂停' : '播放'}
      </button>
      {action?.key === 'crouch' && <button type="button" onClick={() => pauseAt(50)}>蹲到最低</button>}
    </div>
    <div className="partPair">
      <label htmlFor={uid + 'time'}>进度 · {(current / FPS).toFixed(2)} / {seconds.toFixed(2)} 秒
        <input id={uid + 'time'} name="pose" type="range" value={current} min={0} max={max || 1} disabled={!max}
          onChange={e => pauseAt(e.target.valueAsNumber)} />
      </label>
      <label htmlFor={uid + 'yaw'}>角度 · {angle}°
        <input id={uid + 'yaw'} name="yaw" type="range" value={angle} min={0} max={360} step={1}
          onChange={e => rotate(e.target.valueAsNumber)} />
      </label>
    </div>
    {shotSeconds !== undefined && action && seconds / action.speed > shotSeconds + .001 &&
      <p className="partWarn">原速预览完整过程。按当前倍速入镜时，超出 {shotSeconds.toFixed(2)} 秒的部分会被截断。</p>}
    <div className="partLine partBoard">
      <label htmlFor={uid + 'rows'}>每 15° 一列
        <select name="rows" id={uid + 'rows'} value={rows} onChange={e => changeRows(Number(e.target.value) as Rows)}>
          {[3, 4, 5].map(n => <option key={n} value={n}>24 列 × {n} 行</option>)}
        </select>
      </label>
      <button type="button" className="minor" onClick={exportSheet}>导出 360° 总图 · 免费</button>
    </div>
    <p>本机按当前服装渲染「{label}」的 {rows} 个姿态。</p>
    <div className="partLine partStudy">
      {previous && <button type="button" className="minor" aria-haspopup="dialog"
        onClick={() => show(imageUrl(previous), title)}>查看上次参考</button>}
      <button type="button" className="minor" disabled={!actions.length} aria-haspopup="dialog" aria-describedby={uid + 'study'}
        onClick={() => { play(undefined); ask(true); }}>
        <Icon name="spark"/>H3 {previous ? '重新生成' : '动作参考'} · 按次计费
      </button>
    </div>
    <p id={uid + 'study'}>{actions.length ? studyNotice : '请先选择预览动作，再生成 H3 动作参考。'}</p>
    {canReview && <MotionReview
      key={reviewKey}
      src={src}
      actionKey={reviewVersion}
      actionLabel={label}
      frames={max + 1}
      fps={30}
      projectId={projectId}
      openRenderer={openReviewRenderer}
      onStartReview={beginReview}
      onLocate={locateReview}
    />}
    {confirming && <ConfirmStudy input={study} confirm={generate} close={() => ask(false)} />}
  </div>;
}
