import * as THREE from 'three';

export type StudioMood = 'warm_indoor' | 'rainy_night' | 'studio_commercial' | 'bright_day';

/** Procedural high-frequency micro-grain bump + roughness map for bead-blasted anodized metal or matte elastomer */
export function makeMicroGrainMaps(
  seed: number,
  contrast: number,
  baseRough: number,
  repeat = 4,
): { bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const size = 256;
  const cBump = document.createElement('canvas');
  cBump.width = size;
  cBump.height = size;
  const bCtx = cBump.getContext('2d')!;
  const bImg = bCtx.createImageData(size, size);

  const cRough = document.createElement('canvas');
  cRough.width = size;
  cRough.height = size;
  const rCtx = cRough.getContext('2d')!;
  const rImg = rCtx.createImageData(size, size);

  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < size * size; i++) {
    const n = (rand() - 0.5) * contrast;
    const bv = Math.max(0, Math.min(255, Math.round(128 + n * 128)));
    const rv = Math.max(12, Math.min(245, Math.round((baseRough + n * 0.12) * 255)));
    const idx = i * 4;
    bImg.data[idx] = bImg.data[idx + 1] = bImg.data[idx + 2] = bv;
    bImg.data[idx + 3] = 255;
    rImg.data[idx] = rImg.data[idx + 1] = rImg.data[idx + 2] = rv;
    rImg.data[idx + 3] = 255;
  }
  bCtx.putImageData(bImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  const bumpMap = new THREE.CanvasTexture(cBump);
  bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(repeat, repeat);
  const roughnessMap = new THREE.CanvasTexture(cRough);
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(repeat, repeat);
  return { bumpMap, roughnessMap };
}

