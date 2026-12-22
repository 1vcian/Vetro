#!/usr/bin/env node
// One browser's row of the capability table (ADR 0101): the app in Firefox
// (WebDriver BiDi), Safari (safaridriver) or Chrome (DevTools protocol, the
// baseline), driven by tests/web/webdriver.mjs, measured, not read from
// documentation. Phases, in order (`--phases` picks some):
//
//   caps     the page served with COOP/COEP (tools/web-serve.mjs): its own
//            support check (`vetroState.support`, the notice's text) and the
//            platform features the app uses, probed in the page and in a
//            Worker: cross-origin isolation, SharedArrayBuffer, a shared 4 GiB
//            wasm memory, the page's SIMD and tail-call probes, both real
//            vetro-wasm builds compiled by the engine, Atomics.wait in a
//            Worker, OPFS with a sync access handle written and read back,
//            WebGL2 on an OffscreenCanvas in a Worker (the accelerated
//            graphics, ADR 0047), the clipboard and file APIs of ADR 0097
//            and 0098, and the rest listed in PROBE;
//   sw       the page without the headers, as GitHub Pages serves it (ADR
//            0042): does coi-serviceworker make it cross-origin isolated
//            when two cores are asked for (the live site's path to cores)?
//   saver    the saver Worker (ADR 0046) started 30 times by a Worker that
//            makes garbage meanwhile, as the machine's Worker does: it is
//            ready every time, never collected while it starts (ADR 0111);
//   linux    the Linux demo, one core: the kernel boots in the page, the
//            console answers `echo VETRO-$((6*7))`; time to the prompt;
//   smp      the same with two cores in the isolated page (the threads build,
//            a core in a Worker of its own): both online, in parallel;
//   phone    the ready-made Android phone of the default profile, from the
//            bucket (the app on 127.0.0.1:8080, which the bucket's CORS
//            allows): restored from the snapshot, adb answers, the launcher
//            is the focused window; a screenshot. Times of each step.
//
// Every phase is a result, pass or fail with its reason: the row is written
// to <out>/<browser>.json (and screenshots next to it), and a summary is
// printed. Exit 1 if a phase asked for failed: in another browser a failure
// is a finding, and the job shows it.
//
//   node tests/web/browser-matrix.mjs --browser firefox|safari|chrome [--phases caps,sw,saver,linux,smp,phone] [--repeat N] [--out DIR]
//
// Needs both wasm builds and target/guest-kernel (caps, linux, smp, sw); the
// phone needs a ready-made phone for this vetro-wasm on the default image
// (tools/aosp/prebuilt-key.mjs --require). Without the browser: SKIP, exit
// 0 (1 with VETRO_REQUIRE_BROWSER=1).

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { Fail, root, run } from './lib.mjs';
import { installedVersion, launchBrowser } from './webdriver.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const BROWSER = opt('--browser', 'firefox');
const PHASES = opt('--phases', 'caps,sw,saver,linux,smp,phone').split(',');
/** `--repeat N`: the linux and smp phases N times each (`smp`, `smp-2`, ...), for a failure's rate. */
const REPEAT = Math.max(1, Number(opt('--repeat', '1')));
const OUT = opt('--out', join(root, 'target/browser-matrix'));
/**
 * Results known to differ from Chrome (ADR 0101's findings): such a phase
 * failing is expected and keeps the run green; the same phase passing
 * fails the run, so the table is updated when a browser changes.
 */
const EXPECTED_FAILURES = {
  // Safari has no COEP `credentialless`: coi-serviceworker's responses do
  // not isolate the page (browser-run/browsers-1, Safari 27.2), so the live
  // site runs one core there. Isolated by the server's headers it runs two.
  // On the runners (Apple M1 (Virtual), macOS 15.8.3 and 26.7.3, Safari
  // 27.2) a GPU-backed 2D canvas has no backing store: toBlob gives null,
  // getImageData throws InvalidStateError, drawImage(ImageBitmap) a
  // TypeError; a CPU-backed one (willReadFrequently) works. The phone runs
  // to its home screen (adb, the launcher in front) but the page's screen
  // stays black (browser-run/browsers-3..8). Unknown on a real Mac.
  safari: { sw: 'no COEP credentialless', phone: "the runner's Safari draws no GPU-backed 2D canvas" },
};
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const LINUX = new URLSearchParams({ os: 'linux', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });

