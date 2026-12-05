#!/usr/bin/env node
// ADR 0078 in V8 (Node), with the threads build of vetro-wasm: a machine
// restored lazily while a second thread (a worker_threads Worker, as the
// page's fetcher Worker) gives it the pieces itself through `makeGiver`
// (a second instance of the module on the shared memory, `vetro_lazy_ram`),
// checked with WebCrypto and given as checked, while this thread reads the
// RAM at random (faults: blocking fetches from `setLazySource`). At the end
// the RAM equals the eagerly restored machine's, every piece arrived, the
// Worker gave most of them. Also: what giving a piece costs on V8, checked
// by the module (its own SHA-256 in wasm) and checked by the host.
//
//   node tests/web/lazy.mjs [--wasm FILE]
//
// Needs cargo (the side file is made by vetro-snapshot's lazy-index example,
// as for a published phone).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { instantiate, Machine, setLazySource } from '../../web/node/vetro.mjs';
import { makeGiver } from '../../web/node/lazy.mjs';

const R = 0x4000_0000;
const RAM = 8 << 20;

if (!isMainThread) {
  // The fetcher's side: give every piece in `order` from `snap`, checking
  // each with WebCrypto first, as lazy-fetcher.mjs does.
  const { giver, order, snap, sums } = workerData;
  const stats = {};
  const give = makeGiver(giver, { url: 'unused', store: null }, stats);
  let refused = 0;
  for (const p of order) {
    const bytes = snap.subarray(p.at, p.at + p.len);
    const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (!sum.every((b, i) => b === sums[32 * p.piece + i])) {
      refused++;
      continue;
    }
    give(p.piece, bytes);
  }
  parentPort.postMessage({ stats, refused });
} else {
  const { check, Fail, root, run } = await import('./lib.mjs');
  const args = process.argv.slice(2);
  const wasmPath = args.includes('--wasm') ? args[args.indexOf('--wasm') + 1]
    : join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm');

  /** Pseudo-random, repeated, zero and text-like pages, as a guest's RAM. */
  function fill(m) {
    let s = 0x2545f491;
    for (let p = 16; p < RAM / 4096; p++) {
      const page = new Uint8Array(4096);
      switch (p % 7) {
        case 0:
          break;
        case 1:
        case 2:
          for (let i = 0; i < 4096; i++) {
            s ^= s << 13;
            s ^= s >>> 17;
            s ^= s << 5;
            page[i] = s & 255;
          }
          break;
        case 3:
          page.fill((p % 5) + 1);
          break;
        default:
          for (let i = 0; i < 4096; i++) page[i] = (i >> 3) + p;
      }
      check(m.loadRaw(R + p * 4096, page), 'page outside RAM');
    }
  }

  const ramMd5 = (m) => {
    const h = createHash('md5');
    for (let a = 0; a < RAM; a += 1 << 20) h.update(m.readPhys(R + a, 1 << 20));
    return h.digest('hex');
  };

  run(async () => {
    if (!existsSync(wasmPath)) throw new Fail(`${wasmPath} missing: tools/wasm-threads.sh`);
    const { exports: x } = await instantiate(readFileSync(wasmPath));
    const a = new Machine(x, { ramSize: BigInt(RAM), devices: 0 });
    fill(a);
    const snap = a.snapshotSave();
    const want = ramMd5(a);
    // The side file, made from the snapshot as for a published phone.
    const dir = mkdtempSync(join(tmpdir(), 'vetro-lazy-'));
    try {
      writeFileSync(join(dir, 'a.snap'), snap);
      // Small pieces: many of them, so that the two threads meet.
      const r = spawnSync('cargo', ['run', '-q', '--release', '-p', 'vetro-snapshot', '--example', 'lazy-index', '--', join(dir, 'a.snap'), join(dir, 'a.lazy')],
        { cwd: root, env: { ...process.env, VETRO_LAZY_PIECE: '8192' }, encoding: 'utf8' });
      check(r.status === 0, `lazy-index: ${r.stderr}`);
      const side = readFileSync(join(dir, 'a.lazy'));
      const headLen = Number(new DataView(side.buffer, side.byteOffset).getBigUint64(36, true));

      // The cost of giving a piece on V8: checked by the module, by the host.
      const cost = {};
      for (const checked of [false, true]) {
        const m = new Machine(x, { ramSize: BigInt(RAM), devices: 0 });
        m.snapshotRestoreLazy(snap.subarray(0, headLen), side);
        const order = m.lazyNext(1 << 20);
        const t0 = performance.now();
        let bytes = 0;
        for (const p of order) {
          m.lazyGive(p.piece, snap.subarray(p.at, p.at + p.len), checked);
          bytes += p.len;
        }
        cost[checked ? 'host' : 'module'] = (performance.now() - t0) / (bytes / 2 ** 20);
        check(m.lazyStats().pagesLeft === 0, 'every page given');
        check(ramMd5(m) === want, `RAM after giving (${checked ? 'checked by the host' : 'checked by the module'})`);
        m.free();
      }
      console.log(`giving pieces on V8: ${cost.module.toFixed(2)} ms/MiB checked by the module, ${cost.host.toFixed(2)} ms/MiB checked by the host`);

      // The giver Worker against this thread's faults.
      const b = new Machine(x, { ramSize: BigInt(RAM), devices: 0 });
      b.snapshotRestoreLazy(snap.subarray(0, headLen), side);
      const order = b.lazyNext(1 << 20);
      const sums = b.lazySums();
      check(sums.length === 32 * order.length, `sums for ${order.length} pieces: ${sums.length} bytes`);
      let faults = 0;
      setLazySource((piece, at, view) => {
        faults++;
        view.set(snap.subarray(at, at + view.length));
        return true;
      });
      const giver = b.lazyGiver();
      check(giver, 'lazyGiver: the threads build gives a RAM for another thread');
      // A piece damaged on its way to the Worker: its check refuses it,
      // and a fault here brings it in, checked by the module. (A plain
      // copy: WebCrypto does not hash views of shared memory, and a fetched
      // body is not one.)
      const damaged = order[Math.floor(order.length / 2)];
      const sent = snap.slice();
      sent[damaged.at + 1] ^= 1;
      const { module, memory, ram, stackTop, tls } = giver;
      const w = new Worker(new URL(import.meta.url), { workerData: { giver: { module, memory, ram, stackTop, tls }, order, snap: sent, sums } });
      const done = new Promise((ok, ko) => {
        w.once('message', ok);
        w.once('error', ko);
      });
      // Meanwhile: random reads here (each absent page a fault).
      let s = 12345;
      let reads = 0;
      let finished = null;
      done.then((v) => (finished = v));
      while (!finished) {
        for (let k = 0; k < 64; k++) {
          s = (s * 1103515245 + 12345) >>> 0;
          const page = s % (RAM / 4096);
          b.readPhys(R + page * 4096 + (s & 0xff8), 8);
          reads++;
        }
        await new Promise((ok) => setImmediate(ok));
      }
      await w.terminate();
      b.lazyGiverFree(giver);
      const { stats, refused } = finished;
      console.log(`giver Worker: ${stats.fetcherGiven} pieces given in ${stats.fetcherGiveMs.toFixed(0)} ms, ${refused} refused; this thread: ${reads} reads, ${faults} faults`);
      check(refused === 1, `the damaged piece refused by the Worker's check (${refused})`);
      check(stats.fetcherGiven > order.length / 2, `the Worker gave most pieces (${stats.fetcherGiven} of ${order.length})`);
      // What is still absent (the damaged piece, if no read touched it) comes
      // through the faults, as a save would bring it.
      check(ramMd5(b) === want, 'the RAM equals the eager restore\'s');
      check(b.lazyStats().pagesLeft === 0, 'nothing absent');
      const again = b.snapshotSave();
      check(again.length > 0, 'a save afterwards');
      setLazySource(null);
      b.free();
      a.free();
      console.log('lazy restore with a giver Worker: the RAM is the eager one');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
