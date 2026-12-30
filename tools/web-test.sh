#!/bin/sh
# M5: tests of the web app (web/app) and of vetro-wasm's device API,
# without npm dependencies (except the gateway's `ws`, pinned in relay/):
#   1. syntax check of the JS modules (node --check);
#   2. JS unit tests (tests/web/unit.mjs): server with Range, DiskFeeder,
#      key map, terminal, persistence (MemFile, snapshot cache),
#      SQLite reader and file manager viewers;
#   2b. the F-Droid APK Worker (tests/web/fdroid-worker.mjs, ADR 0089): other
#      hosts, paths, methods, origins, upstream redirects and sizes refused,
#      with a recording fetch and no network; loosened copies must fail;
#   3. native reference (tests/boot/tests/web.rs): the same scripts with
#      vetro-wasm's API compiled for the host, interpreter, local disk;
#   4. disk over HTTP Range (tests/web/boot-disk.mjs): the M3 kernel reads and
#      writes a disk served by a local server; instructions and log equal
#      to those with a local disk and to the native reference, also with the
#      restart from the cache;
#   4b. a disk larger than 4 GiB (tests/web/far-disk.mjs, ADR 0113): copies across
#      and past 4, 8 and 12 GiB read back right, and nothing else changed;
#   5. display and inputs via the API (tests/web/devices.mjs): RGBA framebuffer
#      equal to the guest's pattern, cursor, keyboard, tablet, LEDs; instructions
#      and log equal to the native reference;
#   6. connections from JS to a TCP service of the guest
#      (tests/web/hostfwd.mjs, GuestSocket, port forwarding): echo of
#      200 KB, close, refusal; two identical runs;
#   6b. the guest online through the network gateway (tests/web/online.mjs,
#      ADR 0048): GatewayClient and the Node gateway (relay/, its unit and
#      WebSocket tests first), DNS, a 600 KB GET, a refused private address;
#   6c. the Python gateway (relay/py, ADR 0050): its unit tests (standard
#      library only), the page's GatewayClient against it as a child process
#      (relay/test/python.mjs: the scenarios of the Node gateway's test), and
#      the same guest online through it (relay/test/python-online.mjs);
#   7. snapshots and persistent disk overlay via the API (tests/web/snapshot.mjs,
#      M6): saves at the prompt and halfway through boot, restores on new machines (JIT
#      and interpreter), same continuation of the log, same instructions, same overlay
#      file; writes found again by a boot from scratch; overlay of
#      another base discarded; timings and sizes in V8;
#   8. file manager via the API (tests/web/files.mjs, M8, ADR 0020): list,
#      reads, writes that preserve mode and owner as read by the guest,
#      inotify event within 1 s of guest time, 1.2 MB in chunks; SQL
#      in the guest on an open WAL database, seen by the reader in the -wal,
#      rewritten SharedPreferences, non-UTF-8 name (ADR 0021); two
#      identical runs;
#   9. network inspector and timeline via the API (tests/web/inspector.mjs, M7,
#      ADR 0023): JSON and form POST from wget to the sinkhole, list, detail with
#      decoded bodies, HAR, pcapng, requests and DNS attributed to the
#      command; two identical runs;
#  10. record & replay via the API (tests/web/replay.mjs, M10): recording with
#      keyframes, log from a file, keyframes in the archive (Recording), identical
#      replay with JIT and interpreter (console, inspector and timeline equal),
#      jump to an instruction with the same registers and the same memory;
#  11. the app in headless Chrome (tests/web/browser.mjs), if Chrome is available
#      (VETRO_CHROME; otherwise SKIP, which is not a passed test;
#      VETRO_REQUIRE_BROWSER=1 makes it an error): also snapshots and persistent
#      disks in OPFS, the second boot from the snapshot (time measured)
#      and the file manager panel (live tree, a file edited
#      and saved in the panel, reread by the guest with cat; a SQLite cell and
#      a preference changed from the panel and reread by the guest).
#  12. inspector, timeline and record & replay in the app in Chrome
#      (tests/web/browser-analysis.mjs): wget to the sinkhole in the inspector
#      with the decoded JSON body tied to the command in the timeline,
#      download of log, HAR and pcapng, identical replay, jump to an instruction
#      with registers and memory, log reloaded and replayed.
#  13. boot from Android images and 3 GiB of RAM (tests/web/android-boot.mjs,
#      M5, ADR 0028): boot.img and init_boot.img from mkbootimg.py around the
#      M3 kernel, vetro_load_android; instructions and log equal to the native
#      reference; chunked snapshot and restore on a new 3 GiB machine; a tiny
#      JIT code limit with the same execution;
#  14. ADB client against a fake adbd (tests/web/adb.mjs): CNXN, AUTH,
#      shell v2, push (with progress), install, devices;
#  14b. the regression pass of the JavaScript fuzz targets (tests/web/fuzz.mjs,
#      ADR 0100): the saved findings and a fixed-seed run of each reader;
#  15. the app catalog against the fake adbd (tests/web/catalog.mjs, M6,
#      ADR 0033): catalog over HTTP, verified download, install, installed
#      packages, tampered APKs rejected before the device;
#  16. the catalog panel in headless Chrome (tests/web/browser-catalog.mjs):
#      cards, icon under COEP, Install -> downloading -> installing -> Open,
#      Retry after a tampered APK, Update, hidden without a catalog.
#  17. litmus tests of the parallel cores in V8 (tests/web/litmus.mjs, ADR 0042):
#      SB+dmbs, MP+dmbs, MP+rel+acq, the exclusive counter, with the cores in
#      Workers, interpreter and JIT (the software TLB's fast paths); a core
#      Worker that does not load makes startParallel fail, not hang;
#  17a. code modified across cores and more litmus shapes in V8
#      (tests/web/cross-core.mjs, ADR 0093): after the writer's DC CVAU, DSB,
#      IC IVAU, DSB and the reader's ISB the reader runs the new code, with
#      every engine combination; LB, MP+addr, 2+2W, S, R, coherence, IRIW,
#      WRC and Peterson's lock never show a forbidden outcome;
#  17b. lazy restore in V8 (tests/web/lazy.mjs, ADR 0078): the pieces given
#      by a second thread (the fetcher Worker's way) while this one faults,
#      the RAM equal to the eager restore's; the cost of giving a piece;
#  17c. a save the heap cannot hold (tests/web/save-memory.mjs, ADR 0088):
#      refused before it takes anything, never a trap, and the cores start
#      and run after it;
#  17d. a machine whose RAM the module's memory cannot hold (tests/web/ram-region.mjs,
#      ADR 0107): refused with code 'Memory', never a trap, in both builds;
#  18. two guest cores in parallel in the app in Chrome (tests/web/browser-smp.mjs,
#      ADR 0042): threads build, core 1 in a Worker, two processors seen, the
#      snapshot with the cores in turns, restored with the cores parallel again.
#  18a. the page lifecycle (tests/web/browser-lifecycle.mjs, ADR 0091): the
#      Linux demo with two cores hidden (a save), frozen and resumed, its
#      renderer crashed (the hidden save resumed, the page says so), a core
#      Worker dead (stopped, the resume button), the machine Worker closed
#      (silent);
#  18a2. a saved machine exported to a file and imported back
#      (tests/web/browser-snapfile.mjs, ADR 0097);
#  18c. the diagnostic report (tests/web/browser-report.mjs, ADR 0095): shown,
#      copied and downloaded with no request, nothing from the guest in it,
#      reachable when a core Worker died and in a browser without SIMD;
#  18d. a ready-made phone's download that goes quiet (tests/web/browser-stall.mjs,
#      ADR 0099): said on the progress line, asked again from the verified
#      chunk, given up with a plain sentence, kept in the report;
#  18b. the saved data of retired Android images (snapshots, boot images,
#      block cache) deleted from Chrome's OPFS, the rest kept
#      (tests/web/browser-retired.mjs);
#  18c. the visitor's saved phones kept apart in Chrome's OPFS: the plain
#      one under the machine key, the demo one and a third-party app's under
#      their own (tests/web/browser-phones.mjs, ADR 0052 2026-12-03);
#  18d. the live demo page and the embed protocol, served without isolation
#      headers: the phone's frame isolates itself (ADR 0076, one reload), a
#      button pressed while the frame loads is kept until the app posts
#      vetro:ready (once)
#      (tests/web/browser-live.mjs);
#  18e. Document-Isolation-Policy (ADR 0076): a cross-site frame in
#      a page with no isolation headers is cross-origin isolated by the header
#      from its server or its service worker, with third-party cookies
#      blocked and in Incognito too; shared memory, Atomics.wait in a Worker,
#      module Workers, OPFS, WebGL2, CORS Range, WebSocket and postMessage
#      work; the feature switched off isolates nothing
#      (tests/web/dip-isolation.mjs); the embedded Linux phone with `dip=1`
#      runs two cores in parallel, without it one (tests/web/browser-dip-embed.mjs);
#      a first visit claimed by the worker before isolation.js runs is
#      reloaded once and isolated, framed and top-level, and never loops
#      (tests/web/isolation-first-visit.mjs);
#  19. the app online in headless Chrome (tests/web/browser-online.mjs, ADR
#      0048): the Worker's gateway client with the browser's fetch and
#      WebSocket against the Node gateway, DNS, a 600 KB GET, a refusal, a
#      second session from the snapshot, `&net=offline`.
#  20. the app online through the Python gateway in headless Chrome
#      (relay/test/python-browser.mjs, ADR 0050): the browser's fetch (CORS)
#      and WebSocket against relay/py, DNS, a 600 KB GET, a refusal.
#  20. the guest CPU speed in the app in headless Chrome
#      (tests/web/browser-speed.mjs, ADR 0051): at speed 1 a busy loop takes
#      its instructions' worth of real time, with the automatic speed less,
#      guest seconds stay real seconds, the snapshot carries the speed.
#  21. Vetro Connect's local Android viewer in headless Chrome
#      (relay/test/connect-viewer.mjs, M7): a fake Connect and VNC server;
#      wheel scrolling as a one-finger drag, the embedded phone's layout and
#      buttons.
#
#   tools/web-test.sh [--no-jit]
#
# Needs Node >= 22, Python >= 3.10 (python3, or VETRO_PYTHON) and
# target/guest-kernel (tools/guest-kernel/build.sh).
set -eu
cd "$(dirname "$0")/.."

