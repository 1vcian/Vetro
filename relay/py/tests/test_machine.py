import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

from vetro_connect.gateway import Request
from vetro_connect.machine import LocalMachine, accelerators, guest_cpus, guest_memory_mib, machine_option
from vetro_connect import machine_image
from vetro_connect.machine_image import assemble_disk
from vetro_connect.server import Gateway
from vetro_connect.ledger import limits_from
from vetro_connect import ws


class ImageTests(unittest.TestCase):
    def test_sparse_disk_from_published_layout(self):
        layout = {"size": 24, "files": [{"path": "../super.img"}],
                  "extents": [[2, 3, 0, 1], [7, 3, -1, 0], [11, 5, -2, 0x01020304]]}
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "super.img").write_bytes(b"01234")
            assemble_disk(base, layout, Event())
            self.assertEqual((base / "disk.img").read_bytes(),
                             bytes(2) + b"123" + bytes(6) + b"\x04\x03\x02\x01\x04" + bytes(8))

    def test_download_progress_over_the_whole_image(self):
        # The console and the page say how much of the image (1.7 GB) is in.
        manifest = {"files": [{"path": "boot.img", "size": 30, "sha256": "b"}, {"path": "super.img", "size": 60, "sha256": "s"},
                              {"path": "build-info.txt", "size": 5, "sha256": "x"}]}
        layout = {"size": 0, "extents": [], "files": [{"path": "disk-head.bin", "size": 10, "sha256": "h"}]}
        fetched, statuses, progress = [], [], []

        def fetch(path, remote, digest, stop, advance=None):
            fetched.append(remote)
            body = {"manifest.json": json.dumps(manifest), "web/disk.json": json.dumps(layout)}.get(remote, "")
            path.write_text(body)
            if advance:
                size = {"boot.img": 30, "super.img": 60, "web/disk-head.bin": 10}[remote]
                advance(size // 2)
                advance(size - size // 2)

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machine_image, "fetch", fetch), \
             patch.object(machine_image, "assemble_disk", lambda *a: None), \
             patch("subprocess.run", lambda *a, **k: None):
            machine_image.prepare(Path(tmp), "helper", Event(), statuses.append, lambda done, total: progress.append((done, total)))
            self.assertTrue((Path(tmp)/"base").is_dir())
        self.assertEqual(fetched, ["manifest.json", "web/disk.json", "boot.img", "super.img", "web/disk-head.bin"])
        self.assertEqual(statuses, ["Downloading the Vetro Android image", "Preparing Android storage"])
        self.assertEqual(progress, [(15, 100), (30, 100), (60, 100), (90, 100), (95, 100), (100, 100)])

    def test_status_text_shows_the_download(self):
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        machine.status = "Downloading the Vetro Android image"
        self.assertEqual(machine.status_text, machine.status)
        machine.progress = (812_400_000, 1_688_000_000)
        self.assertEqual(machine.status_text, "Downloading the Vetro Android image · 812 of 1,688 MB (48%)")

    def test_x64_translates_arm64(self):
        with patch("platform.machine", return_value="AMD64"):
            self.assertEqual(accelerators("tcg hvf whpx kvm"), ["tcg"])


class HostFitTests(unittest.TestCase):
    def test_kvm_uses_the_host_interrupt_controller(self):
        # A Raspberry Pi 4 (GICv2): "KVM does not support GICv3 emulation".
        self.assertEqual(machine_option("kvm"), "virt,gic-version=host,its=off")
        for accel in ("hvf", "whpx", "tcg"):
            self.assertEqual(machine_option(accel), "virt,gic-version=3,its=off")

    def test_kvm_starts_without_crypto_extensions(self):
        # A Raspberry Pi 4 (BCM2711: no AES/SHA/PMULL) runs image fc198d7
        # (ADR 0066) under KVM: Connect must not refuse it (rc.2 still did).
        launched = []
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1",
                                               cfg=SimpleNamespace(enabled=True, origins=[])))

        class Net:
            failed = Event()
            async def start(self, helper):
                return 2
            async def close(self):
                pass

        async def command(*args, **kw):
            return "Accelerators supported in QEMU binary:\ntcg\nkvm\n"

        async def launch(qemu, accel, port):
            launched.append(accel)
            machine.stop_flag.set()
            raise RuntimeError("stop here")

        pi4 = "processor\t: 0\nFeatures\t: fp asimd evtstrm crc32 cpuid\n"
        with tempfile.TemporaryDirectory() as tmp:
            machine.directory = Path(tmp)
            (machine.directory/"userdata.qcow2").write_bytes(b"")
            with patch("vetro_connect.machine.executable", lambda name: name), \
                 patch("vetro_connect.machine.prepare", lambda *a: None), \
                 patch("vetro_connect.machine.command", command), \
                 patch("vetro_connect.machine.accelerators", lambda text: ["kvm", "tcg"]), \
                 patch("vetro_connect.machine.MachineNetwork", lambda gateway: Net()), \
                 patch.object(Path, "read_text", lambda self, *a, **k: pi4), \
                 patch.object(machine, "_launch", launch):
                asyncio.run(machine._run())
        self.assertEqual(launched, ["kvm"], machine.status)

    def test_guest_memory_fits_the_computer(self):
        self.assertEqual(guest_memory_mib(None), 3072)
        self.assertEqual(guest_memory_mib(16384), 3072)
        self.assertEqual(guest_memory_mib(3584), 3072)
        # A 2 GB Raspberry Pi 4 reports about 1.8 GiB.
        self.assertEqual(guest_memory_mib(1848), 1280)
        self.assertEqual(guest_memory_mib(1024), 1024)

    def test_guest_cores_fit_the_computer(self):
        self.assertEqual(guest_cpus(None), 2)
        self.assertEqual(guest_cpus(2), 2)
        # A Raspberry Pi 4 has 4 cores.
        self.assertEqual(guest_cpus(4), 2)
        self.assertEqual(guest_cpus(6), 3)
        self.assertEqual(guest_cpus(8), 4)
        self.assertEqual(guest_cpus(32), 4)


class DisplayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.machine = LocalMachine(SimpleNamespace(port=1234, url="http://127.0.0.1:1234",
                                                   cfg=SimpleNamespace(enabled=True, origins=["https://1vcian.me"])))
        self.machine.token = "test-session"
        self.host = {"host": "127.0.0.1:1234"}

    async def test_display_status_requires_session_and_loopback_host(self):
        for headers in (self.host, {**self.host, "host": "example.org", "authorization": "Bearer test-session"}):
            r = await self.machine.http(Request("GET", "/machine/status", headers))
            self.assertEqual(r.status, 403)
        r = await self.machine.http(Request("GET", "/machine/status", {**self.host, "authorization": "Bearer test-session"}))
        self.assertEqual(json.loads(r.body)["port"], 0)

    async def test_foreign_origin_cannot_control_guest(self):
        r = await self.machine.http(Request("POST", "/machine/adb/open", {
            **self.host, "origin": "https://example.org", "authorization": "Bearer test-session"}))
        self.assertEqual(r.status, 403)

    async def test_site_origin_loads_workspace_and_controls_guest(self):
        site = {**self.host, "origin": "https://1vcian.me"}
        r = await self.machine.http(Request("OPTIONS", "/machine/adb/open", {
            **site, "access-control-request-headers": "authorization,x-vetro-lease"}))
        self.assertEqual(r.status, 204)
        self.assertEqual(r.headers["access-control-allow-origin"], "https://1vcian.me")
        self.assertIn("x-vetro-lease", r.headers["access-control-allow-headers"])
        r = await self.machine.http(Request("GET", "/machine/app/main.mjs", site))
        self.assertEqual((r.status, r.headers["access-control-allow-origin"]), (200, "https://1vcian.me"))
        r = await self.machine.http(Request("GET", "/machine/display.js", site))
        self.assertIn(b"mountDisplay", r.body)
        r = await self.machine.http(Request("GET", "/machine/status", {**site, "authorization": "Bearer test-session"}))
        self.assertEqual((r.status, r.headers["access-control-allow-origin"]), (200, "https://1vcian.me"))
        r = await self.machine.http(Request("POST", "/machine/adb/open", {**site, "authorization": "Bearer test-session"}))
        self.assertEqual(r.status, 503)  # past the origin and key checks: the VM is not running
        r = await self.machine.http(Request("POST", "/machine/adb/open", {**site, "authorization": "Bearer wrong"}))
        self.assertEqual(r.status, 403)

    async def test_every_viewer_import_is_served(self):
        # The viewer's modules import each other and web/app files (wheel.mjs:
        # the phone's own wheel scrolling) by relative paths; each must be
        # one Connect serves, the same bytes as in the repository.
        import re
        from urllib.parse import urljoin
        site = {**self.host, "origin": "https://1vcian.me"}
        web = Path(__file__).resolve().parents[3] / "web"
        seen, todo = set(), ["/machine/display.js", "/machine/viewer.js", "/machine/app/main.mjs"]
        while todo:
            path = todo.pop()
            if path in seen:
                continue
            seen.add(path)
            r = await self.machine.http(Request("GET", path, site))
            self.assertEqual(r.status, 200, path)
            if path.endswith((".js", ".mjs")):
                for target in re.findall(rb"""(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}/[^'"]+)['"]""", r.body):
                    todo.append(urljoin(path, target.decode()))
        self.assertIn("/machine/app/wheel.mjs", seen)
        r = await self.machine.http(Request("GET", "/machine/app/wheel.mjs", site))
        self.assertEqual(r.body, (web / "app/wheel.mjs").read_bytes())
        self.assertEqual(r.headers["content-type"], "text/javascript")

    async def test_foreign_origin_gets_no_cors(self):
        evil = {**self.host, "origin": "https://example.org"}
        r = await self.machine.http(Request("OPTIONS", "/machine/adb/open", evil))
        self.assertEqual(r.status, 403)
        r = await self.machine.http(Request("GET", "/machine/app/main.mjs", evil))
        self.assertNotIn("access-control-allow-origin", r.headers)

    async def test_opens_the_site_with_the_key_in_the_fragment(self):
        self.assertEqual(self.machine.url, "http://127.0.0.1:1234/machine/app/#test-session")
        self.machine.page = "https://1vcian.me/Vetro/app/?gateway=http://127.0.0.1:1234"
        self.assertEqual(self.machine.url, "https://1vcian.me/Vetro/app/?gateway=http://127.0.0.1:1234#local=test-session")

    async def test_touch_validates_coordinates(self):
        self.machine.ws_port = 1
        self.machine._qmp = None  # invalid input must be refused before reaching QMP
        r = await self.machine.http(Request("POST", "/machine/touch", {
            **self.host, "origin": self.machine.gateway.url, "authorization": "Bearer test-session"},
            b'["begin",65535,0]'))
        self.assertEqual(r.status, 400)


