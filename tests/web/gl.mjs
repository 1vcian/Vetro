// Accelerated graphics (ADR 0037): the gfxstream decoder's op stream runs on
// WebGL2 in headless Chrome and draws what the guest asked for.
//
//   node tests/web/gl.mjs [--recording=FILE]
//
// 1. The synthetic scene (crates/vetro-gfxstream/src/guest.rs, `scene`),
//    encoded like the guest's gfxstream libraries encode it and recorded by
//    `cargo run -p vetro-gfxstream --example scene`, is replayed with
//    web/app/gl.mjs on Chrome's SwiftShader WebGL2 (the same rasteriser on
//    every host); the window's ColorBuffer, read back into guest memory by
//    the recorded TRANSFER_FROM_HOST, must equal the expected image
//    (quadrant colors, a BGRA CPU buffer sampled as an external texture).
//    The same for an OpenGL ES 1 frame (`scene_es1`, ADR 0053): the
//    fixed-function pipeline drawn by generated programs.
// 2. With --recording=FILE (a `vetro boot --gpu=gfxstream --gl-record=FILE`
//    run), the whole guest session is replayed: no op may fail, the frames
//    are counted and the last one is written to FILE.png.
// 3. Graphics diagnostics (ADR 0071): a capture's keyframe taken in the
//    middle of a session, followed by the guest's next batches, replays on a
//    fresh context to the expected window, also wrapped in the gzip capture
//    file; a failing op is found by the per-batch check and named with its
//    arguments, once per kind; the cost of the checks is measured.
// 4. The graphics mode the app chooses (no image needed: the Worker decides
//    before it fetches the image): `&gpu=webgl` on a Chrome with WebGL2 ->
//    'webgl'; without `gpu=` -> DEFAULT_GPU (web/node/android.mjs); on a Chrome
//    without WebGL2 in its Workers (getContext('webgl2') gives null, as
//    where the GPU is blocklisted) -> 'swiftshader' by itself,
//    with the reason, for both.
// Also checks that web/node/android.mjs and vetro-machine agree on the boot
// parameters of the accelerated path.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { GFXSTREAM_PARAMS } from '../../web/node/android.mjs';
import { check, Fail, root, run } from './lib.mjs';

const arg = (name, def) => {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};

