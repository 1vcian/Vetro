// The analysis panels of the page (M7, M10, ADR 0023): network inspector,
// input→effects timeline and recording/replay. The data arrives from the
// Worker (messages `analysis`, `rr`, `paused`, `replay-started`,
// `replay-ended`); detail, exports, registers and memory are requested with
// `call(op, args)` (message `inspect`), the recording commands with
// `command(op, args)` (message `rr`).
//
// Exports: Blob + <a download>, which in the app (also on GitHub Pages)
// downloads the file. The state can be read from `window.vetroAnalysis` (tests).

import { loadSample } from './sample-traffic.mjs';

const utf8Enc = new TextEncoder();

/** Encodes a user string value for `type` ('any'|'u8'|'i16'|'i32'|'i64'|'f32'|'f64'|'utf8'|'hex') to little-endian bytes. */
function encodeMemValue(type, text) {
  const s = String(text ?? '').trim();
  if (type === 'any') {
    if (!s.length) throw new Error('value is empty');
    return utf8Enc.encode(s);
  }
  if (type === 'utf8') {
    const b = utf8Enc.encode(String(text ?? ''));
    if (!b.length) throw new Error('value is empty');
    return b;
  }
  if (type === 'hex') {
    const clean = s.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
    if (!clean.length || clean.length % 2 !== 0) throw new Error('hex value must have an even number of hex digits');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (!s.length) throw new Error('value is empty');
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  switch (type) {
    case 'u8': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Byte must be 0..255');
      dv.setUint8(0, n);
      return new Uint8Array(buf, 0, 1);
    }
    case 'i16': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < -32768 || n > 32767) throw new Error('Int16 must be -32768..32767');
      dv.setInt16(0, n, true);
      return new Uint8Array(buf, 0, 2);
    }
    case 'i32': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) throw new Error('Int32 out of range');
      dv.setInt32(0, n, true);
      return new Uint8Array(buf, 0, 4);
    }
    case 'i64': {
      const n = BigInt(s);
      if (n < -(1n << 63n) || n > (1n << 63n) - 1n) throw new Error('Int64 out of range');
      dv.setBigInt64(0, n, true);
      return new Uint8Array(buf, 0, 8);
    }
    case 'f32': {
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error('Invalid float');
      dv.setFloat32(0, n, true);
      return new Uint8Array(buf, 0, 4);
    }
    case 'f64': {
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error('Invalid double');
      dv.setFloat64(0, n, true);
      return new Uint8Array(buf, 0, 8);
    }
    default:
      throw new Error(`unknown value type ${type}`);
  }
}

const $ = (id) => document.getElementById(id);

/** Guest time (µs) as seconds with milliseconds. */
export function guestTime(us) {
  return `${Math.floor(us / 1e6)}.${String(Math.floor(us / 1000) % 1000).padStart(3, '0')} s`;
}

/** Duration in µs, human-readable. */
export function duration(us) {
  if (us === null || us === undefined) return '–';
  if (us < 1000) return `${us} µs`;
  if (us < 1e6) return `${(us / 1000).toFixed(us < 1e4 ? 2 : 1)} ms`;
  return `${(us / 1e6).toFixed(2)} s`;
}

