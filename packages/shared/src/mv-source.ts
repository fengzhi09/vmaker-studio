/**
 * MV 原稿解析：同时支持自由歌词、带星标段落/章节的多段稿，以及结构化制作稿（景/人/词/曲）。
 * 只输出清洁歌词与歌词单位；场景、动作、编曲说明、标题与歌手署名不进入歌词，也不会被当作角色名。
 */

export type MvSourceLine = {
  id: number;
  text: string;
  chapter: string;
};

export type MvSource = {
  structured: boolean;
  lyrics: string;
  lines: MvSourceLine[];
  chapters: string[];
};

export type MvBlock = {
  chapter: string;
  scene: string;
  action: string;
  music: string;
  lineIds: number[];
  hasContent: boolean;
};

export type MvDraft = {
  source: MvSource;
  blocks: MvBlock[];
  productionMode: boolean;
};

const DEFAULT_CHAPTER = '第一段';
const MAX_LYRIC_UNIT = 64;

const charLen = (text: string): number => Array.from(text).length;

type FieldKey = 'scene' | 'action' | 'lyrics' | 'music';

const FIELD_ALIASES: Record<string, FieldKey> = Object.assign(Object.create(null) as Record<string, FieldKey>, {
  景: 'scene',
  场景: 'scene',
  人: 'action',
  词: 'lyrics',
  歌词: 'lyrics',
  曲: 'music',
  音乐: 'music',
});

function fieldKeyFor(label: string): FieldKey | undefined {
  const key = label.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FIELD_ALIASES, key) ? FIELD_ALIASES[key] : undefined;
}

const LRC_TIMESTAMP_RE = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*/;
const LRC_METADATA_KEYS = new Set([
  'ar', 'ti', 'al', 'by', 'offset', 're', 've', 'tool', 'au', 'length', 'la', 'lang',
  'id', 'lyricist', 'composer', 'encoder', 'album', 'artist', 'title',
]);
const LRC_METADATA_TAG_RE = /^\[([A-Za-z]{1,16})\s*:[^\]]*\]\s*/;
const STAGE_DIRECTION_RE = /^[（(【\[]?\s*(?:无歌词|无唱词|无演唱|无演唱内容|纯音乐|纯器乐|无人声|仅音乐|音乐间奏|空镜|instrumental(?:\s*(?:music|track|interlude))?(?:\s*[:：][^）)】\]]*)?)\s*[）)】\]]?[。.!！]*$/i;
const WORKFLOW_STAGE_RE = /^[（(]\s*(?:舞台动作|舞台说明|空镜|间奏|动作|画面说明)\s*[:：][^）)]*[）)]$/u;
const MARKDOWN_RULE_RE = /^(?:-[ \t]*){3,}$|^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;
const DOC_TITLE_RE = /^(?:《[^》]{1,40}》\s*)?(?:[^，。！？]{0,20}?\s*)?(?:MV\s*)?分段制作(?:稿|说明|方案)?$/i;
const SPEAKER_ROLE_RE = /^(?:主唱|男声主唱|女声主唱|歌手|演唱|原唱|独唱|合唱|齐唱|对唱|领唱|伴唱|和声|男声|女声|童声|男女声|男女合唱|大合唱|说唱|旁白|画外音|解说|solo|duet|lead|backing|harmony|narrator|chorus)(?:\s*\d+)?$/i;
const SINGLE_ROLE_RE = /^[甲乙丙丁戊己庚辛壬癸A-Z]$/;

function stripLrcLine(raw: string): { text: string; metadata: boolean } {
  let text = raw.trim();
  let strippedTimestamp = false;
  while (LRC_TIMESTAMP_RE.test(text)) {
    text = text.replace(LRC_TIMESTAMP_RE, '').trimStart();
    strippedTimestamp = true;
  }
  // 整行仅由 LRC 元数据标签（[ar:...]/[ti:...] 等）组成时丢弃；不误伤 [Verse] 等结构标签
  let rest = text;
  let metadataCount = 0;
  for (;;) {
    const m = LRC_METADATA_TAG_RE.exec(rest);
    if (!m || !LRC_METADATA_KEYS.has(m[1]!.toLowerCase())) break;
    rest = rest.slice(m[0].length);
    metadataCount += 1;
  }
  if (metadataCount > 0 && !rest.trim()) return { text: '', metadata: true };
  // 元数据标签写在时间码前面或独立混排时也不进入唱词
  let lead = text;
  let leadMeta = 0;
  for (;;) {
    const m = LRC_METADATA_TAG_RE.exec(lead);
    if (!m || !LRC_METADATA_KEYS.has(m[1]!.toLowerCase())) break;
    lead = lead.slice(m[0].length);
    leadMeta += 1;
  }
  if (leadMeta > 0) {
    if (!lead.trim()) return { text: '', metadata: true };
    text = lead.trimStart();
  }
  return { text: strippedTimestamp ? text : text, metadata: false };
}

