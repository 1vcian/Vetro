#!/usr/bin/env node
// Removes an entry from the app catalog (M6, ADR 0033): reads catalog/v1.json,
// takes the entry out (removeEntry in web/node/catalog.mjs: the other entries
// unchanged and in order), validates the result with the parser the page
// uses (parseCatalog), prints what changes and uploads only catalog/v1.json.
// The entry's APK and icon stay on R2 (immutable keys; pages that still hold
// the old catalog can finish an install): the tool lists them and deletes
// nothing.
//
//   node tools/catalog/remove.mjs <id> [--dry-run] [--from URL|FILE] [--out DIR]
//
// --dry-run   no credentials, no upload: reads the public catalog (CATALOG_URL,
//             or --from) and writes DIR/v1.old.json and DIR/v1.json
//             (DIR: --out, default target/catalog/remove).
// Without --dry-run the catalog is read from R2 itself (--from is refused),
// written to DIR the same way, then uploaded as catalog/v1.json (no-cache).
//
// R2 credentials: ~/.config/vetro/r2.env (VETRO_R2_ENV to point elsewhere),
// read only when uploading and never printed. Needs the aws CLI.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CATALOG_URL, parseCatalog, removeEntry, sizeText } from '../../web/node/catalog.mjs';
import { currentCatalog, die, log, putCatalog, r2 } from './r2.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean', default: false },
    from: { type: 'string' },
    out: { type: 'string' },
  },
});

const [id] = positionals;
if (!id || positionals.length !== 1) die('usage: node tools/catalog/remove.mjs <id> [--dry-run] [--from URL|FILE] [--out DIR]');
if (opt.from && !opt['dry-run']) die('--from only with --dry-run: the upload starts from the catalog on R2');

const R = opt['dry-run'] ? null : r2();
let old;
let base;
if (R) {
  old = currentCatalog(R, { missing: 'die' });
  base = `${R.publicUrl}/catalog/v1.json`;
} else if (opt.from && !/^https?:\/\//.test(opt.from)) {
  old = JSON.parse(readFileSync(opt.from, 'utf8'));
  base = 'https://example.invalid/catalog/v1.json';
} else {
  base = opt.from ?? CATALOG_URL;
  const r = await fetch(base, { cache: 'no-cache', headers: { 'User-Agent': 'vetro-catalog' } });
  if (!r.ok) die(`${base}: status ${r.status}`);
  old = await r.json();
}

let result;
try {
  result = removeEntry(old, id);
} catch (e) {
  die(e.message);
}
const { catalog, removed, orphans } = result;
const before = parseCatalog(old, base);
const after = parseCatalog(catalog, base);
if (after.problems.length) die(`the new catalog has problems: ${after.problems.join('; ')}`);
if (after.apps.length !== before.apps.length - 1 || after.apps.some((a) => a.id === id)) die(`the new catalog has ${after.apps.length} app(s), expected ${before.apps.length - 1} without ${id}`);

const out = resolve(opt.out ?? join(root, 'target/catalog/remove'));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'v1.old.json'), `${JSON.stringify(old, null, 2)}\n`);
const file = join(out, 'v1.json');
writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);

log(`catalog: ${base}`);
log(`- removed: ${removed.id} (${removed.name} ${removed.version}, ${removed.package}, ${removed.license})`);
log(`  kept:    ${after.apps.map((a) => `${a.id}${a.advanced ? ' (advanced)' : ''}`).join(', ')}`);
log(`  updated: ${old.updated ?? 'none'} -> ${catalog.updated}`);
log(`  apps:    ${before.apps.length} -> ${after.apps.length}; other entries byte-identical: ${JSON.stringify(old.apps.filter((a) => a?.id !== id)) === JSON.stringify(catalog.apps)}`);
for (const o of orphans) {
  const key = `catalog/${o}`;
  const size = o === removed.apk ? ` (${sizeText(removed.size)}, ${removed.size} bytes)` : '';
  log(`  left on R2, no longer named by the catalog: ${key}${size}`);
}
log(`written: ${join(out, 'v1.old.json')} and ${file}`);
if (!R) {
  log('dry run: nothing uploaded');
  process.exit(0);
}
putCatalog(R, file);
log(`${R.publicUrl}/catalog/v1.json`);
