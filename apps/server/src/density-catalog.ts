import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DensityCatalogSchema,
  DensityLookupQuerySchema,
  DensityProfileSchema,
  type DensityCatalog,
  type DensityLookupQuery,
  type DensityProfile,
} from '@vmaker/shared';
import { StoreError } from './store.js';

/** 工作台数据目录（mediaRoot / reconstruction home）下的密度选型库文件名。 */
export const DENSITY_DB_NAME = 'density-catalog.sqlite';
export const DENSITY_CATALOG_VERSION = 1;

const SQL_PATH = fileURLToPath(new URL('./density-catalog.sql', import.meta.url));

function schemaSql(): string {
  return readFileSync(SQL_PATH, 'utf8');
}

type OptionRow = { key: string; label: string };

const STYLE_SEED: ReadonlyArray<{ key: string; label: string; guidance: string; factor: number }> = [
  { key: 'cartoon', label: '卡通版', guidance: '轮廓概括、比例夸张、细节明快', factor: 0.5 },
  { key: 'industrial', label: '工业版', guidance: '结构克制、接缝清晰、功能件明确', factor: 1 },
  { key: 'realistic', label: '真人版', guidance: '形体写实、倒角细腻、真实磨损与装配层次', factor: 2 },
];

const MATERIAL_SEED: ReadonlyArray<{
  key: string; label: string; guidance: string;
  roughness: number; metalness: number; clearcoat: number; factor: number;
}> = [
  { key: 'plastic', label: '工程塑料', guidance: '半哑光注塑，均匀壁厚与简洁分模线', roughness: 0.55, metalness: 0, clearcoat: 0.05, factor: 1 },
  { key: 'paint', label: '金属烤漆', guidance: '细腻烤漆涂层，高光反射与金属底面', roughness: 0.2, metalness: 0.65, clearcoat: 0.9, factor: 1.6 },
  { key: 'brushed_metal', label: '拉丝金属', guidance: '定向拉丝纹理，锐利金属高光与倒角', roughness: 0.35, metalness: 0.95, clearcoat: 0, factor: 1.5 },
  { key: 'rubber', label: '橡胶', guidance: '哑光橡胶质感，柔和边缘与防滑纹理', roughness: 0.85, metalness: 0, clearcoat: 0, factor: 0.85 },
  { key: 'ceramic', label: '陶瓷', guidance: '温润釉面陶瓷，细腻反光与圆润边缘', roughness: 0.12, metalness: 0.05, clearcoat: 0.85, factor: 1.45 },
  { key: 'wood', label: '木材', guidance: '自然木纹走向，温润哑光与倒角收边', roughness: 0.7, metalness: 0, clearcoat: 0.15, factor: 1.1 },
];

const FORM_SEED: ReadonlyArray<{ key: string; label: string; guidance: string; factor: number }> = [
  { key: 'rounded', label: '圆角', guidance: '圆角过渡、比例均衡、整体紧凑', factor: 1 },
  { key: 'sheet', label: '薄板', guidance: '薄板加强筋、边缘折弯与分层台阶', factor: 1.2 },
  { key: 'box', label: '方体', guidance: '方正体块、清晰棱线、分件接缝与倒角', factor: 0.95 },
  { key: 'cylinder', label: '圆柱', guidance: '回转对称、轴向分段、均匀圆周细节', factor: 1.05 },
  { key: 'slender', label: '细长', guidance: '细长主梁、分段握持与支撑连接', factor: 1.15 },
  { key: 'compound', label: '复合曲面', guidance: '复合曲面流线、连续过渡与曲面分片', factor: 1.35 },
];

/** 四档基准：工业版 + 工程塑料 + 圆角 = 低 0.5 / 一般 1 / 高 4 / 超高 8。 */
const BASE_RATIOS = { low: 0.5, medium: 1, high: 4, ultra: 8 } as const;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const capRatio = (value: number): number => Math.min(10, Math.max(0.05, round3(value)));

function buildPrompt(
  style: (typeof STYLE_SEED)[number],
  material: (typeof MATERIAL_SEED)[number],
  form: (typeof FORM_SEED)[number],
): string {
  const text = style.label + material.label + form.label + '产品：' + style.guidance + '；' + material.guidance + '；' + form.guidance;
  const chars = Array.from(text);
  return chars.length <= 86 ? text : chars.slice(0, 86).join('');
}

function checkFileSafety(filePath: string): void {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new StoreError('DENSITY_CATALOG_FAILED', '密度选型库文件不能是符号链接。');
  }
  if (!stat.isFile()) {
    throw new StoreError('DENSITY_CATALOG_FAILED', '密度选型库路径不是普通文件。');
  }
}

function openCatalogDb(home: string): DatabaseSync {
  const root = join(home);
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const dbPath = join(root, DENSITY_DB_NAME);
  for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) checkFileSafety(file);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch {
    throw new StoreError('DENSITY_CATALOG_FAILED', '无法打开密度选型库。');
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA journal_mode = WAL');
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(row?.user_version ?? 0);
    if (version > DENSITY_CATALOG_VERSION) {
      throw new StoreError('DENSITY_CATALOG_FAILED', '密度选型库版本高于当前程序支持版本。');
    }
    if (version === 0) migrateFresh(db);
    return db;
  } catch (err) {
    db.close();
    if (err instanceof StoreError) throw err;
    throw new StoreError('DENSITY_CATALOG_FAILED', '初始化密度选型库失败。');
  }
}

