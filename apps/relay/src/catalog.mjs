#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema, publishItem } from './files.mjs';

export { publishItem };

const USAGE = `Usage (publish a model or scene GLB; both limited to 300 MiB):
  VMAKER_RELAY_HOME=/var/lib/vmaker-relay node apps/relay/src/catalog.mjs publish \\
    --kind model --name "示例模型" --description "手工上架的 3D 模型" \\
    --price-cents 9900 --file ./example.glb

  VMAKER_RELAY_HOME=/var/lib/vmaker-relay node apps/relay/src/catalog.mjs publish \\
    --kind scene --name "示例场景" --description "手工上架的 3D 场景" \\
    --price-cents 19900 --file ./scene.glb

  VMAKER_RELAY_HOME=/var/lib/vmaker-relay node apps/relay/src/catalog.mjs list

Optional flags/env: --db <path> or VMAKER_RELAY_DB overrides the SQLite file
(default: <home>/relay.sqlite, or an existing <home>/relay.db).
`;

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        args[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          args[key] = true;
        } else {
          args[key] = next;
          i += 1;
        }
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function resolveHome(args) {
  const home = args.home || process.env.VMAKER_RELAY_HOME;
  if (typeof home !== 'string' || !home.trim() || !path.isAbsolute(home)) {
    throw fail(400, 'INVALID_CONFIG', 'VMAKER_RELAY_HOME (absolute path) or --home is required');
  }
  return home;
}

function resolveDbPath(home, args, env = process.env) {
  if (typeof args.db === 'string' && args.db.trim()) return path.resolve(args.db);
  if (typeof env.VMAKER_RELAY_DB === 'string' && env.VMAKER_RELAY_DB.trim()) return path.resolve(env.VMAKER_RELAY_DB);
  for (const candidate of ['relay.sqlite', 'relay.db']) {
    const p = path.join(home, candidate);
    if (fs.existsSync(p)) return p;
  }
  return path.join(home, 'relay.sqlite');
}

function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureSchema(db);
  return db;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const command = args._[0];
  if (!command || command === 'help' || args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const home = resolveHome(args);
  const dbPath = resolveDbPath(home, args, env);
  const db = openDb(dbPath);
  try {
    if (command === 'publish') {
      const file = typeof args.file === 'string' ? args.file : undefined;
      const priceRaw = args['price-cents'];
      const priceCents = typeof priceRaw === 'string' && /^[1-9]\d*$/.test(priceRaw.trim()) ? Number(priceRaw.trim()) : priceRaw;
      const item = await publishItem({
        db,
        home,
        kind: args.kind,
        name: args.name,
        description: args.description,
        priceCents,
        file,
      });
      process.stdout.write(JSON.stringify({ ok: true, result: { item } }) + '\n');
      return 0;
    }
    if (command === 'list') {
      const rows = db.prepare(
        'SELECT id, name, kind, price_cents, size, description, created_at FROM catalog_items ORDER BY created_at ASC, id ASC'
      ).all();
      const items = rows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        priceCents: Number(row.price_cents),
        size: Number(row.size),
        description: row.description,
        createdAt: Number(row.created_at),
      }));
      process.stdout.write(JSON.stringify({ ok: true, result: { items } }) + '\n');
      return 0;
    }
    throw fail(400, 'UNKNOWN_COMMAND', `unknown command: ${command}`);
  } finally {
    db.close();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => {
    if (typeof code === 'number' && code !== 0) process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(JSON.stringify({ ok: false, error: { code: err?.code || 'ERROR', message: err?.message || String(err) } }) + '\n');
    process.exitCode = 1;
  });
}
