import { useId, useState } from 'react';
import { ActionPlanSchema, type ActionPlan, type ActionStep } from '@vmaker/shared';
import { characterActions } from '../model-actions';
import { generatePlan, plannedAction, planSeconds, type Action, type Run } from './characterParts';
import { NumberField } from './MotionTools';
import { Icon } from './ui';

function Phase({ step, index, size, patch, move, remove }: {
  step: ActionStep; index: number; size: number;
  patch(value: Partial<ActionStep>): void; move(delta: number): void; remove(): void;
}) {
  const uid = useId();
  return <fieldset className="partPhase">
    <legend>阶段 {index + 1}{step.from === step.to ? ' · 停留' : step.from > step.to ? ' · 倒放' : ''}</legend>
    <div className="partLine">
      <label htmlFor={uid + 'stage'}>动作
        <select id={uid + 'stage'} name="stage" value={step.key}
          onChange={e => patch({ key: e.target.value as ActionStep['key'] })}>
          {characterActions.map(op => <option key={op.key} value={op.key}>{op.label}</option>)}
        </select>
      </label>
      <label htmlFor={uid + 'ease'}>节奏
        <select id={uid + 'ease'} name="ease" value={step.ease}
          onChange={e => patch({ ease: e.target.value as ActionStep['ease'] })}>
          <option value="linear">匀速</option>
          <option value="smooth">缓入缓出</option>
        </select>
      </label>
      <div className="partLine phaseTools">
        <button type="button" disabled={!index} onClick={() => move(-1)} aria-label={'上移阶段 ' + (index + 1)}>↑</button>
        <button type="button" disabled={index === size - 1} onClick={() => move(1)} aria-label={'下移阶段 ' + (index + 1)}>↓</button>
        <button type="button" disabled={size === 1} onClick={remove}>移除</button>
      </div>
    </div>
    <div className="partLine">
      <NumberField label="从 %" decimal min={0} max={100} value={step.from} onSet={from => patch({ from })}/>
      <NumberField label="到 %" decimal min={0} max={100} value={step.to} onSet={to => patch({ to })}/>
      <NumberField label="用时（秒）" decimal min={.1} max={10} step={.1} value={step.seconds} onSet={seconds => patch({ seconds })}/>
    </div>
  </fieldset>;
}

type PlanProps = { action: Action; plan?: ActionPlan; projectId?: string; change(action: Action): void; run: Run };

export function PlanFields(props: PlanProps) {
  if (props.action?.key === 'ride') return <p>骑自行车单独驱动车轮和手脚。可在预览中换装、导出总图，在编辑台调速和循环。若要编排站姿动作，请先选择其他动作。</p>;
  if (!props.plan) return <p>请先选择起始动作，再调整每段的时长和姿态。</p>;
  return <PlanEditor {...props} plan={props.plan} />;
}

function PlanEditor({ action, plan, projectId, change, run }: PlanProps & { plan: ActionPlan }) {
  const uid = useId();
  const [prompt, describe] = useState('');
  const { steps } = plan;
  const duration = planSeconds(steps);
  const valid = ActionPlanSchema.safeParse(plan).success;
  const update = (value: Partial<ActionPlan>) => change(plannedAction({ ...plan, ...value }, action));
  function move(i: number, direction: number) {
    const result = steps.slice();
    const next = i + direction;
    [result[i], result[next]] = [steps[next], steps[i]];
    update({ steps: result });
  }
  function compose() {
    run('M4 正在编排动作', async signal => {
      const next = await generatePlan(projectId, prompt.trim(), plan, signal);
      if (signal.aborted) return;
      change(plannedAction(next, action));
      describe('');
      return '已生成动作草稿，播放检查后可继续调校。';
    });
  }

  return <>
    <label htmlFor={uid + 'prompt'}>用自然语言调校
      <textarea id={uid + 'prompt'} name="motionPrompt" value={prompt} rows={2} maxLength={500}
        onChange={e => describe(e.target.value)} placeholder="缓慢蹲下，最低处停半秒，起身后抬手。" />
    </label>
    <p id={uid + 'notice'}>M4 会收到你的指令与当前阶段，每次调用单独计费。可组合六种内置动作。</p>
    <button type="button" className="assetPick" aria-describedby={uid + 'notice'} disabled={!valid || !prompt.trim()} onClick={compose}>
      <Icon name="spark"/>M4 {action?.plan ? '继续调校' : '生成动作'}
    </button>
    <div className="partLine">
      <label htmlFor={uid + 'name'}>动作名称
        <input type="text" id={uid + 'name'} name="planName" maxLength={24} value={plan.name}
          onChange={e => update({ name: e.target.value })}/>
      </label>
      <button type="button" className="minor" disabled={steps.length >= 12 || duration >= 60}
        onClick={() => update({ steps: [...steps, { ...steps[steps.length - 1], seconds: 1 }] })}>
        <Icon name="plus" />添加阶段
      </button>
    </div>
    <p>共 {steps.length} 段 · {duration.toFixed(2)} 秒。百分比指原动作的进度，两端相同即停留。下蹲在 45% 到 63% 之间最低。</p>
    {!valid && <p role="alert">{duration > 60 ? '动作最长 60 秒，请缩短或移除部分阶段。' : '请填写 1 到 24 字的动作名称。'}</p>}
    {steps.map((step, i) => <Phase key={i} step={step} index={i} size={steps.length}
      patch={value => update({ steps: steps.map((s, j) => j === i ? { ...s, ...value } : s) })}
      move={direction => move(i, direction)}
      remove={() => update({ steps: steps.filter((_, j) => j !== i) })} />)}
  </>;
}