/** Fine concentric CNC lathe micro-grooves for machined stainless steel, dials, and rotary heads */
export function makeConcentricBrushedBump(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size / 2;
  for (let r = 4; r < size * 0.49; r += 1.5) {
    const v = Math.round(128 + Math.sin(r * 2.1) * 22 + Math.cos(r * 5.7) * 14);
    ctx.strokeStyle = `rgb(${v},${v},${v})`;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

/** Parametric Studio Softbox Lightformer PMREM Environment (replaces generic boxy RoomEnvironment) */
export function createStudioLightformerEnv(renderer: THREE.WebGLRenderer, mood: StudioMood = 'studio_commercial'): THREE.Texture {
  const envScene = new THREE.Scene();
  const bgMap: Record<StudioMood, string> = {
    studio_commercial: '#050810',
    warm_indoor: '#17110c',
    rainy_night: '#060a14',
    bright_day: '#1c2430',
  };
  envScene.background = new THREE.Color(bgMap[mood]);

  const addSoftbox = (
    w: number,
    h: number,
    pos: [number, number, number],
    lookAt: [number, number, number],
    colorCenter: string,
    colorEdge: string,
    intensity: number,
  ) => {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(128, 128, 10, 128, 128, 130);
    g.addColorStop(0, colorCenter);
    g.addColorStop(0.65, colorEdge);
    g.addColorStop(1, '#000000');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      color: new THREE.Color('#ffffff').multiplyScalar(intensity),
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(...pos);
    mesh.lookAt(...lookAt);
    envScene.add(mesh);
  };

  if (mood === 'studio_commercial') {
    // Tall left key softbox strip -> sleek specular highlight down curved industrial bodies
    addSoftbox(3.4, 9.5, [-5.0, 3.2, 4.6], [0, 1.5, 0], '#ffffff', '#b8d8ff', 7.2);
    // Right crisp ice-cyan rim strip
    addSoftbox(2.0, 9.0, [5.4, 3.4, -2.0], [0, 1.8, 0], '#b8f0ff', '#2894d8', 6.4);
    // Overhead wide hero softbox
    addSoftbox(8.0, 5.0, [0.4, 7.6, 2.0], [0, 1.6, 0], '#fff8ee', '#8aa4c4', 5.6);
    // Front-right warm reflector card
    addSoftbox(4.5, 6.0, [3.6, 2.2, 5.2], [0, 1.3, 0], '#ffe6c8', '#52627a', 3.4);
    // Rear rim fill
    addSoftbox(6.5, 2.6, [0, 2.6, -6.2], [0, 1.5, 0], '#dcf2ff', '#243a58', 3.6);
  } else if (mood === 'warm_indoor') {
    addSoftbox(6.0, 4.5, [0, 6.5, 1.5], [0, 1.2, 0], '#fff1dc', '#b88a5a', 4.2);
    addSoftbox(4.0, 5.0, [-5.5, 2.5, 3.0], [0, 1.4, 0], '#ffdfb5', '#8a5d3b', 3.5);
    addSoftbox(4.0, 4.5, [5.5, 2.2, -2.5], [0, 1.4, 0], '#b8dcff', '#3a5678', 2.4);
  } else if (mood === 'bright_day') {
    addSoftbox(10.0, 8.0, [0, 8.0, 0], [0, 0, 0], '#ffffff', '#c8dcf4', 6.5);
    addSoftbox(5.0, 6.0, [-6.0, 3.5, 4.0], [0, 1.2, 0], '#fff7e8', '#a0b8d0', 4.5);
    addSoftbox(5.0, 5.0, [6.0, 2.5, -3.0], [0, 1.2, 0], '#d4ebff', '#6c8ab0', 3.4);
  } else {
    // rainy_night / cyber MV stage
    addSoftbox(3.5, 8.0, [-5.5, 3.5, 3.0], [0, 1.5, 0], '#80d8ff', '#1c4478', 5.2);
    addSoftbox(3.5, 8.0, [5.5, 3.0, -2.5], [0, 1.5, 0], '#ffbe78', '#7a3c16', 4.8);
    addSoftbox(7.0, 4.0, [0, 7.5, 0], [0, 1.2, 0], '#c4dcff', '#263858', 3.0);
  }

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const rt = pmrem.fromScene(envScene, 0.025);
  pmrem.dispose();
  return rt.texture;
}

/** Smooth radial studio gradient backdrop texture */
export function makeStudioBackdropTexture(topHex = '#182436', midHex = '#0b101a', edgeHex = '#04060b'): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(256, 224, 24, 256, 260, 340);
  grad.addColorStop(0, topHex);
  grad.addColorStop(0.55, midHex);
  grad.addColorStop(1, edgeHex);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Soft baked radial contact shadow decal for studio product grounding */
export function makeContactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(128, 128, 12, 128, 128, 122);
  g.addColorStop(0, 'rgba(0,0,0,0.88)');
  g.addColorStop(0.5, 'rgba(0,0,0,0.44)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
}

/** Fine directional hairline brushed-metal normal map for industrial anodized/CNC surfaces */
export function makeBrushedMetalNormalMap(): THREE.CanvasTexture {
  const w = 512;
  const h = 512;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = 'rgb(128,128,255)';
  ctx.fillRect(0, 0, w, h);
  let s = 424242;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let y = 0; y < h; y++) {
    const ny = 128 + Math.round((rand() - 0.5) * 18);
    ctx.fillStyle = `rgb(128,${ny},255)`;
    ctx.fillRect(0, y, w, 1);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  return tex;
}

/** True 32-bit Float HDR Equirectangular Commercial Light-Tent Studio Map (>10 EV dynamic range for GPU Path Tracing & AgX) */
export function createHdrStudioEquirect(mood: StudioMood = 'studio_commercial'): THREE.DataTexture {
  const width = 512;
  const height = 256;
  const data = new Float32Array(width * height * 4);

  const boxes =
    mood === 'warm_indoor'
      ? [
          { theta: 2.2, phi: 1.0, w: 0.35, h: 0.55, r: 12.0, g: 9.2, b: 6.2 },
          { theta: 5.0, phi: 1.15, w: 0.28, h: 0.48, r: 5.0, g: 7.2, b: 9.8 },
          { theta: 0.5, phi: 0.38, w: 0.9, h: 0.3, r: 9.0, g: 7.8, b: 6.2 },
        ]
      : mood === 'bright_day'
        ? [
            { theta: 1.5, phi: 0.35, w: 1.2, h: 0.45, r: 16.0, g: 16.2, b: 17.0 },
            { theta: 4.5, phi: 1.1, w: 0.55, h: 0.55, r: 10.0, g: 9.6, b: 9.0 },
          ]
        : [
            // Commercial watch/product light-tent: wide overhead silk scrims + tall key strip + silver-cyan rim + warm bounce cards
            { theta: 0.4, phi: 0.28, w: 1.65, h: 0.34, r: 7.5, g: 7.8, b: 8.4 },
            { theta: 3.55, phi: 0.32, w: 1.45, h: 0.30, r: 5.2, g: 5.5, b: 6.2 },
            { theta: 2.30, phi: 1.15, w: 0.28, h: 0.68, r: 15.0, g: 14.2, b: 13.4 },
            { theta: 5.25, phi: 1.18, w: 0.22, h: 0.64, r: 6.5, g: 10.5, b: 14.5 },
            { theta: 0.92, phi: 1.18, w: 0.44, h: 0.42, r: 5.8, g: 4.5, b: 3.1 },
            { theta: 1.62, phi: 1.25, w: 0.46, h: 0.36, r: 2.8, g: 3.2, b: 3.9 },
          ];

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const phi = (1.0 - v) * Math.PI;
    const zenith = Math.pow(Math.max(0, Math.cos(phi)), 1.6);
    const base = mood === 'bright_day' ? 0.35 : 0.025 + 0.22 * zenith;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const theta = u * Math.PI * 2.0;
      let r = base * 0.9;
      let g = base * 0.96;
      let b = base * 1.12;
      for (const bx of boxes) {
        let dt = Math.abs(theta - bx.theta);
        if (dt > Math.PI) dt = Math.PI * 2.0 - dt;
        const dp = Math.abs(phi - bx.phi);
        const d = Math.pow(Math.pow(dt / bx.w, 3.2) + Math.pow(dp / bx.h, 3.2), 1 / 3.2);
        if (d < 1.38) {
          const w = Math.max(0, 1.0 - Math.pow(d / 1.22, 2.6));
          const soft = w * w * (3.0 - 2.0 * w);
          r += bx.r * soft;
          g += bx.g * soft;
          b += bx.b * soft;
        }
      }
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 1.0;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Generate clean world-scale triplanar box or local radial-top UVs for CAD meshes without UVs */
export function assignPrecisionUVs(mesh: THREE.Mesh, mode: 'box' | 'radial_top', scale: number): void {
  const geo = mesh.geometry;
  const pos = geo.attributes.position;
  if (!pos) return;
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const norm = geo.attributes.normal;
  geo.computeBoundingBox();
  const center = geo.boundingBox ? geo.boundingBox.getCenter(new THREE.Vector3()) : new THREE.Vector3();
  const uvs = new Float32Array(pos.count * 2);

  if (mode === 'radial_top') {
    const size = geo.boundingBox ? geo.boundingBox.getSize(new THREE.Vector3()) : new THREE.Vector3(0.4, 0.1, 0.4);
    const inv = 1 / Math.max(0.08, Math.max(size.x, size.z));
    for (let i = 0; i < pos.count; i++) {
      uvs[i * 2] = (pos.getX(i) - center.x) * inv + 0.5;
      uvs[i * 2 + 1] = (pos.getZ(i) - center.z) * inv + 0.5;
    }
  } else {
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const nx = Math.abs(norm.getX(i));
      const ny = Math.abs(norm.getY(i));
      const nz = Math.abs(norm.getZ(i));
      if (ny >= nx && ny >= nz) {
        uvs[i * 2] = x * scale;
        uvs[i * 2 + 1] = z * scale;
      } else if (nx >= ny && nx >= nz) {
        uvs[i * 2] = z * scale;
        uvs[i * 2 + 1] = y * scale;
      } else {
        uvs[i * 2] = x * scale;
        uvs[i * 2 + 1] = y * scale;
      }
    }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function makeSeededRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 1024px Bead-Blasted Anodized Metal Normal + Absolute Roughness PBR Maps (0.28..0.38 satin sheen) */
export function makeFineBeadBlastedTitaniumMaps(): { normalMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const size = 1024;
  const cN = document.createElement('canvas'); cN.width = size; cN.height = size;
  const ctxN = cN.getContext('2d')!;
  const imgN = ctxN.createImageData(size, size);
  const cR = document.createElement('canvas'); cR.width = size; cR.height = size;
  const ctxR = cR.getContext('2d')!;
  const imgR = ctxR.createImageData(size, size);
  const rand = makeSeededRng(20269911);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const fx = (rand() - 0.5) * 26;
      const fy = (rand() - 0.5) * 26;
      const macro = Math.sin(x * 0.018) * Math.cos(y * 0.018) * 5;
      imgN.data[idx] = Math.max(0, Math.min(255, Math.round(128 + fx)));
      imgN.data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + fy)));
      imgN.data[idx + 2] = 255;
      imgN.data[idx + 3] = 255;

      // Silky fine anodized satin titanium roughness (0.24..0.31 -> 62..80, subtle micro-grain, never coarse sandpaper!)
      const rv = Math.max(54, Math.min(88, Math.round(70 + (rand() - 0.5) * 16 + macro)));
      imgR.data[idx] = rv;
      imgR.data[idx + 1] = rv;
      imgR.data[idx + 2] = rv;
      imgR.data[idx + 3] = 255;
    }
  }
  ctxN.putImageData(imgN, 0, 0);
  ctxR.putImageData(imgR, 0, 0);

  const normalMap = new THREE.CanvasTexture(cN);
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(5, 5);
  const roughnessMap = new THREE.CanvasTexture(cR);
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(5, 5);
  return { normalMap, roughnessMap };
}

