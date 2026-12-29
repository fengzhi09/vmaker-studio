import { useEffect, useId, useRef } from 'react';
import type { ModelBranch } from './modelTree';
import type { ObjectScope } from './ObjectTabs';

type Props = {
  tree: Map<string, ModelBranch>;
  current?: ModelBranch;
  scope: ObjectScope;
  rows: ModelBranch[];
  expanded: boolean;
  canEdit: boolean;
  back?: () => void;
  toggle(branch: ModelBranch): void;
  parent(): void;
  children(): void;
  edit(): void;
  remove(): void;
};

export function ModelMatches({ tree, current, scope, rows, expanded, back, toggle, parent, children, edit, remove, canEdit }: Props) {
  const uid = useId();
  const focus = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (expanded) focus.current?.parentElement?.scrollIntoView({ block: 'nearest' });
  }, [current?.key, expanded]);
  function navigate(action: () => void) {
    action();
    requestAnimationFrame(() => focus.current?.focus());
  }
  const inBox = scope === 'box';
  return <div className="modelMatches">
    <div className="matchSummary">
      {back ? <button type="button" className="backToHits" onClick={() => navigate(back)}>← {inBox ? '返回框选' : '返回页面'}</button>
        : <span>{inBox ? '按重合面积排序' : '当前帧可见对象'}</span>}
      <span>{rows.length} 项</span>
    </div>
    <ol className="matchList" role="list">
      {rows.map(row => {
        const active = row.key === current?.key;
        const open = active && expanded;
        const childCount = row.children.filter(k => tree.has(k)).length;
        return <li key={row.key} className="matchRow">
          <button type="button" className="matchName" title={row.name} ref={active ? focus : undefined}
            aria-expanded={open} aria-pressed={active} aria-controls={open ? uid : undefined}
            onClick={() => toggle(row)}>
            <span>{row.number}</span>
            <strong>{row.name}</strong>
            <i aria-hidden="true">
              {childCount > 0 && <em className="matchPartCount">{childCount} 部件</em>}
              {open ? '▴' : '▾'}
            </i>
          </button>
          {open && <div id={uid} className="matchActions" role="group" aria-label={row.name + '的建模操作'}>
            <button type="button" disabled={!row.parent} onClick={() => navigate(parent)}>上级建模</button>
            <button type="button" disabled={!row.children.length} onClick={() => navigate(children)}>下属建模</button>
            <button type="button" className="smartEdit" disabled={!canEdit} aria-haspopup="dialog" onClick={edit}>智能编辑</button>
            <button type="button" className="danger" disabled={!canEdit}
              aria-haspopup={row.clipId ? undefined : 'dialog'} onClick={remove}>删除建模</button>
          </div>}
        </li>;
      })}
    </ol>
  </div>;
}
