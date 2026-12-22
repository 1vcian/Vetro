import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

from vetro_connect.gateway import Request
from vetro_connect.machine import LocalMachine, accelerators, guest_cpus, guest_memory_mib, machine_option, qemu_problem, qemu_version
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


def device_help(*names):
    """`qemu-system-aarch64 -device help` listing `names` (and a few others)."""
    return "Input devices:\n" + "".join('name "%s", bus virtio-bus\n' % n for n in ("virtio-tablet-device", *names))


ALL_DEVICES = ("virtio-multitouch-device", "virtio-gpu-device", "virtio-keyboard-device", "virtio-net-device", "virtio-blk-device")


async def qemu_10(qemu, *args):
    """A QEMU 10 that has every device (machine.output's answer)."""
    return "QEMU emulator version 10.0.2\n" if args == ("--version",) else device_help(*ALL_DEVICES)


class QemuVersion(unittest.TestCase):
    """Connect says plainly when QEMU is too old for the phone (8.1: the
    multitouch screen), before the image's 1.7 GB download, instead of
    "QEMU did not start"."""

    def test_the_version(self):
        self.assertEqual(qemu_version("QEMU emulator version 7.2.15 (Debian 1:7.2+dfsg-7+deb12u18)\nCopyright"), (7, 2))
        self.assertEqual(qemu_version("QEMU emulator version 11.1.3\n"), (11, 1))
        self.assertIsNone(qemu_version("garbage"))

    def test_a_new_qemu_is_fine(self):
        self.assertIsNone(qemu_problem("QEMU emulator version 8.1.0\n", device_help(*ALL_DEVICES)))
        # The version alone never refuses: the devices decide.
        self.assertIsNone(qemu_problem("", device_help(*ALL_DEVICES)))

    def test_qemu_7_2_is_refused_with_what_is_missing(self):
        problem = qemu_problem("QEMU emulator version 7.2.15 (Debian 1:7.2+dfsg-7+deb12u18)\n", device_help(*ALL_DEVICES[1:]))
        self.assertIn("QEMU 7.2 is too old", problem)
        self.assertIn("virtio-multitouch-device", problem)
        self.assertIn("8.1 or later", problem)
        self.assertIn("bookworm-backports", problem)
        self.assertNotIn("virtio-gpu-device", problem)

    def test_the_check_comes_before_the_download(self):
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        prepared = []

        async def qemu_7_2(qemu, *args):
            return "QEMU emulator version 7.2.15\n" if args == ("--version",) else device_help(*ALL_DEVICES[1:])

        with tempfile.TemporaryDirectory() as tmp:
            machine.directory = Path(tmp)
            with patch("vetro_connect.machine.executable", lambda name: name), \
                 patch("vetro_connect.machine.output", qemu_7_2), \
                 patch("vetro_connect.machine.prepare", lambda *a: prepared.append(a)):
                asyncio.run(machine._run())
        self.assertEqual(prepared, [])
        self.assertTrue(machine.status.startswith("Failed: QEMU 7.2 is too old for Vetro"), machine.status)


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

        async def launch(qemu, accel, port, extra=()):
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
                 patch("vetro_connect.machine.output", qemu_10), \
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
        # Connect's own page: a same-origin GET has no Origin, but Sec-Fetch-Site.
        r = await self.machine.http(Request("GET", "/machine/status", {**self.host, "authorization": "Bearer test-session",
                                                                       "sec-fetch-site": "same-origin"}))
        self.assertEqual(json.loads(r.body)["port"], 0)

    async def test_status_holds_the_display_password_only_for_trusted_pages(self):
        # The key alone is not enough: no Origin and no same-origin fetch
        # (another program, a page of another site) is refused.
        key = {**self.host, "authorization": "Bearer test-session"}
        for extra in ({}, {"origin": "https://example.org"}, {"sec-fetch-site": "cross-site"},
                      {"origin": "https://example.org", "sec-fetch-site": "same-origin"}):
            for path in ("/machine/status", "/machine/events"):
                r = await self.machine.http(Request("GET", path, {**key, **extra}))
                self.assertEqual(r.status, 403, (path, extra))
        for extra in ({"origin": "https://1vcian.me"}, {"origin": "http://127.0.0.1:1234"}, {"sec-fetch-site": "same-origin"}):
            r = await self.machine.http(Request("GET", "/machine/status", {**key, **extra}))
            self.assertEqual(r.status, 200, extra)

    async def test_a_non_ascii_key_is_a_wrong_key(self):
        # compare_digest(str, str) raises on non-ASCII text: the request used
        # to end without an answer (an internal error) instead of 403.
        site = {**self.host, "origin": "https://1vcian.me"}
        for path, method in (("/machine/status", "GET"), ("/machine/touch", "POST"), ("/machine/adb/open", "POST"),
                             ("/machine/inspect/requests", "GET")):
            r = await self.machine.http(Request(method, path, {**site, "authorization": "Bearer t\xe9st-session"}))
            self.assertEqual(r.status, 403, path)
        self.assertEqual(self.machine.display_target(upgrade("127.0.0.1:1234", "https://1vcian.me", "/machine/display?key=t%C3%A9st")).status, 403)

    async def test_the_browser_gets_a_one_time_address_not_the_key(self):
        self.machine.page = "https://1vcian.me/Vetro/app/?gateway=http://127.0.0.1:1234"
        address = self.machine.open_url()
        self.assertNotIn("test-session", address)
        self.assertTrue(address.startswith("http://127.0.0.1:1234/machine/open?once="))
        target = address.removeprefix("http://127.0.0.1:1234")
        r = await self.machine.http(Request("GET", target, self.host))
        self.assertEqual((r.status, r.headers["location"]), (303, self.machine.url))
        self.assertEqual(r.headers["referrer-policy"], "no-referrer")
        r = await self.machine.http(Request("GET", target, self.host))
        self.assertEqual(r.status, 410, "used once only")
        for bad in ("/machine/open", "/machine/open?once=", "/machine/open?once=guess"):
            self.assertEqual((await self.machine.http(Request("GET", bad, self.host))).status, 410)
        late = self.machine.open_url().removeprefix("http://127.0.0.1:1234")
        with patch("time.monotonic", return_value=10**9):
            self.assertEqual((await self.machine.http(Request("GET", late, self.host))).status, 410, "expired")
        stopped = self.machine.open_url().removeprefix("http://127.0.0.1:1234")
        self.machine.stop()
        self.assertEqual((await self.machine.http(Request("GET", stopped, self.host))).status, 410, "the machine stopped")
        self.machine.token = "next-session"  # started again: an address of the last run leads nowhere
        self.assertEqual((await self.machine.http(Request("GET", stopped, self.host))).status, 410, "nor after a new start")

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
        # The Network tab's sample capture (ADR 0110), fetched by sample-traffic.mjs.
        self.assertIn("/machine/app/sample-traffic.mjs", seen)
        r = await self.machine.http(Request("GET", "/machine/app/sample-traffic.json", site))
        self.assertEqual((r.status, r.headers["content-type"], r.headers["access-control-allow-origin"]), (200, "application/json", "https://1vcian.me"))
        self.assertEqual(r.body, (web / "app/sample-traffic.json").read_bytes())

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