/** The features the app uses, probed in the page (an expression; JSON result). */
const PROBE = `(async () => {
  const r = {};
  const err = (e) => String(e?.message ?? e).slice(0, 300);
  r.userAgent = navigator.userAgent;
  r.secureContext = isSecureContext;
  r.crossOriginIsolated = globalThis.crossOriginIsolated;
  r.sharedArrayBuffer = typeof SharedArrayBuffer === 'function';
  try { new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true }); r.sharedWasmMemory4GiB = true; } catch (e) { r.sharedWasmMemory4GiB = err(e); }
  const { SIMD_PROBE, TAIL_CALL_PROBE } = await import('./launch.mjs');
  r.wasmSimd = WebAssembly.validate(SIMD_PROBE);
  r.wasmTailCall = WebAssembly.validate(TAIL_CALL_PROBE);
  for (const [k, u] of [['wasmBuild', '../wasm/vetro_wasm.wasm'], ['wasmThreadsBuild', '../wasm/vetro_wasm_threads.wasm']]) {
    try { await WebAssembly.compile(await (await fetch(u)).arrayBuffer()); r[k] = true; } catch (e) { r[k] = err(e); }
  }
  r.atomicsWaitAsync = typeof Atomics.waitAsync === 'function';
  r.opfs = typeof navigator.storage?.getDirectory === 'function';
  r.storagePersist = typeof navigator.storage?.persist === 'function';
  try { const q = await navigator.storage.estimate(); r.storageQuotaGiB = Math.round(q.quota / 2 ** 27) / 8; } catch (e) { r.storageQuotaGiB = err(e); }
  r.serviceWorker = typeof navigator.serviceWorker?.register === 'function';
  r.webLocks = typeof navigator.locks?.request === 'function';
  r.broadcastChannel = typeof BroadcastChannel === 'function';
  r.offscreenCanvas = typeof OffscreenCanvas === 'function';
  r.compressionStream = typeof CompressionStream === 'function';
  r.decompressionStream = typeof DecompressionStream === 'function';
  r.audioWorklet = typeof AudioWorkletNode === 'function';
  r.webgpu = typeof navigator.gpu?.requestAdapter === 'function';
  try { const gl = document.createElement('canvas').getContext('webgl2'); r.pageWebgl2 = !!gl; } catch (e) { r.pageWebgl2 = err(e); }
  r.clipboardReadText = typeof navigator.clipboard?.readText === 'function';
  r.clipboardWriteText = typeof navigator.clipboard?.writeText === 'function';
  r.clipboardWrite = typeof navigator.clipboard?.write === 'function';
  r.clipboardItem = typeof ClipboardItem === 'function';
  try { new ClipboardItem({ 'text/plain': Promise.resolve(new Blob(['x'], { type: 'text/plain' })) }); r.clipboardItemPromise = true; } catch (e) { r.clipboardItemPromise = err(e); }
  r.showSaveFilePicker = typeof showSaveFilePicker === 'function';
  // ADR 0097's export without a picker: a Blob of a header and the OPFS file itself.
  try {
    const d = await navigator.storage.getDirectory();
    const f = await d.getFileHandle('vetro-matrix-blob', { create: true });
    // createWritable (where there is one) fills it; else it stays empty.
    r.createWritable = typeof f.createWritable === 'function';
    if (r.createWritable) {
      const w = await f.createWritable();
      await w.write(new Uint8Array([7, 8, 9]));
      await w.close();
    }
    const b = new Blob([new Uint8Array([1]), await f.getFile()]);
    const got = new Uint8Array(await b.arrayBuffer());
    r.opfsFileInBlob = r.createWritable ? got.length === 4 && got[3] === 9 : got.length === 1;
    await d.removeEntry('vetro-matrix-blob');
  } catch (e) { r.opfsFileInBlob = err(e); }
  r.anchorDownload = 'download' in HTMLAnchorElement.prototype;
  r.fileStream = typeof File.prototype.stream === 'function';
  try { new DataTransfer().items.add(new File(['x'], 'x.txt')); r.dataTransferConstructor = true; } catch (e) { r.dataTransferConstructor = err(e); }
  r.pointerCapture = typeof Element.prototype.setPointerCapture === 'function';
  r.fullscreen = typeof Element.prototype.requestFullscreen === 'function';
  r.dialogElement = typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function';
  r.hardwareConcurrency = navigator.hardwareConcurrency ?? null;
  r.deviceMemory = navigator.deviceMemory ?? null;
  r.userAgentData = navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand + ' ' + b.version) : null;
  // In a Worker, as the app's machine and save workers run: OPFS with a sync
  // access handle, WebGL2 on an OffscreenCanvas, Atomics.wait.
  const src = \`onmessage = async () => {
    const r = {};
    const err = (e) => String(e?.message ?? e).slice(0, 300);
    try {
      const d = await navigator.storage.getDirectory();
      const f = await d.getFileHandle('vetro-matrix-probe', { create: true });
      r.syncAccessHandle = typeof f.createSyncAccessHandle === 'function';
      if (r.syncAccessHandle) {
        const h = await f.createSyncAccessHandle();
        h.write(new Uint8Array([1, 2, 3]), { at: 0 });
        h.flush();
        const b = new Uint8Array(3);
        h.read(b, { at: 0 });
        r.syncAccessHandleReadBack = h.getSize() === 3 && b[2] === 3;
        h.close();
      }
      await d.removeEntry('vetro-matrix-probe');
    } catch (e) { r.syncAccessHandleError = err(e); }
    try {
      const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
      r.workerWebgl2 = !!gl;
      if (gl) {
        const x = gl.getExtension('WEBGL_debug_renderer_info');
        r.workerWebgl2Renderer = x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        r.workerWebgl2MaxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      }
    } catch (e) { r.workerWebgl2 = err(e); }
    try {
      r.workerAtomicsWait = typeof SharedArrayBuffer === 'function' ? Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1) : 'no SharedArrayBuffer';
    } catch (e) { r.workerAtomicsWait = err(e); }
    postMessage(r);
  };\`;
  // The accelerated path's hand-over (web/app/gl.mjs, worker.mjs, display.mjs):
  // WebGL2 on an OffscreenCanvas in a Worker, transferToImageBitmap, the
  // ImageBitmap posted to the page and drawn on a 2D canvas (alpha: false),
  // read back. With the executor's context attributes and with the defaults;
  // and the page's 2D canvas itself as a drawImage source (a control).
  const glSrc = \`onmessage = (e) => {
    try {
      const c = new OffscreenCanvas(64, 64);
      const gl = c.getContext('webgl2', e.data.app ? { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' } : {});
      gl.clearColor(0, 1, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const b = c.transferToImageBitmap();
      postMessage({ b, w: b.width, h: b.height }, [b]);
    } catch (x) { postMessage({ error: String(x.message ?? x) }); }
  };\`;
  const read = (src, opts = { alpha: false }) => {
    const t = document.createElement('canvas');
    t.width = 64; t.height = 64;
    const x = t.getContext('2d', opts);
    x.drawImage(src, 0, 0);
    return Array.from(x.getImageData(32, 32, 1, 1).data.slice(0, 3)).join(',');
  };
  // The last: the bitmap drawn on a CPU-backed 2D canvas (willReadFrequently).
  for (const [app, key, opts] of [[true, 'glBitmapToPage', undefined], [false, 'glBitmapToPageDefaults', undefined], [true, 'glBitmapToCpuCanvas', { alpha: false, willReadFrequently: true }]]) {
    const gw = new Worker(URL.createObjectURL(new Blob([glSrc], { type: 'text/javascript' })));
    r[key] = await new Promise((ok) => {
      gw.onmessage = (e) => {
        if (e.data.error) return ok(e.data.error);
        try { ok(\`\${e.data.w}x\${e.data.h} drawn: \${read(e.data.b, opts)}\`); } catch (x) { ok(\`\${e.data.w}x\${e.data.h} \${x.name}: \${x.message}\`); }
      };
      gw.onerror = (e) => ok(\`worker error: \${e.message}\`);
      setTimeout(() => ok('no answer in 20 s'), 20_000);
      gw.postMessage({ app });
    });
    gw.terminate();
  }
  // A 2D canvas step by step: which operation fails, if one does.
  for (const [key, opts] of [['canvas2dOpaqueSteps', { alpha: false }], ['canvas2dSteps', {}], ['canvas2dCpuSteps', { willReadFrequently: true }]]) {
    const steps = [];
    try {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 64;
      const x = c.getContext('2d', opts);
      steps.push(x ? 'context' : 'no context');
      x.fillStyle = '#00ff00';
      x.fillRect(0, 0, 64, 64);
      steps.push('fill');
      const blob = await new Promise((ok) => c.toBlob(ok));
      steps.push(\`toBlob \${blob ? blob.size : 'null'}\`);
      steps.push(\`own pixel \${Array.from(x.getImageData(32, 32, 1, 1).data.slice(0, 3)).join(',')}\`);
      const t = document.createElement('canvas');
      t.width = 64; t.height = 64;
      const y = t.getContext('2d', opts);
      y.drawImage(c, 0, 0);
      steps.push('drawImage(canvas)');
      steps.push(\`copied pixel \${Array.from(y.getImageData(32, 32, 1, 1).data.slice(0, 3)).join(',')}\`);
      const bm = await createImageBitmap(c);
      y.drawImage(bm, 0, 0);
      steps.push(\`drawImage(createImageBitmap) \${bm.width}x\${bm.height}\`);
      steps.push(\`toDataURL \${c.toDataURL().length} chars\`);
    } catch (x) { steps.push(\`\${x.name}: \${x.message}\`); }
    r[key] = steps.join('; ');
  }
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  const got = await new Promise((ok) => {
    w.onmessage = (e) => ok(e.data);
    w.onerror = (e) => ok({ workerError: err(e.message ?? e) });
    setTimeout(() => ok({ workerError: 'no answer in 30 s' }), 30_000);
    w.postMessage(0);
  });
  w.terminate();
  return { ...r, ...got };
})()`;

