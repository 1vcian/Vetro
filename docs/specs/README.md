# Component specs

One spec per component: public interface, invariants, allowed
dependencies, tests that verify its behaviour. Changing an interface
requires an ADR in `docs/adr/` first.

Existing specs:

- `cpu.md` (vetro-cpu: register state, decoder, memory interface towards
  `vetro-mmu`), `mmu.md`, `platform.md` (the `virt` board and its devices),
  `net.md`;
- `jit.md` (JIT to WASM: ABI and interfaces, ADR 0012, 0013 and later),
  `wasm.md` (`vetro-wasm`, the machine in WebAssembly, M4, devices in M5);
- `snapshot.md` (M6: snapshot format and API, ADR 0015);
- `analysis.md` (M7: network analysis, pcapng, HTTP, HAR, ADR 0016),
  `introspection.md` (reading the guest from the outside, ADR 0027);
- `relay.md` (the network gateway protocol, `relay/`, ADR 0048, 0050,
  0065);
- `android-boot.md` (M5: boot.img, vendor_boot, init_boot and bootconfig,
  ADR 0018), `guest-image.md` (the Vetro AOSP image, ADR 0022, 0030),
  `gfxstream.md` (accelerated guest graphics: gfxstream GLES over
  virtio-gpu 3D, WebGL2 executor, ADR 0037);
- `replay.md` (M10: host inputs, recording, replay and seeking, ADR 0019);
- `files.md` (M8: file manager, `vetro-files` daemon over vsock, protocol
  and client, ADR 0020; SQL in the guest, WAL, SharedPreferences and
  non-UTF-8 names, ADR 0021);
- `device-profiles.md` (M10: device profile format, boot parameters and adb
  settings, ADR 0035);
- `image-release.md` (M10: the phone image's GitHub releases, their assets
  and index, the mirror layout and the Downloads page's data, ADR 0073).