class MachineLane(unittest.IsolatedAsyncioTestCase):
    """The local Android's internet: one lane, carried by the network helper,
    that must outlive a page's lane (rc.4 lost the internet for good after
    the lane's maximum life of one hour)."""

    async def asyncSetUp(self):
        from vetro_connect import machine_net
        self.clock = [0.0]
        self.gateway = Gateway(secret="k" * 40, origins=["https://1vcian.me"], limits=limits_from({}),
                               lane_options={"now": lambda: self.clock[0], "tick_ms": 0})
        self.written = []

        class Stdin:
            def write(_, data):
                self.written.append((data[0], data[5:]))

            def is_closing(_):
                return False

        self.network = machine_net.MachineNetwork(self.gateway)
        self.network.proc = SimpleNamespace(stdin=Stdin())
        patcher = patch.object(machine_net, "REOPEN_S", 0.01, create=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def online(self):
        """The last Online/Down the helper was told: True, False or None."""
        states = [data for kind, data in self.written if kind == 3]
        return None if not states else states[-1] == b"\1"

    async def test_the_lane_has_no_maximum_life(self):
        self.network.set_enabled(True)
        lane = self.network.lane
        self.assertTrue(self.online())
        self.clock[0] += 25 * 60 * 60 * 1000  # a day and more
        lane.tick()
        self.assertFalse(lane.closed, "the machine's lane never expires")
        self.assertTrue(self.online())
        self.network.set_enabled(False)
        self.assertFalse(self.online())

    async def test_idle_guest_connections_last_longer_than_a_page_s(self):
        from vetro_connect.lane import IDLE_MS
        from vetro_connect.machine_net import MACHINE_IDLE_MS
        self.network.set_enabled(True)
        self.assertGreaterEqual(self.network.lane.idle_ms, 2 * 60 * 60 * 1000)
        self.assertGreater(MACHINE_IDLE_MS, IDLE_MS)

    async def test_a_lane_that_ends_by_itself_is_reopened(self):
        self.network.set_enabled(True)
        first = self.network.lane
        first.end("error")
        self.assertFalse(self.online())
        for _ in range(100):
            if self.network.lane is not None:
                break
            await asyncio.sleep(0.01)
        self.assertIsNotNone(self.network.lane)
        self.assertIsNot(self.network.lane, first)
        self.assertTrue(self.online(), "the helper is told the machine is online again")

    async def test_no_reopening_when_the_internet_is_off_or_the_machine_stops(self):
        self.network.set_enabled(True)
        self.gateway.cfg.enabled = False
        self.network.set_enabled(False)
        await asyncio.sleep(0.05)
        self.assertIsNone(self.network.lane)
        self.gateway.cfg.enabled = True
        self.network.set_enabled(True)
        self.network.closing = True
        self.network.lane.end("error")
        await asyncio.sleep(0.05)
        self.assertIsNone(self.network.lane)


class OrphanQemu(unittest.TestCase):
    """A QEMU left running by a Connect that died hard (killed, crashed, its
    console closed) keeps memory, cores and the disk's write lock: the next
    start stops it, and only it."""

    def sleeper(self, *args):
        """A child whose command line holds `args`, returned once it runs:
        Popen returns when the exec has begun, and on Linux the new
        /proc/<pid>/cmdline is empty until the kernel has finished it (a
        command line read at once was '' on GitHub's runners), so the child
        says when it is running and this waits for it."""
        import subprocess
        import sys
        p = subprocess.Popen([sys.executable, "-c", "import sys, time; print('ready', flush=True); time.sleep(60)", *args],
                             stdout=subprocess.PIPE, text=True)
        def end():
            if p.poll() is None:
                p.kill()
            p.wait()
            p.stdout.close()
        self.addCleanup(end)
        self.assertEqual(p.stdout.readline(), "ready\n", "the child runs")
        return p

    def test_a_qemu_of_ours_left_running_is_stopped(self):
        from vetro_connect.machine import PIDFILE, stop_stale_qemu
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / PIDFILE
            qemu = self.sleeper("qemu-system-aarch64", "-pidfile", str(pidfile))
            pidfile.write_text("%d\n" % qemu.pid)
            self.assertTrue(stop_stale_qemu(Path(tmp)))
            qemu.wait(timeout=20)
            self.assertFalse(pidfile.exists())

    def test_anything_else_is_left_alone(self):
        from vetro_connect.machine import PIDFILE, stop_stale_qemu
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as other:
            pidfile = Path(tmp) / PIDFILE
            # Another phone's QEMU (another directory), and a process that
            # took the pid over and is not QEMU at all.
            for args in (("qemu-system-aarch64", "-pidfile", str(Path(other) / PIDFILE)), ("unrelated", str(pidfile))):
                process = self.sleeper(*args)
                pidfile.write_text(str(process.pid))
                self.assertFalse(stop_stale_qemu(Path(tmp)))
                self.assertIsNone(process.poll(), args)
            self.assertFalse(pidfile.exists(), "a pidfile that is not ours any more goes")
            self.assertFalse(stop_stale_qemu(Path(tmp)), "no pidfile")

    def test_a_process_s_command_line(self):
        import time
        from vetro_connect.machine import command_line
        process = self.sleeper("qemu-system-aarch64", "-pidfile", "marker-1234")
        started = time.monotonic()
        line = command_line(process.pid)
        self.assertIn("qemu-system-aarch64 -pidfile marker-1234", line or "")
        self.assertLess(time.monotonic() - started, 10, "fast enough to poll")
        process.kill()
        process.wait()
        self.assertIsNone(command_line(process.pid), "an ended process")

    def test_a_qemu_that_ignores_sigterm_is_killed(self):
        from vetro_connect.machine import PIDFILE, stop_stale_qemu
        line = ["qemu-system-aarch64 -pidfile /x/" + PIDFILE]
        calls = []

        def terminate(pid, force):
            calls.append(force)
            if force:
                line[0] = None

        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / PIDFILE).write_text("4242")
            line[0] = "qemu-system-aarch64 -pidfile " + str(Path(tmp) / PIDFILE)
            self.assertTrue(stop_stale_qemu(Path(tmp), cmdline=lambda pid: line[0], terminate=terminate,
                                            sleep=lambda s: None, wait_s=1))
        self.assertEqual(calls, [False, True])

    def test_an_empty_command_line_is_not_ours(self):
        # A pid whose command line is empty or unreadable (a process in the
        # middle of its exec, a zombie, a kernel thread, no permission) is
        # never stopped: only a command line that names QEMU and this
        # phone's pidfile is.
        from vetro_connect.machine import PIDFILE, stop_stale_qemu
        for line in ("", None):
            calls = []
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / PIDFILE).write_text("4242")
                self.assertFalse(stop_stale_qemu(Path(tmp), cmdline=lambda pid: line,
                                                 terminate=lambda pid, force: calls.append(force),
                                                 sleep=lambda s: None, wait_s=1), repr(line))
            self.assertEqual(calls, [], repr(line))

    def test_one_connect_per_phone(self):
        from vetro_connect.machine import DirectoryLock
        with tempfile.TemporaryDirectory() as tmp:
            first, second = DirectoryLock(Path(tmp) / "connect.lock"), DirectoryLock(Path(tmp) / "connect.lock")
            self.assertTrue(first.acquire())
            self.assertFalse(second.acquire(), "a second Connect leaves the phone alone")
            first.release()
            self.assertTrue(second.acquire())
            second.release()

    @unittest.skipUnless(__import__("shutil").which("qemu-system-aarch64"), "QEMU not installed")
    def test_exit_with_parent_with_the_installed_qemu(self):
        # Its `-run-with help` exits with status 1 (QEMU 11.1): the list is
        # read anyway (rc.5's first draft took the status as "not there").
        import shutil
        import subprocess
        from vetro_connect import machine
        qemu = shutil.which("qemu-system-aarch64")
        listed = "exit-with-parent=" in subprocess.run([qemu, "-run-with", "help"], capture_output=True, text=True).stdout
        self.assertEqual(asyncio.run(machine.exit_with_parent(qemu)) != [], listed and __import__("os").name != "nt")

    def test_exit_with_parent_where_qemu_has_it(self):
        from vetro_connect import machine
        import sys
        answers = {"new": "run-with options:\n  chroot=<str>\n  exit-with-parent=<bool (on/off)>\n  user=<str>\n",
                   "old": "run-with options:\n  async-teardown=<bool (on/off)>\n  chroot=<str>\n"}

        async def output(qemu, *args):
            self.assertEqual(args, ("-run-with", "help"))
            if qemu == "missing":
                raise FileNotFoundError(qemu)
            return answers.get(qemu, "qemu-system-aarch64: -run-with: invalid option")

        with patch.object(machine, "output", output):
            for qemu, expected in (("new", ["-run-with", "exit-with-parent=on"]), ("old", []), ("ancient", []), ("missing", [])):
                got = asyncio.run(machine.exit_with_parent(qemu))
                self.assertEqual(got, [] if sys.platform == "win32" else expected, qemu)

    @unittest.skipUnless(__import__("os").name == "nt", "Windows Job Objects")
    def test_windows_job_ends_qemu_with_connect(self):
        from vetro_connect import machine
        import ctypes
        process = self.sleeper()
        self.assertTrue(machine.end_with_connect(process.pid))
        ctypes.WinDLL("kernel32").CloseHandle(ctypes.c_void_p(machine._JOB))  # as when Connect ends
        machine._JOB = None
        process.wait(timeout=10)


