import { clampNumber } from './stage-motion.js';

export type StageMood = 'warm_indoor' | 'rainy_night' | 'studio_commercial' | 'bright_day';

export type LightingDirectionInput = {
  ambientIntensity?: number;
  keyColor?: string;
  keyIntensity?: number;
  rimColor?: string;
  rimIntensity?: number;
};

export type LightingRig = {
  hemiIntensity: number;
  hemiSky: string;
  hemiGround: string;
  environmentIntensity: number;
  exposure: number;
  key: { position: [number, number, number]; target: [number, number, number]; color: string; intensity: number };
  shadow: { center: [number, number, number]; half: number; near: number; far: number };
  rim: { position: [number, number, number]; color: string; intensity: number; distance: number };
  fill: { position: [number, number, number]; color: string; intensity: number; distance: number } | null;
  pathTracerAreaScale: number;
};

const MOOD_DEFAULT: Record<StageMood, {
  hemi: number;
  key: string;
  keyI: number;
  rim: string;
  rimI: number;
  env: number;
  exposure: number;
  hemiSky: string;
  hemiGround: string;
}> = {
  bright_day: { hemi: 0.62, key: '#fff1dc', keyI: 2.7, rim: '#ffe5b8', rimI: 4.2, env: 0.5, exposure: 1.02, hemiSky: '#fff3e0', hemiGround: '#4b4034' },
  warm_indoor: { hemi: 0.58, key: '#ffd7ad', keyI: 2.3, rim: '#ffae66', rimI: 5.0, env: 0.46, exposure: 1.05, hemiSky: '#ffe1c0', hemiGround: '#3a2a20' },
  rainy_night: { hemi: 0.48, key: '#c2d6ff', keyI: 1.9, rim: '#62b6ff', rimI: 6.0, env: 0.4, exposure: 1.0, hemiSky: '#a9bde0', hemiGround: '#1e2430' },
  studio_commercial: { hemi: 0.5, key: '#fff4e6', keyI: 2.4, rim: '#5fd8ff', rimI: 7.0, env: 1.18, exposure: 1.12, hemiSky: '#e8f1ff', hemiGround: '#20242e' },
};

function normalize3(v: [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** 以主体包围盒为基准求解主/辅/轮廓光位与阴影正交范围；点光源按平方反比衰减，强度随距离平方缩放保持照度稳定。 */
export function solveLightingRig(input: {
  mood: StageMood;
  direction?: LightingDirectionInput;
  center: [number, number, number];
  radius: number;
  boxHalf: [number, number, number];
  groundY: number;
  usePathTracer: boolean;
}): LightingRig {
  const def = MOOD_DEFAULT[input.mood];
  const d = input.direction;
  const radius = Math.max(1.2, input.radius);
  const ambRaw = typeof d?.ambientIntensity === 'number' && Number.isFinite(d.ambientIntensity) ? d.ambientIntensity : def.hemi;
  const hemiIntensity = clampNumber(ambRaw * 0.52, 0.22, 1.15);
  const keyI = clampNumber(d?.keyIntensity ?? def.keyI, 0.5, 5.2) * 0.88;
  const rimI = clampNumber(d?.rimIntensity ?? def.rimI, 0.2, 14);

  const keyDir = normalize3(input.mood === 'studio_commercial' ? [-0.55, 0.66, 0.52] : [-0.48, 0.78, 0.5]);
  const keyDist = Math.max(8, radius * 4);
  const keyPos: [number, number, number] = [
    input.center[0] + keyDir[0] * keyDist,
    input.center[1] + keyDir[1] * keyDist,
    input.center[2] + keyDir[2] * keyDist,
  ];
  const shadowHalf = clampNumber(Math.max(input.boxHalf[0], input.boxHalf[2]) * 1.25 + 0.6, 2.2, 9);
  const shadowCenter: [number, number, number] = [input.center[0], input.groundY + 0.4, input.center[2]];

  const rimDir = normalize3([0.58, 0.46, -0.67]);
  const rimDist = Math.max(3.2, radius * 2.2);
  const rimIrr = (input.mood === 'studio_commercial' ? 0.9 : 0.55) * rimI * 0.12;
  const rimPos: [number, number, number] = [
    input.center[0] + rimDir[0] * rimDist,
    Math.max(input.groundY + 0.3, input.center[1] + rimDir[1] * rimDist),
    input.center[2] + rimDir[2] * rimDist,
  ];

  let fill: LightingRig['fill'] = null;
  if (input.mood !== 'rainy_night') {
    const fillDir = normalize3([0.7, 0.38, 0.62]);
    const fillDist = Math.max(2.6, radius * 1.9);
    const fillIrr = input.mood === 'studio_commercial' ? 0.5 : 0.24;
    fill = {
      position: [
        input.center[0] + fillDir[0] * fillDist,
        Math.max(input.groundY + 0.25, input.center[1] + fillDir[1] * fillDist),
        input.center[2] + fillDir[2] * fillDist,
      ],
      color: '#ffe0ba',
      intensity: fillIrr * fillDist * fillDist,
      distance: Math.max(7, radius * 5),
    };
  }

  return {
    hemiIntensity,
    hemiSky: def.hemiSky,
    hemiGround: def.hemiGround,
    environmentIntensity: input.usePathTracer ? 0.92 : def.env * (input.mood === 'studio_commercial' ? 1.05 : 1),
    exposure: def.exposure,
    key: {
      position: keyPos,
      target: [input.center[0], input.center[1], input.center[2]],
      color: d?.keyColor || def.key,
      intensity: keyI,
    },
    shadow: { center: shadowCenter, half: shadowHalf, near: 0.5, far: Math.max(24, keyDist + radius * 6) },
    rim: {
      position: rimPos,
      color: d?.rimColor || def.rim,
      intensity: rimIrr * rimDist * rimDist,
      distance: Math.max(8, radius * 6),
    },
    fill,
    pathTracerAreaScale: clampNumber(radius * 0.8, 2.2, 6.5),
  };
}