export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 2 ** 20).toFixed(1)} MiB`;
}

/**
 * Body cell in the list: "0 B" for an empty body (Content-Length: 0 or no
 * bytes), size and detected type otherwise; "–" only if the information is
 * missing (no size).
 */
export function bodyCell(size, kind) {
  if (size === null || size === undefined) return '–';
  if (!size) return '0 B';
  return kind && kind !== '-' ? `${bytes(size)} ${kind}` : bytes(size);
}

/**
 * The type of the response: the Content-Type, if present; otherwise the one
 * detected from the content (dimmed); "–" without a response.
 */
export function typeText(r) {
  if (r.mime) return { text: r.mime, title: r.mime, guessed: false };
  if (r.status === null || r.status === undefined) return { text: '–', title: 'no response', guessed: false };
  const kind = r.respBytes ? r.respKind : 'empty';
  return { text: kind, title: 'no Content-Type: type detected from the content', guessed: true };
}

function typeCell(r) {
  const t = typeText(r);
  return el('td', { text: t.text, title: t.title, class: t.guessed ? 'guessed' : '' });
}

/** Bytes from base64. */
export function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Hexadecimal dump (16 bytes per line) starting at address `base` (BigInt). */
export function hexdump(data, base = 0n, max = 64 * 1024) {
  const rows = [];
  const n = Math.min(data.length, max);
  for (let o = 0; o < n; o += 16) {
    const chunk = data.subarray(o, Math.min(o + 16, n));
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = [...chunk].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    rows.push(`${(base + BigInt(o)).toString(16).padStart(16, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  if (data.length > n) rows.push(`… ${data.length - n} more bytes`);
  return rows.join('\n');
}

/** Downloads `data` (Uint8Array or string) as a file. */
export function download(data, name, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c);
  return e;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

// ---- Network inspector --------------------------------------------------------

export class NetPanel {
  constructor(app) {
    this.app = app;
    /** The phone's own traffic, from the Worker. */
    this.live = { frames: 0, requests: [], dns: [], tls: [] };
    /** The sample capture shown instead (ADR 0110, sample-traffic.mjs), or null. */
    this.sample = null;
    /** Whether the phone has a way to the internet; null before it starts. */
    this.online = null;
    this.capture = null;
    this.selected = null;
    this.detail = null;
    this.body = $('net-table').tBodies[0];
    for (const id of ['net-filter', 'net-method', 'net-status', 'net-kind']) $(id).addEventListener('input', () => this.render());
    $('net-har').addEventListener('click', () => this.export('har'));
    $('net-pcap').addEventListener('click', () => this.export('pcapng'));
    $('net-clear').addEventListener('click', () => app.call('capture-clear'));
    // HTTPS in clear from outside (ADR 0092).
    this.tls = { on: false, connections: [] };
    $('net-tls').addEventListener('change', async (e) => {
      const on = e.target.checked;
      $('net-tls-info').textContent = on ? 'loading the kernel profile…' : '';
      try {
        const r = await app.call('tls-set', { on });
        if (r?.error) throw new Error(r.error);
      } catch (err) {
        e.target.checked = false;
        $('net-tls-info').textContent = `not available: ${err.message}`;
      }
    });
    $('net-keys').addEventListener('click', () => this.export('tls-keylog'));
    $('net-pcap-keys').addEventListener('click', () => this.export('pcapng-keys'));
    this.body.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-i]');
      if (tr) this.select(Number(tr.dataset.i));
    });
    $('net-sample-load').addEventListener('click', () => this.openSample());
    $('net-sample-close').addEventListener('click', () => this.closeSample());
    this.render();
  }

  /** What the list shows: the phone's traffic, or the sample instead of it; never both. */
  get data() {
    return this.sample ? this.sample.requests : this.live;
  }

  update(requests, capture) {
    this.live = requests;
    this.capture = capture;
    $('tab-count-net').textContent = requests.requests.length ? `(${requests.requests.length})` : '';
    if (this.sample) return;
    this.methods();
    this.render();
    if (this.selected !== null && this.selected >= requests.requests.length) this.deselect();
  }

  deselect() {
    this.selected = null;
    this.detail = null;
    $('net-detail').replaceChildren();
  }

  /** The method menu for the requests shown. */
  methods() {
    const methods = [...new Set(this.data.requests.map((r) => r.method))].sort();
    const sel = $('net-method');
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: 'all methods' }), ...methods.map((m) => el('option', { value: m, text: m })));
    sel.value = methods.includes(cur) ? cur : '';
  }

  /** `on`: the phone has a gateway to the internet (web/app/main.mjs, at the start). */
  setOnline(on) {
    this.online = on;
    this.render();
  }

  /** The sample capture (ADR 0110), downloaded on this click, in place of the list. */
  async openSample() {
    const button = $('net-sample-load');
    button.disabled = true;
    $('net-sample-error').textContent = '';
    try {
      this.show(await loadSample());
    } catch (e) {
      $('net-sample-error').textContent = `The sample could not be loaded: ${e.message}`;
    } finally {
      button.disabled = false;
    }
  }

  closeSample() {
    if (this.sample) this.show(null);
  }

  /** Switches the list to `sample`, or back to the phone's own traffic (null). */
  show(sample) {
    this.sample = sample;
    this.deselect();
    $('net-filter').value = $('net-status').value = $('net-kind').value = '';
    $('net-sample').hidden = !sample;
    $('net-sample-date').textContent = sample ? sample.recorded.slice(0, 10) : '';
    // The live decryption's controls and connections leave with the live list.
    $('net-tls-bar').hidden = !!sample;
    this.methods();
    this.buttons();
    this.tlsList();
    this.render();
    if (sample) this.select(0);
  }

  /** The exports and Clear act on the phone's own capture: off while the sample is shown. */
  buttons() {
    $('net-har').disabled = $('net-pcap').disabled = $('net-clear').disabled = !!this.sample;
    $('net-keys').disabled = $('net-pcap-keys').disabled = !!this.sample || !(this.tls.connections ?? []).some((c) => c.secrets > 0);
  }

  /** The decryption's state from the Worker (`tls` message). */
  updateTls(state) {
    this.tls = state;
    $('net-tls').checked = !!state.on;
    const conns = state.connections ?? [];
    const decrypted = conns.filter((c) => c.records[0] > 0).length;
    this.buttons();
    const s = state.searching;
    $('net-tls-info').textContent = !state.on ? '' : [
      `${conns.length} TLS connections, ${decrypted} decrypted`,
      s ? `searching ${s.client} → ${s.server}: ${Math.round(s.read / 1048576)} of ${Math.round(s.total / 1048576)} MiB (the phone runs slower until it ends)` : '',
      state.dropped ? `${state.dropped} socket events dropped` : '',
    ].filter(Boolean).join(' · ');
    this.tlsList();
  }

  tlsList() {
    const conns = (this.sample ? this.sample.connections : this.tls.on ? this.tls.connections : null) ?? [];
    const list = $('net-tls-list');
    list.hidden = conns.length === 0;
    list.replaceChildren(...conns.map((c) => el('li', {
      text: `${c.process || '?'} (${c.pid}) ${c.host ?? c.server}: ${c.status}`,
      title: `${c.client} → ${c.server} · ${c.bytes[0]} bytes out, ${c.bytes[1]} in`,
    })));
  }

  visible() {
    const q = $('net-filter').value.trim().toLowerCase();
    const method = $('net-method').value;
    const st = $('net-status').value;
    const kind = $('net-kind').value;
    return this.data.requests.filter((r) => {
      if (q && !`${r.method} ${r.host} ${r.path} ${r.status ?? ''} ${r.mime ?? ''}`.toLowerCase().includes(q)) return false;
      if (method && r.method !== method) return false;
      if (st === 'none' ? r.status !== null : st && String(r.status ?? '')[0] !== st) return false;
      if (kind && r.reqKind !== kind && r.respKind !== kind) return false;
      return true;
    });
  }

  render() {
    const rows = this.visible();
    const t0 = rows.length ? Math.min(...rows.map((r) => r.timings.startedUs)) : 0;
    const t1 = rows.length ? Math.max(...rows.map((r) => r.timings.startedUs + r.timings.totalUs)) : 1;
    const span = Math.max(1, t1 - t0);
    this.body.replaceChildren(...rows.map((r) => {
      const left = ((r.timings.startedUs - t0) / span) * 100;
      const width = Math.max(0.5, (r.timings.totalUs / span) * 100);
      return el('tr', { 'data-i': r.i, class: r.i === this.selected ? 'sel' : '' },
        el('td', { text: r.i }),
        el('td', { text: guestTime(r.timings.startedUs) }),
        el('td', { class: 'method', text: r.method }, r.secure ? el('span', { class: 'tls-mark', text: ' TLS', title: 'HTTPS decrypted from outside (secrets found in the app\'s memory)' }) : null),
        el('td', { text: r.host, title: r.host }),
        el('td', { class: 'path', text: r.path, title: r.url }),
        el('td', { class: `status s${String(r.status ?? 0)[0]}`, text: r.status ?? '—', title: r.reason ?? 'no response' }),
        el('td', { class: 'num', text: bodyCell(r.reqBytes, r.reqKind) }),
        el('td', { class: 'num', text: r.status === null ? '–' : bodyCell(r.respBytes, r.respKind), title: r.status === null ? 'no response' : '' }),
        typeCell(r),
        el('td', { class: 'num', text: duration(r.timings.totalUs) }),
        el('td', { class: 'wf' }, el('span', { style: `left:${left}%;width:${width}%` })),
      );
    }));
    // Nothing captured yet: why, and what to do (not when a filter hides the rows).
    $('net-empty').hidden = !!this.sample || this.live.requests.length > 0;
    $('net-empty-offline').hidden = this.online !== false;
    $('net-empty-online').hidden = this.online === false;
    if (this.sample) {
      $('net-info').textContent = `sample: ${rows.length}/${this.data.requests.length} requests`;
      return;
    }
    const c = this.capture;
    $('net-info').textContent = c
      ? `${rows.length}/${this.data.requests.length} requests · ${this.data.dns.length} DNS · ${this.data.tls.length} TLS · ${c.frames} frames (${bytes(c.bytes)})${c.dropped ? ` · ${c.dropped} dropped` : ''}${c.on ? '' : ' · capture off'}`
      : '';
  }

  /** Opens request `i` of the phone's own traffic (from the timeline), whatever is shown. */
  selectLive(i) {
    this.closeSample();
    return this.select(i);
  }

  async select(i) {
    this.selected = i;
    this.render();
    const sample = this.sample;
    const d = sample ? sample.details[i] : await this.app.call('request', { index: i });
    if (this.selected !== i || this.sample !== sample) return;
    this.detail = d;
    $('net-detail').replaceChildren(...(d ? this.renderDetail(d) : [el('p', { text: 'request not found' })]));
  }

  renderDetail(d) {
    const r = d.row;
    const t = r.timings;
    const phases = [['blocked', t.blockedUs], ['dns', t.dnsUs], ['connect', t.connectUs], ['send', t.sendUs], ['wait', t.waitUs], ['receive', t.receiveUs]];
    const total = Math.max(1, t.totalUs);
    const general = el('section', { class: 'nd-general' },
      el('div', { class: 'nd-url' }, el('strong', { text: `${r.method} ` }), r.url),
      el('div', { text: `status: ${r.status ?? 'no response'} ${r.reason ?? ''} · ${r.client} → ${r.server}${r.resolvedName ? ` (${r.resolvedName})` : ''} · flow ${r.flow}` }),
      el('div', { text: `start ${guestTime(t.startedUs)} · total ${duration(t.totalUs)}` }),
      r.secure ? el('div', { class: 'tls-note', text: `HTTPS decrypted from outside: ${r.attribution?.process ?? '?'} (pid ${r.attribution?.pid ?? '?'}), ${r.attribution?.library ?? ''}` }) : null,
      el('div', { class: 'phases' }, ...phases.filter(([, v]) => v !== null).map(([n, v]) =>
        el('span', { class: `ph ph-${n}`, style: `flex-grow:${Math.max(v / total, 0.02)}`, title: `${n}: ${duration(v)}`, text: `${n} ${duration(v)}` }))),
    );
    const sections = [general, this.message('Request', `${d.request.method} ${d.request.target} ${d.request.version}`, d.request)];
    if (d.response) sections.push(this.message('Response', `${d.response.version} ${d.response.status} ${d.response.reason}`, d.response));
    else sections.push(el('section', {}, el('h4', { text: 'Response' }), el('p', { class: 'dim', text: 'no response in the capture' })));
    return sections;
  }

  message(title, line, msg) {
    const headers = el('table', { class: 'kv' }, ...msg.headers.map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))));
    return el('section', {},
      el('h4', { text: title }),
      el('div', { class: 'mono', text: line }),
      el('details', { open: true }, el('summary', { text: `headers (${msg.headers.length})` }), headers),
      this.body_(msg.body),
    );
  }

  body_(b) {
    const info = [`${bytes(b.size)}`, b.kind];
    if (b.encoding) info.push(`${b.encoding} (${bytes(b.raw)} on the wire)`);
    if (b.chunked) info.push('chunked');
    if (b.decodeError) info.push(`not decoded: ${b.decodeError}`);
    const view = el('div', { class: 'body-view' });
    const mode = el('select', { class: 'body-mode', title: 'Body view' },
      el('option', { value: 'decoded', text: 'decoded' }), el('option', { value: 'hex', text: 'hexadecimal' }));
    const show = () => view.replaceChildren(mode.value === 'hex' ? this.hex(b) : this.decoded(b));
    mode.addEventListener('input', show);
    show();
    return el('details', { open: b.size > 0 },
      el('summary', {}, `body: ${info.join(' · ')} `, b.size ? mode : null),
      view);
  }

  hex(b) {
    const data = fromB64(b.base64);
    return el('pre', { class: 'hex', text: hexdump(data) + (b.truncated ? `\n… (body of ${bytes(b.size)}, showing the first ${bytes(data.length)})` : '') });
  }

  decoded(b) {
    switch (b.kind) {
      case 'empty':
        return el('p', { class: 'dim', text: '(no body)' });
      case 'json':
        return el('pre', { class: 'json', text: b.text });
      case 'form':
        return el('table', { class: 'kv' }, ...b.fields.map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))));
      case 'multipart':
        return el('div', {}, ...b.parts.map((p, i) => el('div', { class: 'part' },
          el('div', { class: 'mono', text: `part ${i + 1}: name=${p.name ?? '-'} filename=${p.filename ?? '-'} type=${p.contentType ?? '-'} (${bytes(p.size)}, ${p.kind})` }),
          p.kind === 'form' ? this.decoded(p) : el('pre', { text: p.text }))));
      case 'binary':
        return el('div', {}, el('p', { class: 'dim', text: b.note ? `not decoded: ${b.note}` : 'unrecognised bytes' }), this.hex(b));
      default:
        return el('pre', { class: b.kind, text: b.text + (b.textTruncated ? '\n… (cut)' : '') });
    }
  }

  async export(what) {
    try {
      const data = await this.app.call(what);
      const ext = { har: 'har', 'tls-keylog': 'keys.txt', 'pcapng-keys': 'keys.pcapng' }[what] ?? 'pcapng';
      const mime = what === 'har' ? 'application/json' : what === 'tls-keylog' ? 'text/plain' : 'application/vnd.tcpdump.pcap';
      const name = `vetro-${stamp()}.${ext}`;
      download(data, name, mime);
      this.app.state.downloads.push({ what, name, size: data.length });
    } catch (e) {
      this.app.setStatus(`export failed: ${e.message}`);
    }
  }
}

