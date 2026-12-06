"""Carry QEMU Ethernet through Vetro's network stack and the ordinary Connect lane."""
from __future__ import annotations

import asyncio
from collections import deque
import math
import secrets
import time
import struct

from .ledger import Ledger

#: The machine's own guest connections may sit idle much longer than a page's:
#: Android's push channels and other long-lived TCP connections send a
#: keepalive only every few minutes to tens of minutes; Linux's own TCP
#: keepalive starts after two hours. Beyond this, a silent connection is reset.
MACHINE_IDLE_MS = 135 * 60 * 1000
#: After the machine's lane ended by itself (an error, a limit), the delay
#: before the next one, while the internet is on.
REOPEN_S = 1.0


A_CNXN, A_OPEN, A_OKAY, A_CLSE, A_WRTE = 0x4E584E43, 0x4E45504F, 0x59414B4F, 0x45534C43, 0x45545257


def adb_message(command, arg0, arg1, data=b""):
    """One ADB transport message (web/node/adb.mjs): six little-endian words
    (command, two arguments, the data's length and byte sum, command ^
    0xffffffff), then the data."""
    return struct.pack("<6I", command, arg0, arg1, len(data), sum(data) & 0xFFFFFFFF, command ^ 0xFFFFFFFF) + data


def adb_messages(buffer):
    """The complete messages at the start of `buffer` (a bytearray, consumed)."""
    out = []
    while len(buffer) >= 24:
        command, arg0, arg1, n = struct.unpack_from("<4I", buffer)
        if n > 1 << 20:
            raise ValueError("Invalid ADB message")
        if len(buffer) < 24 + n:
            break
        out.append((command, arg0, arg1, bytes(buffer[24:24 + n])))
        del buffer[:24 + n]
    return out


