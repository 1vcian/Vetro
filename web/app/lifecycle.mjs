// The page lifecycle (ADR 0091): what the machine is doing as the visitor
// can know it, from the browser's events (the page hidden, frozen, resumed,
// closed) and from the machine's Worker (started, saved, stopped, silent).
// No DOM here: web/app/main.mjs feeds it events and the time, and does what
// `tick` returns (ask for a save, ping the Worker, show the state). Unit
// tests: tests/web/unit.mjs.
//
// States:
//   starting  the machine is being built, downloaded or restored;
//   running   it runs and the page is visible;
//   hidden    it runs and the page is hidden (another tab, minimised);
//   frozen    the browser froze the page (and its Workers): nothing runs;
//   silent    visible and running, but the Worker has not answered for
//             SILENT_MS (stuck in a long step, or gone without a word);
//   stopped   the machine stopped for good (an error, a lost core, the
//             Worker failed, storage full): only a reload brings it back.
//
//   starting --ready--> running | hidden (by visibility)
//   running <--hidden/visible--> hidden
//   running | hidden | silent --freeze--> frozen --resume--> running | hidden
//   running --no answer for SILENT_MS--> silent --any message--> running
//   silent --hidden--> hidden
//   any --stop--> stopped (final)

/**
 * The page hidden this long asks for a save (`page hidden`). A tab switched
 * away from for a moment does not cost a save; Chrome freezes or discards a
 * hidden tab only after minutes.
 */
export const HIDDEN_SAVE_MS = 20_000;
/**
 * A periodic save while the page is visible: every this long, when the
 * visitor did something since the last save, deferred saves only (ADR 0091:
 * on the default tablet phone a save writes 724 MiB in about 9 s of the
 * saver Worker and holds the machine's thread about 0.2 s at its start;
 * taps during it were not slower). The owner chooses between 10 minutes,
 * 30 and none (Infinity); the Worker's ceiling (AUTO_SAVE_MIN_MS) holds
 * either way.
 */
export const PERIOD_MS = 30 * 60_000;
/** The Worker is pinged this often while the page is visible. */
export const PING_MS = 5000;
/**
 * No message from the Worker for this long while the page is visible, the
 * machine running and not saving in the foreground: `silent`. A restore or a
 * foreground save holds the Worker for seconds (tens on a slow computer).
 */
export const SILENT_MS = 45_000;

export class Lifecycle {
  state = 'starting';
  /** Why the machine stopped (state `stopped`). */
  reason = null;
  /** The page is hidden (also while starting or frozen). */
  hidden = false;
  /** A save in the foreground holds the Worker (its `busy` message). */
  busy = false;
  /** When (page ms) the page was last hidden, the last save asked for or made, the Worker last heard. */
  hiddenAt = null;
  savedAt = null;
  periodicAt = null;
  heardAt;
  pingAt = -Infinity;
  /** The hidden period whose save was already asked for (its `hiddenAt`). */
  hiddenSaved = null;
  /** Transitions, for tests and the page's state: [{ t, from, to, why }]. */
  log = [];

  constructor({ now, hidden = false, hiddenSaveMs = HIDDEN_SAVE_MS, periodMs = PERIOD_MS, pingMs = PING_MS, silentMs = SILENT_MS } = {}) {
    this.opts = { hiddenSaveMs, periodMs, pingMs, silentMs };
    this.hidden = hidden;
    this.hiddenAt = hidden ? now : null;
    this.heardAt = now;
  }