// ---- Timeline ------------------------------------------------------------------

const INPUT_COLORS = { key: '#6cb6ff', pointer: '#d2a8ff', touch: '#d2a8ff', console: '#7ee787', file: '#ffa657', power: '#ff7b72', display: '#8a96a3', other: '#8a96a3' };
const EFFECT_COLORS = { http: '#79c0ff', dns: '#56d4dd', tls: '#e3b341', file: '#ffa657', console: '#8b949e' };

class TimelinePanel {
  constructor(app) {
    this.app = app;
    this.data = { inputs: [], effects: [], windowUs: 3e6 };
    for (const id of ['tl-http', 'tl-dns', 'tl-tls', 'tl-file', 'tl-console', 'tl-weak']) $(id).addEventListener('input', () => this.render());
    $('tl-window').addEventListener('change', () => app.call('window', { us: Math.max(1, Number($('tl-window').value)) * 1000 }));
    $('tl-clear').addEventListener('click', () => app.call('timeline-clear'));
    $('tl-list').addEventListener('click', (e) => {
      const go = e.target.closest('[data-goto]');
      if (go) return app.replay.gotoStep(Number(go.dataset.goto));
      const req = e.target.closest('[data-req]');
      if (req) {
        app.showTab('net');
        app.net.selectLive(Number(req.dataset.req));
      }
    });
  }

  update(t) {
    this.data = t;
    this.render();
  }

  shown(kind) {
    return $(`tl-${kind}`)?.checked ?? true;
  }

  render() {
    const t = this.data;
    const weak = $('tl-weak').checked;
    const showInput = (i) => weak || !i.weak;
    const byCause = new Map();
    const loose = [];
    for (const e of t.effects) {
      if (!this.shown(e.kind)) continue;
      if (e.cause !== null && showInput(t.inputs[e.cause])) {
        if (!byCause.has(e.cause)) byCause.set(e.cause, []);
        byCause.get(e.cause).push(e);
      } else if (e.cause === null || e.kind !== 'console') loose.push(e);
    }
    // Inputs (with their effects) and effects without a cause, in time order.
    const items = [
      ...t.inputs.filter(showInput).map((i) => ({ at: i.atUs, input: i })),
      ...loose.map((e) => ({ at: e.atUs, effect: e })),
    ].sort((a, b) => a.at - b.at || (a.input ? -1 : 1));
    const rr = this.app.replay.info;
    const canGo = (step) => rr && rr.sameMachine && step >= rr.startSteps && step <= rr.endSteps;
    const list = items.slice(-2000).map((it) => {
      if (it.effect) return this.effectRow(it.effect, false);
      const i = it.input;
      const effects = byCause.get(i.i) ?? [];
      return el('div', { class: 'tl-input', 'data-input': i.i },
        el('div', { class: 'tl-head' },
          el('span', { class: 'tl-time', text: guestTime(i.atUs) }),
          el('span', { class: 'badge', style: `background:${INPUT_COLORS[i.kind] ?? '#888'}`, text: i.kind }),
          el('span', { class: 'tl-label', text: i.label }),
          el('span', { class: 'dim', text: `instruction ${i.step}${effects.length ? ` · ${effects.length} effects` : ''}` }),
          canGo(i.step) ? el('button', { class: 'fsmall', 'data-goto': i.step, title: 'Replay up to this instruction: registers and memory of that moment', text: 'go here' }) : null),
        effects.length ? el('div', { class: 'tl-effects' }, ...effects.slice(0, 50).map((e) => this.effectRow(e, true)),
          effects.length > 50 ? el('div', { class: 'dim', text: `… ${effects.length - 50} more` }) : null) : null);
    });
    $('tl-list').replaceChildren(...(list.length ? list : [el('p', { class: 'dim', text: 'no inputs or effects so far' })]));
    $('tl-info').textContent = `${t.inputs.length} inputs · ${t.effects.length} effects · window ${duration(t.windowUs)}${t.dropped ? ` · ${t.dropped} dropped` : ''}`;
    this.track(t, showInput);
  }

