// Headless Chrome driven with the DevTools protocol (Node 22 WebSocket,
// no npm dependencies), shared by the browser tests (browser.mjs, pages.mjs).

import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { Fail } from './lib.mjs';

const CANDIDATES = [
  process.env.VETRO_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export class Cdp {
  #ws;
  #id = 0;
  #pending = new Map();
  /** Listeners of protocol events: `(method, params, sessionId) => void`. */
  events = new Set();

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((ok, ko) => {
      ws.onopen = ok;
      ws.onerror = () => ko(new Fail(`DevTools: connection to ${url} failed`));
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.#ws = ws;
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      // A target that goes away takes its session's pending commands with
      // it: Chrome never answers them (ADR 0099, measured with Chrome 159).
      // They fail now, as a protocol error (FramePage asks the frame's next
      // target), instead of being awaited for ever.
      if (msg.method === 'Target.detachedFromTarget') {
        for (const [id, p] of this.#pending) {
          if (p.sessionId !== msg.params.sessionId) continue;
          this.#pending.delete(id);
          p.ko(new Fail(`DevTools ${p.method}: the target detached`));
        }
      }
      if (msg.method) for (const l of this.events) l(msg.method, msg.params, msg.sessionId);
      const p = msg.id !== undefined && this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.error) p.ko(new Fail(`DevTools ${p.method}: ${msg.error.message}`));
      else p.ok(msg.result);
    };
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((ok, ko) => this.#pending.set(id, { ok, ko, method, sessionId }));
  }

  close() {
    this.#ws.close();
  }
}

/**
 * The longest an evaluation in a page may take (ADR 0099): longer than any
 * a passing test makes (an app install, an adb shell command), shorter than
 * a CI job, so a lost answer fails the test with a sentence.
 */
export const EVAL_MS = 600_000;
/** How long `waitFor` waits for a predicate past its own limit. */
export const WAIT_GRACE_MS = 30_000;

/** `p`, or a Fail saying `what` did not return in `ms`. */
export function within(p, ms, what) {
  let timer;
  return Promise.race([p, new Promise((_, ko) => {
    timer = setTimeout(() => ko(Object.assign(new Fail(`${what}: no answer in ${ms / 1000} s`), { noAnswer: true })), ms);
  })]).finally(() => clearTimeout(timer));
}

export class Page {
  /** How long `waitFor` waits for a predicate past its own limit (tests change it). */
  grace = WAIT_GRACE_MS;

  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.s = sessionId;
  }

  /** `expr` evaluated in the page (promises awaited), within `ms`. */
  async eval(expr, { ms = EVAL_MS } = {}) {
    const what = `an evaluation in the page (${expr.replace(/\s+/g, ' ').slice(0, 80)})`;
    const r = await within(this.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, this.s), ms, what);
    if (r.exceptionDetails) throw new Fail(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }

  consoleText() {
    // '' while the page is still loading (after a navigation the element may not exist yet).
    return this.eval("document.getElementById('console')?.textContent ?? ''");
  }

  async waitFor(what, pred, ms = 120_000) {
    const t0 = Date.now();
    for (;;) {
      // A predicate that never returns (an answer lost in a navigation)
      // fails too, WAIT_GRACE_MS past the limit (ADR 0099).
      const left = Math.max(0, ms - (Date.now() - t0)) + this.grace;
      const v = await within(Promise.resolve().then(pred), left, what).catch(async (e) => {
        if (!e.noAnswer) throw e;
        throw new Fail(`${what}: did not arrive in ${ms / 1000} s: an evaluation in the page never returned (state: ${await this.#where()})`);
      });
      if (v) return v;
      if (Date.now() - t0 > ms) {
        const tail = await within(this.consoleText(), 10_000, 'the console').catch(() => '(no answer)');
        throw new Fail(`${what}: did not arrive in ${ms / 1000} s (state: ${await this.#where()})\n${String(tail).split('\n').slice(-15).join('\n')}`);
      }
      await new Promise((ok) => setTimeout(ok, 200));
    }
  }

  /**
   * The status line and the progress line, for a failure (at most 10 s);
   * then, when the page has them (ADR 0099), its diagnostics (what its
   * Worker is doing, the lifecycle, the storage, the origin's locks) and
   * the browser's pages, frames and Workers.
   */
  async #where() {
    const line = await this.eval("(() => { const s = document.getElementById('status')?.textContent ?? '(no status)'; const p = window.vetroState?.progress; return p && p !== s ? `${s}; progress: ${p}` : s; })()", { ms: 10_000 })
      .catch((e) => ({ none: `(no answer: ${e.message})` }));
    if (line?.none) return line.none;
    const diag = await this.eval('window.vetroDiag ? window.vetroDiag({ ms: 5000 }) : null', { ms: 15_000 }).catch((e) => `(no answer: ${e.message})`);
    const targets = await within(Promise.resolve().then(() => this.targets()), 5000, 'the targets').catch((e) => `(no answer: ${e.message})`);
    // ADR 0106: on an Android page, the machine's interrupts and virtio
    // queues, the network stack's connections and the guest's own view.
    const deep = diag !== null && (await this.eval('!!window.vetroAndroid', { ms: 5000 }).catch(() => false))
      ? await this.eval('window.vetroDiag({ deep: true, probeMs: 15000 }).then((d) => d.worker?.deep ?? null)', { ms: 60_000 }).catch((e) => `(no answer: ${e.message})`)
      : null;
    const deepText = deep === null ? '' : `\n  deep diagnostics: ${JSON.stringify(deep).slice(0, 60_000)}`;
    return diag === null ? line : `${line})\n  diagnostics: ${JSON.stringify(diag)}${deepText}\n  targets: ${targets}\n  (end`;
  }

  /** The browser's pages, frames and Workers, as text (webdriver.mjs has its own: no DevTools there). */
  async targets() {
    const r = await this.cdp.send('Target.getTargets');
    return r.targetInfos.map((t) => `${t.type} ${t.url.replace(/\?.*$/, '')}${t.attached ? '' : ' (not attached)'}`).join('; ');
  }

  state() {
    return this.eval('window.vetroState');
  }

  async until(needle, after = 0) {
    return this.waitFor(JSON.stringify(needle), async () => {
      const t = await this.consoleText();
      const i = t.indexOf(needle, after);
      return i >= 0 ? i + needle.length : 0;
    });
  }

  async key(key, code, text) {
    const vk = key === 'Enter' ? 13 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text } : {}) }, this.s);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, this.s);
  }

  /** Types a line into the page console, key by key. */
  async type(line) {
    await this.eval("document.getElementById('console').focus()");
    for (const ch of line) await this.key(ch, '', ch);
    await this.key('Enter', 'Enter');
  }
}

