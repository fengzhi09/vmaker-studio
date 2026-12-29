import type { ModelPart, ModelReview, ModelReviewGates, ModelSpec } from './model';

export const ADA_GATE_KEYS = ['silhouette', 'topology', 'detail', 'material', 'sightline'] as const;
export type AdaGateKey = (typeof ADA_GATE_KEYS)[number];

export const ADA_GATE_LABELS: Record<AdaGateKey, string> = {
  silhouette: '剪影比例',
  topology: '拓扑接地',
  detail: '工艺细节',
  material: '材质层级',
  sightline: '机位视线',
};

export const ADA_PASS_SCORE = 8.2;
export const ADA_MIN_GATE_SCORE = 7.0;

/**
 * 确定性五闸门评审判定（内化自 GPT-Ada 视觉自审闭环）：
 * 即使模型乐观返回 approved=true，只要总分 < 8.2 或任一闸门 < 7.0，都会强制退回触发自修复。
 */
export function evaluateAdaReview(input: {
  approved: boolean;
  score?: number;
  gates?: ModelReviewGates;
  comment?: string;
  tags?: string[];
}): { review: ModelReview; failedGates: AdaGateKey[] } {
  const gates = input.gates
    ? {
        silhouette: Math.round(input.gates.silhouette * 10) / 10,
        topology: Math.round(input.gates.topology * 10) / 10,
        detail: Math.round(input.gates.detail * 10) / 10,
        material: Math.round(input.gates.material * 10) / 10,
        sightline: Math.round(input.gates.sightline * 10) / 10,
      }
    : undefined;

  const failedGates: AdaGateKey[] = [];
  if (gates) {
    for (const key of ADA_GATE_KEYS) {
      if (gates[key] < ADA_MIN_GATE_SCORE) failedGates.push(key);
    }
  }

  const derivedScore = gates
    ? (gates.silhouette + gates.topology + gates.detail + gates.material + gates.sightline) / 5
    : 8.0;
  const rawScore = input.score ?? derivedScore;
  const score = Math.round(Math.max(1, Math.min(10, rawScore)) * 10) / 10;
  const approved = Boolean(input.approved) && score >= ADA_PASS_SCORE && failedGates.length === 0;

  return {
    review: {
      score,
      approved,
      ...(input.comment ? { comment: input.comment } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(gates ? { gates } : {}),
    },
    failedGates,
  };
}

type Aabb = { min: [number, number, number]; max: [number, number, number] };

function partAabb(part: ModelPart): Aabb {
  const [px, py, pz] = part.position;
  let [sx, sy, sz] = part.size;
  if (part.polarCount && part.polarRadius) {
    const span = part.polarRadius * 2 + Math.max(sx, sz);
    sx = Math.max(sx, span);
    sz = Math.max(sz, span);
  }
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  return {
    min: [px - hx, py - hy, pz - hz],
    max: [px + hx, py + hy, pz + hz],
  };
}

function aabbGap(a: Aabb, b: Aabb): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

/**
 * 确定性三维场景图结构体检（不调用大模型，纯几何不变量检测）：
 * 1) 宏观尺度包络（防塌缩/失控）；
 * 2) 接地与浮空检测（整体接地 + 孤立浮空子部件检测）；
 * 3) 水平圆环朝向与固定壳体误标 rotor 检测；
 * 4) 语义层级分组完整性检测（保证编辑台「对象」先整体后下钻）。
 */
export function auditModelSceneGraph(spec: ModelSpec): string[] {
  const parts = spec.parts;
  if (parts.length === 0) return [];
  const warnings: string[] = [];

  const boxes = parts.map(partAabb);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const b of boxes) {
    if (b.min[0] < minX) minX = b.min[0];
    if (b.min[1] < minY) minY = b.min[1];
    if (b.min[2] < minZ) minZ = b.min[2];
    if (b.max[0] > maxX) maxX = b.max[0];
    if (b.max[1] > maxY) maxY = b.max[1];
    if (b.max[2] > maxZ) maxZ = b.max[2];
  }
  const totalSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  if (totalSpan < 0.08) {
    warnings.push(`整体包络尺寸过小（最长边 ${totalSpan.toFixed(2)}m），请按真实米制或 2.0-2.5m 产品特写比例放大。`);
  }
  if (minY > 0.15) {
    warnings.push(`模型整体悬空（最低点 y=${minY.toFixed(2)}m > 0），请让底座或地面紧贴 y=0。`);
  } else if (minY < -0.5) {
    warnings.push(`模型底部明显埋入地下（最低点 y=${minY.toFixed(2)}m），请将主体底部对齐至 y=0 附近。`);
  }

  const horizRingRe = /(环|圈|底座|光环|颈|领|腰|边|框|口|盘|檐|冠|护圈|外圈|金环|装饰环|ring|collar|bezel|halo|rim|base)/i;
  const nonRotorRe = /(外圈|外壳|护圈|机身|底座|按键|仓|框|环|壳|罩|灯|壳体|bezel|housing|body|dock|shell|ring|rim)/i;

  let groupedCount = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const box = boxes[i]!;
    if (part.group?.trim()) groupedCount += 1;

    if (part.shape === 'torus') {
      const rx = Math.abs(part.rotation[0] % 180);
      const rz = Math.abs(part.rotation[2] % 180);
      const isFlat = (rx >= 65 && rx <= 115) || (rz >= 65 && rz <= 115);
      if (!isFlat && horizRingRe.test(part.name)) {
        warnings.push(`部件「${part.name}」为 torus 且 rotation=[${part.rotation.join(',')}]，当前竖立在 XY 平面可能插穿主体，若为水平圆环请改为 rotation:[90,0,0]。`);
      }
    }
    if (part.role === 'rotor' && nonRotorRe.test(part.name)) {
      warnings.push(`部件「${part.name}」外观为固定外圈/外壳却标记为 role:"rotor"，请改为 role:"default"。`);
    }

    // Check detached floating sub-parts (ignore deliberate ceiling/hanging lights or wall panels)
    if (
      parts.length >= 2 &&
      part.role !== 'light' &&
      part.role !== 'video_screen' &&
      part.role !== 'image_panel' &&
      box.min[1] > minY + 0.28
    ) {
      let minNeighborGap = Infinity;
      for (let j = 0; j < boxes.length; j += 1) {
        if (i === j) continue;
        const g = aabbGap(box, boxes[j]!);
        if (g < minNeighborGap) minNeighborGap = g;
      }
      if (minNeighborGap > 0.25) {
        warnings.push(`部件「${part.name}」与相邻结构脱节浮空（最近间距 ${minNeighborGap.toFixed(2)}m），请调整 position 使各组件紧贴承托。`);
      }
    }
  }

  if (parts.length >= 8 && groupedCount < Math.ceil(parts.length * 0.5)) {
    warnings.push(`共 ${parts.length} 个部件但仅 ${groupedCount} 个设置了语义 group，请按功能总成补充 group 字段以便编辑台先整体后下钻选取。`);
  }

  return warnings.slice(0, 12);
}