  effectRow(e, nested) {
    const delay = nested && e.cause !== null ? ` +${duration(e.atUs - this.data.inputs[e.cause].atUs)}` : '';
    return el('div', { class: `tl-effect${nested ? '' : ' loose'}`, 'data-kind': e.kind },
      el('span', { class: 'tl-time', text: nested ? delay : guestTime(e.atUs) }),
      el('span', { class: 'badge', style: `background:${EFFECT_COLORS[e.kind] ?? '#888'}`, text: e.kind }),
      e.ref !== null ? el('a', { href: '#', 'data-req': e.ref, class: 'tl-label', text: e.label }) : el('span', { class: 'tl-label', text: e.label }),
      nested ? null : el('span', { class: 'dim', text: 'no cause' }));
  }

  /** Guest time axis: inputs on top, effects by type below. */
  track(t, showInput) {
    const svg = $('tl-track');
    const w = svg.clientWidth || 800;
    const lanes = ['http', 'dns', 'tls', 'file', 'console'];
    const h = 22 + lanes.length * 10;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('height', h);
    const times = [...t.inputs.map((i) => i.atUs), ...t.effects.map((e) => e.atUs)];
    if (!times.length) return svg.replaceChildren();
    const t0 = Math.min(...times);
    const span = Math.max(1, Math.max(...times) - t0);
    const x = (us) => 4 + ((us - t0) / span) * (w - 8);
    const ns = 'http://www.w3.org/2000/svg';
    const mk = (tag, a) => {
      const e = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(a)) e.setAttribute(k, v);
      return e;
    };
    const out = [mk('line', { x1: 0, x2: w, y1: 16, y2: 16, stroke: '#2c333b' })];
    for (const i of t.inputs) {
      if (!showInput(i)) continue;
      const l = mk('line', { x1: x(i.atUs), x2: x(i.atUs), y1: 2, y2: 16, stroke: INPUT_COLORS[i.kind] ?? '#888', 'stroke-width': i.weak ? 1 : 2 });
      l.append(Object.assign(document.createElementNS(ns, 'title'), { textContent: `${guestTime(i.atUs)} ${i.label}` }));
      out.push(l);
    }
    for (const e of t.effects) {
      if (!this.shown(e.kind)) continue;
      const c = mk('circle', { cx: x(e.atUs), cy: 22 + lanes.indexOf(e.kind) * 10, r: 3, fill: EFFECT_COLORS[e.kind] ?? '#888' });
      c.append(Object.assign(document.createElementNS(ns, 'title'), { textContent: `${guestTime(e.atUs)} ${e.label}` }));
      out.push(c);
    }
    const label = (tx, anchor, txt) => {
      const e = mk('text', { x: tx, y: 12, fill: '#8a96a3', 'font-size': 10, 'text-anchor': anchor });
      e.textContent = txt;
      return e;
    };
    out.push(label(w - 4, 'end', guestTime(t0 + span)), label(4, 'start', guestTime(t0)));
    svg.replaceChildren(...out);
  }
}

// ---- Recording and replay -------------------------------------------------------

const RR_TEXT = { Idle: 'stopped', Recording: 'recording', Replaying: 'replaying', Finished: 'replay identical', Diverged: 'replay differs' };