/**
 * In a Worker of the page: the saver Worker started `rounds` times with the
 * app's own `startSaver` while this Worker allocates, so its collector runs
 * in the time between `new Worker` and `ready`. The rounds' ends: 'ready',
 * 'null' (refused), 'collected' (seen by a FinalizationRegistry) or 'silent'.
 */
const SAVER = (rounds) => `(async () => {
  const at = (p) => new URL(p, location.href).href;
  const src = \`
    import { startSaver } from \${JSON.stringify(at('../node/background-save.mjs'))};
    const module = await WebAssembly.compile(await (await fetch(\${JSON.stringify(at('../wasm/vetro_wasm_threads.wasm'))})).arrayBuffer());
    const gone = new Set();
    const registry = new FinalizationRegistry((k) => gone.add(k));
    const ch = new MessageChannel();
    let turn = null;
    ch.port1.onmessage = () => turn();
    const yieldNow = () => new Promise((ok) => { turn = ok; ch.port2.postMessage(0); });
    const ends = {};
    const messages = [];
    for (let k = 0; k < ${rounds}; k++) {
      class Seen extends Worker { constructor(...a) { super(...a); registry.register(this, k); } }
      let end = null;
      let worker = null;
      startSaver(\${JSON.stringify(at('./save-worker.mjs'))}, { module, dir: 'vetro-matrix-saver', Worker: Seen,
        onReply: (m) => messages.push(JSON.stringify(m).slice(0, 200)), onFail: (t) => messages.push(t) }).then((w) => { worker = w; end = w ? 'ready' : 'null'; });
      const t0 = performance.now();
      while (!end) {
        for (let i = 0; i < 4; i++) new ArrayBuffer(8 << 20);
        await yieldNow();
        if (gone.has(k)) end = 'collected';
        else if (performance.now() - t0 > 10_000) end = 'silent';
      }
      worker?.terminate();
      ends[end] = (ends[end] ?? 0) + 1;
    }
    postMessage({ ends, messages: messages.slice(0, 5) });
  \`;
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
  try {
    return await new Promise((ok) => {
      w.onmessage = (e) => ok(e.data);
      w.onerror = (e) => ok({ error: String(e.message ?? 'the Worker did not load') });
    });
  } finally { w.terminate(); }
})()`;

