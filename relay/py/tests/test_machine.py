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
from vetro_connect.machine_image import assemble_disk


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
