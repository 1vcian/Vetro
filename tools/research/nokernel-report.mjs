#!/usr/bin/env node
// Research (docs/research/no-emulated-kernel.md): digests the kernel and user
// counters (?kstats=1) of live-path.mjs measurements and kstats-cold.mjs
// timelines, and the region time by EL of the Worker CPU profiles taken with
// ?jitcount=1 (region functions named r<el>_<pc>).
//
//   node tools/research/nokernel-report.mjs DIR...     (live-path --out dirs)
//   node tools/research/nokernel-report.mjs --cold FILE...
//   node tools/research/nokernel-report.mjs --profile FILE.cpuprofile...

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const NAMES = new Map();
for (const m of readFileSync(join(root, 'crates/vetro-analysis/src/syscall.rs'), 'utf8').matchAll(/\((\d+), "(\w+)"/g)) NAMES.set(Number(m[1]), m[2]);
// Numbers the table lacks (asm-generic).
for (const [n, s] of Object.entries({ 19: 'eventfd2', 20: 'epoll_create1', 21: 'epoll_ctl', 22: 'epoll_pwait', 63: 'read', 64: 'write', 65: 'readv', 66: 'writev',
  67: 'pread64', 68: 'pwrite64', 73: 'ppoll', 85: 'timerfd_create', 86: 'timerfd_settime', 98: 'futex', 101: 'nanosleep', 113: 'clock_gettime',
  115: 'clock_nanosleep', 124: 'sched_yield', 129: 'kill', 130: 'tkill', 131: 'tgkill', 134: 'rt_sigaction', 135: 'rt_sigprocmask', 139: 'rt_sigreturn',
  167: 'prctl', 172: 'getpid', 178: 'gettid', 198: 'socket', 203: 'connect', 206: 'sendto', 207: 'recvfrom', 211: 'sendmsg', 212: 'recvmsg',
  214: 'brk', 215: 'munmap', 216: 'mremap', 220: 'clone', 221: 'execve', 222: 'mmap', 226: 'mprotect', 227: 'msync', 232: 'mincore', 233: 'madvise',
  56: 'openat', 57: 'close', 61: 'getdents64', 62: 'lseek', 78: 'readlinkat', 79: 'newfstatat', 80: 'fstat', 291: 'statx', 260: 'wait4', 93: 'exit', 94: 'exit_group',
  96: 'set_tid_address', 99: 'set_robust_list', 165: 'getrusage', 179: 'sysinfo', 278: 'getrandom', 279: 'memfd_create', 435: 'clone3', 424: 'pidfd_send_signal',
  285: 'copy_file_range', 71: 'sendfile', 76: 'splice', 25: 'fcntl', 23: 'dup', 59: 'pipe2', 48: 'faccessat', 160: 'uname', 261: 'prlimit64', 280: 'bpf',
  277: 'seccomp', 117: 'ptrace', 200: 'bind', 201: 'listen', 202: 'accept', 242: 'accept4', 204: 'getsockname', 208: 'setsockopt', 209: 'getsockopt',
  199: 'socketpair', 210: 'shutdown', 74: 'signalfd4', 87: 'timerfd_gettime', 123: 'sched_getaffinity', 122: 'sched_setaffinity', 140: 'setpriority', 141: 'getpriority',
  119: 'sched_setscheduler', 120: 'sched_getscheduler', 132: 'sigaltstack', 137: 'rt_sigtimedwait', 138: 'rt_sigqueueinfo', 174: 'getuid', 175: 'geteuid', 82: 'fsync', 83: 'fdatasync',
  81: 'sync', 35: 'unlinkat', 38: 'renameat', 276: 'renameat2', 46: 'ftruncate', 47: 'fallocate', 88: 'utimensat', 17: 'getcwd', 49: 'chdir', 52: 'fchmod', 53: 'fchmodat', 55: 'fchown',
  29: 'ioctl', 30: 'ioprio_set', 43: 'statfs', 44: 'fstatfs', 266: 'clock_adjtime', 114: 'clock_getres', 169: 'gettimeofday', 102: 'getitimer', 103: 'setitimer', 107: 'timer_create',
  264: 'name_to_handle_at', 293: 'rseq', 283: 'membarrier', 281: 'execveat', 425: 'io_uring_setup', 426: 'io_uring_enter', 437: 'openat2', 438: 'pidfd_getfd', 434: 'pidfd_open',
  439: 'faccessat2', 441: 'epoll_pwait2', 449: 'futex_waitv', 5: 'setxattr', 8: 'getxattr', 10: 'fgetxattr', 7: 'fsetxattr', 11: 'listxattr', 26: 'inotify_init1', 27: 'inotify_add_watch',
  234: 'remap_file_pages', 235: 'mbind', 236: 'get_mempolicy', 284: 'mlock2', 228: 'mlock', 229: 'munlock', 157: 'setsid', 154: 'setpgid', 155: 'getpgid', 173: 'getppid',
  95: 'waitid', 97: 'unshare', 268: 'setns', 39: 'umount2', 40: 'mount', 41: 'pivot_root', 147: 'setresuid', 149: 'setresgid', 213: 'readahead', 225: 'swapoff', 224: 'swapon',
  89: 'acct', 90: 'capget', 91: 'capset', 166: 'umask', 168: 'getcpu', 223: 'fadvise64', 282: 'userfaultfd', 286: 'preadv2', 287: 'pwritev2', 69: 'preadv', 70: 'pwritev' })) {
  if (!NAMES.has(Number(n))) NAMES.set(Number(n), s);
}
const EC = { 0x15: 'SVC', 0x24: 'data abort (EL0)', 0x25: 'data abort (EL1)', 0x20: 'instr abort (EL0)', 0x21: 'instr abort (EL1)', 0x07: 'FP/SIMD trap', 0x00: 'unknown/undef',
  0x18: 'MSR/MRS trap', 0x3c: 'BRK', 0x26: 'SP align', 0x22: 'PC align', 0x0e: 'illegal state', 0x16: 'HVC', 0x17: 'SMC', 0x01: 'WFI/WFE trap', 0x2c: 'FP exception' };
const SYSCALLS = 512;
const CAUSES = SYSCALLS + 64 + 2;
const ENT = 137;
const RT = ENT + CAUSES;
const WALK = RT + CAUSES;
const TIME = WALK + 2;

/** The named parts of a flat counter list (Machine::kstats_flat). */
function parse(k) {
  if (!k) return null;
  return {
    el0: k[0], el1: k[1], interp0: k[2], interp1: k[3], irqFrom: [k[4], k[5]], otherFrom: [k[6], k[7]], toEl0: k[8],
    sync0: k.slice(9, 73), sync1: k.slice(73, 137), entries: k.slice(ENT, ENT + CAUSES), roundTrip: k.slice(RT, RT + CAUSES), walks: k.slice(WALK, WALK + 2), timeMs: k.length >= TIME + 2 ? [k[TIME] / 1000, k[TIME + 1] / 1000] : null,
  };
}
const causeName = (i) => (i < SYSCALLS ? `sys ${NAMES.get(i) ?? i}` : i < SYSCALLS + 64 ? `exc ${EC[i - SYSCALLS] ?? `EC ${(i - SYSCALLS).toString(16)}`}` : i === SYSCALLS + 64 ? 'IRQ' : 'other');
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) : '-');
const M = (n) => (n / 1e6).toFixed(1);

