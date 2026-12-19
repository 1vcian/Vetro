#!/usr/bin/env node
// A returning visitor keeps the phone they saved on an older image after the
// default image moves on (ADR 0087), in Chrome with real phones:
//   1. a Chrome profile starts the OLD image (`manifest=OLD`), restores its
//      ready-made phone, leaves a mark in it (a setting through adb) and
//      saves it;
//   2. the same profile opens the NEW image as the default would be, with
//      the old one offered (`manifest=NEW&olderimage=OLD`): the page must
//      resume the saved phone of the old image (its key, the mark still
//      there, vetroState.olderImage), and show the note once;
//   3. once more: the same phone, no note;
//   4. a fresh profile with the same address gets the NEW image's phone.
// Without the rule step 2 downloads the new image's ready-made phone.
//
//   VETRO_OLD_MANIFEST=URL VETRO_NEW_MANIFEST=URL node tests/web/browser-older-image.mjs
//
// Heavy (phones in Chrome): it needs two published images, each with a
// ready-made phone for the profile; until a second image is published after
// 160cb2d (the only one in ANDROID_VERSIONS since 2026-12-08) it cannot run
// anywhere. Then: VETRO_OLD_MANIFEST = 160cb2d's, VETRO_NEW_MANIFEST = the
// new one's, VETRO_APP_URL = the app (.github/workflows/phone-tests.yml
// serves it on port 8080; its manifest= is replaced here).
// SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { DEFAULT_PROFILE } from '../../web/node/profiles.mjs';

const OLD = process.env.VETRO_OLD_MANIFEST;
const NEW = process.env.VETRO_NEW_MANIFEST;
// The app's default profile (tablet-light since ADR 0089): both images need a ready-made phone
// for it (light, the earlier default, has none on image 160cb2d).
const PROFILE = process.env.VETRO_OLDER_PROFILE ?? DEFAULT_PROFILE;
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const version = (u) => new URL('.', u).pathname.split('/').at(-2);

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (!OLD || !NEW || !process.env.VETRO_APP_URL) throw new Fail('VETRO_OLD_MANIFEST, VETRO_NEW_MANIFEST and VETRO_APP_URL (tools/remote/with-app.sh) are needed');
  const app = new URL(process.env.VETRO_APP_URL);
  const address = (params) => {
    const u = new URL(app);
    u.searchParams.delete('manifest');
    for (const [k, v] of Object.entries({ cpus: '1', profile: PROFILE, ...params })) u.searchParams.set(k, v);
    return u.href;
  };
  /** One visit in Chrome profile `dir`: `body(page helpers)`, then Chrome closed. */
  const visit = async (dir, url, body) => {
    const { proc, cdp } = await launch(chrome, dir, { webgl: true });
    try {
      const { page } = await openPage(cdp, url);
      const ev = (e) => page.eval(e);
      const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
      const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
      const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
      await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
      const state = await ev('({ key: window.vetroState.snapshotKey?.key ?? null, saved: window.vetroState.savedPhone ?? null, older: window.vetroState.olderImage ?? null, note: window.vetroState.progressNote ?? null, prebuilt: window.vetroState.prebuilt ?? null })');
      log(`${boot.mode}: ${JSON.stringify(state)}`);
      return await body({ ev, until, sh, boot, state });
    } finally {
      await closeChrome(proc, cdp);
    }
  };
  const save = async ({ ev, until }) => {
    const n = await ev('(window.vetroState.snapshots ?? []).length');
    await ev("document.getElementById('save').click()");
    await until('the snapshot saved', `window.vetroState.snapshots.length > ${n}`, 10 * 60_000);
  };
  const mark = `older-image-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), 'vetro-chrome-older-'));

  const oldKey = await visit(dir, address({ manifest: OLD }), async (p) => {
    check(p.boot.mode === 'snapshot', `1: the old image's phone restored (${p.boot.mode})`);
    await p.sh(`settings put global vetro_older_mark ${mark}`);
    await save(p);
    return p.state.key;
  });
  await visit(dir, address({ manifest: NEW, olderimage: OLD }), async (p) => {
    check(p.boot.mode === 'snapshot', `2: restored (${p.boot.mode})`);
    check(p.state.older === version(OLD), `2: the phone of the old image (${p.state.older})`);
    check(p.state.key === oldKey, `2: under its key (${p.state.key} = ${oldKey})`);
    check((await p.sh('settings get global vetro_older_mark')).trim() === mark, '2: the visitor\'s phone, with its mark');
    check(/older system/.test(p.state.note ?? ''), `2: the note says a newer system is available (${p.state.note})`);
  });
  await visit(dir, address({ manifest: NEW, olderimage: OLD }), async (p) => {
    check(p.state.older === version(OLD) && p.state.key === oldKey, '3: the same phone again');
    check(!/older system/.test(p.state.note ?? ''), '3: the note is not shown again');
  });
  await visit(mkdtempSync(join(tmpdir(), 'vetro-chrome-older-new-')), address({ manifest: NEW, olderimage: OLD }), async (p) => {
    check(p.state.older === null, '4: a new visitor: no older phone');
    check(p.state.key !== oldKey, '4: the new image\'s phone');
    check(p.boot.mode === 'snapshot', `4: its ready-made phone (${p.boot.mode})`);
  });
});
