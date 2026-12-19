// A file dropped on the phone (ADR 0098): it goes to the guest's Download
// folder with adb's sync service, then the media scanner is told about it so
// the Files app and the gallery list it. A dropped file's name is untrusted
// input: it is made safe here before it reaches the guest (the sync path and
// a shell command), and every shell use is quoted as well. No Node API: the
// Worker imports it, and tests/web/unit.mjs tests it.

/** Where dropped files go (the shared storage as the shell user sees it). */
export const DROP_DIR = '/sdcard/Download';

/** The largest file a drop sends (the guest's storage lives in the page's memory). */
export const FILE_DROP_MAX = 256 * 1024 * 1024;

/** Room left free in the guest's storage after a drop. */
export const DROP_SPARE = 64 * 1024 * 1024;

/** The longest safe name, in UTF-8 bytes (Linux allows 255; room for " (99)"). */
const NAME_MAX_BYTES = 200;

/** The longest extension kept as one, in characters (after the dot). */
const EXT_MAX = 16;

const utf8 = new TextEncoder();

/**
 * A safe file name for the guest from a dropped file's name: its last path
 * component; letters, digits, marks, spaces and `_-.,()[]+=@` kept, every
 * other character (control characters, slashes, quotes, `$`, backquotes, `;`,
 * `&`, `|`, `<`, `>`, `*`, `?`, `!`, `#`, `~`, `%`, `{`, `}`, `:`, `\`) made
 * `_`; spaces folded; no leading dot or dash (no hidden file, nothing that
 * reads as an option); at most NAME_MAX_BYTES of UTF-8 with the extension
 * kept. Never empty: `file` when nothing is left.
 */
export function safeFileName(name) {
  let s = String(name ?? '').normalize('NFC');
  s = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1);
  s = s.replace(/[^\p{L}\p{N}\p{M} _\-.,()[\]+=@]/gu, '_');
  s = s.replace(/\s+/gu, ' ').trim();
  s = s.replace(/^[.\- ]+/u, '').replace(/[. ]+$/u, '');
  if (/^[_ ]*$/u.test(s)) s = 'file';
  if (utf8.encode(s).length > NAME_MAX_BYTES) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot - 1 <= EXT_MAX ? s.slice(dot) : '';
    let base = ext ? s.slice(0, dot) : s;
    const room = NAME_MAX_BYTES - utf8.encode(ext).length;
    // Whole code points only.
    const cps = [...base];
    while (cps.length && utf8.encode(cps.join('')).length > room) cps.pop();
    base = cps.join('').replace(/[. ]+$/u, '') || 'file';
    s = base + ext;
  }
  return s;
}

/** `name`, then `base (1).ext`, `base (2).ext`, ... : `n` candidates. */
export function nameCandidates(name, n = 20) {
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const out = [name];
  for (let i = 1; i < n; i++) out.push(`${base} (${i})${ext}`);
  return out;
}

/** A word for a POSIX shell: single-quoted, any `'` written as `'\''`. */
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`;
}

/**
 * The shell command that picks the drop's name when the kept clipboard
 * helper is not running (ADR 0098; with it, ClipServer.plan does this
 * without a shell): `df -k` of `dir` (DROP_DIR), a line `--`, then the first
 * candidate that does not exist there (nothing if all do). One program
 * besides the shell (df): each costs time in the emulated phone. Every name
 * is quoted.
 */
export function dropPlanCommand(candidates, dir = DROP_DIR) {
  const names = candidates.map(shellQuote).join(' ');
  const d = shellQuote(dir);
  return `{ [ -d ${d} ] || mkdir -p ${d}; } && cd ${d} && df -k . && echo -- && for n in ${names}; do [ -e "$n" ] || { printf '%s\\n' "$n"; break; }; done`;
}

/** { freeBytes, name } from dropPlanCommand's output (name null if every candidate exists). */
export function parseDropPlan(stdout) {
  const at = stdout.indexOf('\n--\n');
  const df = (at < 0 ? '' : stdout.slice(0, at)).trim().split('\n');
  const after = at < 0 ? '' : stdout.slice(at + 4);
  const fields = df.length > 1 ? df.at(-1).trim().split(/\s+/) : [];
  const kib = Number(fields[3]);
  return { freeBytes: Number.isFinite(kib) && fields.length >= 4 ? kib * 1024 : null, name: after.split('\n')[0] || null };
}

/**
 * The media scanner told about the file at `path` (MediaProvider's receiver
 * for ACTION_MEDIA_SCANNER_SCAN_FILE), so the gallery lists it at once. The
 * URI is percent-encoded and the whole argument quoted.
 */
export function scanCommand(path) {
  const uri = `file://${path.split('/').map(encodeURIComponent).join('/')}`;
  return `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${shellQuote(uri)} >/dev/null`;
}

/** Why a drop of `size` bytes is refused, or null. */
export function dropRefusal(size, freeBytes = null) {
  const mib = (n) => `${Math.round(n / (1 << 20))} MiB`;
  if (size > FILE_DROP_MAX) return `too large: ${mib(size)}; a dropped file can be at most ${mib(FILE_DROP_MAX)}`;
  if (freeBytes !== null && size + DROP_SPARE > freeBytes) return `not enough room in the phone: ${mib(size)} needs ${mib(size + DROP_SPARE)} free, ${mib(freeBytes)} is`;
  return null;
}
