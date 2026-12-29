// 写出带皮肤和六段动作的 GLB。材质、贴图、采样器沿用输入，网格换成蒙皮后的版本；长袍与通用分支共用同一写出框架。
import { reject, type Glb, type Json } from './glb.js';
import type { Piece } from './biped-mesh.js';
import { CLIPS, FPS, FRAMES, type Clip } from './motion.js';
import type { Bone } from './rig.js';
import type { Skinned } from './skin.js';

const CHANNELS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
type Data = Float32Array | Uint16Array | Uint32Array;

/** 输出缓冲：数据依次追加进同一个 BIN 块，每段各占一个视图，最后拼成 GLB。 */
class Writer {
  chunks: Uint8Array[] = [];
  length = 0;
  json: Json;
  constructor(source: Glb, generator: string, named: boolean) {
    this.json = {
      asset: { version: '2.0', generator }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [],
      skins: [], animations: [], materials: source.json.materials, textures: source.json.textures, samplers: source.json.samplers,
      images: [], bufferViews: [], accessors: [], buffers: [],
    };
    const { json } = this;
    const kept = (source.json.extensionsUsed ?? []).filter((name: string) => /material|texture/i.test(name));
    if (kept.length) json.extensionsUsed = kept;
    for (const image of source.json.images ?? []) {
      const view = source.json.bufferViews[image.bufferView];
      const start = view.byteOffset ?? 0;
      json.images.push({
        ...(named && image.name ? { name: image.name } : {}), mimeType: image.mimeType,
        bufferView: this.add(source.bin.subarray(start, start + view.byteLength)),
      });
    }
  }
  add(bytes: Uint8Array) {
    while (this.length % 4) { this.chunks.push(new Uint8Array(1)); this.length++; }
    this.json.bufferViews.push({ buffer: 0, byteOffset: this.length, byteLength: bytes.byteLength });
    this.chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    this.length += bytes.byteLength;
    return this.json.bufferViews.length - 1;
  }
  accessor(type: string, componentType: number, data: Data, bounds?: boolean) {
    const count = data.length / CHANNELS[type];
    const item: Json = { bufferView: this.add(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)), componentType, count, type };
    if (bounds) {
      const min: number[] = [], max: number[] = [];
      for (let c = 0; c < CHANNELS[type]; c++) {
        let low = Infinity, high = -Infinity;
        for (let i = c; i < data.length; i += CHANNELS[type]) { low = Math.min(low, data[i]); high = Math.max(high, data[i]); }
        min.push(low); max.push(high);
      }
      item.min = min; item.max = max;
    }
    this.json.accessors.push(item);
    return this.json.accessors.length - 1;
  }
  file(): Buffer {
    this.json.buffers.push({ byteLength: this.length });
    let text = Buffer.from(JSON.stringify(this.json), 'utf8');
    text = Buffer.concat([text, Buffer.alloc((4 - text.length % 4) % 4, 0x20)]);
    while (this.length % 4) { this.chunks.push(new Uint8Array(1)); this.length++; }
    const bin = Buffer.concat(this.chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
    const header = Buffer.alloc(28);
    header.write('glTF', 0, 'latin1'); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + text.length + bin.length, 8);
    header.writeUInt32LE(text.length, 12); header.write('JSON', 16, 'latin1');
    header.writeUInt32LE(bin.length, 20); header.write('BIN\0', 24, 'latin1');
    return Buffer.concat([header.subarray(0, 20), text, header.subarray(20), bin]);
  }
}

/** 骨架、蒙皮和动作。骨骼节点只带相对父骨骼的静止位移，根骨骼直接挂在默认场景下。 */
function skeleton(out: Writer, bones: Bone[], clips: Clip[], skin: string, times: (clip: Clip) => Float32Array) {
  const { json } = out;
  const joints = bones.map(bone => {
    const parent = bones[bone.parent];
    const id = json.nodes.length;
    json.nodes.push({
      name: bone.name,
      translation: [0, 1, 2].map(a => bone.rest[a] - (parent ? parent.rest[a] : 0)),
    });
    if (parent) (json.nodes[bone.parent + 1].children ??= []).push(id);
    return id;
  });
  json.scenes[0].nodes.push(joints[0]);
  const bind = new Float32Array(bones.length * 16);
  bones.forEach((bone, j) => {
    bind.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -bone.rest[0], -bone.rest[1], -bone.rest[2], 1], 16 * j);
  });
  json.skins.push({ name: skin, inverseBindMatrices: out.accessor('MAT4', 5126, bind), joints, skeleton: joints[0] });
  for (const clip of clips) {
    const animation: Json = { name: clip.name, samplers: [], channels: [] };
    const stamp = times(clip);
    bones.forEach((_, j) => {
      for (const [path, data, type] of [
        ['rotation', clip.bones[j].rotation, 'VEC4'], ['translation', clip.bones[j].translation, 'VEC3'],
      ] as const) {
        const sampler = animation.samplers.length;
        animation.samplers.push({ input: out.accessor('SCALAR', 5126, stamp, true), output: out.accessor(type, 5126, data), interpolation: 'LINEAR' });
        animation.channels.push({ sampler, target: { node: joints[j], path } });
      }
    });
    json.animations.push(animation);
  }
}

