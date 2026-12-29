import {
  ActionPlanSchema, ActionStepSchema, CharacterBuildSchema, CharacterPartsSchema, OutfitSchema,
  type ActionPlan, type ActionStep, type CharacterParts, type ModelClip, type Outfit,
} from '@vmaker/shared';
import { characterActions } from '../model-actions';
import { rpc } from './rpc';

export type Action = ModelClip['action'];
export type Appearance = Pick<ModelClip, 'outfit' | 'action'>;
export type Rows = NonNullable<Outfit['rows']>;
export type Part = { kind: 'outfit'; asset: Outfit } | { kind: 'plan'; asset: ActionPlan };
export type Sheet = Pick<Outfit, 'style'> & { sheet: string; reference: string; rows: Rows; description: string };
export type ActionStudy = {
  projectId?: string; src: string; style: Outfit['style']; rows: Rows; actions: string[]; fabric?: string;
};
export type Run = (message: string, operation: (signal: AbortSignal) => Promise<string | void>) => void;

declare global {
  interface Window {
    characterStyle?(src: string): Outfit['style'] | undefined;
    characterBoard(src: string, action: Action, rows: Rows, signal: AbortSignal, outfit?: Outfit): Promise<string>;
    drawCharacterPart(canvas: HTMLCanvasElement, src: string, action: Action, outfit: Outfit | undefined, frame: number, yaw: number): Promise<void>;
  }
}

export const imageUrl = (id: string) => '/media/' + id + '.jpg';
export const planSeconds = (steps: ActionStep[]) => steps.reduce((total, step) => total + step.seconds, 0);

export function builtinAction(key: string, speed = 1): Action {
  return key ? { key, speed, loop: key === 'walk' || key === 'run' || key === 'ride' } : undefined;
}

export function plannedAction(plan: ActionPlan, last?: Action): NonNullable<Action> {
  return { key: 'plan', plan, speed: last?.speed ?? 1, loop: last?.loop ?? false };
}

export function editablePlan(action: Action): ActionPlan {
  if (action?.plan) return action.plan;
  const parsed = ActionStepSchema.shape.key.safeParse(action?.key);
  const key = parsed.success ? parsed.data : 'crouch';
  const name = characterActions.find(option => option.key === key)!.label;
  const steps: ActionStep[] = key === 'crouch' ? [
    { key, from: 0, to: 46, seconds: 1.35, ease: 'linear' },
    { key, from: 46, to: 63, seconds: .55, ease: 'linear' },
    { key, from: 63, to: 100, seconds: 1.1, ease: 'linear' },
  ] : [{ key, from: 0, to: 100, seconds: 3, ease: 'linear' }];
  return { id: crypto.randomUUID(), name: name + '练习', steps };
}

// 库内同名素材可能已更新或删除，仍显示镜头自己的快照。
export function choiceId<T extends { id: string }>(current: T | undefined, library: T[]) {
  if (!current) return '';
  const saved = library.find(asset => asset.id === current.id);
  return saved && JSON.stringify(saved) === JSON.stringify(current) ? current.id : 'snapshot';
}

export function copyPart<T extends ActionPlan | Outfit>(asset: T, items: T[]): T {
  let name = asset.name.trim();
  if (name) {
    let index = 2;
    while (items.some(item => item.name === name)) {
      const suffix = ' · ' + index++;
      name = Array.from(asset.name.trim()).slice(0, 24 - suffix.length).join('') + suffix;
    }
  }
  return { ...asset, id: crypto.randomUUID(), name };
}

export async function loadParts(signal: AbortSignal): Promise<CharacterParts> {
  return CharacterPartsSchema.parse(await rpc('parts.list.all', {}, { signal }));
}

export async function savePart(revision: number, part: Part, remove: boolean, signal: AbortSignal) {
  const command = remove ? 'parts.delete.one' : 'parts.save.one';
  const payload = remove ? { kind: part.kind, id: part.asset.id } : part;
  return CharacterPartsSchema.parse(await rpc(command, { revision, ...payload }, { signal }));
}

export async function generatePlan(projectId: string | undefined, prompt: string, current: ActionPlan, signal: AbortSignal) {
  const data = await rpc('character.plan.one', { projectId, prompt, current }, { signal });
  return ActionPlanSchema.parse(data);
}

export async function generateStudy(input: ActionStudy, signal: AbortSignal) {
  const result = await rpc<{ sheet: string }>('character.study.one', input, { signal });
  return CharacterBuildSchema.shape.sheet.parse(result.sheet);
}

export function readStudy(key: string) {
  try {
    const stored = localStorage.getItem(key);
    return stored && CharacterBuildSchema.shape.sheet.safeParse(stored).success ? stored : undefined;
  } catch {
    return undefined;
  }
}

export async function generateSheet(projectId: string | undefined, src: string, action: Action,
  style: Outfit['style'], rows: Rows, description: string, signal: AbortSignal): Promise<Sheet> {
  const reference = await window.characterBoard(src, action, rows, signal);
  const result = await rpc<{ sheet: string }>('character.outfit.one', { projectId, style, rows, description, reference }, { signal });
  const sheet = CharacterBuildSchema.shape.sheet.parse(result.sheet);
  return { sheet, style, rows, reference, description };
}

export async function fitOutfit({ description, ...params }: Sheet, signal: AbortSignal) {
  const result = await rpc<Outfit>('character.fit.one', params, { signal });
  return OutfitSchema.parse({ ...result, description });
}
