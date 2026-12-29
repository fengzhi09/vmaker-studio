import { useEffect, useId, useRef, useState } from 'react';
import type { AnimationAsset, ImageAsset, ModelAsset } from '@vmaker/shared';
import {
  DIRECTOR_DEFAULT_SHOT, DIRECTOR_MAX_SECONDS, directorFrames, directorLabels, directorLights, directorMoves,
  DirectorClipSchema, DirectorSuggestSchema, DirectorStillSchema, directorSummary,
  type DirectorFacts, type DirectorShot,
} from '@vmaker/shared/director';
import type { Editor } from './editor';
import { MAX_CHOICES, type Visual } from './generation';
import {
  DirectorQueue, directorCandidate, directorClipRequest, directorFactsText, directorFileName, directorFitSeconds,
  directorKeepAction, directorModelFile, directorPost, directorStale, directorStillRequest, directorSuggestRequest,
  type DirectorClip, type DirectorIdea, type DirectorRecord, type DirectorStill,
} from './ModelDirectorClient';
import { errorText, useNativeDialog } from './projectUtils';
import { Icon } from './ui';
import './ModelDirector.css';

const durations = Array.from({ length: DIRECTOR_MAX_SECONDS * 2 }, (_, i) => (i + 1) / 2);
type Job = '' | 'still' | 'clip' | 'suggest';

