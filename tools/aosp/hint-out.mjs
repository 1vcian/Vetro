#!/usr/bin/env node
// Reads a JIT hint (ADR 0063, 0064) the page saved in a Chrome profile's OPFS
// (vetro-snapshots/NAME, e.g. <key>.jit or <key>-demo.jit) after a session,
// e.g. live-path.mjs's: the hint a visitor's browser would keep.
//
//   node tools/aosp/hint-out.mjs PROFILE_DIR PAGE_URL NAME OUT
//
// PAGE_URL only gives the origin: a page of that origin that is not the app
// is opened (the phone is not started again).
import { writeFileSync } from 'node:fs';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const [profile, url, name, out] = process.argv.slice(2);
if (!out) throw new Error('usage: hint-out.mjs PROFILE_DIR PAGE_URL NAME OUT');
const { proc, cdp } = await launch(findChrome(), profile, {});
try {
  const { page } = await openPage(cdp, new URL('/hint-out-blank', url).href);
  const r = await page.eval(`(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
    const names = []; for await (const [n] of d.entries()) names.push(n);
    const f = await (await d.getFileHandle(${JSON.stringify(name)})).getFile();
    const b = new Uint8Array(await f.arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
    return { names, data: btoa(s) };
  })()`);
  const bytes = Buffer.from(r.data, 'base64');
  if (!bytes.length) throw new Error(`${name} is empty`);
  writeFileSync(out, bytes);
  console.log(`OPFS: ${r.names.join(', ')}; ${name}: ${bytes.length} bytes`);
} finally {
  await closeChrome(proc, cdp);
}
