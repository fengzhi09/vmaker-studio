import { useEffect, useId, useState } from 'react';
import type { CharacterParts, Outfit } from '@vmaker/shared';
import { characterActions, type ModelActionOption } from '../model-actions';
import { builtinAction, choiceId, loadParts, plannedAction, type Action } from './characterParts';
import { errorText } from './projectUtils';

export function useParts(enabled = true) {
  const [parts, setParts] = useState<CharacterParts>();
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setError('');
    loadParts(controller.signal)
      .then(data => { if (!controller.signal.aborted) setParts(data); })
      .catch(error => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, [enabled, version]);
  return { parts, setParts, error, reload: () => setVersion(n => n + 1) };
}

export function OutfitSelect({ outfit, style, parts, change }: {
  outfit?: Outfit; style: Outfit['style']; parts?: CharacterParts; change(next?: Outfit): void;
}) {
  const id = useId();
  const items = parts?.outfits.filter(asset => asset.style === style) ?? [];
  const value = choiceId(outfit, items);
  return <label htmlFor={id}>服装贴图
    <select name="outfit" id={id} value={value} onChange={ev => change(items.find(item => item.id === ev.target.value))}>
      <option value="">原装</option>
      {value === 'snapshot' && <option value="snapshot" disabled>{outfit?.name || '未命名'} · 当前</option>}
      {items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
  </label>;
}

export function ActionSelect({ action, options = characterActions, parts, change, label = '动作' }: {
  action: Action; options?: ModelActionOption[]; parts?: CharacterParts; change(next: Action): void; label?: string;
}) {
  const id = useId();
  const plans = parts?.plans ?? [];
  const selected = action?.plan ? choiceId(action.plan, plans) : action?.key ?? '';
  return <label htmlFor={id}>{label}
    <select id={id} name="action" value={selected} onChange={ev => {
      const key = ev.target.value;
      const plan = plans.find(item => item.id === key);
      change(plan ? plannedAction(plan, action) : builtinAction(key, action?.speed));
    }}>
      <option value="">静止</option>
      {selected === 'snapshot' && <option value={selected} disabled>{action?.plan?.name || '未命名'} · 当前</option>}
      {action && !action.plan && !options.some(item => item.key === action.key) &&
        <option value={selected} disabled>所选动作不可用</option>}
      {options.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
      {plans.length > 0 && <optgroup label="我的动作过程">
        {plans.map(plan => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
      </optgroup>}
    </select>
  </label>;
}
