// The navigation keys' check's pure part (tests/web/browser-navkeys.mjs):
// the keys the system draws in its navigation bar, found in the guest's own
// frame (uiautomator's dump covers only the active window, not the bar's).

/**
 * Light glyphs along the middle line of the bar `bar` ([x1, y1, x2, y2],
 * physical pixels) in an RGBA frame `data` of width `width`: the bar's long
 * side is scanned in a band of +-`band` pixels around its middle line (labels
 * of the launcher's hotseat can reach into the bar's edge, not its middle);
 * a position is lit when a pixel of the band is light (mean of RGB above
 * `light`). Returns the lit runs [{ from, to }] along the long side, runs
 * closer than `gap` merged, runs shorter than `min` dropped. Self-contained
 * (it is also run inside the page).
 */
export function navGlyphs(data, width, bar, { band = 8, light = 200, gap = 6, min = 8 } = {}) {
  const [x1, y1, x2, y2] = bar;
  const across = x2 - x1 >= y2 - y1;
  const mid = across ? Math.round((y1 + y2) / 2) : Math.round((x1 + x2) / 2);
  const [from, to] = across ? [x1, x2] : [y1, y2];
  const runs = [];
  let cur = null;
  for (let p = from; p < to; p++) {
    let lit = false;
    for (let q = mid - band; q <= mid + band && !lit; q++) {
      const [x, y] = across ? [p, q] : [q, p];
      const i = (y * width + x) * 4;
      if ((data[i] + data[i + 1] + data[i + 2]) / 3 > light) lit = true;
    }
    if (lit) {
      if (cur && p - cur.to <= gap) cur.to = p;
      else runs.push((cur = { from: p, to: p }));
    }
  }
  return runs.filter((r) => r.to - r.from + 1 >= min);
}

/** Three keys spread along the bar: exactly three glyphs, the outer ones over 40% of its length apart. */
export function navKeysDrawn(runs, bar) {
  const long = Math.max(bar[2] - bar[0], bar[3] - bar[1]);
  return runs.length === 3 && runs[2].to - runs[0].from > 0.4 * long;
}
