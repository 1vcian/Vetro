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
import { DEFAULT_PROFILE } from '../node/profiles.mjs';

/** The Linux demo's kernel command line: no autotest, straight to the shell. */
export const LINUX_DEMO_CMDLINE = 'console=ttyAMA0 vetro.noautotest';

/** The device profile of an embedded phone (ADR 0052) when the URL names none. */
export const EMBED_PROFILE = 'phone-light';

/**
 * Resolves the `?form=tablet|phone` shorthand into a device profile id.
 * `phone` selects the vertical `phone-light` profile; `tablet` selects the
 * app's landscape default (`tablet-light` since image 160cb2d). Returns null
 * for unknown values.
 */
export function formProfile(form, defaultProfile = DEFAULT_PROFILE) {
  if (form === 'phone') return EMBED_PROFILE;
  if (form === 'tablet') return defaultProfile;
  return null;
}

/**
 * Builds the relative query string (`?…` or `./`) for the Tablet / Phone
 * switcher in the main app, preserving other URL options while clearing
 * redundant `profile=` / `form=` when switching back to `defaultProfile`.
 */
export function formSwitchHref(search, targetProfile, defaultProfile = DEFAULT_PROFILE) {
  const q = new URLSearchParams(search instanceof URLSearchParams ? search : (search ?? ''));
  q.delete('form');
  if (!targetProfile || targetProfile === defaultProfile) q.delete('profile');
  else q.set('profile', targetProfile);
  const s = q.toString();
  return s ? `?${s}` : './';
}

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
  const form = os === 'android' ? formProfile(q.get('form')) : null;
  return {
    advanced,
    os,
    autostart: !advanced || q.get('autostart') === '1',
    cmdline: !advanced && os === 'linux' && !q.has('cmdline') ? LINUX_DEMO_CMDLINE : null,
    embed,
    app,
    demo: os === 'android' && q.get('demo') === '1',
    profile: q.get('profile') ?? form ?? (embed && os === 'android' ? EMBED_PROFILE : null),
  };
}

/** The Web Lock held by the page whose machine uses the site's saved data (OPFS). */
export const MACHINE_LOCK = 'vetro-machine';

/** How long a page waits for the machine lock before saying that another page holds it. */
export const MACHINE_LOCK_WAIT_MS = 4000;

/**
 * What the page says while it waits for the machine lock past
 * MACHINE_LOCK_WAIT_MS: true whether the other page stays open or is only
 * going away, and the page starts by itself either way (web/app/report.mjs
 * knows both lines).
 */
export const MACHINE_WAIT_TEXT = 'Vetro is open in another tab or window of this site, or still closing there. This page starts by itself once that one is closed.';
export const MACHINE_WAIT_STATUS = 'waiting for another tab of this site to let go of Vetro';

/** How often a waiting page asks, on the machine channel, for the lock to be let go. */
export const MACHINE_NUDGE_MS = 2000;

/** The holder's channel, kept so that its listener lives as long as the page. */
let machineChannel = null;

const broadcastChannel = (name) => (typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null);

/**
 * Takes the site's machine lock for as long as the page lives; resolves
 * true once this page holds it, however long that takes. Two machines on
 * the same saved phone open the same files and the second one breaks (OPFS
 * access handles are exclusive), so a page starts its machine only once it
 * holds the lock (ADR 0052: an embedded phone and the site in two tabs).
 *
 * The holder may be a page that is going away, another tab that stays
 * open, or a page the visitor left for another one, which Chrome keeps in
 * its back/forward cache with its lock held for as long as it stays there
 * (ADR 0091, amendment of 2026-12-19: measured, more than 300 s). This page
 * cannot tell them apart, so it waits for the lock without a limit, and
 * while it waits it posts on a BroadcastChannel of the same name every
 * MACHINE_NUDGE_MS; the holder listens on it, and a page in the
 * back/forward cache that receives a message is evicted (the lock comes
 * free within a few hundred milliseconds), while an open page ignores it.
 * After `waitMs` without the lock, `onWaiting()` is called once (the page
 * says why it has not started); the promise resolves when the other page
 * lets go. Without the Web Locks API (old browsers), or when the browser
 * refuses the request, the page goes ahead at once. `channel(name)`: a
 * BroadcastChannel or null (tests give a fake).
 */
