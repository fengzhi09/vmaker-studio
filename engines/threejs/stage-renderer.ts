import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { VRMLoaderPlugin, type VRM } from '@pixiv/three-vrm';
import {
  BatchedRenderer,
  ConstantColor,
  ConstantValue,
  GridEmitter,
  IntervalValue,
  ParticleSystem,
  RenderMode,
} from 'three.quarks';
import {
  BloomEffect,
  EffectComposer,
  EffectPass,
  KernelSize,
  NormalPass,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
  SSAOEffect,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import {
  PhysicalCamera,
  ShapedAreaLight,
  WebGLPathTracer,
} from 'three-gpu-pathtracer';
import {
  assignPrecisionUVs,
  createHdrStudioEquirect,
  createStudioCycloramaRig,
  createStudioLightformerEnv,
  makeConcentricLatheSteelMaps,
  makeContactShadowTexture,
  makeFineBeadBlastedTitaniumMaps,
  makeFinePebbledGripMaps,
  makeMicroGrainMaps,
  makeStudioBackdropTexture,
} from './studio-env.js';
import {
  buildMotionPlan,
  computeHeadLook,
  sampleActorMotion,
  type ActorPoseSample,
  type MotionPlan,
  type StageActionName,
  type StageSegmentName,
} from './stage-motion.js';
import { keyframeOrbitSpan, sampleKeyframes, solveCameraFrame, sortKeyframes, type OccluderBox, type SubjectBox, type StageKeyframe } from './stage-camera.js';
import { solveLightingRig } from './stage-lighting.js';
import { applyStageDetail } from './stage-detail.js';
import { computeRotorAngle, detectFrontYaw } from './stage-rig.js';
import {
  applyRotorAssemblyAngles,
  setupRotorControls,
  type RotorControl,
} from './rotor-assembly.js';
import { applyPortraitGarmentDetail } from './stage-garment.js';
import { fitPropAssembly } from './assembly-fit.js';
import { buildOutdoorGround, collectOccluderBoxes } from './stage-ground.js';

type CameraSpec = {
  framing?: string;
  angle?: string;
  move?: string;
  focus?: string;
  light?: string;
};

export type StageCameraKeyframe = {
  t: number;
  pos: [number, number, number];
  lookAt: [number, number, number];
};

export type StageActorRole = 'person' | 'prop';

export type StageActorDirective = {
  index: number;
  pos: [number, number, number];
  rotY: number;
  scale?: number;
  action?: 'idle' | 'walk' | 'talk' | 'raise' | 'offer' | 'crouch';
  holdPhoneScreen?: boolean;
  endPos?: [number, number, number];
  endRotY?: number;
  spinSpeed?: number;
  role?: StageActorRole;
  heightM?: number;
};

export type StageDirection = {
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
    keyframes: StageCameraKeyframe[];
  };
  actors?: StageActorDirective[];
  actorMeta?: Array<{ role?: StageActorRole; heightM?: number }>;
  spinRotors?: boolean;
  heroSpin?: { enabled: boolean; speed?: number; floatAmp?: number };
  screenBounceColor?: string;
};

type StageInit = {
  frames: number;
  fps?: number;
  camera?: CameraSpec;
  sceneGlbBase64?: string;
  actorGlbsBase64?: string[];
  actorNames?: string[];
  actorRoles?: Array<StageActorRole | undefined>;
  actorHeights?: Array<number | undefined>;
  actorDetails?: Array<'low' | 'medium' | 'high' | 'ultra' | undefined>;
  actorPortraitUrls?: Array<string | undefined>;
  omitPartIds?: number[];
  enablePickPass?: boolean;
  pickWidth?: number;
  pickHeight?: number;
  pickColumns?: number;
  prompt?: string;
  direction?: StageDirection;
  hasScreenVideo?: boolean;
  quality?: 'studio' | 'ultra';
};

export type StagePickPart = {
  id: number;
  label: string;
  parent?: number;
};

type PickPassState = {
  width: number;
  height: number;
  columns: number;
  frames: number;
  parts: StagePickPart[];
  target: THREE.WebGLRenderTarget;
  pixelBuf: Uint8Array;
  atlasCanvas: HTMLCanvasElement;
  atlasCtx: CanvasRenderingContext2D;
  tileImage: ImageData;
  meshEntries: Array<{ mesh: THREE.Mesh; pickMat: THREE.MeshBasicMaterial }>;
  hideDuringPick: THREE.Object3D[];
  savedMats: THREE.Material[];
  savedVis: boolean[];
  lastPoseKey: string;
  clearColor: THREE.Color;
};

type SceneNodeSummary = {
  name: string;
  role: string;
  center: [number, number, number];
  size: [number, number, number];
};

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function parseRole(name: string): { cleanName: string; role: string } {
  const m = /__role_([a-z_]+)$/.exec(name);
  if (!m) return { cleanName: name, role: 'default' };
  return { cleanName: name.slice(0, m.index), role: m[1]! };
}

function makeSoftCircleTexture(r: number, g: number, b: number): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
  grad.addColorStop(0.45, `rgba(${r},${g},${b},0.45)`);
  grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeRainStreakTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0, 'rgba(180,225,255,0)');
  g.addColorStop(0.35, 'rgba(205,235,255,0.72)');
  g.addColorStop(0.85, 'rgba(225,245,255,0.92)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(5, 0, 6, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Generic helper: inspect a GLB's bounding box and named nodes so AI Director knows exact 3D coordinates! */
async function inspectSceneGlb(sceneGlbBase64: string): Promise<{
  bounds: { min: [number, number, number]; max: [number, number, number]; center: [number, number, number]; size: [number, number, number] };
  nodes: SceneNodeSummary[];
}> {
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(base64ToArrayBuffer(sceneGlbBase64), '');
  const root = gltf.scene;
  root.updateMatrixWorld(true);
  const fullBox = new THREE.Box3().setFromObject(root);
  const c = fullBox.getCenter(new THREE.Vector3());
  const s = fullBox.getSize(new THREE.Vector3());
  const nodes: SceneNodeSummary[] = [];
  root.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const b = new THREE.Box3().setFromObject(obj);
    if (b.isEmpty()) return;
    const bc = b.getCenter(new THREE.Vector3());
    const bs = b.getSize(new THREE.Vector3());
    const { cleanName, role } = parseRole(obj.name || 'Mesh');
    nodes.push({
      name: cleanName,
      role,
      center: [Number(bc.x.toFixed(2)), Number(bc.y.toFixed(2)), Number(bc.z.toFixed(2))],
      size: [Number(bs.x.toFixed(2)), Number(bs.y.toFixed(2)), Number(bs.z.toFixed(2))],
    });
  });
  return {
    bounds: {
      min: [Number(fullBox.min.x.toFixed(2)), Number(fullBox.min.y.toFixed(2)), Number(fullBox.min.z.toFixed(2))],
      max: [Number(fullBox.max.x.toFixed(2)), Number(fullBox.max.y.toFixed(2)), Number(fullBox.max.z.toFixed(2))],
      center: [Number(c.x.toFixed(2)), Number(c.y.toFixed(2)), Number(c.z.toFixed(2))],
      size: [Number(s.x.toFixed(2)), Number(s.y.toFixed(2)), Number(s.z.toFixed(2))],
    },
    nodes: nodes.slice(0, 120),
  };
}

/** Generic 3D smartphone prop attached in front of an actor when direction requests holdPhoneScreen */
function createGenericPhoneProp(): { group: THREE.Group; screen: THREE.Mesh } {
  const group = new THREE.Group();
  group.name = 'HeldSmartphoneProp';
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.34, 0.2, 0.018),
    new THREE.MeshStandardMaterial({ color: '#141820', roughness: 0.2, metalness: 0.85 }),
  );
  const screen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.315, 0.177),
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: new THREE.Color('#ffffff'),
      emissiveIntensity: 1.3,
      roughness: 0.12,
    }),
  );
  screen.name = 'HeldPhoneScreen';
  screen.position.set(0, 0, 0.011);
  const glow = new THREE.PointLight('#68d8ff', 1.8, 2.2, 1.5);
  glow.position.set(0, 0, 0.2);
  group.add(body, screen, glow);
  return { group, screen };
}

type PackedPlayback = {
  kind: 'packed';
  mixer: THREE.AnimationMixer;
  packedClip: THREE.AnimationClip;
  actions: Map<StageSegmentName, THREE.AnimationAction>;
};

type SimplePlayback = {
  kind: 'simple';
  mixer: THREE.AnimationMixer;
  clip: THREE.AnimationClip;
  action: THREE.AnimationAction;
  idle: boolean;
};

type ActorPlayback = PackedPlayback | SimplePlayback;

type ActorRuntime = {
  wrapper: THREE.Group;
  node: THREE.Object3D;
  role: StageActorRole;
  height: number;
  width: number;
  depth: number;
  plan: MotionPlan;
  rotors: RotorControl[];
  footBones: THREE.Object3D[];
  footClearance: number;
  elevationOffset: number;
  headBone?: THREE.Object3D;
  baseNodeY: number;
  explicitSpinSpeed: number;
  playback?: ActorPlayback;
  lead: boolean;
  lastSample: ActorPoseSample;
};


let state: {
  renderer: THREE.WebGLRenderer;
  composer?: EffectComposer;
  pathTracer?: WebGLPathTracer;
  ptCamera?: PhysicalCamera;
  ptSamples?: number;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  batchRenderer?: BatchedRenderer;
  world: RAPIER.World;
  vrms: VRM[];
  cfg: StageInit;
  focus: THREE.Vector3;
  baseDist: number;
  rotors: RotorControl[];
  actors: ActorRuntime[];
  groundY: number;
  focusMin: [number, number, number];
  focusMax: [number, number, number];
  occluders: OccluderBox[];
  groundHeightAt?: (x: number, z: number, fallback: number) => number;
  scenePivot?: THREE.Object3D;
  screenCanvas?: HTMLCanvasElement;
  screenTexture?: THREE.CanvasTexture;
  screenBounceLight?: THREE.PointLight;
  pick?: PickPassState;
  canvas: HTMLCanvasElement;
  sortedKeys?: StageKeyframe[];
  orbitIntent: boolean;
  framing: string;
  fov: number;
  aspect: number;
  width: number;
  height: number;
} | null = null;

