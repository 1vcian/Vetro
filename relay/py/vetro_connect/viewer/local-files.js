import { FilePanel } from './files.mjs';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const kinds = {1: 'fifo', 2: 'char', 4: 'dir', 6: 'block', 8: 'file', 10: 'symlink', 12: 'socket'};

export function connectFiles(shell) {
  const els = Object.fromEntries(['box','status','roots','tree','path','info','mode','save','reload','content','message']
    .map(name => [name, document.getElementById('files-' + name)]));
  const tools = document.getElementById('tools');
  // One NUL-delimited record per path, including names containing newlines.
  const entry = 'stat -c "%f %u %g %s %Y %i %y" -- "$p" && printf "%s\\0" "$p"';
  async function query(command, options) {
    const r = await shell(command, options);
    if (r.exitCode !== 0) throw Error(r.stderr.trim() || 'Android could not read this path.');
    return r.stdout;
  }
  async function entries(path, directory) {
    const source = 'p=' + quote(path) + '; ';
    const command = directory
      ? 'cd -- "$p" && for p in ./* ./.[!.]* ./..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; ' + entry + '; done;'
      : entry;
    const output = await query(source + command);
    return output.split('\0').filter(Boolean).map(record => {
      const newline = record.indexOf('\n');
      if (newline < 0) throw Error('Incomplete Android directory listing.');
      const signature = record.slice(0, newline);
      const [hex, uid, gid, size, mtime] = signature.split(' ');
      const mode = parseInt(hex, 16);
      return {name: record.slice(newline + 1).replace(/^\.\//, ''),
        stat: {kind: kinds[mode >> 12], mode, uid: +uid, gid: +gid, size: +size, mtime: +mtime, signature}};
    });
  }
  async function rpc(op, {path, length, bytes}) {
    if (op === 'watch') return path;
    if (op === 'unwatch') return;
    if (!path.startsWith('/') || path.includes('\0')) throw Error('Use an absolute Android path.');
    if (op === 'list') return entries(path, true);
    if (op === 'stat') return (await entries(path, false))[0].stat;
    if (op === 'read') {
      const p = quote(path);
      const raw = await query('set -o pipefail; [ -f ' + p + ' ] && head -c ' + Number(length) + ' -- ' + p + ' | base64');
      return {data: Uint8Array.from(atob(raw), c => c.charCodeAt(0))};
    }
    if (op === 'write') {
      if (panel.current?.path !== path) throw Error('Reopen the file before saving.');
      const before = panel.current.stat.signature;
      const script = [
        'set -e', 'p=' + quote(path),
        '[ ! -L "$p" ] && [ -f "$p" ] && [ -w "$p" ] || { echo "File is not writable" >&2; exit 1; }',
        't=$(mktemp "${p%/*}/.vetro-edit.XXXXXXXX")',
        `trap 'rm -f -- "$t"' EXIT`,
        'cp --preserve=all -- "$p" "$t"',
        'cat > "$t"',
        '[ "$(wc -c < "$t")" -eq ' + bytes.length + ' ]',
        '[ "$(stat -c "%f %u %g %s %Y %i %y" -- "$p")" = ' + quote(before) +
          ' ] || { echo "File changed in Android. Reload before saving." >&2; exit 1; }',
        'mv -f -- "$t" "$p"',
      ].join('\n');
      await query(script, {stdin: bytes});
      return (await entries(path, false))[0].stat;
    }
    throw Error('This local file view supports reading.');
  }
  const panel = new FilePanel(els, rpc, {sqlReadOnly: true});
  els.box.hidden = false;
  panel.setRoots(['/data/local/tmp', '/sdcard/Download']);
  let connected = false;
  async function poll() {
    try {
      if (!tools.open || document.hidden) return;
      if (!connected) {
        await query('true');
        connected = true;
        panel.onStatus({state: 'Ready', generation: 1});
        els.status.textContent = 'Live · Android files';
      }
      for (const [path, dir] of [...panel.open]) {
        const items = await entries(path, true);
        if (panel.open.get(path) !== dir) continue;
        const before = new Map(dir.entries.map(e => [e.name, e.stat.signature]));
        for (const e of items) {
          if (before.get(e.name) !== e.stat.signature) panel.onEvent({wd: path, mask: 8, name: e.name});
          before.delete(e.name);
        }
        for (const name of before.keys()) panel.onEvent({wd: path, mask: 0x200, name});
      }
    } catch (e) { els.status.textContent = e.message; connected = false; }
    finally { setTimeout(poll, 1500); }
  }
  poll();
  return panel;
}
