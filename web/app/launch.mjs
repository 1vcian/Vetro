// How the page starts (M10, zero-choice app): what to boot from the URL, and
// whether this browser can run Vetro. No DOM: unit-tested in
// tests/web/unit.mjs.
//
// The default page (`app/`) asks nothing: it starts the phone at once with
// the defaults (the default image, the light profile, the prebuilt snapshot
// or the user's saved one). `?os=linux` starts the small Linux test system
// instead. `?advanced=1` shows the full setup form (every option, for
// developers and tests) and starts only with `&autostart=1`. The other URL
// parameters (profile=, cpus=, gpu=, cold=, manifest=, kernel=, ...) work in
// both modes.

import { APP_ID } from '../node/catalog.mjs';

/** The Linux demo's kernel command line: no autotest, straight to the shell. */
export const LINUX_DEMO_CMDLINE = 'console=ttyAMA0 vetro.noautotest';

/** The device profile of an embedded phone (ADR 0052) when the URL names none. */
export const EMBED_PROFILE = 'phone-light';

/**
 * The launch plan from the page's query string: `{ advanced, os, autostart,
 * cmdline, embed, app, demo, profile }`. `os` is 'android' unless `os=linux`;
 * `cmdline` is the Linux demo's command line when the page picks it (the
 * plain `?os=linux`), null when the form's or the URL's applies.
 *
 * Embedded phones (ADR 0052): `embed=1` shows only the guest's screen, at its
 * own aspect ratio, filling the page (an iframe on another site); it is
 * ignored with `advanced=1`. `app=<id>` installs that catalog app if needed
 * and opens it once the phone is ready (null if the id is not valid).
 * `demo=1` (Android, ADR 0052 amendment of 2026-12-03) asks for the shared
 * demo phone (`apps/demo/`: the catalog's demo apps installed and running)
 * instead of the plain one, shown at the home screen when no app is named.
 * `profile` is the URL's, or the light phone when embedded with Android.
 */
export function launchPlan(search) {
  const q = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  const advanced = q.get('advanced') === '1';
  const os = q.get('os') === 'linux' ? 'linux' : 'android';
  const embed = !advanced && q.get('embed') === '1';
  const app = os === 'android' && APP_ID.test(q.get('app') ?? '') ? q.get('app') : null;
  return {
    advanced,
    os,
    autostart: !advanced || q.get('autostart') === '1',
    cmdline: !advanced && os === 'linux' && !q.has('cmdline') ? LINUX_DEMO_CMDLINE : null,
    embed,
    app,
    demo: os === 'android' && q.get('demo') === '1',
    profile: q.get('profile') ?? (embed && os === 'android' ? EMBED_PROFILE : null),
  };
}

/** The Web Lock held by the page whose machine uses the site's saved data (OPFS). */
export const MACHINE_LOCK = 'vetro-machine';

/** How long a page waits for the machine lock before saying another page holds it. */
export const MACHINE_LOCK_WAIT_MS = 4000;

/**
 * Takes the site's machine lock for as long as the page lives: true if this
 * page got it, false if another tab or frame of the same site still holds it
 * after `waitMs`. Two machines on the same saved phone open the same files
 * and the second one breaks (OPFS access handles are exclusive), so the
 * second page says so instead (ADR 0052: an embedded phone and the site in
 * two tabs). The wait covers a page that is going away while this one
 * starts (a reload, a tab just closed, an embedding page switching frames):
 * its lock is released a moment later. Without the Web Locks API (old
 * browsers) the page goes ahead.
 */
export function holdMachineLock(locks = globalThis.navigator?.locks, waitMs = MACHINE_LOCK_WAIT_MS) {
  if (!locks?.request) return Promise.resolve(true);
  return new Promise((done) => {
    const opts = waitMs > 0 && typeof AbortSignal?.timeout === 'function'
      ? { signal: AbortSignal.timeout(waitMs) }
      : { ifAvailable: true };
    Promise.resolve(locks.request(MACHINE_LOCK, opts, (lock) => {
      done(Boolean(lock));
      // Held until the page goes away.
      return lock ? new Promise(() => {}) : undefined;
    })).catch((e) => done(e?.name !== 'AbortError' && e?.name !== 'TimeoutError'));
  });
}