function declaredSingerNames(lines: string[]): Set<string> {
  const names = new Set<string>();
  for (const line of lines) {
    const m = /^(?:歌手|演唱|原唱)\s*[：:]\s*(.+)$/.exec(line);
    if (!m) continue;
    const value = m[1]!.trim();
    if (!value || value.length > 40) continue;
    for (const part of value.split(/[、,，/／&＆\s]+/)) {
      const name = part.trim();
      if (name && charLen(name) >= 1 && charLen(name) <= 12 && !/[：:？?！!。]/.test(name)) {
        names.add(name.toLowerCase());
      }
    }
  }
  return names;
}

const METADATA_RE = /^(?:歌手|演唱|原唱|作词|作曲|编曲|词曲|制作人|监制|混音|母带|出品|发行|专辑|歌名|曲名|标题|制作)\s*[：:]/;

const SCENE_HEADER_RE = /^(?:场景\s*[一二三四五六七八九十\d]*|第\s*[一二三四五六七八九十百千\d]+\s*场|Scene\s*\d+|内景|外景)\s*[：:.、\-—]\s*(.+)$/i;

const MAJOR_TAG_WORD_RE = /^(?:verse|chorus|bridge|intro|outro|pre[-\s]?chorus|post[-\s]?chorus|interlude|hook|refrain|breakdown|instrumental|rap|主歌|副歌|桥段|前奏|间奏|尾声|尾奏|间奏曲|说唱)(?:\s*\d+|\s*[一二三四五六七八九十]+)?(?:\s*(?:x\s*\d+|重复(?:\d+次?)?))?$/i;

const PERF_TAG_WORD_RE = /^(?:独唱|合唱|齐唱|对唱|男声|女声|童声|男声独唱|女声独唱|男女合唱|大合唱|solo|duet|lead|backing|harmony)(?:\s*\d+)?$/i;

function stripLeadingMarkers(raw: string): string {
  let line = raw.replace(/\r$/, '').trim();
  for (let i = 0; i < 8; i++) {
    const next = line.replace(/^(?:[>＞]\s*|[-*+•·]\s+|\d+[.)、]\s*)/, '').trim();
    if (next === line) break;
    line = next;
  }
  return line;
}

