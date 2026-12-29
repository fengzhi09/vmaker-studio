import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FPS, ProjectSchema, type Project, type SeriesMeta } from '@vmaker/shared';
import { StoreError } from './store.js';

const DEMO_DIR = fileURLToPath(new URL('../demo-assets', import.meta.url));
const DEMO_PROJECTS = join(DEMO_DIR, 'projects');
const DEMO_MEDIA = join(DEMO_DIR, 'media');
const DEMO_MODELS = join(DEMO_DIR, 'models');
const DEMO_MANIFEST = join(DEMO_DIR, 'manifest.json');

interface DemoSpec {
  id: string;
  file: string;
  badge: string;
  summary: string;
  coverId: string;
}

export interface DemoItem {
  id: string;
  name: string;
  series: SeriesMeta;
  badge: string;
  summary: string;
  coverId: string;
  shotCount: number;
  durationSec: string;
}

const FALLBACK_SPECS: DemoSpec[] = [
  {
    id: '5a11de00-0001-4000-8000-000000000001',
    file: 's01e01-3d.json',
    badge: '3D 动画',
    summary: '4 镜有声 3D 短剧（Three.js PBR + Rapier3D 物理 + IK + Quarks 雨雪粒子 + Bloom 光照 + 双人配音 + 配乐）。',
    coverId: '',
  },
  {
    id: '5a11de00-0002-4000-8000-000000000002',
    file: 's01e02-h3video.json',
    badge: 'H3 视频直出',
    summary: '3 镜 18 秒电影级直出短剧（MiniMax-Hailuo-2.3 实拍质感视频 + 双角色配音 + 雨夜氛围配乐）。',
    coverId: '',
  },
  {
    id: '5a11de00-0003-4000-8000-000000000003',
    file: 's01e03-image.json',
    badge: '图片分镜直出',
    summary: '4 镜有声动态漫剧（MiniMax-H3-Image 高精电影美术 + Ken Burns 运镜 + 叠化转场 + 双人配音 + 配乐）。',
    coverId: '',
  },
];

async function readDemoSpecs(): Promise<DemoSpec[]> {
  try {
    const raw = JSON.parse(await readFile(DEMO_MANIFEST, 'utf8'));
    if (Array.isArray(raw) && raw.length > 0) return raw as DemoSpec[];
  } catch { /* fall back to built-in list */ }
  return FALLBACK_SPECS;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function readDemoProject(file: string): Promise<Project | null> {
  try {
    const raw = await readFile(join(DEMO_PROJECTS, file), 'utf8');
    return ProjectSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function ensureDemoAssetsInRoot(root: string, project: Project, extraMediaIds: string[] = []): Promise<void> {
  const mediaDir = join(root, 'media');
  const modelsDir = join(root, 'models');
  await mkdir(mediaDir, { recursive: true });
  await mkdir(modelsDir, { recursive: true });

  const mediaFiles = new Set<string>();
  const modelFiles = new Set<string>();
  for (const id of extraMediaIds) {
    if (/^[0-9a-f]{64}$/.test(id)) mediaFiles.add(`${id}.jpg`);
  }

  for (const shot of project.shots) {
    const scenes = [shot.placed, ...shot.choices];
    for (const s of scenes) {
      if (s.image?.id) mediaFiles.add(`${s.image.id}.jpg`);
      if (s.animation?.id) mediaFiles.add(`${s.animation.id}.mp4`);
    }
    if (shot.voice?.id) mediaFiles.add(`${shot.voice.id}.mp3`);
  }
  for (const clip of project.sounds ?? []) {
    if (clip.src) mediaFiles.add(`${clip.src}.mp3`);
  }

  for (const name of mediaFiles) {
    const src = join(DEMO_MEDIA, name);
    const dst = join(mediaDir, name);
    if ((await exists(src)) && !(await exists(dst))) {
      await copyFile(src, dst);
    }
  }
  for (const name of modelFiles) {
    const src = join(DEMO_MODELS, name);
    const dst = join(modelsDir, name);
    if ((await exists(src)) && !(await exists(dst))) {
      await copyFile(src, dst);
    }
  }
}

export async function listDemoProjects(root: string): Promise<DemoItem[]> {
  const specs = await readDemoSpecs();
  const out: DemoItem[] = [];
  for (const spec of specs) {
    const project = await readDemoProject(spec.file);
    if (!project) continue;
    const coverId = spec.coverId || project.shots[0]?.placed.image?.id || '';
    await ensureDemoAssetsInRoot(root, project, coverId ? [coverId] : []);
    const totalFrames = project.shots.reduce((sum, s) => sum + s.frames, 0);
    out.push({
      id: spec.id,
      name: project.name,
      series: project.series ?? { name: '星河旅店', season: 1, episode: out.length + 1 },
      badge: spec.badge,
      summary: spec.summary,
      coverId,
      shotCount: project.shots.length,
      durationSec: (totalFrames / FPS).toFixed(1),
    });
  }
  return out;
}

export async function getDemoProject(root: string, id: string): Promise<Project> {
  const specs = await readDemoSpecs();
  const spec = specs.find((s) => s.id === id);
  if (!spec) throw new StoreError('NOT_FOUND', '未找到指定的示例项目');
  const project = await readDemoProject(spec.file);
  if (!project) throw new StoreError('NOT_FOUND', '示例项目文件不存在');
  await ensureDemoAssetsInRoot(root, project, spec.coverId ? [spec.coverId] : []);
  return project;
}