KEY = "dGhlIHNhbXBsZSBub25jZQ=="


def upgrade(host, origin, target="/machine/display?key=test-session", **extra):
    h = {"host": host, "upgrade": "websocket", "connection": "Upgrade", "sec-websocket-key": KEY,
         "sec-websocket-version": "13", **extra}
    if origin:
        h["origin"] = origin
    return Request("GET", target, {k: v for k, v in h.items() if v is not None})


class DisplayThroughTheGateway(unittest.IsolatedAsyncioTestCase):
    """The display through the gateway's own port: `ssh -L 8787:…:8787` is
    enough on a computer without a screen."""

    def machine(self):
        machine = LocalMachine(SimpleNamespace(port=1234, url="http://127.0.0.1:1234",
                                               cfg=SimpleNamespace(enabled=True, origins=["https://1vcian.me"])))
        machine.token = "test-session"
        return machine

    async def test_the_same_checks_as_the_other_endpoints(self):
        machine = self.machine()
        host, site = "127.0.0.1:1234", "https://1vcian.me"
        self.assertEqual(machine.display_target(upgrade(host, site)).status, 503, "all checks passed: QEMU not running")
        machine.ws_port = 5999
        self.assertEqual(machine.display_target(upgrade(host, site)), 5999)
        self.assertEqual(machine.display_target(upgrade(host, "http://127.0.0.1:1234")), 5999, "Connect's own page")
        for request in (upgrade(host, None), upgrade(host, "https://example.org"), upgrade("localhost:1234", site),
                        upgrade("example.org", site), upgrade(host, site, "/machine/display"),
                        upgrade(host, site, "/machine/display?key=wrong"), upgrade(host, site, "/machine/display?key=")):
            self.assertEqual(machine.display_target(request).status, 403, request)
        for request in (upgrade(host, site, upgrade=None), upgrade(host, site, connection="keep-alive"),
                        upgrade(host, site, **{"sec-websocket-version": "8"}), upgrade(host, site, **{"sec-websocket-key": "x\r\nEvil: 1"}),
                        upgrade(host, site, **{"sec-websocket-protocol": "binary\r\nEvil: 1"})):
            self.assertEqual(machine.display_target(request).status, 400, request)
        machine.stop()  # a new key at the next start: the old one is refused
        self.assertEqual(machine.display_target(upgrade(host, site)).status, 403)

    async def test_bytes_both_ways_to_qemu(self):
        heads = []

        async def qemu(reader, writer):
            # QEMU's VNC WebSocket: answers the handshake, then echoes.
            head = await reader.readuntil(b"\r\n\r\n")
            heads.append(head.decode("latin-1"))
            key = [l.split(":", 1)[1].strip() for l in head.decode().split("\r\n") if l.lower().startswith("sec-websocket-key:")][0]
            writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          "Sec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: binary\r\n\r\n" % ws.accept_key(key)).encode())
            while data := await reader.read(1024):
                writer.write(data.upper())
                await writer.drain()
            writer.close()

        server = await asyncio.start_server(qemu, "127.0.0.1", 0)
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        gateway = Gateway(secret="k" * 40, origins=["https://1vcian.me"], limits=limits_from({}))
        port = await gateway.start(0)
        self.addAsyncCleanup(gateway.close)
        gateway.machine.token = "test-session"
        gateway.machine.ws_port = server.sockets[0].getsockname()[1]

        async def open(key="test-session"):
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(("GET /machine/display?key=%s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nOrigin: https://1vcian.me\r\n"
                          "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n"
                          "Sec-WebSocket-Protocol: binary\r\n\r\n" % (key, port, KEY)).encode())
            return reader, writer

        reader, writer = await open("wrong")
        self.assertTrue((await asyncio.wait_for(reader.read(-1), 5)).startswith(b"HTTP/1.1 403"))
        writer.close()
        self.assertEqual(heads, [], "nothing reaches QEMU without the key")

        reader, writer = await open()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        self.assertTrue(head.startswith(b"HTTP/1.1 101"), head)
        self.assertIn(("Sec-WebSocket-Accept: " + ws.accept_key(KEY)).encode(), head)
        self.assertEqual(heads[0].split("\r\n")[0], "GET / HTTP/1.1")
        self.assertIn("Host: 127.0.0.1:%d" % gateway.machine.ws_port, heads[0])
        self.assertIn("Sec-WebSocket-Protocol: binary", heads[0])
        self.assertNotIn("test-session", heads[0], "the key stays in the gateway")
        writer.write(b"rfb frames")
        self.assertEqual(await asyncio.wait_for(reader.readexactly(10), 5), b"RFB FRAMES")
        writer.close()