class FakeAdbd:
    """The network helper's ADB channel with a guest adbd behind it."""

    def __init__(self, network, kinds=(4, 5, 6), reply="reply", output=b""):
        from vetro_connect.machine_net import A_CLSE, A_CNXN, A_OKAY, A_OPEN, A_WRTE, adb_message, adb_messages
        self.kinds, self.reply, self.output = kinds, reply, output
        self.k = SimpleNamespace(CLSE=A_CLSE, CNXN=A_CNXN, OKAY=A_OKAY, OPEN=A_OPEN, WRTE=A_WRTE)
        self.message, self.messages = adb_message, adb_messages
        self.network = network
        self.received = bytearray()
        self.services = []
        self.ops = []
        self.pending = b""

    def write(self, frame):
        import struct
        kind, n = struct.unpack(">BI", frame[:5])
        data = frame[5:]
        if kind not in self.kinds:
            return
        self.ops.append(kind)
        self.received += data
        for cmd, arg0, arg1, payload in self.messages(self.received):
            if cmd == self.k.CNXN:
                self.pending += self.message(self.k.CNXN, 0x01000001, 4096, b"device::\0")
            elif cmd == self.k.OPEN:
                self.services.append(payload)
                self.pending += self.message(self.k.OKAY, 9, arg0) + self.message(self.k.WRTE, 9, arg0, self.output)
            elif cmd == self.k.OKAY and arg1 == 9:
                self.pending += self.message(self.k.CLSE, 9, arg0)
        reply, self.pending = self.pending[:100], self.pending[100:]  # a few bytes at a time
        getattr(self.network, self.reply).set_result(bytes([2]) + struct.pack(">I", len(data)) + reply)

    def is_closing(self):
        return False