export function findChrome() {
  return CANDIDATES.find((p) => existsSync(p));
}

/**
 * Starts headless Chrome. `webgl`: WebGL2 on Chrome's own SwiftShader
 * (ANGLE), the same rasteriser on every host, for the rendering tests of the
 * accelerated path (ADR 0037); otherwise the GPU is off.
 */
export async function launch(chrome, profile, { webgl = false } = {}) {
  // VETRO_CHROME_GPU=host: the host's own GPU (a desktop Mac measuring what a
  // visitor gets, ADR 0090), neither SwiftShader nor the GPU turned off.
  const gpu = process.env.VETRO_CHROME_GPU === 'host' ? [] : webgl ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-gpu'];
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', ...gpu, '--window-size=1400,1000',
    // VETRO_CHROME_ARGS: extra flags, space-separated (profiling, e.g.
    // `--no-sandbox --js-flags=--perf-basic-prof` for Linux perf, ADR 0062).
    ...(process.env.VETRO_CHROME_ARGS ?? '').split(' ').filter(Boolean),
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const url = await new Promise((ok, ko) => {
    let err = '';
    // 60 s: a hosted runner's first Chrome start once took more than 30 s
    // (CI run 43845468766, nothing wrong but the wait).
    const t = setTimeout(() => ko(new Fail(`Chrome does not answer:\n${err}`)), 60_000);
    proc.stderr.on('data', (d) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) {
        clearTimeout(t);
        ok(m[1]);
      }
    });
    proc.on('exit', (c) => ko(new Fail(`Chrome exited (${c}):\n${err}`)));
  });
  return { proc, cdp: await Cdp.connect(url) };
}

/**
 * Opens `url` in a new tab. `before`: a script run in every document of the
 * tab before its own scripts (to stand in for a browser that lacks a feature).
 */
export async function openPage(cdp, url, { before = null, beforeWorker = null } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  if (before) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: before }, sessionId);
  // `beforeWorker`: a script run in every dedicated Worker of the tab before
  // its own code (the Worker waits for it), e.g. to remove a feature there.
  if (beforeWorker) {
    cdp.events.add((method, params) => {
      if (method !== 'Target.attachedToTarget' || params.targetInfo.type !== 'worker') return;
      const s = params.sessionId;
      cdp.send('Runtime.evaluate', { expression: beforeWorker }, s)
        .finally(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, s).catch(() => {}));
    });
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
  }
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId };
}

