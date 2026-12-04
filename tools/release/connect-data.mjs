#!/usr/bin/env node
// The Downloads page's Vetro Connect section (web/site/downloads/data.json,
// `connect`) from a Connect release on GitHub (ADR 0073): run after a Connect
// release is published, then commit the file. The page reads only this file:
// it never asks GitHub's API itself.
//
//   node tools/release/connect-data.mjs [--tag connect-vX.Y.Z] [--write web/site/downloads/data.json]
//
// Without --tag: the newest `connect-v*` release, a release candidate
// included (the page says so). Reads GitHub's public API (no credentials;
// GITHUB_TOKEN is used if set); without --write it prints the section.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { REPO, siteConnectData } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) return null;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'vetro-release-tools', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
const api = async (path) => {
  const r = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { headers });
  if (!r.ok) throw new Error(`GitHub API ${path}: HTTP ${r.status}`);
  return r.json();
};
const tag = opt('tag');
const all = (await api('releases?per_page=100')).filter((r) => /^connect-v/.test(r.tag_name) && !r.draft).sort((a, b) => (a.published_at < b.published_at ? 1 : -1));
const rel = tag ? await api(`releases/tags/${tag}`) : all[0];
if (!rel) throw new Error('no connect-v* release');
const stable = all.find((r) => !r.prerelease);
const section = siteConnectData({
  tagName: rel.tag_name, name: rel.name, isPrerelease: rel.prerelease, publishedAt: rel.published_at, url: rel.html_url,
  assets: rel.assets.map((a) => ({ name: a.name, size: a.size, digest: a.digest ?? null, url: a.browser_download_url })),
}, stable ? { tagName: stable.tag_name, url: stable.html_url } : null);
const file = opt('write');
if (!file) {
  console.log(JSON.stringify(section, null, 1));
} else {
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  cur.connect = section;
  writeFileSync(file, `${JSON.stringify(cur, null, 1)}\n`);
  console.log(`${file}: Vetro Connect ${section.version}${section.prerelease ? ' (release candidate)' : ''}, ${section.files.length} files`);
}