class GuestSyncBeforeStop(unittest.IsolatedAsyncioTestCase):
    async def test_sync_through_adbd(self):
        from vetro_connect.machine_net import MachineNetwork
        gateway = SimpleNamespace(limits=limits_from({}), cfg=SimpleNamespace(enabled=False))
        network = MachineNetwork(gateway)
        adbd = FakeAdbd(network)
        network.proc = SimpleNamespace(stdin=adbd)
        await asyncio.wait_for(network.guest_shell("sync"), 5)
        self.assertEqual(adbd.services, [b"shell:sync\0"])
        self.assertEqual((adbd.ops[0], adbd.ops[-1]), (4, 6), "the ADB channel opened and released")

    async def test_the_guest_syncs_before_qemu_quits(self):
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        steps = []

        async def guest_shell(command):
            steps.append(command)

        async def qmp(name, args=None):
            steps.append(name)

        machine.network = SimpleNamespace(guest_shell=guest_shell)
        machine.proc = SimpleNamespace(returncode=None, terminate=lambda: steps.append("terminate"))
        machine._qmp = qmp
        await machine._request_shutdown(machine.proc)
        self.assertEqual(steps, ["sync", "quit"])

    async def test_a_guest_that_does_not_answer_still_stops(self):
        from vetro_connect import machine as module
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        steps = []

        async def guest_shell(command):
            await asyncio.Event().wait()

        async def qmp(name, args=None):
            steps.append(name)

        machine.network = SimpleNamespace(guest_shell=guest_shell)
        machine.proc = SimpleNamespace(returncode=None)
        machine._qmp = qmp
        with patch.object(module, "SYNC_TIMEOUT_S", 0.05):
            await machine._request_shutdown(machine.proc)
        self.assertEqual(steps, ["quit"])


