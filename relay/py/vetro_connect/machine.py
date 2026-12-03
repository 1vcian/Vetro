"""A local Vetro Android machine. QMP is private stdio; only the desktop can start it."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import platform
import re
import secrets
import socket
import sys
import threading

from .gateway import Request, Response
from .machine_image import VERSION, executable, prepare, storage
from .machine_net import MachineNetwork

VIEWER = Path(__file__).with_name("viewer")


async def command(*args, cwd=None):
    proc = await asyncio.create_subprocess_exec(*args, cwd=cwd, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE)
    out, err = await proc.communicate()
    if proc.returncode:
        raise RuntimeError(err.decode(errors="replace").strip() or f"{Path(args[0]).name} failed")
    return out.decode(errors="replace")


def accelerators(available):
    if platform.machine().lower() in ("arm64", "aarch64"):
        preferred = {"darwin": "hvf", "win32": "whpx", "linux": "kvm"}.get(sys.platform)
        if preferred in available.split() and (preferred != "kvm" or os.access("/dev/kvm", os.R_OK | os.W_OK)):
            return [preferred, "tcg"]
    return ["tcg"]


def machine_option(accel):
    """QEMU's machine for the accelerator. KVM uses the host's own interrupt
    controller: a Raspberry Pi 4 (GIC-400) only has GICv2, and KVM cannot
    emulate a GICv3 on it; HVF, WHPX and TCG keep GICv3."""
    return "virt,gic-version=host,its=off" if accel == "kvm" else "virt,gic-version=3,its=off"


GUEST_MIB = 3072
"""Android's memory where the computer has room for it."""
HOST_RESERVE_MIB = 512
"""Left to the computer itself (its system, QEMU, Connect) on a small one."""
GUEST_MIN_MIB = 1024


def host_memory_mib():
    """The computer's memory in MiB, or None where the OS does not say (Windows)."""
    try:
        return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") >> 20
    except (AttributeError, ValueError, OSError):
        return None


def guest_memory_mib(host_mib):
    """Android's memory: GUEST_MIB, or what a small computer (a 2 GB
    Raspberry Pi) has left after HOST_RESERVE_MIB, in steps of 64 MiB and
    never under GUEST_MIN_MIB."""
    if host_mib is None:
        return GUEST_MIB
    fits = (host_mib - HOST_RESERVE_MIB) // 64 * 64
    return max(GUEST_MIN_MIB, min(GUEST_MIB, fits))


