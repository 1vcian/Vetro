// The adb line under Tools: every command has its own entry, with its state
// while it waits (the phone answers one adb request at a time: an app
// install, an app opened from its card and the line's commands share one
// queue in the Worker) and its output under its own prompt, whatever was
// typed meanwhile. `adbStateText` has no DOM (tests/web/unit.mjs); the class
// is tested in the page (tests/web/browser-first-visit.mjs).

/** What a command waits for, by the operation the phone is busy with. */
const BUSY_WITH = {
  install: 'an app install',
  open: 'an app that is opening',
  shell: 'another command',
  'push-file': 'a file on its way to the phone',
  'clip-set': 'the clipboard',
  'clip-get': 'the clipboard',
};

/**
 * The state shown next to a command: `started` (the phone runs it) for
 * `seconds`, or queued behind `busy` (the operation running now, or null).
 * `ready`: adb is connected; `paused`: the visitor paused the phone;
 * `stopped`: the machine is gone, no answer will come.
 */
export function adbStateText({ started = false, seconds = 0, busy = null, ready = true, paused = false, stopped = false } = {}) {
  if (stopped) return 'no answer: the phone stopped';
  if (paused) return `${started ? 'running' : 'queued'}: the phone is paused`;
  const time = seconds >= 1 ? `, ${Math.floor(seconds)} s` : '';
  if (started) return `running${time}`;
  if (!ready) return `queued${time}: waiting for the phone to finish starting`;
  return `queued${time}${busy ? `: waiting for ${BUSY_WITH[busy] ?? 'another request'}` : ''}`;
}

export class AdbConsole {
  /** Entries still waiting for their answer: { state, started, at }. */
  #waiting = new Set();
  #timer = null;

  /**
   * `out`: the output element. `request(cmd, onStarted)`: sends the command,
   * calls `onStarted` when the phone starts it, resolves with
   * `{ stdout, stderr, exitCode }`. `phone()`: `{ busy, ready, paused,
   * stopped }` as adbStateText takes them.
   */
  constructor({ out, request, phone }) {
    this.out = out;
    this.request = request;
    this.phone = phone;
  }

  async run(cmd) {
    const doc = this.out.ownerDocument;
    const entry = doc.createElement('span');
    entry.className = 'adb-run';
    const state = doc.createElement('span');
    state.className = 'adb-state';
    entry.append(`$ ${cmd}`, state, '\n');
    this.out.append(entry);
    const wait = { state, started: false, at: performance.now() };
    this.#waiting.add(wait);
    this.refresh();
    this.#timer ??= setInterval(() => this.refresh(), 1000);
    this.out.scrollTop = this.out.scrollHeight;
    let text;
    try {
      const r = await this.request(cmd, () => {
        wait.started = true;
        wait.at = performance.now();
        this.refresh();
      });
      text = `${r.stdout}${r.stderr}${r.exitCode ? `[exit code ${r.exitCode}]\n` : ''}`;
    } catch (err) {
      text = `error: ${err.message}\n`;
    }
    this.#waiting.delete(wait);
    if (!this.#waiting.size) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    // The end stays in view if it was; a reader further up is left there.
    const atEnd = this.out.scrollHeight - this.out.scrollTop - this.out.clientHeight < 8;
    state.remove();
    // Output without a final newline must not run into the next prompt.
    entry.append(text && !text.endsWith('\n') ? `${text}\n` : text);
    if (atEnd) this.out.scrollTop = this.out.scrollHeight;
  }

  /** The states again: every second while something waits, and when the queue moves. */
  refresh() {
    const phone = this.phone();
    for (const w of this.#waiting) {
      const text = adbStateText({ ...phone, started: w.started, seconds: (performance.now() - w.at) / 1000 });
      w.state.textContent = `  [${text}]`;
      w.state.dataset.state = phone.stopped ? 'stopped' : w.started ? 'running' : 'queued';
    }
  }
}
