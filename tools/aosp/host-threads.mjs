// The host's threads seen from the outside (Linux /proc): which of Chrome's
// threads used the host's CPU, sampled every few seconds while a measuring
// tool runs (tools/aosp/live-path.mjs --host-threads).
//
//   const h = hostThreads(rootPid, { everyMs: 5000 });  // starts sampling
//   h.samples   // [{ wall, busy, threads: [{ proc, name, tid, pct }] }]
//   h.stop();
//
// `busy` is the share of all the host's hardware threads in use (0..1) over
// the window; each thread's `pct` is its CPU time over the window, as a
// percentage of one hardware thread (100 = one thread busy the whole time).
// `proc` is Chrome's process type (`browser`, `renderer`, `gpu-process`,
// `utility`, ...). Chrome names its threads: the page's main thread is
// `CrRendererMain`, Workers are `DedicatedWorker thread` (the machine's and
// each guest core's, in the order they were started: ascending tids), the
// GPU process's main thread `CrGpuMain`, SwiftShader's own threads
// `SwiftShader...` or similar. On a host without /proc nothing is sampled.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cpus } from 'node:os';

const TICK_MS = 10; // USER_HZ 100 on Linux

const read = (p) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** /proc/<id>/stat fields after the command name (which may hold spaces). */
function statFields(text) {
  if (!text) return null;
  const end = text.lastIndexOf(')');
  return { comm: text.slice(text.indexOf('(') + 1, end), rest: text.slice(end + 2).split(' ') };
}

/** Every process under `root` (root included), with its Chrome process type. */
function tree(root) {
  const parent = new Map();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const f = statFields(read(`/proc/${d}/stat`));
    if (f) parent.set(Number(d), Number(f.rest[1]));
  }
  const out = [];
  for (const pid of parent.keys()) {
    let p = pid;
    for (let i = 0; i < 64 && p > 1; i++) {
      if (p === root) {
        const cmd = read(`/proc/${pid}/cmdline`) ?? '';
        const type = /--type=([a-z-]+)/.exec(cmd)?.[1] ?? (pid === root ? 'browser' : 'other');
        out.push({ pid, type });
        break;
      }
      p = parent.get(p) ?? 0;
    }
  }
  return out;
}

/** CPU ticks of every thread of the processes under `root`, by tid. */
function threadTicks(root) {
  const m = new Map();
  for (const { pid, type } of tree(root)) {
    let tids;
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch {
      continue;
    }
    for (const t of tids) {
      const f = statFields(read(`/proc/${pid}/task/${t}/stat`));
      if (!f) continue;
      // utime and stime: fields 14 and 15 of stat, 12 and 13 after the name.
      m.set(Number(t), { proc: type, pid, name: f.comm, state: f.rest[0], ticks: Number(f.rest[11]) + Number(f.rest[12]) });
    }
  }
  return m;
}

const hostTimes = () => cpus().reduce((a, c) => {
  const t = c.times;
  const all = t.user + t.nice + t.sys + t.idle + t.irq;
  return { busy: a.busy + all - t.idle, total: a.total + all };
}, { busy: 0, total: 0 });

