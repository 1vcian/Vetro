#!/usr/bin/env node
// The app's code as the landing page prefetches it when the visitor shows
// the intent to start it (web/app/early.js, ADR 0079): every module of the
// page and of its Workers (static imports followed from the entry points),
// its style, its classic scripts and the default device
// profile, plus the two builds of the emulator's module (early.js picks the
// one the app will load) and the phone bucket's origin. Paths relative to
// the site's root.
//
//   node tools/pages/early-files.mjs <site> [--write <site>/app/early-files.json]

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Entry points: the page's module, the one it imports when it starts, and the Workers' scripts. */
export const EARLY_ENTRIES = ['app/start.mjs', 'app/main.mjs', 'app/worker.mjs', 'app/core-worker.mjs', 'app/save-worker.mjs'];

/**
 * What the page loads besides modules: its head's style and classic scripts,
 * and the default device profiles (the site's, an embedded phone's). The
 * page itself is the link's own address, which early.js adds.
 */
export const EARLY_STATIC = ['app/app.css', 'app/isolation.js', 'app/coi-serviceworker.js', 'app/profiles/light.json', 'app/profiles/phone-light.json'];

/** The emulator's module: the plain build, and the threads build of an isolated page (ADR 0042). */
export const EARLY_WASM = { plain: 'wasm/vetro_wasm.wasm', threads: 'wasm/vetro_wasm_threads.wasm' };

/** Relative static imports of a module's source (`import ... from './x.mjs'`, `import './x.mjs'`, `export ... from`). */
export function staticImports(src) {
  const out = [];
  const re = /(?:^|[\s;}])(?:import|export)\s*(?:[\w*{}\s,$]+?\s*from\s*)?['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const m of src.matchAll(re)) out.push(m[1]);
  return out;
}

/** The site's files (relative paths) reachable from the entry points, in `root` (web/ or the built site). */
export async function earlyFiles(root) {
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    const path = join(root, rel);
    if (!existsSync(path)) throw new Error(`${rel}: not in ${root}`);
    seen.add(rel);
    for (const spec of staticImports(readFileSync(path, 'utf8'))) walk(posix.normalize(posix.join(posix.dirname(rel), spec)));
  };
  for (const e of EARLY_ENTRIES) walk(e);
  // The phone's bucket (the default image's manifest): a connection opened early.
  const { DEFAULT_MANIFEST } = await import(pathToFileURL(resolve(root, 'node/android.mjs')).href);
  return { files: [...EARLY_STATIC, ...[...seen].sort()], wasm: EARLY_WASM, bucket: new URL(DEFAULT_MANIFEST).origin };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = process.argv[2];
  if (!site) throw new Error('usage: early-files.mjs <site> [--write file]');
  const list = await earlyFiles(site);
  const i = process.argv.indexOf('--write');
  if (i > 0) {
    writeFileSync(process.argv[i + 1], `${JSON.stringify(list, null, 1)}\n`);
    console.log(`${relative(process.cwd(), process.argv[i + 1])}: ${list.files.length} files and the module`);
  } else console.log(JSON.stringify(list, null, 1));
}
