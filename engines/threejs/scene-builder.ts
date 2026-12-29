import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { extrudeGeometryPlan, latheGeometryPlan, profileBounds } from '../../packages/shared/src/profile-geometry';
import type { DetailLevel } from '../../packages/shared/src/detail';
import { MASTER_PROFILES } from '../../packages/shared/src/master-profile';
import {
  DEFAULT_MAX_SEGMENTS,
  DEG_TO_RAD,
  adaptiveCurveByParams,
  chordSagitta,
  createPartAudit,
  createSceneAudit,
  roundedBoxCornerTessellation,
  tessellateArc,
  uniformCurveTessellation,
  type ArcTessellationOptions,
  type MasterAuditCheck,
  type PartMasterAudit,
  type SceneAuditPart,
  type SceneMasterAudit,
} from './mesh-tessellation';
import {
  SCENE_JSON_BYTES_BUDGET,
  SCENE_SIZE_BUDGET,
  SCENE_VERTEX_BYTES_BUDGET,
  gltfPrimitiveSize,
  planGeometryBudget,
  polarInstanceCount,
  utf8ByteLength,
  type GeometryBudgetPart,
} from './mesh-budget';
import {
  createStudioLightformerEnv,
  makeConcentricBrushedBump,
  makeContactShadowTexture,
  makeMicroGrainMaps,
  makeStudioBackdropTexture,
} from './studio-env.js';
import { fitPropAssembly } from './assembly-fit.js';
import { BRISTLE_TUFT_STRAND_COUNT, bristleStrandRadius, buildBristleTuftGeometry, isBristleTuftPart } from './brush-geometry.js';
import { buildPolarArrayGroup } from './polar-array.js';
import {
  FACE_DENSITY_HARD_MAX_TRIANGLES,
  FACE_DENSITY_LOCAL_MAX,
  FACE_DENSITY_REGIONS,
  FACE_DENSITY_TARGET,
  FACE_DENSITY_TOLERANCE,
  buildFaceDensitySummary,
  planFaceBudget,
  validateDensityHints,
  type DensityHint,
  type FaceBudgetPartKind,
  type FaceDensityRegion,
  type FaceDensitySummary,
} from './face-budget';
import { buildDensityShell, type DensityShellRegion } from './density-shell.js';
import { buildDensityBrush } from './density-brush.js';
import {
  gradeDensity,
  type DensityDesign,
  type DensityGradeInput,
  type DensityProfile,
} from '../../packages/shared/src/density-grade';

type PartMaterial =
  | 'default' | 'wood' | 'brick' | 'tile' | 'fabric' | 'glass' | 'metal' | 'cobble'
  | 'anodized_metal' | 'cnc_steel' | 'champagne_gold' | 'matte_elastomer'
  | 'optical_glass' | 'piano_lacquer' | 'velvet';
type PartRole = 'default' | 'video_screen' | 'image_panel' | 'rotor' | 'light';

const DESIGN_PATH_HARD_MAX_TRIANGLES = 1_980_000;

function isTrustedExtrudeProfile(profile: unknown): profile is Array<[number, number]> {
  if (!Array.isArray(profile) || profile.length < 3) return false;
  let area = 0;
  for (let i = 0; i < profile.length; i++) {
    const a = profile[i];
    const b = profile[(i + 1) % profile.length];
    if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return false;
    const ax = Number(a[0]); const ay = Number(a[1]);
    const bx = Number(b[0]); const by = Number(b[1]);
    if (![ax, ay, bx, by].every((v) => Number.isFinite(v))) return false;
    area += ax * by - bx * ay;
  }
  return Math.abs(area) / 2 > 1e-10;
}

/** 新设计路径的第三类可重采样零件：可信 profile、可见像素的其余区域硬表面 extrude 薄板。 */
function isResampleThinPanelPart(
  part: { shape?: unknown; role?: unknown; size?: unknown; profile?: unknown; bevel?: unknown },
  region: string,
  pixels: number,
): boolean {
  if (region !== 'other' || !(pixels > 0)) return false;
  if (part.shape !== 'extrude') return false;
  const role = String(part.role ?? '');
  if (role === 'rotor' || role === 'bristle_tuft') return false;
  if (!isTrustedExtrudeProfile(part.profile)) return false;
  const size = Array.isArray(part.size) && part.size.length === 3
    ? part.size.map(Number) : [1, 1, 1];
  if (size.some((v) => !Number.isFinite(v) || v <= 0)) return false;
  const profile = part.profile;
  const plan = extrudeGeometryPlan(profile, size, part.bevel as number | undefined);
  if (!plan.points || plan.points.length < 3) return false;
  let width: number;
  let height: number;
  let thickness: number;
  if (plan.metricXY) {
    const b = profileBounds(profile.map(([x, y]) => [Number(x), Number(y)] as [number, number]));
    width = b.width;
    height = b.height;
    thickness = Math.max(0.008, size[2]!);
  } else {
    width = size[0]!;
    height = size[1]!;
    thickness = Math.max(0.008, size[2]!);
  }
  if (!(width > 1e-4) || !(height > 1e-4) || !(thickness > 0)) return false;
  // 薄板：厚度相对平面尺寸足够小，避免把块体/机壳误作面板。
  return thickness <= 0.35 * Math.min(width, height);
}
export type { DetailLevel };

export type DetailProfile = {
  /** 程序纹理分辨率与纹理细节档位（几何细分改由 ADR-006 MASTER_PROFILES + 每部件自适应完成）。 */
  texSize: number; woodPlanks: number; woodGrains: number;
  brickRows: number; brickCols: number;
  tileCols: number; tileRows: number;
  fabricStep: number; cobbleRows: number; cobbleCols: number;
  /** 0=轻量少纹理 1=标准微纹理 2=超高附加微纹理与高光细节 */
  microDetail: 0 | 1 | 2;
};

// 四档程序纹理独立精细度；几何母版分段由 ADR-006 MASTER_PROFILES 按单个部件自适应计算。
export const DETAIL_PROFILES: Record<DetailLevel, DetailProfile> = {
  low: {
    texSize: 256, woodPlanks: 5, woodGrains: 5, brickRows: 8, brickCols: 4,
    tileCols: 3, tileRows: 4, fabricStep: 6, cobbleRows: 8, cobbleCols: 6, microDetail: 0,
  },
  medium: {
    texSize: 512, woodPlanks: 8, woodGrains: 10, brickRows: 14, brickCols: 7,
    tileCols: 4, tileRows: 6, fabricStep: 4, cobbleRows: 14, cobbleCols: 10, microDetail: 1,
  },
  high: {
    texSize: 768, woodPlanks: 10, woodGrains: 14, brickRows: 18, brickCols: 9,
    tileCols: 5, tileRows: 8, fabricStep: 3, cobbleRows: 18, cobbleCols: 13, microDetail: 1,
  },
  ultra: {
    texSize: 1024, woodPlanks: 12, woodGrains: 18, brickRows: 24, brickCols: 12,
    tileCols: 6, tileRows: 10, fabricStep: 2, cobbleRows: 24, cobbleCols: 16, microDetail: 2,
  },
};

function profileOf(detail?: DetailLevel): DetailProfile {
  return DETAIL_PROFILES[detail && detail in DETAIL_PROFILES ? detail : 'medium'];
}

type PartSpec = {
  name?: string;
  group?: string;
  shape?: 'box' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'rounded_box' | 'lathe' | 'extrude' | 'tube';
  color?: string;
  position?: [number, number, number];
  size?: [number, number, number];
  rotation?: [number, number, number];
  roughness?: number;
  metalness?: number;
  emissive?: string;
  emissiveIntensity?: number;
  material?: PartMaterial;
  role?: PartRole;
  bevel?: number;
  profile?: Array<[number, number]>;
  path?: Array<[number, number, number]>;
  tubeRadius?: number;
  polarCount?: number;
  polarRadius?: number;
  polarTilt?: number;
  /** 参考图中该部件的归一化估算区域（左上到右下），仅用于服务端参考图细节增强。 */
  refBox?: [number, number, number, number];
  /** 服务端对已校验参考图原尺寸像素的实测记录；只有合法 v1 记录才参与曲面增强。 */
  referenceDetail?: ReferenceDetailSpec;
  /** 原生正视图主体像素与局部复杂度提示；仅超高精度新建道具由装配阶段写入。 */
  densityHint?: DensityHint;
};

type ReferenceDetailSpec = {
  schema?: string;
  referenceId?: string;
  imageSize?: [number, number];
  box?: [number, number, number, number];
  regionSize?: [number, number];
  sharpness?: number;
  edgeSharpness?: number;
  fineEnergy?: number;
  edgeDensity?: number;
  crispness?: number;
  detailScore?: number;
  boost?: number;
};

type BuildInput = {
  name?: string;
  color?: string;
  panelImageDataUrls?: string[];
  spec?: { parts?: PartSpec[]; densityDesign?: DensityDesign };
  detail?: DetailLevel;
};

function designShellSurface(profile: DensityProfile, design: DensityDesign): {
  roughness: number; metalness: number; clearcoat: number;
} {
  const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
  const mapped = design.gloss === 'matte' ? 0.8 : design.gloss === 'satin' ? 0.48 : design.gloss === 'glossy' ? 0.16 : undefined;
  let roughness = mapped === undefined ? profile.roughness : mapped;
  let metalness = profile.metalness;
  let clearcoat = profile.clearcoat;
  if (design.style === 'cartoon') {
    roughness = roughness + 0.06;
    clearcoat *= 0.7;
    metalness *= 0.85;
  } else if (design.style === 'realistic') {
    roughness = roughness * 0.92 - 0.02;
    clearcoat = clearcoat * 1.1 + 0.03;
    metalness = metalness * 1.05 + 0.02;
  }
  return { roughness: clamp01(roughness), metalness: clamp01(metalness), clearcoat: clamp01(clearcoat) };
}

let cachedBodyGrain: ReturnType<typeof makeMicroGrainMaps> | undefined;
let cachedGripGrain: ReturnType<typeof makeMicroGrainMaps> | undefined;
let cachedCncBump: THREE.CanvasTexture | undefined;

function getBodyGrain() {
  return (cachedBodyGrain ??= makeMicroGrainMaps(101, 0.35, 0.28, 4));
}
function getGripGrain() {
  return (cachedGripGrain ??= makeMicroGrainMaps(202, 0.8, 0.72, 4));
}
function getCncBump() {
  return (cachedCncBump ??= makeConcentricBrushedBump());
}

function makeCanvasTexture(
  w: number,
  h: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  repeatX = 1,
  repeatY = 1,
  srgb = true,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  draw(ctx, w, h);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

async function loadDataUrlTexture(dataUrl: string): Promise<THREE.Texture | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = 512;
      c.height = 288;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      resolve(tex);
    };
    img.onerror = () => resolve(undefined);
    img.src = dataUrl;
  });
}

function makeWoodTexture(baseHex: string, profile: DetailProfile, rx = 2, ry = 2): { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const base = new THREE.Color(baseHex || '#7a5233');
  const size = profile.texSize;
  const sub = Math.max(64, Math.round(size / 2));
  const planks = profile.woodPlanks;
  const grains = profile.woodGrains;
  const map = makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = `#${base.getHexString()}`;
    ctx.fillRect(0, 0, w, h);
    const pw = w / planks;
    for (let i = 0; i < planks; i++) {
      const col = base.clone().offsetHSL(0, 0, ((i * 19) % 7 - 3) * 0.02);
      ctx.fillStyle = `#${col.getHexString()}`;
      ctx.fillRect(i * pw + 1, 0, pw - 2, h);
      ctx.strokeStyle = 'rgba(20,10,4,0.22)';
      ctx.lineWidth = Math.max(1, size / 420);
      for (let g = 0; g < grains; g++) {
        ctx.beginPath();
        const gx = i * pw + 4 + ((g * 13 + i * 7) % Math.max(8, pw - 8));
        ctx.moveTo(gx, 0);
        ctx.bezierCurveTo(gx + 3, h * 0.35, gx - 3, h * 0.7, gx + 1, h);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(15,8,4,0.38)';
      ctx.fillRect(i * pw, 0, Math.max(2, size / 256), h);
    }
  }, rx, ry, true);
  const roughnessMap = makeCanvasTexture(sub, sub, (ctx, w, h) => {
    ctx.fillStyle = '#686868';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#868686';
    for (let i = 0; i < planks; i++) ctx.fillRect(i * (w / planks) + 2, 0, w / planks - 4, h);
  }, rx, ry, false);
  const bumpMap = makeCanvasTexture(sub, sub, (ctx, w, h) => {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#505050';
    for (let i = 0; i < planks; i++) ctx.fillRect(i * (w / planks), 0, Math.max(1, size / 256), h);
  }, rx, ry, false);
  return { map, roughnessMap, bumpMap };
}