  #to(state, now, why) {
    if (this.state === state || this.state === 'stopped') return;
    this.log.push({ t: Math.round(now), from: this.state, to: state, why });
    if (this.log.length > 50) this.log.shift();
    this.state = state;
  }

  /** The state a live machine has with the page as it is now. */
  #live() {
    return this.hidden ? 'hidden' : 'running';
  }

  /** The machine runs (restored, booted). */
  ready(now) {
    this.heardAt = now;
    this.savedAt ??= now;
    this.periodicAt = now;
    if (this.state === 'starting') this.#to(this.#live(), now, 'ready');
  }

  /** `document.visibilityState` changed. */
  visibility(hidden, now) {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    this.hiddenAt = hidden ? now : null;
    // Back in view: the Worker gets a fresh grace period (its messages were
    // not read while the page's timers were throttled).
    if (!hidden) this.heardAt = now;
    if (this.state === 'running' || this.state === 'hidden' || this.state === 'silent') this.#to(this.#live(), now, hidden ? 'hidden' : 'visible');
  }

  /** The browser froze the page (`freeze`). */
  freeze(now) {
    if (this.state === 'starting' || this.state === 'stopped') return;
    this.#to('frozen', now, 'freeze');
  }

  /** The browser resumed a frozen page (`resume`). */
  resume(now) {
    this.heardAt = now;
    if (this.hidden) this.hiddenAt = now;
    if (this.state === 'frozen') this.#to(this.#live(), now, 'resume');
  }

  /** Any message from the Worker. */
  heard(now) {
    this.heardAt = now;
    if (this.state === 'silent') this.#to(this.#live(), now, 'answered');
  }

  /** A foreground save started (true) or ended (false). */
  setBusy(busy, now) {
    this.busy = busy;
    this.heardAt = now;
  }

  /** A snapshot was saved. */
  saved(now) {
    this.savedAt = now;
    this.periodicAt = now;
  }

  /** The machine stopped for good. */
  stop(reason, now) {
    if (this.state === 'stopped') return;
    this.reason = reason;
    this.#to('stopped', now, reason);
  }

  /**
   * What to do now: a list of `{ type: 'save', why }` (a save to ask the
   * Worker for; it saves only if something changed since its last save) and
   * `{ type: 'ping' }`. Called about once a second (less often while hidden:
   * the browser throttles the page's timers).
   */
  tick(now) {
    const o = this.opts;
    const acts = [];
    const live = this.state === 'running' || this.state === 'hidden' || this.state === 'silent';
    if (!live) return acts;
    if (this.state === 'hidden' && this.hiddenAt !== null && this.hiddenSaved !== this.hiddenAt && now - this.hiddenAt >= o.hiddenSaveMs) {
      this.hiddenSaved = this.hiddenAt;
      this.periodicAt = now;
      acts.push({ type: 'save', why: 'page hidden' });
    }
    if (this.state !== 'hidden' && Number.isFinite(o.periodMs) && now - this.periodicAt >= o.periodMs) {
      this.periodicAt = now;
      acts.push({ type: 'save', why: 'periodic' });
    }
    if (this.state !== 'hidden') {
      if (now - this.pingAt >= o.pingMs) {
        this.pingAt = now;
        acts.push({ type: 'ping' });
      }
      if (this.state === 'running' && !this.busy && now - this.heardAt >= o.silentMs) this.#to('silent', now, `no answer for ${Math.round((now - this.heardAt) / 1000)} s`);
    }
    return acts;
  }

  /** For `vetroState.lifecycle`. */
  snapshot() {
    return { state: this.state, reason: this.reason, hidden: this.hidden, busy: this.busy, log: this.log.slice() };
  }
}

/**
 * The marker a running machine keeps in localStorage (`SESSION_KEY`): set
 * while it runs, removed when the page goes away cleanly (`pagehide`). Found
 * set at the next start (which holds the machine lock, so no other tab is
 * running), the previous page ended without `pagehide`: the browser
 * discarded it, its renderer crashed, or the computer stopped.
 */
export const SESSION_KEY = 'vetro-session';

/** The marker's text for a machine started at `iso`. */
export function sessionMarker(iso) {
  return JSON.stringify({ running: true, since: iso });
}

/**
 * How the previous page ended: 'discarded' (this load is a discarded tab's
 * reload, `document.wasDiscarded`), 'ended' (the marker was left set: a
 * crash, a killed browser, or a discard Chrome does not report), or null
 * (closed cleanly, or never ran here).
 */
export function previousEnd(marker, wasDiscarded) {
  if (wasDiscarded) return 'discarded';
  if (!marker) return null;
  try {
    return JSON.parse(marker)?.running ? 'ended' : null;
  } catch {
    return null;
  }
}

const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/**
 * The note shown after a restore when the previous page did not end
 * cleanly: `end` from `previousEnd`, `savedAt` the restored save's ISO time
 * (null: the ready-made phone, nothing of the visitor's was saved).
 */
export function resumedText(end, savedAt) {
  if (!end) return null;
  const why = end === 'discarded'
    ? 'The browser closed this tab while it was in the background, to free memory.'
    : 'The last visit ended without closing the page (the browser or the tab stopped).';
  return savedAt
    ? `${why} The phone resumed from its last save, of ${when(savedAt)}; anything done after it is lost.`
    : `${why} The phone had not been saved, so it started again from the ready-made one.`;
}

/** The note of a `silent` machine. */
export const SILENT_TEXT = 'The phone has not answered for a while. It may be busy: wait a little. If it stays like this, reload the page to resume from its last save.';

/** The button that reloads a stopped phone: what it says, from the last save's ISO time or null. */
export function resumeLabel(lastSave) {
  return lastSave ? `Resume from the last save (${when(lastSave)})` : 'Start again';
}
