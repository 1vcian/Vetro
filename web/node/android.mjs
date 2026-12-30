// Vetro's AOSP image in the browser and in Node (M5, ADR 0028): the boot
// phases read from the guest console, the home screen, the boot parameters.
// Uses no Node API.
//
// The GKI kernel writes to ttyAMA0 and init (with `printk.devkmsg=on`) writes
// to kmsg: the lines below are stable from one boot to the next and are
// enough to tell where the machine is. The order is the boot order; a phase
// seen implies the earlier ones.

import { layoutKey, OpfsCache } from './disk.mjs';

/** Boot phases: [name, label, line matcher]. */
export const PHASES = [
  ['kernel', 'kernel', /Booting Linux on physical CPU/],
  ['init', 'init, first stage', /Run \/init as init process/],
  ['init2', 'init, second stage', /init: init second stage started/],
  ['zygote', 'zygote', /init: starting service 'zygote'/],
  ['surfaceflinger', 'graphics (surfaceflinger)', /init: starting service 'surfaceflinger'/],
  ['system_server', 'system_server', /\(system_server\)/],
  // `sys.boot_completed=1`: init queues the sys-boot-completed-set event (an
  // action of init.cutf_cvm.rc in Vetro's image).
  ['booted', 'boot finished', /\(sys\.boot_completed=1\)|sys-boot-completed-set/],
  // Not from the console: the focused window becomes the launcher (before it
  // there is FallbackHome, "Vetro is starting…" since image 64fcd35). Whoever has adb calls `mark`.
  ['home', 'home screen (launcher)', null],
];

const R2_AOSP = 'https://cdn.1vcian.me/aosp';

/**
 * The versions of Vetro's AOSP image the app offers, on R2 (ADR 0022, 0028,
 * 0030), newest first: the first is the default. `…-c60d1ad` is `…-fc198d7`'s
 * image with Launcher3 drawing the system's own Back, Home and Recents on
 * landscape screens (ADR 0081) and vetro-files' CPU request (ADR 0084);
 * `…-fc198d7` stays published for phones saved on it (ADR 0087). `…-fc198d7` (ADR 0066) is
 * `…-f08b79e`'s image with its native code built for plain ARMv8.0-A (no
 * AES/SHA/PMULL without a HWCAP check; f08b79e was removed from R2 on
 * 2026-12-03). `…-f08b79e` (ADR 0043) was
 * the slim image (no telephony, printing, backup, cameras, biometrics, demo
 * apps or unused HALs) on top of `…-8b519e5`'s idle guest (ADR 0040). The
 * older images (`…-8b519e5`, `…-64fcd35`, `…-bd09e2f`, `…-9d91633`) were
 * removed from R2 on 2026-10-09 to stay within the free tier.
 */
export const ANDROID_VERSIONS = [
  {
    version: 'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d',
    label: 'AOSP 15, image 160cb2d (default: tablet-light + phone-light, virtio-snd audio, compact taskbar, Vetro wallpapers)',
    audio: true,
  },
].map((v) => ({ ...v, manifest: `${R2_AOSP}/${v.version}/manifest.json` }));

/**
 * Whether the image of `manifest` (its URL) draws the system's own Back,
 * Home and Recents on a landscape phone screen (ADR 0081: Launcher3's
 * NavButtonLayoutFactory patched, guest/aosp/patches): true only for an
 * entry of ANDROID_VERSIONS marked `landscapeNavKeys`. Images so far are
 * not, and an image the page does not know is taken as not: the page then
 * keeps its own keys there.
 */
export function landscapeNavKeys(manifest) {
  return !!imageOf(manifest)?.landscapeNavKeys;
}

/**
 * Whether the image of `manifest` enables virtio-snd audio playback by default
 * (ABI 28). Older published images keep `false` so their ready-made snapshot
 * keys do not change; `?audio=1` still enables audio on any image.
 */
export function imageHasAudio(manifest) {
  return !!imageOf(manifest)?.audio;
}

/**
 * The entry of ANDROID_VERSIONS a manifest URL is of: the published one, or
 * a copy of it served elsewhere under the version's own directory name (a
 * mirror of the bucket, as the build VM's tests use: the same image, so the
 * page must treat it the same). undefined for any other address.
 */