/** The support notice as the visitor reads it, and the page's own issues. */
const SUPPORT = `(() => {
  const box = document.getElementById('unsupported');
  return {
    issues: (window.vetroState?.support ?? []).map((i) => ({ id: i.id, fatal: i.fatal })),
    shown: !box.hidden,
    title: box.hidden ? null : document.getElementById('unsupported-title').textContent,
    text: box.hidden ? [] : [...document.querySelectorAll('#unsupported-list li')].map((l) => l.textContent),
  };
})()`;

/** What the page drew on its screen canvas: frame counts and a coarse look at its pixels. */
const SCREEN = `(() => {
  const c = document.getElementById('screen');
  const s = window.vetroState ?? {};
  const r = { w: c.width, h: c.height, frames: s.perf?.frames ?? 0, glFrames: s.gpu?.frames ?? 0, firstFrameMs: s.firstFrame ?? null,
    gpuErrors: s.gpu?.errors?.kinds ? s.gpu.errors.kinds.slice(0, 10).map((k) => k.key) : null, distinct: 0, mean: null, readError: null };
  try {
    const t = document.createElement('canvas');
    t.width = 64; t.height = 64;
    const x = t.getContext('2d');
    x.drawImage(c, 0, 0, 64, 64);
    const d = x.getImageData(0, 0, 64, 64).data;
    const seen = new Set();
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) { seen.add((d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4)); sum += d[i] + d[i + 1] + d[i + 2]; }
    r.distinct = seen.size;
    r.mean = Math.round(sum / (d.length / 4) / 3);
  } catch (e) { r.readError = String(e.message ?? e); }
  return r;
})()`;