export function hostThreads(root, { everyMs = 5000, keep = 16, t0 = Date.now() } = {}) {
  const samples = [];
  if (!existsSync('/proc/self/task') || !root) return { samples, stop() {} };
  const limits = new Map();
  let last = { at: Date.now(), ticks: threadTicks(root), host: hostTimes() };
  const timer = setInterval(() => {
    const at = Date.now();
    const ticks = threadTicks(root);
    const host = hostTimes();
    const ms = at - last.at;
    const threads = [];
    for (const [tid, t] of ticks) {
      const d = t.ticks - (last.ticks.get(tid)?.ticks ?? 0);
      if (d > 0 || t.state === 'D') threads.push({ proc: t.proc, pid: t.pid, name: t.name, tid, state: t.state, pct: Math.round((d * TICK_MS * 100) / ms) });
    }
    threads.sort((a, b) => b.pct - a.pct);
    const busy = host.total > last.host.total ? +((host.busy - last.host.busy) / (host.total - last.host.total)).toFixed(3) : null;
    // Memory: the host's available MiB and each Chrome process's resident
    // MiB; threads in uninterruptible sleep (D: waiting for the disk or for
    // memory) and every thread's state count.
    const avail = Number(/MemAvailable:\s+(\d+)/.exec(read('/proc/meminfo') ?? '')?.[1] ?? 0) >> 10;
    const swapFree = Number(/SwapFree:\s+(\d+)/.exec(read('/proc/meminfo') ?? '')?.[1] ?? 0) >> 10;
    const rss = {};
    const maps = {};
    const perms = {};
    const kindsOut = {};
    const vm = {};
    for (const pid of new Set([...ticks.values()].map((t) => t.pid))) {
      const kb = Number(/VmRSS:\s+(\d+)/.exec(read(`/proc/${pid}/status`) ?? '')?.[1] ?? 0);
      const type = [...ticks.values()].find((t) => t.pid === pid).proc;
      rss[`${type}/${pid}`] = kb >> 10;
      // Its memory mappings (vm.max_map_count bounds them; V8 fails to
      // commit wasm code past it).
      if (type === 'renderer') {
        const lines = (read(`/proc/${pid}/maps`) ?? '').split('\n').filter(Boolean);
        maps[`${type}/${pid}`] = lines.length;
        // MiB and count per permission (private): rwxp is V8's wasm code
        // space, rw-p the heaps and the guest's memory.
        const by = {};
        for (const l of lines) {
          const [range, perms, , , inode] = l.split(/\s+/);
          const [a, b] = range.split('-').map((x) => parseInt(x, 16));
          const k = `${perms}${inode === '0' ? '' : 'f'}`;
          const e = (by[k] ??= { mib: 0, n: 0 });
          e.mib += (b - a) / 2 ** 20;
          e.n++;
        }
        for (const e of Object.values(by)) e.mib = Math.round(e.mib);
        perms[`${type}/${pid}`] = by;
        // ADR 0104: the private writable anonymous mappings (what VmData
        // counts, with rwxp) by size: a wasm memory's committed part is one
        // mapping of hundreds of MiB to GiB, V8's heap pages and the
        // allocator's arenas are small. And the largest ones.
        const kinds = { code: { mib: 0, n: 0 }, 'rw>=256M': { mib: 0, n: 0 }, 'rw16-256M': { mib: 0, n: 0 }, 'rw1-16M': { mib: 0, n: 0 }, 'rw<1M': { mib: 0, n: 0 }, reserved: { mib: 0, n: 0 } };
        const big = [];
        for (const l of lines) {
          const [range, pm, , , inode] = l.split(/\s+/);
          if (inode !== '0') continue;
          const [a, b] = range.split('-').map((x) => parseInt(x, 16));
          const mib = (b - a) / 2 ** 20;
          let k = null;
          if (pm === 'rwxp') k = 'code';
          else if (pm === 'rw-p') {
            k = mib >= 256 ? 'rw>=256M' : mib >= 16 ? 'rw16-256M' : mib >= 1 ? 'rw1-16M' : 'rw<1M';
            if (mib >= 16) big.push(Math.round(mib));
          } else if (pm === '---p') k = 'reserved';
          if (!k) continue;
          kinds[k].mib += mib;
          kinds[k].n++;
        }
        for (const e of Object.values(kinds)) e.mib = Math.round(e.mib);
        kinds.largest = big.sort((x, y) => y - x).slice(0, 6);
        kindsOut[`${type}/${pid}`] = kinds;
        // Its data and address-space sizes against its limits (Chrome's
        // sandbox sets RLIMIT_DATA and RLIMIT_AS for renderers; a private
        // writable mapping past RLIMIT_DATA fails with ENOMEM).
        const st = read(`/proc/${pid}/status`) ?? '';
        const kb = (k) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(st)?.[1] ?? 0) >> 10;
        vm[`${type}/${pid}`] = { data: kb('VmData'), size: kb('VmSize') };
        if (!limits.has(pid)) {
          const l = read(`/proc/${pid}/limits`) ?? '';
          limits.set(pid, l.split('\n').filter((x) => /data size|address space/i.test(x)).map((x) => x.replace(/\s+/g, ' ').trim()));
        }
      }
    }
    const states = {};
    for (const t of ticks.values()) states[t.state] = (states[t.state] ?? 0) + 1;
    samples.push({ wall: +((at - t0) / 1000).toFixed(1), busy, chromePct: threads.reduce((a, t) => a + t.pct, 0), availMiB: avail, swapFreeMiB: swapFree, rss, maps, perms, kinds: kindsOut, vm, limits: Object.fromEntries(limits), states,
      threads: threads.slice(0, keep) });
    last = { at, ticks, host };
  }, everyMs);
  timer.unref?.();
  return { samples, stop: () => clearInterval(timer) };
}