for a in "$@"; do
  case "$a" in
    --no-jit) ;;
    *) echo "usage: tools/web-test.sh [--no-jit]" >&2; exit 2 ;;
  esac
done

command -v node >/dev/null || { echo "ERROR: node not found (Node >= 22 needed)" >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || { echo "ERROR: Node $(node --version), >= 22 needed" >&2; exit 1; }
# The Python gateway (relay/py) and its tests.
python=${VETRO_PYTHON:-python3}
command -v "$python" >/dev/null || { echo "ERROR: $python not found (Python >= 3.10 needed)" >&2; exit 1; }
"$python" -c 'import sys; sys.exit(sys.version_info < (3, 10))' \
  || { echo "ERROR: $("$python" --version), >= 3.10 needed" >&2; exit 1; }
[ -f target/guest-kernel/Image ] && [ -f target/guest-kernel/initramfs.cpio.gz ] \
  || { echo "ERROR: target/guest-kernel missing: run tools/guest-kernel/build.sh" >&2; exit 1; }

# Every step has a hard limit (tools/with-limit.sh): a hung test fails within
# minutes, naming itself, instead of holding CI for hours (litmus.mjs hung
# for six hours on a hosted runner, docs/progress/M4.md 2026-12-04). The
# limits are several times a step's usual time on a 4-thread runner;
# VETRO_LIMIT_SCALE scales them all.
limit=tools/with-limit.sh

echo "==> vetro-wasm (release, wasm32-unknown-unknown)"
$limit 40 cargo build --release --target wasm32-unknown-unknown -p vetro-wasm

echo "==> syntax of the JS modules"
for f in web/app/*.mjs web/node/*.mjs tools/web-serve.mjs tests/web/*.mjs relay/src/*.mjs relay/test/*.mjs; do
  node --check "$f"
done

echo "==> JS unit tests"
$limit 15 node tests/web/unit.mjs

echo "==> the F-Droid APK Worker is not an open proxy (ADR 0089, no network)"
$limit 5 node tests/web/fdroid-worker.mjs

echo "==> network gateway (relay/, ADR 0048): unit, Node gateway, guest online"
$limit 15 node relay/test/unit.mjs
# The Node gateway's only dependency (ws, pinned in relay/package-lock.json).
[ -d relay/node_modules/ws ] || $limit 10 npm ci --prefix relay --omit=dev --ignore-scripts --no-audit --no-fund
$limit 15 node relay/test/node.mjs

echo "==> Python gateway (relay/py, ADR 0050): unit, the page's client against it"
$limit 15 "$python" -m unittest discover -s relay/py -t relay/py
$limit 15 node relay/test/python.mjs

echo "==> native reference (same scripts, interpreter, local disk)"
$limit 40 cargo test --release -p vetro-boot-tests --test web -- --nocapture
# The Node tests must give the same instructions and the same log.
export VETRO_WEB_NATIVE=1

echo "==> disk over HTTP Range"
$limit 15 node tests/web/boot-disk.mjs "$@"

echo "==> disk larger than 4 GiB"
$limit 15 node tests/web/far-disk.mjs "$@"

echo "==> display and inputs via the API"
$limit 15 node tests/web/devices.mjs "$@"

echo "==> connections to the guest via the API"
$limit 15 node tests/web/hostfwd.mjs "$@"

echo "==> the guest online through the Node gateway (ADR 0048)"
$limit 15 node tests/web/online.mjs "$@"

echo "==> the guest online through the Python gateway (ADR 0050)"
$limit 15 node relay/test/python-online.mjs "$@"

echo "==> snapshots and persistent disk overlay via the API (M6)"
$limit 15 node tests/web/snapshot.mjs "$@"

echo "==> file manager via the API (M8)"
$limit 15 node tests/web/files.mjs "$@"

echo "==> network inspector and timeline via the API (M7)"
$limit 15 node tests/web/inspector.mjs "$@"

echo "==> record & replay via the API (M10)"
$limit 15 node tests/web/replay.mjs "$@"

echo "==> boot from boot.img and 3 GiB of RAM (M5)"
$limit 15 node tests/web/android-boot.mjs "$@"

echo "==> ADB client against a fake adbd (M5)"
$limit 15 node tests/web/adb.mjs

echo "==> app catalog against a fake adbd (M6)"
$limit 15 node tests/web/catalog.mjs

echo "==> fuzz regression pass of the JavaScript readers (ADR 0100)"
$limit 5 node tests/web/fuzz.mjs

echo "==> app in headless Chrome"
$limit 15 node tests/web/browser.mjs

echo "==> inspector, timeline and record & replay in the app in Chrome"
$limit 15 node tests/web/browser-analysis.mjs

echo "==> app catalog panel in Chrome (M6)"
$limit 15 node tests/web/browser-catalog.mjs

echo "==> accelerated graphics: WebGL2 executor, GPU snapshot, graphics mode and fallback (ADR 0037)"
$limit 15 node tests/web/gl.mjs

echo "==> litmus tests of the parallel cores in V8 (ADR 0042)"
$limit 40 tools/wasm-threads.sh
$limit 15 node tests/web/litmus.mjs
echo "==> code modified across cores and more litmus shapes in V8 (ADR 0093, ADR 0042)"
$limit 20 node tests/web/cross-core.mjs
echo "==> a save the heap cannot hold: refused, never a trap, the cores run after it (ADR 0088)"
$limit 10 node tests/web/save-memory.mjs
echo "==> a machine whose RAM cannot be had: refused with a reason, never a trap (ADR 0107)"
$limit 10 node tests/web/ram-region.mjs

echo "==> lazy restore with a giver Worker in V8 (ADR 0078)"
$limit 15 node tests/web/lazy.mjs

echo "==> two guest cores in parallel in the app in Chrome (ADR 0042)"
$limit 15 node tests/web/browser-smp.mjs

echo "==> the page lifecycle: hidden, frozen, crashed, a core Worker and the machine Worker gone (ADR 0091)"
$limit 15 node tests/web/browser-lifecycle.mjs

echo "==> a saved machine exported to a file and imported back (ADR 0097)"
$limit 15 node tests/web/browser-snapfile.mjs
echo "==> the diagnostic report: healthy, stopped, unsupported browser (ADR 0095)"
$limit 10 node tests/web/browser-report.mjs

echo "==> a ready-made phone's download that goes quiet (ADR 0099)"
$limit 10 node tests/web/browser-stall.mjs

echo "==> the saved data of retired Android images deleted from OPFS in Chrome"
$limit 15 node tests/web/browser-retired.mjs
echo "==> the visitor's saved phones kept apart in OPFS in Chrome"
$limit 15 node tests/web/browser-phones.mjs
echo "==> the live demo page: requests kept until the embedded app is ready (Chrome)"
$limit 15 node tests/web/browser-live.mjs
echo "==> a first visit: the question on a phone, the empty Network tab and its sample, a stopped app in the scanner, the adb queue (ADR 0110, Chrome)"
$limit 10 node tests/web/browser-first-visit.mjs
echo "==> cross-origin isolation without server headers and two cores in parallel under it (coi-serviceworker, ADR 0042)"
$limit 15 node tests/web/browser-isolation.mjs
echo "==> Document-Isolation-Policy in a cross-site frame, and an embedded phone isolated under it (ADR 0076)"
$limit 15 node tests/web/dip-isolation.mjs
$limit 15 node tests/web/browser-dip-embed.mjs
$limit 15 node tests/web/isolation-first-visit.mjs

echo "==> the app online through the gateway in Chrome (ADR 0048)"
$limit 15 node tests/web/browser-online.mjs

echo "==> the guest CPU speed in the app in Chrome (ADR 0051)"
$limit 15 node tests/web/browser-speed.mjs

echo "==> the app online through the Python gateway in Chrome (ADR 0050)"
$limit 15 node relay/test/python-browser.mjs

echo "==> Vetro Connect's local Android viewer in Chrome: wheel scrolling, the embedded phone's layout (M7)"
$limit 15 node relay/test/connect-viewer.mjs