function normalizeLabel(raw: string): string {
  return raw
    .replace(/^[#*_~\s]+/, '')
    .replace(/[*_~#\s：:]+$/g, '')
    .replace(/\s*[：:]\s*$/g, '')
    .replace(/^[#*_~\s]+/, '')
    .replace(/[（(].*?[）)]$/, '')
    .trim()
    .toLowerCase();
}

function parseField(line: string): { key: FieldKey; inline: string } | null {
  const colonMatch = /[：:]/.exec(line);
  if (colonMatch && colonMatch.index >= 0) {
    const prefix = line.slice(0, colonMatch.index);
    const key = fieldKeyFor(normalizeLabel(prefix));
    if (!key) return null;
    let content = line.slice(colonMatch.index + 1).trim();
    // 兼容 Markdown 冒号写在 ** 内（如 **词：** 或 **词:**）或冒号外（如 **词**：）
    content = content.replace(/^[*_]{1,2}\s*/, '').replace(/^[：:]\s*/, '').trim();
    // 兼容内容整体加粗：**词**：**歌词**
    if (/^\*\*[^*]+\*\*$/.test(content)) content = content.slice(2, -2).trim();
    return { key, inline: content };
  }
  // 标记独占一行：**词** / 词（也兼容标题标记 ### **景**）
  const bare = /^[#*_\s]*([^*_#\s（(：:]+)\s*(?:[（(][^）)]*[）)])?[#*_\s]*$/.exec(line);
  if (bare) {
    const key = fieldKeyFor(bare[1]!);
    if (key) return { key, inline: '' };
  }
  return null;
}

/** 仅凭明确制作稿字段（词 + 景/曲）判断，普通短剧/广告的 ## 标题或“场景：”不算 MV。 */
export function looksLikeMvProductionDraft(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let hasLyrics = false;
  let hasSceneOrMusic = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripLeadingMarkers(rawLine);
    if (!line) continue;
    const field = parseField(line);
    if (!field) continue;
    if (field.key === 'lyrics') hasLyrics = true;
    else if (field.key === 'scene' || field.key === 'music') hasSceneOrMusic = true;
    if (hasLyrics && hasSceneOrMusic) return true;
  }
  return false;
}

function matchSceneHeader(line: string): string | null {
  const m = SCENE_HEADER_RE.exec(line);
  return m ? (m[1] ?? '').trim() : null;
}

function parseHeading(line: string): string | null {
  const md = /^(#{1,6})\s*(.+?)\s*#*$/.exec(line);
  if (md) {
    const inner = md[2]!.trim().replace(/^\*\*|\*\*$/g, '').trim();
    return inner || null;
  }
  if (/^第\s*[一二三四五六七八九十百千\d]+\s*(?:段|部分|章|节)(?:\s*[：:].*)?$/u.test(line)) {
    return line.trim();
  }
  return null;
}

function classifyTag(line: string): { kind: 'major' | 'perf'; text: string } | null {
  const cleaned = line.replace(/\*\*|__/g, '').trim();
  const m = /^[\[【(（]\s*([^\]】)）]{1,40}?)\s*[\]】)）]$/.exec(cleaned);
  if (!m) return null;
  const inner = m[1]!.trim();
  if (!inner || /[，。！？!?；;]/.test(inner)) return null;
  const parts = inner.split(/[\/／、&]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  let allPerf = true;
  let hasMajor = false;
  for (const part of parts) {
    const main = part.split(/[：:]/)[0]!.trim();
    if (MAJOR_TAG_WORD_RE.test(main)) {
      hasMajor = true;
      allPerf = false;
    } else if (PERF_TAG_WORD_RE.test(main)) {
      // performance label (may carry 轻声/大声/重复等冒号后说明)
    } else {
      return null;
    }
  }
  if (hasMajor) return { kind: 'major', text: cleaned };
  if (allPerf) return { kind: 'perf', text: cleaned };
  return null;
}

function splitInlineTag(line: string): { tag: { kind: 'major' | 'perf'; text: string }; rest: string } | null {
  const m = /^([\[【(（][^\]】)）]{1,40}[\]】)）])\s*(.+)$/.exec(line);
  if (!m) return null;
  const tag = classifyTag(m[1]!);
  if (!tag) return null;
  return { tag, rest: m[2]!.trim() };
}

function isSpeakerPrefix(prefix: string, declared: Set<string>): boolean {
  const label = prefix.replace(/^[*_#\s]+|[ *_#]+$/g, '').trim();
  if (!label) return false;
  if (declared.has(label.toLowerCase())) return true;
  if (SPEAKER_ROLE_RE.test(label)) return true;
  return SINGLE_ROLE_RE.test(label);
}

function cleanLyricText(line: string, declared?: Set<string>): string | null {
  let text = line.trim();
  if (!text) return null;
  if (METADATA_RE.test(text)) return null;
  if (STAGE_DIRECTION_RE.test(text) || WORKFLOW_STAGE_RE.test(text) || MARKDOWN_RULE_RE.test(text)) return null;
  // 仅在确认是角色/歌手署名前缀时剥离，避免合法纯歌词里的冒号内容或普通人名被丢词
  const prefix = /^([^\s：:]{1,12})\s*[：:]\s*(.+)$/.exec(text);
  if (prefix) {
    const label = prefix[1]!;
    const rest = prefix[2]!.trim();
    if (!rest) return null;
    if (isSpeakerPrefix(label, declared ?? new Set())) {
      text = rest.replace(/^\*\*(.+)\*\*$/, '$1').trim();
    }
  }
  return text.trim() || null;
}

function splitLongLyricLine(text: string): string[] {
  const chars = Array.from(text.trim());
  if (chars.length <= MAX_LYRIC_UNIT) return chars.length ? [chars.join('')] : [];
  const delimiters = '。！？!?；;…，,、';
  const closers = '”’》」』）)】]';
  const clauses: string[] = [];
  let buf = '';
  for (let i = 0; i < chars.length; i++) {
    buf += chars[i]!;
    if (delimiters.includes(chars[i]!)) {
      while (i + 1 < chars.length && closers.includes(chars[i + 1]!)) {
        i += 1;
        buf += chars[i]!;
      }
      clauses.push(buf);
      buf = '';
    }
  }
  if (buf) clauses.push(buf);

  const out: string[] = [];
  let cur = '';
  const pushHard = (part: string) => {
    const p = Array.from(part);
    for (let i = 0; i < p.length; i += MAX_LYRIC_UNIT) out.push(p.slice(i, i + MAX_LYRIC_UNIT).join(''));
  };
  for (const clause of clauses) {
    const len = charLen(clause);
    if (len > MAX_LYRIC_UNIT) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      pushHard(clause);
      continue;
    }
    if (charLen(cur) + len > MAX_LYRIC_UNIT) {
      if (cur) out.push(cur);
      cur = clause;
    } else {
      cur += clause;
    }
  }
  if (cur) out.push(cur);
  return out.map((u) => u.trim()).filter(Boolean);
}

export function parseMvDraft(raw: string): MvDraft {
  if (typeof raw !== 'string') throw new Error('MV 原稿需为文本');
  const normalizedLines = raw.split(/\r?\n/).map(stripLeadingMarkers).map((line) => {
    if (!line) return '';
    if (MARKDOWN_RULE_RE.test(line)) return '';
    const lrc = stripLrcLine(line);
    return lrc.metadata ? '' : lrc.text;
  });
  const declaredSingers = declaredSingerNames(normalizedLines);

  let productionMode = false;
  let hasHeading = false;
  for (const line of normalizedLines) {
    if (!line) continue;
    if (parseField(line)) {
      productionMode = true;
      break;
    }
  }

  const blocks: MvBlock[] = [];
  const chapters: string[] = [];
  const lines: MvSourceLine[] = [];
  const lyricOut: string[] = [];
  const sceneParts = new Map<MvBlock, string[]>();
  const actionParts = new Map<MvBlock, string[]>();
  const musicParts = new Map<MvBlock, string[]>();
  const pendingScene: string[] = [];

  let currentBlock: MvBlock | null = null;
  let currentField: FieldKey | null = null;
  let nextId = 1;

  const attachPendingScene = (block: MvBlock) => {
    if (pendingScene.length === 0) return;
    const arr = sceneParts.get(block)!;
    for (const item of pendingScene) {
      if (item && !arr.includes(item)) arr.push(item);
    }
    pendingScene.length = 0;
  };

  const createBlock = (chapter: string): MvBlock => {
    const block: MvBlock = {
      chapter: chapter.trim() || DEFAULT_CHAPTER,
      scene: '',
      action: '',
      music: '',
      lineIds: [],
      hasContent: false,
    };
    blocks.push(block);
    chapters.push(block.chapter);
    sceneParts.set(block, []);
    actionParts.set(block, []);
    musicParts.set(block, []);
    currentBlock = block;
    currentField = null;
    attachPendingScene(block);
    return block;
  };

  const ensureBlock = (): MvBlock => currentBlock ?? createBlock(DEFAULT_CHAPTER);

  const addPart = (key: 'scene' | 'action' | 'music', text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const block = ensureBlock();
    const map = key === 'scene' ? sceneParts : key === 'action' ? actionParts : musicParts;
    const arr = map.get(block)!;
    if (!arr.includes(clean)) arr.push(clean);
    block.hasContent = true;
  };

  const addLyricLine = (text: string) => {
    if (!text || METADATA_RE.test(text)) return;
    const clean = text.trim();
    if (!clean) return;
    const block = ensureBlock();
    for (const unit of splitLongLyricLine(clean)) {
      const id = nextId;
      nextId += 1;
      lines.push({ id, text: unit, chapter: block.chapter });
      block.lineIds.push(id);
      block.hasContent = true;
      lyricOut.push(unit);
    }
  };

  const pushLyricSourceLine = (line: string) => {
    const scene = matchSceneHeader(line);
    if (scene !== null) return;
    const tag = classifyTag(line);
    if (tag) return;
    const text = cleanLyricText(line, declaredSingers);
    if (!text) return;
    addLyricLine(text);
  };

  for (const line of normalizedLines) {
    if (!line) continue;
    if (STAGE_DIRECTION_RE.test(line) || WORKFLOW_STAGE_RE.test(line)) {
      if (!productionMode || currentField === 'lyrics') continue;
    }

    // 1. 字段标记（景/人/词/曲）
    const field = parseField(line);
    if (field) {
      productionMode = true;
      ensureBlock();
      currentField = field.key;
      if (field.inline) {
        if (field.key === 'lyrics') {
          const clean = METADATA_RE.test(field.inline) ? null : cleanLyricText(field.inline, declaredSingers);
          if (clean) addLyricLine(clean);
        } else {
          addPart(field.key, field.inline);
        }
      }
      continue;
    }

    // 2. 章节标题（## 第一段 / 第一段）
    const heading = parseHeading(line);
    if (heading) {
      hasHeading = true;
      if (DOC_TITLE_RE.test(heading) || /^《[^》]{1,40}》\s*(?:MV)?\s*$/i.test(heading)) {
        continue;
      }
      const headingScene = matchSceneHeader(heading);
      if (headingScene !== null) {
        ensureBlock();
        addPart('scene', headingScene || heading);
        currentField = null;
        continue;
      }
      createBlock(heading);
      continue;
    }

    // 3. 场次头（场景1：码头 / 第1场：...）
    const sceneHeader = matchSceneHeader(line);
    if (sceneHeader !== null) {
      if (currentBlock) {
        addPart('scene', sceneHeader);
      } else if (sceneHeader) {
        pendingScene.push(sceneHeader);
      }
      currentField = null;
      continue;
    }

    // 3.5 行内结构/独唱合唱标签（如 [合唱] 抬起手…）：标签不进入唱词，余下内容照常识别
    if (!productionMode || currentField === 'lyrics') {
      const inlineTag = splitInlineTag(line);
      if (inlineTag) {
        const { tag: inlineKind, rest } = inlineTag;
        if (productionMode) {
          const block = currentBlock as MvBlock | null;
          if (block) {
            lyricOut.push(inlineKind.text);
            block.hasContent = true;
          }
        } else {
          lyricOut.push(inlineKind.text);
          if (inlineKind.kind === 'major') createBlock(inlineKind.text);
        }
        if (rest && matchSceneHeader(rest) === null && !classifyTag(rest)) {
          const text = cleanLyricText(rest, declaredSingers);
          if (text) addLyricLine(text);
        }
        continue;
      }
    }

    // 4. 结构标签 / 独唱合唱标签
    const tag = classifyTag(line);
    if (tag) {
      if (productionMode) {
        const block = currentBlock as MvBlock | null;
        if (currentField === 'lyrics' && block) {
          lyricOut.push(tag.text);
          block.hasContent = true;
        }
        continue;
      }
      lyricOut.push(tag.text);
      if (tag.kind === 'major') {
        createBlock(tag.text);
      }
      continue;
    }

    // 5. 结构化制作稿：除「词」字段外，其余内容不进入歌词
    if (productionMode) {
      if (currentField === 'lyrics') {
        pushLyricSourceLine(line);
      } else if (currentField === 'scene' || currentField === 'action' || currentField === 'music') {
        addPart(currentField, line);
      }
      // 字段之外的游离文字不自动当作歌词（尤其不能把动作说明当唱词）
      continue;
    }

    // 6. 纯歌词 / 简单多段稿
    pushLyricSourceLine(line);
  }

  for (const block of blocks) {
    const sc = sceneParts.get(block) ?? [];
    const ac = actionParts.get(block) ?? [];
    const mu = musicParts.get(block) ?? [];
    block.scene = sc.join('；');
    block.action = ac.join('\n');
    block.music = mu.join('\n');
  }

  return {
    source: {
      structured: productionMode || hasHeading,
      lyrics: lyricOut.join('\n').trim(),
      lines,
      chapters,
    },
    blocks,
    productionMode,
  };
}

export function readMvSource(raw: string): MvSource {
  return parseMvDraft(raw).source;
}
