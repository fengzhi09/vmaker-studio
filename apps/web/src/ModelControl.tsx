import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { locate, MAX_MODELS_PER_SHOT, type LiveAnimation, type ModelAsset, type ModelClip, type Pose, type Shot, type Vec3 } from '@vmaker/shared';
import { errorText } from './projectUtils';
import type { Editor } from './editor';
import { newModelClip, patchModel, withModels, type SelectionBox } from './modelClips';
import { highlightParts, modelHits, partMap, rankWholeObjects, useModelPixels } from './modelPicking';
import { ModelLibrary } from './ModelLibrary';
import { NumberField } from './MotionTools';
import { Handle } from './MotionControl';
import { DeleteSource } from './DeleteSource';
import { ModelMatches } from './ModelMatches';
import { ModelActionFields } from './ModelActionFields';
import { ObjectTabs, type ObjectScope } from './ObjectTabs';
import { branchPath, hitKey, modelTree, removeBranch, type ModelBranch } from './modelTree';

type Selection = {
  shot: string; src?: string; live?: LiveAnimation; local: number; scope: ObjectScope;
  rows?: string[]; current?: string; origin?: string; expanded?: boolean;
};

function ModelProperties({ model, patch }: {
  model: ModelClip; patch(value: Partial<ModelClip>): void;
}) {
  return <>
    <fieldset><legend>位置与大小</legend>
      <div className="motionRow">
        <NumberField label="水平 %" value={model.x} min={0} max={100} decimal onSet={x => patch({ x })} />
        <NumberField label="垂直 %" value={model.y} min={0} max={100} decimal onSet={y => patch({ y })} />
        <NumberField label="缩放 %" value={model.scale} min={5} max={300} decimal onSet={scale => patch({ scale })} />
      </div>
    </fieldset>
    <fieldset><legend>旋转 · 度</legend>
      <div className="motionRow">
        {['X', 'Y', 'Z'].map((label, i) =>
          <NumberField key={label} label={label} value={model.rotation[i]} min={-360} max={360} onSet={n => {
            const rotation: Vec3 = [...model.rotation]; rotation[i] = n; patch({ rotation });
          }} />)}
      </div>
      <NumberField label="Y 轴自转（度 / 秒）" value={model.spin} min={-360} max={360} onSet={spin => patch({ spin })} />
    </fieldset>
  </>;
}

