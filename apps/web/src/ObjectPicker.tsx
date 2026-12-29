import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { actionGroups, actionGroupLabels, type ObjectChange, type ScenePreview } from '@vmaker/shared';
import { actionLabel, matchingObjects, objectName } from './sceneObjects';

export const bindNames = { ride: '骑车', push: '推车', neck: '系在脖子上', handle: '系在车把上', free: '解除绑定' };

function properties(change?: ObjectChange) {
  if (!change) return '';
  const { x, y, z, scale, hidden, bind, action } = change;
  return [hidden && '已隐藏', action && actionLabel(action), bind && bindNames[bind], (x || y || z) && '已移动',
    scale && Math.round(scale * 100) + '%'].filter(Boolean).join(' · ');
}

type Props = {
  preview: ScenePreview;
  selection: string[];
  ranked: boolean;
  choose: (ids: string[], additive: boolean) => void;
};

export function ObjectPicker({ preview, selection, choose, ranked }: Props) {
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, expand] = useState(false);
  const [query, search] = useState('');
  const visible = matchingObjects(preview.objects, query, ranked);
  const selected = new Set(selection);
  const edits = new Map(preview.edits.map(o => [o.id, o]));
  const remaining = visible.filter(o => !selected.has(o.id));
  function close() {
    expand(false);
    search('');
  }
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open]);

  function handleKey(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    if (open && event.key === 'Escape') {
      event.preventDefault();
      input.current?.focus();
      close();
    }
    if (event.target === input.current && event.key === 'Enter') {
      event.preventDefault();
      if (open && visible.length) {
        choose([visible[0].id], true);
        close();
      } else expand(true);
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (!open) return expand(true);
    const list = Array.from(root.current!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    const current = list.indexOf(event.target as HTMLInputElement);
    const next = event.key === 'ArrowDown' ? current + 1 : current < 0 ? list.length - 1 : current - 1;
    (list[next] ?? input.current)?.focus();
  }

  return <search className="scenePicker" ref={root} aria-label="搜索并多选对象" onKeyDown={handleKey}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <div className="sceneSearch">
      <input type="search" id="objectSearch" ref={input} aria-label="搜索对象" autoComplete="off" name="query"
        value={query} placeholder="搜索名称或类别，可多选" onClick={() => expand(true)} onFocus={() => expand(true)}
        onChange={event => { search(event.target.value); expand(true); }} />
      <button type="button" aria-expanded={open} aria-controls={id} aria-label={open ? '收起对象列表' : '展开对象列表'}
        onClick={() => { if (open) close(); else { input.current?.focus(); expand(true); } }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button>
    </div>
    <div className="sceneOptions" id={id} hidden={!open}>
      <div className="objectRow">
        <small role="status">{visible.length} 项 · 已选 {selected.size}</small>
        <button type="button" disabled={!remaining.length} onClick={() => choose(remaining.map(o => o.id), true)}>全选匹配</button>
        <button type="button" disabled={!selected.size} onClick={() => choose([], false)}>清空</button>
        <button type="button" className="pickerDone" onClick={() => { input.current?.focus(); close(); }}>完成</button>
      </div>
      <div className="sceneList">
        {visible.map(item => {
          const changed = properties(edits.get(item.id));
          return <label className="sceneItem" key={item.id} data-object={item.id} title={objectName(item) + ' · ' + item.id}>
            <input type="checkbox" name="objects" value={item.id} checked={selected.has(item.id)}
              onChange={() => choose([item.id], true)} />
            <span>{objectName(item)}</span>
            <small>{changed || (item.bounds ? actionGroupLabels[actionGroups[item.kind]] : '画外')}</small>
          </label>;
        })}
        {!visible.length && <p>没有匹配的对象，试试类别或名称。</p>}
      </div>
    </div>
  </search>;
}
