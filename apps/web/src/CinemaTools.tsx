import { useId, useState } from 'react';
import { builtinAssets, cameraOptions, cinemaLimits, type Camera, type Cinema, type Shot } from '@vmaker/shared';
import { applyCinema, previousEnding, type Group, type Scope } from './cinemaPrompt';
import { AssetSelection, selectedCharacters } from './AssetLibrary';
import { ReferencePicker } from './ImageReference';
import type { Editor } from './editor';
import { animationParams, defaultPrompt, shotForm, videoPrompt } from './generation';
import { useNativeDialog } from './projectUtils';
import './CinemaTools.css';

const presets: Record<'character' | 'scene' | 'action', string[]> = {
  character: builtinAssets.filter(a => a.kind === 'character' && a.model !== 'rock' && a.model !== 'folk').map(a => a.name + '，' + a.description),
  scene: builtinAssets.filter(a => a.kind === 'scene' && a.model !== 'city' && a.model !== 'valley').map(a => a.name + '，' + a.description),
  action: builtinAssets.filter(a => a.kind === 'action').map(a => a.description),
};
const fieldLabels = { character: '角色与服饰道具', scene: '场景与轴线', action: '主动作', start: '起势', end: '落点' };
const hints = {
  character: '人物名、发型、衣着和随身道具',
  scene: '地标、前后景与人物左右位置',
  action: '一个可见动作，写明方向和节奏',
  start: '如，桥边站定，朝向画右',
  end: '如，左手提篮，目送小船向右离开',
};
const cameraLabels: Record<keyof Camera, string> = {
  framing: '景别', angle: '机位', move: '运镜', focus: '景深', light: '灯光',
};

export function CinemaFields({ value, change, shots, index, disabled, section = 'all' }: {
  value: Cinema; change: (value: Cinema) => void; shots: Shot[]; index?: number; disabled?: boolean;
  section?: 'all' | 'camera' | 'advanced';
}) {
  const uid = useId();
  const carry = index === undefined ? undefined : previousEnding(value, shots[index - 1]);
  function update(key: keyof Cinema, text: string) {
    change({ ...value, [key]: text || undefined });
  }
  function input(key: keyof typeof fieldLabels) {
    const id = uid + key;
    return <div className="cineField" key={key}>
      <label htmlFor={id}>{fieldLabels[key]}</label>
      <input id={id} name={key} value={value[key] ?? ''} maxLength={cinemaLimits[key]}
        placeholder={key === 'start' && carry ? carry : hints[key]}
        onChange={event => update(key, event.target.value)} />
    </div>;
  }
  function preset(key: keyof typeof presets) {
    if (key === 'character') {
      const chars = selectedCharacters(value);
      if (chars.length > 0) {
        return <p key={key}>{chars.map(c => `${c.name} · ${c.description}`).join('；')}</p>;
      }
    }
    const selected = value[`${key}Asset`];
    if (selected) return <p key={key}>{selected.name} · {selected.description}
      {selected.kind !== 'action' && ' · ' + selected.color}</p>;
    const id = uid + key + 'Preset';
    const library = [...new Set(shots.map(s => s.cinema?.[key]).filter((s): s is string => !!s && !presets[key].includes(s)))];
    return <div className="cineRow" key={key}>
      {input(key)}
      <div className="cineField">
        <label htmlFor={id}>复用{fieldLabels[key]}</label>
        <select id={id} name={key + 'Preset'} value="" onChange={event => update(key, event.target.value)}>
          <option value="" disabled>选择设定</option>
          {library.length > 0 && <optgroup label="本片已有">{library.map(text => <option key={text}>{text}</option>)}</optgroup>}
          {presets[key].length > 0 && <optgroup label="内置">{presets[key].map(text => <option key={text}>{text}</option>)}</optgroup>}
        </select>
      </div>
    </div>;
  }
  const cameraBlock = (
    <fieldset disabled={disabled}>
      <legend>摄影与灯光</legend>
      <div className="cineCamera">
        {(Object.keys(cameraOptions) as (keyof Camera)[]).map(key => <div className="cineField" key={key}>
          <label htmlFor={uid + key}>{cameraLabels[key]}</label>
          <select id={uid + key} name={key} value={value[key] ?? ''} onChange={event => update(key, event.target.value)}>
            <option value="">自动</option>
            {cameraOptions[key].map(text => <option key={text}>{text}</option>)}
          </select>
        </div>)}
        <div className="cineField" style={{ gridColumn: 'span 2' }}>
          <label htmlFor={uid + 'renderQuality'}>3D 渲染品质</label>
          <select id={uid + 'renderQuality'} name="renderQuality" value={value.renderQuality ?? ''}
            onChange={event => update('renderQuality', event.target.value)}>
            <option value="">影棚快渲（纯 3D）</option>
            <option value="ultra">真光追影棚（GPU 光追）</option>
            <option value="photoreal">实拍质感精修（3D 控结构）</option>
          </select>
        </div>
      </div>
    </fieldset>
  );
  const advancedBlock = <>
    <fieldset disabled={disabled}>
      <legend>手动文字与参考图覆盖</legend>
      {preset('character')}
      {preset('scene')}
      {index !== undefined && (
        <ReferencePicker
          shots={shots}
          value={value.reference}
          sceneValue={value.sceneReference}
          cinema={value}
          change={v => update('reference', v)}
          changeScene={v => update('sceneReference', v)}
        />
      )}
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>动作与起落衔接</legend>
      {preset('action')}
      {index !== undefined && <>
        <div className="cineBeats">{input('start')}{input('end')}</div>
        <p>{carry && !value.start?.trim() ? '起势沿用上一镜落点 · ' + carry : '同角色、同场景时，留空起势会沿用上一镜落点。'}</p>
      </>}
    </fieldset>
  </>;
  if (section === 'camera') return <div className="cineFields cineFieldsCompact">{cameraBlock}</div>;
  if (section === 'advanced') return <div className="cineFields">{advancedBlock}</div>;
  return <div className="cineFields">{cameraBlock}{advancedBlock}</div>;
}