export type AdaSceneNodeSummary = {
  name: string;
  role: string;
  center: [number, number, number];
  size: [number, number, number];
};

export type AdaSceneSummary = {
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
    center: [number, number, number];
    size: [number, number, number];
  };
  nodes: AdaSceneNodeSummary[];
};

export type AdaStageDirectionLike = {
  lighting: {
    mood: 'warm_indoor' | 'rainy_night' | 'studio_commercial' | 'bright_day';
    bgColor: string;
    fogDensity: number;
    ambientIntensity: number;
    keyColor: string;
    keyIntensity: number;
    rimColor: string;
    rimIntensity: number;
    bloomIntensity?: number;
  };
  particles: 'none' | 'rain' | 'warm_motes' | 'cool_breeze' | 'spark_droplets';
  particleOrigin?: [number, number, number];
  camera: {
    fov: number;
    keyframes: Array<{
      t: number;
      pos: [number, number, number];
      lookAt: [number, number, number];
    }>;
  };
  actors?: Array<{
    index: number;
    pos: [number, number, number];
    rotY: number;
    scale?: number;
    action?: 'idle' | 'walk' | 'talk' | 'raise' | 'offer' | 'crouch';
    holdPhoneScreen?: boolean;
  }>;
  spinRotors?: boolean;
  heroSpin?: { enabled: boolean; speed?: number; floatAmp?: number };
  screenBounceColor?: string;
};

function pointInsideNode(p: [number, number, number], node: AdaSceneNodeSummary, margin: number): boolean {
  const hx = node.size[0] / 2 + margin;
  const hy = node.size[1] / 2 + margin;
  const hz = node.size[2] / 2 + margin;
  // Ignore huge enclosing room shells (e.g. floor/ceiling/room box > 5m in all axes)
  if (node.size[0] > 5 && node.size[1] > 2.2 && node.size[2] > 5) return false;
  return (
    Math.abs(p[0] - node.center[0]) < hx &&
    Math.abs(p[1] - node.center[1]) < hy &&
    Math.abs(p[2] - node.center[2]) < hz
  );
}