async def helper_features(helper):
    """What the network helper can do (`vetro-connect-host features`, one
    word per line); none for an older helper, which does not know the word."""
    try:
        proc = await asyncio.create_subprocess_exec(helper, "features", stdin=asyncio.subprocess.DEVNULL,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(proc.communicate(), 10)
    except (OSError, asyncio.TimeoutError):
        return set()
    return set(out.decode(errors="replace").split()) if proc.returncode == 0 else set()


class MachineNetwork:
    def __init__(self, gateway):
        self.gateway = gateway
        self.proc = self.server = self.peer = self.lane = None
        self.tasks = []
        self.events = deque(maxlen=200)
        self.frames = deque()
        self.capture_bytes = self.dropped = self.generation = 0
        self.capture_start = time.monotonic_ns()
        self.inspect_lock = asyncio.Lock()
        self.cached_requests = None
        self.adb_lock = asyncio.Lock()
        self.lease = ""
        self.lease_at = 0
        self.reply = None
        #: Connect's own adb connection (helper kinds 9 to 11, ADR 0081
        #: amendment): a long-lived stream that never takes the page's lease.
        self.system_lock = asyncio.Lock()
        self.system_reply = None
        self.system_adb = False
        self.connected = asyncio.Event()
        self.failed = asyncio.Event()
        self.ledger = Ledger(gateway.limits, enabled=lambda: gateway.cfg.enabled)
        self.closing = False
        self._reopen = None

    async def start(self, helper):
        self.helper = helper
        # Connect's own adb connection needs a helper that knows kinds 9 to 11:
        # one built from older sources (a checkout updated without
        # `cargo build --release -p vetro-connect-host`) would exit on them.
        self.system_adb = "system-adb" in await helper_features(helper)
        self.proc = await asyncio.create_subprocess_exec(helper, "network", stdin=asyncio.subprocess.PIPE,
                                                         stdout=asyncio.subprocess.PIPE)
        self.server = await asyncio.start_server(self._accept, "127.0.0.1", 0)
        self._task(self._output())
        self._task(self._tick())
        self.set_enabled(self.gateway.cfg.enabled)
        return self.server.sockets[0].getsockname()[1]

    def _task(self, coro):
        t = asyncio.create_task(coro)
        self.tasks.append(t)
        def done(task):
            if not task.cancelled():
                task.exception()
                self.failed.set()
        t.add_done_callback(done)

    def _write(self, kind, data=b""):
        if self.proc and self.proc.stdin and not self.proc.stdin.is_closing():
            self.proc.stdin.write(struct.pack(">BI", kind, len(data)) + data)

    def _accept(self, reader, writer):
        if self.peer is not None:
            writer.close()
            return
        self.peer = writer
        self.server.close()
        self.connected.set()
        self._task(self._ethernet(reader))

    async def _ethernet(self, reader):
        while True:
            n, = struct.unpack(">I", await reader.readexactly(4))
            if not 0 < n <= 65536:
                raise ValueError("Invalid Ethernet frame size")
            data = await reader.readexactly(n)
            self._capture(0, data)
            self._write(0, data)
            await self.proc.stdin.drain()

    async def _output(self):
        while True:
            kind, n = struct.unpack(">BI", await self.proc.stdout.readexactly(5))
            if n > 65536:
                raise ValueError("Invalid network helper output")
            data = await self.proc.stdout.readexactly(n)
            if kind == 0 and self.peer:
                self._capture(1, data)
                self.peer.write(struct.pack(">I", n) + data)
                await self.peer.drain()
            elif kind == 1 and self.lane:
                self.lane.on_message(data)
            elif kind == 4 and self.reply and not self.reply.done():
                self.reply.set_result(data)
            elif kind == 9 and self.system_reply and not self.system_reply.done():
                self.system_reply.set_result(data)
            elif kind == 8:
                self.events.append(data.decode("utf-8", errors="replace"))

    def _capture(self, direction, frame):
        # Device administration is on a separate ADB flow on the guest NIC.
        if len(frame) >= 38 and frame[12:14] == b"\x08\x00" and frame[23] == 6:
            tcp = 14 + 4 * (frame[14] & 15)
            if frame[tcp:tcp+2] == b"\x15\xb3" or frame[tcp+2:tcp+4] == b"\x15\xb3":
                return
        elapsed = (time.monotonic_ns() - self.capture_start) // 1000
        record = struct.pack(">BQI", direction, elapsed, len(frame)) + frame
        self.frames.append(record)
        self.capture_bytes += len(record)
        self.generation += 1
        while self.capture_bytes > 2 * 1024 * 1024:
            self.capture_bytes -= len(self.frames.popleft())
            self.dropped += 1

    def clear_capture(self):
        self.frames.clear()
        self.capture_bytes = self.dropped = 0
        self.generation += 1

    async def inspect(self, op):
        async with self.inspect_lock:
            generation = self.generation
            if op == "requests" and self.cached_requests and self.cached_requests[0] == generation:
                return self.cached_requests[1]
            snapshot = b"".join(self.frames)
            proc = await asyncio.create_subprocess_exec(self.helper, "inspect", op, stdin=asyncio.subprocess.PIPE,
                                                        stdout=asyncio.subprocess.PIPE)
            try:
                output, _ = await proc.communicate(snapshot)
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
            if proc.returncode:
                raise RuntimeError("Network inspection failed")
            if op == "requests":
                self.cached_requests = generation, output
            return output

    async def adb(self, op, lease, data):
        async with self.adb_lock:
            if self.failed.is_set():
                raise ConnectionError("Network helper stopped")
            if op == "open":
                if self.lease and time.monotonic() - self.lease_at < 30:
                    return None
                self.lease = secrets.token_urlsafe(18)
            elif not self.lease or not secrets.compare_digest(self.lease.encode(), lease.encode("utf-8", "surrogateescape")):
                return None
            self.lease_at = time.monotonic()
            self.reply = asyncio.get_running_loop().create_future()
            self._write({"open": 4, "poll": 5, "close": 6}[op], data)
            result = await asyncio.wait_for(self.reply, 5)
            if op == "close":
                self.lease = ""
            return self.lease, result

    async def guest_shell(self, command):
        """Runs `command` in the guest's shell through adbd (the image has no
        ADB authorization, ADR 0022) and returns when it has finished; for
        Connect's own use (the `sync` before the machine stops), so any
        operation of the page is ended first. Raises if the guest does not
        answer; the caller bounds the time."""
        async with self.adb_lock:
            if self.failed.is_set():
                raise ConnectionError("Network helper stopped")
            self.lease = ""
            await self._shell(command, (4, 5, 6), "reply", lambda data: None, idle_s=0.01)

    async def guest_lines(self, command, on_line):
        """Runs `command` in the guest's shell on Connect's own adb connection
        (helper kinds 9 to 11), independent of the page's, and hands each line
        of its output to `on_line` as it arrives, until the command ends.
        Raises ConnectionError when adbd is not there or goes away."""
        if not self.system_adb:
            raise RuntimeError("This vetro-connect-host has no second adb connection: rebuild it "
                               "(cargo build --release -p vetro-connect-host)")
        async with self.system_lock:
            if self.failed.is_set():
                raise ConnectionError("Network helper stopped")
            text = bytearray()

            def data(chunk):
                text.extend(chunk)
                while (nl := text.find(b"\n")) >= 0:
                    line = text[:nl].decode("utf-8", errors="replace").rstrip("\r")
                    del text[:nl + 1]
                    on_line(line)

            # Idle between lines: polled at most four times a second.
            await self._shell(command, (9, 10, 11), "system_reply", data, idle_s=0.25)

    async def _shell(self, command, kinds, reply, on_data, idle_s):
        """One `shell:` command over the helper's adb connection `kinds`
        (open, poll, close), its output to `on_data`; returns when adbd closes
        the stream. Polls every 10 ms while bytes move, slowing to `idle_s`."""
        loop = asyncio.get_running_loop()
        open_, poll, close = kinds

        async def exchange(op, data=b""):
            future = loop.create_future()
            setattr(self, reply, future)
            self._write(op, data)
            answer = await asyncio.wait_for(future, 5)
            return answer[0], struct.unpack(">I", answer[1:5])[0], answer[5:]

        out = bytearray(adb_message(A_CNXN, 0x01000001, 256 * 1024, b"host::\0"))
        incoming = bytearray()
        op = open_
        wait = 0.01
        try:
            while True:
                state, accepted, data = await exchange(op, bytes(out[:32768]))
                op = poll
                del out[:accepted]
                incoming += data
                for cmd, arg0, arg1, payload in adb_messages(incoming):
                    if cmd == A_CNXN:
                        out += adb_message(A_OPEN, 1, 0, b"shell:" + command.encode() + b"\0")
                    elif cmd == A_WRTE and arg1 == 1:
                        on_data(payload)
                        out += adb_message(A_OKAY, 1, arg0)
                    elif cmd == A_CLSE and arg1 == 1:
                        return
                if state == 0 and not data:
                    raise ConnectionError("adbd closed the connection")
                if not accepted and not data:
                    await asyncio.sleep(wait)
                    wait = min(idle_s, wait * 2)
                else:
                    wait = 0.01
        finally:
            try:
                await exchange(close)
            except (asyncio.TimeoutError, ConnectionError):
                pass

    async def _tick(self):
        while True:
            await asyncio.sleep(.05)
            self._write(2)
            await self.proc.stdin.drain()

    def set_enabled(self, enabled):
        """The kill switch for the machine: one lane while the internet is on.
        The lane has no maximum life (a page's lane is renewed by the page;
        nothing would renew this one) and a longer idle limit; if it ends by
        itself while the internet is on, another one opens."""
        lane, self.lane = self.lane, None
        if self._reopen is not None:
            self._reopen.cancel()
            self._reopen = None
        if lane is not None:
            lane.on_close()
        self._write(3, b"\0")
        if enabled:
            self._open_lane()

    def _open_lane(self):
        self._reopen = None
        if self.closing or self.lane is not None or not self.gateway.cfg.enabled:
            return
        if not self.ledger.open_lane(0).ok:
            self._retry()
            return

        def send(data):
            if isinstance(data, bytes):
                self._write(1, data)

        def ended(*_):
            self._write(3, b"\0")
            if self.lane is lane:
                self.lane = None
                self._retry()

        lane = self.gateway.new_lane(self.ledger, 0, send, ended, max_life_ms=math.inf, idle_ms=MACHINE_IDLE_MS)
        self.lane = lane
        lane.start()
        if self.lane is lane:
            self._write(3, b"\1")

    def _retry(self):
        if self.closing or not self.gateway.cfg.enabled or self._reopen is not None:
            return
        self._reopen = asyncio.get_running_loop().call_later(REOPEN_S, self._open_lane)

    async def close(self):
        for future in (self.reply, self.system_reply):
            if future and not future.done():
                future.set_exception(ConnectionError("Local machine stopped"))
        self.closing = True
        self.set_enabled(False)
        if self.server:
            self.server.close()
        # Python 3.12's wait_closed also waits for accepted transports.
        if self.peer:
            self.peer.close()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        if self.server:
            await self.server.wait_closed()
        if self.proc:
            self.proc.stdin.close()
            if self.proc.returncode is None:
                self.proc.terminate()
            await self.proc.wait()