export function CinemaDialog({ e, index, close }: { e: Editor; index: number; close: () => void }) {
  const ref = useNativeDialog(close);
  const { shots } = e.project;
  const shot = shots[index];
  const [value, change] = useState<Cinema>(shot.cinema ?? {});
  const [scope, setScope] = useState<Scope>('one');
  const [group, setGroup] = useState<Group>('setting');
  const [error, setError] = useState('');
  const draft = { ...shot, cinema: value };
  const form = shotForm(shot);
  const preview = form === 'image' ? defaultPrompt(draft, shots[index - 1])
    : form === 'video' ? videoPrompt(draft, shots[index - 1], false)
      : animationParams(draft, shot.draft, shots[index - 1]).prompt;
  const hasAdvanced = Boolean(
    value.character || value.scene || value.action || value.start || value.end
    || value.reference || value.sceneReference,
  );
  return <dialog className="cineDialog" ref={ref} aria-labelledby="cineHeading">
    <header>
      <h1 id="cineHeading">第 {index + 1} 镜 · 角色与摄影</h1>
      <button type="button" className="minor" onClick={() => change({})}>清空设定</button>
    </header>
    <AssetSelection value={value} change={change} projectId={e.project.id} />
    <form method="dialog" className="cineForm" onSubmit={event => {
      event.preventDefault();
      try {
        const next = applyCinema(shots, index, value, scope, group);
        e.commit({ ...e.project, shots: next });
        ref.current?.close();
      } catch {
        setError('设定含非法字符或超出字数限制，请检查后重试。');
      }
    }}>
      <div className="cineBody">
        <CinemaFields value={value} change={change} shots={shots} index={index} section="camera" />
        {shots.length > 1 && (
          <div className="cineScopeBar">
            <span className="cineScopeLabel">应用范围</span>
            <div className="cineScopePills" role="group" aria-label="应用范围">
              {([['one', '仅本镜'], ['rest', '本镜及之后'], ['all', '全部镜头']] as const).map(([s, label]) => (
                <button key={s} type="button" aria-pressed={scope === s}
                  disabled={s === 'rest' && index === shots.length - 1}
                  onClick={() => setScope(s)}>
                  {label}
                </button>
              ))}
            </div>
            {scope !== 'one' && (
              <select id="cineGroup" aria-label="其他镜头复制内容" name="group" value={group}
                onChange={event => setGroup(event.target.value as Group)}>
                <option value="setting">仅复制角色与场景</option>
                <option value="action">仅复制动作与起落</option>
                <option value="camera">仅复制摄影与灯光</option>
                <option value="all">复制全部已填项</option>
              </select>
            )}
          </div>
        )}
        <details className="cineAdvanced">
          <summary>
            高级设定（手动文字 · 动作起落 · 自定义参考图{form !== 'template' ? ' · 提示词预览' : ''}）
            {hasAdvanced && <span className="cineAdvTag">已设</span>}
          </summary>
          <div className="cineAdvancedBody">
            <CinemaFields value={value} change={change} shots={shots} index={index} section="advanced" />
            {form === 'template' ? <p>本地模板不调用模型，切换到图片、视频或 3D 后生效。</p>
              : <details className="cinePreview"><summary>预览本镜提示词</summary>{preview}</details>}
          </div>
        </details>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <span>只改下次生成，不替换已有素材。</span>
        <button type="button" className="minor" onClick={() => ref.current?.close()}>取消</button>
        <button type="submit" className="primary">应用设定</button>
      </footer>
    </form>
  </dialog>;
}
