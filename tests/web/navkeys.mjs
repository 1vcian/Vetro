// The navigation keys' check's pure part (tests/web/browser-navkeys.mjs):
// the keys the system draws in its navigation bar, found in the guest's own
// frame (uiautomator's dump covers only the active window, not the bar's).

/**
 * Glyphs along the middle line of the bar `bar` ([x1, y1, x2, y2], physical
 * pixels) in an RGBA frame `data` of width `width`: the bar's long side is
 * scanned in a band of +-`band` pixels around its middle line (labels of the
 * launcher's hotseat can reach into the bar's edge, not its middle). A pixel
 * is part of a glyph when its brightness (mean of RGB) differs from the
 * band's median by more than `contrast`: light keys on a dark bar (the home
 * screen) and dark keys on a light one (an app's light theme) alike. Returns
 * the runs [{ from, to }] along the long side, runs closer than `gap`
 * merged, runs shorter than `min` dropped. Self-contained.
 */
export function navGlyphs(data, width, bar, { band = 8, contrast = 70, gap = 6, min = 8 } = {}) {
  const [x1, y1, x2, y2] = bar;
  const across = x2 - x1 >= y2 - y1;
  const mid = across ? Math.round((y1 + y2) / 2) : Math.round((x1 + x2) / 2);
  const [from, to] = across ? [x1, x2] : [y1, y2];
  const at = (p, q) => {
    const [x, y] = across ? [p, q] : [q, p];
    const i = (y * width + x) * 4;
    return (data[i] + data[i + 1] + data[i + 2]) / 3;
  };
  const all = [];
  for (let p = from; p < to; p++) for (let q = mid - band; q <= mid + band; q++) all.push(at(p, q));
  all.sort((a, b) => a - b);
  const bg = all[all.length >> 1];
  const runs = [];
  let cur = null;
  for (let p = from; p < to; p++) {
    let lit = false;
    for (let q = mid - band; q <= mid + band && !lit; q++) if (Math.abs(at(p, q) - bg) > contrast) lit = true;
    if (lit) {
      if (cur && p - cur.to <= gap) cur.to = p;
      else runs.push((cur = { from: p, to: p }));
    }
  }
  return runs.filter((r) => r.to - r.from + 1 >= min);
}

/** Three keys along the bar: exactly three glyphs, outer ones over `minSpread` of its length apart (0.4 on phones, 0.12 on sw600dp tablets where Taskbar groups them right-aligned). */
export function navKeysDrawn(runs, bar, { minSpread = 0.4 } = {}) {
  const long = Math.max(bar[2] - bar[0], bar[3] - bar[1]);
  return runs.length === 3 && runs[2].to - runs[0].from > minSpread * long;
}