/** 512px Tactile Voronoi Pebbled Leather / Vulcanized Soft-Touch Grip PBR Maps */
export function makeFinePebbledGripMaps(): {
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  map: THREE.CanvasTexture;
} {
  const size = 512;
  const cN = document.createElement('canvas'); cN.width = size; cN.height = size;
  const ctxN = cN.getContext('2d')!;
  const imgN = ctxN.createImageData(size, size);
  const cR = document.createElement('canvas'); cR.width = size; cR.height = size;
  const ctxR = cR.getContext('2d')!;
  const imgR = ctxR.createImageData(size, size);
  const cA = document.createElement('canvas'); cA.width = size; cA.height = size;
  const ctxA = cA.getContext('2d')!;
  const imgA = ctxA.createImageData(size, size);

  const rand = makeSeededRng(554433);
  const grid = 24;
  const pts: Array<{ x: number; y: number }> = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      pts.push({ x: gx + 0.15 + rand() * 0.7, y: gy + 0.15 + rand() * 0.7 });
    }
  }
  for (let y = 0; y < size; y++) {
    const py = (y / size) * grid;
    const gy0 = Math.floor(py);
    for (let x = 0; x < size; x++) {
      const px = (x / size) * grid;
      const gx0 = Math.floor(px);
      let d1 = 99;
      let d2 = 99;
      let dx1 = 0;
      let dy1 = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const gx = (gx0 + ox + grid) % grid;
          const gy = (gy0 + oy + grid) % grid;
          const p = pts[gy * grid + gx]!;
          const dx = px - (p.x + (gx0 + ox - gx));
          const dy = py - (p.y + (gy0 + oy - gy));
          const d = Math.hypot(dx, dy);
          if (d < d1) {
            d2 = d1;
            d1 = d;
            dx1 = dx;
            dy1 = dy;
          } else if (d < d2) {
            d2 = d;
          }
        }
      }
      const edge = Math.min(1, (d2 - d1) * 4.2);
      const idx = (y * size + x) * 4;
      imgN.data[idx] = Math.max(0, Math.min(255, Math.round(128 + dx1 * 120 * edge)));
      imgN.data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + dy1 * 120 * edge)));
      imgN.data[idx + 2] = 255;
      imgN.data[idx + 3] = 255;

      const col = Math.round(18 + edge * 14);
      imgA.data[idx] = col;
      imgA.data[idx + 1] = Math.round(col * 1.08);
      imgA.data[idx + 2] = Math.round(col * 1.22);
      imgA.data[idx + 3] = 255;

      const rv = Math.round(225 - edge * 55);
      imgR.data[idx] = rv;
      imgR.data[idx + 1] = rv;
      imgR.data[idx + 2] = rv;
      imgR.data[idx + 3] = 255;
    }
  }
  ctxN.putImageData(imgN, 0, 0);
  ctxR.putImageData(imgR, 0, 0);
  ctxA.putImageData(imgA, 0, 0);

  const normalMap = new THREE.CanvasTexture(cN);
  const roughnessMap = new THREE.CanvasTexture(cR);
  const map = new THREE.CanvasTexture(cA);
  map.colorSpace = THREE.SRGBColorSpace;
  for (const t of [normalMap, roughnessMap, map]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(3.5, 3.5);
  }
  return { normalMap, roughnessMap, map };
}

