// Nothing in a measuring tool waits for ever (tools/aosp/live-path.mjs): a
// hung tool is a failed measurement, and it must say what it waited for.
//
//   const w = watchdog({ deadlineMs, onHang });
//   w.waitingFor('adb');               // what the tool waits for now
//   await w.limit(promise, ms, what);  // rejects after ms, naming `what`
//
// At the deadline `onHang(message)` runs once with "HUNG: not done after N
// min, waiting for <what> since <s> s"; the timer never keeps the process
// alive by itself. `stop()` disarms it.

export function watchdog({ deadlineMs, onHang, now = Date.now }) {
  let waiting = { what: 'the start', since: now() };
  const fire = () => {
    const msg = `HUNG: not done after ${+(deadlineMs / 60_000).toFixed(2)} min, waiting for ${waiting.what} since ${((now() - waiting.since) / 1000).toFixed(0)} s`;
    onHang(msg);
  };
  const timer = setTimeout(fire, deadlineMs);
  timer.unref?.();
  return {
    waitingFor(what) {
      waiting = { what, since: now() };
    },
    get waiting() {
      return waiting.what;
    },
    limit(promise, ms, what) {
      let t;
      const limit = new Promise((_, no) => {
        t = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s: ${what}`)), ms);
      });
      return Promise.race([promise, limit]).finally(() => clearTimeout(t));
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
