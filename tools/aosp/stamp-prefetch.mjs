#!/usr/bin/env node
// Says in a prebuilt snapshot's info file whether a prefetch list is
// published with it (`"prefetch": true|false`, ADR 0044, `infoPrefetch` in
// web/node/prebuilt.mjs), without touching the snapshot: every other field
// stays as it was, in its order, and the file keeps the makers' layout.
//
//   node tools/aosp/stamp-prefetch.mjs true|false DIR/<key>.json [...]
//
// `false` for a phone published without a list (the page then does not ask
// for <key>.blocks.json); `true` once tools/aosp/upload-prefetch.sh has
// published one, then upload the info file again (upload-snapshot.sh with
// VETRO_REPLACE=1, which checks the snapshot is the same). Prints each
// file's new size and SHA-256.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { withPrefetch } from '../../web/node/prebuilt.mjs';

const [value, ...files] = process.argv.slice(2);
if (!['true', 'false'].includes(value) || !files.length) {
  console.error('usage: stamp-prefetch.mjs true|false DIR/<key>.json [...]');
  process.exit(2);
}
for (const file of files) {
  const info = withPrefetch(JSON.parse(readFileSync(file, 'utf8')), value === 'true');
  const text = `${JSON.stringify(info, null, 1)}\n`;
  writeFileSync(file, text);
  console.log(`${file} ${Buffer.byteLength(text)} ${createHash('sha256').update(text).digest('hex')}`);
}