def guest_cpus(host_cpus):
    """Android's cores: half the computer's, at least 2 and at most 4 (2 on a
    4-core Raspberry Pi 4, 4 on a PC with 8 or more), 2 where unknown. With
    KVM, HVF or WHPX each core is a host thread that runs at the host's speed;
    the other half stays for the host, QEMU's I/O and the display."""
    if not host_cpus:
        return 2
    return max(2, min(4, host_cpus // 2))


class LocalMachine:
    def __init__(self, gateway, directory=None):
        self.gateway = gateway
        self.directory = directory or storage()
        self.task = self.proc = self.network = None
        self.stop_flag = threading.Event()
        self.token = self.password = ""
        self.page = ""
        self.status = "Stopped"
        #: (done, total) bytes while the image downloads, else None.
        self.progress = None
        self.backend = ""
        self.ws_port = 0
        self.input_lock = asyncio.Lock()
        self.shutdown_task = None
        self.tracking = 0

    @property
    def status_text(self):
        """The status with the download's progress, as the page and the
        console show it."""
        progress = self.progress
        if not progress:
            return self.status
        done, total = progress
        return "%s · %s of %s MB (%d%%)" % (self.status, format(done // 10**6, ","), format(total // 10**6, ","),
                                          done * 100 // max(total, 1))

    @property
    def url(self):
        # The site, given with --url: the same page as the browser emulator.
        if self.page:
            return self.page + "#local=" + self.token
        return self.gateway.url + "/machine/app/#" + self.token

    def start(self):
        if self.task and not self.task.done():
            return self.url
        self.stop_flag = threading.Event()
        self.shutdown_task = None
        self.token = secrets.token_urlsafe(32)
        self.password = secrets.token_urlsafe(8)[:8]  # RFB's VNC authentication takes eight bytes.
        self.status = "Preparing local Android"
        self.progress = None
        self.backend = ""
        self.task = asyncio.create_task(self._run())
        return self.url

    def stop(self):
        self.stop_flag.set()
        self.token = ""
        self.ws_port = 0
        if self.proc and self.proc.returncode is None and not self.shutdown_task:
            self.shutdown_task = asyncio.create_task(self._request_shutdown(self.proc))

    async def _request_shutdown(self, proc):
        try:
            async with self.input_lock:
                if proc.returncode is None and self.proc is proc:
                    await asyncio.wait_for(self._qmp("quit"), 2)
        except (ConnectionError, RuntimeError, OSError, asyncio.TimeoutError):
            if proc.returncode is None:
                proc.terminate()

    async def close(self):
        self.stop()
        if self.task:
            await self.task

    async def _qmp(self, name, args=None):
        proc = self.proc
        proc.stdin.write(json.dumps({"execute": name, "arguments": args or {}}).encode() + b"\n")
        await proc.stdin.drain()
        while line := await asyncio.wait_for(proc.stdout.readline(), 10):
            response = json.loads(line)
            if "error" in response:
                raise RuntimeError(response["error"]["desc"])
            if "return" in response:
                return response["return"]
        raise RuntimeError("QEMU closed its control channel")

    async def _launch(self, qemu, accel, ethernet):
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            ws_port = reservation.getsockname()[1]
        directory = self.directory
        args = [qemu, "-no-user-config", "-nodefaults", "-S",
                "-machine", machine_option(accel), "-accel", accel,
                "-cpu", "cortex-a53" if accel == "tcg" else "host", "-smp", str(guest_cpus(os.cpu_count())),
                "-m", str(guest_memory_mib(host_memory_mib())),
                "-global", "virtio-mmio.force-legacy=false", "-kernel", "base/Image",
                "-initrd", "base/initrd", "-append", (directory/"base/cmdline").read_text().strip(),
                "-vnc", f"127.0.0.1:0,to=99,websocket=127.0.0.1:{ws_port},password=on",
                "-qmp", "stdio", "-serial", "null", "-device", "virtio-gpu-device,xres=960,yres=600",
                "-device", "virtio-keyboard-device", "-device", "virtio-multitouch-device",
                "-netdev", f"socket,id=network,connect=127.0.0.1:{ethernet}",
                "-device", "virtio-net-device,netdev=network",
                "-drive", "file=userdata.qcow2,format=qcow2,if=none,id=disk",
                "-device", "virtio-blk-device,drive=disk"]
        with (directory/"qemu.log").open("wb") as log:
            self.proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE, stderr=log, cwd=directory)
        greeting = await asyncio.wait_for(self.proc.stdout.readline(), 15)
        if not greeting or "QMP" not in json.loads(greeting):
            error = (directory/"qemu.log").read_text(errors="replace")[-1000:].strip()
            raise RuntimeError(error or "QEMU did not start")
        await self._qmp("qmp_capabilities")
        await self._qmp("set_password", {"protocol": "vnc", "password": self.password})
        await self._qmp("cont")
        if self.stop_flag.is_set():
            raise InterruptedError("Local machine stopped")
        self.ws_port = ws_port
        self.backend = accel
        self.status = f"Running Android · {accel.upper()}"

    async def _run(self):
        def status(value):
            self.status = value
            self.progress = None

        def progress(done, total):
            self.progress = (done, total)
        try:
            qemu = executable("qemu-system-aarch64")
            img = executable("qemu-img")
            helper = executable("vetro-connect-host")
            await asyncio.to_thread(prepare, self.directory, helper, self.stop_flag, status, progress)
            self.progress = None
            if self.stop_flag.is_set():
                return
            if not (self.directory/"userdata.qcow2").exists():
                self.status = "Creating Android's writable disk"
                # qemu-img writes to a private name. A second Connect never replaces an active disk.
                name = "new-" + secrets.token_hex(8) + ".qcow2"
                new = self.directory/name
                try:
                    await command(img, "create", "-f", "qcow2", "-F", "raw", "-b", "base/disk.img", name, cwd=self.directory)
                    try:
                        os.link(new, self.directory/"userdata.qcow2")
                    except FileExistsError:
                        pass
                finally:
                    new.unlink(missing_ok=True)
            # Any ARMv8.0 CPU will do, with or without the crypto extensions
            # (image fc198d7, ADR 0066): a Raspberry Pi 4 runs it under KVM.
            choices = accelerators(await command(qemu, "-accel", "help"))
            for accel in choices:
                if self.stop_flag.is_set():
                    return
                self.status = "Starting Android · " + accel.upper()
                self.network = MachineNetwork(self.gateway)
                port = await self.network.start(helper)
                try:
                    await self._launch(qemu, accel, port)
                    break
                except (OSError, RuntimeError, asyncio.TimeoutError):
                    await self._cleanup()
                    if accel == choices[-1]:
                        raise
            wait = asyncio.create_task(self.proc.wait())
            failed = asyncio.create_task(self.network.failed.wait())
            try:
                await asyncio.wait([wait, failed], return_when=asyncio.FIRST_COMPLETED)
                if not self.stop_flag.is_set():
                    raise RuntimeError("Local machine or network helper exited; see " + str(self.directory/"qemu.log"))
            finally:
                failed.cancel()
                wait.cancel()
                await asyncio.gather(failed, wait, return_exceptions=True)
        except Exception as e:
            self.progress = None
            self.status = "Failed: " + (str(e) or type(e).__name__)
        finally:
            await self._cleanup()
            if self.stop_flag.is_set():
                self.status = "Stopped"

    async def _cleanup(self):
        self.ws_port = 0
        if self.proc and self.proc.returncode is None:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 5)
            except asyncio.TimeoutError:
                self.proc.kill()
                await self.proc.wait()
        self.proc = None
        if self.network:
            await self.network.close()
            self.network = None

    def display_target(self, req: Request):
        """GET /machine/display, a WebSocket upgrade: the display through the
        gateway's own port, so one forwarded port (`ssh -L`) is enough to see
        a computer without a screen. The checks of the other endpoints
        (loopback Host, an allowed Origin, the key) with the key in the query,
        since a browser's WebSocket cannot send an Authorization header. The
        port of QEMU's VNC WebSocket to pipe to, or the refusal; the VNC
        password is still asked by QEMU itself."""
        h = req.headers
        origin = h.get("origin")
        key = req.param("key") or ""
        if (req.method != "GET" or h.get("host") != f"127.0.0.1:{self.gateway.port}"
                or origin is None or (origin != self.gateway.url and origin not in self.gateway.cfg.origins)
                or not self.token or not secrets.compare_digest(key.encode(), self.token.encode())):
            return Response(403)
        if (h.get("upgrade", "").lower() != "websocket"
                or "upgrade" not in [t.strip().lower() for t in h.get("connection", "").split(",")]
                or h.get("sec-websocket-version") != "13"
                or not re.fullmatch(r"[A-Za-z0-9+/]{22}==", h.get("sec-websocket-key", ""))
                or not re.fullmatch(r"[\w.-]+(?: *, *[\w.-]+)*", h.get("sec-websocket-protocol", "binary"), re.ASCII)):
            return Response(400)
        if not self.ws_port:
            return Response(503)
        return self.ws_port

    async def http(self, req):
        headers = {"cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
                   "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; connect-src 'self' ws://127.0.0.1:*; frame-ancestors 'self'; base-uri 'none'"}
        if req.headers.get("host") != f"127.0.0.1:{self.gateway.port}":
            return Response(403, headers)
        # The site (an allowed origin, `--origin`) drives this machine too: it
        # loads the workspace from here and calls the same endpoints with the
        # key Connect put in the address it opened (`#local=`).
        origin = req.headers.get("origin")
        trusted = origin is not None and (origin == self.gateway.url or origin in self.gateway.cfg.origins)
        if trusted and origin != self.gateway.url:
            headers.update({"access-control-allow-origin": origin, "vary": "Origin",
                            "access-control-expose-headers": "x-vetro-lease",
                            "cross-origin-resource-policy": "cross-origin"})
        if req.method == "OPTIONS":
            if not trusted:
                return Response(403, headers)
            return Response(204, {**headers, "access-control-allow-methods": "GET, POST",
                                  "access-control-allow-headers": "authorization, x-vetro-lease, content-type",
                                  "access-control-max-age": "600"})
        if req.path == "/machine/touch" or req.path.startswith("/machine/adb/"):
            if (req.method != "POST" or not trusted or not self.token
                    or not secrets.compare_digest(req.headers.get("authorization", ""), "Bearer " + self.token)):
                return Response(403, headers)
            if not self.ws_port:
                return Response(503, headers)
        if req.path == "/machine/touch":
            try:
                phase, x, y = json.loads(req.body)
                if phase not in ("begin", "update", "end") or any(type(v) != int or not 0 <= v <= 32767 for v in (x,y)):
                    raise ValueError()
            except (ValueError, TypeError, UnicodeError):
                return Response(400, headers)
            async with self.input_lock:
                if phase == "begin":
                    self.tracking = (self.tracking + 1) % 65535
                tracking = -1 if phase == "end" else self.tracking
                def event(kind, axis, value):
                    return {"type": "mtt", "data": {"type": kind, "slot": 0, "tracking-id": tracking,
                                                    "axis": axis, "value": value}}
                events = [event(phase, "x", x), {"type": "btn", "data": {"button": "touch", "down": phase != "end"}}]
                if phase != "end":
                    events.extend([event("data", "x", x), event("data", "y", y)])
                await self._qmp("input-send-event", {"events": events})
            return Response(204, headers)
        if req.path.startswith("/machine/adb/"):
            op = req.path.rsplit("/", 1)[-1]
            if op not in ("open", "poll", "close") or (op != "poll" and req.body):
                return Response(400, headers)
            if not self.ws_port or not self.network:
                return Response(503, headers)
            result = await self.network.adb(op, req.headers.get("x-vetro-lease", ""), req.body)
            if result is None:
                return Response(409, headers)
            lease, data = result
            return Response(200, {**headers, "content-type": "application/octet-stream", "x-vetro-lease": lease}, data)
        if req.path.startswith("/machine/inspect/"):
            if not self.token or not secrets.compare_digest(req.headers.get("authorization", ""), "Bearer " + self.token):
                return Response(403, headers)
            network = self.network
            if not network:
                return Response(503, headers)
            op = req.path.rsplit("/", 1)[-1]
            if op == "clear" and req.method == "POST" and trusted:
                network.clear_capture()
                return Response(204, headers)
            if req.method != "GET" or (op not in ("requests", "har", "pcapng") and not (op.isascii() and op.isdigit() and len(op) < 10)):
                return Response(400, headers)
            mime = "application/octet-stream" if op == "pcapng" else "application/json"
            result = await network.inspect(op)
            return Response(200, {**headers, "content-type": mime}, result)
        if req.method != "GET":
            return Response(405, headers)
        if req.path in ("/machine/status", "/machine/events"):
            if not self.token or not secrets.compare_digest(req.headers.get("authorization", ""), "Bearer " + self.token):
                return Response(403, headers)
            if req.path.endswith("/events"):
                events = list(self.network.events) if self.network else []
                return Response(200, {**headers, "content-type": "application/json"}, json.dumps(events).encode())
            payload = {"status": self.status_text, "backend": self.backend, "version": VERSION,
                       "internet": self.gateway.cfg.enabled, "port": self.ws_port,
                       "password": self.password if self.ws_port else ""}
            return Response(200, {**headers, "content-type": "application/json"}, json.dumps(payload).encode())
        shared = {
            "app/": "app/index.html", "app/app.css": "app/app.css", "app/analysis.mjs": "app/analysis.mjs", "app/files.mjs": "app/files.mjs", "app/sqlite.mjs": "app/sqlite.mjs",
            "app/isolation.js": "app/isolation.js", "app/start.mjs": "app/start.mjs", "app/coi-serviceworker.js": "app/coi-serviceworker.js", "app/catalog.mjs": "app/catalog.mjs", "node/catalog.mjs": "node/catalog.mjs",
            "app/wheel.mjs": "app/wheel.mjs",
            "node/apk.mjs": "node/apk.mjs",
            **{"app/icons/icon-%d.png" % n: "app/icons/icon-%d.png" % n for n in (32, 64, 180, 192)},
        }
        asset = req.path.removeprefix("/machine/")
        if asset in shared:
            web = VIEWER.parent / "web" if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[3] / "web"
            path = web / shared[asset]
            mime = {".html": "text/html", ".css": "text/css", ".png": "image/png", ".mjs": "text/javascript", ".js": "text/javascript"}[path.suffix]
            return Response(200, {**headers, "content-type": mime}, path.read_bytes())
        files = {"/machine/app/local-files.js": ("local-files.js", "text/javascript"), "/machine/app/main.mjs": ("workspace.js", "text/javascript"), "/machine/": ("index.html","text/html"), "/machine/viewer.js": ("viewer.js","text/javascript"), "/machine/display.js": ("display.js","text/javascript"), "/machine/display-url.js": ("display-url.js","text/javascript"), "/machine/install.js": ("install.js","text/javascript"),
                 "/machine/rfb.js": ("rfb.js","text/javascript"), "/machine/style.css": ("style.css","text/css")}
        if req.path == "/machine/adb.mjs":
            source = VIEWER/"adb.mjs" if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[3]/"web/node/adb.mjs"
            return Response(200, {**headers, "content-type": "text/javascript"}, source.read_bytes())
        if req.path not in files:
            return Response(404, headers)
        file, mime = files[req.path]
        return Response(200, {**headers, "content-type": mime+"; charset=utf-8"}, (VIEWER/file).read_bytes())
