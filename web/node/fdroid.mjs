// Client-side F-Droid catalog (search, categories, previews, verified APK
// downloads). Uses no Node API so web/app and tests can share it.
//
// The compact index (`fdroid-index.json`, built by
// tools/catalog/build-fdroid-index.py from F-Droid's index-v2.json) is hosted
// statically on R2 (~900 KiB gzip, zero Worker requests for browsing and
// searching). Only an explicit APK install requests the APK through the CORS
// proxy, and every download is verified against its SHA-256 from the index.

export const FDROID_FORMAT = 1;
export const FDROID_REPO = 'https://f-droid.org/repo';
export const FDROID_INDEX_URL = 'https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/catalog/fdroid-index.json';
export const FDROID_APK_BASE = 'https://vetro-fdroid-apk.medrihanlucian.workers.dev/apk';

/** Curated top categories shown as quick filter pills (in order). */
export const FDROID_CATEGORIES = [
  'All',
  'Games',
  'Internet',
  'Multimedia',
  'System',
  'Science & Education',
  'Security',
  'Reading',
  'Navigation',
  'Writing',
  'Development',
  'Graphics',
];

function matchesCategory(app, cat) {
  if (!cat || cat === 'All') return true;
  if (cat === 'Games') return app.categories.some((c) => c === 'Games' || c.endsWith(' Game') || c === 'Game Helper');
  return app.categories.includes(cat);
}

/** Parses a compact fdroid-index.json (text or object). */
export function parseFdroidIndex(input) {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  if (!data || typeof data !== 'object') throw new Error('fdroid index: not an object');
  if (data.format !== FDROID_FORMAT) throw new Error(`fdroid index: unsupported format ${data.format}`);
  if (!Array.isArray(data.apps)) throw new Error('fdroid index: missing apps list');
  const apps = [];
  for (const a of data.apps) {
    if (!a || typeof a.id !== 'string' || typeof a.a !== 'string' || typeof a.h !== 'string' || !a.sz) continue;
    apps.push({
      id: a.id,
      name: a.n || a.id,
      summary: a.s || '',
      categories: Array.isArray(a.c) ? a.c : [],
      icon: typeof a.i === 'string' ? a.i : '',
      screenshots: Array.isArray(a.ss) ? a.ss : [],
      version: String(a.v ?? ''),
      versionCode: typeof a.vc === 'number' ? a.vc : null,
      apkName: a.a,
      size: Number(a.sz),
      sha256: a.h.toLowerCase(),
      license: a.l || 'Unknown',
      source: typeof a.src === 'string' ? a.src : `https://f-droid.org/packages/${encodeURIComponent(a.id)}/`,
      updated: Number(a.u) || 0,
      // Precomputed lowercase search haystack.
      _n: (a.n || a.id).toLowerCase(),
      _s: (a.s || '').toLowerCase(),
      _id: a.id.toLowerCase(),
    });
  }
  return {
    format: data.format,
    updated: typeof data.updated === 'string' ? data.updated : null,
    repo: typeof data.source === 'string' ? data.source.replace(/\/$/, '') : FDROID_REPO,
    categories: Array.isArray(data.categories) ? data.categories : [],
    apps,
  };
}

/**
 * Scores and filters F-Droid apps client-side.
 * Returns { items, total } with at most `limit` apps.
 */
export function searchFdroid(apps, { query = '', category = 'All', offset = 0, limit = 24 } = {}) {
  const q = query.trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const cat = category && category !== 'All' ? category : null;

  if (!tokens.length && !cat) {
    return { items: apps.slice(offset, offset + limit), total: apps.length };
  }
  if (!tokens.length) {
    const matched = apps.filter((a) => matchesCategory(a, cat));
    return { items: matched.slice(offset, offset + limit), total: matched.length };
  }

  const scored = [];
  for (const a of apps) {
    if (!matchesCategory(a, cat)) continue;
    let score = 0;
    let ok = true;
    for (const t of tokens) {
      if (a._n === t) score += 120;
      else if (a._n.startsWith(t)) score += 80;
      else if (a._n.includes(` ${t}`)) score += 60;
      else if (a._n.includes(t)) score += 40;
      else if (a._id.includes(t)) score += 25;
      else if (a._s.includes(t)) score += 15;
      else {
        ok = false;
        break;
      }
    }
    if (ok) scored.push([score, a]);
  }
  scored.sort((x, y) => (y[0] - x[0]) || (y[1].updated - x[1].updated));
  const total = scored.length;
  return { items: scored.slice(offset, offset + limit).map((x) => x[1]), total };
}

/** Resolves an F-Droid repo asset path (icon or screenshot) against `repoBase`. */
export function fdroidAssetUrl(path, repoBase = FDROID_REPO) {
  if (!path) return null;
  return `${repoBase.replace(/\/$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** Converts an F-Droid index app into a Catalog-compatible entry for downloadApk(). */
export function fdroidToEntry(app, { apkBase, repoBase = FDROID_REPO }) {
  const cleanBase = apkBase.replace(/\/$/, '');
  const apkFile = app.apkName.replace(/^\/+/, '');
  return {
    id: app.id,
    name: app.name,
    package: app.id,
    version: app.version,
    versionCode: app.versionCode,
    apk: `${cleanBase}/${apkFile}`,
    size: app.size,
    sha256: app.sha256,
    license: app.license,
    source: app.source,
    icon: fdroidAssetUrl(app.icon, repoBase),
    screenshots: app.screenshots.map((p) => fdroidAssetUrl(p, repoBase)).filter(Boolean),
    description: app.summary,
    categories: app.categories,
    fdroidPage: `https://f-droid.org/packages/${encodeURIComponent(app.id)}/`,
  };
}