/** 1024px Concentric Lathe-Brushed Surgical Steel / PVD Gold PBR Maps */
export function makeConcentricLatheSteelMaps(): { normalMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const size = 1024;
  const cN = document.createElement('canvas'); cN.width = size; cN.height = size;
  const ctxN = cN.getContext('2d')!;
  const imgN = ctxN.createImageData(size, size);
  const cR = document.createElement('canvas'); cR.width = size; cR.height = size;
  const ctxR = cR.getContext('2d')!;
  const imgR = ctxR.createImageData(size, size);

  const rand = makeSeededRng(884422);
  const rings = new Float32Array(size);
  for (let i = 0; i < size; i++) rings[i] = (rand() - 0.5) * 30;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = x - size / 2;
      const dy = y - size / 2;
      const r = Math.hypot(dx, dy);
      const ri = Math.floor(r * 1.6) % size;
      const groove = rings[ri]! + Math.sin(r * 2.1) * 10;
      const inv = r > 0.001 ? 1 / r : 0;
      imgN.data[idx] = Math.max(0, Math.min(255, Math.round(128 + (dx * inv) * groove)));
      imgN.data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + (dy * inv) * groove)));
      imgN.data[idx + 2] = 255;
      imgN.data[idx + 3] = 255;

      const rv = Math.max(30, Math.min(72, Math.round(48 + groove * 0.5)));
      imgR.data[idx] = rv;
      imgR.data[idx + 1] = rv;
      imgR.data[idx + 2] = rv;
      imgR.data[idx + 3] = 255;
    }
  }
  ctxN.putImageData(imgN, 0, 0);
  ctxR.putImageData(imgR, 0, 0);

  return { normalMap: new THREE.CanvasTexture(cN), roughnessMap: new THREE.CanvasTexture(cR) };
}

