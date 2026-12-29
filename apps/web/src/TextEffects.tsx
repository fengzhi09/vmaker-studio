import React, { useState } from 'react';
import type { TextStyle } from '@vmaker/shared';

type Animation = NonNullable<TextStyle['enter']>;
type Look = Pick<TextStyle, 'font' | 'color' | 'stroke' | 'strokeWidth' | 'shadow' | 'background'>;
const looks: Record<string, Look> = {
  电影字幕: { font: 'sans', color: '#ffffff', stroke: '#10131a', strokeWidth: 3, shadow: '#000000' },
  暖金片名: { font: 'serif', color: '#ffdf98', stroke: '#412610', strokeWidth: 2, shadow: '#39230f' },
  水墨题字: { font: 'kai', color: '#17282c', background: '#ece2ca', strokeWidth: 0 },
  漫画爆点: { font: 'sans', color: '#ffdc52', stroke: '#1b1332', strokeWidth: 7, shadow: '#db3857' },
  霓虹电光: { font: 'hei', color: '#c6fffc', stroke: '#157495', strokeWidth: 4, shadow: '#08f6ec' },
  糖果贴纸: { font: 'sans', color: '#ff5295', stroke: '#ffffff', strokeWidth: 8, shadow: '#a22a77' },
  黑底白字: { font: 'sans', color: '#ffffff', background: '#10131a', strokeWidth: 0 },
  荧光标记: { font: 'hei', color: '#10131a', background: '#cefa74', strokeWidth: 0 },
  朱印落款: { font: 'kai', color: '#fff2cf', background: '#ad372e', strokeWidth: 0 },
};
const motions: Record<Animation, [string, string]> = {
  none: ['无', '无'], fade: ['淡入', '淡出'], rise: ['上浮', '上移'], slide: ['左侧滑入', '右侧滑出'],
  pop: ['弹入', '弹出'], zoom: ['拉远', '推进'], wipe: ['展开', '收起'], typewriter: ['打字机', '逐字擦除'],
};

type Props = {
  style?: TextStyle;
  frames: number;
  local: number;
  onStyle(style: TextStyle): void;
  toast(message: string): void;
  seek(frame: number): void;
};

function NumberField({ id, label, value, min, max, change, toast, disabled }: {
  id: string; label: string; value?: number; min: number; max: number; change(n?: number): void;
  toast: Props['toast']; disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return <label htmlFor={id}>{label}
    <input id={id} name={id} type="number" inputMode="numeric" step="1" min={min} max={max} disabled={disabled}
      title={min + ' 至 ' + max + ' 的整数'} value={draft ?? value ?? ''} placeholder="自动"
      onChange={({ currentTarget: el }) => {
        setDraft(el.value);
        if (el.value && el.validity.valid) change(el.valueAsNumber);
      }}
      onKeyDown={ev => { if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) ev.currentTarget.blur(); }}
      onBlur={({ currentTarget: el }) => {
        if (!el.validity.valid) toast(label + '请填 ' + min + ' 到 ' + max + ' 的整数');
        else if (draft === '') change();
        setDraft(null);
      }} />
  </label>;
}

export function TextEffects({ style = {}, frames, local, onStyle, toast, seek }: Props) {
  const set = (patch: TextStyle) => onStyle({ ...style, ...patch });
  const start = style.start ?? 0, end = Math.min(style.end ?? frames, frames);
  const clearLook: Look = { font: undefined, color: undefined, stroke: undefined, strokeWidth: undefined,
    shadow: undefined, background: undefined };
  return <>
    <fieldset className="textFx">
      <legend>花字预设</legend>
      <div className="textLooks">
        {Object.entries(looks).map(([name, look]) => {
          const face = window.textPaint.resolveFont(look.font!);
          return <button key={name} type="button" onClick={() => set({ ...clearLook, ...look })}
            aria-pressed={(Object.keys(clearLook) as (keyof Look)[]).every(key => look[key] === style[key])}>
            <span style={{ color: look.color, background: look.background, fontFamily: face.font, fontWeight: face.weight,
              textShadow: look.shadow && '1px 1px 2px ' + look.shadow,
              WebkitTextStroke: look.stroke && (look.strokeWidth! / 8) + 'px ' + look.stroke }}>{name}</span>
          </button>;
        })}
      </div>
    </fieldset>
    <details className="textFine">
      <summary>描边、底色与阴影</summary>
      <div className="textPair">
        <label htmlFor="textStroke">描边颜色
          <input type="color" id="textStroke" name="stroke" value={style.stroke ?? '#10131a'}
            onChange={ev => set({ stroke: ev.target.value, strokeWidth: style.strokeWidth || 4 })} />
        </label>
        <NumberField id="textStrokeWidth" label="描边宽度 (px)" value={style.strokeWidth} min={0} max={16}
          change={strokeWidth => set({ strokeWidth, stroke: strokeWidth ? style.stroke ?? '#10131a' : undefined })} toast={toast} />
        {(['background', 'shadow'] as const).map(key => {
          const id = 'text-' + key, name = key === 'shadow' ? '阴影' : '底色';
          return <div key={key}>
            <div className="textCheck">
              <input type="checkbox" id={id} name={key} checked={!!style[key]}
                onChange={ev => set({ [key]: ev.target.checked ? '#10131a' : undefined })} />
              <label htmlFor={id}>{name}</label>
            </div>
            <input type="color" aria-label={name + '颜色'} name={key + 'Color'} disabled={!style[key]} value={style[key] ?? '#10131a'}
              onChange={ev => set({ [key]: ev.target.value })} />
          </div>;
        })}
      </div>
    </details>
    <fieldset className="textFx">
      <legend>文字动画</legend>
      {(['enter', 'exit'] as const).map((slot, i) => {
        const id = i ? 'textExit' : 'textEnter', label = i ? '退场' : '入场';
        const duration = i ? 'exitFrames' : 'enterFrames';
        return <div className="textPair" key={slot}>
          <label htmlFor={id}>{label}
            <select id={id} name={slot} value={style[slot] ?? 'none'}
              onChange={ev => set({ [slot]: ev.target.value })}>
              {Object.entries(motions).map(([k, names]) => <option key={k} value={k}>{names[i]}</option>)}
            </select>
          </label>
          <NumberField id={id + 'Frames'} label={label + '帧数'} value={style[duration] ?? 15} min={1} max={1800}
            disabled={!style[slot] || style[slot] === 'none'} change={n => set({ [duration]: n })} toast={toast} />
        </div>;
      })}
    </fieldset>
    <fieldset className="textFx">
      <legend>显示时间 · 第 {local} / {frames} 帧</legend>
      <div className="textPair">
        <NumberField id="textStart" label="入点 (帧)" value={start} min={0} max={end - 1}
          change={n => set({ start: n || undefined })} toast={toast} />
        <NumberField id="textEnd" label="出点 (不含)" value={end} min={start + 1} max={frames}
          change={n => set({ end: n === frames ? undefined : n })} toast={toast} />
        <button type="button" disabled={start >= end} onClick={() => seek(start)}>定位入点</button>
        <button type="button" onClick={() => set({ start: undefined, end: undefined })}>整镜显示</button>
      </div>
      {start >= end && <p className="propHint">入点超出本镜，请调早入点。</p>}
    </fieldset>
  </>;
}