/** 长袍分支：单网格、单材质。 */
export function encode(source: Glb, material: number, mesh: Skinned, bones: Bone[], clips: Clip[]): Buffer {
  const out = new Writer(source, 'vmaker robe rig', false), { json } = out;
  json.meshes.push({
    name: 'RobeFigure',
    primitives: [{
      attributes: {
        POSITION: out.accessor('VEC3', 5126, mesh.position, true), NORMAL: out.accessor('VEC3', 5126, mesh.normal),
        ...(mesh.uv ? { TEXCOORD_0: out.accessor('VEC2', 5126, mesh.uv) } : {}),
        JOINTS_0: out.accessor('VEC4', 5123, mesh.joints), WEIGHTS_0: out.accessor('VEC4', 5126, mesh.weights),
      },
      indices: out.accessor('SCALAR', 5125, mesh.index), material, mode: 4,
    }],
  });
  json.scenes[0].nodes.push(json.nodes.length);
  json.nodes.push({ name: 'RobeFigure', mesh: 0, skin: 0 });
  const times = Float32Array.from({ length: FRAMES }, (_, i) => i / FPS);
  skeleton(out, bones, CLIPS.map(name => clips.find(item => item.name === name)!), 'Robe', () => times);
  return out.file();
}

/** 通用分支：每个 piece 写成共享同一蒙皮的三角面图元，各自保留材质、颜色、贴图坐标和名称。 */
export function encodeBiped(source: Glb, parts: Piece[], joints: Uint16Array, weights: Float32Array, bones: Bone[], clips: Clip[]): Buffer {
  const total = parts.reduce((sum, piece) => sum + piece.position.length / 3, 0);
  if (!parts.length || !bones.length || joints.length !== 4 * total || weights.length !== 4 * total) reject('蒙皮或骨骼数据为空，或与顶点数量不一致。');
  if (bones.some((bone, j) => bone.rest.length < 3 || ![0, 1, 2].every(a => Number.isFinite(bone.rest[a])) || (j ? bone.parent < 0 || bone.parent >= j : bone.parent !== -1))) {
    reject('骨骼层级无效：父骨必须排在前面，且只有一根根骨。');
  }
  if (joints.some(joint => joint >= bones.length)) reject('蒙皮引用了不存在的骨骼。');
  for (const clip of clips) {
    if (!Number.isInteger(clip.frames) || !(clip.frames > 0) || clip.bones.length !== bones.length
      || clip.bones.some(bone => bone.rotation.length !== 4 * clip.frames || bone.translation.length !== 3 * clip.frames)) {
      reject('动作数据与骨骼数量不一致。');
    }
  }
  for (const image of source.json.images ?? []) {
    const view = source.json.bufferViews?.[image.bufferView];
    const start = view?.byteOffset ?? 0;
    if (!view || !(view.byteLength > 0) || start + view.byteLength > source.bin.length) reject('GLB 图片数据越界或损坏。');
  }
  const out = new Writer(source, 'vmaker biped rig', true);
  let offset = 0;
  const primitives = parts.map(piece => {
    const count = piece.position.length / 3;
    if (!Number.isInteger(count) || piece.normal.length !== 3 * count || (piece.uv && piece.uv.length !== 2 * count)
      || (piece.color && piece.color.length !== 4 * count) || piece.index.length % 3 !== 0 || piece.index.some(v => v >= count)) {
      reject('图元的顶点或索引数据不一致。');
    }
    if (piece.material !== undefined && !source.json.materials?.[piece.material]) reject('图元引用了不存在的材质。');
    const attributes: Json = {
      POSITION: out.accessor('VEC3', 5126, piece.position, true), NORMAL: out.accessor('VEC3', 5126, piece.normal),
    };
    if (piece.uv) attributes.TEXCOORD_0 = out.accessor('VEC2', 5126, piece.uv);
    if (piece.color) attributes.COLOR_0 = out.accessor('VEC4', 5126, piece.color);
    attributes.JOINTS_0 = out.accessor('VEC4', 5123, joints.subarray(4 * offset, 4 * (offset + count)));
    attributes.WEIGHTS_0 = out.accessor('VEC4', 5126, weights.subarray(4 * offset, 4 * (offset + count)));
    offset += count;
    const primitive: Json = { attributes, indices: out.accessor('SCALAR', 5125, piece.index), mode: 4 };
    if (piece.material !== undefined) primitive.material = piece.material;
    // glTF 的图元没有 name 字段，名称放进 extras。
    if (piece.name) primitive.extras = { name: piece.name };
    return primitive;
  });
  out.json.meshes.push({ name: 'BipedFigure', primitives });
  out.json.scenes[0].nodes.push(out.json.nodes.length);
  out.json.nodes.push({ name: 'BipedFigure', mesh: 0, skin: 0 });
  skeleton(out, bones, clips, 'Biped', clip => Float32Array.from({ length: clip.frames }, (_, i) => i / FPS));
  return out.file();
}