/** Seamless curved studio cyclorama wall + sleek beveled obsidian display plinth for commercial product path tracing */
export function createStudioCycloramaRig(span = 3.0): THREE.Group {
  const rig = new THREE.Group();
  rig.name = 'StudioCycloramaRig';
  const cycPts: THREE.Vector3[] = [];
  for (let i = 0; i <= 28; i++) {
    const u = i / 28;
    if (u < 0.46) {
      cycPts.push(new THREE.Vector3(0, 0, 12 - (u / 0.46) * 16.5));
    } else if (u < 0.74) {
      const a = ((u - 0.46) / 0.28) * (Math.PI / 2);
      const r = 5.5;
      cycPts.push(new THREE.Vector3(0, r - Math.cos(a) * r, -4.5 - Math.sin(a) * r));
    } else {
      const h = (u - 0.74) / 0.26;
      cycPts.push(new THREE.Vector3(0, 5.5 + h * 15, -10.0));
    }
  }
  const cycW = 64;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < cycPts.length; i++) {
    const p = cycPts[i]!;
    pos.push(-cycW / 2, p.y, p.z, cycW / 2, p.y, p.z);
    if (i < cycPts.length - 1) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const wall = new THREE.Mesh(
    geo,
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#030509'),
      metalness: 0.02,
      roughness: 0.88,
      side: THREE.DoubleSide,
    }),
  );
  wall.position.y = -0.142;
  rig.add(wall);

  const plinthR = Math.max(1.25, Math.min(2.6, span * 0.48));
  const plinth = new THREE.Mesh(
    new THREE.CylinderGeometry(plinthR, plinthR + 0.08, 0.14, 72),
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#020408'),
      metalness: 0.12,
      roughness: 0.08,
      clearcoat: 0.85,
      clearcoatRoughness: 0.06,
    }),
  );
  plinth.position.y = -0.072;
  rig.add(plinth);
  return rig;
}
