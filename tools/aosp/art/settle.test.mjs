// The settle rule of tools/aosp/art-probe.mjs: node --test tools/aosp/art/settle.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Settle } from './settle.mjs';

const grid = (v, n = 100) => new Array(n).fill(v);
/** Feeds `frames(t)` every 100 ms; the command returns at `doneAt`. */
function run(frames, { doneAt = 0, limit = 60_000, ...opts } = {}) {
  const s = new Settle(grid(0), opts);
  for (let t = 100; t <= limit; t += 100) if (s.sample(t, frames(t), t >= doneAt)) return { s, t };
  return { s, t: null };
}

test('a splash that stays still for 3 s, then the app: the app counts', () => {
  // splash (all cells 1) at 1.0 s, app content (all cells 2) at 4.0 s
  const { s, t } = run((t) => grid(t < 1000 ? 0 : t < 4000 ? 1 : 2));
  assert.equal(s.changedMs, 1000);
  assert.equal(s.settledMs, 4000);
  assert.equal(t, 9000);
  assert.deepEqual(s.changes, [1000, 4000]);
});

test('the old 2 s rule would have stopped at the splash', () => {
  const { s } = run((t) => grid(t < 1000 ? 0 : t < 4000 ? 1 : 2), { stillMs: 2000 });
  assert.equal(s.settledMs, 1000);
});

test('not over before the launch command returned', () => {
  // content at 1 s, still afterwards; am -W returns at 12 s
  const { s, t } = run((t) => grid(t < 1000 ? 0 : 1), { doneAt: 12_000 });
  assert.equal(s.settledMs, 1000);
  assert.equal(t, 12_000);
});

test('small movements below minChange do not count as the change, but move the end', () => {
  const small = (t) => { const g = grid(0); if (t >= 500) g[0] = 1; if (t >= 2000) g.fill(3); return g; };
  const { s } = run(small);
  assert.equal(s.changedMs, 2000);
  assert.equal(s.settledMs, 2000);
  assert.deepEqual(s.changes, [500, 2000]);
});

test('never still: no end', () => {
  const { s, t } = run((t) => grid(Math.floor(t / 1000)), { limit: 20_000 });
  assert.equal(t, null);
  assert.equal(s.settledMs, null);
});
