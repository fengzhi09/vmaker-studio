import type { Cinema } from './cinema';
import type { DetailLevel } from './detail';
import { extractScriptPrep, type Project, type ShotForm } from './index';
import { parseMvDraft, readMvSource } from './mv-source';
import type { MusicProvider } from './sound';

export type RenderQuality = NonNullable<Cinema['renderQuality']>;

export type Asset3dEngine = 'sculta' | 'code' | 'threejs' | 'tripo' | 'character-rig';

export type ProductionModeId = 'mv-3d-auto' | 'product-3d-cad' | 'story-3d-stage';

export type ProductionModeSpec = {
  id: ProductionModeId;
  route: 'mv' | 'product' | 'custom';
  title: string;
  tagline: string;
  steps: readonly string[];
  shotForm: ShotForm;
  renderQuality: RenderQuality;
  sceneEngine: Exclude<Asset3dEngine, 'character-rig'>;
  characterEngine: 'character-rig' | 'tripo' | 'code';
  generateConceptImageFirst: boolean;
  defaultAutoMusic: boolean;
  skipVoiceWhenMusicBound: boolean;
};

export const ASSET_3D_ENGINE_LABELS: Record<Asset3dEngine, { title: string; hint: string }> = {
  sculta: { title: 'Sculta 精密 CAD', hint: '先概念生图，再由纯 Rust CAD 内核构建水密倒角/阵列可编辑 3D 模型' },
  code: { title: 'AI 场景图 3D', hint: '先概念生图，再由 AI 构建分层可编辑 Three.js 场景图与自审闭环' },
  'character-rig': { title: '定妆图 → 3D 骨骼人物', hint: '先人物定妆生图，再拟合 126 格贴图与 6 段骨骼动作轨 GLB' },
  tripo: { title: 'Tripo 图生 3D', hint: '由概念图调用 Tripo 生成高细节网格 GLB（需配置 Tripo Key）' },
  threejs: { title: '快速参考图舞台', hint: '零模型调用，按概念参考图本机秒级重建 Three.js 舞台' },
};

export const PRODUCTION_MODES: Record<ProductionModeId, ProductionModeSpec> = {
  'mv-3d-auto': {
    id: 'mv-3d-auto',
    route: 'mv',
    title: '歌词 → 3D 音乐 MV（全自动）',
    tagline: '只管输入歌词：自动生歌、自动生舞台与主唱图、3D 复现并一键成片，成片后编辑台任意改 3D 建模。',
    steps: ['歌词生歌', '舞台与主唱生图', '3D 场景与人物复现', '3D 运镜成片'],
    shotForm: 'animation',
    renderQuality: 'studio',
    sceneEngine: 'code',
    characterEngine: 'character-rig',
    generateConceptImageFirst: true,
    defaultAutoMusic: true,
    skipVoiceWhenMusicBound: true,
  },
  'product-3d-cad': {
    id: 'product-3d-cad',
    route: 'product',
    title: '产品概念 → 3D 工业渲染（全自动）',
    tagline: '输入卖点：自动概念生图、Sculta CAD 精密 3D 复现、商业运镜与旁白成片，成片后编辑台任意改 3D 部件。',
    steps: ['产品概念生图', '3D 工业 CAD 复现', '商业运镜 3D 拍摄', '旁白配音成片'],
    shotForm: 'animation',
    renderQuality: 'photoreal',
    sceneEngine: 'sculta',
    characterEngine: 'character-rig',
    generateConceptImageFirst: true,
    defaultAutoMusic: false,
    skipVoiceWhenMusicBound: false,
  },
  'story-3d-stage': {
    id: 'story-3d-stage',
    route: 'custom',
    title: '剧本 → 3D 舞台短片（全自动）',
    tagline: '输入剧本：自动拆场与角色生图、3D 场景与骨骼人物复现、运镜与分角色配音成片。',
    steps: ['解析场景角色', '概念与定妆生图', '3D 场景与角色复现', '3D 运镜与配音'],
    shotForm: 'animation',
    renderQuality: 'studio',
    sceneEngine: 'code',
    characterEngine: 'character-rig',
    generateConceptImageFirst: true,
    defaultAutoMusic: false,
    skipVoiceWhenMusicBound: false,
  },
};

