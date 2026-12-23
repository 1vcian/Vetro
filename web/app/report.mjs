// The diagnostic report (ADR 0095): what the page can tell about this visit,
// for the visitor to read, then copy or download and paste into an issue.
// The page sends it nowhere: no request is made while it is built, copied or
// downloaded.
//
// What may be in it is decided here and only here: REPORT_FIELDS lists every
// field path (arrays as `[]`, maps of numbers as `*`); `gather` builds the
// fields from the page's state, `buildReport` keeps only the listed paths
// and writes the text. Free text (the page's log lines, the progress line,
// errors) enters only through `logLine` (the page's own line templates,
// LOG_LINES) and `scrub` (no query strings, IP addresses, package names,
// guest paths). Nothing from inside the guest is read: not the screen, the
// console, adb, the apps, the files or the phone's network.
//
// No imports: start.mjs loads this before main.mjs, so the report opens
// even when the app itself failed to load. The DOM part (`installReport`)
// runs only in the page; the rest is pure and unit-tested
// (tests/web/unit.mjs, "diagnostic report").

export const REPORT_FORMAT = 'vetro-report/1';

/** Every field the report may hold. A path not listed here never reaches the text. */
export const REPORT_FIELDS = [
  'format', 'created',
  'page.build', 'page.origin', 'page.path', 'page.mode', 'page.embedded', 'page.appLoaded', 'page.uptimeS',
  'image.version', 'image.olderImage',
  'run.os', 'run.profile', 'run.coresChosen', 'run.cores', 'run.coresOnline', 'run.threadsBuild', 'run.jit',
  'run.gpuAsked', 'run.lazy', 'run.readyMade', 'run.online',
  'browser.userAgent', 'browser.brands[]', 'browser.platform', 'browser.mobile',
  'hardware.threads', 'hardware.memoryGB', 'hardware.gpu',
  'features.crossOriginIsolated', 'features.sharedArrayBuffer', 'features.opfs', 'features.webgl2', 'features.webgpu',
  'features.serviceWorker',
  'support[].id', 'support[].fatal',
  'graphics.mode', 'graphics.why', 'graphics.errorKinds', 'graphics.errors[]', 'graphics.contextLost', 'graphics.stats.*',
  'lifecycle.state', 'lifecycle.reason', 'lifecycle.hidden', 'lifecycle.previous', 'lifecycle.transitions[]',
  'storage.usageMiB', 'storage.quotaMiB', 'storage.persisted', 'storage.saveRefused', 'storage.warning',
  'boot.mode', 'boot.ms', 'boot.readyMade', 'boot.sizeMiB', 'boot.times.*', 'boot.firstFrameMs', 'boot.coldReason',
  'download.state', 'download.sizeMiB', 'download.ms', 'download.retries', 'download.stalls', 'download.resumedFromMiB', 'download.error',
  'saves[].why', 'saves[].background', 'saves[].sizeMiB', 'saves[].saveMs', 'saves[].writeMs', 'saves[].atS',
  'machine.guestSecs', 'machine.mips', 'machine.heapMiB', 'machine.parallelCores', 'machine.timeCores', 'machine.coresOnline',
  'machine.lazy.*', 'machine.diskNetwork.*',
  'jit.*',
  'progress.text', 'progress.kind', 'progress.note',
  'errors[]',
  'log.lines[]', 'log.withheld',
];

/**
 * The page's own log lines that may enter the report (the status line's
 * templates in main.mjs and worker.mjs). A line that matches none is
 * withheld: some lines carry the visitor's data (a dropped file's name, the
 * app being installed), and a new line is out until it is listed here.
 */
