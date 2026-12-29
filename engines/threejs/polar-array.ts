import * as THREE from 'three';
import { polarArrayItemTransform } from './stage-rig.js';

export type PolarArrayGroupInput = {
  name: string;
  childNamePrefix: string;
  position: [number, number, number];
  rotationDeg: [number, number, number];
  shape?: string;
  count: number;
  radius: number;
  tiltDeg: number;
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  userData?: Record<string, unknown>;
};

/**
 * 声明式极轴阵列的唯一构建器：阵列组自身应用部件 position/rotation，子项按共享几何实例化。
 * cylinder/cone 的 polarTilt 走真实径向倾角，box 等保持旧 yaw 语义；计数与三角形预算不变（共享几何）。
 */
export function buildPolarArrayGroup(input: PolarArrayGroupInput): THREE.Group {
  const arrGroup = new THREE.Group();
  arrGroup.name = input.name;
  arrGroup.position.set(input.position[0], input.position[1], input.position[2]);
  arrGroup.rotation.set(
    THREE.MathUtils.degToRad(input.rotationDeg[0]),
    THREE.MathUtils.degToRad(input.rotationDeg[1]),
    THREE.MathUtils.degToRad(input.rotationDeg[2]),
  );
  const count = Math.max(1, Math.round(input.count));
  for (let k = 0; k < count; k++) {
    const item = new THREE.Mesh(input.geometry, input.material);
    item.name = `${input.childNamePrefix}_${k + 1}`;
    const tf = polarArrayItemTransform({
      shape: input.shape,
      index: k,
      count,
      radius: input.radius,
      tiltDeg: input.tiltDeg,
    });
    item.position.set(tf.position[0], tf.position[1], tf.position[2]);
    item.quaternion.set(tf.quaternion[0], tf.quaternion[1], tf.quaternion[2], tf.quaternion[3]);
    arrGroup.add(item);
  }
  if (input.userData) arrGroup.userData = { ...arrGroup.userData, ...input.userData };
  return arrGroup;
}
