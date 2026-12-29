// glTF 2.0 二进制的只读解析。所有偏移先核对再读取，不交给任何会自行加载文件的解析器。
export type Json = Record<string, any>;
export type Glb = { json: Json; bin: Buffer };
export type Mesh = { position: Float32Array; normal: Float32Array; uv: Float32Array | null; index: Uint32Array };

export class RigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'RigError';
  }
}

export function reject(message: string, code = 'UNSUPPORTED'): never {
  throw new RigError(code, message);
}

const WIDTH: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const CHANNELS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const FORBIDDEN = new Set(['EXT_meshopt_compression', 'KHR_meshopt_compression', 'KHR_draco_mesh_compression',
  'KHR_texture_basisu', 'EXT_mesh_gpu_instancing', 'KHR_lights_punctual', 'EXT_mesh_features']);
export const MAX_INPUT_BYTES = 300 * 1024 * 1024;

function view(json: Json, index: number, bin: Buffer, bytes: number) {
  const item = json.bufferViews?.[index];
  if (!item || item.buffer !== 0) reject('GLB 缓冲区视图无效。');
  const start = item.byteOffset ?? 0;
  if (!Number.isInteger(start) || start < 0 || bytes > item.byteLength || start + bytes > bin.length) {
    reject('GLB 几何数据越界或损坏。');
  }
  return { start, stride: item.byteStride ?? 0 };
}

/** 按访问器取出紧密排列的数值，已处理 byteStride 与 byteOffset。 */
export function accessor(glb: Glb, index: number, type: string, componentType: number): {
  data: Float32Array | Uint32Array | Uint16Array | Uint8Array; count: number; width: number;
} {
  const item = glb.json.accessors?.[index];
  if (!item || item.sparse) reject('暂不支持稀疏访问器，请导出完整顶点数据。');
  if (item.type !== type || item.componentType !== componentType || item.bufferView === undefined) {
    reject(`访问器 ${index} 应为 ${type}，当前布局不受支持。`);
  }
  const width = CHANNELS[type];
  const bytes = WIDTH[componentType];
  const count = item.count;
  if (!(count > 0) || count > 64_000_000) reject('GLB 顶点数量无效。');
  const offset = item.byteOffset ?? 0;
  const row = width * bytes;
  const { start, stride } = view(glb.json, item.bufferView, glb.bin, offset + row);
  const full = offset + Math.max(row, stride) * (count - 1) + row;
  view(glb.json, item.bufferView, glb.bin, full);
  const begin = start + offset;
  const step = stride || row;
  const pack = componentType === 5126 ? Float32Array : componentType === 5125 ? Uint32Array
    : componentType === 5123 ? Uint16Array : Uint8Array;
  if (step === row && (begin % bytes === 0 || bytes === 1)) {
    return { data: new pack(glb.bin.buffer as ArrayBuffer, glb.bin.byteOffset + begin, count * width), count, width };
  }
  const data = new pack(count * width);
  const read = componentType === 5126 ? (o: number) => glb.bin.readFloatLE(o)
    : componentType === 5125 ? (o: number) => glb.bin.readUInt32LE(o)
    : componentType === 5123 ? (o: number) => glb.bin.readUInt16LE(o) : (o: number) => glb.bin.readUInt8(o);
  for (let i = 0; i < count * width; i++) data[i] = read(begin + Math.floor(i / width) * step + (i % width) * bytes);
  return { data, count, width };
}

export function parseGlb(data: Buffer): Glb {
  if (data.length < 28 || data.length % 4 !== 0 || data.length > MAX_INPUT_BYTES) reject('GLB 文件长度无效。');
  if (data.toString('latin1', 0, 4) !== 'glTF' || data.readUInt32LE(4) !== 2 || data.readUInt32LE(8) !== data.length) {
    reject('不是 glTF 2.0 二进制文件。');
  }
  const jsonLength = data.readUInt32LE(12);
  const end = 20 + jsonLength;
  if (jsonLength % 4 !== 0 || jsonLength > 2 * 1024 * 1024 || end + 8 > data.length || data.toString('latin1', 16, 20) !== 'JSON') {
    reject('GLB 的 JSON 块无效。');
  }
  let json: Json;
  try {
    json = JSON.parse(data.toString('utf8', 20, end), (key, value) => {
      if (key === 'uri') reject('请把纹理和缓冲区打包进 GLB，不要包含外部链接。');
      if (key === '__proto__' || key === 'constructor') reject('GLB 包含不允许的字段。');
      return value;
    });
  } catch (err) {
    if (err instanceof RigError) throw err;
    reject('GLB 的 JSON 块不是有效数据。');
  }
  if (data.toString('latin1', end + 4, end + 8) !== 'BIN\0' || data.readUInt32LE(end) !== data.length - end - 8) {
    reject('GLB 必须恰好包含一个内嵌 BIN 块。');
  }
  const bin = data.subarray(end + 8);
  const length = json.buffers?.[0]?.byteLength;
  if (!Array.isArray(json.buffers) || json.buffers.length !== 1 || !(length > 0) || bin.length - length > 3) {
    reject('GLB 缓冲区声明与文件不符。');
  }
  for (const name of [...(json.extensionsRequired ?? []), ...(json.extensionsUsed ?? [])]) {
    if (FORBIDDEN.has(name)) reject(`暂不支持扩展 ${name}，请关闭压缩或实例化后重新导出。`);
  }
  return { json, bin };
}

/** 把任意 5121/5123/5125 标量或 u32 数组读成 u32。 */
export function asUint32(data: Uint8Array | Uint16Array | Uint32Array, width: number): Uint32Array {
  return data instanceof Uint32Array && width === 1 ? data : Uint32Array.from(data as ArrayLike<number>);
}