class ReplayPanel {
  constructor(app) {
    this.app = app;
    this.status = null;
    this.info = null;
    this.mode = 'live';
    this.verdict = null;
    this.paused = null;
    this.memory = null;
    $('rr-record').addEventListener('click', () => {
      if (this.status?.state === 'Recording') app.command('record-stop');
      else app.command('record-start', { keyframeEvery: Math.max(1, Number($('rr-kf').value)) * 1e6 });
    });
    $('rr-replay').addEventListener('click', () => {
      this.verdict = null;
      app.command('replay', { step: 0 });
    });
    $('rr-download').addEventListener('click', () => this.download());
    $('rr-load').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const buf = await f.arrayBuffer();
      e.target.value = '';
      app.command('load-log', { bytes: buf }, [buf]);
    });
    $('rr-goto').addEventListener('click', () => this.gotoStep(Number($('rr-step').value)));
    $('rr-continue').addEventListener('click', () => app.command('continue'));
    $('rr-read').addEventListener('click', () => this.readMemory());
    $('rr-events').addEventListener('click', (e) => {
      const go = e.target.closest('[data-goto]');
      if (go) this.gotoStep(Number(go.dataset.goto));
    });
  }

  gotoStep(step) {
    if (!Number.isFinite(step)) return;
    $('rr-step').value = String(step);
    this.app.showTab('replay');
    this.verdict = null;
    this.paused = null;
    this.app.command('replay', { step, pause: true });
  }

  async download() {
    try {
      const data = await this.app.call('log');
      if (!data.length) throw new Error('no recording');
      const name = `vetro-${stamp()}.vrec`;
      download(data, name);
      this.app.state.downloads.push({ what: 'log', name, size: data.length });
    } catch (e) {
      this.app.setStatus(`log not downloaded: ${e.message}`);
    }
  }

  async readMemory() {
    const va = $('rr-va').value.trim();
    const length = Math.min(Math.max(1, Number($('rr-len').value) || 256), 64 * 1024);
    try {
      const r = await this.app.call('memory', { va: BigInt(va).toString(), length });
      this.memory = r;
      $('rr-mem').textContent = r.bytes
        ? `${va} → physical ${r.pa ? `0x${r.pa}` : '?'}\n${hexdump(r.bytes, BigInt(va))}`
        : `address not readable: ${r.fault} (not mapped or outside RAM)`;
    } catch (e) {
      $('rr-mem').textContent = `invalid address: ${e.message}`;
    }
  }

  async refreshEvents() {
    const events = this.info ? await this.app.call('events') : [];
    // Only the commands (Enter, clicks, touches, ...): not the single characters.
    const user = events.filter((e) => e.user && !e.weak);
    $('rr-events').replaceChildren(...user.slice(-500).map((e) => el('div', { class: 'tl-head' },
      el('span', { class: 'tl-time', text: `instr. ${e.step}` }),
      el('span', { class: 'badge', style: `background:${INPUT_COLORS[e.kind] ?? '#888'}`, text: e.kind }),
      el('span', { class: 'tl-label', text: e.label }),
      this.info?.sameMachine ? el('button', { class: 'fsmall', 'data-goto': e.step, text: 'go here' }) : null)));
    $('rr-events-count').textContent = `${user.length} user commands out of ${events.length} events`;
  }

  update(msg) {
    const hadLog = this.info ? `${this.info.startSteps}/${this.info.endSteps}/${this.info.events}` : '';
    this.status = msg.status;
    this.info = msg.info;
    this.mode = msg.mode;
    const s = msg.status;
    const rec = s.state === 'Recording';
    $('rr-record').textContent = rec ? 'Stop' : 'Record';
    $('rr-record').classList.toggle('recording', rec);
    const live = msg.mode === 'live';
    $('rr-replay').disabled = !this.info?.sameMachine || rec;
    $('rr-download').disabled = !this.info || rec;
    $('rr-goto').disabled = !this.info?.sameMachine || rec;
    $('rr-continue').disabled = msg.mode !== 'paused';
    const parts = [];
    if (rec) parts.push(`recording: ${s.progress} inputs`);
    else if (msg.mode === 'replay') parts.push(`replay: event ${s.progress} of ${s.events}${msg.target !== null ? `, up to instruction ${msg.target}` : ''}`);
    else if (msg.mode === 'paused') parts.push(`stopped at instruction ${msg.steps}`);
    if (this.verdict) parts.push(this.verdict.text);
    if (this.info) {
      parts.push(`log: instructions ${this.info.startSteps}–${this.info.endSteps}, ${this.info.events} events, ${this.info.keyframes} keyframes` +
        `${msg.meta ? ` in OPFS (${bytes(msg.meta.sizes.reduce((a, b) => a + b, 0))})` : ''}${this.info.sameMachine ? '' : ', from another machine'}`);
    } else if (!rec) parts.push('no recording');
    $('rr-status').textContent = parts.join(' · ');
    $('rr-status').className = this.verdict?.ok === false ? 'err' : '';
    const now = this.info ? `${this.info.startSteps}/${this.info.endSteps}/${this.info.events}` : '';
    if (now !== hadLog && live) this.refreshEvents();
    this.app.state.rr = { ...msg, verdict: this.verdict, paused: this.paused };
    if (this.app.timeline) this.app.timeline.render();
  }

  onPaused(msg) {
    this.paused = msg;
    $('rr-regs').textContent = msg.registers;
    const vbar = /vbar_el1\s+([0-9a-f]+)/.exec(msg.registers);
    if (vbar && !$('rr-va').value) $('rr-va').value = `0x${vbar[1]}`;
    this.app.state.rr = { ...this.app.state.rr, paused: msg };
    if ($('rr-va').value) this.readMemory();
  }

  onEnded(msg) {
    const ok = msg.status.state === 'Finished';
    this.verdict = ok
      ? { ok, text: `replay identical: same state at instruction ${msg.steps}` }
      : { ok, text: `replay differs: ${msg.status.message}` };
    this.app.state.rr = { ...this.app.state.rr, verdict: this.verdict };
  }
}

// ---- Out-of-band Memory Scanner (GameGuardian / Cheat Engine style) ----------

/** After an app is opened, how often and how many times its process is looked for. */
export const APP_WAIT_MS = 2000;
export const APP_WAIT_TRIES = 30;
/** A process list older than this is read again when the box opens with stopped apps in it. */
export const PROCESSES_STALE_MS = 5000;

/** True if process `p` belongs to package `pkg` (its main process or a `:service` one). */
export function isProcessOf(p, pkg) {
  if (p.name.split(':')[0] === pkg) return true;
  // The full name could not be read: the kernel's comm is the last 15 characters.
  return p.name === p.comm && p.uid >= 10000 && p.comm.length === 15 && pkg.endsWith(p.comm);
}

/** The installed apps (`Map` package -> name) with no process in `processes`, as list rows. */
export function stoppedApps(installed, processes) {
  return [...installed].filter(([pkg]) => !processes.some((p) => isProcessOf(p, pkg)))
    .map(([pkg, label]) => ({ stopped: true, pid: 0, uid: 10000, comm: '', name: pkg, label }))
    .sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()));
}