/**
 * 确定性 M4 运镜与演员物理守恒校核（内化自 GPT-Ada 场景图视线/接地守恒）：
 * 1) 相机防穿模/防零视距：若关键帧落入实体部件内部或离 lookAt 过近，沿视线自动退至安全可视位；
 * 2) 演员物理接地与防无故下蹲：强制脚底 y>=0，剧本未明示下蹲时自动纠正 crouch -> idle；
 * 3) 商业影棚防廉价粒子污染：未明示水花/火花时自动清理 studio_commercial 下的 spark_droplets。
 */
export function auditAndRepairStageDirection<T extends AdaStageDirectionLike>(
  direction: T,
  scene?: AdaSceneSummary,
  promptText = '',
): { direction: T; repairs: string[] } {
  const repairs: string[] = [];
  const next: T = structuredClone(direction);

  // 1. Clean stray spark_droplets on clean commercial studio shots unless explicitly scripted
  if (
    next.lighting.mood === 'studio_commercial' &&
    next.particles === 'spark_droplets' &&
    !/(水花|水珠|飞溅|火花|粒子|电光|水洗|splash|spark|droplet)/i.test(promptText)
  ) {
    next.particles = 'none';
    repairs.push('已清理商业影棚中未经剧本请求的 spark_droplets 粒子，避免光球遮挡表面质感。');
  }

  // 2. Actor grounding & anti-unprompted-crouch guardrail
  const allowsCrouch = /(蹲|下蹲|捡|拾起|低身|crouch|kneel|squat)/i.test(promptText);
  if (next.actors?.length) {
    for (const actor of next.actors) {
      if (actor.pos[1] < 0) {
        actor.pos[1] = 0;
        repairs.push(`角色 #${actor.index} 脚底低于地面，已校正至 y=0。`);
      }
      if (actor.action === 'crouch' && !allowsCrouch) {
        actor.action = 'idle';
        repairs.push(`剧本未要求下蹲，已将角色 #${actor.index} 动作由 crouch 校正为站立 idle。`);
      }
    }
  }

  // 3. Camera minimum distance & anti-clipping sightline guard
  const solidNodes = (scene?.nodes ?? []).filter(
    (n) => !/(floor|ground|ceiling|sky|backdrop|cyclorama|plinth|地板|地面|天花板|背景)/i.test(n.name),
  );
  for (let i = 0; i < next.camera.keyframes.length; i += 1) {
    const kf = next.camera.keyframes[i]!;
    let dx = kf.pos[0] - kf.lookAt[0];
    let dy = kf.pos[1] - kf.lookAt[1];
    let dz = kf.pos[2] - kf.lookAt[2];
    let dist = Math.hypot(dx, dy, dz);
    if (dist < 0.35) {
      if (dist < 1e-4) {
        dx = 0;
        dy = 0.25;
        dz = 1.6;
        dist = Math.hypot(dx, dy, dz);
      }
      const scale = 1.4 / dist;
      kf.pos = [
        Number((kf.lookAt[0] + dx * scale).toFixed(3)),
        Number(Math.max(0.2, kf.lookAt[1] + dy * scale).toFixed(3)),
        Number((kf.lookAt[2] + dz * scale).toFixed(3)),
      ];
      repairs.push(`关键帧 #${i + 1} 相机与目标距离过近，已沿视线退至安全拍摄距。`);
      dx = kf.pos[0] - kf.lookAt[0];
      dy = kf.pos[1] - kf.lookAt[1];
      dz = kf.pos[2] - kf.lookAt[2];
      dist = Math.hypot(dx, dy, dz);
    }

    // Push camera outward along (pos - lookAt) if it accidentally spawned inside a solid object
    if (solidNodes.length > 0 && dist > 1e-4) {
      const ux = dx / dist;
      const uy = dy / dist;
      const uz = dz / dist;
      let pushed = false;
      for (let step = 0; step < 6; step += 1) {
        const blocker = solidNodes.find((n) => pointInsideNode(kf.pos, n, 0.1));
        if (!blocker) break;
        const pushStep = Math.max(0.45, Math.min(blocker.size[0], blocker.size[2]) * 0.65);
        kf.pos = [
          Number((kf.pos[0] + ux * pushStep).toFixed(3)),
          Number(Math.max(0.25, kf.pos[1] + uy * pushStep).toFixed(3)),
          Number((kf.pos[2] + uz * pushStep).toFixed(3)),
        ];
        pushed = true;
      }
      if (pushed) {
        repairs.push(`关键帧 #${i + 1} 相机落入实体部件内部，已沿视线自动外移至无遮挡机位。`);
      }
    }
  }

  return { direction: next, repairs };
}