@unittest.skipIf(__import__("os").name == "nt", "POSIX permissions (Windows: the per-user AppData)")
class SharedComputer(unittest.TestCase):
    def test_the_phone_s_files_are_this_user_s_only(self):
        import os
        import stat
        with tempfile.TemporaryDirectory() as tmp:
            vetro = Path(tmp) / "Vetro"
            phone = vetro / machine_image.VERSION
            phone.mkdir(parents=True)
            for folder in (vetro, phone):
                folder.chmod(0o755)
            for name in ("userdata.qcow2", "qemu.log"):
                (phone / name).write_bytes(b"x")
                (phone / name).chmod(0o644)
            (phone / "base").mkdir()
            machine_image.secure_storage(phone)
            mode = lambda p: stat.S_IMODE(os.stat(p).st_mode)
            self.assertEqual((mode(vetro), mode(phone)), (0o700, 0o700))
            self.assertEqual([mode(phone / n) for n in ("userdata.qcow2", "qemu.log")], [0o600, 0o600])



class PlantedExecutables(unittest.TestCase):
    def test_executables_are_never_taken_from_the_current_directory(self):
        # Windows looks in the current directory first: a packaged Connect
        # started from Downloads would run a planted qemu-img.exe.
        import os
        binary = "qemu-img" + (".exe" if os.name == "nt" else "")
        with tempfile.TemporaryDirectory() as tmp:
            planted, real = Path(tmp) / "downloads", Path(tmp) / "bin"
            for folder in (planted, real):
                folder.mkdir()
                (folder / binary).write_text("#!/bin/sh\n")
                (folder / binary).chmod(0o755)
            here = os.getcwd()
            os.chdir(planted)
            try:
                for path in (os.pathsep.join([".", str(real)]), os.pathsep.join(["", str(real)]),
                             os.pathsep.join([str(planted), str(real)])):
                    with patch.dict(os.environ, {"PATH": path}):
                        self.assertEqual(machine_image.executable("qemu-img"), str(real / binary), path)
            finally:
                os.chdir(here)


class StaleData(unittest.TestCase):
    def test_staging_left_by_a_crash_is_removed_once_old(self):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            phone = Path(tmp)
            for name in ("tmpab12cd_9", "tmpzz99yy00"):
                (phone / name / "base").mkdir(parents=True)
                (phone / name / "base" / "super.img").write_bytes(b"x" * 10)
            (phone / ("new-" + "0" * 16 + ".qcow2")).write_bytes(b"x")
            for name in ("userdata.qcow2", "base", "tmp", "tmpfolder-of-the-user", "qemu.log"):
                (phone / name).mkdir() if name in ("base", "tmp", "tmpfolder-of-the-user") else (phone / name).write_bytes(b"x")
            old = 1_000_000
            for entry in phone.iterdir():
                os.utime(entry, (old, old))
            os.utime(phone / "tmpzz99yy00", None)  # a Connect preparing right now
            removed = machine_image.clean_staging(phone, now=old + machine_image.STALE_S + 1)
            self.assertEqual(sorted(removed), ["new-" + "0" * 16 + ".qcow2", "tmpab12cd_9"])
            self.assertEqual(sorted(p.name for p in phone.iterdir()),
                             ["base", "qemu.log", "tmp", "tmpfolder-of-the-user", "tmpzz99yy00", "userdata.qcow2"])

    @unittest.skipIf(__import__("os").name == "nt", "symbolic links")
    def test_never_through_a_link(self):
        import os
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as elsewhere:
            (Path(elsewhere) / "keep").write_text("x")
            os.symlink(elsewhere, Path(tmp) / "tmpabcdefgh")
            os.utime(Path(tmp) / "tmpabcdefgh", (1, 1), follow_symlinks=False)
            self.assertEqual(machine_image.clean_staging(Path(tmp), now=10**10), [])
            self.assertTrue((Path(elsewhere) / "keep").exists())

    def test_older_phones_are_reported_never_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            vetro = Path(tmp) / "Vetro"
            phone = vetro / machine_image.VERSION
            old = vetro / "android-15.0.0_r36-BP1A.250505.005.D1-f08b79e"
            phone.mkdir(parents=True)
            (old / "base").mkdir(parents=True)
            (old / "userdata.qcow2").write_bytes(b"x" * 100_000)
            (vetro / "notes").mkdir()
            found = machine_image.old_versions(phone)
            self.assertEqual([p for p, _ in found], [old])
            self.assertGreaterEqual(found[0][1], 100_000)
            self.assertEqual(machine_image.old_versions(Path(tmp) / "elsewhere"), [], "not in a --machine-dir")
            from vetro_connect.app import old_phone_lines
            lines = old_phone_lines(phone)
            self.assertEqual(len(lines), 1)
            self.assertIn(str(old), lines[0])
            self.assertIn("delete that folder", lines[0])
            self.assertTrue(old.exists())