async function initStage(cfg: StageInit): Promise<{ width: number; height: number; engines: string[] }> {
  await RAPIER.init();
  const canvas = document.getElementById('stage') as HTMLCanvasElement;
  const width = 1280;
  const height = 720;
  canvas.width = width;
  canvas.height = height;

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: false });
  } catch {
    // 避免 MSAA / 高性能上下文初始化失败直接阻断整条逐帧渲染
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'default', preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: false });
  }
  renderer.setSize(width, height, false);
  renderer.setPixelRatio(1);
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.12;

  const gl = renderer.getContext();
  const dbgExt = gl.getExtension('WEBGL_debug_renderer_info');
  const glRendererStr = String((dbgExt ? gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || '');
  const isSoftwareGl = /swiftshader|llvmpipe|software|basic render/i.test(glRendererStr);
  const isHardwareGpu = !isSoftwareGl;

  const dir = cfg.direction;
  const mood = dir?.lighting.mood ?? 'studio_commercial';
  const isUltra = cfg.quality === 'ultra';
  const useGpuPathTracer =
    isUltra &&
    isHardwareGpu &&
    mood === 'studio_commercial' &&
    (cfg.actorGlbsBase64?.length ?? 0) === 0 &&
    !cfg.hasScreenVideo;
  if (!useGpuPathTracer) {
    // 软件渲染关闭实时阴影贴图，改用角色接触阴影，保持逐帧输出且不卡死
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  }

  const scene = new THREE.Scene();
  const bgHex = dir?.lighting.bgColor || (mood === 'studio_commercial' ? '#03050a' : mood === 'warm_indoor' ? '#1c1612' : '#090d16');
  const fogDensity =
    mood === 'warm_indoor'
      ? Math.min(0.004, dir?.lighting.fogDensity ?? 0.003)
      : mood === 'studio_commercial'
        ? 0
        : (dir?.lighting.fogDensity ?? 0.032);
  scene.background = useGpuPathTracer
    ? new THREE.Color('#03050a')
    : mood === 'studio_commercial'
      ? makeStudioBackdropTexture('#182436', '#0b101a', '#04060b')
      : new THREE.Color(bgHex);
  if (fogDensity > 0 && !useGpuPathTracer) scene.fog = new THREE.FogExp2(bgHex, fogDensity);

  // PBR IBL environment: True 32-bit Float HDR Commercial Light-Tent Equirect for GPU PathTracer, Lightformer PMREM for Rasterizer
  if (useGpuPathTracer) {
    scene.environment = createHdrStudioEquirect(mood);
    scene.environmentIntensity = 0.92;
  } else {
    scene.environment = createStudioLightformerEnv(renderer, mood);
    scene.environmentIntensity =
      mood === 'studio_commercial'
        ? (isUltra ? 1.52 : 1.38)
        : mood === 'warm_indoor'
          ? 0.78
          : 0.72;
  }

  // Deterministic Rapier3D physics world
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.1, 0));
  world.createCollider(RAPIER.ColliderDesc.cuboid(30, 0.1, 30), groundBody);

  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const vrms: VRM[] = [];
  const rotors: RotorControl[] = [];
  const videoScreenMeshes: THREE.Mesh[] = [];
  const embeddedLights: Array<{ pos: THREE.Vector3; color: THREE.Color }> = [];
  const hideDuringPick: THREE.Object3D[] = [];
  const omitSet = new Set(cfg.omitPartIds ?? []);
  const allParts: StagePickPart[] = [];
  const partMeshes = new Map<number, THREE.Mesh[]>();
  const pickMaterialById = new Map<number, THREE.MeshBasicMaterial>();
  const getPickMat = (id: number) => {
    let mat = pickMaterialById.get(id);
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color().setRGB(id / 255, 0, 0, THREE.LinearSRGBColorSpace),
        toneMapped: false,
        fog: false,
        side: THREE.DoubleSide,
      });
      pickMaterialById.set(id, mat);
    }
    return mat;
  };
  let nextPartId = 1;
  let scenePivot: THREE.Object3D | undefined;
  let sceneBox: THREE.Box3 | undefined;
  let hasScene = false;
  let sceneCenter = new THREE.Vector3(0, 1.4, 0);
  let sceneSpan = 8;
  const sceneMeshesOrdered: Array<{ mesh: THREE.Mesh; cleanName: string; groupName?: string }> = [];

  if (cfg.sceneGlbBase64) {
    const gltf = await loader.parseAsync(base64ToArrayBuffer(cfg.sceneGlbBase64), '');
    const sceneRoot = gltf.scene;
    sceneRoot.updateMatrixWorld(true);
    applyStageDetail(sceneRoot, { scene, mood, direction: dir, useGpuPathTracer });
    const studioMetalGrain = mood === 'studio_commercial' && !useGpuPathTracer ? makeMicroGrainMaps(101, 0.3, 0.26, 4) : undefined;
    const beadMaps = useGpuPathTracer ? makeFineBeadBlastedTitaniumMaps() : undefined;
    const gripMaps = useGpuPathTracer ? makeFinePebbledGripMaps() : undefined;
    const latheMaps = useGpuPathTracer ? makeConcentricLatheSteelMaps() : undefined;
    sceneRoot.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      // Upgrade standard glTF materials (e.g. from Sculta CAD) to industrial satin/micro-textured MeshPhysicalMaterial
      if (mood === 'studio_commercial' && mesh.material instanceof THREE.MeshStandardMaterial && !(mesh.material instanceof THREE.MeshPhysicalMaterial)) {
        const srcMat = mesh.material;
        const matName = (srcMat.name || mesh.name || '').toLowerCase();
        const isEmissive = srcMat.emissive && srcMat.emissive.getHex() !== 0;
        const isDarkCavity = matName.includes('cavity') || matName.includes('seam');
        const isGrip = matName.includes('grip') || matName.includes('rubber') || matName.includes('leather');
        const isFoil = matName.includes('foil') || matName.includes('head_cap');
        const isSteel = matName.includes('steel') || matName.includes('chrome') || isFoil;
        const isGold = matName.includes('gold') || matName.includes('brass') || matName.includes('copper');
        const isMetallic = srcMat.metalness >= 0.65 && !isDarkCavity;

        if (useGpuPathTracer && beadMaps && gripMaps && latheMaps) {
          assignPrecisionUVs(mesh, isFoil || (isGold && mesh.name.toLowerCase().includes('head')) ? 'radial_top' : 'box', isGrip ? 3.2 : 3.8);
          if (isDarkCavity) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: new THREE.Color('#020306'),
              metalness: 0.08,
              roughness: 0.92,
            });
          } else if (isEmissive) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: srcMat.color.clone(),
              metalness: 0.0,
              roughness: 0.15,
              emissive: srcMat.emissive.clone(),
              emissiveIntensity: Math.max(srcMat.emissiveIntensity, 9.5),
            });
          } else if (isGrip) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: new THREE.Color('#ffffff'),
              map: gripMaps.map,
              metalness: 0.0,
              roughness: 1.0,
              roughnessMap: gripMaps.roughnessMap,
              normalMap: gripMaps.normalMap,
              normalScale: new THREE.Vector2(0.55, 0.55),
              clearcoat: 0.0,
            });
          } else if (isSteel) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: srcMat.color.clone(),
              metalness: Math.max(0.95, srcMat.metalness),
              roughness: 1.0,
              roughnessMap: latheMaps.roughnessMap,
              normalMap: latheMaps.normalMap,
              normalScale: new THREE.Vector2(0.22, 0.22),
              clearcoat: 0.0,
            });
          } else if (isGold) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: srcMat.color.clone(),
              metalness: Math.max(0.94, srcMat.metalness),
              roughness: 1.0,
              roughnessMap: latheMaps.roughnessMap,
              normalMap: latheMaps.normalMap,
              normalScale: new THREE.Vector2(0.14, 0.14),
              clearcoat: 0.0,
            });
          } else if (isMetallic) {
            mesh.material = new THREE.MeshPhysicalMaterial({
              name: srcMat.name,
              color: srcMat.color.clone(),
              map: srcMat.map,
              metalness: srcMat.metalness,
              roughness: 1.0,
              roughnessMap: beadMaps.roughnessMap,
              normalMap: beadMaps.normalMap,
              normalScale: new THREE.Vector2(0.08, 0.08),
              clearcoat: 0.0,
            });
          }
        } else {
          mesh.material = new THREE.MeshPhysicalMaterial({
            name: srcMat.name,
            color: srcMat.color.clone(),
            map: srcMat.map,
            metalness: srcMat.metalness,
            roughness: srcMat.roughness,
            emissive: srcMat.emissive.clone(),
            emissiveMap: srcMat.emissiveMap,
            emissiveIntensity: isEmissive ? Math.max(srcMat.emissiveIntensity, 2.4) : srcMat.emissiveIntensity,
            transparent: srcMat.transparent,
            opacity: srcMat.opacity,
            side: srcMat.side,
            clearcoat: !isEmissive && (isMetallic || srcMat.roughness < 0.35) ? 0.38 : 0.04,
            clearcoatRoughness: isMetallic ? 0.14 : 0.28,
            ...(studioMetalGrain && !srcMat.bumpMap && !isEmissive && srcMat.roughness >= 0.22
              ? { bumpMap: studioMetalGrain.bumpMap, bumpScale: isMetallic ? 0.0025 : 0.005 }
              : {}),
          });
        }
      }
      const { cleanName, role } = parseRole(mesh.name || '');
      let groupName: string | undefined;
      let ancestor = mesh.parent;
      while (ancestor && ancestor !== sceneRoot) {
        const aname = (ancestor.name || '').trim();
        if (aname.startsWith('Group__')) {
          groupName = aname.slice('Group__'.length).trim() || undefined;
          break;
        }
        if (!(ancestor as THREE.Mesh).isMesh && aname && !/^(scene|rootnode|auxscene|sculta|group)$/i.test(aname)) {
          groupName = aname;
          break;
        }
        ancestor = ancestor.parent;
      }
      sceneMeshesOrdered.push({ mesh, cleanName: cleanName.trim() || '场景部件', groupName });
      if (role === 'video_screen') videoScreenMeshes.push(mesh);
      if (role === 'light') {
        const b = new THREE.Box3().setFromObject(mesh);
        const mat = mesh.material as THREE.MeshStandardMaterial;
        const col = mat?.emissive && mat.emissive.getHex() !== 0 ? mat.emissive.clone() : new THREE.Color('#ffd090');
        if (mat && !useGpuPathTracer) {
          const lit = mat.clone();
          lit.emissive = col.clone();
          lit.emissiveIntensity = Math.max(lit.emissiveIntensity || 0, 2.6);
          mesh.material = lit;
        }
        embeddedLights.push({ pos: b.getCenter(new THREE.Vector3()), color: col });
      }
    });
    rotors.push(...setupRotorControls(sceneRoot, sceneRoot));

    // If no AI direction was supplied, center small props automatically; when AI direction is present, preserve exact GLB world coordinates!
    const box = new THREE.Box3().setFromObject(sceneRoot);
    if (!box.isEmpty()) {
      hasScene = true;
      if (!dir) {
        const c = box.getCenter(new THREE.Vector3());
        sceneRoot.position.set(-c.x, -box.min.y, -c.z);
        const aligned = new THREE.Box3().setFromObject(sceneRoot);
        sceneBox = aligned;
        sceneCenter = aligned.getCenter(new THREE.Vector3());
        sceneSpan = Math.max(3, aligned.getSize(new THREE.Vector3()).length());
      } else {
        sceneBox = box;
        sceneCenter = box.getCenter(new THREE.Vector3());
        sceneSpan = Math.max(3, box.getSize(new THREE.Vector3()).length());
      }
    }
    scenePivot = sceneRoot;
    scene.add(sceneRoot);
  }

  // Commercial studio stage: deep velvet curved cyclorama + obsidian glass plinth for GPU PathTracer, or satin reflective floor for rasterizer
  if (mood === 'studio_commercial') {
    if (useGpuPathTracer) {
      const rig = createStudioCycloramaRig(sceneSpan);
      scene.add(rig);
      hideDuringPick.push(rig);
    } else {
      const floorGrain = makeMicroGrainMaps(77, 0.25, 0.24, 8);
      const floor = new THREE.Mesh(
        new THREE.CircleGeometry(14, 64),
        new THREE.MeshPhysicalMaterial({
          color: '#0a0f18',
          roughness: 0.26,
          roughnessMap: floorGrain.roughnessMap,
          bumpMap: floorGrain.bumpMap,
          bumpScale: 0.002,
          metalness: 0.65,
          clearcoat: 0.5,
          clearcoatRoughness: 0.22,
        }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.position.y = -0.005;
      floor.receiveShadow = true;
      scene.add(floor);
      hideDuringPick.push(floor);

      const shadowDecal = new THREE.Mesh(
        new THREE.PlaneGeometry(Math.max(2.6, sceneSpan * 1.15), Math.max(2.6, sceneSpan * 1.15)),
        new THREE.MeshBasicMaterial({ map: makeContactShadowTexture(), transparent: true, depthWrite: false }),
      );
      shadowDecal.rotation.x = -Math.PI / 2;
      shadowDecal.position.set(sceneCenter.x, 0.002, sceneCenter.z);
      scene.add(shadowDecal);
      hideDuringPick.push(shadowDecal);
    }
  }

  // Raycast Rapier3D physics world to find exact standing ground Y
  const ray = new RAPIER.Ray({ x: 0, y: 5.0, z: 0 }, { x: 0, y: -1, z: 0 });
  const hit = world.castRay(ray, 10.0, true);
  const groundY = hit ? 5.0 - hit.timeOfImpact : 0.0;

  // 室外场景：识别可行走基面并延续出画地面（不覆盖原路面/草地、保留原拾取）；室内/影棚不改
  const outdoorMood = mood !== 'studio_commercial' && mood !== 'warm_indoor';
  const outdoorGround =
    scenePivot && outdoorMood ? buildOutdoorGround(scenePivot, scene, { groundY, hideDuringPick }) : null;
  const groundHeightAt = outdoorGround ? (x: number, z: number, fallback: number) => outdoorGround.heightAt(x, z, fallback) : undefined;

  // 一次性收集静态场景障碍盒（灌木、长椅、树干、建筑等），供镜头求解避让遮挡；排除可行走地面/薄板，按体积去重保留整楼
  const occluders: OccluderBox[] = collectOccluderBoxes(scene, {
    groundLikeSet: outdoorGround?.groundLikeSet,
    groundY,
    extensionGroup: outdoorGround?.group,
  });

  // Load real actor/prop GLBs: role/heightM from library asset metadata (cfg) or saved direction (recipe replay)
  const customActorB64s = cfg.actorGlbsBase64 ?? [];
  const actorDirs = dir?.actors ?? [];
  const actorMetaSaved = dir?.actorMeta;
  let heldPhoneScreen: THREE.Mesh | undefined;
  const contactShadowMap = makeContactShadowTexture();
  type LoadedActor = {
    i: number;
    wrapper: THREE.Group;
    node: THREE.Object3D;
    vrm?: VRM;
    directive?: StageActorDirective;
    role: StageActorRole;
    targetH: number;
    width: number;
    depth: number;
    actorId: number;
    actorMeshes: THREE.Mesh[];
    rotors: RotorControl[];
    footBones: THREE.Object3D[];
    headBone?: THREE.Object3D;
    baseNodeY: number;
    playback?: ActorPlayback;
  };
  const loadedActors: LoadedActor[] = [];

  for (let i = 0; i < customActorB64s.length; i++) {
    const gltf = await loader.parseAsync(base64ToArrayBuffer(customActorB64s[i]!), '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    const node = vrm ? vrm.scene : gltf.scene;
    const directive = actorDirs.find((a) => a.index === i);
    const role: StageActorRole =
      cfg.actorRoles?.[i] === 'prop' || cfg.actorRoles?.[i] === 'person'
        ? cfg.actorRoles[i]!
        : actorMetaSaved?.[i]?.role === 'prop' || actorMetaSaved?.[i]?.role === 'person'
          ? actorMetaSaved[i]!.role!
          : directive?.role === 'prop' || directive?.role === 'person'
            ? directive.role
            : 'person';
    const isProp = role === 'prop';
    const rawMetaHeight = cfg.actorHeights?.[i] ?? actorMetaSaved?.[i]?.heightM ?? directive?.heightM;
    const metaHeight =
      typeof rawMetaHeight === 'number' && Number.isFinite(rawMetaHeight) && rawMetaHeight > 0
        ? Math.min(5, Math.max(0.05, rawMetaHeight))
        : undefined;
    const scaleMul = directive?.scale ?? 1;

    // 硬表面道具装配拟合：前置面板/玻璃/灯具与外壳对齐外移、旋转执行件脱离主体，须在包围盒与缩放前完成
    if (isProp) fitPropAssembly(node);

    const b = new THREE.Box3().setFromObject(node);
    const naturalH = Math.max(0.05, b.getSize(new THREE.Vector3()).y);
    // 人物按真实身高（米，默认 1.72m）绘制；非人道具按自身 GLB 自然尺寸或给定 heightM，绝不强制人形身高。
    const targetH = (metaHeight ?? (isProp ? naturalH : 1.72)) * scaleMul;

    if (Math.abs(targetH / naturalH - 1) > 1e-4) node.scale.multiplyScalar(targetH / naturalH);
    node.updateMatrixWorld(true);
    const b2 = new THREE.Box3().setFromObject(node);
    const c2 = b2.getCenter(new THREE.Vector3());
    const s2 = b2.getSize(new THREE.Vector3());

    // 硬表面道具：用通用前后语义部件推断正面轴并校正到 +Z，避免摄影正背混淆
    let frontYaw = 0;
    if (isProp) {
      const partBoxes: Array<{ name: string; center: [number, number, number]; size: [number, number, number]; emissive?: boolean }> = [];
      node.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        const mesh = obj as THREE.Mesh;
        const bb = new THREE.Box3().setFromObject(mesh);
        if (bb.isEmpty()) return;
        const bc = bb.getCenter(new THREE.Vector3());
        const bs = bb.getSize(new THREE.Vector3());
        const mat = mesh.material as THREE.MeshStandardMaterial | undefined;
        const emissive =
          Boolean(mat && mat.emissive && mat.emissive.getHex() !== 0) || parseRole(mesh.name || '').role === 'light';
        partBoxes.push({
          name: parseRole(mesh.name || '').cleanName || mesh.name || '',
          center: [bc.x, bc.y, bc.z],
          size: [bs.x, bs.y, bs.z],
          emissive,
        });
      });
      const detected = detectFrontYaw(partBoxes);
      if (detected.confidence >= 0.18 && Math.abs(detected.yaw) > 0.05) frontYaw = detected.yaw;
    }

    const wrapper = new THREE.Group();
    wrapper.name = isProp ? `PropWrapper_${i}` : `ActorWrapper_${i}`;
    const alignGroup = new THREE.Group();
    alignGroup.name = isProp ? `PropAlign_${i}` : `ActorAlign_${i}`;
    alignGroup.rotation.y = -frontYaw;
    node.position.set(-c2.x, -b2.min.y, -c2.z);
    alignGroup.add(node);
    wrapper.add(alignGroup);
    const baseNodeY = node.position.y;

    const actorId = nextPartId++;
    const actorLabel = (cfg.actorNames?.[i] ?? '').trim() || (isProp ? `道具${i + 1}` : `角色${i + 1}`);
    allParts.push({ id: actorId, label: actorLabel });
    const actorMeshes: THREE.Mesh[] = [];
    const footBones: THREE.Object3D[] = [];
    let headBone: THREE.Object3D | undefined;
    node.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        actorMeshes.push(mesh);
        // 道具发光件保持设计色的可见发光：glTF 导出强度常达 6+，经色调映射会漂白，按角色灯件限幅
        if (isProp) {
          const roleInfo = parseRole(mesh.name || '');
          const srcMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
          const emissive = Boolean(srcMat && srcMat.emissive && srcMat.emissive.getHex() !== 0);
          const coloredEmissive = Boolean(
            srcMat?.emissive && emissive &&
              Math.max(srcMat.emissive.r, srcMat.emissive.g, srcMat.emissive.b) -
                Math.min(srcMat.emissive.r, srcMat.emissive.g, srcMat.emissive.b) >
                0.02,
          );
          if (srcMat && roleInfo.role === 'light' && coloredEmissive) {
            // 彩色指示灯：直接按原 emissive 色相线性退压后无光照输出，避免白底高光与色调映射洗白
            const srcMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            const tuned = srcMats.map((src) => {
              const sm = src as THREE.MeshStandardMaterial | undefined;
              const em = sm?.emissive && sm.emissive.getHex() !== 0 ? sm.emissive : undefined;
              if (!sm || !em) return src;
              const color = em.clone();
              const peak = Math.max(color.r, color.g, color.b);
              if (peak > 0) color.multiplyScalar(Math.min(1, 0.42 / peak));
              return new THREE.MeshBasicMaterial({
                name: sm.name,
                color,
                map: sm.emissiveMap ?? undefined,
                toneMapped: false,
                transparent: sm.transparent,
                opacity: sm.opacity,
                side: sm.side,
                alphaTest: sm.alphaTest,
                vertexColors: sm.vertexColors,
              });
            });
            mesh.material = Array.isArray(mesh.material) ? tuned : tuned[0]!;
          } else if (srcMat && (roleInfo.role === 'light' || emissive)) {
            const lit = srcMat.clone();
            if (lit.emissive && lit.emissive.getHex() !== 0) {
              lit.emissiveIntensity = Math.min(2.0, Math.max(1.1, lit.emissiveIntensity || 1));
            }
            mesh.material = lit;
          }
        }
        if (!isSoftwareGl) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
        return;
      }
      const nm = (obj.name || '').trim();
      if (!nm) return;
      if (!headBone && /^head\b|^mixamorig:?head$|^head[_\.-]?\d*$/i.test(nm)) headBone = obj;
      if (footBones.length < 2 && /^foot\b|^foot[_\.-]?\d+$|^mixamorig:?foot/i.test(nm)) footBones.push(obj);
    });
    const actorRotors: RotorControl[] = setupRotorControls(node, wrapper);

    // 非人道具按部件名称拆分可拾取子部件（父子层级），删除子部件可单独重拍；人物仍按整体拾取。
    let actorPickMeshes: THREE.Mesh[] = actorMeshes;
    if (isProp && actorMeshes.length >= 2) {
      const byName = new Map<string, THREE.Mesh[]>();
      for (const mesh of actorMeshes) {
        const label = parseRole(mesh.name || '').cleanName.trim() || '部件';
        const list = byName.get(label) ?? [];
        list.push(mesh);
        byName.set(label, list);
      }
      if (byName.size >= 2 && nextPartId + byName.size <= 254) {
        actorPickMeshes = [];
        for (const [label, meshes] of byName) {
          const childId = nextPartId++;
          allParts.push({ id: childId, label, parent: actorId });
          partMeshes.set(childId, meshes);
          if (omitSet.has(childId)) for (const m of meshes) m.visible = false;
        }
      }
    }
    partMeshes.set(actorId, actorPickMeshes);
    if (omitSet.has(actorId)) {
      wrapper.visible = false;
      for (const m of actorMeshes) m.visible = false;
    }

    if (!isProp && directive?.holdPhoneScreen) {
      const phone = createGenericPhoneProp();
      // Place held smartphone naturally in front of actor's upper chest / right hand facing outward (+Z)
      phone.group.position.set(0.22, targetH * 0.72, 0.36);
      wrapper.add(phone.group);
      const phoneId = nextPartId++;
      allParts.push({ id: phoneId, label: '手持手机', parent: actorId });
      const phoneMeshes: THREE.Mesh[] = [];
      phone.group.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) phoneMeshes.push(obj as THREE.Mesh);
      });
      partMeshes.set(phoneId, phoneMeshes);
      if (omitSet.has(actorId) || omitSet.has(phoneId)) {
        phone.group.visible = false;
        for (const m of phoneMeshes) m.visible = false;
      } else {
        heldPhoneScreen = phone.screen;
      }
    }

    // 接触阴影贴片保证无实时阴影 / 软件渲染时人物与道具仍然落地、不悬浮
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(Math.max(0.45, s2.x * 1.6), Math.max(0.45, s2.z * 1.7)),
      new THREE.MeshBasicMaterial({ map: contactShadowMap, transparent: true, depthWrite: false, opacity: 0.62 }),
    );
    shadow.name = 'ActorContactShadow';
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.014;
    wrapper.add(shadow);
    hideDuringPick.push(shadow);

    scene.add(wrapper);
    if (vrm) vrms.push(vrm);

    let playback: ActorPlayback | undefined;
    if (!isProp && gltf.animations.length > 0) {
      const mixer = new THREE.AnimationMixer(node);
      const wanted = directive?.action ?? 'idle';
      const packed = gltf.animations.find((a) => a.name === 'Character' && Math.abs(a.duration - 18) < 0.25);
      if (packed) {
        playback = { kind: 'packed', mixer, packedClip: packed, actions: new Map() };
      } else {
        const sitRe = /(crouch|sit|kneel|squat)/i;
        const clip =
          gltf.animations.find((a) => a.name.toLowerCase().includes(wanted)) ??
          gltf.animations.find((a) => a.name !== 'RESET' && !sitRe.test(a.name)) ??
          gltf.animations.find((a) => a.name !== 'RESET') ??
          gltf.animations[0]!;
        const act = mixer.clipAction(clip);
        act.play();
        playback = { kind: 'simple', mixer, clip, action: act, idle: wanted === 'idle' };
      }
    }

    if (!isProp && typeof cfg.actorPortraitUrls?.[i] === 'string') {
      await applyPortraitGarmentDetail(node, cfg.actorPortraitUrls[i], { animations: gltf.animations }).catch(() => undefined);
    }

    loadedActors.push({
      i,
      wrapper,
      node,
      vrm,
      directive,
      role,
      targetH,
      width: s2.x,
      depth: s2.z,
      actorId,
      actorMeshes,
      rotors: actorRotors,
      footBones,
      headBone,
      baseNodeY,
      playback,
    });
  }

  // Place actors: director directives keep exact coords; fallback layout spreads by real footprint in front of scene, facing camera
  const fallbackActors = loadedActors.filter((a) => !a.directive);
  const fallbackWidths = fallbackActors.map((a) => Math.max(a.role === 'prop' ? 0.3 : 0.55, Math.min(3, a.width)));
  const fallbackGap = 0.35;
  const fallbackTotal = fallbackWidths.reduce((sum, w) => sum + w, 0) + fallbackGap * Math.max(0, fallbackWidths.length - 1);
  let fallbackCursorX = sceneCenter.x - fallbackTotal / 2;
  const fallbackSceneSize = sceneBox ? sceneBox.getSize(new THREE.Vector3()) : new THREE.Vector3(6, 3, 6);
  const fallbackZ = hasScene
    ? sceneCenter.z + Math.min(2.2, Math.max(0.6, fallbackSceneSize.z * (dir ? 0.18 : 0.15)))
    : 0.8;

  const actorRuntimes: ActorRuntime[] = [];
  const fps = cfg.fps || 30;
  for (const a of loadedActors) {
    const wrapper = a.wrapper;
    const directive = a.directive;
    let startPos: [number, number, number];
    let endPos: [number, number, number] | undefined;
    let startRotY = 0;
    let endRotY: number | undefined;
    let action: StageActionName | undefined;
    let elevationOffset = 0;
    if (directive) {
      const sx = directive.pos[0];
      const sz = directive.pos[2];
      const rawStartY = directive.pos[1] ?? groundY;
      const surfaceStart = groundHeightAt ? groundHeightAt(sx, sz, groundY) : groundY;
      elevationOffset = rawStartY > surfaceStart + 0.05 ? rawStartY - surfaceStart : 0;
      startPos = [sx, surfaceStart + elevationOffset, sz];
      if (directive.endPos) {
        let ex = directive.endPos[0];
        let ez = directive.endPos[2];
        if (sceneBox) {
          ex = THREE.MathUtils.clamp(ex, sceneBox.min.x - 1.5, sceneBox.max.x + 1.5);
          ez = THREE.MathUtils.clamp(ez, sceneBox.min.z - 1.5, sceneBox.max.z + 1.5);
        }
        const rawEndY = directive.endPos[1];
        const surfaceEnd = groundHeightAt ? groundHeightAt(ex, ez, groundY) : groundY;
        const endOffset =
          rawEndY !== undefined
            ? rawEndY > surfaceEnd + 0.05
              ? rawEndY - surfaceEnd
              : 0
            : elevationOffset;
        endPos = [ex, surfaceEnd + endOffset, ez];
      }
      startRotY = directive.rotY;
      endRotY = directive.endRotY;
      action = directive.action;
    } else {
      const idx = fallbackActors.indexOf(a);
      const width = fallbackWidths[idx] ?? 1;
      const cx = fallbackCursorX + width / 2;
      fallbackCursorX += width + fallbackGap;
      startPos = [cx, groundHeightAt ? groundHeightAt(cx, fallbackZ, groundY) : groundY, fallbackZ];
      startRotY = 0;
      action = 'idle';
    }
    const plan = buildMotionPlan({
      start: startPos,
      end: endPos,
      startRotY,
      endRotY,
      action,
      role: a.role,
      height: a.targetH,
      fps,
      frames: cfg.frames,
      phase: a.i * 0.37,
    });
    const sample0 = sampleActorMotion(plan, 0);
    wrapper.position.set(sample0.pos[0], sample0.pos[1], sample0.pos[2]);
    wrapper.rotation.y = sample0.yaw;
    let footClearance = 0;
    if (a.footBones.length > 0) {
      wrapper.updateMatrixWorld(true);
      let minY = Infinity;
      for (const fb of a.footBones) {
        const wp = new THREE.Vector3().setFromMatrixPosition(fb.matrixWorld);
        minY = Math.min(minY, wp.y);
      }
      if (Number.isFinite(minY)) footClearance = Math.max(0.02, minY - wrapper.position.y);
    }
    actorRuntimes.push({
      wrapper,
      node: a.node,
      role: a.role,
      height: a.targetH,
      width: a.width,
      depth: a.depth,
      plan,
      rotors: a.rotors,
      footBones: a.footBones,
      footClearance,
      elevationOffset,
      headBone: a.headBone,
      baseNodeY: a.baseNodeY,
      explicitSpinSpeed: directive?.spinSpeed ?? (dir?.spinRotors && a.role === 'prop' ? 4 : 0),
      playback: a.playback,
      lead: false,
      lastSample: sample0,
    });
  }
  const leadRuntime = actorRuntimes.find((r) => r.wrapper.visible);
  if (leadRuntime) leadRuntime.lead = true;

  // Static union bounds of visible actor paths for lighting / fallback lookAt clamping
  const actorBox = new THREE.Box3();
  for (const rt of actorRuntimes) {
    if (!rt.wrapper.visible) continue;
    for (const p of [rt.plan.start, rt.plan.end]) {
      const hx = Math.abs(rt.width) * 0.5;
      const hz = Math.abs(rt.depth) * 0.5;
      actorBox.expandByPoint(new THREE.Vector3(p[0] - hx, groundY, p[2] - hz));
      actorBox.expandByPoint(new THREE.Vector3(p[0] + hx, p[1] + rt.height, p[2] + hz));
    }
  }

  // Assign deterministic pick IDs to scene meshes grouped by explicit Group__ hierarchy when present
  const groupMemberNames = new Map<string, Set<string>>();
  for (const { cleanName, groupName } of sceneMeshesOrdered) {
    if (!groupName) continue;
    let set = groupMemberNames.get(groupName);
    if (!set) { set = new Set(); groupMemberNames.set(groupName, set); }
    set.add(cleanName);
  }
  const groupIdByName = new Map<string, number>();
  for (const [gName, members] of groupMemberNames.entries()) {
    if (members.size >= 2 && nextPartId < 254) {
      const gid = nextPartId++;
      groupIdByName.set(gName, gid);
      allParts.push({ id: gid, label: gName });
      partMeshes.set(gid, []);
    }
  }
  const scenePartIdByName = new Map<string, number>();
  let overflowId: number | undefined;
  for (const { mesh, cleanName, groupName } of sceneMeshesOrdered) {
    const parentId = groupName ? groupIdByName.get(groupName) : undefined;
    const partKey = parentId ? `${parentId}::${cleanName}` : cleanName;
    let pid = scenePartIdByName.get(partKey);
    if (pid === undefined) {
      if (nextPartId < 255) {
        pid = nextPartId++;
        scenePartIdByName.set(partKey, pid);
        allParts.push(parentId !== undefined ? { id: pid, label: cleanName, parent: parentId } : { id: pid, label: cleanName });
        partMeshes.set(pid, []);
      } else {
        if (overflowId === undefined) {
          overflowId = 255;
          allParts.push({ id: overflowId, label: '其他布景' });
          partMeshes.set(overflowId, []);
        }
        pid = overflowId;
      }
    }
    partMeshes.get(pid)!.push(mesh);
    if (omitSet.has(pid) || (parentId !== undefined && omitSet.has(parentId))) mesh.visible = false;
  }

  // Bind dynamic screen CanvasTexture to either held smartphone OR scene video_screen meshes!
  let screenCanvas: HTMLCanvasElement | undefined;
  let screenTexture: THREE.CanvasTexture | undefined;
  let screenBounceLight: THREE.PointLight | undefined;
  const activeScreens = heldPhoneScreen ? [heldPhoneScreen] : videoScreenMeshes;
  if (cfg.hasScreenVideo && activeScreens.length > 0) {
    screenCanvas = document.createElement('canvas');
    screenCanvas.width = 640;
    screenCanvas.height = 360;
    const sctx = screenCanvas.getContext('2d')!;
    sctx.fillStyle = '#0c1622';
    sctx.fillRect(0, 0, 640, 360);
    screenTexture = new THREE.CanvasTexture(screenCanvas);
    screenTexture.colorSpace = THREE.SRGBColorSpace;
    for (const sm of activeScreens) {
      const mat = new THREE.MeshStandardMaterial({
        map: screenTexture,
        emissiveMap: screenTexture,
        emissive: new THREE.Color('#ffffff'),
        emissiveIntensity: heldPhoneScreen ? 1.35 : 1.15,
        roughness: 0.14,
        metalness: 0.05,
      });
      sm.material = mat;
    }
    if (!heldPhoneScreen && videoScreenMeshes.length > 0) {
      const sb = new THREE.Box3().setFromObject(videoScreenMeshes[0]!);
      const sc = sb.getCenter(new THREE.Vector3());
      screenBounceLight = new THREE.PointLight(dir?.screenBounceColor || '#ff9442', 3.2, 7.0, 2);
      screenBounceLight.position.set(sc.x, sc.y, sc.z + 1.1);
      scene.add(screenBounceLight);
    }
  }

  // Lighting rig solved from actual subject bounds: physical decay, subject-anchored shadow frustum, real fixture lights
  const structureBox = new THREE.Box3();
  if (!actorBox.isEmpty()) structureBox.copy(actorBox);
  else if (sceneBox) structureBox.copy(sceneBox);
  else structureBox.set(new THREE.Vector3(sceneCenter.x - 3, groundY, sceneCenter.z - 3), new THREE.Vector3(sceneCenter.x + 3, groundY + 4, sceneCenter.z + 3));
  const structureCenter = structureBox.getCenter(new THREE.Vector3());
  const structureHalf = structureBox.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  const structureRadius = Math.max(1.2, Math.hypot(structureHalf.x, structureHalf.z, structureHalf.y * 0.6));
  const lightRig = solveLightingRig({
    mood,
    direction: dir?.lighting,
    center: [structureCenter.x, structureCenter.y, structureCenter.z],
    radius: structureRadius,
    boxHalf: [structureHalf.x, structureHalf.y, structureHalf.z],
    groundY,
    usePathTracer: useGpuPathTracer,
  });
  scene.environmentIntensity = lightRig.environmentIntensity;
  renderer.toneMappingExposure = lightRig.exposure;

  if (useGpuPathTracer) {
    const ptS = lightRig.pathTracerAreaScale / 4.0;
    const sc: [number, number, number] = [structureCenter.x, structureCenter.y, structureCenter.z];
    const addArea = (color: string, intensity: number, w: number, h: number, off: [number, number, number]) => {
      const area = new ShapedAreaLight(new THREE.Color(color), intensity, w, h);
      area.position.set(sc[0] + off[0] * ptS, sc[1] + off[1] * ptS, sc[2] + off[2] * ptS);
      area.lookAt(sc[0], sc[1], sc[2]);
      scene.add(area);
    };
    addArea(lightRig.key.color, 10.5, 2.2, 5.8, [-4.3, 4.3, 3.6]);
    addArea(lightRig.rim.color, 13.5, 1.2, 6.0, [4.4, 3.6, -2.2]);
    addArea('#f4f7ff', 11.0, 5.2, 4.2, [0.0, 6.2, 1.2]);
    addArea('#ffd39b', 5.2, 1.8, 3.4, [3.4, 1.5, 3.8]);
  } else {
    scene.add(new THREE.HemisphereLight(lightRig.hemiSky, lightRig.hemiGround, lightRig.hemiIntensity));

    const keyLight = new THREE.DirectionalLight(lightRig.key.color, lightRig.key.intensity);
    keyLight.position.set(lightRig.key.position[0], lightRig.key.position[1], lightRig.key.position[2]);
    keyLight.target.position.set(lightRig.key.target[0], lightRig.key.target[1], lightRig.key.target[2]);
    scene.add(keyLight.target);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(isUltra ? 2048 : 1024, isUltra ? 2048 : 1024);
    keyLight.shadow.camera.left = -lightRig.shadow.half;
    keyLight.shadow.camera.right = lightRig.shadow.half;
    keyLight.shadow.camera.top = lightRig.shadow.half;
    keyLight.shadow.camera.bottom = -lightRig.shadow.half;
    keyLight.shadow.camera.near = lightRig.shadow.near;
    keyLight.shadow.camera.far = lightRig.shadow.far;
    keyLight.shadow.camera.updateProjectionMatrix();
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.025;
    keyLight.shadow.radius = 3;
    scene.add(keyLight);

    if (lightRig.fill) {
      const warmFill = new THREE.PointLight(lightRig.fill.color, lightRig.fill.intensity, lightRig.fill.distance, 2);
      warmFill.position.set(lightRig.fill.position[0], lightRig.fill.position[1], lightRig.fill.position[2]);
      scene.add(warmFill);
    }

    const rimLight = new THREE.PointLight(lightRig.rim.color, lightRig.rim.intensity, lightRig.rim.distance, 2);
    rimLight.position.set(lightRig.rim.position[0], lightRig.rim.position[1], lightRig.rim.position[2]);
    scene.add(rimLight);

    // Real point lights at every role="light" fixture in the GLB (capped at 6), physical inverse-square decay
    for (const fx of embeddedLights.slice(0, 6)) {
      const pt = new THREE.PointLight(fx.color, mood === 'warm_indoor' ? 4.2 : 5.2, 8.0, 2);
      pt.position.copy(fx.pos);
      pt.position.y -= 0.12;
      scene.add(pt);
    }
  }

  // Generic three.quarks GPU Particle Systems driven by AI direction (skip in clean GPU PathTracer mode / no particles)
  let batchRenderer: BatchedRenderer | undefined;
  const pKind = dir?.particles ?? (mood === 'rainy_night' ? 'rain' : 'none');
  if (!useGpuPathTracer && pKind !== 'none') {
    batchRenderer = new BatchedRenderer();
    scene.add(batchRenderer);
    const pOrigin = dir?.particleOrigin ?? [0, 2.2, 0];

    if (pKind === 'rain') {
      const rainSys = new ParticleSystem({
        duration: 20, looping: true,
        startLife: new IntervalValue(0.55, 0.9),
        startSpeed: new IntervalValue(11.0, 15.0),
        startSize: new IntervalValue(0.018, 0.032),
        startColor: new ConstantColor(new THREE.Vector4(0.78, 0.92, 1.0, 0.42)),
        worldSpace: true,
        emissionOverTime: new ConstantValue(isSoftwareGl ? 120 : 320),
        shape: new GridEmitter({ width: 14, height: 10, column: 20, row: 14 }),
        material: new THREE.MeshBasicMaterial({
          map: makeRainStreakTexture(), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
        }),
        renderMode: RenderMode.StretchedBillBoard,
        speedFactor: 0.16,
        lengthFactor: 14.0,
      });
      rainSys.emitter.position.set(pOrigin[0], Math.max(5.5, pOrigin[1]), pOrigin[2]);
      rainSys.emitter.rotation.set(Math.PI / 2 + 0.08, 0, 0.08);
      scene.add(rainSys.emitter);
      batchRenderer.addSystem(rainSys);
    } else if (pKind === 'warm_motes' || pKind === 'cool_breeze' || pKind === 'spark_droplets') {
      const colVec =
        pKind === 'cool_breeze'
          ? new THREE.Vector4(0.76, 0.96, 1.0, 0.35)
          : pKind === 'spark_droplets'
            ? new THREE.Vector4(0.45, 0.92, 1.0, 0.72)
            : new THREE.Vector4(1.0, 0.84, 0.52, 0.34);
      const tex =
        pKind === 'cool_breeze'
          ? makeSoftCircleTexture(195, 245, 255)
          : pKind === 'spark_droplets'
            ? makeSoftCircleTexture(135, 238, 255)
            : makeSoftCircleTexture(255, 210, 128);
      const sys = new ParticleSystem({
        duration: 20, looping: true,
        startLife: new IntervalValue(1.5, 3.2),
        startSpeed: new IntervalValue(pKind === 'warm_motes' ? 0.06 : 0.4, pKind === 'warm_motes' ? 0.2 : 1.05),
        startSize: new IntervalValue(0.025, 0.07),
        startColor: new ConstantColor(colVec),
        worldSpace: true,
        emissionOverTime: new ConstantValue(isSoftwareGl ? (pKind === 'spark_droplets' ? 22 : 10) : (pKind === 'spark_droplets' ? 48 : 22)),
        shape: new GridEmitter({ width: pKind === 'spark_droplets' ? 2.4 : 4.5, height: 2.2, column: 6, row: 5 }),
        material: new THREE.MeshBasicMaterial({
          map: tex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
        }),
        renderMode: RenderMode.BillBoard,
      });
      sys.emitter.position.set(pOrigin[0], pOrigin[1], pOrigin[2]);
      scene.add(sys.emitter);
      batchRenderer.addSystem(sys);
    }

    for (let w = 0; w < (isSoftwareGl ? 20 : 45); w++) batchRenderer.update(1 / 30);
  }

  const fov = dir?.camera.fov ?? (mood === 'warm_indoor' ? 48 : mood === 'studio_commercial' ? 35 : 38);
  const camera = new THREE.PerspectiveCamera(fov, width / height, 0.08, 180);
  const framing = cfg.camera?.framing || '全景';
  const distMap: Record<string, number> = { 特写: 2.6, 近景: 3.8, 中景: 5.2, 全景: 7.4, 远景: 10.2 };
  const sortedKeys = dir && dir.camera.keyframes.length > 0 ? sortKeyframes(dir.camera.keyframes) : undefined;
  const orbitIntent = Boolean(dir?.heroSpin?.enabled) || (sortedKeys ? keyframeOrbitSpan(sortedKeys) > 2.2 : false);

  const visibleActorRecords = actorRuntimes.filter((r) => r.wrapper.visible);
  const focus = new THREE.Vector3(sceneCenter.x, Math.max(groundY + 0.45, sceneCenter.y), sceneCenter.z);
  const focusBox = new THREE.Box3();
  let leadHeight = 1.7;
  let groupSpread = 0;
  if (visibleActorRecords.length > 0) {
    const lead = visibleActorRecords[0]!;
    leadHeight = lead.height;
    const lp = lead.wrapper.position;
    // 多演员以主演员（index 最小的可见演员）为视觉焦点，其余作为陪衬，避免空景或平均散点构图
    focus.set(lp.x, groundY + lead.height * (lead.role === 'prop' ? 0.5 : 0.58), lp.z);
    const actorSize = actorBox.getSize(new THREE.Vector3());
    groupSpread = Math.max(actorSize.x, actorSize.z);
    if (actorBox.isEmpty()) focusBox.set(lp.clone().add(new THREE.Vector3(-1, 0, -1)), lp.clone().add(new THREE.Vector3(1, lead.height, 1)));
    else focusBox.copy(actorBox).expandByScalar(Math.max(1.4, groupSpread * 0.45));
    if (sceneBox) focusBox.union(sceneBox.clone().expandByScalar(0.5));
  } else if (sceneBox) {
    const sc = sceneBox.getCenter(new THREE.Vector3());
    const ss = sceneBox.getSize(new THREE.Vector3());
    focus.set(sc.x, Math.max(groundY + 0.45, Math.min(sc.y, sceneBox.min.y + ss.y * 0.62)), sc.z);
    leadHeight = Math.max(0.8, Math.min(ss.y, 3.2));
    focusBox.copy(sceneBox);
  } else {
    focusBox.set(
      new THREE.Vector3(sceneCenter.x - 3, groundY, sceneCenter.z - 3),
      new THREE.Vector3(sceneCenter.x + 3, groundY + 4, sceneCenter.z + 3),
    );
  }
  if (focusBox.isEmpty()) {
    focusBox.set(new THREE.Vector3(-3, groundY, -3), new THREE.Vector3(3, groundY + 4, 3));
  }
  const focusMin: [number, number, number] = [
    focusBox.min.x,
    Math.max(groundY + 0.25, focusBox.min.y),
    focusBox.min.z,
  ];
  const focusMax: [number, number, number] = [
    focusBox.max.x,
    Math.max(focusMin[1] + 0.6, focusBox.max.y),
    focusBox.max.z,
  ];

  let baseDist = Math.max(2.6, Math.min(distMap[framing] ?? 6.8, sceneSpan * 1.1));
  if (visibleActorRecords.length > 0) {
    const isWide = framing === '全景' || framing === '远景';
    if (isWide) {
      baseDist = Math.max(2.8, groupSpread * 0.95 + 1.8, leadHeight * 2.4);
    } else {
      const focusFactor: Record<string, number> = { 特写: 1.5, 近景: 2.3, 中景: 3.3, 远景: 7.5, 全景: 5.5 };
      baseDist = Math.max(1.8, leadHeight * (focusFactor[framing] ?? 3.3));
    }
  }

  let composer: EffectComposer | undefined;
  // 软件渲染（SwiftShader / llvmpipe）跳过 SSAO/NormalPass/泛光等高开销后处理，直接按帧光栅化，帧数不变
  if (!useGpuPathTracer && !isSoftwareGl) {
    try {
      composer = new EffectComposer(renderer, { multisampling: 0 });
      composer.addPass(new RenderPass(scene, camera));
      const normalPass = new NormalPass(scene, camera);
      composer.addPass(normalPass);
      const ssao = new SSAOEffect(camera, normalPass.texture, {
        samples: isUltra ? 16 : 10,
        rings: 4,
        radius: mood === 'studio_commercial' ? 0.08 : 0.14,
        intensity: mood === 'studio_commercial' ? (isUltra ? 2.1 : 1.8) : 1.3,
        luminanceInfluence: 0.65,
        bias: 0.025,
        color: new THREE.Color('#050810'),
      });
      const bloom = new BloomEffect({
        intensity:
          mood === 'warm_indoor'
            ? Math.min(0.28, dir?.lighting.bloomIntensity ?? 0.25)
            : mood === 'studio_commercial'
              ? Math.min(0.45, dir?.lighting.bloomIntensity ?? 0.3)
              : (dir?.lighting.bloomIntensity ?? 0.72),
        luminanceThreshold: mood === 'warm_indoor' ? 0.94 : mood === 'studio_commercial' ? 0.93 : 0.82,
        luminanceSmoothing: 0.3,
        mipmapBlur: true,
        kernelSize: KernelSize.MEDIUM,
      });
      const vignette = new VignetteEffect({ eskil: false, offset: 0.3, darkness: mood === 'warm_indoor' ? 0.28 : 0.4 });
      const toneMapping = new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC });
      if (isUltra) {
        const smaa = new SMAAEffect({ preset: SMAAPreset.HIGH });
        composer.addPass(new EffectPass(camera, ssao, bloom, vignette, toneMapping, smaa));
      } else {
        composer.addPass(new EffectPass(camera, ssao, bloom, vignette, toneMapping));
      }
    } catch {
      composer = undefined;
    }
  }

  let pick: PickPassState | undefined;
  const activeParts = allParts.filter((p) => !omitSet.has(p.id) && !(p.parent !== undefined && omitSet.has(p.parent)));
  if (cfg.enablePickPass !== false && activeParts.length > 0) {
    const pickW = cfg.pickWidth ?? 160;
    const pickH = cfg.pickHeight ?? 90;
    const pickCols = cfg.pickColumns ?? 10;
    const totalFrames = Math.max(1, cfg.frames);
    const pickRows = Math.ceil(totalFrames / pickCols);
    const atlasCanvas = document.createElement('canvas');
    atlasCanvas.width = pickW * pickCols;
    atlasCanvas.height = pickH * pickRows;
    const atlasCtx = atlasCanvas.getContext('2d')!;
    atlasCtx.fillStyle = '#000000';
    atlasCtx.fillRect(0, 0, atlasCanvas.width, atlasCanvas.height);
    const meshEntries: Array<{ mesh: THREE.Mesh; pickMat: THREE.MeshBasicMaterial }> = [];
    for (const part of activeParts) {
      const pickMat = getPickMat(part.id);
      for (const mesh of partMeshes.get(part.id) ?? []) {
        meshEntries.push({ mesh, pickMat });
      }
    }
    const target = new THREE.WebGLRenderTarget(pickW, pickH, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
    });
    if (batchRenderer) hideDuringPick.push(batchRenderer);
    pick = {
      width: pickW,
      height: pickH,
      columns: pickCols,
      frames: totalFrames,
      parts: activeParts,
      target,
      pixelBuf: new Uint8Array(pickW * pickH * 4),
      atlasCanvas,
      atlasCtx,
      tileImage: atlasCtx.createImageData(pickW, pickH),
      meshEntries,
      hideDuringPick,
      savedMats: new Array<THREE.Material>(meshEntries.length),
      savedVis: new Array<boolean>(hideDuringPick.length),
      lastPoseKey: '',
      clearColor: new THREE.Color(),
    };
  }

  let pathTracer: WebGLPathTracer | undefined;
  let ptCamera: PhysicalCamera | undefined;
  const ptSamples = cfg.frames <= 4 ? 128 : 28;
  if (useGpuPathTracer) {
    ptCamera = new PhysicalCamera(fov, width / height, 0.05, 120);
    ptCamera.fStop = 5.6;
    ptCamera.focusDistance = 4.5;
    pathTracer = new WebGLPathTracer(renderer);
    pathTracer.renderDelay = 0;
    pathTracer.fadeDuration = 0;
    pathTracer.minSamples = 1;
    pathTracer.rasterizeScene = false;
    pathTracer.filterGlossyFactor = 0.35;
    pathTracer.bounces = 5;
    pathTracer.transmissiveBounces = 4;
    pathTracer.multipleImportanceSampling = true;
    pathTracer.tiles.set(1, 1);
    pathTracer.setScene(scene, ptCamera);
    // Wait once for async GLSL path-tracing shader compile (bounded so WebGL init never blocks indefinitely)
    pathTracer.renderSample();
    const compileStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    while (pathTracer.isCompiling) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - compileStart > 8000) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  state = {
    renderer, composer, pathTracer, ptCamera, ptSamples, scene, camera, batchRenderer, world, vrms, cfg,
    focus, baseDist, rotors, actors: actorRuntimes, groundY, focusMin, focusMax, occluders, groundHeightAt,
    scenePivot, screenCanvas, screenTexture, screenBounceLight, pick,
    canvas, sortedKeys, orbitIntent, framing, fov, aspect: width / height, width, height,
  };
  return {
    width,
    height,
    engines: useGpuPathTracer
      ? ['three', 'three-gpu-pathtracer', 'agx', 'industrial-pbr', 'rapier3d']
      : ['three', 'rapier3d', 'three-vrm', 'three.quarks', 'postprocessing'],
  };
}