/** A one-line summary and, with `detail`, the causes. */
function summary(label, k, wallS, detail = false, perf = null) {
  const p = parse(k);
  if (!p) return `${label}: no counters`;
  const tot = p.el0 + p.el1;
  const attributed = p.roundTrip.reduce((a, b) => a + b, 0);
  const sys = p.entries.slice(0, SYSCALLS).reduce((a, b) => a + b, 0);
  const pf0 = p.sync0[0x24] + p.sync0[0x20];
  let s = `${label}: ${M(tot)} M executed (wall ${wallS?.toFixed?.(1) ?? '-'} s${perf ? `, WFI-skipped ${M(perf.wfiSteps)} M` : ''}), EL1 ${pct(p.el1, tot)}%` +
    ` (interp: EL0 ${pct(p.interp0, p.el0)}%, EL1 ${pct(p.interp1, p.el1)}% of their EL), ` +
    `syscalls ${sys}, EL0 faults ${pf0}, EL1 faults ${p.sync1[0x25] + p.sync1[0x21]}, IRQ from EL0/EL1 ${p.irqFrom.join('/')}, ` +
    `walks EL0/EL1 ${p.walks.join('/')}` +
    (p.timeMs ? `; host time in the machine EL0/EL1 ${(p.timeMs[0] / 1000).toFixed(1)}/${(p.timeMs[1] / 1000).toFixed(1)} s = EL1 ${pct(p.timeMs[1], p.timeMs[0] + p.timeMs[1])}% of time` : '') + `; EL1 from EL0 round trips ${pct(attributed, p.el1)}% of EL1` +
    (sys ? `, mean round trip per syscall ${(p.roundTrip.slice(0, SYSCALLS).reduce((a, b) => a + b, 0) / sys).toFixed(0)} instr` : '') +
    (pf0 ? `, per EL0 fault ${((p.roundTrip[SYSCALLS + 0x24] + p.roundTrip[SYSCALLS + 0x20]) / pf0).toFixed(0)}` : '');
  if (detail) {
    const rows = [...p.roundTrip.keys()].filter((i) => p.entries[i] || p.roundTrip[i]).sort((a, b) => p.roundTrip[b] - p.roundTrip[a]).slice(0, 25);
    s += '\n    cause                          entries   EL1 M   %EL1   instr/entry';
    for (const i of rows) {
      s += `\n    ${causeName(i).padEnd(30)} ${String(p.entries[i]).padStart(8)} ${M(p.roundTrip[i]).padStart(7)} ${pct(p.roundTrip[i], p.el1).padStart(6)} ${(p.entries[i] ? p.roundTrip[i] / p.entries[i] : 0).toFixed(0).padStart(12)}`;
    }
    s += `\n    (not from an EL0 entry: kernel threads, idle, softirq tails) ${M(p.el1 - attributed)} M ${pct(p.el1 - attributed, p.el1)}%`;
  }
  return s;
}