export function modeForRoute(route: 'mv' | 'product' | 'custom'): ProductionModeSpec {
  if (route === 'mv') return PRODUCTION_MODES['mv-3d-auto'];
  if (route === 'product') return PRODUCTION_MODES['product-3d-cad'];
  return PRODUCTION_MODES['story-3d-stage'];
}

export type AutoMusicRequest = {
  provider: MusicProvider;
  revision?: number;
  prompt: string;
  lyrics: string;
  songName?: string;
};

export type AutoWorkflowOptions = {
  modeId: ProductionModeId;
  scriptText: string;
  seriesName?: string;
  sceneEngine?: Exclude<Asset3dEngine, 'character-rig'>;
  characterEngine?: 'character-rig' | 'tripo' | 'code';
  generateConceptImageFirst?: boolean;
  autoMusic?: AutoMusicRequest;
  skipVoiceover?: boolean;
  /** 资产准备完成后的自动确认检查点时长（秒）；0 表示不暂停一路跑完，默认 15 秒。 */
  checkpointSeconds?: number;
  /** 统一 3D 布景设定；有值时才走统一布景（全部镜头强制原生 3D 逐帧拍摄）。 */
  stageBrief?: string;
  /** 场景 3D 精细度（低/中/高/超高），默认高。 */
  sceneDetail?: DetailLevel;
  /** 人物与道具模型精细度（低/中/高/超高），默认高。 */
  modelDetail?: DetailLevel;
  /** 指定成片总时长（秒，1-600）；创建时按镜头权重对齐，ACE-Step 生歌透传 durationSeconds。 */
  targetSeconds?: number;
  /** 人物 3D 采用单张定妆图本机拟合（不调用付费多视角）；仅显式 true 生效，默认保留 126 格路径。 */
  singlePortrait?: boolean;
  /** 道具 3D 重建引擎：默认 code 保留可动参数；其余为本机结构设计稿静态网格重建（不自动绑定轮子/关节）。 */
  propEngine?: 'code' | 'visual-hull' | 'hunyuan3d-2mv' | 'pixal3d-mv';
  /** 统一 3D 自动成片完成后自动导出有声 MP4（仅显式 true 生效；由自动成片弹窗复用本机导出）。 */
  autoExport?: boolean;
};

export const STAGE_BRIEF_MAX_CHARS = 4000;
export const STAGE_BRIEF_NAME_MAX = 14;
export const STAGE_BRIEF_DESCRIPTION_MAX = 500;
export const STAGE_BRIEF_MAX_REST = 6;
export const STAGE_BRIEF_DEFAULT_DETAIL: DetailLevel = 'high';
export const STAGE_TARGET_SECONDS_MIN = 1;
export const STAGE_TARGET_SECONDS_MAX = 600;

export type StageBriefRole = 'scene' | 'person' | 'prop';
export type StageBriefItem = { role: StageBriefRole; name: string; brief: string; heightM?: number };

/**
 * 解析统一 3D 布景文本，每行一项：
 *   场景 名称：描述
 *   人物 姓名：描述
 *   道具 名称 0.45：描述（数字为高度米，可选）
 * 必须恰好 1 个场景；演员与道具合计至多 6 个；重名/超长/非法字符均抛出可读中文错误。
 */