export const LOG_LINES = [
  /^loading vetro-wasm$/,
  /^downloading (the kernel|the initramfs|kernel|initrd|initramfs)\b/,
  /^downloading the home-screen snapshot \(/,
  /^downloading the phone's first /,
  /^Downloading [\d.]+ MiB/,
  /^Downloaded and verified/,
  /^Download interrupted/,
  // ADR 0099: a request asked again after it went quiet or broke (sizes and counts only).
  /^Download stalled: /,
  /^resume record slow: /,
  /^download asked again: /,
  /^disk read asked again: /,
  /^disk reads (waiting for the network|resumed)\b/,
  /^the phone resumed: the network is back/,
  /^OPFS not available/,
  /^disk \d+: persistent overlay/,
  /^cores in turns/,
  /^\d+ cores (in parallel|need cross-origin isolation)/,
  /^bringing \d+ of the phone's \d+ cores online$/,
  /^guest cores online: /,
  /^\d+ of the phone's \d+ cores online/,
  /^cores through adb \(vetro-files: /,
  /^periodic save skipped/,
  /^the save waits for the phone/,
  /^the phone is saved before all of it arrived/,
  /^JIT hint not saved/,
  /^snapshots? in the foreground/,
  /^saving the snapshot/,
  /^snapshot (not saved|not used|cache not)/,
  /^no save \(/,
  /^your phone, saved (with|on) /,
  /^Android image: /,
  /^Android images loaded: /,
  /^restoring the snapshot \(/,
  /^restored from the snapshot of /,
  /^the prebuilt snapshot could not be restored/,
  /^deleted the saved data of images no longer published/,
  /^old images' data not deleted/,
  /^(the site's )?prefetch( list)?[: ]/,
  /^no side file for a lazy restore/,
  /^side file not used/,
  /^the phone has fully arrived/,
  /^the rest of the phone could not be downloaded/,
  /^network: (online through|offline)/,
  /^home screen up/,
  /^boot: /,
  /^boot finished/,
  /^running( \(|$)/,
  /^paused$/,
  /^the guest is waiting for input$/,
  /^machine stopped: /,
  /^error( in the Worker)?: /,
  /^accelerated graphics unavailable/,
  /^graphics: GL error /,
  /^waiting for another tab of this site to let go of Vetro$/,
  /^waiting for this site's previous page to let go of the saved phone$/,
  /^There is no device profile /,
  /^saved data deleted/,
  /^deletion failed/,
  /^recording (finished|\(keyframe)/,
  /^replay (identical|differs|from instruction|stopped|in progress)/,
  /^(There is no ready-made phone|Ready-made phones need|The ready-made phone could not be reached)/,
  // The progress line (what the visitor reads at the top of the page).
  /^Starting (Vetro|the phone|Linux)/,
  /^Not started yet: Vetro needs a desktop computer\.$/,
  /^Downloading the phone/,
  /^Downloaded\. Starting the phone/,
  /^Almost ready/,
  /^Ready(: the shell is in the console)?$/,
  /^Something went wrong: /,
  /^Vetro stopped/,
  /^The download stopped/,
  /^This page cannot hold more/,
  /^Vetro is open in another tab or window of this site/,
  /^Vetro cannot run in this browser/,
  /^The app catalog could not be loaded/,
  /^Saved data deleted/,
  /^The saved data could not be deleted/,
  /^Choose the options, then Start\.$/,
];

const MAX_TEXT = 300;

/**
 * Free text made safe to show: URLs without query or fragment, no IP
 * addresses, no Android package names, no guest paths, no home folders,
 * at most MAX_TEXT characters.
 */
export function scrub(text) {
  let s = String(text ?? '');
  // URLs: kept to scheme, host (no IP) and path, set aside while the rest is reduced.
  const urls = [];
  s = s.replace(/\b(?:https?|wss?|blob|file):\/\/[^\s"'<>()]+/gi, (u) => {
    let out;
    try {
      const p = new URL(u.replace(/^blob:/i, ''));
      out = `${p.protocol}//${ipHost(p.hostname) ? '[ip]' + (p.port ? `:${p.port}` : '') : p.host}${p.pathname}`;
    } catch {
      out = u.split(/[?#]/)[0];
    }
    urls.push(out);
    return `\u0000${urls.length - 1}\u0000`;
  });
  s = s
    // A query string left outside a URL (`?cpus=4`, `page?x=1`).
    .replace(/\?[^\s"'<>()]*=[^\s"'<>()]*/g, '?…')
    // IPv4, then IPv6 (four groups or more, or with `::`).
    .replace(/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g, '[ip]')
    // (No lookbehind: Safari before 16.4 cannot parse it; the character before is matched and kept.)
    .replace(/(^|[^\w:])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}(?![\w:])/gi, '$1[ip]')
    .replace(/(^|[^\w:])((?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?)(?![\w:])/gi, (m, pre, ip) => (ip === '::' ? m : `${pre}[ip]`))
    // Inside the guest.
    .replace(/\/(?:data|sdcard|storage|mnt\/sdcard)\/[^\s"'<>(),]*/g, '[guest path]')
    // Java/Android package names (com.example.app, three parts or more).
    .replace(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}\b/g, '[package]')
    // The visitor's own folders.
    .replace(/(?:\/Users|\/home)\/[^\s/"'<>]+/g, '[home]')
    .replace(/[A-Z]:\\Users\\[^\s\\"'<>]+/gi, '[home]');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => urls[Number(i)]);
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
}

/** True if `host` is an IP address that is not the loopback. */
function ipHost(host) {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === '127.0.0.1' || h === '::1') return false;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
}

/** A page log line for the report (`12.3 text`), or null when it is not one of LOG_LINES. */
export function logLine(entry) {
  const m = /^(\d+(?:\.\d+)?) (.*)$/s.exec(String(entry ?? ''));
  const [t, text] = m ? [m[1], m[2]] : ['', String(entry ?? '')];
  const first = text.split('\n')[0];
  if (!LOG_LINES.some((re) => re.test(first))) return null;
  return t ? `${t} ${scrub(first)}` : scrub(first);
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
const round = (x, d = 0) => (num(x) === undefined ? undefined : Number(x.toFixed(d)));
const mib = (x) => (num(x) === undefined ? undefined : Number((x / 2 ** 20).toFixed(1)));
const bool = (x) => (typeof x === 'boolean' ? x : undefined);
const text = (x, max = MAX_TEXT) => (typeof x === 'string' && x ? scrub(x).slice(0, max) : undefined);
/** A short identifier (an id, a state, a mode): letters, digits and a few signs, or nothing. */
const ident = (x) => (typeof x === 'string' && /^[\w.+:/ -]{1,120}$/.test(x) ? x : undefined);
/** A map of plain counters: names that look like names, finite numbers only. */
function numbers(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(o)) if (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) && num(v) !== undefined) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}
const list = (a) => (Array.isArray(a) ? a : []);

/** The page's origin for the report: an IP address as a host is not shown (the loopback is). */
function pageOrigin(origin) {
  try {
    const u = new URL(origin);
    return ipHost(u.hostname) ? `${u.protocol}//[ip]${u.port ? `:${u.port}` : ''}` : u.origin;
  } catch {
    return undefined;
  }
}

/**
 * The report's fields from what the page knows (`input`, see `collect`):
 * `state` (window.vetroState), `android` (window.vetroAndroid.state()),
 * `env` (the browser's facts), `storage` (navigator.storage.estimate()),
 * `errors` (the page's uncaught errors), `now` (a Date). Every path it
 * writes must be in REPORT_FIELDS (unit test); `buildReport` drops the rest.
 */
export function gather(input = {}) {
  const s = input.state ?? null;
  const st = s ?? {};
  const env = input.env ?? {};
  const run = st.run ?? {};
  const stats = st.stats ?? {};
  const boot = st.boot ?? {};
  const gpu = st.gpu ?? {};
  const lc = st.lifecycle ?? {};
  const pre = input.android?.prebuilt ?? {};
  const kinds = list(gpu.errors?.kinds);
  const errors = [
    ...list(input.errors),
    ...(st.stopped?.reason ? [`machine stopped: ${st.stopped.reason}`] : lc.state === 'stopped' && lc.reason ? [`machine stopped: ${lc.reason}`] : []),
  ].slice(-10).map((e) => text(String(e))).filter(Boolean);
  const log = list(st.statusLog);
  const lines = log.map(logLine);
  const progressKind = ident(st.progressKind) ?? ident(env.progressKind);
  const progressText = typeof st.progress === 'string' ? logLine(st.progress) ?? '[withheld: not one of the page\'s known lines]' : undefined;
  return {
    format: REPORT_FORMAT,
    created: (input.now ?? new Date()).toISOString(),
    page: {
      build: ident(env.build) ?? 'unknown',
      origin: pageOrigin(env.origin),
      path: typeof env.path === 'string' ? text(env.path.split(/[?#]/)[0], 200) : undefined,
      mode: ident(env.mode),
      embedded: bool(env.embedded),
      appLoaded: !!s,
      uptimeS: round(num(env.uptimeMs) / 1000, 1),
    },
    image: { version: ident(run.image), olderImage: ident(st.olderImage) },
    run: {
      os: ident(run.os), profile: ident(run.profile), coresChosen: num(run.coresChosen), cores: num(run.cores),
      coresOnline: num(run.coresOnline), threadsBuild: bool(run.threadsBuild), jit: bool(run.jit), gpuAsked: ident(run.gpu),
      lazy: bool(run.lazy), readyMade: bool(run.readyMade), online: bool(run.online),
    },
    browser: {
      userAgent: typeof env.userAgent === 'string' ? env.userAgent.slice(0, MAX_TEXT) : undefined,
      brands: list(env.brands).map(ident).filter(Boolean),
      platform: ident(env.platform),
      mobile: bool(env.mobile),
    },
    hardware: { threads: num(env.threads), memoryGB: num(env.memoryGB), gpu: text(env.gpu, 200) },
    features: {
      crossOriginIsolated: bool(env.crossOriginIsolated), sharedArrayBuffer: bool(env.sharedArrayBuffer), opfs: bool(env.opfs),
      webgl2: bool(env.webgl2), webgpu: bool(env.webgpu), serviceWorker: bool(env.serviceWorker),
    },
    support: list(st.support).map((i) => ({ id: ident(i?.id), fatal: bool(i?.fatal) })),
    graphics: {
      mode: ident(gpu.mode), why: text(gpu.why), errorKinds: gpu.errors ? kinds.length : undefined,
      errors: kinds.map((k) => (typeof k?.error === 'string' && /^[A-Za-z_ ]{1,40}$/.test(k.error) ? k.error : undefined)).filter(Boolean),
      contextLost: gpu.errors ? !!gpu.errors.contextLost : undefined,
      stats: numbers(gpu.stats),
    },
    lifecycle: {
      state: ident(lc.state), reason: text(lc.reason), hidden: bool(lc.hidden), previous: ident(lc.previous),
      transitions: list(lc.log).slice(-20).map((x) => `${(num(x?.t) / 1000).toFixed(1)} s ${ident(x?.from) ?? '?'} -> ${ident(x?.to) ?? '?'}${x?.why ? ` (${text(String(x.why), 120)})` : ''}`),
    },
    storage: {
      usageMiB: mib(input.storage?.usage), quotaMiB: mib(input.storage?.quota), persisted: bool(st.storage?.persisted),
      saveRefused: s ? !!st.saveRefused : undefined, warning: s ? !!st.storageWarning : undefined,
    },
    boot: {
      mode: ident(boot.mode), ms: round(boot.ms), readyMade: bool(boot.prebuilt), sizeMiB: mib(boot.size), times: numbers(boot.times),
      firstFrameMs: round(st.firstFrame), coldReason: text(st.coldBootReason),
    },
    download: {
      state: ident(pre.state), sizeMiB: mib(pre.size ?? pre.total), ms: round(pre.ms), retries: num(pre.retries), stalls: num(pre.stalls),
      resumedFromMiB: mib(pre.resumedFrom), error: text(pre.error),
    },
    saves: list(st.snapshots).slice(-10).map((x) => ({
      why: ident(x?.why), background: bool(x?.background), sizeMiB: mib(x?.size), saveMs: round(x?.saveMs), writeMs: round(x?.writeMs), atS: round(num(x?.at) / 1000, 1),
    })),
    machine: {
      guestSecs: round(stats.guestSecs, 1), mips: round(stats.mips, 1), heapMiB: mib(st.memory), parallelCores: num(stats.parallelCores),
      timeCores: num(stats.timeCores), coresOnline: num(stats.coresOnline?.online) ?? (typeof stats.coresOnline?.online === 'string' ? ident(stats.coresOnline.online) : undefined),
      lazy: numbers(stats.lazy),
      diskNetwork: numbers(stats.diskNetwork),
    },
    jit: numbers(stats.jit),
    progress: { text: progressText, kind: progressKind, note: typeof st.progressNote === 'string' ? text(st.progressNote) : undefined },
    errors,
    log: { lines: lines.filter(Boolean).slice(-60), withheld: lines.filter((l) => !l).length },
  };
}

/** The leaf paths of `fields`, as REPORT_FIELDS writes them (arrays `[]`). */
export function leafPaths(fields, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(fields)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const x of v) {
        if (x && typeof x === 'object') out.push(...leafPaths(x, `${p}[]`));
        else out.push(`${p}[]`);
      }
    } else if (v && typeof v === 'object') out.push(...leafPaths(v, p));
    else out.push(p);
  }
  return [...new Set(out)];
}

/** True if `path` is allowed by REPORT_FIELDS (a `*` entry allows any one name there). */
export function allowed(path) {
  return REPORT_FIELDS.some((f) => f === path || (f.endsWith('.*') && path.startsWith(f.slice(0, -1)) && !path.slice(f.length - 1).includes('.')));
}

/** `fields` with only the allowed paths, and nothing undefined. */
function restrict(v, prefix = '') {
  if (Array.isArray(v)) {
    return v.map((x) => (x && typeof x === 'object' ? restrict(x, `${prefix}[]`) : allowed(`${prefix}[]`) ? x : undefined)).filter((x) => x !== undefined);
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (x === undefined) continue;
    if (Array.isArray(x) || (x && typeof x === 'object')) {
      const r = restrict(x, p);
      if (Array.isArray(r) ? r.length : Object.keys(r).length) out[k] = r;
    } else if (allowed(p)) out[k] = x;
  }
  return out;
}

/** The report as plain text, one `name: value` per line, by section. */
export function reportText(fields) {
  const head = [`Vetro diagnostic report (${fields.format})`, `created: ${fields.created}`,
    'Made in your browser and sent nowhere. Nothing from inside the phone is in it.'];
  const out = [head.join('\n')];
  const flat = (v, p, lines) => {
    if (Array.isArray(v)) {
      for (const x of v) {
        if (x && typeof x === 'object') lines.push(`${p}: ${Object.entries(x).map(([k, y]) => `${k}=${y}`).join(', ')}`);
        else lines.push(`${p}: ${x}`);
      }
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) flat(x, p ? `${p}.${k}` : k, lines);
    } else lines.push(`${p}: ${v}`);
  };
  for (const [section, v] of Object.entries(fields)) {
    if (section === 'format' || section === 'created') continue;
    const lines = [];
    if (section === 'log') {
      lines.push(`withheld: ${v.withheld ?? 0} (lines that are not one of the page's known lines)`);
      for (const l of v.lines ?? []) lines.push(l);
    } else if (section === 'errors') {
      for (const e of v) lines.push(e);
    } else flat(v, Array.isArray(v) ? section : '', lines);
    out.push(`[${section}]\n${lines.length ? lines.join('\n') : '(none)'}`);
  }
  return `${out.join('\n\n')}\n`;
}

/** The report: `{ fields, text }`, only REPORT_FIELDS in either. */
export function buildReport(input) {
  const fields = restrict(gather(input));
  for (const k of ['errors']) fields[k] ??= [];
  fields.log ??= { lines: [], withheld: 0 };
  return { fields, text: reportText(fields) };
}

// ---- In the page ---------------------------------------------------------------

/** The page's uncaught errors, newest last (at most 20). */
const pageErrors = [];

/** The browser's facts and the page's state, read now. No request is made. */
export async function collect(g = globalThis) {
  const nav = g.navigator ?? {};
  const doc = g.document;
  const env = {
    build: doc?.querySelector('meta[name="vetro-build"]')?.content ?? null,
    origin: g.location?.origin, path: g.location?.pathname,
    mode: doc?.body?.dataset.mode ?? null,
    embedded: doc?.documentElement.classList.contains('embed') ?? false,
    progressKind: doc?.getElementById('progress-line')?.dataset.kind || null,
    uptimeMs: g.performance?.now(),
    userAgent: nav.userAgent,
    brands: nav.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`) ?? [],
    platform: nav.userAgentData?.platform ?? nav.platform,
    mobile: nav.userAgentData?.mobile,
    threads: nav.hardwareConcurrency, memoryGB: nav.deviceMemory,
    crossOriginIsolated: g.crossOriginIsolated === true,
    sharedArrayBuffer: typeof g.SharedArrayBuffer === 'function',
    opfs: typeof nav.storage?.getDirectory === 'function',
    webgpu: !!nav.gpu,
    serviceWorker: !!nav.serviceWorker?.controller,
    ...webgl(doc),
  };
  let storage = null;
  try {
    const e = await nav.storage?.estimate();
    if (e) storage = { usage: e.usage, quota: e.quota };
  } catch {
    // no estimate in this browser
  }
  let android = null;
  try {
    android = g.vetroAndroid?.state() ?? null;
  } catch {
    // the app is not there
  }
  return { state: g.vetroState ?? null, android, env, storage, errors: pageErrors.slice(), now: new Date() };
}

/** WebGL2 on the page and the GPU's name, from a context released at once. */
function webgl(doc) {
  try {
    const gl = doc.createElement('canvas').getContext('webgl2');
    if (!gl) return { webgl2: false };
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return { webgl2: true, gpu: typeof gpu === 'string' ? gpu : null };
  } catch {
    return { webgl2: false };
  }
}

/**
 * The page's part: the uncaught errors recorded from now on, the buttons
 * (`#report-open` in the footer, `#report-error` on the progress line while
 * it is an error) and the dialog that shows the report, then copies or
 * downloads it. `window.vetroReport` for the tests.
 */
export function installReport(g = globalThis) {
  const doc = g.document;
  const record = (t) => {
    pageErrors.push(t);
    if (pageErrors.length > 20) pageErrors.shift();
  };
  g.addEventListener('error', (e) => record(`${e.message ?? 'error'}${e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : ''}`));
  g.addEventListener('unhandledrejection', (e) => record(`unhandled: ${e.reason?.message ?? e.reason}`));
  const $ = (id) => doc.getElementById(id);
  const dialog = $('report');
  if (!dialog) return;
  const area = $('report-text');
  const said = $('report-said');
  let current = null;
  const say = (t) => {
    said.textContent = t;
  };
  const open = async () => {
    current = buildReport(await collect(g));
    area.value = current.text;
    say('');
    if (!dialog.open) dialog.showModal();
    area.scrollTop = 0;
    g.vetroReport.last = current;
  };
  const footer = $('report-open');
  footer?.addEventListener('click', open);
  if (footer) footer.hidden = false;
  $('report-error')?.addEventListener('click', open);
  $('report-close').addEventListener('click', () => dialog.close());
  $('report-copy').addEventListener('click', async () => {
    try {
      await g.navigator.clipboard.writeText(area.value);
      say('Copied.');
    } catch {
      // No clipboard permission: the text selected, for the visitor's own copy.
      area.focus();
      area.select();
      say(doc.execCommand?.('copy') ? 'Copied.' : 'Select the text and copy it with the keyboard.');
    }
  });
  $('report-download').addEventListener('click', () => {
    const name = `vetro-report-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    const url = URL.createObjectURL(new Blob([area.value], { type: 'text/plain' }));
    const a = Object.assign(doc.createElement('a'), { href: url, download: name });
    doc.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    say(`Saved as ${name}.`);
  });
  // The progress line's own button, while the line is an error.
  const line = $('progress-line');
  const errorButton = $('report-error');
  if (line && errorButton) {
    const sync = () => {
      errorButton.hidden = line.dataset.kind !== 'error';
    };
    new g.MutationObserver(sync).observe(line, { attributes: true, attributeFilter: ['data-kind'] });
    sync();
  }
  g.vetroReport = { open, build: async () => buildReport(await collect(g)), last: null };
}