const sumK = (a, b) => (a ? a.map((v, i) => v + (b[i] ?? 0)) : b.slice());

function liveDir(dir) {
  const f = readdirSync(dir).find((x) => /^measurements-.*\.json$/.test(x));
  const r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  console.log(`\n## ${dir} (${r.url})`);
  let all = null;
  let wall = 0;
  const groups = new Map();
  const group = (n) => (/^home tap|^idle tap/.test(n) ? 'taps (idle home)' : /scroll/.test(n) ? 'scroll Settings' : /Settings/.test(n) ? 'open Settings' : /^home|^Home/.test(n) ? 'Home' : /drawer/.test(n) ? 'app drawer' : /start|open/.test(n) ? 'open app' : n);
  for (const a of r.actions) {
    if (!a.kstats) continue;
    console.log(summary(`  ${a.name}`, a.kstats, a.wallS, false, a.perf));
    const g = group(a.name);
    const x = groups.get(g) ?? { k: null, wall: 0 };
    x.k = sumK(x.k, a.kstats);
    x.wall += a.wallS;
    groups.set(g, x);
    all = sumK(all, a.kstats);
    wall += a.wallS;
  }
  if (r.install?.kstats) {
    console.log(summary('  install', r.install.kstats, r.install.ms / 1000, false, r.install.perf));
    groups.set('install', { k: r.install.kstats, wall: r.install.ms / 1000 });
    all = sumK(all, r.install.kstats);
    wall += r.install.ms / 1000;
  }
  // The first timeline sample with counters to the first action: restore and first minute.
  const tl = r.timeline.filter((s) => s.kstats);
  if (tl.length > 1) {
    const first = tl[0];
    const last = tl.at(-1);
    console.log(summary('  whole session (timeline)', last.kstats.map((v, i) => v - first.kstats[i]), last.wall - first.wall, true));
    // 5 s windows: EL1 share against MIPS (wall cost of kernel vs user instructions).
    const rows = [];
    for (let i = 1; i < tl.length; i++) {
      const a = parse(tl[i - 1].kstats);
      const b = parse(tl[i].kstats);
      const dt = tl[i].wall - tl[i - 1].wall;
      const e0 = b.el0 - a.el0;
      const e1 = b.el1 - a.el1;
      if (e0 + e1 > 1e6 && dt > 2) rows.push({ dt, e0, e1 });
    }
    // Least squares wall = c0*e0 + c1*e1 (no intercept), busy windows only.
    const busy = rows.filter((x) => (x.e0 + x.e1) / x.dt > 5e6);
    let s00 = 0, s01 = 0, s11 = 0, t0 = 0, t1 = 0;
    for (const x of busy) {
      s00 += x.e0 * x.e0; s01 += x.e0 * x.e1; s11 += x.e1 * x.e1; t0 += x.e0 * x.dt; t1 += x.e1 * x.dt;
    }
    const det = s00 * s11 - s01 * s01;
    if (det > 0) {
      const c0 = (t0 * s11 - t1 * s01) / det;
      const c1 = (t1 * s00 - t0 * s01) / det;
      const E0 = busy.reduce((a, x) => a + x.e0, 0);
      const E1 = busy.reduce((a, x) => a + x.e1, 0);
      console.log(`  regression over ${busy.length} busy 5 s windows: ${(c0 * 1e9).toFixed(1)} ns per EL0 instruction, ${(c1 * 1e9).toFixed(1)} ns per EL1 instruction;` +
        ` EL1 share of instructions ${pct(E1, E0 + E1)}%, of modelled wall time ${pct(c1 * E1, c0 * E0 + c1 * E1)}%`);
    }
  }
  console.log('  -- by scenario');
  for (const [g, x] of groups) console.log(summary(`  [${g}]`, x.k, x.wall, true));
}