export function parseStageBrief(raw: string): StageBriefItem[] {
  if (typeof raw !== 'string') throw new Error('布景设定需为文本');
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) throw new Error('统一 3D 布景至少需要 1 行「场景 名称：描述」');
  const charCount = Array.from(text).length;
  if (charCount > STAGE_BRIEF_MAX_CHARS) {
    throw new Error(`布景设定最多 ${STAGE_BRIEF_MAX_CHARS} 字（当前 ${charCount} 字）`);
  }
  const hasIllegal = /[\p{Cs}\p{Cc}\u2028\u2029]|<\/?think(?:ing)?\b/iu;
  const items: StageBriefItem[] = [];
  const seen = new Set<string>();
  let sceneCount = 0;
  let restCount = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const lineNo = i + 1;
    const head = /^(场景|人物|道具)\s*(.*)$/.exec(line);
    if (!head) {
      throw new Error(`第 ${lineNo} 行：每行需以「场景 名称：描述」「人物 姓名：描述」或「道具 名称 0.45：描述」开头`);
    }
    const roleWord = head[1]!;
    const role: StageBriefRole = roleWord === '场景' ? 'scene' : roleWord === '人物' ? 'person' : 'prop';
    const rest = head[2]!;
    const colon = rest.search(/[：:]/);
    if (colon < 0) {
      throw new Error(`第 ${lineNo} 行：缺少冒号「：」，格式为「${roleWord} ${role === 'scene' ? '名称' : role === 'person' ? '姓名' : '名称 0.45'}：描述」`);
    }
    let name = rest.slice(0, colon).trim();
    const brief = rest.slice(colon + 1).trim();
    let heightM: number | undefined;
    if (role === 'prop' && name) {
      const hm = /^(.+?)\s+(-?\d+(?:\.\d+)?)\s*米?$/.exec(name);
      if (hm) {
        name = hm[1]!.trim();
        heightM = Number(hm[2]);
        if (!Number.isFinite(heightM) || heightM < 0.05 || heightM > 5) {
          throw new Error(`第 ${lineNo} 行：道具高度需在 0.05-5 米之间（0.05 到 5 米，当前 ${hm[2]}）`);
        }
      }
    }
    if (!name) throw new Error(`第 ${lineNo} 行：${role === 'scene' ? '场景名称' : role === 'person' ? '人物姓名' : '道具名称'}不能为空`);
    if (hasIllegal.test(name)) throw new Error(`第 ${lineNo} 行：名称含非法字符`);
    const nameLen = Array.from(name).length;
    if (nameLen > STAGE_BRIEF_NAME_MAX) {
      throw new Error(`第 ${lineNo} 行：名称最多 ${STAGE_BRIEF_NAME_MAX} 字（当前 ${nameLen} 字）`);
    }
    if (hasIllegal.test(brief)) throw new Error(`第 ${lineNo} 行：描述含非法字符`);
    if (!brief) throw new Error(`第 ${lineNo} 行：缺少描述（描述不能为空）`);
    const briefLen = Array.from(brief).length;
    if (briefLen > STAGE_BRIEF_DESCRIPTION_MAX) {
      throw new Error(`第 ${lineNo} 行：描述最多 ${STAGE_BRIEF_DESCRIPTION_MAX} 字（当前 ${briefLen} 字）`);
    }
    const dupKey = `${role}:${name}`;
    if (seen.has(dupKey)) throw new Error(`第 ${lineNo} 行：${roleWord}「${name}」重复定义`);
    seen.add(dupKey);
    if (role === 'scene') {
      sceneCount += 1;
      if (sceneCount > 1) throw new Error(`第 ${lineNo} 行：只支持 1 个场景`);
    } else {
      restCount += 1;
      if (restCount > STAGE_BRIEF_MAX_REST) {
        throw new Error(`第 ${lineNo} 行：演员与道具合计最多 ${STAGE_BRIEF_MAX_REST} 个（至多 ${STAGE_BRIEF_MAX_REST} 个）`);
      }
    }
    items.push({ role, name, brief, ...(heightM !== undefined ? { heightM } : {}) });
  }
  if (sceneCount !== 1) throw new Error('必须有且仅有 1 个场景：统一 3D 布景至少需要 1 行「场景 名称：描述」');
  return items;
}

