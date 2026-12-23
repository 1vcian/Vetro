// What a page whose adb has gone silent knows about it (ADR 0106): the
// page's adb client and its requests, the machine's interrupts and virtio
// queues, and the guest's own view, asked through channels that do not
// depend on the request that is stuck. Nothing here runs unless asked
// (window.vetroDiag({ deep: true }) or a test's failed wait): it costs
// nothing while the phone works.

/**
 * The guest's view, as uid shell (`su 0` for what needs root: a userdebug
 * image): uptime and load, the virtio lines in /proc/interrupts twice 2 s
 * apart (do they move?), the cores online, every process not plainly
 * asleep and the ones a page's request runs (adbd and its shells, dumpsys,
 * cmd, am, pm, uiautomator), the kernel stacks of adbd's threads and of
 * those commands, the binder transactions in flight, and the Java threads
 * of system_server that are blocked or waiting for a lock.
 */
export const GUEST_DIAG = [
  'echo "== uptime $(cat /proc/uptime) load $(cat /proc/loadavg) online $(cat /sys/devices/system/cpu/online)"',
  "echo '== interrupts'; grep -E 'CPU|virtio|IPI0|arch_timer' /proc/interrupts; sleep 2; echo '== interrupts 2 s later'; grep -E 'virtio' /proc/interrupts",
  "echo '== processes (not S/I, or a request)'; ps -A -o PID,PPID,S,WCHAN:30,TIME,NAME | grep -v -E ' [SI] ' ; ps -A -o PID,PPID,S,WCHAN:30,TIME,ARGS | grep -E 'adbd|dumpsys|cmd |/system/bin/am|/system/bin/pm|uiautomator|app_process|sh -c' | grep -v grep",
  "echo '== kernel stacks'; su 0 sh -c 'for p in $(pidof adbd dumpsys cmd uiautomator app_process 2>/dev/null); do for t in /proc/$p/task/*; do echo \"-- $p $(cat $t/comm) $(cat $t/wchan)\"; cat $t/stack 2>/dev/null | head -12; done; done' 2>&1 | head -400",
  "echo '== binder transactions'; su 0 cat /dev/binderfs/binder_logs/transactions 2>&1 | head -80",
  "echo '== system_server blocked threads'; su 0 sh -c 'debuggerd -j $(pidof system_server) > /data/local/tmp/vetro-diag-ss.txt 2>&1; grep -B3 -A14 -E \"state=Blocked|waiting to lock|- locked\" /data/local/tmp/vetro-diag-ss.txt | head -300; rm -f /data/local/tmp/vetro-diag-ss.txt'",
].join('; ');

/** The page's adb as the diagnostics show it: the client and the request in progress. */
export function adbDiagState(a, now = performance.now()) {
  if (!a) return null;
  return {
    adbReady: a.adbReady,
    busy: a.busy,
    homeQuery: a.homeQuery,
    current: a.current ? { ...a.current, ageMs: Math.round(now - a.current.at), at: undefined } : null,
    queued: a.ops.length,
    queuedOps: a.ops.slice(0, 5).map((o) => `${o.op}${o.cmd ? ` ${String(o.cmd).slice(0, 60)}` : ''}`),
    history: (a.adbHistory ?? []).map((h) => ({ ...h, agoMs: Math.round(now - h.at), at: undefined })),
    client: a.adb?.debugState?.() ?? null,
  };
}

/** Remembers an adb state change (at most the last 12) for the diagnostics. */
export function noteAdb(a, state, detail = null) {
  if (!a) return;
  const h = (a.adbHistory ??= []);
  h.push({ state, detail, at: performance.now() });
  if (h.length > 12) h.shift();
}

const within = (p, ms) => Promise.race([p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, error: String(e?.message ?? e) })), new Promise((ok) => setTimeout(() => ok({ ok: false, error: `no answer in ${ms / 1000} s` }), ms))]);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * The deep diagnostics: the machine's interrupts and queues (`m.irqDiag`)
 * twice, `gapMs` apart; then the guest's view through a new adb stream on
 * the same connection, outside the page's queue of requests (does adbd
 * answer at all?), within `probeMs`; if it does not, through the kernel
 * console (`console`: { write(text), take() -> text so far }), whose
 * shell does not ride on the network.
 */
export async function deepDiag({ m, a, console: con = null, probeMs = 30_000, gapMs = 3000 }) {
  // The core Workers first: these reads take no lock, irqDiag takes the
  // board's (a core lost with it held would keep this thread there).
  const out = { cores1: m?.parallelState?.() ?? null };
  m?.pingCores?.()?.catch?.(() => {});
  await sleep(1000);
  out.cores2 = m?.parallelState?.() ?? null;
  out.irq1 = m?.irqDiag?.() ?? null;
  out.adb1 = adbDiagState(a);
  await sleep(gapMs);
  out.irq2 = m?.irqDiag?.() ?? null;
  const adb = a?.adb;
  if (adb && !adb.lost && adb.banner) {
    const t0 = performance.now();
    const r = await within(adb.shell(GUEST_DIAG), probeMs);
    out.probe = { viaAdb: true, ok: r.ok, ms: Math.round(performance.now() - t0), ...(r.ok ? { stdout: r.v.stdout, stderr: r.v.stderr, exitCode: r.v.exitCode } : { error: r.error }) };
  } else {
    out.probe = { viaAdb: false, error: adb ? `adb ${adb.lost ? `lost (${adb.lost})` : 'not connected'}` : 'no adb client' };
  }
  if (!out.probe.ok && con) {
    // The console's shell, if the image runs one on ttyAMA0 (userdebug):
    // marks around the output so it can be told from the kernel's lines.
    con.take();
    con.write(`\necho VETRO-DIAG-""BEGIN; ${GUEST_DIAG}; echo VETRO-DIAG-""END\n`);
    const t0 = performance.now();
    let text = '';
    while (performance.now() - t0 < probeMs) {
      await sleep(500);
      text += con.take();
      if (text.includes('VETRO-DIAG-END')) break;
    }
    const b = text.indexOf('VETRO-DIAG-BEGIN');
    out.console = { ms: Math.round(performance.now() - t0), complete: text.includes('VETRO-DIAG-END'), text: (b >= 0 ? text.slice(b) : text).slice(0, 64 * 1024) };
  }
  out.adb2 = adbDiagState(a);
  out.irq3 = m?.irqDiag?.() ?? null;
  return out;
}
