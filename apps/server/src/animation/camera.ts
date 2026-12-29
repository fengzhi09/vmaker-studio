import type { Camera } from '@vmaker/shared';

// 距离（米）和垂直视角（度）按现有角色的身高与舞台比例配对。
const framing = { 远景: [10, 41], 全景: [3.9, 36], 中景: [2.85, 34], 近景: [1.65, 28], 特写: [1.12, 24] };
const pitch = { 平视: 0, 仰拍: -9, 俯拍: 19, 高位俯拍: 46 };
const depth = { 浅焦: 5, 深焦: 0 };
export const sun = {
  晨雾侧光: [0.23, -0.85, 0.22, -0.45, 0.073],
  正午顺光: [0.4, 0.1, 1, 0.52, 0.018],
  夕阳逆光: [0.92, 0.16, 0.16, -1, 0.045],
  冷调侧光: [0.03, 1, 0.56, 0.12, 0.034],
  暖调侧光: [0.8, -1, 0.36, 0.13, 0.025],
};

const degrees = 180 / Math.PI;
function orbit(op: string, values: number[]) {
  if (op === 'orbit') return values;
  const [ex, ey, ez, x, y, z, fov, focus] = values;
  const dx = ex - x, dy = ey - y, dz = ez - z;
  return [x, y, z, Math.atan2(dx, dz) * degrees, Math.atan2(dy, Math.hypot(dx, dz)) * degrees,
    Math.hypot(dx, dy, dz), fov, focus];
}

/** 保留动画程序给出的主体看点。指定运镜时以首帧为基准，避免叠加两条轨迹。 */
export function cameraView(camera: Camera, op: string, current: number[], opening: number[] | undefined, t: number) {
  const [x, y, z] = orbit(op, camera.move === '固定' && opening ? opening : current);
  const [, , , yaw, tilt, radius, lens, focus] = orbit(op, opening ?? current);
  const [distance, fov] = camera.framing ? framing[camera.framing] : [radius, lens];
  const progress = t * t * (3 - 2 * t);
  const push = camera.move === '缓推' ? 1 - progress : camera.move === '后拉' ? progress : 0;
  const d = Math.max(0.06, distance * (1 + 0.22 * push));
  const pan = camera.move === '弧移' ? 24 * progress : 0;
  // 仰拍时脚架不能沉入江面。
  const minimumTilt = Math.asin(Math.max(-1, Math.min(1, (0.08 - y) / d))) * degrees;
  const angle = Math.max(minimumTilt, camera.angle ? pitch[camera.angle] : tilt);
  return [x, y, z, yaw + pan, angle, d, fov, camera.focus ? depth[camera.focus] : focus];
}