/**
 * Closes Chrome and deletes the profile. First Browser.close from the protocol,
 * then SIGKILL to the whole process group (Chrome is launched `detached`:
 * the child processes, which may still write to the profile, are in its
 * group). Deleting the profile is cleanup: if it fails we say so,
 * but the test doesn't turn red because of it.
 */
export async function closeChrome(proc, cdp, profile) {
  const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((ok) => proc.once('exit', ok));
  await Promise.race([cdp.send('Browser.close').catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
  cdp.close();
  await Promise.race([exited, new Promise((ok) => setTimeout(ok, 5000))]);
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    // group already finished
  }
  await exited;
  await new Promise((ok) => setTimeout(ok, 300));
  // No profile: the caller keeps it (a later visit with the same one).
  if (profile === null || profile === undefined) return;
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.log(`warning: Chrome profile not deleted (${profile}): ${e.message}`);
  }
}

/**
 * A frame's Page across its reloads: while the old target is going and the
 * new one not attached yet, an evaluation fails on the protocol side (no
 * session, no context): it is tried again, up to 30 s.
 */
class FramePage extends Page {
  async eval(expr, opts) {
    const t0 = Date.now();
    for (;;) {
      try {
        return await super.eval(expr, opts);
      } catch (e) {
        if (!/^DevTools /.test(e.message) || Date.now() - t0 > 30_000) throw e;
        await new Promise((ok) => setTimeout(ok, 200));
      }
    }
  }
}

/**
 * A page that embeds another one, as a site embedding a phone does (ADR 0052,
 * 0076): served on 127.0.0.1 with no isolation headers, an iframe that fills
 * the window with `?frame=<url>` in it (use another site for the frame, e.g.
 * localhost). It counts the embed API's `vetro:ready` messages
 * (`window.vetroReady`). `port`: 0 for a free one. Returns `{ url, close() }`.
 */
export async function serveHost({ port = 0 } = {}) {
  const { createServer } = await import('node:http');
  const html = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden } iframe { border: 0; width: 100%; height: 100%; display: block }</style>
<iframe id="f" allow="fullscreen"></iframe>
<script>
window.vetroReady = 0;
addEventListener('message', (e) => { if (e.data && e.data.type === 'vetro:ready') window.vetroReady++; });
document.getElementById('f').src = new URLSearchParams(location.search).get('frame');
</script>`;
  const srv = createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html));
  await new Promise((ok) => srv.listen(port, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}/`, close: () => new Promise((ok) => srv.close(ok)) };
}

/**
 * Opens `hostUrl` (serveHost) with `frameUrl` in its frame, in a new tab.
 * Returns `{ host, frame, targetId, done() }`: `host` the top page (send
 * input there: the browser routes it to the frame), `frame` the frame's own
 * target. A cross-site frame is out of process; an isolated document needs a
 * process of its own, so a reload (the isolation service worker's) can bring
 * a new target: `frame` follows the latest. `done()` stops following.
 */
export async function openFramed(cdp, hostUrl, frameUrl) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  const host = new Page(cdp, sessionId);
  const { frame, done } = await followFrame(cdp, host);
  await cdp.send('Page.navigate', { url: `${hostUrl}?frame=${encodeURIComponent(frameUrl)}` }, sessionId);
  const t0 = Date.now();
  while (!frame.s && Date.now() - t0 < 30_000) await new Promise((ok) => setTimeout(ok, 100));
  if (!frame.s) throw new Fail('the frame never got a target of its own (not out of process?)');
  return { host, frame, targetId, done };
}

/**
 * The out-of-process frame of `page` (the latest one attached), as a Page
 * that follows it across reloads: `frame.s` is null until it exists.
 * Returns `{ frame, done() }`; `done()` stops following.
 */
export async function followFrame(cdp, page) {
  const frame = new FramePage(cdp, null);
  const onAttach = (method, params, session) => {
    if (method === 'Target.attachedToTarget' && session === page.s && params.targetInfo.type === 'iframe') {
      frame.s = params.sessionId;
      cdp.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {});
    }
  };
  cdp.events.add(onAttach);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, page.s);
  return { frame, done: () => cdp.events.delete(onAttach) };
}
