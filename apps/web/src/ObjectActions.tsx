import { useEffect, useState } from 'react';
import {
  actionDirections, actionGroupLabels, actionGroups, ObjectActionSchema,
  type ActionDirection, type ObjectAction, type ObjectChange, type SceneItem,
} from '@vmaker/shared';
import { commonPresets } from './sceneObjects';

const directions: Record<ActionDirection, string> = {
  left: '向左', right: '向右', forward: '向前', back: '向后', up: '向上', down: '向下',
};
const custom: ObjectAction = { name: 'custom', direction: 'right', distance: 1, speed: 1 };

type Props = {
  items: SceneItem[];
  edits: ObjectChange[];
  preview: (value?: ObjectAction) => void;
  pending: (value: boolean) => void;
};

export function ObjectActions({ items, edits, preview, pending }: Props) {
  const presets = commonPresets(items);
  const group = presets.length ? actionGroupLabels[actionGroups[items[0].kind]] : '跨类';
  const changes = items.map(o => edits.find(c => c.id === o.id));
  const current = changes[0]?.action;
  const mixed = changes.some(c => JSON.stringify(c?.action) !== JSON.stringify(current));
  const initial = mixed ? 'mixed' : current?.name ?? '';
  const [name, setName] = useState<string>(initial);
  const [edited, mark] = useState(false);
  const draft = name === current?.name && !mixed ? current : name === 'custom' ? custom : presets.find(p => p.name === name);
  const travel = draft && !['wave', 'wag', 'bask', 'bob', 'pulse', 'sway'].includes(draft.name);
  const lifted = name === 'drift' || name === 'custom';
  const unbind = draft && name !== 'wave' && changes.some(c => c?.bind === 'ride' || c?.bind === 'push');

  useEffect(() => {
    pending(edited || initial !== name);
    return () => pending(false);
  }, [edited, initial, name, pending]);

  return <form className="sceneMotion" id="sceneMotion" aria-label="设置对象动作" onSubmit={ev => {
    ev.preventDefault();
    if (name === 'mixed') return;
    if (!draft) return preview();
    const form = new FormData(ev.currentTarget);
    preview(ObjectActionSchema.parse({
      name, direction: form.get('direction') ?? draft.direction,
      distance: Number(form.get('distance') ?? draft.distance), speed: Number(form.get('speed')),
    }));
  }}>
    <div className="motionChoice">
      <label htmlFor="sceneAction">{group}动作</label>
      <select id="sceneAction" name="action" value={name} onChange={event => { mark(false); setName(event.target.value); }}>
        {mixed && <option value="mixed" disabled>动作不一</option>}
        <option value="">原始动作</option>
        {presets.map(p => <option key={p.name} value={p.name}>{p.label}</option>)}
        <option value="custom">自定义</option>
      </select>
      <button type="submit" id="previewAction" className="minor" disabled={name === 'mixed' || (!name && !current && !mixed)}>
        {name || !current && !mixed ? '预览动作' : '恢复原动作'}
      </button>
    </div>
    {draft && <div key={name} className="motionFields" onChange={ev => {
      const data = new FormData(ev.currentTarget.closest('form')!);
      mark(Number(data.get('speed')) !== draft.speed || (!!travel &&
        (data.get('direction') !== draft.direction || Number(data.get('distance')) !== draft.distance)));
    }}>
      {travel && <>
        <label>方向
          <select name="direction" defaultValue={draft.direction}>
            {actionDirections.filter(dir => lifted || (dir !== 'up' && dir !== 'down')).map(dir =>
              <option key={dir} value={dir}>{directions[dir]}</option>)}
          </select>
        </label>
        <label>距离 (米)
          <input type="number" required min={0} max={8} step="any" name="distance" defaultValue={draft.distance} />
        </label>
      </>}
      <label>速度 (倍)
        <input type="number" required min={.25} max={3} step="any" name="speed" defaultValue={draft.speed} />
      </label>
    </div>}
    {!presets.length && <p>跨类多选可统一设置自定义位移。</p>}
    {unbind && <p>预览此动作时会解除骑车或推车绑定。</p>}
  </form>;
}