/** 三维导演：对素材库里原样导入的 GLB 设置镜头，出静帧或视频，并把结果送进当前镜头的候选。 */
export function ModelDirector({ asset, e, index, record, remember, close }: {
  asset: ModelAsset; e: Editor; index: number; record?: DirectorRecord;
  remember(next: DirectorRecord): void; close(): void;
}) {
  const uid = useId();
  const ref = useNativeDialog(close);
  const [queue] = useState(() => new DirectorQueue());
  const primary = useRef<HTMLButtonElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const src = asset.spec.base?.src;
  const [projectId] = useState(e.project.id);
  const [target] = useState(() => e.project.shots[index]);
  const [shot, setShot] = useState<DirectorShot>(() => ({
    ...DIRECTOR_DEFAULT_SHOT, seconds: directorFitSeconds(target?.frames ?? 0),
  }));
  const [facts, setFacts] = useState<DirectorFacts | undefined>(record?.facts);
  const known = useRef(facts);
  const [position, place] = useState(50);
  const [prompt, describe] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [note, setNote] = useState('');
  const [still, setStill] = useState<{ image: ImageAsset; shot: DirectorShot; at: number }>();
  const [clip, setClip] = useState<{ animation: AnimationAsset; shot: DirectorShot }>();
  const [shown, show] = useState<'still' | 'clip'>('still');
  const [busy, setBusy] = useState<Job>('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const log = useRef({ stills: record?.stills ?? 0, clips: record?.clips ?? 0, added: record?.added ?? 0 });
  const current = useRef(e);
  current.current = e;
  useEffect(() => () => queue.cancel(), [queue]);
  // 原生弹窗打开后把焦点交给主操作，回车即可出图。
  useEffect(() => { primary.current?.focus(); }, []);

  if (!src || !target) return null;
  const locked = busy !== '';
  const at = position / 100;
  const rendering = busy === 'still' || busy === 'clip';
  const expired = directorStale(shown === 'still' ? still : clip, shot, shown === 'still' ? at : undefined);

  function patch(next: Partial<DirectorShot>) {
    setShot(previous => ({ ...previous, ...next }));
  }

  function count(key: 'stills' | 'clips' | 'added', learned?: DirectorFacts) {
    log.current = { ...log.current, [key]: log.current[key] + 1 };
    if (learned) known.current = learned;
    remember({ facts: known.current, ...log.current });
  }

  async function perform(job: Job, work: (signal: AbortSignal) => Promise<void>) {
    const signal = queue.start();
    setBusy(job);
    setError('');
    setStatus('');
    setInvalid(false);
    try {
      await work(signal);
    } catch (err) {
      if (queue.live(signal)) setError(errorText(err));
    } finally {
      queue.finish(signal);
      if (!signal.aborted) setBusy('');
    }
  }

  // 浏览器断开后服务端用同一信号停止渲染，所以取消即停止，不只是不再等待。
  function cancel(message = '已取消本次渲染。') {
    queue.cancel();
    setBusy('');
    setStatus(message);
  }

  function dismiss() {
    if (!busy) ref.current?.close();
    else cancel(busy === 'suggest' ? '已取消生成参数。' : undefined);
  }

  function renderStill() {
    if (!src || locked) return;
    void perform('still', async signal => {
      const request = directorStillRequest(src, shot, at);
      const result = await directorPost<DirectorStill>('still', request, DirectorStillSchema, signal);
      if (!queue.live(signal)) return;
      setFacts(result.facts);
      setShot(previous => directorKeepAction(previous, result.facts));
      setStill({ image: result.image, shot: result.shot, at: request.at });
      show('still');
      setStatus('静帧已出图，可下载或加入候选。');
      count('stills', result.facts);
    });
  }

  function renderClip() {
    if (!src || locked) return;
    void perform('clip', async signal => {
      const result = await directorPost<DirectorClip>('clip', directorClipRequest(src, shot), DirectorClipSchema, signal);
      if (!queue.live(signal)) return;
      setFacts(result.facts);
      setShot(previous => directorKeepAction(previous, result.facts));
      setClip({ animation: result.animation, shot: result.shot });
      show('clip');
      setStatus('视频已出片，共 ' + result.animation.frames + ' 帧，可下载或加入候选。');
      count('clips', result.facts);
    });
  }

  function suggest() {
    if (locked) return;
    const request = directorSuggestRequest(projectId, prompt, (known.current?.animations ?? []).map(item => item.name));
    if (!request) {
      setInvalid(true);
      setError('请用 1–300 字描述想要的镜头，不含控制字符。');
      promptRef.current?.focus();
      return;
    }
    // 只在用户点按钮时发起，结果写回同一份表单。
    void perform('suggest', async signal => {
      const result = await directorPost<DirectorIdea>('suggest', request, DirectorSuggestSchema, signal);
      if (!queue.live(signal)) return;
      setShot(directorKeepAction(result.shot, known.current));
      setNote(result.note);
      setStatus('已按描述更新镜头参数，核对后再出图或出片。');
    });
  }

  function add(visual: Visual) {
    try {
      const now = current.current;
      if (now.project.id !== projectId) throw new Error('项目已改变，请关闭后重新打开三维导演');
      const next = directorCandidate(now.project, target.id, visual);
      const where = next.shots.findIndex(item => item.id === target.id);
      now.commit(next);
      now.toast('已把导演' + (visual.image ? '静帧' : '视频') + '加入第 ' + (where + 1) + ' 镜候选，可撤销');
      setError('');
      setStatus('已加入第 ' + (where + 1) + ' 镜候选，到分镜稿挑选后才会上片。');
      count('added');
    } catch (err) {
      setError(errorText(err));
    }
  }

  return <dialog ref={ref} className="directorDialog" aria-labelledby={uid}
    onCancel={ev => { if (busy) { ev.preventDefault(); dismiss(); } }}>
    <header>
      <h1 id={uid}>三维导演 · {asset.name}</h1>
      <button type="button" className="icon" aria-label="关闭三维导演" onClick={dismiss}><Icon name="close"/></button>
    </header>
    <p className="directorTarget">加入目标：<strong>第 {index + 1} 镜 · {target.draft.title}</strong>
      。结果只进候选，每镜最多 {MAX_CHOICES} 版，上片需在分镜稿挑选。</p>
    {error && <p role="alert">{error}</p>}
    <div className="directorLayout">
      <form aria-labelledby={uid} onSubmit={ev => ev.preventDefault()}>
        <fieldset disabled={locked}>
          <legend>镜头参数</legend>
          <fieldset className="directorGroup">
            <legend>运镜</legend>
            <div className="directorChoices">
              {directorMoves.map(value => <div className="directorChoice" key={value}>
                <input type="radio" id={uid + 'move' + value} name="move" value={value} checked={shot.move === value}
                  onChange={() => patch({ move: value })} />
                <label htmlFor={uid + 'move' + value}>{directorLabels.move[value]}</label>
              </div>)}
            </div>
          </fieldset>
          <fieldset className="directorGroup">
            <legend>灯光</legend>
            <div className="directorChoices">
              {directorLights.map(value => <div className="directorChoice" key={value}>
                <input type="radio" id={uid + 'light' + value} name="light" value={value} checked={shot.light === value}
                  onChange={() => patch({ light: value })} />
                <label htmlFor={uid + 'light' + value}>{directorLabels.light[value]}</label>
              </div>)}
            </div>
          </fieldset>
          <div className="directorRange">
            <label htmlFor={uid + 'angle'}>方位角</label>
            <output htmlFor={uid + 'angle'}>{Math.round(shot.angle)}°</output>
            <input id={uid + 'angle'} name="angle" type="range" min={-180} max={180} step={1} value={shot.angle}
              onChange={ev => patch({ angle: ev.target.valueAsNumber })} />
          </div>
          <div className="directorRange">
            <label htmlFor={uid + 'tilt'}>俯仰角</label>
            <output htmlFor={uid + 'tilt'}>{Math.round(shot.tilt)}°</output>
            <input id={uid + 'tilt'} name="tilt" type="range" min={-10} max={60} step={1} value={shot.tilt}
              onChange={ev => patch({ tilt: ev.target.valueAsNumber })} />
          </div>
          <div className="directorField">
            <label htmlFor={uid + 'seconds'}>时长</label>
            <select id={uid + 'seconds'} name="seconds" value={String(shot.seconds)}
              onChange={ev => patch({ seconds: Number(ev.target.value) })}>
              {durations.map(seconds => <option key={seconds} value={String(seconds)}>{seconds} 秒</option>)}
            </select>
          </div>
          <div className="directorField">
            <label htmlFor={uid + 'action'}>动作</label>
            <select id={uid + 'action'} name="action" value={shot.action ?? ''} disabled={!facts}
              onChange={ev => patch({ action: ev.target.value || undefined })}>
              <option value="">静止</option>
              {facts?.animations.map(item => <option key={item.name} value={item.name}>
                {item.name} · {Math.round(item.seconds * 10) / 10} 秒</option>)}
            </select>
            <small>{facts ? directorFactsText(facts) : '首次出图后读取模型的动作清单。'}</small>
          </div>
        </fieldset>
        <fieldset className="directorGroup" disabled={locked}>
          <legend>用描述生成参数</legend>
          <label htmlFor={uid + 'prompt'}>描述想要的镜头（最多 300 字）</label>
          <textarea id={uid + 'prompt'} ref={promptRef} name="prompt" rows={3} maxLength={300} value={prompt}
            aria-invalid={invalid || undefined} aria-describedby={uid + 'smart'}
            placeholder="例如，绕着模型慢慢环视，暖色侧光，三秒"
            onChange={ev => { describe(ev.target.value); setInvalid(false); }} />
          <div className="directorActions">
            <button type="button" disabled={!prompt.trim()} onClick={suggest}>
              <Icon name="spark"/>生成镜头参数
            </button>
          </div>
          <small id={uid + 'smart'}>只在你点击时调用本机已配置的模型，把描述换成上面的运镜、灯光、时长和角度，不会自动触发。
            先出一次静帧，描述里的动作才会生效。</small>
          {note && <p role="status">模型说明：{note}</p>}
        </fieldset>
      </form>
      <div className="directorStage">
        <div className={'directorFrame' + (shown === 'still' && !still ? ' empty' : '')} aria-busy={rendering || undefined}>
          {shown === 'still' ? (still
            ? <img src={'/media/' + still.image.id + '.jpg'} alt={asset.name + ' 的导演静帧：' + directorSummary(still.shot)} />
            : <span>尚未出图。设好镜头后点「预览静帧」。</span>)
            : clip && <video src={'/media/' + clip.animation.id + '.mp4'} controls muted playsInline preload="metadata"
              aria-label={asset.name + ' 的导演视频：' + directorSummary(clip.shot)} />}
          {expired && <span className="directorBadge">参数已修改，预览已过期</span>}
          {rendering && <div className="directorRendering">
            <span>{busy === 'still' ? '正在渲染静帧…' : '正在渲染视频，共 ' + directorFrames(shot) + ' 帧…'}</span>
            <progress aria-label="导演渲染进度" />
            <small>首次渲染需要启动渲染引擎，请稍候。</small>
          </div>}
        </div>
        {shown === 'still' && <div className="directorRange">
          <label htmlFor={uid + 'at'}>取帧位置</label>
          <output htmlFor={uid + 'at'}>{position}%</output>
          <input id={uid + 'at'} name="at" type="range" min={0} max={100} step={1} value={position} disabled={locked}
            onChange={ev => place(ev.target.valueAsNumber)} />
        </div>}
        <div className="directorActions">
          <button type="button" className="primary" ref={primary} disabled={locked} onClick={renderStill}>预览静帧</button>
          <button type="button" className="minor" disabled={locked} onClick={renderClip}>出片</button>
          {still && clip && <span className="directorTabs" role="group" aria-label="预览内容">
            <button type="button" aria-pressed={shown === 'still'} disabled={locked} onClick={() => show('still')}>静帧</button>
            <button type="button" aria-pressed={shown === 'clip'} disabled={locked} onClick={() => show('clip')}>视频</button>
          </span>}
        </div>
        <p role="status">{status}</p>
        <ul className="directorResults">
          {still && <li>
            <strong>静帧</strong>
            <span>{directorSummary(still.shot)} · 取帧 {Math.round(still.at * 100)}%</span>
            <div className="directorActions">
              <a className="minor" href={'/media/' + still.image.id + '.jpg'}
                download={directorFileName(asset.name, still.shot, 'jpg')}>下载图片</a>
              <button type="button" disabled={locked} onClick={() => add({ image: still.image })}>加入候选 · 静帧</button>
            </div>
          </li>}
          {clip && <li>
            <strong>视频</strong>
            <span>{directorSummary(clip.shot)} · {clip.animation.frames} 帧</span>
            <div className="directorActions">
              <a className="minor" href={'/media/' + clip.animation.id + '.mp4'}
                download={directorFileName(asset.name, clip.shot, 'mp4')}>下载视频</a>
              <button type="button" disabled={locked} onClick={() => add({ animation: clip.animation })}>加入候选 · 视频</button>
            </div>
          </li>}
        </ul>
      </div>
    </div>
    <footer>
      <a className="minor" href={'/models/' + src + '.glb'} download={directorModelFile(asset.name)}>下载模型</a>
      <button type="button" onClick={dismiss}>{busy ? busy === 'suggest' ? '取消生成' : '取消渲染' : '关闭'}</button>
    </footer>
  </dialog>;
}