def js_string_constant(source, name):
    """The value of `export const <name> = '...' + "..." ...;` in a JS module:
    its string literals joined (the only JS escapes they use: \\' and \\")."""
    import re
    m = re.search(r"export const %s =(.*?);\n" % re.escape(name), source, re.S)
    if not m:
        raise AssertionError("%s not found" % name)
    parts = re.findall(r"""'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)\"""", m.group(1))
    rest = re.sub(r"""'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*\"""", "", m.group(1))
    if rest.replace("+", "").strip():
        raise AssertionError("%s is not only string literals: %r" % (name, rest))
    return "".join((a or b).replace("\\'", "'").replace('\\"', '"') for a, b in parts)


class Rotation(unittest.IsolatedAsyncioTestCase):
    """The display's rotation in Connect (ADR 0081 amendment)."""

    def test_the_command_is_the_page_s(self):
        from vetro_connect.machine import ROTATION_LOG
        source = (Path(__file__).resolve().parents[3] / "web/node/rotation-watch.mjs").read_text()
        self.assertEqual(ROTATION_LOG, js_string_constant(source, "ROTATION_LOG"))

    def test_the_lines(self):
        from vetro_connect.machine import rotation_line
        self.assertEqual(rotation_line("rotation 3"), 3)
        self.assertEqual(rotation_line("rotation 0 "), 0)
        self.assertEqual(rotation_line("Display id=0 rotation changed to 1 from 0, lastOrientation=-1"), 1)
        for other in ("Display id=2 rotation changed to 1 from 0", "rotation 4", "something rotation 1", ""):
            self.assertIsNone(rotation_line(other), other)

    async def test_lines_on_connect_s_own_connection(self):
        from vetro_connect.machine_net import MachineNetwork
        gateway = SimpleNamespace(limits=limits_from({}), cfg=SimpleNamespace(enabled=False))
        network = MachineNetwork(gateway)
        adbd = FakeAdbd(network, kinds=(9, 10, 11), reply="system_reply",
                        output=b"rotation 0\nDisplay id=0 rotation changed to 3 from 0, x\npartial")
        network.proc = SimpleNamespace(stdin=adbd)
        network.system_adb = True
        network.lease = "the-page-s-lease"
        lines = []
        await asyncio.wait_for(network.guest_lines("echo", lines.append), 5)
        self.assertEqual(adbd.services, [b"shell:echo\0"])
        self.assertEqual(lines, ["rotation 0", "Display id=0 rotation changed to 3 from 0, x"])
        self.assertEqual((adbd.ops[0], adbd.ops[-1]), (9, 11), "Connect's own connection opened and released")
        self.assertEqual(network.lease, "the-page-s-lease", "the page's adb lease is left alone")

    async def test_the_status_says_the_rotation(self):
        machine = LocalMachine(SimpleNamespace(port=1234, url="http://127.0.0.1:1234", cfg=SimpleNamespace(enabled=True, origins=[])))
        machine.token = "k"
        headers = {"host": "127.0.0.1:1234", "authorization": "Bearer k", "sec-fetch-site": "same-origin"}
        machine.ws_port, machine.rotation = 5999, 3
        r = await machine.http(Request("GET", "/machine/status", headers))
        self.assertEqual(json.loads(r.body)["rotation"], 3)
        machine.ws_port = 0
        r = await machine.http(Request("GET", "/machine/status", headers))
        self.assertEqual(json.loads(r.body)["rotation"], 0)

    async def test_connect_follows_the_rotation_once_booted(self):
        from vetro_connect import machine as module
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        commands = []
        boots = iter(["0", "1"])

        class Net:
            system_adb = True

            async def guest_lines(self, command, on_line):
                commands.append(command)
                if command == "getprop sys.boot_completed":
                    on_line(next(boots))
                    return
                on_line("rotation 3")
                on_line("Display id=0 rotation changed to 0 from 3, x")
                on_line("Display id=0 rotation changed to 1 from 0, x")
                machine.stop_flag.set()

        machine.network = Net()
        with patch.object(module, "ROTATION_RETRY_S", 0):
            await asyncio.wait_for(machine._follow_rotation(machine.network), 5)
        self.assertEqual(commands, ["getprop sys.boot_completed", "getprop sys.boot_completed", module.ROTATION_LOG])
        self.assertEqual(machine.rotation, 1)