export function validateStageBrief(raw: string): { ok: true; items: StageBriefItem[] } | { ok: false; error: string } {
  try {
    return { ok: true, items: parseStageBrief(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error && err.message ? err.message : '布景设定无效' };
  }
}

export type Quick3dDocument = {
  /** 独行【标题】…（最多 60 字） */
  title?: string;
  /** 独行【时长】60秒（1-600 整数秒，支持 60秒 / 60s / 60 / 1分） */
  seconds?: number;
  /** 独行【精细度】低/中/高/超高（兼容 low/medium/high/ultra） */
  detail?: DetailLevel;
  /** 【布景】下一行起至下一个独行标记前的原格式布景文本（场景/人物/道具逐行） */
  stage?: string;
  /** 【正文】下一行起（或无标记时的全文）作品正文：歌词 / 剧集 / 宣发 */
  body: string;
  hasMarkers: boolean;
  errors: string[];
};

const QUICK3D_MARKER_RE = /^\s*【(标题|时长|精细度|布景|正文)】\s*(.*)$/;
const QUICK3D_DETAIL_ALIASES: Record<string, DetailLevel> = {
  '低': 'low', low: 'low',
  '中': 'medium', medium: 'medium',
  '高': 'high', high: 'high',
  '超高': 'ultra', ultra: 'ultra',
};

function parseQuick3dSeconds(raw: string): number | null {
  const text = raw.trim().replace(/^[：:]\s*/, '').replace(/\s+/g, '');
  if (!text) return null;
  let seconds: number;
  const min = /^(\d+)(?:分钟|分|min|m)$/i.exec(text);
  const sec = /^(\d+)(?:秒|s)$/i.exec(text);
  const bare = /^(\d+)$/.exec(text);
  if (sec) seconds = Number(sec[1]);
  else if (bare) seconds = Number(bare[1]);
  else if (min) seconds = Number(min[1]) * 60;
  else return null;
  if (!Number.isInteger(seconds) || seconds < STAGE_TARGET_SECONDS_MIN || seconds > STAGE_TARGET_SECONDS_MAX) return null;
  return seconds;
}

/**
 * 解析「3D 自动成片」的单份制作稿：独行标记【标题】【时长】【精细度】【布景】【正文】。
 * - 【标题】【时长】【精细度】取值写在同一行标记之后；
 * - 【布景】下一行开始按原格式一场景多人道具逐行定义，直到下一个标记；
 * - 【正文】下一行开始为作品正文（歌词/剧集/宣发），直到下一个标记；
 * - 没有任何标记时整段视为正文（可只填正文，再单独填布景）。
 * 纯函数，不发起任何网络/模型调用；非法取值记录在 errors 中并忽略该字段。
 */
export function parseQuick3dDocument(raw: string): Quick3dDocument {
  const text = (typeof raw === 'string' ? raw : '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const errors: string[] = [];
  let title: string | undefined;
  let seconds: number | undefined;
  let detail: DetailLevel | undefined;
  let stage: string | undefined;
  let hasMarkers = false;
  const seen = new Set<string>();
  let current: 'body' | 'stage' | 'ignore' = 'body';
  const bodyLines: string[] = [];
  const stageLines: string[] = [];
  for (const line of lines) {
    const marker = QUICK3D_MARKER_RE.exec(line);
    if (!marker) {
      if (current === 'stage') stageLines.push(line);
      else if (current === 'body') bodyLines.push(line);
      continue;
    }
    const key = marker[1]!;
    const rest = marker[2]!.trim();
    hasMarkers = true;
    if (seen.has(key)) {
      errors.push(`【${key}】重复出现，仅采用首次内容`);
      current = 'ignore';
      continue;
    }
    seen.add(key);
    if (key === '标题') {
      current = 'body';
      const value = rest.replace(/^[：:]\s*/, '').trim();
      if (!value) errors.push('【标题】后需要填写标题');
      else {
        const chars = Array.from(value);
        if (chars.length > 60) {
          title = chars.slice(0, 60).join('');
          errors.push('【标题】最多 60 字，已截取前 60 字');
        } else title = value;
      }
    } else if (key === '时长') {
      current = 'body';
      const value = parseQuick3dSeconds(rest);
      if (value === null) errors.push(`【时长】需为 ${STAGE_TARGET_SECONDS_MIN}-${STAGE_TARGET_SECONDS_MAX} 的整数秒（如 60秒）`);
      else seconds = value;
    } else if (key === '精细度') {
      current = 'body';
      const word = rest.replace(/^[：:]\s*/, '').trim().replace(/(?:档|级)$/, '').toLowerCase();
      const mapped = QUICK3D_DETAIL_ALIASES[word];
      if (!mapped) errors.push('【精细度】仅支持 低 / 中 / 高 / 超高（或 low / medium / high / ultra）');
      else detail = mapped;
    } else if (key === '布景') {
      current = 'stage';
      if (rest) stageLines.push(rest);
    } else {
      current = 'body';
      if (rest) bodyLines.push(rest);
    }
  }
  const stageText = stageLines.join('\n').trim();
  if (seen.has('布景')) {
    if (stageText) stage = stageText;
    else errors.push('【布景】下一行开始按「场景 名称：描述」「人物 姓名：描述」「道具 名称 0.45：描述」逐行填写');
  }
  const body = bodyLines.join('\n').trim();
  return {
    ...(title !== undefined ? { title } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(stage !== undefined ? { stage } : {}),
    body,
    hasMarkers,
    errors,
  };
}

const SECTION_TAG_RE = /^\s*[\[(【](?:verse|chorus|bridge|intro|outro|pre-chorus|interlude|hook|主歌|副歌|桥段|前奏|间奏|尾声)[^\]】)]*[\])】]\s*$/i;
const SCENE_HEADER_RE = /^\s*(?:场景\s*\d*|第[一二三四五六七八九十\d]+场)\s*[：:]/;
const SPEAKER_LINE_RE = /^\s*([^：:\s]{1,12})\s*[：:]\s*(.+)$/;

/**
 * 从用户输入的 MV 文本中提取纯净歌词（保留 [Verse]/[Chorus] 结构标签供 ACE-Step / MiniMax 编曲，剥离「场景1：」「主唱：」）。
 */
export function extractCleanLyrics(raw: string): string {
  // 统一走 MV 原稿解析：结构化制作稿只取「词」字段；景/人/曲、章节标题、场次与歌手署名不进入歌词。
  return readMvSource(raw).lyrics;
}

/**
 * 将「音乐 MV」模式下用户随手粘贴的纯歌词自动规范化为可拆镜、可自动提取舞台场景与主唱的脚本文稿。
 * - 若用户未写「场景1：」，自动在首行补入当前氛围舞台描述；
 * - 过滤掉 [Verse]/[Chorus] 结构标签不作为独立镜头字幕；
 * - 未标说话人的歌词行自动归属「主唱」，保证自动提取出 1 位主角（主唱）并完成定妆生图与 3D 骨骼复现。
 */
export function normalizeMvLyricsScript(raw: string, fallbackScene: string, defaultSinger = '主唱'): string {
  const draft = parseMvDraft(raw);
  if (draft.source.structured) {
    // 结构化 MV 稿：逐章保留「景/人」说明，只把「词」字段的歌词行归属主唱；景/人/词/曲标签不会变成角色或歌词。
    const out: string[] = [];
    let order = 0;
    for (const block of draft.blocks) {
      const action = block.action.replace(/\r?\n+/g, '；').trim();
      if (!block.scene.trim() && !action && block.lineIds.length === 0) continue;
      order += 1;
      const sceneBase = block.scene.trim()
        || (fallbackScene.trim() ? fallbackScene.replace(/^场景\s*\d*\s*[：:]\s*/, '').trim() : '')
        || block.chapter.trim()
        || `场景${order}`;
      out.push(action ? `场景${order}：${sceneBase}；${action}` : `场景${order}：${sceneBase}`);
      if (block.lineIds.length > 0) {
        for (const id of block.lineIds) {
          out.push(`${defaultSinger}：${draft.source.lines[id - 1]!.text}`);
        }
      } else if (action) {
        out.push(`（舞台动作：${action}）`);
      } else {
        out.push(`（空镜：${block.chapter.trim() || `第${order}段`}）`);
      }
    }
    return out.join('\n');
  }

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';

  const hasScene = lines.some((l) => SCENE_HEADER_RE.test(l));
  const out: string[] = [];
  if (!hasScene && fallbackScene.trim()) {
    out.push(SCENE_HEADER_RE.test(fallbackScene) ? fallbackScene.trim() : `场景1：${fallbackScene.trim()}`);
  }
  const metadata = /^(?:歌手|演唱|原唱|作词|作曲|编曲|词曲|制作人|监制|混音|母带|出品|发行|专辑|歌名|曲名|标题|制作)\s*[：:]/;
  for (const line of lines) {
    if (SECTION_TAG_RE.test(line)) continue;
    if (SCENE_HEADER_RE.test(line)) {
      out.push(line);
      continue;
    }
    if (metadata.test(line)) continue;
    if (SPEAKER_LINE_RE.test(line)) {
      out.push(line);
      continue;
    }
    out.push(`${defaultSinger}：${line}`);
  }
  return out.join('\n');
}

/**
 * 将「产品渲染」模式下用户随手输入的纯产品卖点自动规范化为带「场景1：…」的脚本文稿，
 * 确保即使未手写「场景1：」前缀，也会自动执行「产品概念生图 → Sculta/AI 3D 复现 → 商业运镜成片」。
 */
export function normalizeProductScript(raw: string, fallbackScene: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  const hasScene = lines.some((l) => SCENE_HEADER_RE.test(l));
  if (hasScene) return lines.join('\n');
  const header = fallbackScene.trim()
    ? (SCENE_HEADER_RE.test(fallbackScene) ? fallbackScene.trim() : `场景1：${fallbackScene.trim()}`)
    : '场景1：商业产品棚拍';
  const body = lines.map((line) => (SPEAKER_LINE_RE.test(line) ? line : `旁白：${line}`));
  return [header, ...body].join('\n');
}

/**
 * 计算固化自动化模式的前置筹备开销（生歌 + 概念生图 + 3D 资产复现），确保 UI 事前明确告知用户每次调用。
 */
export function estimateWorkflowPrepCalls(
  project: Project,
  options?: Pick<AutoWorkflowOptions, 'modeId' | 'scriptText' | 'generateConceptImageFirst' | 'autoMusic' | 'stageBrief' | 'sceneDetail' | 'modelDetail' | 'propEngine'>,
): {
  musicCalls: number;
  sceneImageCalls: number;
  scene3dCalls: number;
  charImageCalls: number;
  char3dCalls: number;
} {
  if (!options) {
    return { musicCalls: 0, sceneImageCalls: 0, scene3dCalls: 0, charImageCalls: 0, char3dCalls: 0 };
  }
  const musicCalls = options.autoMusic && !(project.sounds?.some((s) => s.kind === 'music')) ? 1 : 0;
  const stageCheck = options.stageBrief?.trim() ? validateStageBrief(options.stageBrief) : null;
  if (stageCheck?.ok) {
    const detailScene = options.sceneDetail ?? STAGE_BRIEF_DEFAULT_DETAIL;
    const detailModel = options.modelDetail ?? STAGE_BRIEF_DEFAULT_DETAIL;
    const mode = PRODUCTION_MODES[options.modeId];
    const makeImgFirst = options.generateConceptImageFirst ?? mode.generateConceptImageFirst;
    let sceneImageCalls = 0;
    let scene3dCalls = 0;
    let charImageCalls = 0;
    let char3dCalls = 0;
    const cinemas = project.shots.map((shot) => shot.cinema);
    for (const item of stageCheck.items) {
      if (item.role === 'scene') {
        const matched = cinemas
          .map((c) => c?.sceneAsset)
          .filter((a): a is NonNullable<typeof a> => Boolean(a && a.name === item.name && (a.detail ?? 'medium') === detailScene));
        if (matched.some((a) => Boolean(a.modelSrc))) continue;
        const hasRef = matched.some((a) => Boolean(a.image?.id)) || cinemas.some((c) => Boolean(c?.sceneReference));
        if (makeImgFirst && !hasRef) sceneImageCalls += 1;
        scene3dCalls += 1;
        continue;
      }
      const matched = cinemas.flatMap((c) => {
        if (!c) return [];
        const list = [c.characterAsset, ...(c.characterAssets ?? [])]
          .filter((a): a is NonNullable<typeof a> => Boolean(a))
          .filter((a) => a.name === item.name && (a.assetRole ?? 'person') === item.role && (a.detail ?? 'medium') === detailModel);
        return list;
      });
      if (matched.some((a) => Boolean(a.modelSrc || a.design?.src))) continue;
      const staticProp = item.role === 'prop' && (options.propEngine === 'visual-hull' || options.propEngine === 'hunyuan3d-2mv' || options.propEngine === 'pixal3d-mv');
      const hasRef = matched.some((a) => staticProp
        ? Boolean(a.portrait?.id && a.kind === 'character' && a.design?.sheet === a.portrait?.id)
        : Boolean(a.portrait?.id || a.design?.sheet));
      if (makeImgFirst && !hasRef) charImageCalls += 1;
      char3dCalls += 1;
    }
    return { musicCalls, sceneImageCalls, scene3dCalls, charImageCalls, char3dCalls };
  }
  const has3dShots = project.shots.some((s) => s.form === 'animation');
  if (!has3dShots) {
    return { musicCalls, sceneImageCalls: 0, scene3dCalls: 0, charImageCalls: 0, char3dCalls: 0 };
  }
  const prep = extractScriptPrep(options.scriptText);
  const mode = PRODUCTION_MODES[options.modeId];
  const makeImgFirst = options.generateConceptImageFirst ?? mode.generateConceptImageFirst;

  let sceneImageCalls = 0;
  let scene3dCalls = 0;
  for (const sc of prep.scenes) {
    const bound = sc.shotIndices.some((idx) => Boolean(project.shots[idx]?.cinema?.sceneAsset?.modelSrc));
    if (bound) continue;
    const hasRef = sc.shotIndices.some((idx) => Boolean(project.shots[idx]?.cinema?.sceneReference || project.shots[idx]?.cinema?.sceneAsset?.image?.id));
    if (makeImgFirst && !hasRef) sceneImageCalls += 1;
    scene3dCalls += 1;
  }

  let charImageCalls = 0;
  let char3dCalls = 0;
  for (const ch of prep.characters) {
    const bound = ch.shotIndices.some((idx) => {
      const c = project.shots[idx]?.cinema?.characterAsset;
      return Boolean(c && c.name === ch.name && (c.modelSrc || c.design?.src));
    });
    if (bound) continue;
    const hasRef = ch.shotIndices.some((idx) => {
      const c = project.shots[idx]?.cinema?.characterAsset;
      return Boolean(c && c.name === ch.name && (c.portrait?.id || c.design?.sheet));
    });
    if (makeImgFirst && !hasRef) charImageCalls += 1;
    char3dCalls += 1;
  }

  return { musicCalls, sceneImageCalls, scene3dCalls, charImageCalls, char3dCalls };
}