class MemoryPanel {
  constructor(app) {
    this.app = app;
    this.processes = [];
    this.filteredProcesses = [];
    this.installedApps = new Map();
    this.selectedProc = null;
    this.comboOpen = false;
    this.highlightIdx = -1;
    this.paused = false;
    this.hasScan = false;
    this.activePid = 0;
    this.activeType = 'any';
    this.hits = [];
    /** What the process box is filtered by (its text may be the selected process's label). */
    this.query = '';
    this.loadedAt = 0;
    /** Packages opened and not yet seen running. */
    this.opening = new Set();
    /** The package to select once it runs: the last one opened from this list. */
    this.pickWhenRunning = null;
    if (!$('tab-mem')) return;

    const togglePause = () => {
      app.command(this.paused ? 'vm-resume' : 'vm-pause');
    };
    $('mem-pause').addEventListener('click', togglePause);
    $('vm-pause')?.addEventListener('click', togglePause);
    $('mem-proc-refresh').addEventListener('click', () => this.loadProcesses());
    const procInput = $('mem-proc-input');
    const procToggle = $('mem-proc-toggle');
    procInput.addEventListener('focus', () => {
      procInput.select();
      this.openCombo('');
    });
    procInput.addEventListener('click', () => {
      if (!this.comboOpen) {
        procInput.select();
        this.openCombo('');
      }
    });
    procInput.addEventListener('input', () => {
      this.openCombo(procInput.value);
    });
    procInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!this.comboOpen) this.openCombo('');
        if (this.filteredProcesses.length) {
          this.highlightIdx = (this.highlightIdx + 1) % this.filteredProcesses.length;
          this.syncComboHighlight();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!this.comboOpen) this.openCombo('');
        if (this.filteredProcesses.length) {
          this.highlightIdx = (this.highlightIdx - 1 + this.filteredProcesses.length) % this.filteredProcesses.length;
          this.syncComboHighlight();
        }
      } else if (e.key === 'Enter' && this.comboOpen) {
        e.preventDefault();
        const pick = this.filteredProcesses[Math.max(0, this.highlightIdx)];
        if (pick) this.pick(pick);
      } else if (e.key === 'Escape' && this.comboOpen) {
        e.preventDefault();
        this.closeCombo(true);
      }
    });
    procToggle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (this.comboOpen) this.closeCombo(true);
      else {
        procInput.focus();
        procInput.select();
        this.openCombo('');
      }
    });
    document.addEventListener('mousedown', (e) => {
      if (this.comboOpen && !$('mem-proc-combo')?.contains(e.target)) this.closeCombo(true);
    });
    $('mem-new').addEventListener('click', () => this.scan('new'));
    $('mem-exact').addEventListener('click', () => this.scan('exact'));
    $('mem-changed').addEventListener('click', () => this.scan('changed'));
    $('mem-unchanged').addEventListener('click', () => this.scan('unchanged'));
    $('mem-inc').addEventListener('click', () => this.scan('increased'));
    $('mem-dec').addEventListener('click', () => this.scan('decreased'));
    $('mem-refresh').addEventListener('click', () => this.scan('refresh'));
    $('mem-clear').addEventListener('click', () => this.reset());
    $('mem-hex-close').addEventListener('click', () => { $('mem-hex-box').hidden = true; });
    $('mem-val').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.scan(this.hasScan ? 'exact' : 'new');
      }
    });
  }

  /** A row chosen: a running process is selected, a stopped app is opened. */
  pick(p) {
    if (p.stopped) this.openStopped(p.name);
    else this.selectProcess(p);
  }

  installedLabel(p) {
    const base = p.name.split(':')[0];
    return this.installedApps.get(p.name) ?? this.installedApps.get(base) ?? null;
  }

  isInstalledProc(p) {
    return this.installedLabel(p) !== null;
  }

  sortProcesses() {
    this.processes.sort((a, b) => {
      const ua = this.isInstalledProc(a) ? 1 : 0;
      const ub = this.isInstalledProc(b) ? 1 : 0;
      if (ub !== ua) return ub - ua;
      const aa = a.uid >= 10000 ? 1 : 0;
      const ab = b.uid >= 10000 ? 1 : 0;
      if (ab !== aa) return ab - aa;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.pid - b.pid);
    });
  }

  setInstalledApps(map) {
    this.installedApps = new Map(map ?? []);
    if (this.processes.length) {
      this.sortProcesses();
      this.renderProcessOptions();
    }
  }

  formatProcLabel(p) {
    const friendly = this.installedLabel(p);
    return friendly && !p.name.toLowerCase().includes(friendly.toLowerCase())
      ? `[${p.pid}] ${friendly} (${p.name})`
      : `[${p.pid}] ${p.name}`;
  }

  selectProcess(p) {
    this.pickWhenRunning = null;
    this.selectedProc = p;
    $('mem-proc-input').value = this.formatProcLabel(p);
    this.closeCombo(false);
  }

  /** The rows in order: installed apps that run, installed apps that do not, the rest. */
  rows() {
    if (!this.processes.length) return [];
    const stopped = stoppedApps(this.installedApps, this.processes);
    const first = this.processes.findIndex((p) => !this.isInstalledProc(p));
    const at = first < 0 ? this.processes.length : first;
    return [...this.processes.slice(0, at), ...stopped, ...this.processes.slice(at)];
  }

  openCombo(query, { keep = false } = {}) {
    const listEl = $('mem-proc-list');
    if (!listEl) return;
    const wasOpen = this.comboOpen;
    const before = keep ? this.filteredProcesses[this.highlightIdx] : null;
    this.comboOpen = true;
    this.query = String(query ?? '');
    $('mem-proc-input')?.setAttribute('aria-expanded', 'true');
    const q = String(query ?? '').trim().toLowerCase();
    const rows = this.rows();
    this.filteredProcesses = q
      ? rows.filter((p) => {
        const friendly = this.installedLabel(p);
        const tag = p.stopped ? 'installed not running' : friendly ? 'installed' : (p.uid >= 10000 ? 'app' : 'sys');
        return p.name.toLowerCase().includes(q)
          || p.comm.toLowerCase().includes(q)
          || (friendly && friendly.toLowerCase().includes(q))
          || (!p.stopped && String(p.pid).includes(q))
          || tag.includes(q);
      })
      : rows;
    // A list read again under the visitor's eyes keeps its highlight and its place.
    const same = before ? this.filteredProcesses.findIndex((p) => p.name === before.name && (p.pid === before.pid || !before.pid)) : -1;
    this.highlightIdx = same >= 0 ? same : this.filteredProcesses.length ? 0 : -1;
    const scrolled = keep ? listEl.scrollTop : 0;
    this.renderProcessList();
    listEl.hidden = false;
    listEl.scrollTop = scrolled;
    // An app shown as not running may have been started on the phone since.
    if (!wasOpen && this.filteredProcesses.some((p) => p.stopped) && performance.now() - this.loadedAt > PROCESSES_STALE_MS) {
      this.loadProcesses({ quiet: true });
    }
  }

  closeCombo(restoreLabel) {
    this.comboOpen = false;
    $('mem-proc-input')?.setAttribute('aria-expanded', 'false');
    const listEl = $('mem-proc-list');
    if (listEl) listEl.hidden = true;
    if (restoreLabel && $('mem-proc-input')) {
      $('mem-proc-input').value = this.selectedProc ? this.formatProcLabel(this.selectedProc) : '';
    }
  }

  renderProcessList() {
    const listEl = $('mem-proc-list');
    if (!listEl) return;
    listEl.textContent = '';
    if (!this.filteredProcesses.length) {
      const empty = el('li', {
        class: 'mem-combo-empty',
        text: this.processes.length ? 'No matching process or installed app' : 'Click "Refresh processes" to load running processes',
      });
      listEl.append(empty);
      return;
    }
    for (let i = 0; i < this.filteredProcesses.length; i++) {
      const p = this.filteredProcesses[i];
      if (p.stopped) {
        listEl.append(this.stoppedRow(p, i));
        continue;
      }
      const friendly = this.installedLabel(p);
      const isUser = friendly !== null;
      const tag = isUser ? 'user' : (p.uid >= 10000 ? 'app' : 'sys');
      const tagText = isUser ? 'installed' : tag;
      const displayName = friendly && !p.name.toLowerCase().includes(friendly.toLowerCase())
        ? `${friendly} · ${p.name}`
        : p.name;
      const cls = [
        'mem-combo-item',
        isUser ? 'user-app' : '',
        i === this.highlightIdx ? 'active' : '',
        this.selectedProc?.pid === p.pid ? 'selected' : '',
      ].filter(Boolean).join(' ');
      const li = el('li', { class: cls, role: 'option', 'data-idx': i },
        el('span', { class: `mem-combo-tag ${tag}`, text: tagText }),
        el('span', { class: 'mem-combo-name', text: displayName, title: p.name }),
        el('span', { class: 'mem-combo-pid', text: `#${p.pid}` }),
      );
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this.selectProcess(p);
      });
      li.addEventListener('mouseenter', () => {
        this.highlightIdx = i;
        this.syncComboHighlight(false);
      });
      listEl.append(li);
    }
  }

  /** An installed app that is not running: greyed, with Open. */
  stoppedRow(p, i) {
    const opening = this.opening.has(p.name);
    const open = el('button', { type: 'button', class: 'fsmall mem-combo-open', tabindex: '-1', text: opening ? 'Opening…' : 'Open', disabled: opening, title: `Open ${p.label} on the phone` });
    const li = el('li', { class: `mem-combo-item stopped${i === this.highlightIdx ? ' active' : ''}`, role: 'option', 'data-idx': i, 'data-package': p.name },
      el('span', { class: 'mem-combo-tag stopped', text: 'not running' }),
      el('span', { class: 'mem-combo-name', text: p.label.toLowerCase() === p.name.toLowerCase() ? p.name : `${p.label} · ${p.name}`, title: p.name }),
      open,
    );
    li.addEventListener('mousedown', (e) => {
      // Keeps the focus in the box, so the list stays open.
      e.preventDefault();
      if (e.target !== open) $('mem-status').textContent = `${p.label} is installed but not running: open it to scan its memory.`;
    });
    open.addEventListener('click', () => this.openStopped(p.name));
    li.addEventListener('mouseenter', () => {
      this.highlightIdx = i;
      this.syncComboHighlight(false);
    });
    return li;
  }

  /** Opens an installed app from the list; it is selected once it runs. */
  async openStopped(pkg) {
    if (this.opening.has(pkg)) return;
    const label = this.installedApps.get(pkg) ?? pkg;
    this.opening.add(pkg);
    this.pickWhenRunning = pkg;
    if (this.comboOpen) this.openCombo(this.query, { keep: true });
    $('mem-status').textContent = `Opening ${label} on the phone…`;
    try {
      await this.app.openApp(pkg); // the page calls appOpened
    } catch (e) {
      this.opening.delete(pkg);
      if (this.comboOpen) this.openCombo(this.query, { keep: true });
      $('mem-status').textContent = `${label} was not opened: ${e.message}`;
    }
  }

  /**
   * An app was opened from the page (its card, this list): the process list
   * is read again until the app is in it, APP_WAIT_TRIES times at most.
   * Nothing to do while the scanner has not been used.
   */
  async appOpened(pkg) {
    if (!this.processes.length || this.watched === pkg) return;
    this.watched = pkg;
    const label = this.installedApps.get(pkg) ?? pkg;
    const find = () => this.processes.find((p) => p.name === pkg) ?? this.processes.find((p) => isProcessOf(p, pkg));
    let found = null;
    for (let i = 0; i < APP_WAIT_TRIES && this.watched === pkg; i++) {
      if (i) await new Promise((ok) => setTimeout(ok, APP_WAIT_MS));
      await this.loadProcesses({ quiet: true });
      found = find();
      if (found) break;
    }
    this.opening.delete(pkg);
    if (this.watched === pkg) this.watched = null;
    const wanted = this.pickWhenRunning === pkg;
    if (found && wanted) {
      this.selectProcess(found);
      $('mem-status').textContent = `${label} is running (PID ${found.pid}) and selected: enter a value and run a New scan.`;
    } else {
      if (this.comboOpen) this.openCombo(this.query, { keep: true });
      if (!found && wanted) $('mem-status').textContent = `${label} was opened, but its process did not appear: check the phone's screen, then click Refresh processes.`;
    }
  }

  syncComboHighlight(scroll = true) {
    const items = $('mem-proc-list')?.querySelectorAll('.mem-combo-item');
    if (!items) return;
    items.forEach((elItem, i) => elItem.classList.toggle('active', i === this.highlightIdx));
    if (scroll && this.highlightIdx >= 0 && items[this.highlightIdx]) {
      items[this.highlightIdx].scrollIntoView({ block: 'nearest' });
    }
  }

  onVmPaused(msg) {
    this.paused = !!msg.paused;
    for (const id of ['vm-pause', 'mem-pause']) {
      const btn = $(id);
      if (!btn) continue;
      btn.setAttribute('aria-pressed', String(this.paused));
      btn.textContent = this.paused ? '▶ Play' : '⏸ Pause';
    }
    if ($('mem-status')) {
      const note = this.paused ? `Phone paused at instruction ${msg.steps.toLocaleString()}.` : 'Phone resumed.';
      if (!this.hasScan) $('mem-status').textContent = note;
    }
  }

  setRefineEnabled(on) {
    for (const id of ['mem-exact', 'mem-changed', 'mem-unchanged', 'mem-inc', 'mem-dec', 'mem-refresh']) {
      const b = $(id);
      if (b) b.disabled = !on;
    }
  }

  /** Reads the running processes; `quiet`: the status line is left as it is. */
  async loadProcesses({ quiet = false } = {}) {
    if (!$('mem-status') || this.loadingProcs) return;
    this.loadingProcs = true;
    const say = (text) => { if (!quiet) $('mem-status').textContent = text; };
    say('Loading kernel symbols & running processes…');
    try {
      const r = await this.app.call('mem-processes');
      if (!r?.ok) {
        say(`Could not read processes: ${r?.error ?? 'unknown error'}`);
        return;
      }
      this.processes = r.processes ?? [];
      this.loadedAt = performance.now();
      this.sortProcesses();
      this.renderProcessOptions();
      say(`${this.processes.length} running processes loaded.`);
    } catch (e) {
      say(`Error: ${e.message}`);
    } finally {
      this.loadingProcs = false;
    }
  }

  renderProcessOptions() {
    if (this.selectedProc) {
      const still = this.processes.find((p) => p.pid === this.selectedProc.pid);
      this.selectedProc = still ?? null;
    }
    if (!this.selectedProc && this.processes.length) {
      this.selectedProc = this.processes[0];
    }
    const inp = $('mem-proc-input');
    if (inp && !this.comboOpen) {
      inp.value = this.selectedProc ? this.formatProcLabel(this.selectedProc) : '';
    }
    if (this.comboOpen) this.openCombo(this.query, { keep: true });
  }

  async scan(mode) {
    const pid = this.selectedProc?.pid ?? 0;
    if (!pid) {
      $('mem-status').textContent = 'Select a process first (click Refresh processes if the list is empty).';
      return;
    }
    const valType = $('mem-type').value;
    const writableOnly = $('mem-writable').checked;
    let bytes = null;
    if (mode === 'new' || mode === 'exact') {
      try {
        bytes = Array.from(encodeMemValue(valType, $('mem-val').value));
      } catch (e) {
        $('mem-status').textContent = `Invalid value: ${e.message}`;
        return;
      }
    }
    const t0 = performance.now();
    $('mem-status').textContent = mode === 'new' ? `Scanning PID ${pid}…` : `Refining (${mode})…`;
    try {
      const r = await this.app.call('mem-scan', { pid, valType, mode, writableOnly, bytes });
      if (!r?.ok) {
        $('mem-status').textContent = `Scan failed: ${r?.error ?? 'unknown error'}`;
        return;
      }
      this.hasScan = true;
      this.activePid = pid;
      this.activeType = valType;
      this.hits = r.hits ?? [];
      this.setRefineEnabled(this.hits.length > 0);
      const ms = (performance.now() - t0).toFixed(0);
      const scanned = r.scannedBytes ? ` · scanned ${(r.scannedBytes / 2 ** 20).toFixed(1)} MiB` : '';
      const trunc = r.truncated ? ' (capped at 200,000)' : '';
      const shown = r.total > this.hits.length ? ` (showing first ${this.hits.length})` : '';
      $('mem-status').textContent = `${r.total.toLocaleString()} match${r.total === 1 ? '' : 'es'}${trunc}${shown}${scanned} in ${ms} ms`;
      this.renderHits();
    } catch (e) {
      $('mem-status').textContent = `Scan error: ${e.message}`;
    }
  }

  renderHits() {
    const tbody = $('mem-tbody');
    tbody.textContent = '';
    for (const h of this.hits) {
      const rowType = h.type || this.activeType;
      const tr = document.createElement('tr');
      const tdAddr = el('td', { class: 'mono', text: h.va });
      const tdType = el('td', { class: 'mono dim', text: rowType });
      const tdReg = el('td', { class: 'dim mem-region', text: h.region, title: h.region });
      const tdPrev = el('td', { class: 'mono dim', text: h.prev });
      const tdCur = el('td', { class: 'mono', text: h.cur });

      const tdEdit = document.createElement('td');
      tdEdit.className = 'mem-edit-cell';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.name = 'mem-edit';
      inp.className = 'mem-edit-input';
      inp.setAttribute('aria-label', `New value for ${h.va}`);
      inp.value = h.cur;
      const setBtn = el('button', { type: 'button', class: 'fsmall', text: 'Set' });
      setBtn.addEventListener('click', async () => {
        try {
          const bytes = Array.from(encodeMemValue(rowType, inp.value));
          const r = await this.app.call('mem-write', { pid: this.activePid, va: h.va, bytes });
          if (!r?.ok) {
            $('mem-status').textContent = `Write failed at ${h.va} (page unmapped?)`;
            return;
          }
          tdPrev.textContent = tdCur.textContent;
          tdCur.textContent = inp.value.trim();
          h.cur = inp.value.trim();
          $('mem-status').textContent = `Wrote ${h.cur} (${rowType}) to ${h.va} in PID ${this.activePid}`;
        } catch (e) {
          $('mem-status').textContent = `Invalid value: ${e.message}`;
        }
      });
      tdEdit.append(inp, setBtn);

      const tdFreeze = document.createElement('td');
      const fchk = document.createElement('input');
      fchk.type = 'checkbox';
      fchk.name = 'mem-freeze';
      fchk.setAttribute('aria-label', `Freeze ${h.va}`);
      fchk.checked = !!h.frozen;
      fchk.title = 'Keep writing this value while the phone runs';
      fchk.addEventListener('change', async () => {
        try {
          const bytes = fchk.checked ? Array.from(encodeMemValue(rowType, inp.value)) : null;
          const r = await this.app.call('mem-freeze', { pid: this.activePid, va: h.va, bytes, enable: fchk.checked });
          h.frozen = fchk.checked;
          $('mem-status').textContent = fchk.checked ? `Frozen ${h.va} (${rowType}) = ${inp.value.trim()} (${r.count} active)` : `Unfrozen ${h.va} (${r.count} active)`;
        } catch (e) {
          fchk.checked = false;
          $('mem-status').textContent = `Freeze failed: ${e.message}`;
        }
      });
      tdFreeze.append(fchk);

      const tdView = document.createElement('td');
      const hexBtn = el('button', { type: 'button', class: 'fsmall', text: 'Hex' });
      hexBtn.addEventListener('click', () => this.showHex(h.va));
      tdView.append(hexBtn);

      tr.append(tdAddr, tdType, tdReg, tdPrev, tdCur, tdEdit, tdFreeze, tdView);
      tbody.append(tr);
    }
  }

  async showHex(vaHex) {
    const base = (BigInt(vaHex) & ~15n) - 32n;
    const va = base > 0n ? base : 0n;
    const r = await this.app.call('mem-read', { pid: this.activePid, va: `0x${va.toString(16)}`, length: 128 });
    if (!r?.ok) {
      $('mem-status').textContent = `Hex read failed: ${r?.error ?? 'unreadable'}`;
      return;
    }
    const bytes = [];
    for (let i = 0; i < r.hex.length; i += 2) bytes.push(parseInt(r.hex.slice(i, i + 2), 16));
    const lines = [];
    for (let off = 0; off < bytes.length; off += 16) {
      const row = bytes.slice(off, off + 16);
      const addr = `0x${(va + BigInt(off)).toString(16).padStart(12, '0')}`;
      const hex = row.map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
      const asc = row.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
      lines.push(`${addr}  ${hex}  |${asc}|`);
    }
    $('mem-hex-title').textContent = `Hex viewer · PID ${this.activePid} around ${vaHex}`;
    $('mem-hex').textContent = lines.join('\n');
    $('mem-hex-box').hidden = false;
  }

  async reset() {
    await this.app.call('mem-clear', { clearFreezes: true }).catch(() => {});
    this.hasScan = false;
    this.hits = [];
    this.setRefineEnabled(false);
    $('mem-tbody').textContent = '';
    $('mem-hex-box').hidden = true;
    $('mem-status').textContent = 'Scan results and freezes cleared.';
  }
}