/** PNG of RGBA rows from the top. */
function png(width, height, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

run(async () => {
  // Boot parameters: the JS copy must match vetro-machine's.
  const rs = readFileSync(join(root, 'crates/vetro-machine/src/android/mod.rs'), 'utf8');
  const m = /pub const GFXSTREAM_PARAMS: &str = "([^"]*)";/s.exec(rs);
  check(m && m[1].replace(/\\\n/g, '').replace(/\s+/g, ' ') === GFXSTREAM_PARAMS, `GFXSTREAM_PARAMS differ:\n  rust: ${m?.[1]}\n  js:   ${GFXSTREAM_PARAMS}`);

  const out = join(root, 'target/gl');
  execFileSync('cargo', ['run', '-q', '-p', 'vetro-gfxstream', '--example', 'scene', '--', out], { cwd: root, stdio: 'inherit' });

  const chrome = findChrome();
  if (!chrome) {
    const msg = 'SKIP: Chrome not found (VETRO_CHROME): accelerated rendering not tried';
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail(msg);
    console.log(msg);
    return;
  }
  const recording = arg('recording', null);
  const mounts = [['/app/', join(root, 'web/app')], ['/data/', out]];
  if (recording) mounts.push(['/rec/', join(recording, '..')]);
  const srv = await serve({ mounts, isolation: false });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const { page } = await openPage(cdp, `${srv.url}/app/index.html?advanced=1`);
    await page.waitFor('page', () => page.eval("document.readyState === 'complete'"), 30_000);
    const r = await page.eval(`(async () => {
      const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
      const canvas = new OffscreenCanvas(64, 64);
      let frames = 0;
      const exec = new WebGlExecutor(canvas, (b) => { frames++; b.close(); });
      const renderer = exec.gl.getParameter(exec.gl.RENDERER);
      const bytes = new Uint8Array(await (await fetch('/data/scene.bin')).arrayBuffer());
      const expected = new Uint8Array(await (await fetch('/data/scene-expected.rgba')).arrayBuffer());
      let last = null;
      const batches = replayRecording(exec, bytes, { onBatch: (o) => { if (o.length) last = o.slice(); } });
      let bad = 0, first = null;
      for (let i = 0; i < expected.length; i++) {
        if (Math.abs(expected[i] - (last?.[i] ?? -99)) > 2) {
          bad++;
          if (first === null) first = { i, want: expected[i], got: last?.[i] };
        }
      }
      return { renderer, batches, frames, bad, first, log: exec.log, stats: exec.stats, got: last ? Array.from(last) : null, errors: exec.errorReport() };
    })()`);
    console.log(`WebGL2 renderer: ${r.renderer}; ${r.batches} batches, ${r.stats.ops} ops, ${r.frames} frame(s)`);
    if (r.got) writeFileSync(join(out, 'scene.png'), png(64, 64, Uint8Array.from(r.got)));
    check(r.log.length === 0, `executor errors: ${r.log.join('\n')}`);
    check(r.errors.checks === r.batches && r.errors.kinds.length === 0, `GL error checks on the scene: ${JSON.stringify(r.errors)}`);
    check(r.frames === 1, `expected one presented frame, got ${r.frames}`);
    check(r.bad === 0, `scene differs from the expected image in ${r.bad} bytes (first: ${JSON.stringify(r.first)}); see target/gl/scene.png`);
    console.log('synthetic scene: identical to the expected image (clears, scissor, BGRA buffer as external texture, client-side arrays)');

    // OpenGL ES 1 (ADR 0053): fixed-function frames drawn by generated
    // programs on the same WebGL2 context type.
    for (const [name, what] of [
      ['scene-es1', 'matrices, GL_FIXED and color arrays, LUMINANCE texture with GENERATE_MIPMAP, alpha test'],
      ['scene-es1-lit', 'a directional light set in a rotated frame, material, color material, GL_NORMALIZE'],
      ['scene-es1-combine', 'GL_COMBINE INTERPOLATE and REPLACE, a clip plane set under a translated modelview'],
    ]) {
      const es1 = await page.eval(`(async () => {
        const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
        let frames = 0;
        const exec = new WebGlExecutor(new OffscreenCanvas(64, 64), (b) => { frames++; b.close(); });
        const bytes = new Uint8Array(await (await fetch('/data/${name}.bin')).arrayBuffer());
        const expected = new Uint8Array(await (await fetch('/data/${name}-expected.rgba')).arrayBuffer());
        let last = null;
        replayRecording(exec, bytes, { onBatch: (o) => { if (o.length) last = o.slice(); } });
        let bad = 0, first = null;
        for (let i = 0; i < expected.length; i++) {
          if (Math.abs(expected[i] - (last?.[i] ?? -99)) > 2) { bad++; if (first === null) first = { i, want: expected[i], got: last?.[i] }; }
        }
        return { bad, first, frames, log: exec.log, got: last ? Array.from(last) : null };
      })()`);
      if (es1.got) writeFileSync(join(out, `${name}.png`), png(64, 64, Uint8Array.from(es1.got)));
      check(es1.log.length === 0, `executor errors in ${name}: ${es1.log.join('\n')}`);
      check(es1.frames === 1, `${name}: expected one presented frame, got ${es1.frames}`);
      check(es1.bad === 0, `${name} differs in ${es1.bad} bytes (first: ${JSON.stringify(es1.first)}); see target/gl/${name}.png`);
      console.log(`OpenGL ES 1, ${name}: identical (${what})`);
    }

    // Snapshot with GPU resources: phase A in WebGL gives the read-back
    // contents, phase B (Rust) saves with them and restores into a new
    // renderer, which the guest then uses to redraw; replayed on a fresh
    // WebGL2 context, the window must be the expected one. A save reads back
    // one item per batch (ADR 0088 step 2): phase A hands over every one of
    // the save's batches, in order (ADR 0096; the last batch alone gave
    // phase B one item's bytes and zeros for the rest).
    execFileSync('cargo', ['run', '-q', '-p', 'vetro-gfxstream', '--example', 'snapshot', '--', 'save', out], { cwd: root, stdio: 'inherit' });
    const outs = await page.eval(`(async () => {
      const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
      const exec = new WebGlExecutor(new OffscreenCanvas(64, 64), (b) => b.close());
      const bytes = new Uint8Array(await (await fetch('/data/snap-a.bin')).arrayBuffer());
      const { from } = await (await fetch('/data/snap-a-save.json')).json();
      const reads = [];
      let batches = 0;
      replayRecording(exec, bytes, { onBatch: (o, i) => { batches++; if (i >= from) for (const b of o) reads.push(b); } });
      exec.gl.getExtension('WEBGL_lose_context')?.loseContext();
      return { bytes: reads, batches: batches - from, log: exec.log };
    })()`);
    check(outs.batches > 1, `phase A: ${outs.batches} readback batch(es), expected one per item`);
    check(outs.log.length === 0, `executor errors in phase A: ${outs.log.join('\n')}`);
    writeFileSync(join(out, 'snap-outs.bin'), Uint8Array.from(outs.bytes));
    execFileSync('cargo', ['run', '-q', '-p', 'vetro-gfxstream', '--example', 'snapshot', '--', 'restore', out, join(out, 'snap-outs.bin')], { cwd: root, stdio: 'inherit' });
    const s = await page.eval(`(async () => {
      const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
      let frames = 0;
      const exec = new WebGlExecutor(new OffscreenCanvas(64, 64), (b) => { frames++; b.close(); });
      const bytes = new Uint8Array(await (await fetch('/data/snap-b.bin')).arrayBuffer());
      const expected = new Uint8Array(await (await fetch('/data/snap-expected.rgba')).arrayBuffer());
      let last = null;
      replayRecording(exec, bytes, { onBatch: (o) => { if (o.length) last = o.slice(); } });
      let bad = 0, first = null;
      for (let i = 0; i < expected.length; i++) {
        if (Math.abs(expected[i] - (last?.[i] ?? -99)) > 2) { bad++; if (first === null) first = { i, want: expected[i], got: last?.[i] }; }
      }
      return { bad, first, frames, log: exec.log, got: last ? Array.from(last) : null, kinds: exec.errorReport().kinds };
    })()`);
    if (s.got) writeFileSync(join(out, 'snap.png'), png(64, 64, Uint8Array.from(s.got)));
    check(s.log.length === 0, `executor errors after the restore: ${s.log.join('\n')}`);
    // The restore's replay leaves no GL error (it once re-attached the
    // textures of deleted framebuffers with none bound: INVALID_OPERATION
    // after every restore of a phone).
    check(s.kinds.length === 0, `GL errors at the restore: ${JSON.stringify(s.kinds)}`);
    check(s.bad === 0, `after snapshot and restore the redraw differs in ${s.bad} bytes (first: ${JSON.stringify(s.first)}); see target/gl/snap.png`);
    console.log(`snapshot with GPU resources: ${outs.bytes.length} bytes read back, restored on a fresh WebGL2 context, the guest redraws with its program and textures: identical`);

    await diagnostics(page, out);

    if (recording) {
      const name = recording.split('/').pop();
      const rr = await page.eval(`(async () => {
        const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
        const canvas = new OffscreenCanvas(1280, 800);
        let frames = 0, lastFrame = null;
        const exec = new WebGlExecutor(canvas, (b, w, h) => { frames++; lastFrame?.close(); lastFrame = b; });
        // A recording, or a graphics capture (ADR 0071, .vglcap or .vglcap.gz).
        const { gunzipMaybe, decodeCapture, isCapture } = await import('/app/gl-capture.mjs');
        const bytes = await gunzipMaybe(new Uint8Array(await (await fetch('/rec/${name}')).arrayBuffer()));
        const header = isCapture(bytes) ? decodeCapture(bytes).header : null;
        const t0 = performance.now();
        const batches = replayRecording(exec, bytes);
        const ms = performance.now() - t0;
        let png = null;
        if (lastFrame) {
          const c = new OffscreenCanvas(lastFrame.width, lastFrame.height);
          c.getContext('2d').drawImage(lastFrame, 0, 0);
          const blob = await c.convertToBlob({ type: 'image/png' });
          png = Array.from(new Uint8Array(await blob.arrayBuffer()));
        }
        return { batches, frames, ms, log: exec.log, stats: exec.stats, png, header, errors: exec.errorReport() };
      })()`);
      if (rr.header) {
        const h = rr.header;
        console.log(`capture ${name}: taken ${h.created} (${h.reason}) on ${h.device?.unmaskedRenderer ?? h.device?.renderer}; ${h.errors?.kinds?.length ?? 0} GL error kind(s) there; sections ${h.sections.map((x) => `${x.name} ${x.bytes} B`).join(', ')}`);
        for (const k of h.errors?.kinds ?? []) console.log(`  there: ${k.key} ${k.args?.join(' ') ?? ''} (x${k.count})`);
      }
      for (const k of rr.errors.kinds) console.log(`  replay: GL error ${k.key} ${k.args.join(' ')} (x${k.count})`);
      console.log(`recording ${name}: ${rr.batches} batches, ${rr.stats.ops} ops, ${rr.frames} frames in ${(rr.ms / 1000).toFixed(1)} s`);
      if (rr.png) writeFileSync(`${recording}.png`, Buffer.from(rr.png));
      for (const l of rr.log.slice(0, 40)) console.log(`  executor: ${l}`);
      check(rr.frames > 0, 'no frame presented in the recording');
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close();
  }
  await graphicsMode(chrome);
});

