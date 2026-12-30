// Where the page keeps the visitor's phones since ADR 0113. Uses no Node API.
//
// A phone saved now holds disk positions past 4 GiB as they are. An older page
// (a tab left open, a site put back to an earlier version) refuses to restore
// it, but then starts another phone and saves that one over it, under the same
// name. So the files have a name of their own, `w64.<key>.…`, which an older
// page neither finds nor replaces nor deletes; the keys do not change.
//
// A phone saved before, under the plain name, is read from there, and gives
// way to the first new save, as any save replaces the one before. If a phone
// is there under both names (an older page made one in between), the new one
// is used and the other is left alone.

import { SnapshotStore } from './persist.mjs';

const PREFIX = 'w64.';

/** The methods of `SnapshotStore`, over one. */
export class PhoneStore {
  #s;

  constructor(store) {
    this.#s = store;
  }

  static async opfs(name) {
    return new PhoneStore(await SnapshotStore.opfs(name));
  }

  static memory() {
    return new PhoneStore(SnapshotStore.memory());
  }

  /** The name phone `key` is kept under now: the plain one only for a phone saved before. */
  async #at(key) {
    if (await this.#s.loadMeta(PREFIX + key)) return PREFIX + key;
    return (await this.#s.loadMeta(key)) ? key : PREFIX + key;
  }

  /** Writes with `write(name)`; `done()` after it is in place removes what it replaces. */
  async #replacing(key) {
    const has = !!(await this.#s.loadMeta(PREFIX + key));
    return { name: PREFIX + key, done: async () => (has ? undefined : this.#s.remove(key)) };
  }

  async #target(key, method) {
    const { name, done } = await this.#replacing(key);
    const t = await this.#s[method](name);
    return {
      ...t,
      finish: async (...a) => {
        const r = await t.finish(...a);
        await done();
        return r;
      },
    };
  }

  async load(key) {
    return this.#s.load(await this.#at(key));
  }
  async loadMeta(key) {
    return (await this.#s.loadMeta(PREFIX + key)) ?? this.#s.loadMeta(key);
  }
  async openReader(key) {
    return this.#s.openReader(await this.#at(key));
  }
  async readInto(key, view) {
    return this.#s.readInto(await this.#at(key), view);
  }
  async snapFile(key) {
    return this.#s.snapFile(await this.#at(key));
  }

  async saveStream(key, meta, produce) {
    const { name, done } = await this.#replacing(key);
    const size = await this.#s.saveStream(name, meta, produce);
    await done();
    return size;
  }
  async save(key, meta, bytes) {
    const { name, done } = await this.#replacing(key);
    await this.#s.save(name, meta, bytes);
    await done();
  }
  saveTarget(key) {
    return this.#target(key, 'saveTarget');
  }
  importTarget(key) {
    return this.#target(key, 'importTarget');
  }
  downloadTarget(key) {
    return this.#target(key, 'downloadTarget');
  }

  /** `SnapshotStore.entries()` by key: of a phone under both names, the new one. */
  async entries() {
    const all = await this.#s.entries();
    const now = new Map(all.filter((e) => e.key.startsWith(PREFIX)).map((e) => [e.key.slice(PREFIX.length), e]));
    const before = all.filter((e) => !e.key.startsWith(PREFIX) && !(now.get(e.key)?.meta || (now.has(e.key) && !e.meta)));
    for (const e of before) now.delete(e.key);
    return [...before, ...[...now].map(([key, e]) => ({ ...e, key }))];
  }

  /** Under both names. */
  async remove(key) {
    await this.#s.remove(PREFIX + key);
    await this.#s.remove(key);
  }

  async saveNoPrefetch(key, iso) {
    return this.#s.saveNoPrefetch(await this.#at(key), iso);
  }
  async loadNoPrefetch(key) {
    return this.#s.loadNoPrefetch(await this.#at(key));
  }
  /** Written before the save it goes with, so under the new name. */
  async saveJitHot(key, bytes) {
    return this.#s.saveJitHot(PREFIX + key, bytes);
  }
  async loadJitHot(key) {
    return this.#s.loadJitHot(await this.#at(key));
  }
}