class ImageServer:
    """A local HTTP server for the image's files: ranges answered (or not,
    `ranges=False`), and the first `breaks` answers cut after `cut` bytes."""

    def __init__(self, files, *, ranges=True, breaks=0, cut=0):
        import http.server
        import threading
        self.files, self.ranges, self.breaks, self.cut = files, ranges, breaks, cut
        self.requests = []
        test = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                body = test.files.get(self.path.lstrip("/"))
                if body is None:
                    self.send_error(404)
                    return
                rng = self.headers.get("Range")
                test.requests.append((self.path, rng))
                start = int(rng[6:-1]) if rng and test.ranges else 0
                if start >= len(body) and rng and test.ranges:
                    self.send_response(416)
                    self.end_headers()
                    return
                self.send_response(206 if start else 200)
                self.send_header("Content-Length", str(len(body) - start))
                self.end_headers()
                data = body[start:]
                if test.breaks:
                    test.breaks -= 1
                    self.wfile.write(data[:test.cut])
                    self.wfile.flush()
                    self.connection.shutdown(2)
                    return
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        # A short poll: shutdown() waits for one (0.5 s by default, in every test).
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ImageDownload(unittest.TestCase):
    """The image's download resumes instead of starting the 1.7 GB again,
    and a computer without room for the phone is told so before it starts."""

    def setUp(self):
        import hashlib
        self.body = bytes(range(256)) * 4096  # 1 MiB
        self.digest = hashlib.sha256(self.body).hexdigest()
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.tmp, True)

    def serve(self, **kw):
        server = ImageServer({"super.img": self.body}, **kw)
        self.addCleanup(server.close)
        p = patch.object(machine_image, "BASE", server.url)
        p.start()
        self.addCleanup(p.stop)
        return server

    def test_a_broken_connection_resumes_where_it_stopped(self):
        server = self.serve(breaks=2, cut=300_000)
        seen = []
        machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event(), seen.append, sleep=lambda s: None)
        self.assertEqual((self.tmp / "super.img").read_bytes(), self.body)
        self.assertEqual([r for _, r in server.requests], [None, "bytes=300000-", "bytes=600000-"])
        self.assertEqual(sum(seen), len(self.body))
        self.assertFalse((self.tmp / "super.img.part").exists())

    def test_a_part_left_by_an_earlier_start_is_resumed(self):
        (self.tmp / "super.img.part").write_bytes(self.body[:700_000])
        server = self.serve()
        seen = []
        machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event(), seen.append)
        self.assertEqual(server.requests, [("/super.img", "bytes=700000-")])
        self.assertEqual((self.tmp / "super.img").read_bytes(), self.body)
        self.assertEqual(seen[0], 700_000, "the bytes already there count in the progress")

    def test_a_server_without_ranges_starts_again(self):
        (self.tmp / "super.img.part").write_bytes(self.body[:700_000])
        self.serve(ranges=False)
        seen = []
        machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event(), seen.append)
        self.assertEqual((self.tmp / "super.img").read_bytes(), self.body)
        self.assertEqual(sum(seen), len(self.body))

    def test_a_whole_part_is_kept(self):
        (self.tmp / "super.img.part").write_bytes(self.body)
        server = self.serve()
        machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event())
        self.assertEqual([r for _, r in server.requests], ["bytes=%d-" % len(self.body)])
        self.assertEqual((self.tmp / "super.img").read_bytes(), self.body)

    def test_a_wrong_part_is_dropped(self):
        (self.tmp / "super.img.part").write_bytes(b"x" * 700_000)
        self.serve()
        with self.assertRaises(ValueError):
            machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event())
        self.assertFalse((self.tmp / "super.img.part").exists(), "the next try starts from zero")

    def test_it_gives_up_after_the_tries_and_keeps_the_part(self):
        self.serve(breaks=100, cut=1000)
        with self.assertRaises(RuntimeError) as e:
            machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, Event(), sleep=lambda s: None)
        self.assertIn("start the phone again to resume it", str(e.exception))
        self.assertEqual((self.tmp / "super.img.part").stat().st_size, machine_image.ATTEMPTS * 1000)

    def test_a_stop_is_not_retried(self):
        stop = Event()
        stop.set()
        self.serve()
        with self.assertRaises(InterruptedError):
            machine_image.fetch(self.tmp / "super.img", "super.img", self.digest, stop, sleep=lambda s: None)

    def test_not_enough_space_is_said_before_the_download(self):
        with self.assertRaises(RuntimeError) as e:
            machine_image.check_space(self.tmp, 5 * 10**9, free=3 * 10**9)
        self.assertIn("3.0 GB free", str(e.exception))
        self.assertIn("5.0 GB needed", str(e.exception))
        machine_image.check_space(self.tmp, 10**9, free=3 * 10**9)

    def test_prepare_checks_the_space_first_and_keeps_the_work(self):
        layout = {"size": 100, "files": [{"path": "disk-head.bin", "size": 10, "sha256": "h"}],
                  "extents": [[0, 40, 0, 0], [40, 30, -1, 0], [70, 30, -2, 7], [100, 0, -2, 0]]}
        manifest = {"files": [{"path": "super.img", "size": 60, "sha256": "s"}]}
        asked, fetched = [], []

        def fetch(path, remote, digest, stop, advance=None):
            fetched.append(remote)
            path.write_text({"manifest.json": json.dumps(manifest), "web/disk.json": json.dumps(layout)}.get(remote, ""))

        def space(folder, need, free=None):
            asked.append((Path(folder).name, need))
            raise RuntimeError("Not enough free space")

        with patch.object(machine_image, "fetch", fetch), patch.object(machine_image, "check_space", space):
            with self.assertRaises(RuntimeError):
                machine_image.prepare(self.tmp, "helper", Event(), lambda s: None)
        # 60 + 10 to download, 70 bytes of data in the disk, and the margin.
        self.assertEqual(asked, [(machine_image.DOWNLOAD, 60 + 10 + 70 + machine_image.SPACE_MARGIN)])
        self.assertEqual(fetched, ["manifest.json", "web/disk.json"])
        self.assertTrue((self.tmp / machine_image.DOWNLOAD / "manifest.json").exists(), "kept for the next start")


