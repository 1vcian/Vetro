// Firefox and Safari driven with the W3C WebDriver standards (ADR 0101), no
// npm dependencies, with the same Page as Chrome's (tests/web/chrome.mjs):
//
//   - Firefox: WebDriver BiDi, the WebSocket Firefox opens itself with
//     `--remote-debugging-port` (no geckodriver);
//   - Safari: classic WebDriver over HTTP with `safaridriver`, which ships
//     with macOS (once per machine: `sudo safaridriver --enable`).
//
// Both give a `Page` (chrome.mjs) whose `eval` and `key` go through the
// standard: `waitFor`, `until`, `type`, `consoleText` and `state` are
// Chrome's own. A value crosses as JSON (an evaluation's result must be
// JSON-serialisable, as with Chrome's returnByValue).
//
//   const b = await launchBrowser('firefox' | 'safari' | 'chrome', { profile });
//   const page = await b.open(url);  ...  await b.close();

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from './lib.mjs';
import { closeChrome, EVAL_MS, findChrome, launch, openPage, Page, within } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** WebDriver's key values for the keys the tests press (the spec's table). */
const KEYS = { Enter: '', Backspace: '', Tab: '', Escape: '' };
const keyValue = (key, text) => KEYS[key] ?? text ?? key;

/**
 * `expr` (an expression, promises awaited) as the body of a function that
 * returns it as JSON text; `undefined` comes back as a marker, an exception
 * as `{ error }`.
 */
const asJson = (expr) => `(async () => {
  try {
    const v = await (${expr});
    return JSON.stringify({ v: v === undefined ? null : v, u: v === undefined });
  } catch (e) {
    return JSON.stringify({ error: String(e?.stack ?? e?.message ?? e) });
  }
})()`;

function fromJson(text, expr) {
  if (typeof text !== 'string') throw new Fail(`no answer from the page for ${expr.slice(0, 80)}`);
  const r = JSON.parse(text);
  if (r.error !== undefined) throw new Fail(`in the page: ${r.error}`);
  return r.u ? undefined : r.v;
}

/**
 * A page driven through a WebDriver transport: `#evalRaw(expr)` gives the
 * JSON text or throws a protocol error, `#keys(values)` presses and releases
 * each key value in order. Protocol errors (the document going away in a
 * reload, a context not ready yet) are retried for up to 30 s, as
 * chrome.mjs's FramePage does across a frame's reloads; an exception in the
 * page is not.
 */
export class WdPage extends Page {
  constructor(evalRaw, keys) {
    super(null, null);
    this.evalRaw = evalRaw;
    this.keys = keys;
  }

  async eval(expr, { ms = EVAL_MS } = {}) {
    const t0 = Date.now();
    for (;;) {
      let text;
      try {
        text = await within(this.evalRaw(asJson(expr), ms), ms, `an evaluation in the page (${expr.replace(/\s+/g, ' ').slice(0, 80)})`);
      } catch (e) {
        if (e.noAnswer || Date.now() - t0 > 30_000) throw e;
        await sleep(300);
        continue;
      }
      return fromJson(text, expr);
    }
  }

  /** Without DevTools: what the transport can list (Firefox's realms), or that it cannot. */
  async targets() {
    return this.listTargets ? this.listTargets() : '(not available through WebDriver)';
  }

  async key(key, code, text) {
    await this.keys([keyValue(key, text)]);
  }

  /** Types a line into the page console, in one action sequence. */
  async type(line) {
    await this.eval("document.getElementById('console').focus()");
    await this.keys([...line, KEYS.Enter]);
  }
}

const keyActions = (values) => [{
  type: 'key',
  id: 'keyboard',
  actions: values.flatMap((value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }]),
}];

// ---- Firefox: WebDriver BiDi --------------------------------------------------

const FIREFOX = [
  process.env.VETRO_FIREFOX,
  '/usr/bin/firefox',
  '/usr/lib/firefox/firefox',
  '/Applications/Firefox.app/Contents/MacOS/firefox',
].filter(Boolean);

/** Preferences of the test profile: no first-run pages, no update, no telemetry, no prompts. */
const FIREFOX_PREFS = {
  'app.update.disabledForTesting': true,
  'browser.aboutwelcome.enabled': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'browser.startup.page': 0,
  'browser.tabs.warnOnClose': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'browser.newtabpage.enabled': false,
  'dom.disable_open_during_load': false,
};

