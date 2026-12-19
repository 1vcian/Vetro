// The disk prefetch lists shipped with the site (ADR 0090): one per
// ready-made phone, at the same path as on the bucket under `aosp/`
// (`<image version>/<folder>/snapshots/<key>.blocks.json`, the folder ''
// for an image's own phones or `apps/<id>/` for an app's or the demo's).
// The page asks only for a list named here (no request that can 404) and
// checks it against the disk as any list (`prefetchBlocks`). Made with
// tools/aosp/prefetch-list.mjs from the traces in tools/aosp/prefetch-traces/.

export const SITE_PREFETCH_LISTS = Object.freeze([
  // Image 160cb2d: the demo phone of Vetro Live, then the tablet-light and
  // phone-light phones of Vetro Analysis (the phone-light one has the demo's
  // key in another folder).
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/apps/demo/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653.blocks.json',
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/7d11bd86292c75a1667c5062cd80648a.blocks.json',
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653.blocks.json',
]);

// The orders of first use for the lazy restore (ADR 0105): one per
// ready-made phone, `<image version>/<folder>/snapshots/<key>.lazy-order.json`
// as the lists above (the side file's path with `.lazy-order.json`), each
// bound to the side file published there by its SHA-256. Made with
// tools/aosp/lazy-order.mjs from the traces in tools/aosp/lazy-traces/.
export const SITE_LAZY_ORDERS = Object.freeze([
  // Image 160cb2d: the demo phone (and the app phones, whose info files
  // point at it), then the tablet-light and phone-light phones.
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/apps/demo/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653.lazy-order.json',
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/7d11bd86292c75a1667c5062cd80648a.lazy-order.json',
  'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653.lazy-order.json',
]);