// ---- Together ----------------------------------------------------------------------

export class AnalysisPanels {
  /**
   * `post(msg, transfer)`: sends to the Worker; `setStatus(text)`: the
   * status bar of the page; `openApp(pkg)`: opens an installed app on the
   * phone (a Promise).
   */
  constructor({ post, setStatus, openApp }) {
    this.post = post;
    this.setStatus = setStatus;
    this.openApp = openApp;
    this.pending = new Map();
    this.id = 0;
    this.state = { requests: null, timeline: null, capture: null, rr: null, downloads: [], replayStarted: null, replayEnded: null, vmPaused: false };
    this.net = new NetPanel(this);
    this.replay = new ReplayPanel(this);
    this.timeline = new TimelinePanel(this);
    this.mem = new MemoryPanel(this);
    for (const b of document.querySelectorAll('#tabs [data-tab]')) b.addEventListener('click', () => this.showTab(b.dataset.tab));
    window.vetroAnalysis = {
      state: () => this.state,
      detail: () => this.net.detail,
      select: (i) => this.net.selectLive(i),
      mem: () => this.mem,
      // A read in the Worker (tests: `tls-streams`, ADR 0092).
      call: (op, args = {}) => this.call(op, args),
    };
  }

  showTab(name) {
    for (const b of document.querySelectorAll('#tabs [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const t of document.querySelectorAll('#analysis-box .tab')) t.hidden = t.id !== `tab-${name}`;
    if (name === 'timeline') this.timeline.render();
    if (name === 'mem' && this.mem.processes.length === 0) this.mem.loadProcesses();
  }

  /** A read in the Worker: a Promise of the result. */
  call(op, args = {}) {
    return new Promise((ok, ko) => {
      const id = ++this.id;
      this.pending.set(id, { ok, ko });
      this.post({ type: 'inspect', id, op, ...args });
    });
  }

  command(op, args = {}, transfer = []) {
    this.post({ type: 'rr', op, ...args }, transfer);
  }

  /** A message from the Worker; true if it was for these panels. */
  onMessage(msg) {
    switch (msg.type) {
      case 'analysis':
        this.state.requests = msg.requests;
        this.state.timeline = msg.timeline;
        this.state.capture = msg.capture;
        this.net.update(msg.requests, msg.capture);
        this.timeline.update(msg.timeline);
        return true;
      case 'tls':
        this.state.tls = msg.state;
        this.net.updateTls(msg.state);
        return true;
      case 'inspect-reply': {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.ok) p?.ok(msg.result);
        else p?.ko(new Error(msg.error));
        return true;
      }
      case 'rr':
        this.replay.update(msg);
        return true;
      case 'paused':
        this.replay.onPaused(msg);
        return true;
      case 'vm-paused':
        this.state.vmPaused = !!msg.paused;
        this.mem.onVmPaused(msg);
        return true;
      case 'replay-started':
        this.state.replayStarted = msg;
        return true;
      case 'replay-ended':
        this.state.replayEnded = msg;
        this.replay.onEnded(msg);
        return true;
      case 'rr-error':
        // A recording refused for lack of memory (ADR 0109): the sentence
        // alone, the module's reason on hover.
        this.replay.verdict = { ok: false, text: msg.refused ? msg.message : `${msg.op}: ${msg.message}` };
        $('rr-status').title = msg.detail ?? '';
        if (msg.refused) this.state.recordRefused = msg;
        return true;
      default:
        return false;
    }
  }
}
