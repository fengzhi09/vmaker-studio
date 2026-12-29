import assert from 'node:assert/strict';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DensityCatalogSchema, DensityProfileSchema } from '@vmaker/shared';
import {
  DENSITY_DB_NAME,
  lookupDensityProfile,
  readDensityCatalog,
} from './density-catalog.js';

async function makeHome(t: test.TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'vmaker-density-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('密度选型库：惰性创建、三张可扩展表、全组合与四档基准', async (t) => {
  const home = await makeHome(t);
  const dbPath = join(home, DENSITY_DB_NAME);
  assert.equal(existsSync(dbPath), false, '未查询前不创建密度库');
  const catalog = readDensityCatalog(home);
  assert.equal(DensityCatalogSchema.safeParse(catalog).success, true);
  assert.equal(catalog.version, 1);
  assert.ok(catalog.styles.length >= 3);
  assert.ok(catalog.materials.length >= 6);
  assert.ok(catalog.forms.length >= 6);
  assert.deepEqual(catalog.styles.map((s) => s.key), ['cartoon', 'industrial', 'realistic']);
  for (const key of ['plastic', 'paint', 'brushed_metal', 'rubber', 'ceramic', 'wood']) {
    assert.ok(catalog.materials.some((m) => m.key === key), key);
  }
  for (const key of ['rounded', 'sheet', 'box', 'cylinder', 'slender', 'compound']) {
    assert.ok(catalog.forms.some((f) => f.key === key), key);
  }
  assert.equal(existsSync(dbPath), true);

  const base = lookupDensityProfile(home, { style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'high' });
  assert.equal(DensityProfileSchema.safeParse(base).success, true);
  assert.deepEqual(base.ratios, { low: 0.5, medium: 1, high: 4, ultra: 8 });
  assert.equal(base.detail, 'high');
  assert.ok(Array.from(base.prompt).length <= 86);

  const prompts = new Set<string>();
  const total = catalog.styles.length * catalog.materials.length * catalog.forms.length;
  assert.equal(total, 108);
  for (const s of catalog.styles) {
    for (const m of catalog.materials) {
      for (const f of catalog.forms) {
        const p = lookupDensityProfile(home, { style: s.key, shell: m.key, form: f.key, detail: 'ultra' });
        assert.equal(p.styleLabel, s.label);
        assert.equal(p.materialLabel, m.label);
        assert.equal(p.formLabel, f.label);
        assert.ok(p.ratios.low <= p.ratios.medium && p.ratios.medium <= p.ratios.high && p.ratios.high <= p.ratios.ultra);
        assert.ok(p.ratios.ultra <= 10, '封顶 10');
        assert.ok(Array.from(p.prompt).length <= 86);
        prompts.add(p.prompt);
      }
    }
  }
  assert.equal(prompts.size, total, '每个组合提示词真正不同');

  const db = new DatabaseSync(dbPath);
  try {
    const count = db.prepare('SELECT COUNT(*) AS n FROM density_form_ratios').get() as { n: number };
    const pcount = db.prepare('SELECT COUNT(*) AS n FROM density_prompts').get() as { n: number };
    assert.equal(count.n, total);
    assert.equal(pcount.n, total);
    const plan = db.prepare(
      'EXPLAIN QUERY PLAN SELECT r.low FROM density_form_ratios r JOIN density_styles s ON s.key = r.style JOIN density_materials m ON m.key = r.material JOIN density_forms f ON f.key = r.form JOIN density_prompts p ON p.style = r.style AND p.material = r.material AND p.form = r.form WHERE r.style = ? AND r.material = ? AND r.form = ?',
    ).all('industrial', 'plastic', 'rounded') as Array<{ detail: string }>;
    assert.ok(plan.some((row) => /USING (PRIMARY KEY|INDEX|COVERING INDEX)/i.test(row.detail)), JSON.stringify(plan));
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(journal.journal_mode.toLowerCase(), 'wal');
    const strict = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='density_styles'").get() as { sql: string };
    assert.match(strict.sql, /STRICT/);
  } finally {
    db.close();
  }
});

test('密度选型库：未知组合明确报错、扩展选型与独立组合表、重开不覆盖', async (t) => {
  const home = await makeHome(t);
  const dbPath = join(home, DENSITY_DB_NAME);
  readDensityCatalog(home);

  assert.throws(
    () => lookupDensityProfile(home, { style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'bad' }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
  assert.throws(
    () => lookupDensityProfile(home, { style: 'unknown', shell: 'plastic', form: 'rounded', detail: 'high' }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
  assert.throws(
    () => lookupDensityProfile(home, { style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'high', profile: {} }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE density_prompts SET prompt = ? WHERE style = ? AND material = ? AND form = ?')
      .run('自定义保留提示词', 'industrial', 'plastic', 'rounded');
    db.prepare('UPDATE density_form_ratios SET low = 0.42, ultra = 9.5 WHERE style = ? AND material = ? AND form = ?')
      .run('industrial', 'plastic', 'rounded');
    db.prepare('INSERT INTO density_styles (key, label, guidance, factor) VALUES (?, ?, ?, ?)')
      .run('clay', '黏土版', '手作黏土肌理与柔和压痕', 1.2);
    db.prepare('INSERT INTO density_materials (key, label, guidance, roughness, metalness, clearcoat, factor) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('carbon', '碳纤维', '编织碳纹与清漆高光', 0.25, 0.1, 0.7, 1.3);
    db.prepare('INSERT INTO density_forms (key, label, guidance, factor) VALUES (?, ?, ?, ?)')
      .run('faceted', '多面体', '切面转折与硬朗块面', 1.25);
    db.prepare('INSERT INTO density_form_ratios (style, material, form, low, medium, high, ultra) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('clay', 'carbon', 'faceted', 1.1, 2.2, 5.5, 9.9);
    db.prepare('INSERT INTO density_prompts (style, material, form, prompt) VALUES (?, ?, ?, ?)')
      .run('clay', 'carbon', 'faceted', '黏土版碳纤维多面体产品设计稿');
  } finally {
    db.close();
  }

  const customCatalog = readDensityCatalog(home);
  assert.ok(customCatalog.styles.some((s) => s.key === 'clay'));
  assert.ok(customCatalog.materials.some((m) => m.key === 'carbon'));
  assert.ok(customCatalog.forms.some((f) => f.key === 'faceted'));
  const custom = lookupDensityProfile(home, { style: 'clay', shell: 'carbon', form: 'faceted', detail: 'ultra' });
  assert.deepEqual(custom.ratios, { low: 1.1, medium: 2.2, high: 5.5, ultra: 9.9 });
  assert.equal(custom.prompt, '黏土版碳纤维多面体产品设计稿');
  assert.equal(custom.styleFactor, 1.2);

  const kept = lookupDensityProfile(home, { style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'low' });
  assert.equal(kept.prompt, '自定义保留提示词');
  assert.equal(kept.ratios.low, 0.42);
  assert.equal(kept.ratios.ultra, 9.5);

  const missingCombo = lookupDensityProfile;
  assert.throws(
    () => missingCombo(home, { style: 'clay', shell: 'plastic', form: 'rounded', detail: 'low' }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
});

test('密度选型库：拒绝符号链接文件', async (t) => {
  const home = await makeHome(t);
  const target = join(home, 'real.sqlite');
  await writeFile(target, '');
  symlinkSync(target, join(home, DENSITY_DB_NAME));
  assert.throws(
    () => readDensityCatalog(home),
    (err: unknown) => (err as { code?: string }).code === 'DENSITY_CATALOG_FAILED',
  );
});