export function imageOf(manifest) {
  const exact = ANDROID_VERSIONS.find((v) => v.manifest === manifest);
  if (exact) return exact;
  const path = String(manifest ?? '').split(/[?#]/)[0];
  return ANDROID_VERSIONS.find((v) => path.endsWith(`/${v.version}/manifest.json`));
}

/**
 * Images removed from R2: what a visitor's browser keeps for them (ready-made
 * or saved snapshots, boot images, the disk's block cache) can never be used
 * again, and the page deletes it (`forgetRetired`) when it runs a published
 * image. Everything is named explicitly, so that nothing another image
 * still uses is deleted:
 * - `disk` is the version's `web/disk.json`: its size and the SHA-256 of its
 *   text, which name the block cache (optional: unknown for older images);
 * - `images` the SHA-256 of its boot images (`vetro-images/<sha256>.img`)
 *   that NO published image uses. Images are shared between versions (all of
 *   them have the same boot.img, 802c8760…): when retiring a version, list
 *   only those not in any manifest of ANDROID_VERSIONS.
 * The sums come from the images' build outputs (SHA256SUMS next to
 * build-info.txt, vetro_rev=f08b79e and bd09e2f, on the build machine); the
 * manifests are no longer on R2.
 */
export const RETIRED_ANDROID = [
  {
    version: 'android-15.0.0_r36-BP1A.250505.005.D1-f08b79e',
    disk: { size: 16177430528, sha256: 'f734ebd1dc8ffc7a104c4147141da0f0e9d6807029dd40482b81d37cd700fa39' },
    // vendor_boot.img, init_boot.img (boot.img is fc198d7's too).
    images: ['ebd007876c1a255669e7385a097ec9e9da0c6e73f4a66d7e73f5d4291126d7cd', '9d2eaf9768effe0a91b659b0c60bb7f59b0c9a05db0cf6c2e12ddc9d5904e277'],
  },
  {
    version: 'android-15.0.0_r36-BP1A.250505.005.D1-bd09e2f',
    images: ['fe6193cb1f9fd10ccfe2e718c2f81b36072073d8e9d23c2e3276c38c7a7b441e', '5ac0e0e9a716868651dc70dc4737919af95b163b6012467957d3fbf9232165e4'],
  },
  { version: 'android-15.0.0_r36-BP1A.250505.005.D1-fc198d7' },
  { version: 'android-15.0.0_r36-BP1A.250505.005.D1-c60d1ad' },
  { version: 'android-15.0.0_r36-BP1A.250505.005.D1-558acf7' },
];

/** Whether `version` is one of the images the app offers. */
export const publishedAndroid = (version) => ANDROID_VERSIONS.some((v) => v.version === version);

/**
 * Whether a snapshot kept in the browser (`SnapshotStore.entries()`) is for a
 * retired image: an Android snapshot (its metadata has the boot progress) or
 * a partial ready-made download tagged with a retired version, or with no
 * tag at all (kept before the tag existed, 2026-12-03, when every published
 * image but f08b79e was already gone and f08b79e was retired). Linux
 * snapshots and the snapshots of any other image are kept.
 *
 * Limitation: an untagged snapshot says nothing else about its image (its
 * metadata holds the steps, the overlays' generations, the console tail, the
 * boot progress; its key is a digest that cannot be traced back), so a
 * snapshot a developer saved before 2026-12-03 with an image of their own
 * (`?manifest=`) is taken for a retired one too, and deleted the first time
 * the page runs a published image (docs/user/snapshots-and-data.md).
 */
export function retiredSnapshot(entry) {
  const retired = (image) => image === undefined || RETIRED_ANDROID.some((r) => r.version === image);
  if (entry.meta) return entry.meta.progress !== undefined && retired(entry.meta.image);
  return entry.resume !== null && entry.resume !== undefined && retired(entry.resume.image);
}

/** The block cache keys (`LayoutSource.key`) of the retired images' disks. */
export const retiredDiskKeys = () => RETIRED_ANDROID.filter((r) => r.disk).map((r) => layoutKey(`${R2_AOSP}/${r.version}/web/disk.json`, r.disk.size, r.disk.sha256));

/**
 * The file names in `vetro-images/` of the retired images' boot images, but
 * never one of `images` (the running image's, from its manifest).
 */
export function retiredImageNames(images = []) {
  const own = new Set(images.map((f) => f.sha256));
  return [...new Set(RETIRED_ANDROID.flatMap((r) => r.images ?? []))].filter((h) => !own.has(h)).map((h) => `${h}.img`);
}

/**
 * Deletes from the browser's OPFS what it keeps for the retired images: their
 * snapshots in `store` (saved, ready-made or partly downloaded; not `keep`),
 * their boot images in `vetro-images/` (`retiredImageNames`: only those
 * listed, never the running image's `images`; a boot image of any other
 * image stays) and the retired disks' block caches with this block size.
 * Returns { snapshots, files } deleted.
 */
export async function forgetRetired({ store, keep, images, blockSize }) {
  let snapshots = 0;
  let files = 0;
  if (store) {
    for (const e of await store.entries()) {
      if (e.key === keep || !retiredSnapshot(e)) continue;
      await store.remove(e.key);
      snapshots++;
    }
  }
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('vetro-images').catch(() => null);
  if (dir) {
    for (const name of retiredImageNames(images)) await dir.removeEntry(name).then(() => files++, () => {});
  }
  for (const key of retiredDiskKeys()) files += await OpfsCache.remove(key, blockSize);
  return { snapshots, files };
}

/** The version of Vetro's AOSP image the app uses by default. */
export const DEFAULT_MANIFEST = ANDROID_VERSIONS[0].manifest;

/**
 * ADR 0087: the older published images a start may resume a saved phone of,
 * newest first, when no phone is saved for the default image. Only for a
 * start on the default image that nobody chose (no `manifest=`, no choice in
 * the System selector, no `prebuilt=`): a visitor who saved a phone on an
 * image keeps getting it after the default moves on, with their apps; a new
 * visitor gets the new image. Each entry is { version, manifest }.
 */
export function olderImages(manifest, { chosen = false } = {}) {
  if (chosen || manifest !== DEFAULT_MANIFEST) return [];
  return ANDROID_VERSIONS.slice(1).map((v) => ({ version: v.version, manifest: v.manifest }));
}

/**
 * The note shown once when a start resumed a phone of an older image
 * (olderImages): it does not block, and says how to move to the newer one.
 */
export const olderImageNote = (version) => `Your saved phone runs an older system (${version.replace(/^.*-/, 'image ')}); a newer one is available. ` +
  'To move to it, delete the saved phone (Tools → Delete saved data: your apps and files on it go too), ' +
  'or choose the newer system in the System selector (?advanced=1). Until then you keep your phone as it is.';

/**
 * Bootloader parameters for Vetro's AOSP image (ADR 0028): `nokaslr` like
 * tools/aosp/vetro.sh.
 */
export const ANDROID_PARAMS = 'nokaslr';

/**
 * Boot parameters that switch the image from SwiftShader to gfxstream GLES
 * over virtio-gpu 3D (ADR 0037): the same as
 * `vetro_machine::android::GFXSTREAM_PARAMS` (checked by tests/web/gl.mjs).
 */
export const GFXSTREAM_PARAMS = 'androidboot.hardware.egl=emulation androidboot.hardware.gltransport=virtio-gpu-pipe androidboot.hardware.hwcomposer.mode=client androidboot.hardware.hwcomposer.display_framebuffer_format=rgba androidboot.opengles.version=196608';

/**
 * Boot parameters that turn on Cuttlefish's tinyalsa PCM output over
 * virtio-snd (card 0, device 0) when `DEV.SND` is attached (ABI 28).
 * `snd_aloop.index=1` keeps Cuttlefish's ALSA loopback module off card 0 so
 * `virtio_snd` reliably claims card 0 (`pcmC0D0p`) regardless of module load
 * order.
 */
export const AUDIO_PARAMS = 'androidboot.audio.tinyalsa.ignore_output=false snd_aloop.index=1';

/**
 * The guest's graphics without `&gpu=`: 'webgl' (gfxstream on WebGL2, the
 * Worker falls back to SwiftShader where WebGL2 is missing) or null
 * (SwiftShader on the emulated CPU). ADR 0047: the browser's GPU by default.
 * Here, not in the page's script, so the site build can compute the key of
 * the prebuilt snapshot the default path restores (tools/aosp/prebuilt-key.mjs).
 */
export const DEFAULT_GPU = 'webgl';

/**
 * The machine the app builds for Vetro's AOSP image (ADR 0028): the
 * prebuilt snapshot (ADR 0031) is made with exactly this machine, and its key
 * contains it. `files`: virtio-vsock for the file manager (on by default in
 * the app).
 */
/**
 * One ready-made phone for every core count (ADR 0074): with
 * `hotplug`, the Android machine always has ANDROID_CORES cores and the
 * snapshots are made with cores 1.. parked (Linux CPU hotplug); the page
 * brings online as many as the host runs in parallel, the others stay
 * parked. LEGACY_CORES: the core counts of phones visitors saved before.
 */
export const ANDROID_CORES = 4;

/**
 * The cores the page brings online on the 4-core phone (ADR 0074): the
 * form's choice (`chosen`, already 1 where the page is not isolated) capped
 * at ANDROID_CORES, 1 with `cputurns=1`. `auto` (the form's default) gets
 * what `autoCpus()` chose, like an explicit count: the one-core hold of
 * 2026-12-04 ended with the fix of the install freeze (ADR 0042, amendment
 * of 2026-12-04: the other cores wait for the host at the horizon).
 */
export function phoneOnlineCores({ chosen, turns = false }) {
  if (turns) return 1;
  return Math.max(1, Math.min(ANDROID_CORES, chosen));
}
export const LEGACY_CORES = [1, 2];

/** How many CPUs a Linux CPU list names (`0-1,3`: 3), or null if it is not one. */
export function cpuListCount(list) {
  if (typeof list !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(list)) return null;
  let n = 0;
  for (const part of list.split(',')) {
    const [a, b = a] = part.split('-').map(Number);
    if (b < a) return null;
    n += b - a + 1;
  }
  return n;
}

/**
 * The status line about the guest's cores (ADR 0042, 0074), true at every
 * moment. `cores`: the machine's; `parallel`: whether they run in their own
 * Workers; `hotplug`: the 4-core phone, whose cores the page brings online
 * after adb connects (`wanted` of them); `online`: the guest's online list
 * read back then (null before). On the phone every core has its Worker, but
 * only the online ones run the guest's work: before adb the page cannot know
 * which are online (a ready-made phone has one, a phone the visitor saved
 * may have more), so it says what it is doing, not "4 cores in parallel".
 * Null: nothing to say (one core in turns, the machine without hotplug).
 */
export function coresStatus({ cores, parallel, hotplug = false, wanted = cores, online = null }) {
  if (!hotplug) return parallel && cores > 1 ? `${cores} cores in parallel` : null;
  if (online === null) return parallel ? `bringing ${wanted} of the phone's ${cores} cores online` : null;
  const n = cpuListCount(online);
  if (n === null) return `guest cores online: ${online}`;
  return `${n} of the phone's ${cores} cores online${parallel && n > 1 ? ', in parallel' : ''}`;
}

/**
 * Root shell command (adb's shell is uid shell: `su 0`) that leaves cores
 * 1..online-1 online and parks the others, then prints `online=<list>`.
 * `before`: commands run first in the same root shell (the clock).
 */
export function coresOnlineCommand(online, { cores = ANDROID_CORES, before = '' } = {}) {
  const n = Math.max(1, Math.min(cores, online | 0));
  const writes = [];
  for (let i = 1; i < cores; i++) writes.push(`echo ${i < n ? 1 : 0} > /sys/devices/system/cpu/cpu${i}/online`);
  return `su 0 sh -c '${before ? `${before}; ` : ''}${writes.join('; ')}; echo online=$(cat /sys/devices/system/cpu/online)'`;
}

export const ANDROID_MACHINE = { ramMiB: 2048, width: 1280, height: 800, pointer: 'multitouch', net: true, files: true, cpus: ANDROID_CORES };

/**
 * The disk of the AOSP image in the app (the `web/disk.json` map): 1 MiB
 * blocks, 64 of them in the module's memory (the rest in the OPFS cache),
 * writable (copy-on-write in memory). The same for the prebuilt snapshot.
 */
export const ANDROID_DISK = { blockSize: 1 << 20, maxBlocks: 64, readOnly: false, readahead: 1 };

/**
 * vetro-wasm device bits for a machine configuration (`DEV` of vetro.mjs):
 * the same function for the app's Worker and the prebuilt snapshot tool.
 */
export function machineDevices(DEV, c) {
  let devices = DEV.GPU | DEV.KEYBOARD;
  devices |= c.pointer === 'multitouch' ? DEV.MULTITOUCH : DEV.TABLET;
  if (c.net) devices |= DEV.NET;
  if (c.files) devices |= DEV.VSOCK;
  if (c.gpu === 'webgl') devices |= DEV.GPU_3D;
  if (c.snd) devices |= DEV.SND;
  return devices;
}

/** adb command that keeps the screen on and wakes it (after connecting). */
export const ANDROID_WAKE = 'svc power stayon true; settings put system screen_off_timeout 2147483647; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard';

/**
 * Graphics settings (ADR 0039), adb commands after connecting, kept in the
 * guest's /data and idempotent (they run again after every connection):
 * `light` (the app's default and the prebuilt snapshot's): no window and
 * transition animations (full-screen frames the emulated phone draws slowly;
 * they also lengthen opening an app), no in-app animations or window blurs;
 * `full`: Android's own values. Even half-length animators compete with a
 * loading WebView for the guest CPU: disabling them reduced a warm first
 * Search from 28.0-32.8 s / 50 frames to 21.5 s / 26 frames in Vetro.
 */
function graphicsSettings(windowScale, animatorScale, disableBlurs) {
  const values = {
    window_animation_scale: windowScale, transition_animation_scale: windowScale,
    animator_duration_scale: animatorScale, disable_window_blurs: disableBlurs,
  };
  // One provider read after restore. Match whole lines and set each value
  // that changed, including keys absent from the listing.
  const commands = ['current=$(settings list global)'];
  for (const [key, value] of Object.entries(values)) {
    commands.push(`case "\n$current\n" in *'\n${key}=${value}\n'*) ;; *) settings put global ${key} ${value} ;; esac`);
  }
  return commands.join('; ');
}

export const ANDROID_GRAPHICS = {
  light: graphicsSettings('0', '0', '1'),
  full: graphicsSettings('1', '1', '0'),
};

/**
 * The user's first steps on the home screen, run once with adb before the
 * prebuilt snapshot (`tools/aosp/prebuilt-snapshot.mjs --warm`): the app
 * drawer opened with a swipe and closed, Settings opened and closed, back to
 * the home screen. `sleep`s are guest time, long enough on one emulated CPU.
 */
export const ANDROID_WARMUP = (width, height) => {
  const x = Math.round(width / 2);
  return [
    // AOSP ships WebView with verify-only dex artifacts. Compile its shared
    // Java code once before saving, so every embedding app avoids interpreting
    // Chromium startup on its first navigation after restoring the snapshot.
    'cmd package compile -m speed -f com.android.webview',
    `input swipe ${x} ${Math.round(height * 0.85)} ${x} ${Math.round(height * 0.25)} 300; sleep 90`,
    'input keyevent KEYCODE_HOME; sleep 30',
    'am start -W -n com.android.settings/.Settings | tail -n 3; sleep 60',
    'input keyevent KEYCODE_HOME; sleep 30',
    `input swipe ${x} ${Math.round(height * 0.85)} ${x} ${Math.round(height * 0.25)} 300; sleep 45`,
    'input keyevent KEYCODE_HOME; sleep 30; dumpsys window | grep mCurrentFocus',
  ];
};

/** Guest time after the home screen is drawn before the Android snapshot. */
export const ANDROID_HOME_NS = 5_000_000_000n;
/** At most this much guest time from the launcher being focused to the home screen drawn. */
export const HOME_DRAW_NS = 300_000_000_000n;
/** How often (guest time) adb is asked whether the home screen is up. */
export const HOME_POLL_NS = 5_000_000_000n;

/**
 * In-guest compaction before a snapshot (ADR 0031): the clean page cache is
 * dropped and free memory is filled with zeros (a file in /dev, which is
 * tmpfs, then deleted), so those pages are zero in the snapshot. Keeps 96 MiB
 * free for the file itself and lmkd. Prints MemFree and Cached after.
 */
export const ANDROID_COMPACT = "su 0 sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches; free=$(awk \"/MemFree/ {print int(\\$2/1024) - 96}\" /proc/meminfo); dd if=/dev/zero of=/dev/vetro-zeros bs=1M count=$free 2>&1 | tail -1; rm -f /dev/vetro-zeros; grep -E \"MemFree|^Cached\" /proc/meminfo'";

/**
 * What makes an Android snapshot applicable (ADR 0031), the same for the
 * app's own snapshots in OPFS and for the prebuilt one on R2: snapshot format
 * and machine configuration hash of vetro-wasm, the machine (RAM, screen,
 * devices), the image version and the sha256 of its boot images, the
 * bootloader parameters, and the disk map (sha256 of its text and size, not
 * its URL: the same image from R2 or from a local server gives the same key).
 * `snapshotKey` (persist.mjs) of this object is the key.
 */
export function androidKeyParts({ format, configHash, ramMiB, width, height, devices, version, images, params, disk }) {
  return {
    kind: 'android',
    format,
    config: configHash === null || configHash === undefined ? null : configHash.toString(16).padStart(16, '0'),
    ramMiB,
    width,
    height,
    devices,
    android: version,
    images,
    params,
    disk,
  };
}

/**
 * Whether pixel `px` shows app colour `rgb` (within `tol` per channel), in
 * the right order: the images since `…-64fcd35` (ADR 0032) convert their
 * frame to the scanout's BGRX format. The previous image (`…-bd09e2f`)
 * swapped red and blue, and tests accepted both orders until it was the
 * default.
 */
export function colorSeen(px, rgb, tol = 8) {
  return !!px && rgb.every((v, i) => Math.abs(v - px[i]) <= tol);
}

/**
 * adb command for the focused window; the home screen is up if it contains
 * "launcher". The dump is read to the end: `grep -m1` closed the pipe at the
 * first match, dumpsys died with its dump transaction still open in
 * system_server, and every poll left binder errors on the console ("release
 * ... still active", "reply target not found") and a dead process. (The
 * `windows` section alone does not print `mCurrentFocus` on Android 15.)
 */
/**
 * The command that opens an app's launcher activity `component`
 * (`package/class`), for the page (worker.mjs, `adbOpen`) and for the
 * snapshots made with apps open (tools/aosp/prebuilt-chrome.mjs). They must
 * be the same intent: Android brings an app's existing task to the front
 * only for an intent equal to the one that started it, otherwise it starts
 * the activity again on top, and a shared snapshot's app in Recents (ADR
 * 0052, amendment of 2026-12-03) would lose what the visitor sees.
 */
export const openAppCommand = (component) => `${OPEN_APP} '${component}'`;
/**
 * `am start -W -n` without the `am` script around it (Android 15's
 * /system/bin/am is a shell script that runs `cmd activity`): one process
 * less on the emulated CPU. `-W` returns once the app has drawn.
 */
export const OPEN_APP = 'cmd activity start-activity -W -n';

/**
 * Opens package `pkg`'s launcher activity when the page does not know it yet:
 * resolved and started in one shell (one adb round trip less on the way to
 * the app). The first line of its output is `component=<package/class>`.
 */
export const resolveAndOpenCommand = (pkg) =>
  `c=$(cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg} | tail -n 1) && case $c in */*) echo "component=$c" && ${OPEN_APP} "$c" ;; *) echo "no launcher: $c"; exit 1 ;; esac`;

export const HOME_QUERY = 'dumpsys window | grep mCurrentFocus';
export const isHome = (out) => /launcher/i.test(out);

/**
 * Distinct colours on a 16-pixel grid of an RGBA image: with the launcher
 * focused, the scanout can still show FallbackHome for tens of seconds of
 * guest time (text on black, about ten colours); the drawn home screen has
 * many more (icons, wallpaper).
 */
export function gridColors(px, width, height) {
  const seen = new Set();
  for (let y = 0; y < height; y += 16) {
    for (let x = 0; x < width; x += 16) {
      const o = (y * width + x) * 4;
      seen.add((px[o] << 16) | (px[o + 1] << 8) | px[o + 2]);
    }
  }
  return seen.size;
}

/** Grid colours above which the home screen counts as drawn. */
export const HOME_MIN_COLORS = 40;

/** Guest time between two reads of a 3D scanout for the home-screen check. */
export const HOME_READ_NS = 250_000_000n;
/** Guest time after which the scanout is read again even without a new frame. */
export const HOME_REREAD_NS = 5_000_000_000n;

/**
 * When the home-screen check reads a 3D scanout back (worker.mjs,
 * `androidTick`). Reading it is a 2.3 MB `ReadTexture` on the WebGL context
 * plus the copy into the module: done on every slice, a one-core cold boot
 * read the scanout about 7,600 times (17.5 GB) in the 79 s of guest time
 * between the launcher's focus and its first drawn frame (smp-webgl run
 * 47077270991). The scanout's pixels change only with a presented frame:
 * it is read the first time, then after a new frame (`frames`, the
 * executor's count) at most every `HOME_READ_NS`, and every `HOME_REREAD_NS`
 * anyway.
 */
export class ScanoutReads {
  constructor() {
    this.frames = null;
    this.atNs = null;
    this.reads = 0;
  }

  /** Whether to read at guest time `guestNs` with `frames` presented so far. */
  due(guestNs, frames) {
    if (this.atNs !== null) {
      const since = guestNs - this.atNs;
      if (since < HOME_READ_NS || (frames === this.frames && since < HOME_REREAD_NS)) return false;
    }
    this.frames = frames;
    this.atNs = guestNs;
    this.reads++;
    return true;
  }
}

/** Follows the console and tells when a new phase starts. */
export class BootProgress {
  /** Index of the last phase seen (-1 = none). */
  index = -1;
  /** [{ phase, label, guestSecs }] in order. */
  events = [];
  #line = '';

  get phase() {
    return this.index < 0 ? null : PHASES[this.index][0];
  }

  get label() {
    return this.index < 0 ? 'waiting for the kernel' : PHASES[this.index][1];
  }

  /** New console text (string); returns the new phases. */
  feed(text, guestSecs) {
    const out = [];
    const lines = (this.#line + text).split('\n');
    this.#line = lines.pop();
    // A very long line without a newline must not grow forever.
    if (this.#line.length > 4096) this.#line = this.#line.slice(-4096);
    for (const l of lines) {
      for (let k = this.index + 1; k < PHASES.length; k++) {
        if (PHASES[k][2]?.test(l)) {
          // Skipped phases (lost lines) count as seen now.
          for (let j = this.index + 1; j <= k; j++) {
            const ev = { phase: PHASES[j][0], label: PHASES[j][1], guestSecs };
            this.events.push(ev);
            out.push(ev);
          }
          this.index = k;
          break;
        }
      }
    }
    return out;
  }

  /** Marks a phase seen outside the console (the home screen); returns the new phases. */
  mark(phase, guestSecs) {
    const k = PHASES.findIndex((p) => p[0] === phase);
    if (k <= this.index) return [];
    const out = [];
    for (let j = this.index + 1; j <= k; j++) {
      const ev = { phase: PHASES[j][0], label: PHASES[j][1], guestSecs };
      this.events.push(ev);
      out.push(ev);
    }
    this.index = k;
    return out;
  }
}

/**
 * The guest property naming the adb setup that ran (ANDROID_WAKE, the
 * graphics settings, the profile's): a debug.* one, which adb's shell may
 * set. It lives in the guest's RAM, so a snapshot keeps it and the page
 * skips a setup a restored machine already had (40-60 s of guest work).
 */
export const SETUP_PROP = 'debug.vetro.setup';

/**
 * The adb setup after connecting, in order: the screen kept on
 * (ANDROID_WAKE), the graphics settings (`light` or `full`, ADR 0039) and the
 * device profile's commands. The page (web/app/worker.mjs) and the prebuilt
 * snapshot (tools/aosp/prebuilt-snapshot.mjs) run the same list, and both set
 * SETUP_PROP to its setupMark: a visitor's first start from the prebuilt then
 * skips the setup (ADR 0062: about 33 s of a 42 s wait for adb in Chrome).
 */
export function adbSetupCommands(graphics = 'light', profileSetup = []) {
  return [ANDROID_WAKE, ANDROID_GRAPHICS[graphics] ?? ANDROID_GRAPHICS.light, ...profileSetup];
}

/** The WebView's background download jobs turned off by ANDROID_TUNING (ADR 0075). */
export const WEBVIEW_BACKGROUND = [
  'org.chromium.android_webview.services.AwVariationsSeedFetcher',
  'org.chromium.android_webview.nonembedded.AwComponentUpdateService',
];

/**
 * Guest settings that cut work the emulated CPU does not need to do (ADR
 * 0070, 0075), kept apart from the setup above so that changing them does not
 * change its mark (a changed mark runs the whole setup again after every
 * prebuilt restore, ~33 s, until the prebuilt is made again):
 * - no compaction of cached apps (CachedAppOptimizer): an app that goes to
 *   the background had its memory pushed to zram, compressed by the emulated
 *   CPU (~1 s of system_server CPU per app, 10-15 s after it leaves the
 *   screen), and read back at its next opening (~1200 pages). Measured: the
 *   guest CPU saved, the openings' times unchanged within the spread. The
 *   kernel still swaps under memory pressure, and the freezer still stops
 *   cached apps.
 */
export const ANDROID_TUNING = [
  'device_config put activity_manager use_compaction false',
  // ADR 0075: the WebView's variations seed and component updater (jobs that
  // download, unpack and verify field trials and optional components) ran
  // in the visitor's first minutes online, next to the first pages: their
  // own TLS handshakes took 12-37 s on one core and a page's 22 s. Pages do
  // not need them. (A component of a system app: refused to the shell user,
  // so tuningCommand runs it again as root. A phone without that WebView
  // counts as done: `pm path` finds no package, and the mark is set.)
  ...WEBVIEW_BACKGROUND.map((c) => `pm disable com.android.webview/${c} >/dev/null 2>&1 || ! pm path com.android.webview >/dev/null 2>&1`),
];
export const TUNING_PROP = 'debug.vetro.tuning';

/**
 * One shell command applying ANDROID_TUNING once: a property in the guest's
 * RAM (kept by its snapshots) holds the mark of the tuning applied, so after
 * a restore that has it the command is a getprop alone. Each command runs as
 * adb's shell user, and again as root (`su 0`) if that fails; the mark is set
 * only when all of them succeeded, so a failed tuning is tried again at the
 * next adb connection. (`device_config put` works as the shell user: ADR
 * 0070's runs measured no compaction with it.)
 */
export function tuningCommand(commands = ANDROID_TUNING) {
  const mark = setupMark(commands);
  const each = commands.map((c) => `{ ${c} || su 0 ${c}; }`);
  return `[ "$(getprop ${TUNING_PROP})" = ${mark} ] || { ${[...each, `setprop ${TUNING_PROP} ${mark}`].join(' && ')}; }`;
}

/**
 * Sets the guest's clock to `ms` (the visitor's time, milliseconds since the
 * epoch) after a restore, so that TLS and expiring sessions work: through
 * AlarmManager (`cmd alarm set-time`, allowed to adb's shell user), which
 * also tells the system (TIME_SET: the status bar's clock changes at once,
 * not at the next minute); `date` as root if that fails. The milliseconds
 * are computed here: the guest shell's arithmetic is 32-bit.
 */
export function clockCommand(ms) {
  const t = Math.floor(ms);
  return `cmd alarm set-time ${t} >/dev/null 2>&1 || su 0 date -u @${Math.floor(t / 1000)}`;
}

/** An IANA time zone name as it may go into a shell command: letters, digits, `_`, `+`, `-`, up to three `/`. */
const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,3}$/;

/**
 * Sets the guest's time zone to the visitor's (`tz`, an IANA name such as
 * `Europe/Rome`, from `Intl.DateTimeFormat().resolvedOptions().timeZone`),
 * so the status bar shows the visitor's time and not UTC: through
 * AlarmManager (`cmd alarm set-timezone`, allowed to adb's shell user on
 * Android 15 and applied at once, with automatic time zone detection on),
 * again as root if that fails. `tz` reaches a shell: anything but a plain
 * zone name gives null (nothing to run). An unknown zone is ignored by
 * Android (the zone stays as it was).
 */
export function timeZoneCommand(tz) {
  if (typeof tz !== 'string' || tz.length > 64 || !TIME_ZONE.test(tz)) return null;
  const c = `cmd alarm set-timezone ${tz} >/dev/null 2>&1`;
  // ADR 0084: nothing when the guest already has it (no TIMEZONE_CHANGED
  // broadcast and its receivers, seconds of a restored guest's time).
  return `[ "$(getprop persist.sys.timezone)" = ${tz} ] || { ${c} || su 0 ${c}; }`;
}

/** The longest a restored phone shows the saved phone's time with no network (ms from the restore, ADR 0084). */
export const CLOCK_DEFER_MS = 45_000;
/** Guest time this close to the real clock (ms behind at most) counts as caught up: its work after the restore done. */
export const CLOCK_CAUGHT_UP_MS = 250;

/**
 * Whether the guest clock and time zone are set now after a restore (ADR
 * 0084): at once if the phone has a network path (TLS needs the date), else
 * once the guest has caught up with the real clock (`aheadMs`, its work after
 * the restore done: setting the clock starts broadcast receivers in a
 * handful of apps, seconds of guest work that would compete with the
 * visitor's first action), or at `deadline` (performance.now() ms) at the
 * latest, so a visitor who never stops tapping still gets the right time.
 */
export function clockDue({ online = false, aheadMs = 0, now = 0, deadline = 0 } = {}) {
  return !!online || aheadMs >= -CLOCK_CAUGHT_UP_MS || now >= deadline;
}

/** How long the page waits for vetro-files to bring the cores online before adb does it too (ms, ADR 0084). */
export const CORES_FILES_WAIT_MS = 15_000;

/**
 * ADR 0084: the guest cores 1..cores-1 brought online (those below `wanted`)
 * or parked through vetro-files' CPU request (`files.cpu(core, on)`, a
 * GuestFiles), without adb, all three asked at once right after a restore.
 * Resolves with { via: 'files', online, ms } when the daemon did it, or
 * { via: null, why, ms }: no files channel, a daemon without the request
 * (ENOSYS: an older image), another error, or no answer within `waitMs`;
 * then the page brings them online through adb as before.
 */
export async function coresThroughFiles({ files, wanted, cores = ANDROID_CORES, waitMs = CORES_FILES_WAIT_MS, now = () => performance.now() }) {
  const t0 = now();
  if (!files?.cpu) return { via: null, why: 'no files channel', ms: 0 };
  const n = Math.max(1, Math.min(cores, wanted | 0));
  const asks = [];
  for (let i = 1; i < cores; i++) asks.push(files.cpu(i, i < n));
  let timer = null;
  const late = new Promise((ok) => { timer = setTimeout(() => ok('timeout'), waitMs); });
  try {
    const r = await Promise.race([Promise.all(asks).then((masks) => ({ masks })), late]);
    if (r === 'timeout') return { via: null, why: `no answer in ${waitMs} ms`, ms: Math.round(now() - t0) };
    return { via: 'files', online: r.masks.at(-1), ms: Math.round(now() - t0) };
  } catch (e) {
    return { via: null, why: e?.code ?? String(e?.message ?? e), ms: Math.round(now() - t0) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The guest commands a page runs after adb connects to a restored phone
 * (ADR 0084), as two adb shells in this order:
 *
 * - `cores`: the guest cores brought online or parked (ADR 0074), ALONE and
 *   first, before the setup check: a restored phone runs on one core until
 *   it ends, and every other command (and the visitor's first action) is
 *   slower on one core. Null without hotplug.
 * - `rest`: the system read again (`reread`, ADR 0113, only for a phone saved
 *   with damaged system partitions), the guest clock and time zone (`clock`,
 *   `zone`), then the tuning (`tuning`), each followed by a mark with the guest's uptime
 *   (`at:<name> <seconds>`, a shell builtin read, no process) so the page can
 *   say which command cost what (`restoreMarks`). Null if there is nothing.
 */
export function afterRestoreShells({ cores = null, reread = null, clock = null, zone = null, tuning = null } = {}) {
  const mark = (name) => `read u _ < /proc/uptime; echo "at:${name} $u"`;
  const parts = [['reread', reread], ['clock', clock], ['zone', zone], ['tuning', tuning]].filter(([, c]) => c);
  const rest = parts.length ? [mark('start'), ...parts.flatMap(([name, c]) => [c, mark(name)])].join('; ') : null;
  return { cores, rest };
}

/** Set in the guest's RAM once REREAD_COMMAND has run (its snapshots keep it). */
export const REREAD_PROP = 'debug.vetro.reread';

/**
 * For a phone saved while `/data` could cover the system partitions (ADR
 * 0113): the disk gives the image's bytes again, and with this the guest
 * lets go of the damaged pages its cache was saved with, once.
 */
export const REREAD_COMMAND = `[ "$(getprop ${REREAD_PROP})" = 1 ] || { su 0 sh -c 'echo 3 > /proc/sys/vm/drop_caches' && setprop ${REREAD_PROP} 1; }`;

/** The marks of `afterRestoreShells().rest`'s output: guest seconds each command took, in order. */
export function restoreMarks(stdout) {
  const at = [...String(stdout ?? '').matchAll(/^at:(\w+) ([\d.]+)$/gm)].map((m) => [m[1], Number(m[2])]);
  const out = {};
  for (let i = 1; i < at.length; i++) out[at[i][0]] = +(at[i][1] - at[i - 1][1]).toFixed(2);
  return out;
}

/** A short digest of the setup commands (FNV-1a, hex): a changed setup runs again. */
export function setupMark(commands) {
  let h = 0x811c9dc5;
  for (const ch of commands.join('\n')) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

