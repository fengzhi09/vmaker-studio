import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ActionPlanSchema, ActionStepSchema, AssetId, CharacterBriefSchema } from '@vmaker/shared';
import { filmChat, getClipTarget } from './ai-provider.js';
import { StoreError } from './store.js';
import { LIBRARY_USAGE_ID } from './usage.js';

const request = z.object({
  projectId: AssetId.optional(), prompt: CharacterBriefSchema.refine(Boolean), current: ActionPlanSchema.optional(),
}).strict();
const guidance = `为工作台编排可复用的骨骼动作。只调用一次 compose_action 输出完整新方案。不提交代码、路径、解释或编号。
prompt 表示用户目标，current 是待修改的旧方案。保留用户没有要求调整的阶段。name 是 1 到 24 字的简短中文动作名，steps 按顺序写 1 至 12 段，总时长不超过 60 秒。
每段 key 指定一个内置动作。from、to 是原动作进度百分比，0 至 100。相等时保持姿态，从高到低时倒放。seconds 是这一段实际时长 0.1 至 10 秒。ease 取 linear 匀速或 smooth 缓入缓出。先把要求拆成预备、发力、接触、释放和回稳，再映射到内置片段和进度区间；接触需要保持时让对应姿态停留，释放后再回稳。避免跳切，相邻阶段尽量衔接，步态保持等速。支撑、抓握和接触只能通过现有内置动作、进度和时长表达，不得声称已生成额外关节控制、手部抓握、道具接触或物理布料。
每个内置动作原长 3 秒。crouch 下蹲，从 8% 开始屈膝，45% 至 63% 为最低点，98% 恢复站姿，50% 适合保持深蹲。raise 抬手，40% 至 68% 为最高，100% 放下。offer 双手递出，72% 到达前方，100% 仍为伸手。walk 走路、run 跑步均为原地动作。talk 说话，只有口型姿态。只用这些素材组合变速、停顿和回放。不要虚构其他关节控制。`;
const progress = { type: 'number', minimum: 0, maximum: 100 };
const tool = {
  name: 'compose_action', description: '输出分阶段的完整人物动作。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['name', 'steps'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 24 },
      steps: {
        type: 'array', minItems: 1, maxItems: 12,
        items: {
          type: 'object', additionalProperties: false, required: ['key', 'from', 'to', 'seconds', 'ease'],
          properties: {
            key: { type: 'string', enum: ActionStepSchema.shape.key.options },
            from: progress, to: progress, seconds: { type: 'number', minimum: .1, maximum: 10 },
            ease: { type: 'string', enum: ActionStepSchema.shape.ease.options },
          },
        },
      },
    },
  },
};

export async function composeAction(params: unknown, root: string, signal: AbortSignal) {
  const parsed = request.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请输入 1 到 500 字的动作要求并检查已有动作。');
  const { projectId = LIBRARY_USAGE_ID, prompt, current } = parsed.data;
  const coder = await getClipTarget(root, 'code', { projectId });
  const data = { prompt, current: current && { name: current.name, steps: current.steps } };
  const raw = await filmChat(coder, signal, () => {}, guidance, data, tool);
  signal.throwIfAborted();
  try {
    const plan = JSON.parse(raw);
    if (Object.hasOwn(plan, 'id')) throw new Error();
    return ActionPlanSchema.parse({ ...plan, id: randomUUID() });
  } catch {
    throw new StoreError('INVALID_ACTION', '返回的动作不符合可用片段或时长范围，原动作已保留。请简化描述后重试。');
  }
}