export function holdMachineLock(locks = globalThis.navigator?.locks, waitMs = MACHINE_LOCK_WAIT_MS, onWaiting = null, channel = broadcastChannel) {
  if (!locks?.request) return Promise.resolve(true);
  return new Promise((done) => {
    let got = false;
    let ask = null;
    try {
      ask = channel?.(MACHINE_LOCK) ?? null;
    } catch {}
    const nudge = () => {
      try {
        ask?.postMessage({ type: 'vetro:machine-wanted' });
      } catch {}
    };
    const stop = () => {
      got = true;
      clearTimeout(timer);
      clearInterval(nudger);
      try {
        ask?.close();
      } catch {}
    };
    const timer = onWaiting ? setTimeout(() => { if (!got) onWaiting(); }, Math.max(0, waitMs)) : null;
    const nudger = ask ? setInterval(nudge, MACHINE_NUDGE_MS) : null;
    Promise.resolve().then(() => locks.request(MACHINE_LOCK, () => {
      stop();
      // The holder listens: a message evicts it from the back/forward cache.
      try {
        machineChannel = channel?.(MACHINE_LOCK) ?? null;
        if (machineChannel) machineChannel.onmessage = () => {};
      } catch {}
      done(true);
      // Held until the page goes away.
      return new Promise(() => {});
    })).catch(() => {
      stop();
      done(true);
    });
    // Asked at once too: a holder in the back/forward cache lets go before the page has to say anything.
    nudge();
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
/**
 * Guest cores for `auto`, the default (ADR 0042, amended 2026-12-03 and
 * 2026-12-06): a guest core needs a host thread of its own, and the page,
 * the graphics and the browser need about two more. So 4 cores from 8 host
 * threads (measured: two threads to spare, cold boot 2.1x sooner than one
 * core on the build VM), 2 from 6 or 7 (the same margin; reasoned, not
 * measured), 1 below 6: on 4-thread hosts 2 cores were slower than 1 at
 * every step of the user path (GitHub's runners, 2026-12-06). `?cpus=N`
 * overrides it. web/app/isolation.js isolates the page for `auto` exactly
 * where this gives more than one core. With Android every count restores
 * the same ready-made phone (ADR 0074).
 */
export function autoCpus(logical = globalThis.navigator?.hardwareConcurrency ?? 1) {
  if (logical >= 8) return 4;
  if (logical >= 6) return 2;
  return 1;
}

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
  const ua = nav.userAgent ?? '';
  // An iPad's Safari says "Macintosh" by default (desktop-class browsing): a
  // Mac has no touch screen, an iPad has. Android tablets report
  // `userAgentData.mobile === false` while still carrying "Android" in the UA.
  const ipad = /Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1;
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
    brands: nav.userAgentData?.brands?.map((b) => b.brand) ?? (/\b(HeadlessChrome|Chrome|Chromium|Edg)\/\d/.test(ua) ? ['Chromium'] : null),
    // Firefox (Gecko), which ADR 0101 measured at Chrome's speed in every
    // phase. Firefox on iOS is WebKit ("FxiOS"), not Gecko, and is mobile anyway.
    firefox: /\bGecko\/\d+ Firefox\/\d/.test(ua),
    mobile: nav.userAgentData?.mobile === true || /Android|iPhone|iPad|Mobile/.test(ua) || ipad,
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
  // Desktop Chrome, Edge (Chromium) and Firefox are tested (ADR 0101 and its
  // amendment of 2026-12-20); any other desktop browser (Safari among them)
  // is warned, never stopped.
  if (b.mobile) warn('mobile', 'Phones and tablets are not supported: Vetro needs a desktop computer.');
  else if (!b.firefox && (!b.brands || !b.brands.some((x) => CHROMIUM_BRANDS.includes(x)))) {
    warn('browser', 'Vetro is made for desktop Chrome and Edge, and also runs in Firefox. If it does not start or is very slow in this browser, you can try Vetro Connect on your computer.');
  }
  if (!b.opfs) warn('opfs', "This browser has no private storage (OPFS): nothing is saved, and every visit starts over.");
  const need = MEMORY_GB[os] ?? MEMORY_GB.android;
  if (b.memoryGB !== null && b.memoryGB < need) {
    warn('memory', `This computer reports about ${b.memoryGB} GB of memory; ${os === 'linux' ? 'the Linux demo' : 'the phone'} needs at least ${need} GB and may not start.`);
  }
  return issues;
}

/** The demo video, for a visitor whose device cannot run the phone (the landing page's, ADR 0108). */
export const DEMO_VIDEO = 'https://www.youtube.com/watch?v=N92bBW48z6g';

/** The progress line while the page waits for that visitor (web/app/report.mjs knows it). */
export const CONFIRM_LINE = 'Not started yet: Vetro needs a desktop computer.';

/**
 * True if the page must ask before it starts, and so before it downloads
 * the phone (about 0.7 GB): on a phone or tablet (`probeBrowser`'s
 * `mobile`: the device, never the window's or the frame's size, so an
 * embedded phone in a narrow frame on a desktop starts at once), when the
 * page would start Android by itself. `confirmed=1` says the embedding page
 * asked already (Vetro Live's own warning). The Linux demo is small.
 */
export function mustConfirm(b, plan, search) {
  const q = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  return b.mobile && plan.autostart && plan.os === 'android' && q.get('confirmed') !== '1';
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