async function setScreenFrame(dataUrl: string): Promise<void> {
  if (!state?.screenCanvas || !state?.screenTexture) return;
  const canvas = state.screenCanvas;
  const tex = state.screenTexture;
  await new Promise<void>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      tex.needsUpdate = true;
      resolve();
    };
    img.onerror = () => resolve();
    img.src = dataUrl;
  });
}

const upAxis = new THREE.Vector3(0, 1, 0);
const rightAxis = new THREE.Vector3(1, 0, 0);
const tmpQuat = new THREE.Quaternion();
const tmpQuat2 = new THREE.Quaternion();
const tmpVec = new THREE.Vector3();
const tmpVec2 = new THREE.Vector3();

function getPackedAction(pb: PackedPlayback, segment: StageSegmentName): THREE.AnimationAction {
  let act = pb.actions.get(segment);
  if (!act) {
    const clip = pb.packedClip.clone();
    clip.name = `Character__${segment}`;
    act = pb.mixer.clipAction(clip);
    act.play();
    act.enabled = true;
    pb.actions.set(segment, act);
  }
  return act;
}

async function renderStageFrame(frameIdx: number): Promise<string> {
  if (!state) throw new Error('Three.js stage not initialized');
  const st = state;
  const {
    composer, camera, batchRenderer, vrms, cfg,
    focus, baseDist, rotors, actors, groundY, focusMin, focusMax, occluders, screenBounceLight,
    sortedKeys, orbitIntent, framing, fov, aspect,
  } = st;
  const dir = cfg.direction;
  const fps = cfg.fps || 30;
  const total = Math.max(1, cfg.frames);
  const dt = 1 / fps;
  const t = frameIdx * dt;
  const u = total <= 1 ? 0 : frameIdx / (total - 1);
  const ease = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;

  // 1) 演员运动：位移/步频/转向/表演混合/转子全部由纯函数按帧号确定性求值，任意帧可重拍
  const subjects: SubjectBox[] = [];
  for (const actor of actors) {
    if (!actor.wrapper.visible) continue;
    const sample = sampleActorMotion(actor.plan, t);
    actor.lastSample = sample;
    const px = sample.pos[0];
    const pz = sample.pos[2];
    const surfaceY = st.groundHeightAt ? st.groundHeightAt(px, pz, groundY) : groundY;
    const py = surfaceY + actor.elevationOffset;
    actor.wrapper.position.set(px, py, pz);
    actor.wrapper.rotation.y = sample.yaw;
    applyRotorAssemblyAngles(actor.rotors, (ctrl) => computeRotorAngle({
      kind: ctrl.kind,
      sideSign: ctrl.sideSign,
      radius: ctrl.radius,
      pathDistance: sample.pathDistance,
      time: t,
      explicitSpinSpeed: ctrl.kind === 'brush' ? actor.explicitSpinSpeed : 0,
    }), tmpQuat);
    subjects.push({
      center: [px, py + actor.height * 0.5, pz],
      half: [Math.max(0.2, actor.width * 0.5 + 0.08), Math.max(0.1, actor.height * 0.5), Math.max(0.2, actor.depth * 0.5 + 0.08)],
      role: actor.role === 'prop' ? 'prop' : 'person',
      height: actor.height,
      lead: actor.lead,
      frontYaw: actor.role === 'prop' ? sample.yaw : undefined,
    });
  }
  if (!st.pathTracer && dir?.spinRotors) {
    applyRotorAssemblyAngles(rotors, (ctrl) => t * (ctrl.assembly % 2 === 0 ? 16 : -16), tmpQuat);
  }

  // 2) 构图：关键帧只提供机位方位，lookAt/距离按当前可见主体求解
  const minCameraY = groundY + 0.28;
  let keyPos: [number, number, number];
  let keyLookAt: [number, number, number];
  if (sortedKeys) {
    const ks = sampleKeyframes(sortedKeys, u);
    keyPos = ks.pos;
    keyLookAt = ks.lookAt;
  } else {
    const angleMode = cfg.camera?.angle || '平视';
    const moveMode = cfg.camera?.move || '缓推';
    const pitchMap: Record<string, number> = { 仰拍: -7, 平视: 6, 俯拍: 20, 高位俯拍: 36 };
    const pitchDeg = pitchMap[angleMode] ?? 6;
    let yawDeg = -10;
    let dist = baseDist;
    if (moveMode === '缓推') {
      dist = THREE.MathUtils.lerp(baseDist * 1.18, baseDist * 0.82, ease);
      yawDeg = THREE.MathUtils.lerp(-14, -4, ease);
    } else if (moveMode === '后拉') {
      dist = THREE.MathUtils.lerp(baseDist * 0.84, baseDist * 1.24, ease);
      yawDeg = THREE.MathUtils.lerp(8, -10, ease);
    } else if (moveMode === '弧移') {
      yawDeg = THREE.MathUtils.lerp(-24, 20, ease);
    } else if (moveMode === '跟拍') {
      yawDeg = THREE.MathUtils.lerp(-15, 10, ease);
      dist = THREE.MathUtils.lerp(baseDist * 1.05, baseDist * 0.92, ease);
    }
    const pitch = THREE.MathUtils.degToRad(pitchDeg);
    const yaw = THREE.MathUtils.degToRad(yawDeg);
    keyPos = [
      focus.x + Math.sin(yaw) * Math.cos(pitch) * dist,
      Math.max(minCameraY, focus.y + Math.sin(pitch) * dist),
      focus.z + Math.cos(yaw) * Math.cos(pitch) * dist,
    ];
    keyLookAt = [focus.x, focus.y, focus.z];
  }
  const solved = solveCameraFrame({
    keyPos,
    keyLookAt,
    subjects,
    fovDeg: fov,
    aspect,
    groundY,
    minCameraY,
    framing,
    orbitIntent,
    boundsMin: focusMin,
    boundsMax: focusMax,
    occluders,
    orbitKeys: sortedKeys,
    u,
  });
  const activeLookAt = solved.lookAt;
  let camX = solved.pos[0];
  let camY = Math.max(minCameraY, solved.pos[1] + Math.sin(t * 1.4) * 0.012);
  let camZ = solved.pos[2];
  if (subjects.length === 0) {
    const dx0 = camX - activeLookAt[0];
    const dy0 = camY - activeLookAt[1];
    const dz0 = camZ - activeLookAt[2];
    const dist0 = Math.hypot(dx0, dy0, dz0);
    if (dist0 < 1.0) {
      if (dist0 < 1e-4) {
        camZ = activeLookAt[2] + 1.6;
        camY = Math.max(minCameraY, activeLookAt[1] + 0.25);
      } else {
        const k = 1.2 / dist0;
        camX = activeLookAt[0] + dx0 * k;
        camY = Math.max(minCameraY, activeLookAt[1] + dy0 * k);
        camZ = activeLookAt[2] + dz0 * k;
      }
    }
  }
  camera.position.set(camX, camY, camZ);
  camera.lookAt(activeLookAt[0], activeLookAt[1], activeLookAt[2]);

  // heroSpin 只让镜头围绕主体环绕，绝不旋转整个环境
  if (dir?.heroSpin?.enabled) {
    const orbitAngle = t * (dir.heroSpin.speed ?? 0.5);
    const ox = camera.position.x - activeLookAt[0];
    const oz = camera.position.z - activeLookAt[2];
    camera.position.x = activeLookAt[0] + ox * Math.cos(orbitAngle) - oz * Math.sin(orbitAngle);
    camera.position.z = activeLookAt[2] + ox * Math.sin(orbitAngle) + oz * Math.cos(orbitAngle);
    camera.position.y = Math.max(minCameraY, camera.position.y);
    camera.lookAt(activeLookAt[0], activeLookAt[1], activeLookAt[2]);
  }

  // 3) 动画混合：打包动作轨按路程/节拍取时分段权重混合（0 增量只应用本次绝对时间，保证确定性）
  for (const actor of actors) {
    const pb = actor.playback;
    if (!pb) continue;
    if (pb.kind === 'packed') {
      const sample = actor.lastSample;
      for (const act of pb.actions.values()) act.setEffectiveWeight(0);
      if (sample.actions.length === 0) {
        const act = getPackedAction(pb, 'idle');
        act.enabled = true;
        act.setEffectiveWeight(1);
        act.time = 3.04;
      } else {
        for (const a of sample.actions) {
          const act = getPackedAction(pb, a.segment);
          act.enabled = true;
          act.setEffectiveWeight(a.weight);
          act.time = a.time;
        }
      }
      pb.mixer.update(0);
    } else {
      const span = Math.max(0.1, pb.clip.duration || 3);
      if (pb.idle) {
        const sway = 0.5 - 0.5 * Math.cos(t * 1.45 + actor.plan.phase * 2.0);
        pb.action.time = sway * span;
      } else {
        pb.action.time = (((t + actor.plan.phase * 0.9) % span) + span) % span;
      }
      pb.mixer.update(0);
    }
  }
  for (const vrm of vrms) vrm.update(dt);
  batchRenderer?.update(dt);

  // 4) 接地修正与程序化表演层：脚骨最低点贴合地面清除率，头部朝镜头并带轻微呼吸
  for (const actor of actors) {
    if (!actor.wrapper.visible) continue;
    if (actor.footBones.length > 0) {
      let minFoot = Infinity;
      for (const fb of actor.footBones) {
        fb.updateWorldMatrix(true, false);
        tmpVec.setFromMatrixPosition(fb.matrixWorld);
        if (tmpVec.y < minFoot) minFoot = tmpVec.y;
      }
      if (Number.isFinite(minFoot)) {
        const wanted = actor.wrapper.position.y + actor.footClearance;
        const corr = THREE.MathUtils.clamp(wanted - minFoot, -0.05, 0.09);
        actor.node.position.y = actor.baseNodeY + (Math.abs(corr) > 0.004 ? corr : 0);
      }
    }
    if (actor.headBone && actor.role === 'person') {
      const sample = actor.lastSample;
      const look = computeHeadLook(sample, actor.wrapper.position.x, actor.wrapper.position.z, camera.position.x, camera.position.z);
      if (Math.abs(look.yaw) > 0.002) {
        tmpQuat2.setFromAxisAngle(upAxis, look.yaw);
        actor.headBone.quaternion.premultiply(tmpQuat2);
      }
      if (Math.abs(look.pitch) > 0.002) {
        tmpQuat2.setFromAxisAngle(rightAxis, look.pitch);
        actor.headBone.quaternion.multiply(tmpQuat2);
      }
    }
  }

  if (screenBounceLight) {
    screenBounceLight.intensity = 3.0 + Math.sin(t * 9.0) * 0.6 + Math.cos(t * 14.5) * 0.35;
  }

  if (state.pathTracer && state.ptCamera) {
    const pt = state.pathTracer;
    const ptCam = state.ptCamera;
    ptCam.position.copy(camera.position);
    ptCam.quaternion.copy(camera.quaternion);
    ptCam.fov = camera.fov;
    ptCam.updateProjectionMatrix();
    ptCam.updateMatrixWorld();
    tmpVec2.set(activeLookAt[0], activeLookAt[1], activeLookAt[2]);
    ptCam.focusDistance = Math.max(0.4, ptCam.position.distanceTo(tmpVec2));
    ptCam.fStop = 5.6;
    pt.updateCamera();
    pt.reset();
    const spp = state.ptSamples ?? 36;
    for (let s = 0; s < spp; s++) {
      pt.renderSample();
      if ((s & 15) === 15) {
        state.renderer.getContext().finish();
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    state.renderer.getContext().finish();
  } else if (composer) {
    composer.render(dt);
  } else {
    state.renderer.render(state.scene, state.camera);
  }

  if (state.pick) {
    const { renderer, scene, pick } = state;
    // 姿态键用于静态镜头跳过重复拾取渲染；含机位、演员位姿与转子姿态，任何变化都会重画，保证拾取对齐
    let poseKey = `${camera.position.x.toFixed(4)},${camera.position.y.toFixed(4)},${camera.position.z.toFixed(4)},${camera.quaternion.x.toFixed(5)},${camera.quaternion.y.toFixed(5)},${camera.quaternion.z.toFixed(5)},${camera.quaternion.w.toFixed(5)}`;
    for (const actor of actors) {
      poseKey += `|${actor.wrapper.visible ? 1 : 0}:${actor.wrapper.position.x.toFixed(4)},${actor.wrapper.position.y.toFixed(4)},${actor.wrapper.position.z.toFixed(4)},${actor.wrapper.rotation.y.toFixed(4)}`;
      for (const ctrl of actor.rotors) {
        poseKey += `,${ctrl.target.quaternion.x.toFixed(4)},${ctrl.target.quaternion.y.toFixed(4)},${ctrl.target.quaternion.z.toFixed(4)},${ctrl.target.quaternion.w.toFixed(4)}`;
      }
    }
    if (pick.lastPoseKey !== poseKey) {
      const prevBg = scene.background;
      const prevFog = scene.fog;
      const prevTone = renderer.toneMapping;
      const prevColorSpace = renderer.outputColorSpace;
      const prevAutoClear = renderer.autoClear;
      const prevShadowAuto = renderer.shadowMap.autoUpdate;
      renderer.getClearColor(pick.clearColor);
      const prevClearAlpha = renderer.getClearAlpha();
      try {
        scene.background = null;
        scene.fog = null;
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        renderer.autoClear = true;
        renderer.shadowMap.autoUpdate = false;
        for (let idx = 0; idx < pick.hideDuringPick.length; idx++) {
          const obj = pick.hideDuringPick[idx]!;
          pick.savedVis[idx] = obj.visible;
          obj.visible = false;
        }
        for (let idx = 0; idx < pick.meshEntries.length; idx++) {
          const entry = pick.meshEntries[idx]!;
          pick.savedMats[idx] = entry.mesh.material;
          entry.mesh.material = entry.pickMat;
        }
        renderer.setRenderTarget(pick.target);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, false);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(pick.target, 0, 0, pick.width, pick.height, pick.pixelBuf);
      } finally {
        renderer.setRenderTarget(null);
        for (let idx = 0; idx < pick.meshEntries.length; idx++) pick.meshEntries[idx]!.mesh.material = pick.savedMats[idx]!;
        for (let idx = 0; idx < pick.hideDuringPick.length; idx++) pick.hideDuringPick[idx]!.visible = pick.savedVis[idx]!;
        scene.background = prevBg;
        scene.fog = prevFog;
        renderer.toneMapping = prevTone;
        renderer.outputColorSpace = prevColorSpace;
        renderer.autoClear = prevAutoClear;
        renderer.shadowMap.autoUpdate = prevShadowAuto;
        renderer.setClearColor(pick.clearColor, prevClearAlpha);
      }
      pick.lastPoseKey = poseKey;
    }

    const { width: pw, height: ph, pixelBuf, tileImage, atlasCtx, columns } = pick;
    const dst = tileImage.data;
    for (let y = 0; y < ph; y++) {
      const srcRow = (ph - 1 - y) * pw * 4;
      const dstRow = y * pw * 4;
      for (let x = 0; x < pw; x++) {
        const s = srcRow + x * 4;
        const d = dstRow + x * 4;
        dst[d] = pixelBuf[s]!;
        dst[d + 1] = 0;
        dst[d + 2] = 0;
        dst[d + 3] = 255;
      }
    }
    const tx = (frameIdx % columns) * pw;
    const ty = Math.floor(frameIdx / columns) * ph;
    atlasCtx.putImageData(tileImage, tx, ty);
  }

  return st.canvas.toDataURL('image/jpeg', 0.94);
}

function getPickAtlas(): {
  width: number;
  height: number;
  columns: number;
  frames: number;
  parts: StagePickPart[];
  pngBase64: string;
} | null {
  if (!state?.pick) return null;
  const { width, height, columns, frames, parts, atlasCanvas } = state.pick;
  const url = atlasCanvas.toDataURL('image/png');
  const prefix = 'data:image/png;base64,';
  if (!url.startsWith(prefix)) return null;
  return {
    width,
    height,
    columns,
    frames,
    parts,
    pngBase64: url.slice(prefix.length),
  };
}

const api = window as unknown as {
  inspectThreeScene: typeof inspectSceneGlb;
  initThreeStage: typeof initStage;
  setThreeScreenFrame: typeof setScreenFrame;
  renderThreeFrame: typeof renderStageFrame;
  getThreePickAtlas: typeof getPickAtlas;
};
api.inspectThreeScene = inspectSceneGlb;
api.initThreeStage = initStage;
api.setThreeScreenFrame = setScreenFrame;
api.renderThreeFrame = renderStageFrame;
api.getThreePickAtlas = getPickAtlas;