function makeBrickTexture(baseHex: string, profile: DetailProfile): { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const base = new THREE.Color(baseHex || '#4a3a36');
  const size = profile.texSize;
  const sub = Math.max(64, Math.round(size / 2));
  const rows = profile.brickRows;
  const cols = profile.brickCols;
  const map = makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = '#1b1e24';
    ctx.fillRect(0, 0, w, h);
    const rh = h / rows;
    const cw = w / cols;
    for (let r = 0; r < rows; r++) {
      const off = (r % 2) * (cw * 0.5);
      for (let c = -1; c <= cols; c++) {
        const col = base.clone().offsetHSL(0, 0, ((r * 31 + c * 17) % 9 - 4) * 0.015);
        ctx.fillStyle = `#${col.getHexString()}`;
        ctx.fillRect(c * cw + off + 2, r * rh + 2, cw - 4, rh - 4);
      }
    }
  }, 2, 2, true);
  const roughnessMap = makeCanvasTexture(sub, sub, (ctx, w, h) => {
    ctx.fillStyle = '#b4b4b4';
    ctx.fillRect(0, 0, w, h);
  }, 2, 2, false);
  return { map, roughnessMap };
}

function makeTileTexture(baseHex: string, profile: DetailProfile): THREE.CanvasTexture {
  const base = new THREE.Color(baseHex || '#d4d0c7');
  const size = profile.texSize;
  const cols = profile.tileCols;
  const rows = profile.tileRows;
  return makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = '#8d8980';
    ctx.fillRect(0, 0, w, h);
    const cw = w / cols;
    const rh = h / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const col = base.clone().offsetHSL(0, 0, ((r * 13 + c * 29) % 5 - 2) * 0.01);
        ctx.fillStyle = `#${col.getHexString()}`;
        ctx.fillRect(c * cw + 2, r * rh + 2, cw - 4, rh - 4);
      }
    }
  }, 3, 2, true);
}

function makeFabricTexture(baseHex: string, profile: DetailProfile): THREE.CanvasTexture {
  const base = new THREE.Color(baseHex || '#ece7dc');
  const size = Math.max(96, Math.round(profile.texSize / 2));
  const step = profile.fabricStep;
  return makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = `#${base.getHexString()}`;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(0,0,0,0.05)';
    for (let y = 0; y < h; y += step) ctx.fillRect(0, y, w, 1);
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    for (let x = 0; x < w; x += step) ctx.fillRect(x, 0, 1, h);
  }, 3, 3, true);
}

function makeCobbleTexture(baseHex: string, profile: DetailProfile): { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const base = new THREE.Color(baseHex || '#242c38');
  const size = profile.texSize;
  const rows = profile.cobbleRows;
  const cols = profile.cobbleCols;
  const map = makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = '#0e131b';
    ctx.fillRect(0, 0, w, h);
    const rh = h / rows;
    const cw = w / cols;
    for (let r = 0; r < rows; r++) {
      const off = (r % 2) * (cw * 0.5);
      for (let c = -1; c <= cols; c++) {
        const col = base.clone().offsetHSL(0, 0, ((r * 23 + c * 41) % 7 - 3) * 0.02);
        ctx.fillStyle = `#${col.getHexString()}`;
        ctx.beginPath();
        ctx.roundRect(c * cw + off + 2, r * rh + 2, cw - 4, rh - 4, 4);
        ctx.fill();
      }
    }
  }, 4, 4, true);
  const roughnessMap = makeCanvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = '#707070';
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 8; i++) {
      const x = 60 + ((i * 137) % 380);
      const y = 60 + ((i * 193) % 380);
      const g = ctx.createRadialGradient(x, y, 4, x, y, 65);
      g.addColorStop(0, '#181818');
      g.addColorStop(1, 'rgba(112,112,112,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, 65, 0, Math.PI * 2);
      ctx.fill();
    }
  }, 2, 2, false);
  return { map, roughnessMap };
}

// 复用同色同参数的纹理对象，避免每个部件各嵌一份 PNG 导致 GLB 体积膨胀
const woodCache = new Map<string, ReturnType<typeof makeWoodTexture>>();
// 同色同程序细节的木纹画布与 repeat 无关；不同 repeat 共享同一 Canvas 图像，避免 GLB 重复嵌图。
const woodBaseCache = new Map<string, ReturnType<typeof makeWoodTexture>>();
const brickCache = new Map<string, ReturnType<typeof makeBrickTexture>>();
const tileCache = new Map<string, THREE.CanvasTexture>();
const fabricCache = new Map<string, THREE.CanvasTexture>();
const cobbleCache = new Map<string, ReturnType<typeof makeCobbleTexture>>();

