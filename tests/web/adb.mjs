// The ADB client in web/node/adb.mjs (M5/M6, ADR 0028) against the in-memory
// fake adbd of tests/web/fake-adbd.mjs, which speaks AOSP's protocol and
// checks what a real adbd would reject. The test against a real adbd
// (Android in the guest) is in tests/web/android.mjs (VETRO_ANDROID=1) and in
// the long Chrome test.

import { ADB, AdbClient, AdbKey, AdbStream, adbVerify, decodeMessages, encodeMessage, parseBanner } from '../../web/node/adb.mjs';
import { Fail } from './lib.mjs';
import { drive, FakeAdbd, Pipe } from './fake-adbd.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

function check(cond, what) {
  if (!cond) throw new Fail(what);
  console.log(`ok: ${what}`);
}

async function main() {
  // Banner.
  const b = parseBanner('device::ro.product.name=x;ro.product.model=Vetro arm64;features=shell_v2,cmd\0');
  check(b.kind === 'device' && b.props['ro.product.model'] === 'Vetro arm64' && b.features.join() === 'shell_v2,cmd', 'device banner');

  // A fast local adbd can send data before the open() continuation sets onData.
  const stream = new AdbStream({ sendMessage() {} }, 1, 'shell,v2,raw:echo');
  stream.handle({ command: ADB.A_WRTE, arg0: 2, data: new Uint8Array([1, 2, 3]) });
  const received = [];
  stream.onData = bytes => received.push(...bytes);
  check(received.join(',') === '1,2,3', 'early WRTE delivered to the shell reader');

  // Device without authentication (ro.adb.secure=0, userdebug).
  const adbd = new FakeAdbd();
  const c = new AdbClient(new Pipe(adbd));
  const banner = await drive(c, c.connect());
  check(banner.props['ro.product.name'] === 'vetro_arm64' && c.maxData === 4096, 'CNXN: banner and maximum data size');
  const devs = await drive(c, c.devices());
  check(devs.length === 1 && devs[0].serial === 'VETRO00001' && devs[0].model === 'Vetro arm64' && devs[0].state === 'device', 'devices: serial, model, state');
  const r = await drive(c, c.shell('echo ciao vetro'));
  check(r.stdout === 'ciao vetro\n' && r.exitCode === 0, 'shell v2: output and exit code');
  const piped = await drive(c, c.shell('cat', { stdin: new TextEncoder().encode('to stdin') }));
  check(piped.stdout === 'to stdin' && piped.exitCode === 0, 'shell v2: stdin delivered and closed');
  const e = await drive(c, c.shell('nonesiste'));
  check(e.exitCode === 127 && e.stderr.includes('not found') && e.stdout === '', 'shell v2: separate stderr, exit code 127');
  // A fake 300 KB APK: many WRTEs, one at a time, 64 KiB DATA pieces.
  const apk = new Uint8Array(300_000).map((_, i) => (i * 7) & 0xff);
  apk.set(enc.encode('PK\x03\x04'));
  const out = await drive(c, c.install(apk, { name: 'prova.apk' }));
  check(out === 'Success' && adbd.installed?.length === apk.length && adbd.installed.every((x, i) => x === apk[i]), 'install: 300 KB push and pm install');
  check(adbd.opened.includes('sync:') && adbd.quit && adbd.files.size === 0, 'install: sync with QUIT, temporary file removed');
  check(adbd.commands.some((x) => x.startsWith('pm install -r /data/local/tmp/prova.apk')), 'install: pm install -r');
  check(adbd.props?.get('pm.dexopt.install') === 'skip' && adbd.props?.get('pm.dexopt.install-fast') === 'skip', 'install: dexopt filter skip set first (ADR 0067)');
  // Push progress (the app catalog's bar): monotonic, in 1 MiB batches, ending at the total.
  const big = new Uint8Array(2_500_000).map((_, i) => (i * 13) & 0xff);
  big.set(enc.encode('PK\x03\x04'));
  const seen = [];
  await drive(c, c.install(big, { name: 'grande.apk', onProgress: (sent, total) => seen.push([sent, total]) }));
  check(adbd.installed.length === big.length && adbd.installed.every((x, i) => x === big[i]), 'install with progress: same bytes on the device');
  check(seen.length === 3 && seen.every(([s, t], i) => t === big.length && (i === 0 || s > seen[i - 1][0])) && seen.at(-1)[0] === big.length &&
    seen[0][0] === 1 << 20, `install with progress: ${JSON.stringify(seen)}`);
  const bad = await drive(c, c.install(enc.encode('not an apk')).then(() => null, (err) => err));
  check(bad instanceof Error && bad.message.includes('INSTALL_FAILED_INVALID_APK'), 'install: pm error reported');
  const fail = await drive(c, c.push('/proc/x', enc.encode('x')).then(() => null, (err) => err));
  check(fail instanceof Error && fail.message.includes('read-only file system'), 'push: device FAIL reported');
  await drive(c, c.push('/sdcard/a.txt', enc.encode('ciao'), { mode: 0o600, mtime: 1234 }));
  const f = adbd.files.get('/sdcard/a.txt');
  check(f && dec.decode(f.bytes) === 'ciao' && f.mode === 0o600 && f.mtime === 1234, 'push: content, mode and mtime');
  // A dropped file (ADR 0098) is a Blob: read one 1 MiB batch at a time,
  // never whole; same bytes on the device, progress per batch.
  const blobBytes = new Uint8Array(2_300_000).map((_, i) => (i * 31 + 7) & 0xff);
  const blob = new Blob([blobBytes]);
  const sliced = [];
  const slice = blob.slice.bind(blob);
  blob.slice = (a, b) => (sliced.push(b - a), slice(a, b));
  const blobSeen = [];
  await drive(c, c.push('/sdcard/Download/b.bin', blob, { onProgress: (sent, total) => blobSeen.push([sent, total]) }));
  const fb = adbd.files.get('/sdcard/Download/b.bin');
  check(fb && fb.bytes.length === blobBytes.length && fb.bytes.every((x, i) => x === blobBytes[i]), 'push of a Blob: same bytes on the device');
  check(sliced.join() === `${1 << 20},${1 << 20},${blobBytes.length - (2 << 20)}` && blobSeen.map(([s]) => s).join() === `${1 << 20},${2 << 20},${blobBytes.length}`,
    `push of a Blob: read in 1 MiB slices, progress per slice (${sliced.join()}; ${JSON.stringify(blobSeen)})`);
  const blobFail = await drive(c, c.push('/proc/y', new Blob([enc.encode('x')])).then(() => null, (err) => err));
  check(blobFail instanceof Error && blobFail.message.includes('read-only file system'), 'push of a Blob: device FAIL reported');

  // A long-lived command's lines as they come (the rotation watcher, ADR
  // 0081): a line split across two writes arrives whole, stderr is not a
  // line, and close() ends the command on the device.
  adbd.live = 'watch-me';
  const lines = [];
  const w = await drive(c, c.lines('watch-me --now', (l) => lines.push(l)));
  adbd.liveWrite('rotation 0\nrota');
  await drive(c, Promise.resolve());
  adbd.liveWrite('tion 1\n');
  await drive(c, Promise.resolve());
  check(lines.join('|') === 'rotation 0|rotation 1' && adbd.liveOpen === 1, `lines: whole lines as they arrive (${JSON.stringify(lines)})`);
  // Its stdin (the clipboard helper's requests, ADR 0098): shell v2 stdin packets.
  w.send(enc.encode('get\n'));
  w.send(enc.encode('set aGk=\n'));
  await drive(c, w.drain());
  check(adbd.liveStdin() === 'get\nset aGk=\n', `lines: send() writes the command's stdin (${JSON.stringify(adbd.liveStdin())})`);
  // Packets for a stream id the client does not own now (ADR 0098 follow-up):
  // a CLSE or WRTE from an earlier stream that had the same local id (its
  // sender id is not this stream's peer), and a CLSE for an id never opened.
  // AOSP's adb ignores both; neither may end or feed the live stream.
  const before = lines.length;
  adbd.send(ADB.A_CLSE, w.remote + 1000, w.local);
  adbd.send(ADB.A_WRTE, w.remote + 1000, w.local, enc.encode('rotation 9\n'));
  adbd.send(ADB.A_CLSE, 77, 4242);
  // Pumps until the fake's queue is empty (one message a pump).
  const settle = () => drive(c, new Promise((ok) => setTimeout(ok, 30)));
  await settle();
  check(!w.closed && lines.length === before, `lines: a CLSE and a WRTE with another sender id for this stream's local id are ignored (closed ${w.closed}, lines ${JSON.stringify(lines.slice(before))})`);
  adbd.liveWrite('rotation 2\n');
  await settle();
  check(lines.at(-1) === 'rotation 2', `lines: the live stream still delivers after the stray packets (${JSON.stringify(lines)}, open ${adbd.liveOpen})`);
  const r3 = await drive(c, c.shell('echo after strays'));
  check(r3.stdout === 'after strays\n', 'shell: a new request still works after the stray packets');
  w.close();
  await drive(c, Promise.resolve());
  check(adbd.liveOpen === 0 && w.closed, 'lines: close() ends the command');

  // Device without shell_v2: raw shell:.
  const old = new FakeAdbd({ features: 'cmd' });
  const c2 = new AdbClient(new Pipe(old, { chunk: 7 }));
  await drive(c2, c2.connect());
  const r2 = await drive(c2, c2.shell('echo vecchio'));
  check(r2.stdout === 'vecchio\n' && r2.exitCode === null && old.opened[0] === 'shell:echo vecchio', 'shell without v2 (bytes in pieces of 7)');

  // AUTH: signature accepted.
  const key = await AdbKey.generate();
  const sec = new FakeAdbd({ secure: true });
  sec.key = key;
  const c3 = new AdbClient(new Pipe(sec), { key });
  await drive(c3, c3.connect());
  check(sec.authorized && adbVerify(key.n, key.e, sec.token, sec.signature), 'AUTH: RSA signature of the token verified');
  // AUTH: signature rejected, then the public key (adb_keys format).
  const sec2 = new FakeAdbd({ secure: true, acceptSignature: false });
  const c4 = new AdbClient(new Pipe(sec2), { key: AdbKey.fromJSON(JSON.parse(JSON.stringify(key.toJSON()))) });
  await drive(c4, c4.connect());
  const [b64key, name] = sec2.publicKey.split(' ');
  const raw = Uint8Array.from(atob(b64key), (ch) => ch.charCodeAt(0));
  const v = new DataView(raw.buffer);
  let n = 0n;
  for (let i = 63; i >= 0; i--) n = (n << 32n) | BigInt(v.getUint32(8 + 4 * i, true));
  const n0inv = BigInt(v.getUint32(4, true));
  check(name === 'vetro@browser' && raw.length === 524 && v.getUint32(0, true) === 64 && n === key.n && v.getUint32(520, true) === 65537 &&
    ((n % (1n << 32n)) * n0inv + 1n) % (1n << 32n) === 0n, 'AUTH: public key in adb format (n, n0inv, e)');
  // Without a key, AUTH is a clear error.
  const c5 = new AdbClient(new Pipe(new FakeAdbd({ secure: true })));
  const noKey = await drive(c5, c5.connect().then(() => null, (err) => err));
  check(noKey instanceof Error && noKey.message.includes('AUTH'), 'AUTH without a key: error');
  // An AUTH token of another size than adbd's 20 bytes is ignored, as AOSP's
  // adb does: a longer one made pump() throw a RangeError while signing it
  // (found by tests/web/fuzz.mjs, ADR 0100).
  for (const size of [0, 19, 21, 300, 4096]) {
    const sent = [];
    let given = false;
    const t = { send: (m) => (sent.push(m), m.length), recv: () => (given ? new Uint8Array() : ((given = true), encodeMessage(ADB.A_AUTH, 1, 0, new Uint8Array(size).fill(7)))) };
    const c6 = new AdbClient(t, { key });
    c6.connect().catch(() => {});
    let err = null;
    try {
      c6.pump();
      c6.pump();
    } catch (e) {
      err = e;
    }
    const signed = sent.some((m) => new DataView(m.buffer, m.byteOffset).getUint32(0, true) === ADB.A_AUTH);
    check(err === null && !signed, `AUTH token of ${size} bytes: ignored, no exception, nothing signed`);
  }
  // Bytes that are not adb during pump(): the connection is lost, pump()
  // does not throw (its caller is the machine's loop, which an exception
  // stopped: fuzzing, ADR 0100).
  {
    let given = false;
    const bad = encodeMessage(ADB.A_OKAY, 1, 2);
    bad[20] ^= 1;
    const t = { send: (m) => m.length, recv: () => (given ? new Uint8Array() : ((given = true), bad)), state: () => ({ state: 'Established' }) };
    const c7 = new AdbClient(t);
    const failed = c7.connect().then(() => null, (e) => e);
    let err = null;
    try {
      c7.pump();
      c7.pump();
    } catch (e) {
      err = e;
    }
    const e7 = await failed;
    check(err === null && /^protocol: adb: invalid message/.test(c7.lost) && e7?.message.startsWith('adb: connection closed (protocol'), `bytes that are not adb: connection lost, no exception (${err?.message ?? c7.lost})`);
  }
  // Wrong magic: error.
  const broken = encodeMessage(ADB.A_OKAY, 1, 2);
  broken[20] ^= 1;
  let threw = false;
  try {
    decodeMessages(broken);
  } catch {
    threw = true;
  }
  check(threw, 'message with the wrong magic rejected');

  // ADR 0106: what the diagnostics show of a client whose device stopped
  // answering. After a whole shell: no stream left, the last message each way.
  const seenState = c.debugState();
  check(seenState.connected && !seenState.lost && seenState.streams.length === 0 && seenState.messagesIn > 0 && seenState.messagesOut > 0 &&
    /^(CLSE|OKAY|WRTE) /.test(seenState.lastRecv) && seenState.lastRecvAgoMs >= 0 && seenState.outQueued === 0, `debugState after a shell: ${JSON.stringify(seenState)}`);
  // A transport that takes the bytes and never answers: the stream waits for
  // its OPEN's OKAY, with what it sent and nothing received.
  const mute = new AdbClient({ send: (bytes) => bytes.length, recv: () => new Uint8Array(), state: () => ({ state: 'Open', guestEof: false }) });
  mute.banner = { features: [] };
  mute.open('shell:dumpsys activity activities');
  mute.pump();
  const ms = mute.debugState();
  const st = ms.streams[0];
  check(ms.streams.length === 1 && st.service === 'shell:dumpsys activity activities' && st.remote === 0 && st.bytesIn === 0 && st.lastIn === null &&
    ms.lastQueued.startsWith('OPEN 1 0 ') && ms.lastSentAgoMs !== null && ms.lastRecv === null && ms.transport.state === 'Open',
  `debugState of a stream that got no OKAY: ${JSON.stringify(ms)}`);
  // A lost connection says why and since when.
  const gone = new AdbClient({ send: (bytes) => bytes.length, recv: () => new Uint8Array(), state: () => ({ state: 'Closed', reason: 'Timeout', guestEof: false }) });
  gone.pump();
  const gs = gone.debugState();
  check(gs.lost === 'Timeout' && gs.lostAgoMs >= 0, `debugState of a lost connection: ${JSON.stringify(gs)}`);
  console.log('adb: all good');
}

main().catch((e) => {
  console.error(e instanceof Fail ? `FAILED: ${e.message}` : e);
  process.exit(1);
});