/**
 * Graphics diagnostics (ADR 0071), on the page of the scene tests: the
 * capture keyframe, the capture file, the GL error checks and their cost.
 */
async function diagnostics(page, out) {
  // Phase A's read-back bytes (the snapshot test above) answer the
  // keyframe's readbacks; then the same renderer goes on and redraws.
  execFileSync('cargo', ['run', '-q', '-p', 'vetro-gfxstream', '--example', 'snapshot', '--', 'capture', out, join(out, 'snap-outs.bin')], { cwd: root, stdio: 'inherit' });
  const c = await page.eval(`(async () => {
    const { WebGlExecutor, replayRecording } = await import('/app/gl.mjs');
    const { encodeCapture, decodeCapture, gzip, gunzipMaybe } = await import('/app/gl-capture.mjs');
    const expected = new Uint8Array(await (await fetch('/data/snap-expected.rgba')).arrayBuffer());
    const raw = new Uint8Array(await (await fetch('/data/capture.bin')).arrayBuffer());
    const file = await gzip(encodeCapture({ format: 'vetro-gl-capture', reason: 'test' }, [{ name: 'replay', bytes: raw }, { name: 'history', bytes: new Uint8Array(12) }]));
    const results = [];
    for (const bytes of [raw, await gunzipMaybe(file)]) {
      let frames = 0, last = null;
      const exec = new WebGlExecutor(new OffscreenCanvas(64, 64), (b) => { frames++; b.close(); });
      replayRecording(exec, bytes, { onBatch: (o) => { if (o.length) last = o.slice(); } });
      let bad = 0;
      for (let i = 0; i < expected.length; i++) if (Math.abs(expected[i] - (last?.[i] ?? -99)) > 2) bad++;
      results.push({ bad, frames, log: exec.log, kinds: exec.errorReport().kinds.length });
      exec.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    const d = decodeCapture(await gunzipMaybe(file));
    // The executor's side, as in the page: a live executor has run the
    // keyframe's batches, the capture starts with it and records the
    // redraw's batches (with what they read back) and the frame it
    // presents; the file replays to that frame.
    const { replayCapture } = await import('/app/gl.mjs');
    const key = new Uint8Array(await (await fetch('/data/capture-key.bin')).arrayBuffer());
    const live = new WebGlExecutor(new OffscreenCanvas(64, 64), (b) => b.close());
    let p = 0;
    const dv = new DataView(raw.buffer);
    const batches = [];
    while (p < raw.length) {
      const nw = dv.getUint32(p, true), nb = dv.getUint32(p + 4, true), no = dv.getUint32(p + 8, true);
      batches.push({ at: p, words: new Uint32Array(raw.slice(p + 12, p + 12 + nw * 4).buffer), blob: raw.slice(p + 12 + nw * 4, p + 12 + nw * 4 + nb), out: new Uint8Array(no) });
      p += 12 + nw * 4 + nb + no;
    }
    let done = null;
    for (const b of batches) {
      if (b.at === key.length) done = live.startCapture(key, { maxFrames: 5 });
      live.execute(b.words, b.blob, b.out);
    }
    live.finishCapture('end');
    const r = await done;
    live.gl.getExtension('WEBGL_lose_context')?.loseContext();
    const whole = new Uint8Array(r.bytes);
    let q = 0;
    for (const part of r.parts) { whole.set(part, q); q += part.length; }
    const sections = [{ name: 'replay', bytes: whole }, { name: 'screen', bytes: r.screen.rgba, width: r.screen.width, height: r.screen.height }];
    const rc = await replayCapture(await gzip(encodeCapture({ format: 'vetro-gl-capture' }, sections)));
    const exec = { why: r.why, frames: r.frames, same: whole.length === raw.length, replayFrames: rc.frames, diff: rc.diff, kinds: rc.errors.kinds.length, log: rc.log };
    return { results, exec, raw: raw.length, file: file.length, sections: d.header.sections.map((x) => x.name + ':' + x.bytes) };
  })()`);
  for (const [i, r] of c.results.entries()) {
    const what = i ? 'the gzip capture file' : 'the keyframe and the batches after it';
    check(r.log.length === 0 && r.kinds === 0, `capture replay (${what}): executor errors ${r.log.join('; ')}, ${r.kinds} GL error kinds`);
    check(r.frames >= 2, `capture replay (${what}): ${r.frames} frames, expected the keyframe's present and the redraw's`);
    check(r.bad === 0, `capture replay (${what}) differs from the expected window in ${r.bad} bytes`);
  }
  check(c.sections.join() === `replay:${c.raw},history:12`, `capture sections: ${c.sections}`);
  const x = c.exec;
  check(x.why === 'end' && x.frames === 1 && x.same, `executor capture: stopped by ${x.why} after ${x.frames} frames, as long as the recording: ${x.same}`);
  check(x.diff?.size && x.diff.pixels === 0 && x.replayFrames === 2 && x.kinds === 0 && x.log.length === 0,
    `replayCapture against the live frame: ${JSON.stringify(x)}`);
  console.log(`graphics capture: a keyframe in the middle of the session (${c.raw} bytes with the redraw, ${c.file} gzip) replays on a fresh context to the expected window; ` +
    'recorded by the executor with its last frame, the file replays to that frame');

  // GL errors: a batch whose second op fails (glEnable of an invalid
  // capability: INVALID_ENUM), drawn three times, then one that fails once.
  const e = await page.eval(`(async () => {
    const { WebGlExecutor } = await import('/app/gl.mjs');
    const O = await import('/app/gl-ops.mjs');
    const exec = new WebGlExecutor(new OffscreenCanvas(16, 16), (b) => b.close());
    const f = (x) => new Uint32Array(new Float32Array([x]).buffer)[0];
    const bad = new Uint32Array([(O.ClearColor << 16) | 5, f(0), f(0), f(0), f(1), (O.Enable << 16) | 2, 0x1234, (O.Disable << 16) | 2, 0x0BE2]);
    const good = new Uint32Array([(O.ClearColor << 16) | 5, f(0), f(0), f(0), f(1)]);
    const none = new Uint8Array();
    for (let k = 0; k < 3; k++) exec.execute(bad, none, none);
    const one = exec.errorReport();
    const errorBatch = exec.diag.errorBatch?.batch ?? null;
    // An error that does not come back: named by batch only, after the probe.
    const other = new WebGlExecutor(new OffscreenCanvas(16, 16), (b) => b.close());
    other.execute(bad, none, none);
    for (let k = 0; k < 64; k++) other.execute(good, none, none);
    const two = other.errorReport();
    // Cost: the same batches with and without the check, alternated.
    const bench = (exec, every) => {
      exec.diag.checkEvery = every;
      const t0 = performance.now();
      for (let k = 0; k < 2000; k++) exec.execute(good, none, none);
      return performance.now() - t0;
    };
    const fresh = new WebGlExecutor(new OffscreenCanvas(16, 16), (b) => b.close());
    let on = 0, off = 0;
    for (let r = 0; r < 5; r++) { off += bench(fresh, 0); on += bench(fresh, 1); }
    for (const x of [exec, other, fresh]) x.gl.getExtension('WEBGL_lose_context')?.loseContext();
    return { one, two, errorBatch, perBatchUs: (on - off) / 10000 * 1000, checkUs: fresh.diag.checkMs / fresh.diag.checks * 1000 };
  })()`);
  const k = e.one.kinds;
  check(k.length === 1 && k[0].key === 'Enable INVALID_ENUM' && k[0].args.join() === '0x1234', `the failing op is named: ${JSON.stringify(e.one)}`);
  check(e.one.batchErrors === 2 && e.one.probes === 1 && e.one.version === 1 && e.errorBatch === 1,
    `one report per kind, the other batches counted: ${JSON.stringify(e.one)}, error batch ${e.errorBatch}`);
  const k2 = e.two.kinds;
  // Reported with the batch that raised it (1), not the one where the probe
  // ended (65: every restore's error looked like a later batch's).
  check(k2.length === 1 && k2[0].key === 'batch INVALID_ENUM' && k2[0].note && k2[0].firstBatch === 1, `an error that does not come back: ${JSON.stringify(e.two)}`);
  console.log(`GL errors: '${k[0].key}' named with its arguments (${k[0].args.join(' ')}) after the batch check, reported once; ` +
    `an error that does not recur is reported by batch; one getError per batch costs ${e.checkUs.toFixed(1)} us ` +
    `(with against without: ${e.perBatchUs.toFixed(1)} us per batch)`);
}

