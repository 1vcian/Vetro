// F-Droid browser & Installed apps tabs inside the Android Apps panel:
// - F-Droid: instant client-side search & category filtering over the compact
//   F-Droid index (compatible arm64/universal apps), screenshot previews, and
//   1-click SHA-256 verified APK installation via Vetro's in-page ADB client.
// - Installed: lists all user-installed third-party apps (`pm list packages -3`)
//   with Open and Uninstall (`pm uninstall`) buttons.

import { apkInfo } from '../node/apk.mjs';
import { downloadApk, initialState, nextState, PACKAGES_QUERY, parsePackages, sizeText } from '../node/catalog.mjs';
import { FDROID_CATEGORIES, fdroidToEntry, parseFdroidIndex, searchFdroid } from '../node/fdroid.mjs';

const PAGE_SIZE = 10;
const USER_PACKAGES_QUERY = 'pm list packages -3 --show-versioncode';

export class FdroidPanel {
  #el;
  #deps;
  #cfg;
  #index = null;
  #byId = new Map();
  #loading = null;
  #query = '';
  #category = 'All';
  #shown = PAGE_SIZE;
  #packages = new Map();
  /** User-installed packages (pm list packages -3): pkg -> versionCode | null */
  #userPackages = new Map();
  /** packageId -> state (nextState) */
  states = new Map();
  /** packageId -> launcher component */
  #launchers = new Map();
  /** packageId -> rendered card DOM handles */
  #cards = new Map();
  /** packageId -> resolved entry */
  #entries = new Map();
  #dirty = new Set();
  #frame = false;
  #debounce = null;