/**
 * The smallest module with a SIMD instruction (wasm-feature-detect's probe):
 * `WebAssembly.validate` says whether the engine has fixed-width SIMD, which
 * the JIT's code uses.
 */
export const SIMD_PROBE = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
);

/** Browsers Vetro is tested on: desktop Chromium (Chrome, Edge, Chromium itself). */
const CHROMIUM_BRANDS = ['Google Chrome', 'Microsoft Edge', 'Chromium', 'HeadlessChrome'];

/** Memory the computer should have (GB, as `navigator.deviceMemory` reports it) for each system. */
export const MEMORY_GB = { android: 8, linux: 2 };

/**
 * The smallest module with a tail call (wasm-feature-detect's probe): the
 * JIT's regions chain to each other with `return_call_indirect` (ADR 0049).
 */
export const TAIL_CALL_PROBE = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11);

/** What the page needs to know about the browser, read from `g` (globalThis). */
export function probeBrowser(g = globalThis) {
  const nav = g.navigator ?? {};
  const valid = (probe) => {
    try {
      return typeof g.WebAssembly?.validate === 'function' && g.WebAssembly.validate(probe);
    } catch {
      return false;
    }
  };
  return {
    wasm: typeof g.WebAssembly?.instantiate === 'function',
    simd: valid(SIMD_PROBE),
    tailCall: valid(TAIL_CALL_PROBE),
    worker: typeof g.Worker === 'function',
    bigint: typeof g.BigInt64Array === 'function',
    opfs: typeof nav.storage?.getDirectory === 'function',
    // Chromium only, rounded down to a power of two; undefined elsewhere.
    memoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    // `userAgentData` exists only in secure contexts: elsewhere the UA string says Chromium or not.
    brands: nav.userAgentData?.brands?.map((b) => b.brand) ?? (/\b(HeadlessChrome|Chrome|Chromium|Edg)\/\d/.test(nav.userAgent ?? '') ? ['Chromium'] : null),
    mobile: nav.userAgentData?.mobile ?? /Android|iPhone|iPad|Mobile/.test(nav.userAgent ?? ''),
  };
}

/**
 * The problems of a browser (`probeBrowser`) for the system `os`, as
 * `{ id, fatal, text }`: a fatal one means the machine cannot run here (the
 * page does not start it); the others are warnings shown above the screen
 * while the machine starts anyway.
 */
export function browserIssues(b, os = 'android') {
  const issues = [];
  const fatal = (id, text) => issues.push({ id, fatal: true, text });
  const warn = (id, text) => issues.push({ id, fatal: false, text });
  if (!b.wasm) fatal('wasm', 'This browser has no WebAssembly: Vetro cannot run here.');
  else if (!b.simd) fatal('simd', 'This browser has no WebAssembly SIMD: Vetro cannot run here. Update the browser, or use a recent desktop Chrome or Edge.');
  else if (!b.tailCall) fatal('tailcall', 'This browser has no WebAssembly tail calls: Vetro cannot run here. Update the browser, or use a recent desktop Chrome or Edge.');
  if (!b.worker) fatal('worker', 'This browser has no Web Workers: Vetro cannot run here.');
  if (!b.bigint) fatal('bigint', 'This browser is too old (no BigInt64Array): use a recent desktop Chrome or Edge.');
  if (b.mobile) warn('mobile', 'Phones and tablets are not supported: Vetro needs a desktop computer.');
  else if (!b.brands || !b.brands.some((x) => CHROMIUM_BRANDS.includes(x))) {
    warn('browser', 'Vetro is made for desktop Chrome or Edge: in this browser it may not start or may be very slow.');
  }
  if (!b.opfs) warn('opfs', "This browser has no private storage (OPFS): nothing is saved, and every visit starts over.");
  const need = MEMORY_GB[os] ?? MEMORY_GB.android;
  if (b.memoryGB !== null && b.memoryGB < need) {
    warn('memory', `This computer reports about ${b.memoryGB} GB of memory; ${os === 'linux' ? 'the Linux demo' : 'the phone'} needs at least ${need} GB and may not start.`);
  }
  return issues;
}

