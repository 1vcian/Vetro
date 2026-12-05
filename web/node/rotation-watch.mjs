// The guest display's rotation, learnt as it changes (ADR 0081): a tiny
// Java program (rotation-watch/RotationWatch.java, built by
// rotation-watch/build.sh) run with app_process through one long-lived adb
// stream. WindowManager calls it back on every rotation (watchRotation), it
// prints `rotation <n>`; between changes nothing runs in the guest. The page
// (worker.mjs) pushes the dex, starts the watcher once adb is ready, and
// turns the screen when a line arrives (web/app/rotation.mjs). No Node API:
// the Worker imports it.

/** The watcher's dex (base64), written by rotation-watch/build.sh. */
export const ROTATION_DEX_B64 = 'ZGV4CjAzOQDah7yJUCNT1SV41/BX/Aky+5JR7uvRs6usCAAAcAAAAHhWNBIAAAAAAAAAAOgHAAAwAAAAcAAAABUAAAAwAQAACgAAAIQBAAACAAAA/AEAABAAAAAMAgAAAgAAAIwCAADgBQAAzAIAAAYEAAAOBAAAEQQAABYEAAAZBAAAHQQAACEEAAA0BAAARQQAAFsEAAB4BAAAngQAAL8EAADjBAAAAgUAACcFAABHBQAAYwUAAHoFAACRBQAAqAUAALwFAADQBQAA6wUAAP8FAAATBgAAFgYAABoGAAAeBgAAMwYAAEAGAABIBgAAVQYAAFsGAABiBgAAbgYAAHIGAAB4BgAAfgYAAJEGAACWBgAAnwYAAKUGAACwBgAAugYAAMEGAADQBgAA2AYAAAEAAAAGAAAABwAAAAgAAAAJAAAACgAAAAsAAAAMAAAADQAAAA4AAAAPAAAAEAAAABEAAAASAAAAEwAAABQAAAAVAAAAFgAAABcAAAAZAAAAHAAAAAEAAAAAAAAAAAAAAAIAAAAAAAAA4AMAAAUAAAADAAAA6AMAAAUAAAAIAAAA8AMAAAMAAAAQAAAAAAAAAAQAAAARAAAA+AMAABkAAAATAAAAAAAAABoAAAATAAAA+AMAABsAAAATAAAA6AMAABsAAAATAAAAAAQAABIADAAjAAAAEgANACcAAAABAAYAAAAAAAEABwAmAAAAAgAGAAAAAAACAAkAJAAAAAQAAgAiAAAABQAGAAAAAAAHAAMAHwAAAAgAAQAtAAAADAAAACkAAAANAAYAIQAAAA0ACAAoAAAADwAGAAAAAAARAAgAAAAAABEABQAeAAAAEQAEACsAAAASAAcAIAAAAAEAAAAAAAAABQAAAAAAAAAYAAAAwAcAAI8HAAAAAAAAAgAAABEAAAAPAAAAAAAAABgAAADQBwAAnQcAAAAAAAABAAEAAQAAAMQDAAAEAAAAcBAFAAAADgAEAAIAAgAAAMgDAAAaAAAAYgIBACIAEQAaASoAcCAMABAAbiANADAADANuEA4AAwAMA24gCgAyAGICAQBuEAkAAgAOAAEAAQABAAAA0AMAAAQAAABwEAsAAAAOAAUAAQADAAAA1AMAADoAAAAaBC4AcRAEAAQADARxEAYABAAMBCIAAQBwEAAAAAASAXIwBwAEAQoEYgABACICEQAaAyoAcCAMADIAbiANAEIADARuEA4ABAAMBG4gCgBAAGIEAQBuEAkABABiBAAAbhAIAAQACgQ6BAMAKPhxEA8AAQAOABQADgAXAQAOARQPABEADgATAQAOpasBFA9amAACAAAABgAAAAEAAAAQAAAAAQAAAAMAAAABAAAAAAAAAAEAAAAUAAY8aW5pdD4AAUkAA0lMSQABTAACTEkAAkxMABFMUm90YXRpb25XYXRjaCQxOwAPTFJvdGF0aW9uV2F0Y2g7ABRMYW5kcm9pZC9vcy9JQmluZGVyOwAbTGFuZHJvaWQvb3MvU2VydmljZU1hbmFnZXI7ACRMYW5kcm9pZC92aWV3L0lSb3RhdGlvbldhdGNoZXIkU3R1YjsAH0xhbmRyb2lkL3ZpZXcvSVJvdGF0aW9uV2F0Y2hlcjsAIkxhbmRyb2lkL3ZpZXcvSVdpbmRvd01hbmFnZXIkU3R1YjsAHUxhbmRyb2lkL3ZpZXcvSVdpbmRvd01hbmFnZXI7ACNMZGFsdmlrL2Fubm90YXRpb24vRW5jbG9zaW5nTWV0aG9kOwAeTGRhbHZpay9hbm5vdGF0aW9uL0lubmVyQ2xhc3M7ABpMZGFsdmlrL2Fubm90YXRpb24vVGhyb3dzOwAVTGphdmEvaW8vSW5wdXRTdHJlYW07ABVMamF2YS9pby9QcmludFN0cmVhbTsAFUxqYXZhL2xhbmcvRXhjZXB0aW9uOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAGUxqYXZhL2xhbmcvU3RyaW5nQnVpbGRlcjsAEkxqYXZhL2xhbmcvU3lzdGVtOwASUm90YXRpb25XYXRjaC5qYXZhAAFWAAJWSQACVkwAE1tMamF2YS9sYW5nL1N0cmluZzsAC2FjY2Vzc0ZsYWdzAAZhcHBlbmQAC2FzSW50ZXJmYWNlAARleGl0AAVmbHVzaAAKZ2V0U2VydmljZQACaW4ABG1haW4ABG5hbWUAEW9uUm90YXRpb25DaGFuZ2VkAANvdXQAB3ByaW50bG4ABHJlYWQACXJvdGF0aW9uIAAIdG9TdHJpbmcABXZhbHVlAA13YXRjaFJvdGF0aW9uAAZ3aW5kb3cAngF+fkQ4eyJiYWNrZW5kIjoiZGV4IiwiY29tcGlsYXRpb24tbW9kZSI6InJlbGVhc2UiLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MzUsInNoYS0xIjoiYmQ3YjBlMDRkNjQwMDhmZTY5NTc1ZjM2YjFkZGVmY2NmZjE1MmEzMSIsInZlcnNpb24iOiI4LjkuNS1kZXYifQACCQEsGgMCCgIdBAAlHgILASwcARgOAAABAQCAgATMBQEB5AUAAAIAAoGABKgGAQnABgACAAAAeQcAAH8HAAABAAAAhwcAAKwHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAwAAALgHAAAQAAAAAAAAAAEAAAAAAAAAAQAAADAAAABwAAAAAgAAABUAAAAwAQAAAwAAAAoAAACEAQAABAAAAAIAAAD8AQAABQAAABAAAAAMAgAABgAAAAIAAACMAgAAASAAAAQAAADMAgAAAyAAAAQAAADEAwAAARAAAAUAAADgAwAAAiAAADAAAAAGBAAABCAAAAMAAAB5BwAAACAAAAIAAACPBwAAAxAAAAIAAACsBwAABiAAAAIAAADABwAAABAAAAEAAADoBwAA';
/** SHA-256 of the dex, written by rotation-watch/build.sh (checked by tests/web/unit.mjs). */
export const ROTATION_DEX_SHA256 = 'af92ac447b51544e2a7b1b031d0bda62b52cb7505d77530c02fc6b72a256830e';