function cloneCanvasTextureWithRepeat(
  src: THREE.CanvasTexture,
  rx: number,
  ry: number,
  srgb: boolean,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(src.image as HTMLCanvasElement);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(rx, ry);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
function cachedWood(hex: string, profile: DetailProfile, rx: number, ry: number) {
  const baseKey = `${hex}|${profile.texSize}|${profile.woodPlanks}|${profile.woodGrains}`;
  let base = woodBaseCache.get(baseKey);
  if (!base) {
    base = makeWoodTexture(hex, profile, 1, 1);
    woodBaseCache.set(baseKey, base);
  }
  const key = `${baseKey}|${rx}|${ry}`;
  let tex = woodCache.get(key);
  if (!tex) {
    tex = {
      map: cloneCanvasTextureWithRepeat(base.map, rx, ry, true),
      roughnessMap: cloneCanvasTextureWithRepeat(base.roughnessMap, rx, ry, false),
      bumpMap: cloneCanvasTextureWithRepeat(base.bumpMap, rx, ry, false),
    };
    woodCache.set(key, tex);
  }
  return tex;
}
function cachedBrick(hex: string, profile: DetailProfile) {
  const key = `${hex}|${profile.texSize}|${profile.brickRows}|${profile.brickCols}`;
  let tex = brickCache.get(key);
  if (!tex) { tex = makeBrickTexture(hex, profile); brickCache.set(key, tex); }
  return tex;
}
function cachedTile(hex: string, profile: DetailProfile) {
  const key = `${hex}|${profile.texSize}|${profile.tileCols}|${profile.tileRows}`;
  let tex = tileCache.get(key);
  if (!tex) { tex = makeTileTexture(hex, profile); tileCache.set(key, tex); }
  return tex;
}
function cachedFabric(hex: string, profile: DetailProfile) {
  const key = `${hex}|${profile.texSize}|${profile.fabricStep}`;
  let tex = fabricCache.get(key);
  if (!tex) { tex = makeFabricTexture(hex, profile); fabricCache.set(key, tex); }
  return tex;
}
function cachedCobble(hex: string, profile: DetailProfile) {
  const key = `${hex}|${profile.texSize}|${profile.cobbleRows}|${profile.cobbleCols}`;
  let tex = cobbleCache.get(key);
  if (!tex) { tex = makeCobbleTexture(hex, profile); cobbleCache.set(key, tex); }
  return tex;
}

function inferMaterial(part: PartSpec): PartMaterial {
  if (part.material && part.material !== 'default') return part.material;
  const n = (part.name || '').toLowerCase();
  if (/(暗金|香槟金|金环|镀金|铜|brass|gold|champagne)/.test(n)) return 'champagne_gold';
  if (/(刀头|刀网|刀齿|精钢|镀铬|不锈钢|steel|chrome|blade)/.test(n)) return 'cnc_steel';
  if (/(阳极|钛|航空铝|机身|底座|anodized|titanium|aluminum)/.test(n)) return 'anodized_metal';
  if (/(握把|哑光|硅胶|软胶|面板|橡胶|grip|rubber|matte|elastomer)/.test(n)) return 'matte_elastomer';
  if (/(烤漆|陶瓷|漆面|lacquer|ceramic)/.test(n)) return 'piano_lacquer';
  if (/(丝绒|绒布|天鹅绒|velvet)/.test(n)) return 'velvet';
  if (/(光学玻璃|透镜|晶镜|lens|crystal)/.test(n)) return 'optical_glass';
  if (/(木|地板|床架|桌|柜|门框|前台|格栅|wood|oak|walnut|desk|floor)/.test(n)) return 'wood';
  if (/(砖|brick)/.test(n)) return 'brick';
  if (/(瓷砖|卫浴|厕所|洗手|tile|bath)/.test(n)) return 'tile';
  if (/(被|枕|垫|布|帘|毯|沙发|fabric|bed|duvet|pillow|curtain)/.test(n)) return 'fabric';
  if (/(玻璃|镜|窗|glass|mirror|window)/.test(n)) return 'glass';
  if (/(金属|钢|铝|铬|花洒|水龙头|metal)/.test(n)) return 'anodized_metal';
  if (/(石板|路面|cobble|road|street)/.test(n)) return 'cobble';
  return 'default';
}

function inferRole(part: PartSpec): PartRole {
  if (part.role && part.role !== 'default') return part.role;
  const n = (part.name || '').toLowerCase();
  if (/(大屏|视频屏|手机屏|screen|monitor)/.test(n)) return 'video_screen';
  if (/(刀网|刀片|转子|叶片|扇叶|rotor|blade)/.test(n) && !/(外圈|外环|底座|框|壳|支架|颈环)/.test(n)) return 'rotor';
  if (/(灯|光环|lamp|light|led)/.test(n) && (part.emissiveIntensity ?? 0) > 0) return 'light';
  return 'default';
}

function planarCheck(chordLimitM: number): MasterAuditCheck {
  return {
    kind: 'planar', segments: 0, chordErrorM: 0, turnAngleDeg: 0,
    toleranceFraction: 1, effectiveChordLimitM: chordLimitM, pass: true, capped: false,
    method: 'exact-planar-faces-and-straight-edges',
  };
}

function attachAudit(geo: THREE.BufferGeometry, audit: PartMasterAudit): THREE.BufferGeometry {
  geo.userData = { ...geo.userData, masterAudit: audit };
  return geo;
}

/**
 * 按 ADR-006 为单个部件生成母版几何：D 取该部件本地设计包围盒对角线（细分前固定），
 * 弦高上限 D/chordRatio、相邻折线段转角上限 angleDeg；每部件自适应求最小分段并写入 masterAudit。
 */
export type GeometryLimit = {
  /** 几何总预算触发的按需分段上限（只传给各自适应细分函数的 maxSegments，目标档位/profile 不变）。 */
  maxSegments?: number;
};

/** 与服务端共享契约一致，但这里只做结构校验，避免把 zod 运行时打进 Three 构建包。 */
export const MAX_REFERENCE_MESH_BOOST = 1.5;

/** 只有 schema 匹配且 boost 有限的参考图实测记录才提升曲面采样；非法记录按 1 处理。 */
export function referenceBoostOf(part: Pick<PartSpec, 'referenceDetail'>): number {
  const detail = part.referenceDetail;
  if (!detail || detail.schema !== 'vmaker.referenceDetail.v1') return 1;
  const boost = Number(detail.boost);
  if (!Number.isFinite(boost)) return 1;
  return Math.min(MAX_REFERENCE_MESH_BOOST, Math.max(1, boost));
}

type BoostedCheck = { check: MasterAuditCheck; baseSegments: number };
type ReferenceStat = { base: number; final: number };

const round12 = (value: number): number => (Number.isFinite(value) ? Number(value.toPrecision(12)) : 0);
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function segmentLimit(cap: number | undefined): number {
  return cap !== undefined && Number.isFinite(cap) ? Math.max(1, Math.floor(cap)) : DEFAULT_MAX_SEGMENTS;
}

/**
 * 在 ADR-006 原 profile 标准下计算基线分段后，若参考图实测要求增强且基线已通过，
 * 以同一 profile 与 maxSegments 上限（预算 cap）请求更高的最少分段；只升不降。
 */
function boostArcCheck(opts: ArcTessellationOptions, boost: number): BoostedCheck {
  const base = tessellateArc(opts);
  const limit = segmentLimit(opts.maxSegments);
  if (!(boost > 1) || !base.pass || base.capped || base.segments >= limit) {
    return { check: base, baseSegments: base.segments };
  }
  const target = Math.min(limit, Math.max(base.segments, Math.ceil(base.segments * boost)));
  if (target <= base.segments) return { check: base, baseSegments: base.segments };
  const boosted = tessellateArc({ ...opts, minSegments: target, maxSegments: limit });
  if (!boosted.pass || boosted.segments <= base.segments) return { check: base, baseSegments: base.segments };
  return { check: boosted, baseSegments: base.segments };
}

function refineCurveSeeds(params: number[], targetSegments: number): number[] {
  const out = params.slice();
  while (out.length - 1 < targetSegments) {
    let widest = 0;
    for (let i = 1; i < out.length - 1; i++) {
      if (out[i + 1]! - out[i]! > out[widest + 1]! - out[widest]!) widest = i;
    }
    const mid = (out[widest]! + out[widest + 1]!) / 2;
    if (!(mid > out[widest]! && mid < out[widest + 1]!)) break;
    out.splice(widest + 1, 0, mid);
  }
  return out;
}

function boostCurveCheck(
  opts: Parameters<typeof adaptiveCurveByParams>[0],
  boost: number,
): { params: number[]; check: MasterAuditCheck; baseSegments: number } {
  const base = adaptiveCurveByParams(opts);
  const limit = segmentLimit(opts.maxSegments);
  if (!(boost > 1) || !base.check.pass || base.check.capped || base.check.segments >= limit) {
    return { params: base.params, check: base.check, baseSegments: base.check.segments };
  }
  const target = Math.min(limit, Math.max(base.check.segments, Math.ceil(base.check.segments * boost)));
  if (target <= base.check.segments) return { params: base.params, check: base.check, baseSegments: base.check.segments };
  const seedParams = refineCurveSeeds(base.params, target);
  if (seedParams.length - 1 <= base.check.segments) {
    return { params: base.params, check: base.check, baseSegments: base.check.segments };
  }
  const boosted = adaptiveCurveByParams({ ...opts, seedParams, maxSegments: limit });
  if (!boosted.check.pass || boosted.check.segments <= base.check.segments) {
    return { params: base.params, check: base.check, baseSegments: base.check.segments };
  }
  return { params: boosted.params, check: boosted.check, baseSegments: base.check.segments };
}

function boostUniformCheck(
  opts: Parameters<typeof uniformCurveTessellation>[0],
  boost: number,
): BoostedCheck {
  const base = uniformCurveTessellation(opts);
  const limit = segmentLimit(opts.maxSegments);
  if (!(boost > 1) || !base.check.pass || base.check.capped || base.segments >= limit) {
    return { check: base.check, baseSegments: base.segments };
  }
  const target = Math.min(limit, Math.max(base.segments, Math.ceil(base.segments * boost)));
  if (target <= base.segments) return { check: base.check, baseSegments: base.segments };
  const boosted = uniformCurveTessellation({ ...opts, minSegments: target, maxSegments: limit });
  if (!boosted.check.pass || boosted.segments <= base.segments) {
    return { check: base.check, baseSegments: base.segments };
  }
  return { check: boosted.check, baseSegments: base.segments };
}

function boostCornerCheck(
  opts: Parameters<typeof roundedBoxCornerTessellation>[0],
  boost: number,
): BoostedCheck {
  const base = roundedBoxCornerTessellation(opts);
  const limit = segmentLimit(opts.maxSegments);
  if (!(boost > 1) || !base.pass || base.capped || base.segments >= limit) {
    return { check: base, baseSegments: base.segments };
  }
  const target = Math.min(limit, Math.max(base.segments, Math.ceil(base.segments * boost)));
  if (target <= base.segments) return { check: base, baseSegments: base.segments };
  const step = Math.atan(1 / target);
  const sag = chordSagitta(Math.max(0, opts.radiusM), step);
  const turn = step / DEG_TO_RAD;
  const effectiveLimit = Math.max(1e-12, opts.diagonalM) / opts.profile.chordRatio * 0.5;
  const rEps = 1e-9;
  if (sag > effectiveLimit * (1 + rEps) || turn > opts.profile.angleDeg * (1 + rEps)) {
    return { check: base, baseSegments: base.segments };
  }
  return {
    check: {
      ...base,
      segments: target,
      chordErrorM: round12(sag),
      turnAngleDeg: round12(turn),
      pass: true,
      capped: false,
    },
    baseSegments: base.segments,
  };
}

type ReferenceDetailAudit = {
  schema: string;
  referenceId?: string;
  imageSize?: [number, number];
  box?: [number, number, number, number];
  regionSize?: [number, number];
  sharpness?: number;
  edgeSharpness?: number;
  fineEnergy?: number;
  edgeDensity?: number;
  crispness?: number;
  detailScore?: number;
  boostRequested: number;
  boostApplied: number;
  boostedChecks: number;
  planarOnly: boolean;
};

function decorateReferenceAudit(
  audit: PartMasterAudit,
  detail: ReferenceDetailSpec,
  boost: number,
  stats: ReferenceStat[],
): PartMasterAudit & { referenceDetail: ReferenceDetailAudit } {
  const curvedChecks = Object.values(audit.checks).filter((c) => c.kind !== 'planar' && c.segments > 0);
  const planarOnly = curvedChecks.length === 0;
  const ratios = stats.filter((s) => s.base > 0).map((s) => s.final / s.base);
  const applied = ratios.length > 0 ? Math.min(...ratios) : 1;
  const referenceDetail: ReferenceDetailAudit = {
    schema: detail.schema ?? 'vmaker.referenceDetail.v1',
    ...(detail.referenceId ? { referenceId: detail.referenceId } : {}),
    imageSize: detail.imageSize,
    box: detail.box,
    regionSize: detail.regionSize,
    sharpness: detail.sharpness,
    edgeSharpness: detail.edgeSharpness,
    fineEnergy: detail.fineEnergy,
    edgeDensity: detail.edgeDensity,
    crispness: detail.crispness,
    detailScore: detail.detailScore,
    boostRequested: round3(boost),
    boostApplied: round3(Math.max(1, applied)),
    boostedChecks: stats.filter((s) => s.final > s.base).length,
    planarOnly,
  };
  const note = planarOnly
    ? `referenceDetail: 参考图实测 detailScore=${detail.detailScore ?? 0}, boost请求=${round3(boost)}；仅平面/直边几何，未增加三角面`
    : `referenceDetail: 参考图实测 detailScore=${detail.detailScore ?? 0}, boost请求=${round3(boost)}, 实际曲线最小分段倍率=${round3(Math.max(1, applied))}；只升不降，平面面数不变；参考框为估算区域非精确掩码，不作相似度承诺`;
  return {
    ...audit,
    referenceDetail,
    evidence: [...audit.evidence, note],
  } as PartMasterAudit & { referenceDetail: ReferenceDetailAudit };
}

function buildGeometryCore(
  part: PartSpec,
  detail: DetailLevel = 'medium',
  limit?: GeometryLimit,
  refBoost = 1,
  stats?: ReferenceStat[],
): THREE.BufferGeometry {
  const level: DetailLevel = detail && detail in MASTER_PROFILES ? detail : 'medium';
  const profile = MASTER_PROFILES[level]!;
  const cap = limit?.maxSegments !== undefined && Number.isFinite(limit.maxSegments)
    ? Math.max(1, Math.floor(limit.maxSegments))
    : undefined;
  const shape = part.shape || 'box';
  const size = (part.size ?? [1, 1, 1]) as [number, number, number];
  const [sx, sy, sz] = size.map((v) => Math.max(0.008, Number(v) || 1)) as [number, number, number];
  const sizeDiagonal = Math.max(1e-9, Math.hypot(sx, sy, sz));
  const record = (base: number, final: number) => {
    if (stats && final > 0) stats.push({ base, final });
  };
  const arcWithRef = (opts: ArcTessellationOptions): MasterAuditCheck => {
    const out = boostArcCheck(opts, refBoost);
    record(out.baseSegments, out.check.segments);
    return out.check;
  };
  const curveWithRef = (opts: Parameters<typeof adaptiveCurveByParams>[0]) => {
    const out = boostCurveCheck(opts, refBoost);
    record(out.baseSegments, out.check.segments);
    return { params: out.params, check: out.check };
  };
  const uniformWithRef = (opts: Parameters<typeof uniformCurveTessellation>[0]) => {
    const out = boostUniformCheck(opts, refBoost);
    record(out.baseSegments, out.check.segments);
    return { segments: out.check.segments, check: out.check };
  };
  const cornerWithRef = (opts: Parameters<typeof roundedBoxCornerTessellation>[0]): MasterAuditCheck => {
    const out = boostCornerCheck(opts, refBoost);
    record(out.baseSegments, out.check.segments);
    return out.check;
  };
  if (isBristleTuftPart({ ...part, role: inferRole(part) })) {
    const D = sizeDiagonal;
    const strandRadius = bristleStrandRadius(sx, sz);
    const strandCircumference = arcWithRef({
      radiusM: strandRadius, sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 1, maxSegments: cap, minSegments: 4,
    });
    const geo = buildBristleTuftGeometry({ sx, sy, sz, radialSegments: strandCircumference.segments });
    const audit = createPartAudit({
      targetLevel: level, profile, shape: 'bristle_tuft', diagonalM: D,
      designBasis: 'deterministic-multi-strand-bristle-tuft(root-gathered, tip-splayed frustum strands)',
      checks: { strandCircumference },
      surfaceErrorBoundM: strandCircumference.chordErrorM,
      evidence: [
        `刷丝束：${BRISTLE_TUFT_STRAND_COUNT} 股截头锥刷丝（1 根中心 + ${BRISTLE_TUFT_STRAND_COUNT - 1} 根外圈），根部向轴心聚拢、外端微张；局部 +Y 保持指向径向外侧，根部端面与原极轴阵列一致；实例共享同一 BufferGeometry 并保留极轴子网格命名/拾取 ID`,
        `strandRadius=${round12(strandRadius)}m；名义包络=${round12(sx)}×${round12(sy)}×${round12(sz)}m；仅对明确刷毛/刷束/刷丝/bristle 标记且 role=rotor 的细长径向极轴阵列启用`,
      ],
    });
    return attachAudit(geo, audit);
  }
  switch (shape) {
    case 'sphere': {
      const rx = sx / 2;
      const ry = sy / 2;
      const rz = sz / 2;
      const D = sizeDiagonal;
      const longitude = arcWithRef({
        radiusM: Math.max(rx, rz), sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
      });
      const latitude = arcWithRef({
        radiusM: Math.max(rx, ry, rz), sweepRad: Math.PI, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 2,
      });
      const geo = new THREE.SphereGeometry(0.5, longitude.segments, latitude.segments).scale(sx, sy, sz);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-ellipsoid(unit sphere scaled by size)',
        checks: { longitude, latitude },
        surfaceErrorBoundM: longitude.chordErrorM + latitude.chordErrorM,
        evidence: [
          'widthSegments=经度环分段, heightSegments=纬度环分段；双向网格各按 tol/2，表面误差上界=经度弦高+纬度弦高（覆盖三角化对角线/面内误差）',
        ],
      }));
    }
    case 'cylinder': {
      const D = sizeDiagonal;
      const circumference = arcWithRef({
        radiusM: Math.max(sx, sz) / 2, sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 1, maxSegments: cap, minSegments: 3,
      });
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, circumference.segments).scale(sx, sy, sz);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-circular/elliptic-cylinder',
        checks: { circumference },
        surfaceErrorBoundM: circumference.chordErrorM,
        evidence: ['圆柱侧面仅周向曲率；上下端面为平面；非等比缩放以 max(sx,sz)/2 为保守半轴'],
      }));
    }
    case 'cone': {
      const D = sizeDiagonal;
      const circumference = arcWithRef({
        radiusM: Math.max(sx, sz) / 2, sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 1, maxSegments: cap, minSegments: 3,
      });
      const geo = new THREE.ConeGeometry(0.5, 1, circumference.segments).scale(sx, sy, sz);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-right-circular-cone',
        checks: { baseCircumference: circumference },
        surfaceErrorBoundM: circumference.chordErrorM,
        evidence: ['圆台/圆锥侧面为直母线锥面，子午线方向无曲率；底圆按周向弦高与转角自适应'],
      }));
    }
    case 'torus': {
      const D = Math.max(1e-9, Math.hypot(sx, sy, 0.24 * sz));
      const majorRing = arcWithRef({
        radiusM: 0.5 * Math.max(sx, sy), sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
      });
      const tubeRing = arcWithRef({
        radiusM: 0.12 * Math.max(sx, sy, sz), sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
      });
      const geo = new THREE.TorusGeometry(0.38, 0.12, tubeRing.segments, majorRing.segments).scale(sx, sy, sz);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-torus(R=0.38,r=0.12) scaled; bbox=[sx,sy,0.24*sz]',
        checks: { majorRing, tubeRing },
        surfaceErrorBoundM: majorRing.chordErrorM + tubeRing.chordErrorM,
        evidence: ['主环半径取外缘 0.5*max(sx,sy)，管截面半径取 0.12*max(sx,sy,sz) 保守上界；双向各按 tol/2'],
      }));
    }
    case 'rounded_box': {
      const minDim = Math.min(sx, sy, sz);
      const radius = Math.min(minDim * 0.45, Math.max(0.003, part.bevel ?? minDim * 0.14));
      const D = sizeDiagonal;
      const cornerArc = cornerWithRef({ radiusM: radius, diagonalM: D, profile, maxSegments: cap });
      const geo = new RoundedBoxGeometry(sx, sy, sz, cornerArc.segments, radius);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-rounded-box(quarter-arc radius)',
        checks: { cornerArc },
        surfaceErrorBoundM: cornerArc.chordErrorM * 2,
        evidence: ['three RoundedBoxGeometry 角点法线网格最大步长 atan(1/segments)；角点双向曲面每方向 tol/2，表面误差上界=2×单弧弦高'],
      }));
    }
    case 'lathe': {
      const plan = latheGeometryPlan(part.profile, size);
      const rawPts = plan.points.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
      const curve = new THREE.SplineCurve(rawPts);
      // 设计曲线包围盒（细分前）：密集采样样条得到的设计尺寸而非网格结果，避免循环依赖细分段数。
      let maxR = 0;
      let minY = Infinity;
      let maxY = -Infinity;
      const denseN = Math.max(64, rawPts.length * 16);
      for (let i = 0; i <= denseN; i++) {
        const p = curve.getPoint(i / denseN);
        maxR = Math.max(maxR, Math.abs(p.x));
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
      }
      if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
        minY = -0.5;
        maxY = 0.5;
      }
      const height = Math.max(1e-6, maxY - minY);
      let D: number;
      let radial: MasterAuditCheck;
      let rawScaleR = 1;
      let scaleY = 1;
      if (plan.metric) {
        D = Math.max(1e-9, Math.hypot(2 * maxR, height, 2 * maxR));
        radial = arcWithRef({
          radiusM: Math.max(1e-9, maxR), sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
        });
      } else {
        D = sizeDiagonal;
        rawScaleR = Math.max(sx, sz) / Math.max(1e-9, 2 * maxR);
        scaleY = sy / height;
        radial = arcWithRef({
          radiusM: Math.max(sx, sz) / 2, sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
        });
      }
      const seedParams = rawPts.map((_, i) => i / Math.max(1, rawPts.length - 1));
      const meridian = curveWithRef({
        evalPoint: (t) => {
          const p = curve.getPoint(t);
          return [p.x * rawScaleR, p.y * scaleY];
        },
        seedParams, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap,
      });
      const samplePts = meridian.params.map((t) => {
        const p = curve.getPoint(t);
        return new THREE.Vector2(p.x, p.y);
      });
      const geo = new THREE.LatheGeometry(samplePts, radial.segments);
      const audit = createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: plan.metric ? 'analytic-lathe-spline-profile(metric)' : 'analytic-lathe-spline-profile(normalized-to-size)',
        checks: { circumference: radial, meridian: meridian.check },
        surfaceErrorBoundM: radial.chordErrorM + meridian.check.chordErrorM,
        evidence: [
          '车削周向按最大半径自适应；子午线对设计 SplineCurve 密集采样实测折线弦高与相邻段转角，含全部原始控制点；双向各按 tol/2',
        ],
      });
      // 米制轮廓（size 恰为 [1,1,1] 且未用旧单位轮廓）：保留半径与 Y 原点，不再居中或拉伸。
      if (plan.metric) return attachAudit(geo, audit);
      geo.computeBoundingBox();
      if (geo.boundingBox) {
        const bSize = geo.boundingBox.getSize(new THREE.Vector3());
        const bCenter = geo.boundingBox.getCenter(new THREE.Vector3());
        geo.translate(-bCenter.x, -bCenter.y, -bCenter.z);
        geo.scale(
          sx / Math.max(1e-4, bSize.x),
          sy / Math.max(1e-4, bSize.y),
          sz / Math.max(1e-4, bSize.z),
        );
      }
      return attachAudit(geo, audit);
    }
    case 'extrude': {
      const plan = extrudeGeometryPlan(part.profile, size, part.bevel);
      const bounds = profileBounds(plan.points);
      let D: number;
      let bevelRadiusM = 0;
      if (plan.metricXY) {
        const width = bounds.width + 2 * plan.bevelSize;
        const height = bounds.height + 2 * plan.bevelSize;
        const thickness = plan.depth + 2 * plan.bevelThickness;
        D = Math.max(1e-9, Math.hypot(width, height, thickness));
        bevelRadiusM = plan.bevelEnabled ? Math.max(plan.bevelSize, plan.bevelThickness) : 0;
      } else {
        D = sizeDiagonal;
        if (plan.bevelEnabled) {
          const rawWidth = Math.max(1e-9, bounds.width + 2 * plan.bevelSize);
          const rawHeight = Math.max(1e-9, bounds.height + 2 * plan.bevelSize);
          const rawThickness = Math.max(1e-9, plan.depth + 2 * plan.bevelThickness);
          bevelRadiusM = Math.max(
            plan.bevelSize * Math.max(sx / rawWidth, sy / rawHeight),
            plan.bevelThickness * (sz / rawThickness),
          );
        }
      }
      let bevelCheck: MasterAuditCheck | undefined;
      let bevelSegments = 0;
      if (plan.bevelEnabled) {
        const arc = arcWithRef({
          radiusM: bevelRadiusM, sweepRad: Math.PI / 2, diagonalM: D, profile, toleranceFraction: 1, maxSegments: cap, minSegments: 1,
        });
        bevelCheck = { ...arc, kind: 'bevel', method: 'quarter-arc-bevel-min-segments' };
        bevelSegments = arc.segments;
      }
      const s2d = new THREE.Shape();
      s2d.moveTo(plan.points[0]![0], plan.points[0]![1]);
      for (let i = 1; i < plan.points.length; i++) s2d.lineTo(plan.points[i]![0], plan.points[i]![1]);
      s2d.closePath();
      const geo = new THREE.ExtrudeGeometry(s2d, {
        depth: plan.depth,
        bevelEnabled: plan.bevelEnabled,
        bevelThickness: plan.bevelThickness,
        bevelSize: plan.bevelSize,
        bevelSegments,
        curveSegments: 1,
      });
      if (plan.normalize) {
        geo.computeBoundingBox();
        if (geo.boundingBox) {
          const bSize = geo.boundingBox.getSize(new THREE.Vector3());
          const bCenter = geo.boundingBox.getCenter(new THREE.Vector3());
          geo.translate(-bCenter.x, -bCenter.y, -bCenter.z);
          geo.scale(
            sx / Math.max(1e-4, bSize.x),
            sy / Math.max(1e-4, bSize.y),
            sz / Math.max(1e-4, bSize.z),
          );
        }
      } else if (plan.translateZ) {
        // 米制 profile 保留 XY 坐标与锚点，只把总厚度在 Z 方向居中。
        geo.translate(0, 0, plan.translateZ);
      }
      const audit = createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: plan.metricXY ? 'analytic-extrude-polygon(metric)+bevel-quarter-arc' : 'analytic-extrude-polygon(normalized-to-size)+bevel-quarter-arc',
        checks: bevelCheck ? { bevelArc: bevelCheck } : { planar: planarCheck(D / profile.chordRatio) },
        surfaceErrorBoundM: bevelCheck ? bevelCheck.chordErrorM : 0,
        evidence: [
          '轮廓为直线段多边形，直边与端面/底面离散误差为 0，curveSegments=1 不产生共线细分',
          bevelCheck
            ? '倒角四分之一圆弧按最终坐标下有效半径自适应 bevelSegments；表面误差上界=弧弦高'
            : '未启用倒角，全部面为平面或直纹面',
        ],
      });
      return attachAudit(geo, audit);
    }
    case 'tube': {
      const pts = (part.path && part.path.length >= 2
        ? part.path
        : [[0, -0.5, 0], [0, 0, 0.2], [0, 0.5, 0]]
      ).map(([x, y, z]) => new THREE.Vector3(x, y, z));
      const curve = new THREE.CatmullRomCurve3(pts);
      const radius = Math.max(0.004, part.tubeRadius ?? Math.min(sx, sz) * 0.15);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      const denseN = Math.max(64, pts.length * 16);
      for (let i = 0; i <= denseN; i++) {
        const p = curve.getPointAt(i / denseN);
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      if (!Number.isFinite(minX)) {
        minX = maxX = minY = maxY = minZ = maxZ = 0;
      }
      const D = Math.max(1e-9, Math.hypot(maxX - minX + 2 * radius, maxY - minY + 2 * radius, maxZ - minZ + 2 * radius));
      const path = uniformWithRef({
        evalAt: (u) => {
          const p = curve.getPointAt(u);
          return [p.x, p.y, p.z];
        },
        diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 2,
      });
      const crossSection = arcWithRef({
        radiusM: radius, sweepRad: Math.PI * 2, diagonalM: D, profile, toleranceFraction: 0.5, maxSegments: cap, minSegments: 3,
      });
      const geo = new THREE.TubeGeometry(curve, path.segments, radius, crossSection.segments, false);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: D,
        designBasis: 'analytic-catmull-rom-path+tube-radius',
        checks: { path: path.check, crossSection },
        surfaceErrorBoundM: path.check.chordErrorM + crossSection.chordErrorM,
        evidence: [
          '路径按均匀弧长采样对照 CatmullRomCurve3 密集设计采样实测弦高与相邻折线段转角；管截面按半径自适应；双向各按 tol/2',
        ],
      }));
    }
    default: {
      // Subtle micro-bevel on small/medium industrial boxes prevents razor-sharp fake CG edges
      const minDim = Math.min(sx, sy, sz);
      if (part.bevel && part.bevel > 0.001) {
        const D = sizeDiagonal;
        const radius = Math.min(minDim * 0.45, part.bevel);
        const cornerArc = cornerWithRef({ radiusM: radius, diagonalM: D, profile, maxSegments: cap });
        const geo = new RoundedBoxGeometry(sx, sy, sz, cornerArc.segments, radius);
        return attachAudit(geo, createPartAudit({
          targetLevel: level, profile, shape, diagonalM: D,
          designBasis: 'analytic-box-with-rounded-edges',
          checks: { bevelCorner: cornerArc },
          surfaceErrorBoundM: cornerArc.chordErrorM * 2,
          evidence: ['方盒启用倒角时使用圆角盒几何；圆角按 atan(1/segments) 最大步长自适应，双向曲面每方向 tol/2'],
        }));
      }
      const geo = new THREE.BoxGeometry(sx, sy, sz);
      return attachAudit(geo, createPartAudit({
        targetLevel: level, profile, shape, diagonalM: sizeDiagonal,
        designBasis: 'analytic-box(planar)',
        checks: { planar: planarCheck(sizeDiagonal / profile.chordRatio) },
        surfaceErrorBoundM: 0,
        evidence: ['方盒全部为平面与直线棱，无曲面离散误差'],
      }));
    }
  }
}