/**
 * The mode the app's Worker reports for the AOSP image, in a Chrome with or
 * without WebGL2 (3 in the header). The manifest does not exist: the mode is
 * chosen before the image is fetched.
 */
async function graphicsMode(chrome) {
  const NO_WEBGL2 = `{ const g = OffscreenCanvas.prototype.getContext;
    OffscreenCanvas.prototype.getContext = function (kind, ...a) { return kind === 'webgl2' ? null : g.call(this, kind, ...a); }; }`;
  const src = readFileSync(join(root, 'web/node/android.mjs'), 'utf8');
  const def = /export const DEFAULT_GPU = (null|'webgl');/.exec(src)?.[1];
  check(def, 'DEFAULT_GPU not found in web/node/android.mjs');
  const srv = await serve({ mounts: appMounts() });
  try {
    for (const webgl of [true, false]) {
      const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-'));
      const { proc, cdp } = await launch(chrome, profile, { webgl: true });
      try {
        let prev = null;
        for (const q of ['&gpu=webgl', '', '&gpu=swiftshader']) {
          // One page at a time: a second one would find the site's machine
          // lock held (ADR 0052) and wait instead of starting.
          if (prev) await cdp.send('Target.closeTarget', { targetId: prev });
          const { page, targetId } = await openPage(cdp, `${srv.url}/app/?os=android&cpus=1&manifest=${encodeURIComponent(`${srv.url}/none/manifest.json`)}${q}`, {
            beforeWorker: webgl ? null : NO_WEBGL2,
          });
          const asked = q === '&gpu=webgl' || (q === '' && def === "'webgl'");
          // The Worker answers with a `gpu` message only on the accelerated
          // path, right after loading vetro-wasm and before the image (whose
          // manifest is missing here: the page then says so).
          // The status log, not the status line: the Worker fetches the manifest
          // and the disk map at once, and the line ends on whichever 404 comes
          // first (CI run 50424521690 ended on web/disk.json's).
          await page.waitFor('the missing manifest', () => page.eval("(window.vetroState?.statusLog ?? []).some((l) => l.includes('manifest.json')) && /error/.test(document.getElementById('status')?.textContent ?? '')"), 60_000);
          const r = (await page.eval('window.vetroState?.gpu ?? null')) ?? { mode: 'none' };
          const want = !asked ? 'none' : webgl ? 'webgl' : 'swiftshader';
          check(r?.mode === want, `Chrome ${webgl ? 'with' : 'without'} WebGL2, query '${q}': mode ${JSON.stringify(r)}, expected ${want}`);
          if (want === 'swiftshader') check(r.why, 'the fallback gives no reason');
          console.log(`graphics mode, Chrome ${webgl ? 'with' : 'without'} WebGL2, '${q || '(default)'}': ${r.mode}${r.why ? ` (${r.why})` : ''}`);
          prev = targetId;
        }
      } finally {
        await closeChrome(proc, cdp, profile);
      }
    }
  } finally {
    srv.close();
  }
}
