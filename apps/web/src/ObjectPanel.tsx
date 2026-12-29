import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { addedObjectLabels, type AddedKind, type ObjectChange, type SceneItem, type ScenePreview } from '@vmaker/shared';
import type { Editor } from './editor';
import { errorText } from './projectUtils';
import { Icon } from './ui';
import { ObjectSurface } from './ObjectSurface';
import { ObjectPicker, bindNames } from './ObjectPicker';
import { ObjectActions } from './ObjectActions';
import { ObjectTabs, type ObjectScope } from './ObjectTabs';
import { objectName } from './sceneObjects';
import { hitObjects, localOperations, sourceFrame, unproject, type Marquee, type Operation } from './objectEdits';
import {
  previewChanges, previewFrame, renderChanges, sceneTargets, suggestObjects, type Batch, type Target,
} from './objectBatch';
import './ObjectPanel.css';

export type SegmentSelection = {
  ids: Set<string>;
  toggle: (index: number, range: boolean) => void;
};
type Props = {
  e: Editor;
  current: number;
  local: number;
  stage: RefObject<HTMLDivElement | null>;
  marquee?: Marquee;
  fallback?: () => void;
  scope: SegmentSelection;
  all: (all: boolean) => void;
  close: () => void;
  command: string;
  compose: (text: string) => void;
};

function ObjectTools({ selection, preview, run, pending }: {
  selection: string[];
  preview: ScenePreview;
  run: (ops: Operation[]) => void;
  pending: (value: boolean) => void;
}) {
  const chosen = preview.objects.filter(item => selection.includes(item.id));
  const first = chosen[0];
  if (!first) return null;
  const current = preview.edits.find(o => o.id === first.id);
  const single = chosen.length === 1;
  const ids = chosen.map(item => item.id);
  const hidden = ids.every(id => preview.edits.find(c => c.id === id)?.hidden);
  const added = chosen.every(item => Object.hasOwn(addedObjectLabels, item.kind));
  const attachment = first.kind === 'actor' || first.kind === 'ribbon';
  const destinations = preview.objects.filter(o => o.kind === 'bike' || (first.kind === 'ribbon' && o.kind === 'actor'));
  const fieldNames = { x: '左右 X', y: '上下 Y', z: '前后 Z', scale: '比例 %' };
  return <div className="objectProperties">
    <div className="objectRow">
      <strong title={chosen.map(objectName).join('、')}>{single ? objectName(first) : '已选 ' + ids.length + ' 个对象'}</strong>
      {added && <button type="button" className="removeAdded" onClick={() => run([{ ids, action: { remove: true } }])}>移除</button>}
      <button type="button" onClick={() => run([{ ids, action: { set: { hidden: !hidden } } }])}>{hidden ? '显示' : '隐藏'}</button>
      <button type="button" onClick={() => run([{ ids, action: { reset: true } }])}>重置</button>
    </div>
    <ObjectActions key={JSON.stringify(chosen.map(o => [o.id, preview.edits.find(c => c.id === o.id)?.action]))}
      items={chosen} edits={preview.edits} pending={pending} preview={action => run([{ ids, action: { set: { action } } }])} />
    {single && attachment && <div className="objectBindings">
      {destinations.map(item => {
        const options = first.kind === 'actor' ? ['ride', 'push'] as const : item.kind === 'actor' ? ['neck'] as const : ['handle'] as const;
        return options.map(bind => <button key={item.id + bind} type="button"
          aria-pressed={current?.bind === bind && current.target === item.id}
          onClick={() => run([{ ids, action: { set: { bind, target: item.id } } }])}>
          {bindNames[bind]}{destinations.filter(o => o.kind === item.kind).length > 1 && ' · ' + item.label + ' ' + item.id.split(':')[1]}
        </button>);
      })}
      {current?.bind && <button type="button" onClick={() => run([{ ids, action: { set: { bind: 'free' } } }])}>解除绑定</button>}
    </div>}
    {single && <details className="sceneTransform"><summary>位置与缩放</summary>
    <form aria-label="位置与缩放" key={JSON.stringify(current) + first.id} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const set: Partial<ObjectChange> = {};
      for (const field of Object.keys(fieldNames) as Array<keyof typeof fieldNames>) {
        const value = Number(data.get(field)) / (field === 'scale' ? 100 : 1);
        if (value !== (current?.[field] ?? (field === 'scale' ? 1 : 0))) set[field] = value;
      }
      run([{ ids, action: { set } }]);
    }}>
      <div className="objectFields">
        {(['x', 'y', 'z', 'scale'] as const).map(field => {
          const scale = field === 'scale';
          return <label key={field} htmlFor={'scene-' + field}>{fieldNames[field]}
            <input id={'scene-' + field} type="number" required name={field} min={scale ? 25 : -12}
              max={scale ? 300 : 12} step="any" defaultValue={scale ? Number(((current?.scale ?? 1) * 100).toFixed(3)) : current?.[field] ?? 0} />
          </label>;
        })}
      </div>
      <div className="objectRow"><small>位移单位为米</small><button type="submit" className="minor">预览属性</button></div>
    </form></details>}
  </div>;
}