function cold(file) {
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const tl = r.timeline.filter((s) => s.kstats);
  console.log(`\n## ${file} (${r.url}), home at ${r.homeAtS} s wall${r.error ? `, error ${r.error.split('\n')[0]}` : ''}`);
  if (!tl.length) return;
  const homeI = tl.findIndex((s) => s.home);
  const upto = homeI < 0 ? tl.at(-1) : tl[homeI];
  console.log(summary('  boot to home', upto.kstats, upto.wall, true, upto.perf));
  // EL1 share per stretch of ~2 minutes.
  let prev = tl[0];
  for (const s of tl) {
    if (s.wall - prev.wall < 120 && s !== tl.at(-1)) continue;
    const d = s.kstats.map((v, i) => v - prev.kstats[i]);
    const p = parse(d);
    console.log(`    ${prev.wall.toFixed(0)}-${s.wall.toFixed(0)} s wall, guest ${prev.guestSecs.toFixed(0)}-${s.guestSecs.toFixed(0)} s: ${M(p.el0 + p.el1)} M, EL1 ${pct(p.el1, p.el0 + p.el1)}%`);
    prev = s;
  }
}

/** Worker CPU profile: self time under regions by EL (callees included), and the rest. */
function profile(file) {
  const p = JSON.parse(readFileSync(file, 'utf8'));
  const byId = new Map(p.nodes.map((x) => [x.id, x]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map();
  for (let i = 0; i < p.samples.length; i++) self.set(p.samples[i], (self.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0));
  const re = /^r(\d)_[0-9a-f]+$/;
  const regionEl = new Map();
  const elOf = (id) => {
    if (regionEl.has(id)) return regionEl.get(id);
    let out = null;
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const m = re.exec(byId.get(cur).callFrame.functionName);
      if (m) {
        out = Number(m[1]);
        break;
      }
    }
    regionEl.set(id, out);
    return out;
  };
  const t = { el0: 0, el1: 0, idle: 0, other: 0 };
  const ksym = new Map();
  const regionPc = (id) => {
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const m = /^r1_([0-9a-f]+)$/.exec(byId.get(cur).callFrame.functionName);
      if (m) return BigInt(`0x${m[1]}`);
    }
    return null;
  };
  const other = new Map();
  for (const [id, us] of self) {
    const n = byId.get(id).callFrame;
    if (n.functionName === '(idle)' || n.functionName === '(program)') {
      t.idle += us;
      continue;
    }
    const el = elOf(id);
    if (el === 0) t.el0 += us;
    else if (el !== null) {
      t.el1 += us;
      if (SYMS.length) {
        const f = kernelSym(regionPc(id));
        ksym.set(f, (ksym.get(f) ?? 0) + us);
      }
    }
    else {
      t.other += us;
      const k = n.functionName || '(anon)';
      other.set(k, (other.get(k) ?? 0) + us);
    }
  }
  const busy = t.el0 + t.el1 + t.other;
  console.log(`${file}: busy ${(busy / 1e6).toFixed(1)} s (idle ${(t.idle / 1e6).toFixed(1)} s); under EL0 regions ${pct(t.el0, busy)}%, under EL1 regions ${pct(t.el1, busy)}%, ` +
    `outside regions (interpreter, dispatcher, exceptions, compilation, devices) ${pct(t.other, busy)}%`);
  const top = [...other].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k.slice(0, 50)} ${pct(v, busy)}%`);
  console.log(`    outside: ${top.join('; ')}`);
  if (ksym.size) {
    console.log('    kernel functions (region start symbol, time under the region incl. host calls):');
    for (const [k, v] of [...ksym].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`      ${pct(v, busy).padStart(5)}% busy  ${pct(v, t.el1).padStart(5)}% EL1  ${k}`);
  }
  return t;
}

// --ks FILE: the restored phone's kernel text symbols (live-path --probe
// tools/research/kallsyms.txt: base64 of gzip of `grep " [tT] " /proc/kallsyms`).
const SYMS = [];
let args = process.argv.slice(2);
const ksAt = args.indexOf('--ks');
if (ksAt >= 0) {
  const { gunzipSync } = await import('node:zlib');
  const raw = readFileSync(args[ksAt + 1], 'utf8');
  const b64 = raw.split('\n').filter((l) => /^[A-Za-z0-9+/=]+$/.test(l.trim())).join('');
  for (const l of gunzipSync(Buffer.from(b64, 'base64')).toString('utf8').split('\n')) {
    const m = /^([0-9a-f]+) [tT] (\S+)/.exec(l);
    if (m && !/^0+$/.test(m[1])) SYMS.push([BigInt(`0x${m[1]}`), m[2]]);
  }
  SYMS.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  args = args.filter((_, i) => i !== ksAt && i !== ksAt + 1);
}
function kernelSym(pc) {
  if (pc === null || !SYMS.length || pc < SYMS[0][0]) return '[kernel ?]';
  let lo = 0;
  let hi = SYMS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (SYMS[mid][0] <= pc) lo = mid;
    else hi = mid - 1;
  }
  return SYMS[lo][1];
}
if (args[0] === '--cold') args.slice(1).forEach(cold);
else if (args[0] === '--profile') args.slice(1).forEach(profile);
else args.forEach(liveDir);