export function useModelControl(e: Editor, shot: Shot, local: number, canvas: RefObject<HTMLCanvasElement>,
  browsing: boolean, box: SelectionBox | undefined, playAction: (model: ModelClip) => void) {
  const [selection, setSelection] = useState<Selection>();
  const [task, setTask] = useState<'edit' | 'remove'>();
  const [moving, move] = useState<{ model: ModelClip; pose: Pose }>();
  const overlay = useRef<HTMLCanvasElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState<{ shot: Shot; local: number; failed: boolean }>();
  const src = shot.placed.animation?.id;
  const live = shot.placed.animation?.live;
  const source = useModelPixels(shot, local, browsing, e.playing);
  const atlas = source?.atlas;
  const items = shot.models3d ?? [];
  const pending = !!src && !e.playing && (!live || browsing) && (!source || (!!source.meta && !atlas));
  const visible = browsing && (!!live || !!atlas || items.length > 0);
  const ready = rendered?.shot === shot && rendered.local === local;
  const map = useMemo(() => atlas && visible && ready && !rendered.failed && canvas.current
    ? partMap(atlas, shot, local, canvas.current) : undefined, [atlas, shot, local, visible, ready, rendered, canvas]);
  const tree = useMemo(() => modelTree(shot, atlas), [shot, atlas, rendered]);
  // 原场景拾取图只属于一帧。独立模型有实例编号，换帧、隐藏、重绘和保存后仍能定位与删除。
  const current = selection?.shot === shot.id ? selection : undefined;
  const selected = current?.current ? tree.get(current.current) : undefined;
  const retained = selected?.clipId && items.some(item => item.id === selected.clipId) ? selected : undefined;
  const picked = retained || (visible && current?.local === local && current.src === src && current.live === live)
    ? current : undefined;
  const scope = picked && picked.local !== local ? 'page' : picked?.scope ?? (box ? 'box' : 'page');
  const hits = useMemo(() => {
    const area = scope === 'box' ? box : { x: 0, y: 0, w: 100, h: 100 };
    if (!visible || pending || !ready || rendered.failed || !canvas.current || !area) return [];
    const rawHits = modelHits(window.rankModels(canvas.current, area, map), shot, local, atlas?.parts);
    return rankWholeObjects(rawHits, tree, scope === 'box');
  }, [visible, pending, ready, rendered, canvas, scope, box, map, shot, local, atlas, tree]);
  const nested = picked?.origin && (retained || hits.includes(picked.origin)) ? picked.rows : undefined;
  const rows = (nested ?? hits).map(key => tree.get(key)).filter((row): row is ModelBranch => !!row);
  const branch = retained ?? rows.find(row => row.key === picked?.current) ?? (scope === 'box' ? rows[0] : undefined);
  const model = items.find(item => item.id === branch?.clipId);
  const asset = model?.asset ?? atlas?.asset;
  const active = visible && model && !model.hidden && model.start <= local && model.end > local;
  const position = active && moving?.model === model ? moving?.pose : undefined;
  const preview = useMemo(() => position && model ? {
    ...shot, models3d: shot.models3d!.map(item => item === model ? { ...model, ...position } : item),
  } : shot, [shot, position, model]);
  const clear = () => { setSelection(undefined); move(undefined); setTask(undefined); };
  const context = { shot: shot.id, src, live, local, scope };
  useEffect(() => {
    if (selection && !current) clear();
    if (scope === 'box' && branch?.clipId && !picked?.current) setSelection({ ...context, current: branch.key });
    if (!visible || !branch) setTask(undefined);
  }, [selection, current, picked, scope, visible, branch]);
  const redraw = () => {
    const target = overlay.current;
    if (!target || !canvas.current) return;
    if (active && ready && !rendered.failed) window.outlineModels(canvas.current, target, [model.id], branch?.part);
    else if (branch && map && !model) {
      highlightParts(target, map, branch.sourceIds);
      window.maskSourceHighlights(canvas.current, target);
    } else target.getContext('2d')?.clearRect(0, 0, target.width, target.height);
  };
  useEffect(redraw, [branch, map, active, ready, rendered]);
  const patch = (value: Partial<ModelClip>) => {
    if (!model) return;
    try {
      e.setPlaying(false);
      e.commit(patchModel(e.project, shot, model.id, value));
    }
    catch (err) { e.toast(errorText(err)); }
  };
  function addCharacter(asset: ModelAsset) {
    try {
      const clip = newModelClip(shot, asset);
      e.setPlaying(false);
      e.commit(withModels(e.project, shot, [...items, clip]));
      setSelection({ ...context, scope: 'page', current: hitKey(clip.id), expanded: false });
      requestAnimationFrame(() => panelRef.current?.scrollTo({ top: 0 }));
      e.toast('已添加「' + asset.name + '」到本镜，可拖动位置或随时隐藏、删除。');
    } catch (err) { e.toast(errorText(err)); }
  }
  function removeClip(clip: ModelClip) {
    try {
      const name = clip.label || clip.asset.name;
      e.setPlaying(false);
      e.commit(withModels(e.project, shot, items.filter(item => item.id !== clip.id)));
      e.toast('已从本镜删除「' + name + '」，可撤销。');
      if (branch?.clipId === clip.id) clear();
    } catch (err) { e.toast(errorText(err)); }
  }
  function toggleHidden(clip: ModelClip) {
    try {
      e.setPlaying(false);
      e.commit(patchModel(e.project, shot, clip.id, { hidden: !clip.hidden }));
    } catch (err) { e.toast(errorText(err)); }
  }
  function resetClip(clip: ModelClip) {
    try {
      e.setPlaying(false);
      e.commit(patchModel(e.project, shot, clip.id, { x: 50, y: 50, scale: 100, rotation: [0, 0, 0], spin: 0 }));
      e.toast('已重置「' + (clip.label || clip.asset.name) + '」的位置与旋转。');
    } catch (err) { e.toast(errorText(err)); }
  }
  function switchScope(next: ObjectScope) {
    if (next !== scope) setSelection({ ...context, scope: next, current: picked?.origin ?? branch?.key });
  }
  function browse(rows?: string[], nextCurrent?: string) {
    const origin = picked?.origin ?? branch?.key;
    setSelection({ ...context, rows, current: nextCurrent ?? (rows ? rows[0] : origin), origin: rows ? origin : undefined, expanded: false });
  }
  function jumpToBranch(targetKey: string) {
    const target = tree.get(targetKey);
    if (!target) return;
    if (hits.includes(targetKey)) {
      setSelection({ ...context, rows: undefined, origin: undefined, current: targetKey, expanded: false });
    } else if (target.parent && tree.get(target.parent)?.children.includes(targetKey)) {
      const siblings = tree.get(target.parent)!.children;
      browse(siblings, targetKey);
    } else {
      browse([targetKey], targetKey);
    }
  }
  function remove() {
    if (!branch) return;
    if (!branch.clipId) { setTask('remove'); return; }
    try {
      e.commit(removeBranch(e.project, shot, branch));
      e.toast('已从本镜删除「' + branch.name + '」，可撤销。');
      clear();
    } catch (err) { e.toast(errorText(err)); }
  }
  useEffect(() => {
    if (!branch || task) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || document.querySelector('dialog[open]')) return;
      if (ev.key === 'Escape') {
        if (picked?.expanded) setSelection({ ...picked, expanded: false });
        else if (nested) browse();
        else setSelection({ ...context, scope: 'page' });
        return;
      }
      if ((ev.key === 'Delete' || ev.key === 'Backspace') && model) {
        const target = ev.target instanceof Element ? ev.target : document.activeElement;
        if (target?.closest('input, textarea, select, [contenteditable]')) return;
        ev.preventDefault();
        removeClip(model);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picked, task, branch, nested, model, items]);
  function emptyMessage() {
    if (source?.error) return source.error;
    if (pending || !ready) return '正在读取镜头对象…';
    if (rendered.failed) return '当前帧未能绘制，无法读取对象。';
    if (scope === 'page') return '当前帧没有可见对象。';
    return box ? '选框内没有可见对象。' : '在预览中点选物体或拖框。';
  }
  const selectedTitle = model ? (model.label || model.asset.name) : (branch?.name ?? asset?.name ?? '原建模');
  const ancestors = useMemo(() => branchPath(tree, branch?.key), [tree, branch?.key]);
  const deleteLabel = !branch?.parent ? '删除整场景' : branch.children.length > 0 ? '删除整体' : '删除部件';
  const panel = (visible || (e.playing && retained)) && <div id="motionPanel" ref={panelRef}>
    {branch && <div className="selectedModelCard">
      <div className="selectedModelHead">
        <div className="selectedModel" title={selectedTitle}>
          已选 · {selectedTitle}
          {!model && branch.children.length > 0 && <em className="selectedModelCount">{branch.children.length} 部件</em>}
        </div>
        <div className="selectedModelActions">
          {model ? <>
            <button type="button" onClick={() => toggleHidden(model)}>{model.hidden ? '显示' : '隐藏'}</button>
            <button type="button" onClick={() => resetClip(model)}>重置</button>
            <button type="button" className="danger" onClick={() => removeClip(model)}>删除</button>
          </> : asset ? (
            <button type="button" className="danger" aria-haspopup="dialog" onClick={remove}>{deleteLabel}</button>
          ) : null}
        </div>
      </div>
      {ancestors.length > 1 && (
        <nav className="modelBreadcrumb" aria-label="模型层级路径">
          {ancestors.map((node, i) => (
            <span key={node.key} className="modelCrumbItem">
              {i > 0 && <span className="modelCrumbSep" aria-hidden="true">›</span>}
              {i < ancestors.length - 1 ? (
                <button type="button" className="modelCrumbBtn" onClick={() => jumpToBranch(node.key)}>{node.name}</button>
              ) : (
                <strong className="modelCrumbCurrent">{node.name}</strong>
              )}
            </span>
          ))}
        </nav>
      )}
      {model?.hidden && <p className="modelStateNote">此模型当前已隐藏，点击「显示」恢复可见，或点击「删除」移出本镜。</p>}
      {model && !model.hidden && (local < model.start || local >= model.end) && (
        <p className="modelStateNote">当前帧不在该模型显示区间（第 {model.start + 1}–{model.end} 帧）。</p>
      )}
      {model && <ModelActionFields key={model.id} model={model} playing={e.playing} failed={ready && rendered.failed}
        projectId={e.project.id} patch={patch} preview={() => e.playing ? e.setPlaying(false) : playAction(model)} />}
    </div>}
    {visible && <>
    {items.length > 0 && <section className="addedModels" aria-label="本镜已添加人物与模型">
      <div className="addedModelsHead">
        <span>本镜已添加</span>
        <span>{items.length} / {MAX_MODELS_PER_SHOT}</span>
      </div>
      <ul className="addedModelsList" role="list">
        {items.map((item) => {
          const itemName = item.label || item.asset.name;
          const isSelected = item.id === model?.id;
          const outOfRange = !item.hidden && (local < item.start || local >= item.end);
          return <li key={item.id} className={isSelected ? 'addedModelRow active' : 'addedModelRow'}>
            <button type="button" className="addedModelPick" aria-pressed={isSelected}
              onClick={() => {
                setSelection({ ...context, scope: 'page', current: hitKey(item.id), expanded: false });
                requestAnimationFrame(() => panelRef.current?.scrollTo({ top: 0 }));
              }}>
              <span className="addedModelName" title={itemName}>{itemName}</span>
              {item.hidden && <em className="addedModelTag">已隐藏</em>}
              {outOfRange && <em className="addedModelTag">帧外</em>}
            </button>
            <button type="button" className="addedModelBtn" aria-label={(item.hidden ? '显示 ' : '隐藏 ') + itemName}
              onClick={() => toggleHidden(item)}>{item.hidden ? '显示' : '隐藏'}</button>
            <button type="button" className="addedModelBtn danger" aria-label={'删除 ' + itemName}
              onClick={() => removeClip(item)}>删除</button>
          </li>;
        })}
      </ul>
    </section>}
    <ObjectTabs scope={scope} select={switchScope} empty={!rows.length}>
      {rows.length ? <ModelMatches tree={tree} scope={scope} rows={rows} current={branch} expanded={!!picked?.expanded} canEdit={!!asset}
        back={nested ? () => browse() : undefined}
        toggle={row => setSelection({ ...picked, ...context, current: row.key, expanded: !picked?.expanded || row.key !== branch?.key })}
        parent={() => branch?.parent && browse([branch.parent])}
        children={() => branch && browse(branch.children)} edit={() => setTask('edit')} remove={remove} />
        : <p>{emptyMessage()}</p>}
    </ObjectTabs>
    {model && <ModelProperties model={model} patch={patch} />}
    </>}
  </div>;
  const dialog = task && branch && asset && (task === 'remove'
    ? <DeleteSource shot={shot} branch={branch} asset={asset} partStart={atlas?.partStart} e={e} close={() => setTask(undefined)} />
    : <ModelLibrary e={e} picker={{
      close: () => setTask(undefined), index: locate(e.project.shots, e.frame).index,
      direct: { id: model?.id ?? 'source', asset, part: branch.parent ? branch.name : undefined },
    }} />);
  const label = branch?.name;

  const outline = visible && branch && <>
    <canvas key={model ? 'model' : 'parts'} ref={overlay} className="modelOutline" width={1280} height={720} aria-hidden="true" />
    {label && (active || !model) && <span className="modelLabel" role="status">{label}</span>}
    {model && active && <Handle pose={position ?? model}
      preview={pose => move(pose ? { model, pose } : undefined)} commit={pose => patch({ x: pose.x, y: pose.y, scale: pose.scale })} />}
  </>;
  const hint = source?.error || (pending ? '正在读取镜头对象…'
    : '选择已建模人物加入本镜，再设置动作。其他物体可在分镜稿的「编辑建模」中添加。');
  function redrawPreview(failed = false) {
    if (position) redraw();
    else if (!e.playing && (src || items.length)) setRendered({ shot, local, failed });
  }
  return { atlas, pending, hint, addCharacter, clear, redraw: redrawPreview, panel, outline, preview, dialog };
}
