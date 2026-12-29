import { z } from 'zod';
import { MAX_MODEL_BYTES } from '@vmaker/shared';
import { sniffImage } from './media-files.js';

export class InvalidGlb extends Error {}

const index = z.number().int().nonnegative().safe();
const length = index.positive().max(MAX_MODEL_BYTES);
const image = z.object({ bufferView: index, mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']) });
const sparseView = z.object({ bufferView: index, byteOffset: index.default(0) });
const sparse = z.object({
  count: length, indices: sparseView.extend({ componentType: index }), values: sparseView,
});
const channels = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const bytes = new Map([[5120, 1], [5121, 1], [5122, 2], [5123, 2], [5125, 4], [5126, 4]]);
const document = z.object({
  asset: z.object({ version: z.literal('2.0') }),
  scene: index.default(0),
  scenes: z.array(z.object({ nodes: z.array(index).max(4096) })).min(1).max(64),
  nodes: z.array(z.object({
    name: z.string().optional(), mesh: index.optional(), children: z.array(index).max(4096).optional(),
  })).min(1).max(4096),
  buffers: z.tuple([z.object({ byteLength: length })]),
  bufferViews: z.array(z.object({
    buffer: z.literal(0), byteOffset: index.default(0), byteLength: length,
    byteStride: z.number().int().min(4).max(252).optional(),
  })).max(8192),
  accessors: z.array(z.object({
    bufferView: index.optional(), type: z.enum(['SCALAR', 'VEC2', 'VEC3', 'VEC4', 'MAT2', 'MAT3', 'MAT4']),
    byteOffset: index.default(0), componentType: index, count: length, sparse: sparse.optional(),
  })).max(8192),
  meshes: z.array(z.object({
    primitives: z.array(z.object({ attributes: z.object({ POSITION: index }), indices: index.optional() })).min(1).max(512),
  })).min(1).max(4096),
  images: z.array(image).max(128).default([]),
});
type Document = z.infer<typeof document>;

function requireValid(ok: unknown, hint = 'GLB 格式无效。请导出自包含、未压缩的 glTF 2.0 二进制模型。'): asserts ok {
  if (!ok) throw new InvalidGlb(hint);
}

const unsupported = new Set([
  'EXT_meshopt_compression', 'KHR_meshopt_compression', 'KHR_draco_mesh_compression', 'KHR_texture_basisu',
  'EXT_mesh_gpu_instancing',
]);

function parseJson(bytes: Buffer) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const data = JSON.parse(json, (key, value) => {
    requireValid(key !== 'uri', '请将所有纹理和缓冲区打包进 GLB，不要包含外部链接。');
    requireValid(!unsupported.has(key) && !(typeof value === 'string' && unsupported.has(value)),
      '请关闭 Draco、Meshopt、KTX2 压缩及 GPU 实例化后重新导出 GLB。');
    requireValid(key !== '__proto__' && key !== 'constructor' && key !== 'prototype');
    return value;
  });
  return document.parse(data);
}

function inspectGeometry(doc: Document) {
  for (const view of doc.bufferViews) requireValid(view.byteOffset + view.byteLength <= doc.buffers[0].byteLength);
  let allocation = 0;
  for (const item of doc.accessors) {
    const width = bytes.get(item.componentType);
    requireValid(width);
    const row = channels[item.type] * width;
    if (item.bufferView !== undefined) {
      const view = doc.bufferViews[item.bufferView];
      requireValid(view);
      const stride = view.byteStride ?? row;
      requireValid(stride >= row && item.byteOffset + stride * (item.count - 1) + row <= view.byteLength);
    }
    if (item.sparse) {
      const { indices, values, count } = item.sparse;
      requireValid(count <= item.count && [5121, 5123, 5125].includes(indices.componentType));
      requireValid(indices.byteOffset + count * bytes.get(indices.componentType)! <= doc.bufferViews[indices.bufferView]?.byteLength);
      requireValid(values.byteOffset + count * row <= doc.bufferViews[values.bufferView]?.byteLength);
    }
    allocation += item.count * row;
  }
  requireValid(allocation <= 128 * 1024 * 1024, '模型顶点数据过多，请简化后导入。');
  return doc.meshes.map(mesh => mesh.primitives.reduce((sum, primitive) => {
    const position = doc.accessors[primitive.attributes.POSITION];
    requireValid(position?.type === 'VEC3' && position.count > 0);
    if (primitive.indices === undefined) return sum + position.count;
    const indices = doc.accessors[primitive.indices];
    requireValid(indices?.type === 'SCALAR' && [5121, 5123, 5125].includes(indices.componentType));
    return sum + indices.count;
  }, 0));
}

function inspectScene(doc: Document, sizes: number[]) {
  requireValid(doc.scenes[doc.scene]);
  let total = 0;
  const seen = new Set<number>();
  function visit(i: number, depth: number) {
    const node = doc.nodes[i];
    requireValid(node && depth <= 64 && !seen.has(i), 'GLB 节点层级无效或嵌套过深。');
    seen.add(i);
    if (node.mesh !== undefined) {
      requireValid(sizes[node.mesh]);
      total += sizes[node.mesh];
      requireValid(total <= 9_000_000, '模型过于复杂，请简化网格后再导入。');
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  }
  for (const scene of doc.scenes) {
    seen.clear();
    for (const root of scene.nodes) visit(root, 1);
    if (scene === doc.scenes[doc.scene]) requireValid(total > 0, '模型默认场景中没有可见网格。');
    total = 0;
  }
}

function textureSize(data: Buffer, type: string): [number, number] {
  if (type === 'image/png') {
    requireValid(data.toString('latin1', 12, 16) === 'IHDR');
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (type === 'image/webp') {
    const chunk = data.toString('latin1', 12, 16);
    if (chunk === 'VP8X') return [1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3)];
    if (chunk === 'VP8 ') return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    requireValid(chunk === 'VP8L');
    const bits = data.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  // JPEG 画幅信息在 SOF 段，前面可有任意数量的 EXIF 或量化表。
  let at = 2;
  while (at < data.length && data[at] === 0xff) {
    while (data[at] === 0xff) at++;
    const marker = data[at++];
    const span = data.readUInt16BE(at);
    requireValid(span >= 2 && at + span <= data.length);
    if (marker >= 0xc0 && marker <= 0xc3 && span >= 8) return [data.readUInt16BE(at + 5), data.readUInt16BE(at + 3)];
    at += span;
  }
  throw new InvalidGlb('无法读取 JPEG 纹理的尺寸。');
}

function inspectImages(doc: Document, bin: Buffer) {
  let total = 0, pixels = 0;
  for (const image of doc.images) {
    const view = doc.bufferViews[image.bufferView];
    requireValid(view);
    const data = bin.subarray(view.byteOffset, view.byteOffset + view.byteLength);
    requireValid('image/' + sniffImage(data) === image.mimeType, '只接受内嵌的 PNG、JPEG 或 WebP 纹理。');
    total += data.length;
    const [width, height] = textureSize(data, image.mimeType);
    pixels += width * height;
    requireValid(width && height && width <= 8192 && height <= 8192 && pixels <= 64 * 1024 * 1024,
      '模型纹理过大，请将单边缩至 8192 像素以内，总像素不超过四张 4096×4096 贴图。');
  }
  requireValid(total <= MAX_MODEL_BYTES);
}

/** 只接受一个 JSON 块和一个内嵌 BIN 块。读取前校验偏移，禁止解析器自行加载文件或网址。 */
export function validateGlb(data: Buffer) {
  try {
    requireValid(data.length >= 28 && data.length <= MAX_MODEL_BYTES && data.length % 4 === 0);
    requireValid(data.toString('latin1', 0, 4) === 'glTF' && data.readUInt32LE(4) === 2 && data.readUInt32LE(8) === data.length);
    const end = 20 + data.readUInt32LE(12);
    requireValid(end % 4 === 0 && end <= 2 * 1024 * 1024 && end + 8 <= data.length);
    requireValid(data.toString('latin1', 16, 20) === 'JSON' && data.toString('latin1', end + 4, end + 8) === 'BIN\0');
    const bin = data.subarray(end + 8);
    requireValid(data.readUInt32LE(end) === bin.length);
    const doc = parseJson(data.subarray(20, end));
    const pad = bin.length - doc.buffers[0].byteLength;
    requireValid(pad >= 0 && pad <= 3);
    inspectScene(doc, inspectGeometry(doc));
    inspectImages(doc, bin);
    return doc.nodes;
  } catch (err) {
    if (err instanceof InvalidGlb) throw err;
    throw new InvalidGlb('无法识别模型，请使用内嵌纹理和完整网格的 GLB 2.0 文件。');
  }
}