class QemuStartFailure(unittest.IsolatedAsyncioTestCase):
    """A QEMU that ends at its start: the phone's status says why, in QEMU's
    words or plain ones, not "QEMU closed its control channel" (seen on the
    build VM with a QEMU 10 built without a crypto library)."""

    def test_the_words(self):
        from vetro_connect.machine import qemu_failure
        self.assertEqual(qemu_failure(""), "QEMU did not start")
        self.assertEqual(qemu_failure("warning: x\nqemu-system-aarch64: -device foo: no such device\n"), "qemu-system-aarch64: -device foo: no such device")
        des = qemu_failure("qemu-system-aarch64: -vnc 127.0.0.1:0,to=99,websocket=127.0.0.1:43653,password=on: Cipher backend does not support DES algorithm\n")
        self.assertIn("built without a crypto library", des)
        self.assertIn("Cipher backend does not support DES algorithm", des)

    @unittest.skipIf(__import__("os").name == "nt", "a shell script as QEMU")
    async def test_qemu_ending_after_its_greeting(self):
        import os
        import stat as st
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / "base").mkdir()
            (directory / "base/cmdline").write_text("console=ttyAMA0")
            qemu = directory / "fake-qemu"
            qemu.write_text("#!/bin/sh\n"
                            "echo '{\"QMP\": {\"version\": {}}}'\n"
                            "echo 'qemu-system-aarch64: -vnc x,password=on: Cipher backend does not support DES algorithm' >&2\n"
                            "read line\nexit 1\n")
            qemu.chmod(qemu.stat().st_mode | st.S_IXUSR)
            machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])), directory)
            with self.assertRaises(RuntimeError) as e:
                await machine._launch(str(qemu), "tcg", 1)
            self.assertIn("built without a crypto library", str(e.exception))
            await machine.proc.wait()


class OlderHelper(unittest.IsolatedAsyncioTestCase):
    """A helper built from older sources (a checkout updated without
    rebuilding it) has no second adb connection: Connect learns it at the
    start and keeps the rotation off instead of failing the phone."""

    async def helper(self, script):
        import stat as st
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, folder, True)
        path = folder / "helper"
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(path.stat().st_mode | st.S_IXUSR)
        return str(path)

    @unittest.skipIf(__import__("os").name == "nt", "shell scripts as helpers")
    async def test_the_helper_says_what_it_can_do(self):
        from vetro_connect.machine_net import helper_features
        new = await self.helper('[ "$1" = features ] && echo system-adb\n')
        old = await self.helper('echo "Error: expected boot DIRECTORY or network" >&2; exit 1\n')
        self.assertEqual(await helper_features(new), {"system-adb"})
        self.assertEqual(await helper_features(old), set())
        self.assertEqual(await helper_features("/nonexistent/vetro-connect-host"), set())

    async def test_no_rotation_with_an_older_helper(self):
        machine = LocalMachine(SimpleNamespace(port=1, url="http://127.0.0.1:1", cfg=SimpleNamespace(enabled=True, origins=[])))
        commands = []

        class Net:
            system_adb = False

            async def guest_lines(self, command, on_line):
                commands.append(command)

        machine.network = Net()
        await asyncio.wait_for(machine._follow_rotation(machine.network), 5)
        self.assertEqual((commands, machine.rotation), ([], 0))

    async def test_the_stream_says_to_rebuild_the_helper(self):
        from vetro_connect.machine_net import MachineNetwork
        network = MachineNetwork(SimpleNamespace(limits=limits_from({}), cfg=SimpleNamespace(enabled=False)))
        with self.assertRaises(RuntimeError) as e:
            await network.guest_lines("echo", lambda line: None)
        self.assertIn("cargo build --release -p vetro-connect-host", str(e.exception))