/**
 * 导出入口：先生成满足 ADR-006 目标档位最低标准的母版几何，再对带合法服务端实测
 * referenceDetail 的部件保守提升曲面采样（仅曲线检查，平面/直边保持不变），并写入母版审计。
 */
export function buildGeometry(part: PartSpec, detail: DetailLevel = 'medium', limit?: GeometryLimit): THREE.BufferGeometry {
  const refDetail = part.referenceDetail;
  const refBoost = referenceBoostOf(part);
  const stats: ReferenceStat[] = [];
  const geo = refDetail
    ? buildGeometryCore(part, detail, limit, refBoost, stats)
    : buildGeometryCore(part, detail, limit);
  if (!refDetail) return geo;
  const audit = geo.userData.masterAudit as PartMasterAudit | undefined;
  if (!audit) return geo;
  geo.userData = { ...geo.userData, masterAudit: decorateReferenceAudit(audit, refDetail, refBoost, stats) };
  return geo;
}

const metalRoughCanvasCache = new WeakMap<object, HTMLCanvasElement>();
const metalRoughTextureCache = new WeakMap<THREE.Texture, THREE.CanvasTexture>();

/**
 * three GLTFExporter 会为每个带 roughnessMap 的材质重新合成一张 metalRough 贴图（即使共享同一 roughnessMap），
 * 导致多部件场景 images 线性膨胀。这里预合成中性金属度（B=255, G=roughness）并同时作为 roughnessMap/metalnessMap，
 * 保持三色渲染与 glTF 输出语义一致，同时让导出器走 metalnessMap===roughnessMap 直通路径以共享嵌图。
 */
