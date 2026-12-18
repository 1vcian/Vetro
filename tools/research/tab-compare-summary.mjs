#!/usr/bin/env node
// Summarises runs of tab-compare.mjs: for each visit and each measure, the
// values of every run and their median, as a Markdown table.
//
//   node tools/research/tab-compare-summary.mjs RUN_DIR...
//
// Each RUN_DIR holds first.json and later.json (tools/research/tab-compare.sh).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dirs = process.argv.slice(2);
const med = (xs) => {
  const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
};
const s = (ms) => (typeof ms === 'number' ? (ms / 1000).toFixed(2) : '-');
const rows = [];
for (const visit of ['first', 'later']) {
  const runs = dirs.map((d) => join(d, `${visit}.json`)).filter(existsSync).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  if (!runs.length) continue;
  const add = (name, vals, fmt = s) => rows.push(`| ${visit} | ${name} | ${vals.map(fmt).join(', ')} | ${fmt(med(vals))} |`);
  add('home screen settled, s from the page load', runs.map((r) => r.home?.settledMs));
  add('MiB from the network by then', runs.map((r) => r.home?.netMiBAtHome), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
  for (const name of ['app drawer', 'Settings', 'scroll Settings', 'home', 'app drawer again', 'app', 'home again']) {
    const acts = runs.map((r) => r.actions?.find((a) => a.name === name));
    add(`${name}: first change, s`, acts.map((a) => a?.firstMs));
    add(`${name}: settled, s`, acts.map((a) => a?.settledFromLastTapMs ?? a?.settledMs));
    const retried = acts.filter((a) => a?.retries).length;
    if (retried) rows.push(`| ${visit} | ${name}: runs whose tap had to be repeated | ${acts.map((a) => a?.retries ?? 0).join(', ')} | |`);
  }
  add('idle CPU, % of one core', runs.map((r) => r.idle?.cpuPercentOfOneCore), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
  add('memory, all Chrome processes, MiB', runs.map((r) => r.memory?.totalFootprintMiB), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
  add('memory, largest process, MiB', runs.map((r) => r.memory?.largest?.[0]?.footprintMiB), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
  add('network in the visit, MiB', runs.map((r) => r.netMiB), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
  add('storage used, MiB', runs.map((r) => r.storage?.usageMiB), (x) => (typeof x === 'number' ? x.toFixed(0) : '-'));
}
console.log('| Visit | Measure | Runs | Median |\n|---|---|---|---|');
console.log(rows.join('\n'));