const STATUS = "(() => ({ progress: document.getElementById('progress-text')?.textContent ?? null, statusLog: (window.vetroState?.statusLog ?? []).slice(-40), stats: window.vetroState?.stats ? { parallelCores: window.vetroState.stats.parallelCores ?? null, coresOnline: window.vetroState.stats.coresOnline ?? null } : null, gpu: window.vetroState?.gpu ? { mode: window.vetroState.gpu.mode ?? null, why: window.vetroState.gpu.why ?? null } : null }))()";

run(async () => {
  const wanted = installedVersion(BROWSER);
  const browser = await launchBrowser(BROWSER).catch((e) => {
    throw new Fail(`${BROWSER} (${wanted ?? 'not found'}) did not start: ${e.message}`);
  });
  if (!browser) {
    const msg = `SKIP: ${BROWSER} not found: no row of the capability table`;
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail(msg);
    console.log(msg);
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const row = { browser: BROWSER, version: browser.version, installed: wanted, date: new Date().toISOString(), host: { platform: process.platform, arch: process.arch }, phases: {} };
  const save = () => writeFileSync(join(OUT, `${BROWSER}.json`), JSON.stringify(row, null, 1));
  log(`${browser.version} (${wanted})`);
  const servers = [];
  const shot = async (page, name) => {
    try {
      writeFileSync(join(OUT, `${BROWSER}-${name}.png`), await page.screenshot());
    } catch (e) {
      log(`screenshot ${name} not taken: ${e.message}`);
    }
  };
  /** Runs phase `name` (if asked for): its result or its failure goes in the row. */
  const phase = async (name, fn) => {
    if (!PHASES.includes(name.replace(/-\d+$/, ''))) return;
    const t0 = Date.now();
    const res = { ok: false };
    row.phases[name] = res;
    let page = null;
    const open = async (url) => {
      page = await browser.open(url);
      return page;
    };
    log(`--- ${name}`);
    try {
      Object.assign(res, await fn(open, res));
      res.ok = true;
    } catch (e) {
      res.error = e.message.slice(0, 3000);
      log(`${name}: FAILED: ${res.error}`);
      if (page) {
        res.state = await page.eval(STATUS, { ms: 20_000 }).catch((x) => `(no answer: ${x.message})`);
        // Where the machine's Worker, its save and its cores are.
        res.diag = await page.eval('window.vetroDiag ? window.vetroDiag({ deep: true, probeMs: 5000 }) : null', { ms: 40_000 }).catch((x) => `(no answer: ${x.message})`);
        log(`${name}: state ${JSON.stringify(res.state)}`);
        log(`${name}: diagnostics ${JSON.stringify(res.diag).slice(0, 8000)}`);
        // VETRO_ON_FAIL: a command run while the failed page is still open
        // (e.g. the browser's native stacks), with the phase's name and the
        // output folder as arguments.
        if (process.env.VETRO_ON_FAIL) spawnSync(process.env.VETRO_ON_FAIL, [name, OUT], { stdio: 'inherit', timeout: 300_000 });
        await shot(page, `${name}-failed`);
      }
    }
    if (page) {
      res.report = await page.eval('window.vetroReport ? window.vetroReport.build().then((r) => r.text) : null', { ms: 20_000 }).catch(() => null);
      await page.close?.();
    }
    if (browser.log) res.consoleErrors = browser.log.splice(0).slice(-30);
    res.seconds = Math.round((Date.now() - t0) / 1000);
    log(`${name}: ${res.ok ? 'ok' : 'FAILED'} in ${res.seconds} s`);
    save();
  };
  const server = async (o) => {
    const s = await serve({ mounts: appMounts(), ...o });
    servers.push(s);
    return s;
  };

  try {
    const iso = await server({});
    const bare = await server({ isolation: false });

    await phase('caps', async (open) => {
      const page = await open(`${iso.url}/app/?os=linux&autostart=0`);
      await page.waitFor('the page checked the browser', () => page.eval('Array.isArray(window.vetroState?.support)').catch(() => false), 60_000);
      const support = await page.eval(SUPPORT);
      const probe = await page.eval(PROBE, { ms: 120_000 });
      log(`support: ${JSON.stringify(support)}`);
      log(`probe: ${JSON.stringify(probe)}`);
      // ADR 0101, amendment of 2026-12-20: Chrome and Firefox get no
      // `browser` notice; any other desktop browser (Safari) does, a warning
      // that names the tested browsers and Vetro Connect.
      const notice = support.issues.find((i) => i.id === 'browser');
      if (!!notice !== (BROWSER === 'safari')) throw new Fail(`the browser notice in ${BROWSER}: ${JSON.stringify(support)}`);
      if (notice && (notice.fatal || !support.text.some((t) => t.startsWith('Vetro is made for desktop Chrome and Edge, and also runs in Firefox.')))) throw new Fail(`the browser notice's text: ${JSON.stringify(support)}`);
      return { support, probe };
    });

    await phase('sw', async (open) => {
      const page = await open(`${bare.url}/app/?cpus=2&autostart=0`);
      const t0 = Date.now();
      const read = "(async () => ({ iso: globalThis.crossOriginIsolated, ctrl: !!navigator.serviceWorker?.controller, scopes: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope) : null }))()";
      let s = null;
      while (Date.now() - t0 < 45_000) {
        s = await page.eval(read, { ms: 10_000 }).catch(() => null);
        if (s?.iso) break;
        await sleep(500);
      }
      // What the service worker's responses carry (the header the browser judged).
      const headers = await page.eval("fetch(location.href).then((r) => ({ coep: r.headers.get('cross-origin-embedder-policy'), coop: r.headers.get('cross-origin-opener-policy') }))", { ms: 20_000 }).catch((e) => e.message);
      log(`without server headers: ${JSON.stringify(s)}; the worker's headers: ${JSON.stringify(headers)}`);
      if (!s?.iso) throw new Fail(`not cross-origin isolated through coi-serviceworker in 45 s: ${JSON.stringify(s)}; headers ${JSON.stringify(headers)}`);
      return { isolated: true, controlled: s.ctrl, ms: Date.now() - t0, headers };
    });

    await phase('saver', async (open) => {
      const page = await open(`${iso.url}/app/?os=linux&autostart=0`);
      await page.waitFor('the page checked the browser', () => page.eval('Array.isArray(window.vetroState?.support)').catch(() => false), 60_000);
      const rounds = 30;
      const r = await page.eval(SAVER(rounds), { ms: rounds * 11_000 + 30_000 });
      log(`the saver Worker started ${rounds} times: ${JSON.stringify(r)}`);
      if (r.ends?.ready !== rounds) throw new Fail(`the saver Worker was not ready every time: ${JSON.stringify(r)}`);
      return r;
    });

    // Each run on an origin of its own: nothing saved by one is restored by the next.
    const linux = async (open, cpus) => {
      const own = await server({});
      const t0 = Date.now();
      const page = await open(`${own.url}/app/?${LINUX}&cpus=${cpus}`);
      let at = await page.until('# ');
      const promptMs = Date.now() - t0;
      const b0 = (await page.state()).boot;
      log(`prompt in ${(promptMs / 1000).toFixed(1)} s (${b0?.mode ?? 'no boot record'})`);
      if (b0?.mode !== 'cold') throw new Fail(`expected a boot from scratch: ${JSON.stringify(b0)}`);
      const r = { promptMs };
      if (cpus > 1) {
        await page.waitFor('cores in parallel', async () => ((await page.state().catch(() => null))?.stats?.parallelCores === cpus) || null, 120_000);
        await page.type('echo VETRO-NPROC-$(nproc)');
        at = await page.until(`VETRO-NPROC-${cpus}`, at);
        r.parallelCores = cpus;
      }
      const t1 = Date.now();
      await page.type('echo VETRO-$((6*7))');
      at = await page.until('VETRO-42', at);
      r.commandMs = Date.now() - t1;
      // A guest busy loop, timed by the host's clock: the engine's speed on
      // the same work (the JIT compiling and running the shell's loop).
      const t2 = Date.now();
      await page.type('i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; echo VETRO-LOOP-$i');
      await page.until('VETRO-LOOP-30000', at);
      r.loopMs = Date.now() - t2;
      const st = await page.state();
      r.boot = st.boot ? { mode: st.boot.mode, ms: Math.round(st.boot.ms) } : null;
      r.mips = st.stats?.mips ?? null;
      r.jit = st.stats?.jit ? Object.fromEntries(Object.entries(st.stats.jit).filter(([, v]) => typeof v !== 'object')) : null;
      log(`command answered in ${r.commandMs} ms; busy loop ${r.loopMs} ms; ${r.mips ?? '?'} MIPS; JIT ${JSON.stringify(r.jit)}`);
      await shot(page, `linux-${cpus}`);
      return r;
    };
    for (const [name, cpus] of [['linux', 1], ['smp', 2]]) {
      for (let i = 1; i <= REPEAT; i++) await phase(i === 1 ? name : `${name}-${i}`, (open) => linux(open, cpus));
    }

    await phase('phone', async (open, res) => {
      // The bucket's CORS allows http://127.0.0.1:8080 (phone-tests.yml).
      const app = await server({ port: 8080 });
      const t0 = Date.now();
      const page = await open(`${app.url}/app/`);
      const ev = (e, ms) => page.eval(e, { ms });
      const until = (what, expr, ms) => page.waitFor(what, () => ev(expr, 30_000).catch(() => null), ms);
      res.support = await until('the page checked the browser', `window.vetroState?.support ? ${SUPPORT} : null`, 120_000);
      const boot = await until('the restore', 'window.vetroState?.boot ?? null', 25 * 60_000);
      res.restoreMs = Date.now() - t0;
      res.boot = { mode: boot.mode, ms: Math.round(boot.ms), prebuilt: boot.prebuilt ?? null, cold: boot.mode === 'cold' };
      res.gpu = await ev('window.vetroState.gpu ?? null').catch(() => null);
      log(`restored (${boot.mode}) in ${(res.restoreMs / 1000).toFixed(0)} s; graphics ${JSON.stringify(res.gpu)}`);
      if (boot.mode !== 'snapshot') throw new Fail(`not restored from the ready-made phone: ${boot.mode}`);
      await shot(page, 'phone-restored');
      await until('adb', "window.vetroAndroid?.state().adb.state === 'ready' || null", 15 * 60_000);
      res.adbMs = Date.now() - t0;
      log(`adb ready at ${(res.adbMs / 1000).toFixed(0)} s`);
      const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`, 120_000))?.stdout ?? '';
      let focus = '';
      const tf = Date.now();
      while (Date.now() - tf < 5 * 60_000) {
        focus = (await sh('dumpsys window | grep mCurrentFocus').catch((e) => e.message)).trim();
        if (/launcher/i.test(focus)) break;
        await sleep(3000);
      }
      res.focus = focus;
      res.homeMs = Date.now() - t0;
      if (!/launcher/i.test(focus)) {
        await shot(page, 'phone-home');
        throw new Fail(`the launcher is not in front: ${focus}`);
      }
      log(`home screen (launcher in front) at ${(res.homeMs / 1000).toFixed(0)} s: ${focus}`);
      // The visitor must see it: frames reached the page's canvas, and the
      // canvas is not one flat colour (read back from the page itself, not
      // from the browser's screenshot).
      const seen = await page.waitFor('the home screen drawn on the page', async () => {
        const v = await ev(SCREEN, 30_000).catch(() => null);
        return v && v.frames > 0 && v.distinct > 8 ? v : null;
      }, 90_000).catch(async (e) => {
        res.screen = await ev(SCREEN, 30_000).catch((x) => x.message);
        res.status = await ev(STATUS, 20_000).catch(() => null);
        res.gpuState = await ev("(() => { const g = window.vetroState?.gpu ?? {}; return Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'ring').map(([k, v]) => [k, JSON.stringify(v)?.slice(0, 1500)])); })()", 20_000).catch((x) => x.message);
        await shot(page, 'phone-home');
        throw new Fail(`${e.message.split('\n')[0]}: ${JSON.stringify(res.screen)}`);
      });
      res.screen = seen;
      log(`drawn: ${JSON.stringify(seen)}`);
      await shot(page, 'phone-home');
      res.status = await ev(STATUS, 20_000).catch(() => null);
      return {};
    });
  } finally {
    await browser.close().catch((e) => log(`closing ${BROWSER}: ${e.message}`));
    for (const s of servers) await s.close().catch(() => {});
    save();
  }
  const lines = Object.entries(row.phases).map(([n, p]) => `${n}: ${p.ok ? 'ok' : `FAILED (${p.error.split('\n')[0].slice(0, 200)})`}, ${p.seconds} s`);
  console.log(`${BROWSER} ${row.version}:\n${lines.join('\n')}`);
  const expected = EXPECTED_FAILURES[BROWSER] ?? {};
  for (const [n, why] of Object.entries(expected)) if (row.phases[n] && !row.phases[n].ok) console.log(`${n}: fails as expected in ${BROWSER} (${why}, ADR 0101)`);
  const failed = Object.entries(row.phases).filter(([n, p]) => !p.ok && !expected[n]).map(([n]) => n);
  const passed = Object.entries(row.phases).filter(([n, p]) => p.ok && expected[n]).map(([n]) => n);
  if (passed.length) console.log(`${passed.join(', ')}: expected to fail in ${BROWSER} (ADR 0101) and passed: update the table and EXPECTED_FAILURES`);
  if (failed.length || passed.length) throw new Fail(`${BROWSER}: ${[...failed.map((n) => `${n} failed`), ...passed.map((n) => `${n} passed unexpectedly`)].join(', ')} (see ${join(OUT, `${BROWSER}.json`)})`);
});