function neutralMetalRoughTexture(src: THREE.Texture): THREE.CanvasTexture {
  const cached = metalRoughTextureCache.get(src);
  if (cached) return cached;
  const image = src.image as (CanvasImageSource & { width?: number; height?: number });
  const width = Math.max(1, Math.round(Number(image.width) || 1));
  const height = Math.max(1, Math.round(Number(image.height) || 1));
  let canvas = metalRoughCanvasCache.get(image as object);
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image as CanvasImageSource, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      pixels.data[i] = 0;
      pixels.data[i + 2] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    metalRoughCanvasCache.set(image as object, canvas);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = src.wrapS;
  tex.wrapT = src.wrapT;
  tex.repeat.copy(src.repeat);
  tex.offset.copy(src.offset);
  tex.center.copy(src.center);
  tex.rotation = src.rotation;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  metalRoughTextureCache.set(src, tex);
  return tex;
}

function neutralMetalRoughMaps(src: THREE.Texture): { roughnessMap: THREE.Texture; metalnessMap: THREE.Texture } {
  const tex = neutralMetalRoughTexture(src);
  return { roughnessMap: tex, metalnessMap: tex };
}

function createPhysicalMaterial(
  p: PartSpec,
  matKind: PartMaterial,
  role: PartRole,
  profile: DetailProfile,
  panelTexture?: THREE.Texture,
): THREE.MeshPhysicalMaterial {
  const baseColor = p.color || '#8892a0';
  const size = (p.size ?? [1, 1, 1]) as [number, number, number];
  let mat: THREE.MeshPhysicalMaterial;

  if (role === 'video_screen') {
    mat = new THREE.MeshPhysicalMaterial({
      color: '#ffffff',
      emissive: new THREE.Color('#ffffff'),
      emissiveIntensity: 1.05,
      roughness: 0.14,
      metalness: 0.05,
      clearcoat: 0.6,
      clearcoatRoughness: 0.08,
    });
  } else if (role === 'image_panel' && panelTexture) {
    mat = new THREE.MeshPhysicalMaterial({
      map: panelTexture,
      emissiveMap: panelTexture,
      emissive: new THREE.Color(p.emissive || '#ffffff'),
      emissiveIntensity: p.emissiveIntensity ?? 0.65,
      roughness: 0.24,
      metalness: 0.05,
      clearcoat: 0.3,
    });
  } else if (matKind === 'anodized_metal' || matKind === 'metal') {
    const grain = getBodyGrain();
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor),
      metalness: p.metalness ?? 0.9,
      roughness: p.roughness ?? 0.26,
      ...neutralMetalRoughMaps(grain.roughnessMap),
      bumpMap: grain.bumpMap,
      bumpScale: 0.003,
      clearcoat: 0.5,
      clearcoatRoughness: 0.14,
    });
  } else if (matKind === 'cnc_steel') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor || '#d4dde9'),
      metalness: p.metalness ?? 0.97,
      roughness: p.roughness ?? 0.16,
      bumpMap: getCncBump(),
      bumpScale: 0.005,
      clearcoat: 0.35,
      clearcoatRoughness: 0.08,
    });
  } else if (matKind === 'champagne_gold') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor || '#c9a97c'),
      metalness: p.metalness ?? 0.96,
      roughness: p.roughness ?? 0.18,
      clearcoat: 0.42,
      clearcoatRoughness: 0.1,
    });
  } else if (matKind === 'matte_elastomer') {
    const grip = getGripGrain();
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor || '#181d26'),
      metalness: p.metalness ?? 0.06,
      roughness: p.roughness ?? 0.68,
      ...neutralMetalRoughMaps(grip.roughnessMap),
      bumpMap: grip.bumpMap,
      bumpScale: 0.007,
      sheen: 0.25,
      sheenColor: new THREE.Color('#2c384c'),
    });
  } else if (matKind === 'optical_glass') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor || '#e8f4ff'),
      metalness: p.metalness ?? 0.02,
      roughness: p.roughness ?? 0.05,
      transmission: 0.94,
      ior: 1.52,
      thickness: 0.35,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
    });
  } else if (matKind === 'piano_lacquer') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor),
      metalness: p.metalness ?? 0.12,
      roughness: p.roughness ?? 0.14,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
    });
  } else if (matKind === 'velvet') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor),
      metalness: 0.02,
      roughness: p.roughness ?? 0.9,
      sheen: 0.85,
      sheenRoughness: 0.45,
      sheenColor: new THREE.Color(baseColor).offsetHSL(0, 0, 0.25),
    });
  } else if (matKind === 'wood') {
    const rx = Math.max(1, Math.round(Math.max(size[0], size[2]) / 2));
    const wood = cachedWood(baseColor, profile, rx, rx);
    mat = new THREE.MeshPhysicalMaterial({
      map: wood.map,
      ...neutralMetalRoughMaps(wood.roughnessMap),
      bumpMap: wood.bumpMap,
      bumpScale: profile.microDetail >= 2 ? 0.008 : 0.006,
      roughness: p.roughness ?? 0.46,
      metalness: p.metalness ?? 0.06,
      clearcoat: 0.22,
      clearcoatRoughness: 0.32,
    });
  } else if (matKind === 'brick') {
    const brick = cachedBrick(baseColor, profile);
    mat = new THREE.MeshPhysicalMaterial({
      map: brick.map,
      ...neutralMetalRoughMaps(brick.roughnessMap),
      roughness: p.roughness ?? 0.8,
      metalness: p.metalness ?? 0.05,
    });
  } else if (matKind === 'tile') {
    mat = new THREE.MeshPhysicalMaterial({
      map: cachedTile(baseColor, profile),
      roughness: p.roughness ?? 0.28,
      metalness: p.metalness ?? 0.08,
      clearcoat: 0.45,
      clearcoatRoughness: 0.16,
    });
  } else if (matKind === 'fabric') {
    mat = new THREE.MeshPhysicalMaterial({
      map: cachedFabric(baseColor, profile),
      roughness: p.roughness ?? 0.88,
      metalness: p.metalness ?? 0.02,
      sheen: 0.4,
      sheenColor: new THREE.Color('#ffffff'),
    });
  } else if (matKind === 'glass') {
    const isMirror = /(镜|mirror)/i.test(p.name || '');
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor),
      roughness: p.roughness ?? (isMirror ? 0.05 : 0.08),
      metalness: p.metalness ?? (isMirror ? 0.96 : 0.06),
      transmission: isMirror ? 0 : 0.86,
      ior: 1.5,
      thickness: 0.25,
      clearcoat: 0.8,
    });
  } else if (matKind === 'cobble') {
    const cobble = cachedCobble(baseColor, profile);
    mat = new THREE.MeshPhysicalMaterial({
      map: cobble.map,
      ...neutralMetalRoughMaps(cobble.roughnessMap),
      roughness: p.roughness ?? 0.42,
      metalness: p.metalness ?? 0.18,
      clearcoat: 0.25,
      clearcoatRoughness: 0.28,
    });
  } else {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(baseColor),
      roughness: p.roughness ?? (profile.microDetail === 0 ? 0.56 : 0.52),
      metalness: p.metalness ?? 0.12,
      clearcoat: profile.microDetail === 0 ? 0.06 : 0.15,
      clearcoatRoughness: 0.35,
      ...(profile.microDetail >= 2
        ? { ...neutralMetalRoughMaps(getBodyGrain().roughnessMap), bumpMap: getBodyGrain().bumpMap, bumpScale: 0.0018 }
        : {}),
    });
  }

  if (p.emissive && role !== 'video_screen' && role !== 'image_panel') {
    mat.emissive = new THREE.Color(p.emissive);
    mat.emissiveIntensity = p.emissiveIntensity ?? 2.0;
  }
  return mat;
}


type ScenePartRecord = {
  p: PartSpec;
  role: PartRole;
  cleanName: string;
  taggedName: string;
  mat: THREE.MeshPhysicalMaterial;
  geo: THREE.BufferGeometry;
  audit?: PartMasterAudit;
  instances: number;
  perInstanceSize: number;
  allocationBytes: number;
  currentSegments: number;
  targetSegments: number;
  minSegments: number;
  dimension: 0 | 1 | 2;
  diagonalM: number;
  protected: boolean;
  budgetReduced: boolean;
  appliedCap?: number;
};

/** 逐三角形计算叉积统计有效面（面积>0），不分配中间数组。 */
function countValidTriangles(geo: THREE.BufferGeometry): number {
  const index = geo.getIndex();
  const pos = geo.getAttribute('position');
  if (!pos) return 0;
  const vertexCount = index ? index.count : pos.count;
  const triCount = Math.floor(vertexCount / 3);
  let valid = 0;
  for (let t = 0; t < triCount; t++) {
    const ia = index ? index.getX(t * 3) : t * 3;
    const ib = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const ic = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const ax = pos.getX(ia), ay = pos.getY(ia), az = pos.getZ(ia);
    const ux = pos.getX(ib) - ax, uy = pos.getY(ib) - ay, uz = pos.getZ(ib) - az;
    const vx = pos.getX(ic) - ax, vy = pos.getY(ic) - ay, vz = pos.getZ(ic) - az;
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz > 0) valid++;
  }
  return valid;
}

function geometryAllocationBytes(geo: THREE.BufferGeometry): number {
  let bytes = 0;
  for (const attr of Object.values(geo.attributes)) {
    if (!attr) continue;
    // GLTFExporter 对标准属性写 float32；索引按最宽 Uint32 保守估算。
    bytes += attr.count * attr.itemSize * 4;
  }
  const index = geo.getIndex();
  if (index) bytes += index.count * 4;
  return bytes;
}

function maxAuditSegments(audit?: PartMasterAudit): number {
  if (!audit) return 0;
  return Object.values(audit.checks).reduce((max, c) => Math.max(max, c.segments), 0);
}

function budgetShapeProfile(shape: string, audit?: PartMasterAudit): { dimension: 0 | 1 | 2; minSegments: number } {
  const checks = audit ? Object.values(audit.checks) : [];
  const curved = checks.some((c) => c.kind !== 'planar' && c.segments > 0);
  if (!curved) return { dimension: 0, minSegments: 1 };
  const dimension: 0 | 1 | 2 = shape === 'cylinder' || shape === 'cone' || shape === 'extrude' ? 1 : 2;
  const minSegments = shape === 'rounded_box' || shape === 'box' || shape === 'extrude' ? 1 : 3;
  return { dimension, minSegments };
}

function withBudgetReductionNote(
  geo: THREE.BufferGeometry,
  audit: PartMasterAudit,
  targetSegments: number,
  cap: number,
): PartMasterAudit {
  const note = `几何总预算按需降低细分：曲线最大分段 ${targetSegments} → ${cap}（目标档位与设计规格保留；实际弦高/转角以 checks 实测为准；GLB 单场景网格预算 ${SCENE_SIZE_BUDGET}）`;
  const annotated: PartMasterAudit = {
    ...audit,
    verdict: 'not_met',
    actual: { ...audit.actual, pass: false },
    failures: [...audit.failures, note],
    evidence: [...audit.evidence, note],
  };
  geo.userData = { ...geo.userData, masterAudit: annotated };
  return annotated;
}