function migrateFresh(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(schemaSql());
    const insertStyle = db.prepare('INSERT OR IGNORE INTO density_styles (key, label, guidance, factor) VALUES (?, ?, ?, ?)');
    for (const row of STYLE_SEED) insertStyle.run(row.key, row.label, row.guidance, row.factor);
    const insertMaterial = db.prepare(
      'INSERT OR IGNORE INTO density_materials (key, label, guidance, roughness, metalness, clearcoat, factor) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of MATERIAL_SEED) {
      insertMaterial.run(row.key, row.label, row.guidance, row.roughness, row.metalness, row.clearcoat, row.factor);
    }
    const insertForm = db.prepare('INSERT OR IGNORE INTO density_forms (key, label, guidance, factor) VALUES (?, ?, ?, ?)');
    for (const row of FORM_SEED) insertForm.run(row.key, row.label, row.guidance, row.factor);
    const insertRatio = db.prepare(
      'INSERT OR IGNORE INTO density_form_ratios (style, material, form, low, medium, high, ultra) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertPrompt = db.prepare('INSERT OR IGNORE INTO density_prompts (style, material, form, prompt) VALUES (?, ?, ?, ?)');
    for (const style of STYLE_SEED) {
      for (const material of MATERIAL_SEED) {
        for (const form of FORM_SEED) {
          const factor = style.factor * material.factor * form.factor;
          insertRatio.run(
            style.key,
            material.key,
            form.key,
            capRatio(BASE_RATIOS.low * factor),
            capRatio(BASE_RATIOS.medium * factor),
            capRatio(BASE_RATIOS.high * factor),
            capRatio(BASE_RATIOS.ultra * factor),
          );
          insertPrompt.run(style.key, material.key, form.key, buildPrompt(style, material, form));
        }
      }
    }
    db.exec('PRAGMA user_version = ' + DENSITY_CATALOG_VERSION);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 回滚失败保持原始错误
    }
    throw err;
  }
}

function readOptions(db: DatabaseSync, table: 'density_styles' | 'density_materials' | 'density_forms'): OptionRow[] {
  const rows = db.prepare('SELECT key, label FROM ' + table + ' ORDER BY rowid LIMIT 200').all() as unknown as OptionRow[];
  return rows.map((row) => ({ key: String(row.key), label: String(row.label) }));
}

/** 读取三张可扩展选型表；首次显式查询时创建密度库。 */
export function readDensityCatalog(home: string): DensityCatalog {
  const db = openCatalogDb(home);
  try {
    const catalog = {
      version: DENSITY_CATALOG_VERSION,
      styles: readOptions(db, 'density_styles'),
      materials: readOptions(db, 'density_materials'),
      forms: readOptions(db, 'density_forms'),
    };
    const parsed = DensityCatalogSchema.safeParse(catalog);
    if (!parsed.success) {
      throw new StoreError('DENSITY_CATALOG_FAILED', '密度选型表数据不符合契约。');
    }
    return parsed.data;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('DENSITY_CATALOG_FAILED', '读取密度选型表失败。');
  } finally {
    db.close();
  }
}

/** 查询单一风格-材质-体形组合的四档面素比与提示词快照；未知组合明确报错。 */
export function lookupDensityProfile(home: string, query: unknown): DensityProfile {
  const parsedQuery = DensityLookupQuerySchema.safeParse(query);
  if (!parsedQuery.success) {
    throw new StoreError('BAD_REQUEST', '密度选型查询参数无效，需要风格、材质、体形和精细度。');
  }
  const q: DensityLookupQuery = parsedQuery.data;
  const db = openCatalogDb(home);
  try {
    const row = db.prepare(
      `SELECT s.label AS styleLabel, s.factor AS styleFactor,
              m.label AS materialLabel, m.roughness AS roughness, m.metalness AS metalness, m.clearcoat AS clearcoat, m.factor AS materialFactor,
              f.label AS formLabel, f.factor AS formFactor,
              r.low AS low, r.medium AS medium, r.high AS high, r.ultra AS ultra,
              p.prompt AS prompt
       FROM density_form_ratios r
       JOIN density_styles s ON s.key = r.style
       JOIN density_materials m ON m.key = r.material
       JOIN density_forms f ON f.key = r.form
       JOIN density_prompts p ON p.style = r.style AND p.material = r.material AND p.form = r.form
       WHERE r.style = ? AND r.material = ? AND r.form = ?`,
    ).get(q.style, q.shell, q.form) as Record<string, unknown> | undefined;
    if (!row) {
      throw new StoreError('BAD_REQUEST', '未找到该风格-材质-体形组合的密度配置，请先维护选型组合表。');
    }
    const profile = {
      version: DENSITY_CATALOG_VERSION,
      styleLabel: String(row.styleLabel),
      materialLabel: String(row.materialLabel),
      formLabel: String(row.formLabel),
      roughness: Number(row.roughness),
      metalness: Number(row.metalness),
      clearcoat: Number(row.clearcoat),
      materialFactor: Number(row.materialFactor),
      formFactor: Number(row.formFactor),
      styleFactor: Number(row.styleFactor),
      ratios: {
        low: Number(row.low),
        medium: Number(row.medium),
        high: Number(row.high),
        ultra: Number(row.ultra),
      },
      detail: q.detail,
      prompt: String(row.prompt),
    };
    const parsed = DensityProfileSchema.safeParse(profile);
    if (!parsed.success) {
      throw new StoreError('DENSITY_CATALOG_FAILED', '密度选型组合数据不符合契约。');
    }
    return parsed.data;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('DENSITY_CATALOG_FAILED', '查询密度选型组合失败。');
  } finally {
    db.close();
  }
}