class Bidi {
  #ws;
  #id = 0;
  #pending = new Map();
  events = new Set();

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((ok, ko) => {
      ws.onopen = ok;
      ws.onerror = () => ko(new Fail(`WebDriver BiDi: connection to ${url} failed`));
    });
    return new Bidi(ws);
  }

  constructor(ws) {
    this.#ws = ws;
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'event') {
        for (const l of this.events) l(msg.method, msg.params);
        return;
      }
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.type === 'error') p.ko(new Fail(`BiDi ${p.method}: ${msg.error}: ${msg.message}`));
      else p.ok(msg.result);
    };
  }

  send(method, params = {}) {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, ko) => this.#pending.set(id, { ok, ko, method }));
  }

  close() {
    this.#ws.close();
  }
}

async function launchFirefox({ profile }) {
  const bin = FIREFOX.find((p) => existsSync(p));
  if (!bin) return null;
  // VETRO_FIREFOX_PREFS: more preferences, as JSON (an experiment's, named in its result).
  const prefs = { ...FIREFOX_PREFS, ...JSON.parse(process.env.VETRO_FIREFOX_PREFS || '{}') };
  writeFileSync(join(profile, 'user.js'), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));
  // VETRO_FIREFOX_HEADLESS=0: a window (under Xvfb on a Linux runner).
  const headless = process.env.VETRO_FIREFOX_HEADLESS === '0' ? [] : ['--headless'];
  const proc = spawn(bin, [...headless, '--remote-debugging-port=0', '--profile', profile, '--no-remote', '--new-instance', '--width=1400', '--height=1000', 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const url = await new Promise((ok, ko) => {
    let err = '';
    const t = setTimeout(() => ko(new Fail(`Firefox does not answer:\n${err}`)), 60_000);
    const on = (d) => {
      err += d;
      const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(err);
      if (m) {
        clearTimeout(t);
        ok(m[1]);
      }
    };
    proc.stderr.on('data', on);
    proc.stdout.on('data', on);
    proc.on('exit', (c) => ko(new Fail(`Firefox exited (${c}):\n${err}`)));
  });
  const bidi = await Bidi.connect(`${url.replace(/\/$/, '')}/session`);
  const { capabilities } = await bidi.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true, unhandledPromptBehavior: { default: 'ignore' } } } });
  // The page's own console errors and uncaught exceptions, for the findings.
  const log = [];
  bidi.events.add((method, p) => {
    if (method === 'log.entryAdded' && (p.level === 'error' || p.level === 'warn')) log.push(`${p.level}: ${p.text}`.slice(0, 500));
  });
  await bidi.send('session.subscribe', { events: ['log.entryAdded'] });
  return {
    name: 'firefox',
    version: `${capabilities.browserName} ${capabilities.browserVersion}`,
    log,
    async open(url) {
      const { context } = await bidi.send('browsingContext.create', { type: 'tab' });
      const target = { context };
      const evalRaw = async (fn) => {
        const r = await bidi.send('script.evaluate', { expression: fn, target, awaitPromise: true, resultOwnership: 'none' });
        if (r.type === 'exception') throw new Fail(`BiDi script.evaluate: ${r.exceptionDetails?.text}`);
        return r.result?.value;
      };
      const keys = (values) => bidi.send('input.performActions', { context, actions: keyActions(values) });
      const page = new WdPage(evalRaw, keys);
      page.screenshot = async () => Buffer.from((await bidi.send('browsingContext.captureScreenshot', { context })).data, 'base64');
      page.close = () => bidi.send('browsingContext.close', { context }).catch(() => {});
      page.listTargets = async () => (await bidi.send('script.getRealms')).realms.map((r) => `${r.type} ${r.origin}`).join('; ');
      await bidi.send('browsingContext.navigate', { context, url, wait: 'none' });
      return page;
    },
    async close() {
      await Promise.race([bidi.send('browser.close').catch(() => {}), sleep(5000)]);
      bidi.close();
      await killGroup(proc);
    },
  };
}

/**
 * Firefox on `url` with no automation at all, as a visitor runs it (the page
 * reports by itself, e.g. with a request): `{ close() }`.
 */
