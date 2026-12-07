// The key of the phone Vetro Connect runs on this computer (ADR 0050). Connect
// opens the page with it in the address's fragment: `#local=<key>` on the
// site (with `?gateway=http://127.0.0.1:<port>`), `#<key>` on Connect's own
// copy of the page. Read once, it leaves the address bar and the browser's
// history (`history.replaceState`); this tab keeps it (sessionStorage) so
// that a reload still finds it, and a new visit in the same tab does not.
// Shared by the site (start.mjs) and Connect's workspace (served by Connect
// as /machine/app/local-key.mjs).

export const LOCAL_KEY = 'vetro.local-key';
const FORM = /^#(?:local=)?([\w-]{16,})$/;

/** The page's environment: `{location, history, storage, navigation}`. */
export function browserEnv() {
  let storage = null;
  try { storage = globalThis.sessionStorage ?? null; } catch { /* storage blocked */ }
  const navigation = globalThis.performance?.getEntriesByType?.('navigation')?.[0]?.type ?? 'navigate';
  return {location: globalThis.location, history: globalThis.history, storage, navigation};
}

function stored({storage, navigation}) {
  // Only a reload (or back/forward) of the same page: a link followed in
  // this tab is a new visit, which must not turn into the local phone.
  if (navigation !== 'reload' && navigation !== 'back_forward') return '';
  try { return storage?.getItem(LOCAL_KEY) ?? ''; } catch { return ''; }
}

/** The key, without changing anything ('' if there is none). */
export function peekLocalKey(env = browserEnv()) {
  return FORM.exec(env.location.hash)?.[1] ?? stored(env);
}

/** The key, and the fragment removed from the address and the history. */
export function takeLocalKey(env = browserEnv()) {
  const match = FORM.exec(env.location.hash);
  if (!match) return stored(env);
  try { env.storage?.setItem(LOCAL_KEY, match[1]); } catch { /* storage blocked: no reload */ }
  env.history.replaceState(env.history.state, '', env.location.pathname + env.location.search);
  return match[1];
}

/**
 * Direct same-origin workspace URL served by Vetro Connect itself
 * (`http://127.0.0.1:<port>/machine/app/#<key>`), used as a fallback when a
 * browser (such as Safari) blocks HTTPS-to-loopback fetches from the site.
 */
export function connectLocalUrl(gateway, key) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(gateway ?? '')) return null;
  if (!/^[\w-]{16,}$/.test(key ?? '')) return null;
  return `${gateway.replace(/\/+$/, '')}/machine/app/#${key}`;
}