/** Where the dex goes in the guest (the shell user's own directory, kept in /data). */
export const ROTATION_DEX_PATH = '/data/local/tmp/vetro-rotation.dex';

/** The watcher's process name (`--nice-name`), so an old one can be found by name. */
export const ROTATION_PROCESS = 'vetro-rotation';

/**
 * The adb shell command of the watcher. A watcher left by a restored phone
 * (its adb stream belonged to the machine that saved it) is stopped first,
 * by process name (pkill -x: not the shell running this command, whose
 * arguments name it too); `exec` leaves no shell behind.
 */
export const ROTATION_WATCH = `pkill -x ${ROTATION_PROCESS}; CLASSPATH=${ROTATION_DEX_PATH} exec app_process / --nice-name=${ROTATION_PROCESS} RotationWatch`;

/** The dex as bytes. */
export function rotationDex() {
  const s = atob(ROTATION_DEX_B64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * The page's source (`rotate=1`, ADR 0081; `rotate=watch` keeps the
 * watcher above): WindowManager's
 * own text log of rotation changes (ProtoLog group WM_DEBUG_ORIENTATION
 * turned to logcat, a debug switch kept until the system restarts), the
 * current rotation read once first (`rotation <n>`), then only the lines
 * logged from now on (`-T` with the guest's time, so no old line), filtered
 * in logcat. A logcat of this kind left by a restored phone (its adb stream
 * belonged to the machine that saved it) is stopped first, found by its
 * filter in its command line (not this shell, which is not a logcat).
 */
export const ROTATION_LOG = 'for p in $(pidof logcat); do grep -q \'rotation changed to\' /proc/$p/cmdline 2>/dev/null && kill $p; done; '
  + 'cmd window logging enable-text WM_DEBUG_ORIENTATION >/dev/null; '
  + "t=$(date +'%m-%d %H:%M:%S.000'); "
  + "dumpsys window displays | grep -o 'mRotation=[0-3]' | head -n 1 | sed 's/mRotation=/rotation /'; "
  + "exec logcat -v raw -T \"$t\" -s WindowManager:V -e 'Display id=0 rotation changed to'";