export function launchPlainFirefox(url) {
  const bin = FIREFOX.find((p) => existsSync(p));
  if (!bin) throw new Fail('Firefox not found');
  const profile = mkdtempSync(join(tmpdir(), 'vetro-firefox-plain-'));
  writeFileSync(join(profile, 'user.js'), Object.entries(FIREFOX_PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));
  const headless = process.env.VETRO_FIREFOX_HEADLESS === '0' ? [] : ['--headless'];
  const proc = spawn(bin, [...headless, '--profile', profile, '--no-remote', '--new-instance', url], { stdio: 'ignore', detached: true });
  return {
    async close() {
      proc.kill();
      await killGroup(proc);
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

// ---- Safari: classic WebDriver (safaridriver) ----------------------------------

async function launchSafari() {
  const driver = '/usr/bin/safaridriver';
  if (!existsSync(driver)) return null;
  const port = Number(process.env.VETRO_SAFARIDRIVER_PORT ?? 4444);
  const proc = spawn(driver, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const http = async (method, path, body, ms = 60_000) => {
    const r = await within(fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), ms, `safaridriver ${method} ${path}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Fail(`safaridriver ${method} ${path}: ${j.value?.error ?? r.status}: ${j.value?.message ?? ''}`);
    return j.value;
  };
  const t0 = Date.now();
  for (;;) {
    try {
      await http('GET', '/status', undefined, 5000);
      break;
    } catch (e) {
      if (Date.now() - t0 > 30_000) throw new Fail(`safaridriver does not answer (did \`sudo safaridriver --enable\` run?): ${e.message}\n${out}`);
      await sleep(300);
    }
  }
  const s = await http('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'safari' } } });
  const sid = `/session/${s.sessionId}`;
  await http('POST', `${sid}/timeouts`, { script: EVAL_MS, pageLoad: 300_000 });
  await http('POST', `${sid}/window/rect`, { width: 1400, height: 1000 }).catch(() => {});
  let opened = false;
  return {
    name: 'safari',
    version: `${s.capabilities.browserName} ${s.capabilities.browserVersion}`,
    // safaridriver has no access to the page's console.
    log: null,
    async open(url) {
      // One window per session: a second page replaces the first (Safari
      // keeps one automation window; the tests use one page at a time).
      if (opened) await http('POST', `${sid}/url`, { url: 'about:blank' }).catch(() => {});
      opened = true;
      const evalRaw = async (fn, ms) => {
        const script = `const done = arguments[arguments.length - 1]; ${fn}.then(done, (e) => done(JSON.stringify({ error: String(e) })));`;
        return http('POST', `${sid}/execute/async`, { script, args: [] }, ms + 10_000);
      };
      const keys = (values) => http('POST', `${sid}/actions`, { actions: keyActions(values) });
      const page = new WdPage(evalRaw, keys);
      page.screenshot = async () => Buffer.from(await http('GET', `${sid}/screenshot`), 'base64');
      page.close = async () => {};
      // Navigation returns when the page has loaded: not awaited past 60 s
      // (a service worker's reload is followed by the evaluations).
      await http('POST', `${sid}/url`, { url }, 60_000).catch((e) => {
        if (!e.noAnswer) throw e;
      });
      return page;
    },
    async close() {
      await http('DELETE', sid).catch(() => {});
      await killGroup(proc);
    },
  };
}

// ---- Chrome: the DevTools protocol of chrome.mjs, for the same runs ------------

async function launchChromeLike({ profile }) {
  const bin = findChrome();
  if (!bin) return null;
  const { proc, cdp } = await launch(bin, profile, { webgl: true });
  const { product } = await cdp.send('Browser.getVersion');
  return {
    name: 'chrome',
    version: product,
    log: null,
    async open(url) {
      const { page, targetId } = await openPage(cdp, url);
      page.screenshot = async () => Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s)).data, 'base64');
      page.close = () => cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      return page;
    },
    close: () => closeChrome(proc, cdp, null),
  };
}

async function killGroup(proc) {
  const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((ok) => proc.once('exit', ok));
  await Promise.race([exited, sleep(5000)]);
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  await Promise.race([exited, sleep(5000)]);
}

/**
 * Starts `name` ('firefox', 'safari' or 'chrome') with a fresh profile, or
 * returns null if it is not installed. `{ name, version, log, open(url),
 * close() }`: `log` collects the page's console errors and warnings where
 * the protocol gives them (Firefox), else null.
 */
export async function launchBrowser(name) {
  const profile = mkdtempSync(join(tmpdir(), `vetro-${name}-`));
  const b = name === 'firefox' ? await launchFirefox({ profile })
    : name === 'safari' ? await launchSafari()
      : name === 'chrome' ? await launchChromeLike({ profile })
        : null;
  if (!b) {
    rmSync(profile, { recursive: true, force: true });
    return null;
  }
  const close = b.close;
  b.close = async () => {
    await close();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      console.log(`warning: ${name} profile not deleted (${profile}): ${e.message}`);
    }
  };
  return b;
}

/** The installed version of `name`, from the binary (before a session exists), or null. */
export function installedVersion(name) {
  try {
    if (name === 'safari') return execFileSync('defaults', ['read', '/Applications/Safari.app/Contents/Info', 'CFBundleShortVersionString']).toString().trim();
    const bin = name === 'firefox' ? FIREFOX.find((p) => existsSync(p)) : findChrome();
    return bin ? execFileSync(bin, ['--version']).toString().trim() : null;
  } catch {
    return null;
  }
}