export async function buildSceneRoot(input: BuildInput): Promise<THREE.Group> {
  const root = new THREE.Group();
  root.name = 'SceneRoot';

  const panelTextures: THREE.Texture[] = [];
  for (const url of input.panelImageDataUrls ?? []) {
    const t = await loadDataUrlTexture(url);
    if (t) panelTextures.push(t);
  }

  let parts = input.spec?.parts ?? [];
  if (parts.length === 0) {
    parts = [
      {
        name: '基础地面',
        shape: 'box',
        color: '#2c3440',
        position: [0, -0.1, 0],
        size: [14, 0.2, 14],
        rotation: [0, 0, 0],
        material: 'cobble',
      },
      {
        name: input.name || '主景建筑',
        shape: 'rounded_box',
        color: input.color || '#6a7888',
        position: [0, 1.5, -2.5],
        size: [4, 3, 2],
        rotation: [0, 0, 0],
        material: 'brick',
      },
    ];
  }

  let panelIdx = 0;
  const detail: DetailLevel = input.detail && input.detail in MASTER_PROFILES ? input.detail : 'medium';
  const profile = profileOf(detail);
  const groupNodes = new Map<string, THREE.Group>();
  const sceneParts: SceneAuditPart[] = [];
  const records: ScenePartRecord[] = [];
  const materialCache = new Map<string, THREE.MeshPhysicalMaterial>();

  // 第一步：按目标误差逐件生成母版几何并建立整场景精确成本账本（含实例放大/非索引/顶点分配）。
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const matKind = inferMaterial(p);
    const role = inferRole(p);
    const panelTex = role === 'image_panel' && panelTextures.length > 0
      ? panelTextures[panelIdx++ % panelTextures.length]
      : undefined;
    const panelTexId = panelTex ? panelTextures.indexOf(panelTex) : -1;
    const rawSize = (p.size ?? [1, 1, 1]) as [number, number, number];
    const woodRepeat = matKind === 'wood'
      ? Math.max(1, Math.round(Math.max(Math.abs(Number(rawSize[0]) || 1), Math.abs(Number(rawSize[2]) || 1)) / 2))
      : 0;
    const mirror = matKind === 'glass' && /(镜|mirror)/i.test(p.name || '') ? 1 : 0;
    const materialKey = [
      matKind, role, p.color ?? '', p.roughness ?? '', p.metalness ?? '', p.emissive ?? '', p.emissiveIntensity ?? '',
      panelTexId, mirror, woodRepeat,
      profile.texSize, profile.woodPlanks, profile.woodGrains,
      profile.brickRows, profile.brickCols, profile.tileCols, profile.tileRows,
      profile.fabricStep, profile.cobbleRows, profile.cobbleCols, profile.microDetail,
    ].join('|');
    let mat = materialCache.get(materialKey);
    if (!mat) {
      mat = createPhysicalMaterial(p, matKind, role, profile, panelTex);
      materialCache.set(materialKey, mat);
    }
    const geo = buildGeometry(p, detail);
    const audit = geo.userData.masterAudit as PartMasterAudit | undefined;
    const cleanName = (p.name || `Part_${i}`).replace(/__role_\w+/g, '');
    const taggedName = role !== 'default' ? `${cleanName}__role_${role}` : cleanName;
    const instances = polarInstanceCount(p);
    const positionAttr = geo.getAttribute('position');
    const positionCount = positionAttr ? positionAttr.count : 0;
    const indexAttr = geo.getIndex();
    const perInstanceSize = gltfPrimitiveSize(indexAttr ? indexAttr.count : null, positionCount);
    const targetSegments = maxAuditSegments(audit);
    const shapeProfile = budgetShapeProfile(p.shape || 'box', audit);
    records.push({
      p, role, cleanName, taggedName, mat, geo, audit, instances,
      perInstanceSize,
      allocationBytes: geometryAllocationBytes(geo),
      currentSegments: targetSegments,
      targetSegments,
      minSegments: shapeProfile.minSegments,
      dimension: shapeProfile.dimension,
      diagonalM: audit?.design.diagonalM ?? 0,
      protected: false,
      budgetReduced: false,
    });
  }

  // 面素比密度调度：仅超高精度且全部部件通过严格 densityHint 校验时启用；
  // 只对 upper/base 挤出壳体与 brush 刷毛阵列按预算重生成几何，其余部件保持固定。
  let faceDensityData: FaceDensitySummary | undefined;
  let densityEvidence: string | undefined;
  let densityPlanLimited = false;
  const densityDesign = input.spec?.densityDesign;
  const densityProfile = densityDesign?.profile;
  const useDesignPath = Boolean(densityDesign && densityProfile);
  const densityValidation = (detail === 'ultra' || useDesignPath) ? validateDensityHints(parts) : undefined;
  const densityActive = Boolean(densityValidation && densityValidation.ok && (detail === 'ultra' || useDesignPath));
  const designPathActive = densityActive && useDesignPath && Boolean(densityDesign && densityProfile);
  const targetRatio = designPathActive && densityProfile ? densityProfile.ratios[detail] : FACE_DENSITY_TARGET;
  const densityInputs: DensityGradeInput[] = [];
  const builtNodes = new Map<number, THREE.Object3D>();
  const resamplePanels = new Map<number, {
    surface: DensityShellRegion;
    envelope: { min: [number, number, number]; max: [number, number, number]; size: [number, number, number] };
  }>();
  if (densityActive && densityValidation && densityValidation.ok) {
    const hints = densityValidation.hints;
    if (designPathActive) {
      const shellYs: Record<'upper' | 'base', number[]> = { upper: [], base: [] };
      for (let i = 0; i < records.length; i++) {
        const region = hints[i]!.region;
        if (region !== 'upper' && region !== 'base') continue;
        const r = records[i]!;
        if (r.p.shape !== 'extrude') continue;
        const y = Number((r.p.position as number[] | undefined)?.[1]);
        shellYs[region].push(Number.isFinite(y) ? y : 0);
      }
      const avg = (vals: number[]): number | undefined =>
        vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : undefined;
      const upperY = avg(shellYs.upper);
      const baseY = avg(shellYs.base);
      for (let i = 0; i < records.length; i++) {
        const r = records[i]!;
        const hint = hints[i]!;
        if (!isResampleThinPanelPart(r.p, hint.region, hint.pixels)) continue;
        const panelY = Number((r.p.position as number[] | undefined)?.[1]);
        const py = Number.isFinite(panelY) ? panelY : 0;
        let surface: DensityShellRegion = 'base';
        if (upperY !== undefined && baseY !== undefined) {
          surface = Math.abs(py - upperY) <= Math.abs(py - baseY) ? 'upper' : 'base';
        } else if (upperY !== undefined) {
          surface = 'upper';
        }
        r.geo.computeBoundingBox();
        const box = r.geo.boundingBox;
        if (!box) continue;
        resamplePanels.set(i, {
          surface,
          envelope: {
            min: [box.min.x, box.min.y, box.min.z],
            max: [box.max.x, box.max.y, box.max.z],
            size: [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z],
          },
        });
      }
    }
    if (designPathActive && densityDesign && densityProfile) {
      const surface = designShellSurface(densityProfile, densityDesign);
      for (let i = 0; i < records.length; i++) {
        const r = records[i]!;
        const hint = hints[i]!;
        const isShellRegion = hint.region === 'upper' || hint.region === 'base';
        if (isShellRegion) {
          // 仅按服务端注入 profile 调整物理材质，保留原底色与贴图。
          const mat = r.mat.clone();
          mat.roughness = surface.roughness;
          mat.metalness = surface.metalness;
          mat.clearcoat = surface.clearcoat;
          mat.clearcoatRoughness = Math.max(0.04, surface.roughness * 0.5);
          r.mat = mat;
        }
      }
    }
    // 逐件输入：真实几何包围盒尺寸、最终 PBR 与颜色细节，reference 作为分配权重。
    const budgetParts = hints.map((hint, i) => {
      const r = records[i]!;
      const shape = r.p.shape || 'box';
      const tuft = isBristleTuftPart({ ...r.p, role: r.role });
      const shellResample = shape === 'extrude' && (hint.region === 'upper' || hint.region === 'base')
        || resamplePanels.has(i);
      const kind: FaceBudgetPartKind = shellResample
        ? 'shell'
        : (tuft && hint.region === 'brush' ? 'brush' : 'fixed');
      const indexAttr = r.geo.getIndex();
      const positionAttr = r.geo.getAttribute('position');
      const baselineTriangles = indexAttr
        ? Math.floor(indexAttr.count / 3)
        : Math.floor((positionAttr ? positionAttr.count : 0) / 3);
      let weight: number | undefined;
      if (designPathActive && densityDesign && densityProfile) {
        r.geo.computeBoundingBox();
        const box = r.geo.boundingBox;
        const boxSize = box ? box.getSize(new THREE.Vector3()) : new THREE.Vector3(1, 1, 1);
        const fallback = (r.p.size ?? [1, 1, 1]) as [number, number, number];
        const sizeM: [number, number, number] = [
          boxSize.x > 1e-9 ? boxSize.x : Math.max(1e-9, Math.abs(fallback[0])),
          boxSize.y > 1e-9 ? boxSize.y : Math.max(1e-9, Math.abs(fallback[1])),
          boxSize.z > 1e-9 ? boxSize.z : Math.max(1e-9, Math.abs(fallback[2])),
        ];
        const roughness = Math.min(1, Math.max(0, Number(r.mat.roughness) || 0));
        const metalness = Math.min(1, Math.max(0, Number(r.mat.metalness) || 0));
        const input: DensityGradeInput = {
          sizeM,
          shape,
          region: hint.region,
          roughness,
          metalness,
          colorDetail: hint.colorDetail ?? 0,
          complexity: hint.complexity,
          fiber: tuft,
        };
        densityInputs[i] = input;
        weight = gradeDensity(input, densityDesign).reference;
      }
      return {
        index: i,
        name: r.cleanName,
        region: hint.region,
        pixels: hint.pixels,
        complexity: hint.complexity,
        instances: r.instances,
        baselineTriangles,
        kind,
        ...(weight !== undefined ? { weight } : {}),
      };
    });
    const plan = planFaceBudget({
      subjectPixels: densityValidation.subjectPixels,
      parts: budgetParts,
      ...(designPathActive ? {
        options: {
          targetRatio,
          brushShare: 0.5,
          shellMinRatio: 0.6,
          maxShellInstanceTriangles: 500000,
          hardMaxTriangles: DESIGN_PATH_HARD_MAX_TRIANGLES,
        },
      } : {}),
    });
    densityPlanLimited = plan.limited;
    for (let i = 0; i < plan.parts.length; i++) {
      const pp = plan.parts[i]!;
      const r = records[i]!;
      const hint = hints[i]!;
      if (pp.kind !== 'shell' && pp.kind !== 'brush') continue;
      if (pp.targetInstanceTriangles <= pp.baselineInstanceTriangles) continue;
      let nextGeo: THREE.BufferGeometry | undefined;
      if (pp.kind === 'shell') {
        const panelInfo = resamplePanels.get(i);
        nextGeo = buildDensityShell(
          r.p,
          pp.targetInstanceTriangles,
          panelInfo ? panelInfo.surface : hint.region as DensityShellRegion,
        );
        if (nextGeo && panelInfo) {
          nextGeo.computeBoundingBox();
          const nb = nextGeo.boundingBox;
          const ob = panelInfo.envelope;
          const ok = Boolean(nb) && [0, 1, 2].every((axis) => {
            const extent = Math.max(1e-4, ob.size[axis]!);
            const tol = axis === 2 ? Math.max(1e-4, 0.02 * extent) : Math.max(1e-3, 0.03 * extent);
            const nmin = axis === 0 ? nb!.min.x : axis === 1 ? nb!.min.y : nb!.min.z;
            const nmax = axis === 0 ? nb!.max.x : axis === 1 ? nb!.max.y : nb!.max.z;
            return Math.abs(nmin - ob.min[axis]!) <= tol && Math.abs(nmax - ob.max[axis]!) <= tol;
          });
          if (!ok) {
            // 薄板厚度/包络与原件不一致时回退原几何，不伪装成合格复核。
            nextGeo.dispose?.();
            nextGeo = undefined;
          }
        }
      } else {
        const size = (r.p.size ?? [1, 1, 1]) as [number, number, number];
        const brushFaces = designPathActive ? Math.min(pp.targetInstanceTriangles, 12000) : pp.targetInstanceTriangles;
        const minSegments = designPathActive ? 5 : Math.round(pp.baselineInstanceTriangles / 28);
        nextGeo = buildDensityBrush(size, brushFaces, minSegments);
      }
      if (!nextGeo) continue;
      const nextIndex = nextGeo.getIndex();
      const nextPos = nextGeo.getAttribute('position');
      const actualTriangles = nextIndex
        ? Math.floor(nextIndex.count / 3)
        : Math.floor((nextPos ? nextPos.count : 0) / 3);
      if (!(actualTriangles > 0) || actualTriangles < pp.baselineInstanceTriangles) {
        nextGeo.dispose?.();
        continue;
      }
      const label = pp.kind === 'shell' ? 'density-shell' : 'density-brush';
      // 新网格未重新测量弦高/转角：使用空 checks 重建审计并明确标记未复测，
      // 不沿用旧几何的误差数值与 pass 结论，也不允许以面数替代几何验收。
      const densitySurface = nextGeo.userData.densitySurface as {
        actualFaces?: number; ringCount?: number; profileSegments?: number;
      } | undefined;
      const bristleTuft = nextGeo.userData.bristleTuft as {
        strandCount?: number; radialSegments?: number;
        density?: { triangleCount?: number; segmentMin?: number; segmentMax?: number; ringCount?: number };
      } | undefined;
      const evidenceLine = pp.kind === 'shell'
        ? `面素比密度重生成（${hint.region}）: density-shell 实际 ${densitySurface?.actualFaces ?? actualTriangles} 面/实例，上壳环数 ${densitySurface?.ringCount ?? 0}，轮廓分段 ${densitySurface?.profileSegments ?? 0}；新曲面弦高/转角未复测`
        : `面素比密度重生成（brush）: density-brush 实际 ${bristleTuft?.density?.triangleCount ?? actualTriangles} 面/实例，每束刷丝股数 ${bristleTuft?.strandCount ?? 0}，径向分段 ${bristleTuft?.radialSegments ?? 0}（${bristleTuft?.density?.segmentMin ?? 0}..${bristleTuft?.density?.segmentMax ?? 0}），环数 ${bristleTuft?.density?.ringCount ?? 0}；新曲面弦高/转角未复测`;
      const prevDiagonal = r.audit?.design.diagonalM ?? r.diagonalM;
      const nextAudit = createPartAudit({
        targetLevel: detail,
        profile: MASTER_PROFILES[detail]!,
        shape: pp.kind === 'shell' ? 'extrude' : 'bristle_tuft',
        diagonalM: prevDiagonal > 0 ? prevDiagonal : 1e-6,
        designBasis: `density-budget-${label}`,
        checks: {},
        surfaceErrorBoundM: 0,
        evidence: [evidenceLine],
        extraFailures: [
          `面素比密度重生成（${label}）新曲面未复测弦高/转角，不得以面数替代几何验收`,
        ],
        extraUnverified: [
          { item: 'density-regenerated-chord-angle', reason: '新壳/新刷丝网格未重新测量弦高与转角；原基准误差数值与结论不适用于新几何' },
        ],
      });
      r.geo.dispose?.();
      r.geo = nextGeo;
      r.audit = nextAudit;
      nextGeo.userData = { ...nextGeo.userData, masterAudit: nextAudit };
      r.perInstanceSize = gltfPrimitiveSize(
        nextGeo.getIndex() ? nextGeo.getIndex()!.count : null,
        nextGeo.getAttribute('position')?.count ?? 0,
      );
      r.allocationBytes = geometryAllocationBytes(nextGeo);
      // 密度几何不再参与按分段降级的旧预算路径，避免被重建回基准几何。
      r.currentSegments = 0;
      r.minSegments = 0;
      r.protected = true;
      r.budgetReduced = false;
    }
  }

  // 保护主体：设计包围盒对角线最大的曲面部件放到最后才按需降级。
  const curvedCandidates = records.filter((r) =>
    r.dimension > 0 && r.currentSegments > r.minSegments && r.perInstanceSize > 0);
  if (curvedCandidates.length > 0) {
    const main = curvedCandidates.reduce((best, r) => (r.diagonalM > best.diagonalM ? r : best), curvedCandidates[0]!);
    main.protected = true;
  }

  // 第二步：总预算。未超限时一件不降；超限时只对高贡献曲面按需降低 maxSegments，并逐轮实测复核。
  const originalTotalSize = records.reduce((sum, r) => sum + r.perInstanceSize * r.instances, 0);
  for (let iter = 0; iter < 8; iter++) {
    const totalSize = records.reduce((sum, r) => sum + r.perInstanceSize * r.instances, 0);
    const totalAlloc = records.reduce((sum, r) => sum + r.allocationBytes, 0);
    if (totalSize <= SCENE_SIZE_BUDGET && totalAlloc <= SCENE_VERTEX_BYTES_BUDGET) break;
    const plan = planGeometryBudget(records.map((r): GeometryBudgetPart => ({
      instanceSize: r.perInstanceSize,
      instances: r.instances,
      allocationBytes: r.allocationBytes,
      currentSegments: r.currentSegments,
      minSegments: r.minSegments,
      dimension: r.dimension,
      diagonalM: r.diagonalM,
      protected: r.protected,
    })), { sizeBudget: SCENE_SIZE_BUDGET, vertexBudget: SCENE_VERTEX_BYTES_BUDGET });
    if (!plan.reduced) break;
    let rebuilt = false;
    for (let i = 0; i < records.length; i++) {
      const r = records[i]!;
      const cap = plan.caps[i]!;
      if (cap >= r.currentSegments) continue;
      if (r.appliedCap !== undefined && cap >= r.appliedCap) continue;
      const geo = buildGeometry(r.p, detail, { maxSegments: cap });
      const rawAudit = geo.userData.masterAudit as PartMasterAudit | undefined;
      const newSegments = maxAuditSegments(rawAudit);
      if (newSegments > 0 && newSegments < r.currentSegments) {
        r.appliedCap = cap;
        r.currentSegments = newSegments;
        r.audit = rawAudit ? withBudgetReductionNote(geo, rawAudit, r.targetSegments, newSegments) : rawAudit;
        r.budgetReduced = true;
        r.geo.dispose?.();
        r.geo = geo;
        const positionAttr = geo.getAttribute('position');
        r.perInstanceSize = gltfPrimitiveSize(geo.getIndex()?.count ?? null, positionAttr ? positionAttr.count : 0);
        r.allocationBytes = geometryAllocationBytes(geo);
        rebuilt = true;
      } else {
        // 该 cap 已被 three 最小分段钳制而未实际降段：记录最小分段，避免重复规划。
        r.appliedCap = cap;
        r.minSegments = Math.max(r.minSegments, r.currentSegments);
      }
    }
    if (!rebuilt) break;
  }

  // 面素比密度汇总在总预算降级完成后对最终几何统计，避免过期数值；
  // 超高旧路径或带 profile 的新设计路径且通过严格 densityHint 校验时启用。
  if (densityActive && densityValidation && densityValidation.ok) {
    const regionTriangles: Record<FaceDensityRegion, number> = {
      upper: 0, base: 0, brush: 0, wheel: 0, other: 0,
    };
    for (const r of records) {
      const region = (r.p as { densityHint?: DensityHint }).densityHint?.region;
      if (!region) continue;
      regionTriangles[region] += countValidTriangles(r.geo) * r.instances;
    }
    const regionPixels = densityValidation.regionPixels;
    const entries = FACE_DENSITY_REGIONS.map((region) => ({
      region,
      pixels: regionPixels[region],
      triangles: regionTriangles[region],
    }));
    const actualTotal = entries.reduce((sum, e) => sum + e.triangles, 0);
    const goal = targetRatio * densityValidation.subjectPixels;
    const toleratedMin = goal * (1 - FACE_DENSITY_TOLERANCE);
    const toleratedMax = goal * (1 + FACE_DENSITY_TOLERANCE);
    let limited = densityPlanLimited
      || actualTotal < toleratedMin - 1e-6
      || actualTotal > toleratedMax + 1e-6
      || actualTotal > (designPathActive ? DESIGN_PATH_HARD_MAX_TRIANGLES : FACE_DENSITY_HARD_MAX_TRIANGLES) + 1e-6;
    for (const region of FACE_DENSITY_REGIONS) {
      const rp = regionPixels[region];
      if (rp > 0 && regionTriangles[region] > FACE_DENSITY_LOCAL_MAX * rp + 1e-6) limited = true;
    }
    faceDensityData = buildFaceDensitySummary({
      subjectPixels: densityValidation.subjectPixels,
      entries,
      limited,
      target: targetRatio,
    });
    const ratioText = faceDensityData.ratio === null ? '—' : faceDensityData.ratio.toFixed(3);
    densityEvidence = `面素比密度: F/P=${ratioText} (F=${faceDensityData.triangles}, P=${faceDensityData.subjectPixels}); limited=${faceDensityData.limited}; regions=${faceDensityData.regions.map((r) => `${r.region}:${r.triangles}/${r.pixels}`).join(', ')}`;
  }

  // 第三步：按最终几何建节点；polar 阵列只在组节点保留一份 masterAudit，避免每实例重复 JSON。
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const p = r.p;
    const pos = p.position ?? [0, 0, 0];
    const rot = p.rotation ?? [0, 0, 0];
    const partAudit = r.audit;
    let builtNode: THREE.Object3D;
    if (r.instances >= 2) {
      // Declarative radial array (e.g. 24 CNC cutter teeth, speaker vents, stage lights, brush bristles)
      const arrGroup = buildPolarArrayGroup({
        name: r.taggedName,
        childNamePrefix: r.cleanName,
        position: [pos[0], pos[1], pos[2]],
        rotationDeg: [rot[0], rot[1], rot[2]],
        shape: p.shape,
        count: r.instances,
        radius: p.polarRadius ?? 0.2,
        tiltDeg: p.polarTilt ?? 0,
        geometry: r.geo,
        material: r.mat,
        userData: partAudit ? { masterAudit: partAudit } : undefined,
      });
      builtNode = arrGroup;
    } else {
      const mesh = new THREE.Mesh(r.geo, r.mat);
      mesh.name = r.taggedName;
      mesh.position.set(pos[0], pos[1], pos[2]);
      mesh.rotation.set(
        THREE.MathUtils.degToRad(rot[0]),
        THREE.MathUtils.degToRad(rot[1]),
        THREE.MathUtils.degToRad(rot[2]),
      );
      if (partAudit) mesh.userData = { ...mesh.userData, masterAudit: partAudit };
      builtNode = mesh;
    }

    builtNodes.set(i, builtNode);
    const groupLabel = p.group?.trim();
    if (groupLabel) {
      let grp = groupNodes.get(groupLabel);
      if (!grp) {
        grp = new THREE.Group();
        grp.name = `Group__${groupLabel}`;
        groupNodes.set(groupLabel, grp);
        root.add(grp);
      }
      grp.add(builtNode);
    } else {
      root.add(builtNode);
    }
  }

  // 装配拟合（含刷丝束轴向接地延长）在场景级 masterAudit 生成前执行，
  // 使场景审计、部件审计与 GLB 导出都读取拟合后的真实几何参数；幂等。
  try {
    fitPropAssembly(root);
  } catch {
    // 装配拟合是校正增强，不能阻断原有母版 GLB 导出；失败时保留原几何。
  }
  if (designPathActive && densityDesign && densityValidation && densityValidation.ok) {
    root.updateMatrixWorld(true);
    const hints = densityValidation.hints;
    const guideItems = records.map((r, i) => {
      const node = builtNodes.get(i);
      let sizeM: [number, number, number] = [1, 1, 1];
      if (node) {
        const box = new THREE.Box3().setFromObject(node, true);
        if (!box.isEmpty()) {
          const size = box.getSize(new THREE.Vector3());
          sizeM = [
            Math.max(1e-6, size.x),
            Math.max(1e-6, size.y),
            Math.max(1e-6, size.z),
          ];
        }
      }
      const input = densityInputs[i] ?? {
        sizeM,
        shape: r.p.shape || 'box',
        region: hints[i]!.region,
        roughness: Math.min(1, Math.max(0, Number(r.mat.roughness) || 0)),
        metalness: Math.min(1, Math.max(0, Number(r.mat.metalness) || 0)),
        colorDetail: hints[i]!.colorDetail ?? 0,
        complexity: hints[i]!.complexity,
        fiber: isBristleTuftPart({ ...r.p, role: r.role }),
      };
      return {
        name: r.cleanName,
        instances: r.instances,
        pixels: hints[i]!.pixels,
        triangles: countValidTriangles(r.geo) * r.instances,
        input: { ...input, sizeM },
      };
    });
    root.userData = {
      ...root.userData,
      densityGuide: { version: 1, design: densityDesign, items: guideItems },
    };
  }
  for (const r of records) {
    const p = r.p;
    const partAudit = r.audit;
    const positionAttr = r.geo.getAttribute('position');
    const vertexCount = positionAttr ? positionAttr.count : 0;
    const indexAttr = r.geo.getIndex();
    const geometryTriangles = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(vertexCount / 3);
    sceneParts.push({
      name: r.cleanName || r.taggedName,
      shape: p.shape || 'box',
      diagonalM: partAudit?.design.diagonalM ?? 0,
      chordLimitM: partAudit?.target.chordLimitM ?? 0,
      verdict: partAudit?.verdict ?? 'not_met',
      maxSurfaceErrorM: partAudit?.actual.maxSurfaceErrorM ?? 0,
      maxTurnAngleDeg: partAudit?.actual.maxTurnAngleDeg ?? 0,
      failures: partAudit?.failures.length ? partAudit.failures : (partAudit ? [] : ['缺少 masterAudit 几何验收记录']),
      instances: r.instances,
      triangles: geometryTriangles * r.instances,
      vertices: vertexCount * r.instances,
    });
  }

  const finalTotalSize = records.reduce((sum, r) => sum + r.perInstanceSize * r.instances, 0);
  const finalAllocation = records.reduce((sum, r) => sum + r.allocationBytes, 0);
  const reducedRecords = records.filter((r) => r.budgetReduced);
  const extraFailures: string[] = [];
  if (reducedRecords.length > 0) {
    extraFailures.push(`几何总预算：GLB 单场景网格总额 ${originalTotalSize} → ${finalTotalSize}（预算 ${SCENE_SIZE_BUDGET}，顶点分配 ${finalAllocation}/${SCENE_VERTEX_BYTES_BUDGET}B）；对 ${reducedRecords.length} 个高贡献曲面部件按需降低细分，目标档位与设计规格保留，实际误差见各部件 checks，总体如实标记 not_met`);
  } else if (finalTotalSize > SCENE_SIZE_BUDGET || finalAllocation > SCENE_VERTEX_BYTES_BUDGET) {
    extraFailures.push(`几何总预算仍超限：场景网格额 ${finalTotalSize}（预算 ${SCENE_SIZE_BUDGET}）或顶点分配 ${finalAllocation}B（预算 ${SCENE_VERTEX_BYTES_BUDGET}B），所有可降曲面已到最小分段`);
  }
  const extraEvidence = [
    `GLB 几何预算: sceneSize=${finalTotalSize}/${SCENE_SIZE_BUDGET}; allocationBytes=${finalAllocation}/${SCENE_VERTEX_BYTES_BUDGET}; reducedParts=${reducedRecords.length}${reducedRecords.length ? ' [' + reducedRecords.map((r) => `${r.cleanName}:${r.targetSegments}->${r.currentSegments}段`).join('; ') + ']' : ''}`,
  ];
  if (densityEvidence) extraEvidence.push(densityEvidence);
  const sceneAudit = createSceneAudit({
    targetLevel: detail,
    profile: MASTER_PROFILES[detail]!,
    parts: sceneParts,
    extraFailures,
    extraEvidence,
  });
  const referenceAudits = records.flatMap((r) => {
    const ref = (r.audit as (PartMasterAudit & { referenceDetail?: ReferenceDetailAudit }) | undefined)?.referenceDetail;
    return ref ? [{ name: r.cleanName, ref }] : [];
  });
  if (referenceAudits.length > 0) {
    const referenceSummary = {
      schema: 'vmaker.referenceDetail.scene.v1',
      ...(referenceAudits.find((a) => a.ref.referenceId)?.ref.referenceId
        ? { referenceId: referenceAudits.find((a) => a.ref.referenceId)!.ref.referenceId }
        : {}),
      parts: referenceAudits.map(({ name, ref }) => ({
        name,
        box: ref.box,
        detailScore: ref.detailScore,
        boostRequested: ref.boostRequested,
        boostApplied: ref.boostApplied,
        planarOnly: ref.planarOnly,
      })),
    };
    (sceneAudit as SceneMasterAudit & { referenceDetail?: typeof referenceSummary }).referenceDetail = referenceSummary;
    sceneAudit.evidence.push(
      `参考图细节增强：${referenceAudits.length} 个部件含服务端实测 referenceDetail；` +
      `请求提升 ${referenceAudits.filter((a) => a.ref.boostRequested > 1 && !a.ref.planarOnly).length} 个曲面部件，` +
      `实际提升 ${referenceAudits.filter((a) => a.ref.boostApplied > 1).length} 个；` +
      `平面部件 ${referenceAudits.filter((a) => a.ref.planarOnly).length} 个未增加三角面；参考框为估算区域非精确掩码，不作相似度承诺`,
    );
  }
  root.userData = { ...root.userData, masterAudit: sceneAudit };
  if (faceDensityData) root.userData = { ...root.userData, faceDensity: faceDensityData };
  const partAuditBytes = records.reduce((sum, r) =>
    sum + (r.audit ? utf8ByteLength(JSON.stringify(r.audit)) : 0), 0);
  const jsonEstimate = partAuditBytes * 2 + utf8ByteLength(JSON.stringify(sceneAudit)) + 128 * 1024;
  if (jsonEstimate > SCENE_JSON_BYTES_BUDGET) {
    const dropDuplicateNodeAudits = (obj: THREE.Object3D) => {
      for (const child of obj.children) {
        if (child.userData && 'masterAudit' in child.userData) {
          const next = { ...child.userData };
          delete next.masterAudit;
          child.userData = next;
        }
        dropDuplicateNodeAudits(child);
      }
    };
    dropDuplicateNodeAudits(root);
    sceneAudit.evidence.push(`JSON 预算：节点重复 audit 已省略（估算 ${jsonEstimate}B > 预算 ${SCENE_JSON_BYTES_BUDGET}B），各几何 primitive extras.masterAudit 与根场景审计保留`);
  }
  return root;
}

