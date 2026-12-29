import type { Model3dEngine } from './imageTo3d';

export type CharacterPathId = 'import-sheet' | 'character-rig' | 'code' | 'tripo';

export type AiImageCheck =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; image: string; reason?: string }
  | { status: 'blocked'; reason: string }
  | { status: 'error'; error: string };

/** 把生图服务状态返回值归一为是否已配置；缺少 image 时保留服务端原因。 */
export function checkAiImage(raw: unknown): Extract<AiImageCheck, { status: 'ready' | 'blocked' }> {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const image = typeof obj.image === 'string' ? obj.image.trim() : '';
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  if (image) return { status: 'ready', image, ...(reason ? { reason } : {}) };
  return {
    status: 'blocked',
    reason: reason || '尚未配置生图服务，无法调用生图服务生成 126 格人物设定图。',
  };
}

export function aiImageSummary(check: AiImageCheck): { ok: boolean; text: string; retryable: boolean } {
  switch (check.status) {
    case 'idle':
      return { ok: false, text: '尚未检查生图服务配置，请先检查。', retryable: true };
    case 'loading':
      return { ok: false, text: '正在检查生图服务配置…', retryable: false };
    case 'ready':
      return { ok: true, text: '生图模型已配置：' + check.image, retryable: false };
    case 'blocked':
      return { ok: false, text: '生图服务配置未就绪：' + check.reason, retryable: true };
    case 'error':
      return { ok: false, text: '读取生图服务配置失败：' + check.error + '，请重试检查。', retryable: true };
  }
}

export type CharacterPathPlan = {
  id: CharacterPathId;
  label: string;
  dependency: string;
  confirm?: string;
  canRun: boolean;
  blockReason?: string;
  retryable?: boolean;
};

export type CharacterPathOptions = {
  tripoConfigured: boolean;
  tripoChecking?: boolean;
  aiImage: AiImageCheck;
};

const IMPORT_DEPENDENCY = '仅本机导入并拟合，不调用生图模型或云端服务，不计费。仅接受完整人物设定图：126 格（18×7，5120×3328）或旧 108 格（12×9，4096×3072）；普通照片 / 定妆照不是完整设定图，不能当作模板，只保留作 2D 参考。';

/** 人物建模各路径的真实依赖与执行前确认文案，供界面和测试共用。 */
export function characterBuildPaths({ tripoConfigured, tripoChecking = false, aiImage }: CharacterPathOptions): CharacterPathPlan[] {
  const ai = aiImageSummary(aiImage);
  const generateReady = aiImage.status === 'ready';
  const tripoReady = tripoConfigured && !tripoChecking;
  return [
    {
      id: 'import-sheet',
      label: '导入已有完整设定图并本机拟合骨骼',
      dependency: IMPORT_DEPENDENCY,
      canRun: true,
    },
    {
      id: 'character-rig',
      label: '生成设定图 + 本机拟合骨骼',
      dependency: '需已配置生图服务：先调用生图服务 1 次生成 126 格设定图（5120×3328），再用本机拟合骨骼；不调用云端 3D 服务。',
      confirm: '将调用已选生图服务 1 次生成 126 格人物设定图（5120×3328，可能消耗生图额度），随后在本机拟合骨骼；过程中可随时停止。',
      canRun: generateReady,
      ...(generateReady ? {} : { blockReason: ai.text, retryable: ai.retryable }),
    },
    {
      id: 'code',
      label: '代码 3D 几何建模',
      dependency: '调用已配置的代码 / 对话模型生成 3D 几何规格，再由本机 Three.js 打包 GLB。',
      confirm: '将调用已配置的代码 / 对话模型生成 3D 几何规格（可能消耗模型额度，MiniMax-M4 还会执行四视角视觉审查），再在本机用 Three.js 打包 GLB；过程中可随时停止。',
      canRun: true,
    },
    {
      id: 'tripo',
      label: 'Tripo 云端图生 3D',
      dependency: '上传当前人物图到 Tripo 云端图生 3D，需要已配置 Key 的云端授权；本机不执行云端建模。',
      confirm: '将把当前人物图上传到 Tripo 云端进行图生 3D（需要已配置 Key 的云端授权，消耗 Tripo 积分 / 额度）；过程中可随时停止查询。',
      canRun: tripoReady,
      ...(tripoReady ? {} : {
        blockReason: tripoChecking ? '正在检查 Tripo 云端授权状态…' : '尚未配置 Tripo API Key，云端图生 3D 不可用。',
        retryable: false,
      }),
    },
  ];
}

export function characterBuildConfirm(engine: string, options: CharacterPathOptions): string {
  return characterBuildPaths(options).find(plan => plan.id === engine)?.confirm ?? '';
}

/** 场景建模确认：本机 Three.js 直接执行；Tripo / 代码建模需说明真实依赖并确认。 */
export function sceneBuildConfirm(engine: Model3dEngine): string {
  if (engine === 'tripo') {
    return '将把当前场景图上传到 Tripo 云端进行图生 3D（需要已配置 Key 的云端授权，消耗 Tripo 积分 / 额度）；过程中可随时停止查询。';
  }
  if (engine === 'code') {
    return '将调用已配置的代码 / 对话模型生成 3D 几何规格（可能消耗模型额度；使用 MiniMax-M4 时含四视角视觉审查），再在本机用 Three.js 打包 GLB；过程中可随时停止。';
  }
  return '';
}

export function generateConfirmText(kind: string, mode: 'single' | 'allinone'): string {
  if (kind === 'character') {
    return '将调用已选生图服务生成 1 张人物定妆照（可能消耗生图额度，需已配置生图服务）；生成中可点击「停止」。';
  }
  return mode === 'allinone'
    ? '将调用已选生图服务生成 1 张 2×3 场景 All-in-One 总图（可能消耗生图额度）；生成中可点击「停止」。'
    : '将调用已选生图服务生成 1 张场景图（可能消耗生图额度）；生成中可点击「停止」。';
}