function moments(target: Target) {
  const { shot, frame } = target;
  const points = new Map<number, string>();
  for (const percent of [0, 25, 50, 75, 100]) {
    const at = sourceFrame(shot, Math.round((shot.frames - 1) * percent / 100));
    points.set(at, percent === 0 ? '片头' : percent === 100 ? '片尾' : percent + '%');
  }
  if (!points.has(frame)) points.set(frame, '当前帧');
  return Array.from(points);
}

function visibleObjects(preview: ScenePreview) {
  const hidden = new Set(preview.edits.filter(edit => edit.hidden).map(edit => edit.id));
  return preview.objects.filter(item => item.bounds && !hidden.has(item.id));
}

export function ObjectPanel({ e, stage, marquee, fallback, current, local, scope, all, close, command, compose }: Props) {
  const targets = sceneTargets(e.project, current, local, scope.ids);
  const [source, setSource] = useState<ScenePreview | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [selection, select] = useState<string[]>([]);
  const [range, setRange] = useState<ObjectScope>(marquee ? 'box' : 'page');
  const [box, setBox] = useState(() => marquee && unproject(marquee, e.project.shots[current], local));
  const [batch, plan] = useState<Batch | null>(null);
  const [row, show] = useState(0);
  const [busy, progress] = useState('读取三维对象…');
  const [error, warn] = useState('');
  const [sourceTime, seek] = useState<number>();
  const [pendingAction, setPendingAction] = useState(false);
  const [confirm, requestAI] = useState(false);
  const [version, load] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const currentProject = useRef(e.project);
  currentProject.current = e.project;
  if (sourceTime !== undefined && targets[0]) targets[0].frame = sourceTime;
  const view = batch?.rows[row]?.preview ?? source;
  const position = batch?.rows[row]?.target ?? targets[0];
  const shown = view ? visibleObjects(view) : [];
  const byId = new Map(shown.map(item => [item.id, item]));
  const listed = range === 'page' ? shown : box ? hitObjects(shown, ...box, false).map(id => byId.get(id)!) : [];
  function resetBox() {
    setRange('page');
    setBox(undefined);
  }
  function keepSelection(objects: SceneItem[]) {
    const labels = new Map(view?.objects.map(o => [o.id, o.label]));
    select(selection.filter(id => objects.some(o => o.id === id && o.label === labels.get(id))));
  }

  const stop = () => {
    controller.current?.abort();
    controller.current = null;
    progress('');
  };

  async function perform(label: string, job: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task;
    progress(label);
    warn('');
    requestAI(false);
    try { await job(task.signal); }
    catch (err) {
      if (!task.signal.aborted) {
        if (!view && err instanceof Error && 'code' in err && err.code === 'SCENE_UNAVAILABLE') {
          if (fallback) fallback();
          else setUnavailable(true);
        }
        else warn(errorText(err));
      }
    }
    finally { if (task === controller.current) { controller.current = null; progress(''); } }
  }

  useEffect(() => {
    if (!targets.length) return;
    const timer = setTimeout(() => {
      void perform('读取三维对象…', async signal => {
        const preview = await previewFrame(targets[0], signal);
        if (signal.aborted) return;
        setSource(preview);
        if (box) select(hitObjects(visibleObjects(preview), ...box, false));
      });
    }, 130);
    return () => {
      clearTimeout(timer);
      controller.current?.abort();
      controller.current = null;
    };
  }, [version]);

  const scopeKey = targets.map(t => t.shot.id + t.shot.placed.animation?.id).join('/');
  const lastScope = useRef(scopeKey);
  useEffect(() => {
    if (lastScope.current === scopeKey) return;
    lastScope.current = scopeKey;
    if (source) {
      stop();
      keepSelection(source.objects);
    }
    warn(''); requestAI(false); plan(null); show(0);
  }, [scopeKey, source]);
  useEffect(() => {
    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented && !document.querySelector('dialog[open]')) {
        if (busy) stop();
        else if (batch) { plan(null); show(0); warn(''); select([]); resetBox(); }
        else close();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  function choose(ids: string[], additive: boolean) {
    if (busy) return;
    requestAI(false);
    if (!additive) select(ids);
    else select(old => [...old.filter(id => !ids.includes(id)), ...ids.filter(id => !old.includes(id))]);
  }

  function preview(operations?: Operation[] | AddedKind, ai = false) {
    void perform(ai ? '理解编辑要求…' : '准备预览…', async signal => {
      const ops = operations ?? (ai && view
        ? await suggestObjects(e.project.id, command, view.objects, selection, signal)
        : localOperations(command, selection));
      const next = await previewChanges(targets, source, batch, ops, selection, signal, progress, view?.objects);
      if (signal.aborted) return;
      const index = Math.max(0, next.rows.findIndex(r => r.target.shot.id === position.shot.id));
      await showPreview(next, index, signal);
      if (signal.aborted) return;
      if (next.addedId) select([next.addedId]);
      else if (!operations) { compose(''); select([]); }
      else keepSelection(next.rows[index].objects);
    });
  }
  async function showPreview(next: Batch, index: number, signal: AbortSignal) {
    const entry = next.rows[index];
    const image = entry.preview ?? await previewFrame(entry.target, signal, entry.edits);
    if (signal.aborted) return;
    if (position.shot.id !== entry.target.shot.id || position.frame !== entry.target.frame) resetBox();
    const rows = [...next.rows];
    rows[index] = { ...entry, objects: image.objects, preview: image };
    plan({ ...next, rows });
    show(index);
  }
  function previewTime(frame: number) {
    void perform('读取预览帧…', async signal => {
      const target = { ...position, frame };
      const image = await previewFrame(target, signal, view?.edits);
      if (signal.aborted) return;
      if (batch) {
        const rows = [...batch.rows];
        rows[row] = { ...rows[row], target, preview: image, objects: image.objects };
        plan({ ...batch, rows });
      } else {
        seek(frame);
        setSource(image);
      }
      resetBox();
      select([]);
    });
  }
  function apply() {
    if (!batch) return;
    void perform('准备渲染…', async signal => {
      const result = await renderChanges(e.project, batch, signal, progress);
      if (signal.aborted) return;
      if (currentProject.current !== e.project) throw new Error('工程已变化，未替换素材。请重新预览。');
      e.commit(result);
      e.toast('已更新 ' + batch.rows.length + ' 段画面，可撤销。保存后保留修改。');
      close();
    });
  }

  const caption = position ? '第 ' + (position.index + 1) + ' 镜 · ' + (batch ? '修改预览' : '源画面') + ' · 帧 ' + (position.frame + 1) : '';
  if (unavailable) return <p className="modelHint">本镜头没有可读取的对象。可在分镜稿中点击「编辑建模」添加物体。</p>;
  return <section className="objectPanel" aria-label="对象编辑">
    {stage.current && view && createPortal(
      <ObjectSurface preview={{ ...view, objects: shown }} selection={selection} choose={choose} label={caption} locked={!!busy}
        onBox={(start, end) => { setBox([start, end]); setRange('box'); }} />, stage.current)}
    <div className="objectHeading">
      <h2>对象编辑</h2><span className="count">{targets.length} 段</span>
      {view && <small>第 {position.index + 1} 镜 · {listed.length} 个对象</small>}
      <button type="button" className="icon" aria-label="退出对象编辑" onClick={close}><Icon name="close" /></button>
    </div>
    <div className="objectBody">
      {!batch && <div className="objectRow sceneScope">
        <button type="button" disabled={targets.length === 1} onClick={() => all(false)}>仅当前镜头</button>
        <button type="button" onClick={() => all(true)}>全部动画片段</button>
      </div>}
      {view && <>
        <fieldset disabled={!!busy} className="sceneObjects">
          <legend className="sceneAccessible">第 {position.index + 1} 镜 · {listed.length} 个对象</legend>
          <ObjectTabs scope={range} select={setRange} empty={!listed.length}>
            {listed.length ? <ObjectPicker preview={{ ...view, objects: listed }} selection={selection} choose={choose} ranked={range === 'box'} />
              : <p>{range === 'box' && !box ? '在预览中拖框选取对象。' : '没有可见对象。'}</p>}
          </ObjectTabs>
          <div className="scenePickerRow">
            <label>预览
              <select id="sceneMoment" aria-label="预览时间" value={position.frame} onChange={event => previewTime(Number(event.target.value))}>
                {moments(position).map(([frame, label]) => <option key={frame} value={frame}>{label}</option>)}
              </select>
            </label>
            <select id="sceneAdd" aria-label="添加对象" value="" onChange={event => preview(event.target.value as AddedKind)}>
              <option value="" disabled>＋ 添加对象</option>
              {Object.entries(addedObjectLabels).map(([kind, label]) => <option value={kind} key={kind}
                disabled={view.objects.filter(o => o.kind === kind).length >= 4}>{label}</option>)}
            </select>
          </div>
          {!selection.length && <p className="sceneHint">点选或框选对象。Ctrl / ⌘ 多选片段，Shift 连选。</p>}
          <ObjectTools preview={view} selection={selection} pending={setPendingAction} run={ops => preview(ops)} />
        </fieldset>
      </>}
      {!view && !busy && <button type="button" className="minor" onClick={() => load(n => n + 1)}>重新读取</button>}
    </div>
    <div className="sceneComposer">
      {batch && <div className="sceneReview">
        <div className="objectRow">
          <strong>待应用 {batch.rows.length} 段</strong>
          <button disabled={!!busy} type="button" onClick={() => { plan(null); show(0); warn(''); select([]); resetBox(); }}>放弃预览</button>
        </div>
        {batch.rows.length > 1 && <div className="sceneReviewList">
          {batch.rows.map(({ target }, i) => <button type="button" key={target.shot.id} aria-pressed={i === row}
            disabled={!!busy} onClick={() => void perform('读取修改预览…', async signal => {
              await showPreview(batch, i, signal);
              select([]);
            })}>{target.index + 1} 镜</button>)}
        </div>}
        {batch.notes.length > 0 && <details><summary>{batch.notes.length} 段有操作未生效</summary>
          {batch.notes.map(note => <p key={note}>{note}</p>)}
        </details>}
      </div>}
      {error && <p role="alert">{error}</p>}
      {busy ? <div className="objectRow"><span role="status">{busy}</span>
        <button type="button" className="minor" onClick={stop}>取消</button>
      </div> : <>
        <label htmlFor="sceneCommand" className={selection.length > 0 ? 'sceneAccessible' : undefined}>用一句话修改所选片段</label>
        <textarea id="sceneCommand" rows={2} maxLength={500} value={command}
          placeholder="输入指令，如去掉包子，让人物骑车"
          onChange={ev => { compose(ev.target.value); requestAI(false); }}
          onKeyDown={ev => {
            if (ev.key === 'Enter' && !ev.nativeEvent.isComposing && (ev.ctrlKey || ev.metaKey) && command.trim()) {
              ev.preventDefault(); preview();
            }
          }} />
        {confirm ? <>
          <p>将指令、当前镜头的对象和选择发给已绑定的 AI 助手，可能计费。结果先预览。</p>
          <div className="objectRow">
            <button type="button" onClick={() => requestAI(false)}>取消</button>
            <button type="button" className="minor" onClick={() => preview(undefined, true)}>确认发送</button>
          </div>
        </> : <div className="sceneActions">
          <button type="button" disabled={!view || !command.trim()} onClick={() => requestAI(true)}>AI 理解</button>
          <button type="button" id="scenePreview" className={batch ? 'minor' : 'primary'} disabled={!command.trim()}
            onClick={() => preview()}>本地预览</button>
          {batch && (pendingAction
            ? <button type="submit" form="sceneMotion" className="primary">先预览动作</button>
            : <button type="button" id="sceneApply" className="primary" onClick={apply}>应用 {batch.rows.length} 段</button>)}
        </div>}
      </>}
    </div>
  </section>;
}