async function exportSceneGlb(input: BuildInput): Promise<string> {
  const root = await buildSceneRoot(input);
  const exporter = new GLTFExporter();
  const glb = await new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      root,
      (res) => (res instanceof ArrayBuffer ? resolve(res) : reject(new Error('GLTFExporter did not return binary GLB'))),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
      { binary: true },
    );
  });

  const bytes = new Uint8Array(glb);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 渲染 2x2 多视角三维模型审查拼图（Studio Lightformer 棚拍光影），供 MiniMax-M4 视觉自审与打分。 */
async function renderModelReviewSheet(input: BuildInput): Promise<{ jpegBase64: string; width: number; height: number }> {
  const tileW = 512;
  const tileH = 288;
  const canvas = document.getElementById('stage') as HTMLCanvasElement;
  canvas.width = tileW;
  canvas.height = tileH;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(tileW, tileH, false);
  renderer.setPixelRatio(1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.18;

  const scene = new THREE.Scene();
  scene.background = makeStudioBackdropTexture('#182436', '#0c121d', '#060910');
  scene.environment = createStudioLightformerEnv(renderer, 'studio_commercial');
  scene.environmentIntensity = 1.35;

  scene.add(new THREE.HemisphereLight('#f5f7ff', '#283040', 0.75));
  const key = new THREE.DirectionalLight('#fff5e6', 2.5);
  key.position.set(-4.5, 7.5, 5.5);
  scene.add(key);
  const rim = new THREE.DirectionalLight('#6ce4ff', 1.6);
  rim.position.set(5, 4, -4.5);
  scene.add(rim);

  const root = await buildSceneRoot(input);
  scene.add(root);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const center = box.isEmpty() ? new THREE.Vector3(0, 1, 0) : box.getCenter(new THREE.Vector3());
  const size = box.isEmpty() ? new THREE.Vector3(2, 2, 2) : box.getSize(new THREE.Vector3());
  const radius = Math.max(0.6, size.length() * 0.5);
  const topTarget = new THREE.Vector3(center.x, box.min.y + size.y * 0.78, center.z);

  // Studio floor + soft contact shadow + subtle alignment grid
  const floorY = Math.min(0, box.min.y);
  const contact = new THREE.Mesh(
    new THREE.PlaneGeometry(radius * 2.8, radius * 2.8),
    new THREE.MeshBasicMaterial({ map: makeContactShadowTexture(), transparent: true, depthWrite: false }),
  );
  contact.rotation.x = -Math.PI / 2;
  contact.position.set(center.x, floorY + 0.002, center.z);
  scene.add(contact);

  const grid = new THREE.GridHelper(Math.max(4, Math.ceil(radius * 3)), 12, '#3a4c66', '#222d3d');
  grid.position.y = floorY;
  scene.add(grid);

  const camera = new THREE.PerspectiveCamera(36, tileW / tileH, 0.05, Math.max(120, radius * 25));
  const dist = radius * 2.55;
  const views: Array<{ label: string; pos: [number, number, number]; look: THREE.Vector3 }> = [
    { label: '1. FRONT 正视', pos: [center.x, center.y + size.y * 0.08, center.z + dist], look: center },
    { label: '2. 3/4 OBLIQUE 斜视', pos: [center.x + dist * 0.72, center.y + dist * 0.42, center.z + dist * 0.72], look: center },
    { label: '3. TOP-DOWN 俯视', pos: [center.x, center.y + dist * 1.08, center.z + dist * 0.22], look: center },
    { label: '4. UPPER DETAIL 细节特写', pos: [topTarget.x + dist * 0.34, topTarget.y + dist * 0.36, topTarget.z + dist * 0.42], look: topTarget },
  ];

  const sheet = document.createElement('canvas');
  sheet.width = tileW * 2;
  sheet.height = tileH * 2;
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#0b1018';
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  for (let i = 0; i < views.length; i++) {
    const v = views[i]!;
    camera.position.set(v.pos[0], v.pos[1], v.pos[2]);
    camera.lookAt(v.look);
    renderer.render(scene, camera);
    const gx = (i % 2) * tileW;
    const gy = Math.floor(i / 2) * tileH;
    ctx.drawImage(canvas, gx, gy);
    ctx.fillStyle = 'rgba(10, 16, 24, 0.78)';
    ctx.fillRect(gx + 10, gy + 10, 190, 26);
    ctx.fillStyle = '#8ef5d8';
    ctx.font = 'bold 14px sans-serif';
    ctx.fillText(v.label, gx + 18, gy + 28);
  }
  ctx.strokeStyle = '#2d3b4e';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(tileW, 0);
  ctx.lineTo(tileW, sheet.height);
  ctx.moveTo(0, tileH);
  ctx.lineTo(sheet.width, tileH);
  ctx.stroke();

  renderer.dispose();
  const dataUrl = sheet.toDataURL('image/jpeg', 0.9);
  return {
    jpegBase64: dataUrl.slice('data:image/jpeg;base64,'.length),
    width: sheet.width,
    height: sheet.height,
  };
}

if (typeof window !== 'undefined') {
  const builderApi = window as unknown as {
    buildThreeSceneGlb: typeof exportSceneGlb;
    renderThreeModelReview: typeof renderModelReviewSheet;
  };
  builderApi.buildThreeSceneGlb = exportSceneGlb;
  builderApi.renderThreeModelReview = renderModelReviewSheet;
}