  /**
   * `el`: { box, search, cats, meta, list, more, note, installedList, installedMeta, installedCount }
   * `cfg`: { indexUrl, apkBase, repoBase, fallbackCatalog }
   */
  constructor(el, deps, cfg) {
    this.#el = el;
    this.#deps = deps;
    this.#cfg = cfg;
    this.#buildCategories();
    el.search.addEventListener('input', () => {
      clearTimeout(this.#debounce);
      this.#debounce = setTimeout(() => {
        this.#query = el.search.value;
        this.#shown = PAGE_SIZE;
        this.#renderList();
      }, 90);
    });
    el.more.addEventListener('click', () => {
      this.#shown += PAGE_SIZE;
      this.#renderList();
    });
  }

  #buildCategories() {
    this.#el.cats.textContent = '';
    for (const cat of FDROID_CATEGORIES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fdroid-cat';
      b.textContent = cat;
      b.setAttribute('aria-pressed', String(cat === this.#category));
      b.addEventListener('click', () => {
        this.#category = cat;
        this.#shown = PAGE_SIZE;
        for (const btn of this.#el.cats.children) {
          btn.setAttribute('aria-pressed', String(btn.textContent === cat));
        }
        this.#renderList();
      });
      this.#el.cats.append(b);
    }
  }

  /** Lazy-loads the compact F-Droid index on first display. */
  async ensureLoaded() {
    if (this.#index) return true;
    if (this.#loading) return this.#loading;
    this.#el.meta.textContent = 'Loading F-Droid catalog…';
    this.#loading = (async () => {
      try {
        const res = await fetch(this.#cfg.indexUrl, { cache: 'default' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.#index = parseFdroidIndex(await res.text());
        this.#byId.clear();
        for (const a of this.#index.apps) this.#byId.set(a.id, a);
        this.#renderList();
        this.#renderInstalled();
        const upd = this.#index.updated ? ` · updated ${this.#index.updated.slice(0, 10)}` : '';
        this.#el.note.textContent = `F-Droid catalog (${this.#index.apps.length.toLocaleString()} compatible apps${upd}). Search runs locally; APKs are verified (SHA-256) before installing.`;
        return true;
      } catch (e) {
        this.#el.meta.textContent = `F-Droid catalog unavailable (${e.message ?? e}).`;
        this.#loading = null;
        return false;
      }
    })();
    return this.#loading;
  }

  /** Reads installed packages from the device (all + third-party user apps). */
  async refresh() {
    try {
      const [allRes, userRes] = await Promise.all([
        this.#deps.shell(PACKAGES_QUERY),
        this.#deps.shell(USER_PACKAGES_QUERY),
      ]);
      this.#packages = parsePackages(allRes.stdout);
      this.#userPackages = parsePackages(userRes.stdout);
      for (const [id, entry] of this.#entries) {
        this.#event(id, { type: 'packages', packages: this.#packages }, entry);
      }
      this.#renderInstalled();
    } catch {}
  }

  /** Installs an F-Droid app by package ID (verified SHA-256 -> adb install). */
  async install(id) {
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(`unknown F-Droid app ${id}`);
    const before = this.states.get(id) ?? initialState();
    this.states.set(id, before);
    if (this.#event(id, { type: 'download', total: entry.size }, entry) === before) return this.states.get(id);
    try {
      const bytes = await downloadApk(entry, {
        onProgress: ({ loaded }) => this.#event(id, { type: 'progress', loaded }, entry),
      });
      const info = await apkInfo(bytes);
      if (info.package !== entry.package) {
        throw new Error(`APK package is ${info.package}, expected ${entry.package}`);
      }
      this.#event(id, { type: 'downloaded' }, entry);
      const r = await this.#deps.install(bytes, `${entry.package}.apk`, (p) => {
        if (typeof p.fraction === 'number') this.#event(id, { type: 'pushing', fraction: p.fraction }, entry);
      });
      if (r?.component) this.#launchers.set(id, r.component.split('/')[1]);
      this.#event(id, { type: 'installed', versionCode: typeof info.versionCode === 'number' ? info.versionCode : null }, entry);
      await this.refresh();
    } catch (e) {
      this.#event(id, { type: 'failed', error: e.message ?? e }, entry);
    }
    return this.states.get(id);
  }

  async open(id, statusEl = null) {
    const card = this.#cards.get(id);
    const out = statusEl ?? card?.status;
    if (out) out.textContent = 'opening…';
    try {
      const r = await this.#deps.open(id, this.#launchers.get(id) ?? null);
      if (out) out.textContent = `opened (${r.component})`;
    } catch (e) {
      if (out) out.textContent = `not opened: ${e.message ?? e}`;
    }
  }

  async uninstall(pkg, statusEl = null) {
    if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(pkg)) return;
    if (statusEl) statusEl.textContent = 'uninstalling…';
    try {
      const r = await this.#deps.shell(`pm uninstall ${pkg}`);
      const txt = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
      if (!/Success/i.test(txt)) throw new Error(txt || 'pm uninstall failed');
      this.#launchers.delete(pkg);
      await this.refresh();
      this.#cfg.onChanged?.();
    } catch (e) {
      if (statusEl) statusEl.textContent = `failed: ${e.message ?? e}`;
    }
  }

  #lookupMeta(pkg) {
    const fd = this.#byId.get(pkg);
    const repoBase = this.#cfg.repoBase || this.#index?.repo;
    if (fd) return fdroidToEntry(fd, { apkBase: this.#cfg.apkBase, repoBase });
    const cur = this.#cfg.fallbackCatalog?.entries;
    if (cur) {
      for (const e of cur.values()) {
        if (e.package === pkg) return e;
      }
    }
    return null;
  }

  #renderInstalled() {
    const installedNames = new Map();
    for (const pkg of this.#userPackages.keys()) {
      const meta = this.#lookupMeta(pkg);
      installedNames.set(pkg, meta?.name ?? pkg.split('.').pop());
    }
    this.#cfg.onInstalledChange?.(installedNames);
    if (!this.#el.installedList) return;
    const pkgs = [...this.#userPackages.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    if (this.#el.installedCount) {
      this.#el.installedCount.textContent = pkgs.length ? `(${pkgs.length})` : '';
    }
    this.#el.installedList.textContent = '';
    if (!pkgs.length) {
      this.#el.installedMeta.textContent = 'No user apps installed yet. Install apps from the F-Droid tab or drop an APK above.';
      return;
    }
    this.#el.installedMeta.textContent = `${pkgs.length} installed app${pkgs.length === 1 ? '' : 's'} on this device`;
    for (const [pkg, vc] of pkgs) {
      const meta = this.#lookupMeta(pkg);
      const name = meta?.name ?? pkg.split('.').pop();
      const li = document.createElement('li');
      li.className = 'app-card fdroid-card';
      li.dataset.installed = pkg;

      const iconWrap = this.#makeIcon(name, meta?.icon ?? null);
      const body = document.createElement('div');
      body.className = 'app-body';

      const title = document.createElement('div');
      title.className = 'app-title';
      const strong = document.createElement('strong');
      strong.textContent = name;
      const ver = document.createElement('span');
      ver.className = 'dim';
      ver.textContent = meta?.version ? ` ${meta.version}` : (vc !== null ? ` v${vc}` : '');
      title.append(strong, ver);

      const pkgLine = document.createElement('p');
      pkgLine.className = 'app-meta mono dim';
      pkgLine.textContent = pkg;

      const desc = document.createElement('p');
      desc.className = 'app-desc dim';
      desc.textContent = meta?.description ? `${meta.description}` : '';
      if (!desc.textContent) desc.hidden = true;

      const row = document.createElement('div');
      row.className = 'app-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'app-button';
      openBtn.textContent = 'Open';
      const unBtn = document.createElement('button');
      unBtn.type = 'button';
      unBtn.className = 'fdroid-uninstall-btn';
      unBtn.textContent = 'Uninstall';
      const status = document.createElement('span');
      status.className = 'app-status dim';

      openBtn.addEventListener('click', () => this.open(pkg, status));
      unBtn.addEventListener('click', async () => {
        openBtn.disabled = true;
        unBtn.disabled = true;
        unBtn.textContent = 'Uninstalling…';
        await this.uninstall(pkg, status);
        openBtn.disabled = false;
        unBtn.disabled = false;
        unBtn.textContent = 'Uninstall';
      });

      row.append(openBtn, unBtn, status);
      body.append(title, pkgLine, desc, row);
      li.append(iconWrap, body);
      this.#el.installedList.append(li);
    }
  }

  #makeIcon(name, iconUrl) {
    const iconWrap = document.createElement('div');
    iconWrap.className = 'fdroid-icon-wrap';
    const fallback = document.createElement('span');
    fallback.className = 'fdroid-monogram';
    fallback.textContent = (name[0] || '?').toUpperCase();
    iconWrap.append(fallback);
    if (iconUrl) {
      const icon = document.createElement('img');
      icon.className = 'app-icon';
      icon.alt = '';
      icon.width = 48;
      icon.height = 48;
      icon.loading = 'lazy';
      icon.decoding = 'async';
      icon.referrerPolicy = 'no-referrer';
      icon.addEventListener('load', () => { fallback.hidden = true; });
      icon.addEventListener('error', () => { icon.remove(); fallback.hidden = false; });
      icon.src = iconUrl;
      iconWrap.append(icon);
    }
    return iconWrap;
  }

  #renderList() {
    if (!this.#index) return;
    const { items, total } = searchFdroid(this.#index.apps, {
      query: this.#query,
      category: this.#category,
      offset: 0,
      limit: this.#shown,
    });
    const label = this.#query.trim()
      ? `${total.toLocaleString()} match${total === 1 ? '' : 'es'} for “${this.#query.trim()}”`
      : this.#category === 'All'
        ? `${total.toLocaleString()} compatible apps (newest first)`
        : `${total.toLocaleString()} apps in ${this.#category}`;
    this.#el.meta.textContent = label;
    this.#el.list.textContent = '';
    this.#cards.clear();
    const repoBase = this.#cfg.repoBase || this.#index.repo;
    for (const app of items) {
      const entry = this.#entries.get(app.id) ?? fdroidToEntry(app, { apkBase: this.#cfg.apkBase, repoBase });
      this.#entries.set(app.id, entry);
      if (!this.states.has(app.id)) {
        const s = nextState(initialState(), { type: 'packages', packages: this.#packages }, entry);
        this.states.set(app.id, s);
      }
      const card = this.#card(entry);
      this.#cards.set(app.id, card);
      this.#el.list.append(card.li);
      this.#renderCard(app.id);
    }
    const rem = total - items.length;
    this.#el.more.hidden = rem <= 0;
    if (rem > 0) this.#el.more.textContent = `Show more (${Math.min(PAGE_SIZE, rem)} of ${rem.toLocaleString()} remaining)`;
  }

  #card(e) {
    const mk = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const li = mk('li', 'app-card fdroid-card');
    li.dataset.app = e.id;

    const iconWrap = this.#makeIcon(e.name, e.icon);

    const body = mk('div', 'app-body');
    const title = mk('div', 'app-title');
    title.append(mk('strong', '', e.name), mk('span', 'dim', ` ${e.version}`));
    if (e.categories[0]) title.append(mk('span', 'app-badge', e.categories[0]));

    const desc = mk('p', 'app-desc', e.description || e.package);
    const meta = mk('p', 'app-meta dim');
    const pageLink = mk('a', '', 'F-Droid');
    pageLink.href = e.fdroidPage;
    pageLink.target = '_blank';
    pageLink.rel = 'noopener';
    const srcLink = mk('a', '', 'source');
    srcLink.href = e.source;
    srcLink.target = '_blank';
    srcLink.rel = 'noopener';
    meta.append(`${sizeText(e.size)} · ${e.license} · `, pageLink, ' · ', srcLink);

    const row = mk('div', 'app-actions');
    const button = mk('button', 'app-button');
    button.type = 'button';
    button.addEventListener('click', () => {
      const s = this.states.get(e.id);
      if (s?.phase === 'installed') this.open(e.id).catch(() => {});
      else this.install(e.id);
    });

    let previewBox = null;
    if (e.screenshots.length) {
      const prevBtn = mk('button', 'fdroid-preview-btn', 'Preview');
      prevBtn.type = 'button';
      prevBtn.setAttribute('aria-expanded', 'false');
      previewBox = mk('div', 'fdroid-previews');
      previewBox.hidden = true;
      let built = false;
      prevBtn.addEventListener('click', () => {
        const show = previewBox.hidden;
        previewBox.hidden = !show;
        prevBtn.setAttribute('aria-expanded', String(show));
        if (show && !built) {
          built = true;
          for (const url of e.screenshots) {
            const img = mk('img', 'fdroid-shot');
            img.alt = `${e.name} screenshot`;
            img.height = 150;
            img.decoding = 'async';
            img.referrerPolicy = 'no-referrer';
            img.addEventListener('error', () => img.remove());
            img.src = url;
            previewBox.append(img);
          }
        }
      });
      row.append(button, prevBtn);
    } else {
      row.append(button);
    }

    const bar = mk('progress', 'app-progress');
    bar.max = 1;
    const status = mk('span', 'app-status dim');
    row.append(bar, status);

    body.append(title, desc, meta, row);
    if (previewBox) body.append(previewBox);
    li.append(iconWrap, body);
    return { li, button, bar, status };
  }

  #event(id, event, entry) {
    const prev = this.states.get(id) ?? initialState();
    const next = nextState(prev, event, entry);
    if (next !== prev) {
      this.states.set(id, next);
      if (event.type === 'progress' || event.type === 'pushing') this.#later(id);
      else this.#renderCard(id);
    }
    return next;
  }

  #later(id) {
    this.#dirty.add(id);
    if (this.#frame) return;
    this.#frame = true;
    const flush = () => {
      this.#frame = false;
      for (const d of this.#dirty) this.#renderCard(d);
      this.#dirty.clear();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
    else setTimeout(flush, 16);
  }

  #renderCard(id) {
    const s = this.states.get(id);
    const c = this.#cards.get(id);
    if (!s || !c) return;
    c.li.dataset.state = s.phase;
    c.bar.hidden = s.phase !== 'downloading' && s.phase !== 'installing';
    if (s.fraction === null) c.bar.removeAttribute('value');
    else c.bar.value = s.fraction;
    c.button.disabled = s.phase === 'downloading' || s.phase === 'installing';
    switch (s.phase) {
      case 'absent':
        c.button.textContent = s.outdated ? 'Update' : 'Install';
        c.status.textContent = s.outdated ? `v${s.installedCode} installed` : '';
        break;
      case 'downloading':
        c.button.textContent = 'Downloading…';
        c.status.textContent = `${sizeText(s.loaded)} of ${sizeText(s.total)}`;
        break;
      case 'installing':
        c.button.textContent = 'Installing…';
        c.status.textContent = s.fraction === null ? 'verified, sending to device' : s.fraction < 1 ? `sending (${Math.round(s.fraction * 100)}%)` : 'installing (pm)';
        break;
      case 'installed':
        c.button.textContent = 'Open';
        c.status.textContent = 'installed';
        break;
      case 'failed':
        c.button.textContent = 'Retry';
        c.status.textContent = `failed: ${s.error}`;
        break;
    }
  }
}
