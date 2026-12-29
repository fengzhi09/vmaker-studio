import { useEffect, useId, useState } from 'react';
import { LibrarySchema, type ModelAsset, type ModelClip } from '@vmaker/shared';
import type { ModelActionOption } from '../model-actions';
import { modeledCharacters } from './characterDesign';
import { NumberField } from './MotionTools';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { Icon } from './ui';
import type { Appearance } from './characterParts';
import { ActionSelect, OutfitSelect, useParts } from './PartSelect';
import { CharacterStudio } from './CharacterStudio';

declare global {
  interface Window {
    modelActions?(src: string): ModelActionOption[] | undefined;
  }
}

export function AddCharacter({ full, add }: { full: boolean; add(asset: ModelAsset): void }) {
  const id = useId();
  const [characters, setCharacters] = useState<ModelAsset[]>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setError('');
    rpc('library.list.all', {}, { signal: request.signal })
      .then(data => {
        if (!request.signal.aborted) setCharacters(modeledCharacters(LibrarySchema.parse(data).assets));
      })
      .catch(err => { if (!request.signal.aborted) setError(errorText(err)); });
    return () => request.abort();
  }, [attempt]);
  return <div className="addCharacter">
    <label htmlFor={id}>添加人物</label>
    {error ? <>
      <button type="button" onClick={() => retry(attempt + 1)}>重新读取人物</button>
      <small role="alert">{error}</small>
    </> : <select id={id} name="character" disabled={full || !characters?.length} value=""
      onChange={ev => {
        const asset = characters?.find(c => c.id === ev.target.value);
        if (asset) add(asset);
      }}>
      <option value="" disabled>{full ? '本镜模型已满' : !characters ? '正在读取人物…'
        : characters.length ? '选择已建模人物' : '请先在素材库建模'}</option>
      {characters?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>}
  </div>;
}

export function ModelActionFields({ model, playing, failed, projectId, patch, preview }: {
  model: ModelClip; playing: boolean; failed: boolean;
  projectId: string; patch(value: Partial<Appearance>): void;
  preview(): void;
}) {
  const id = useId();
  const { action, asset } = model;
  const src = asset.spec.base?.src;
  const style = src && window.characterStyle?.(src);
  const { parts, error, reload, setParts } = useParts(!!style);
  const [editing, edit] = useState(false);
  if (!src) return null;
  const options = window.modelActions?.(src);
  if (!options) return <p role="status">{failed ? '无法读取模型动作。' : '正在读取模型动作…'}</p>;
  if (!options.length && !action) return <p>此模型没有内置动作。</p>;
  const available = action && (action.plan ? !!style : options.some(option => option.key === action.key));
  return <div className="modelPlayback">
    <div className="motionRow">
      <ActionSelect action={action} options={options} parts={style ? parts : undefined}
        change={action => patch({ action })} />
      {available && <button type="button" onClick={preview}>
        <Icon name={playing ? 'pause' : 'play'} />{playing ? '暂停预览' : '从头预览'}
      </button>}
    </div>
    {available && <div className="motionRow">
      <NumberField label="速度（倍）" min={.25} max={3} decimal step={.05} value={action.speed}
        onSet={speed => patch({ action: { ...action, speed } })} />
      <label htmlFor={id + 'loop'}>播放方式
        <select id={id + 'loop'} name="loop" value={action.loop ? 'loop' : 'once'}
          onChange={ev => patch({ action: { ...action, loop: ev.target.value === 'loop' } })}>
          <option value="once">播放一次</option>
          <option value="loop">循环播放</option>
        </select>
      </label>
    </div>}
    {style && <>
      <div className="motionRow">
        <OutfitSelect style={style} outfit={model.outfit} parts={parts} change={outfit => patch({ outfit })} />
        <button type="button" aria-haspopup="dialog" onClick={() => edit(true)} disabled={playing}>换装与动作</button>
      </div>
      {error && <p role="alert">{error} <button type="button" onClick={reload}>重试</button></p>}
      {editing && <CharacterStudio key={src} src={src} name={asset.name} style={style} initial={model}
        shotSeconds={(model.end - model.start) / 30} projectId={projectId}
        apply={patch} updated={setParts} close={() => edit(false)} />}
    </>}
  </div>;
}