/**
 * Why a phone boots from scratch, in plain words, from the worker's
 * `prebuilt` message (`reason`, from findPrebuiltIn) and the graphics it
 * runs with (`gpu`: 'webgl' or not; `why`: the reason WebGL2 is not used, if
 * any). The ready-made phones are made with the browser's WebGL2 graphics
 * (ADR 0047): without them there is none to restore, whatever the server has.
 * When the server has none, `profile` says why: a device profile without
 * ready-made phones (`prebuilt` false: a custom one, or one not published),
 * else this version of Vetro (a new release before its phones are uploaded).
 */
export function coldBootReason({ reason = '', gpu = 'webgl', why = null, profile = null, prebuilt = true } = {}) {
  if (gpu !== 'webgl') {
    return why ? `Ready-made phones need the browser's WebGL2 graphics, which this browser cannot give Vetro (${why})`
      : 'Ready-made phones need the browser\'s WebGL2 graphics, and this page asked for software graphics (gpu=swiftshader)';
  }
  if (/no prebuilt snapshot for this vetro-wasm and image/.test(reason)) {
    if (!prebuilt) return `There is no ready-made phone for the ${profile ? `"${profile}" ` : ''}device profile`;
    return 'There is no ready-made phone for this version of Vetro yet';
  }
  return `The ready-made phone could not be reached (${reason})`;
}

/** Below these, a download's speed says nothing yet (the first chunk, the connection warming up). */
export const ETA_MIN_MS = 3000;
export const ETA_MIN_BYTES = 16 << 20;

/**
 * A download's rate in bytes per second (`loaded` of `total` since
 * `resumedFrom`, `ms` milliseconds in), or null while it is too early to
 * tell: no time estimate is shown from the first half second's bytes.
 */
export function downloadRate({ loaded, resumedFrom = 0, ms }) {
  const got = loaded - resumedFrom;
  if (!(ms >= ETA_MIN_MS) || !(got >= ETA_MIN_BYTES)) return null;
  return (got / ms) * 1000;
}

/**
 * The progress line when the browser cannot run Vetro (`browserIssues` has
 * a fatal issue): the page shows the notice with every issue below it; an
 * embedded phone has no room for it, so the line itself says the first
 * reason (the page adds a link to the troubleshooting guide).
 */
export function blockedLine(issues, embedded) {
  if (!embedded) return 'Vetro cannot run in this browser: see the notice below. Use a recent desktop Chrome or Edge.';
  return issues.find((i) => i.fatal)?.text ?? 'Vetro cannot run in this browser. Use a recent desktop Chrome or Edge.';
}

/**
 * The emulator's module (vetro-wasm) compiled from `url` (ADR 0079): with
 * `WebAssembly.compileStreaming`, which compiles while the bytes arrive and
 * is the only path on which Chrome keeps the compiled code between visits
 * (its WebAssembly code cache, v8.dev/blog/wasm-code-caching: streaming
 * compile of a response from the HTTP cache, a module over 128 kB; a later
 * 304 keeps the code, a 200 with other bytes drops it). A server that does
 * not send `Content-Type: application/wasm` makes compileStreaming throw a
 * TypeError: then the bytes are fetched and compiled as before. `g` is
 * globalThis (tests).
 */
export async function compileWasm(url, g = globalThis) {
  if (typeof g.WebAssembly.compileStreaming === 'function') {
    try {
      return await g.WebAssembly.compileStreaming(g.fetch(url));
    } catch (e) {
      // A CompileError (a broken module) is not cured by fetching it again.
      if (!(e instanceof TypeError)) throw e;
    }
  }
  const r = await g.fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return g.WebAssembly.compile(await r.arrayBuffer());
}

/**
 * Resolves when the page is shown: at once, or when a page prerendered by the
 * landing page (`?early=prerender`, ADR 0079) is activated by the click.
 * Nothing heavy (the machine lock, the Worker, the saved data, the download)
 * starts in a page the visitor may never open. `d` is the document.
 */
export function shown(d = globalThis.document) {
  if (!d?.prerendering) return Promise.resolve();
  return new Promise((ok) => d.addEventListener('prerenderingchange', () => ok(), { once: true }));
}
