"""Carry QEMU Ethernet through Vetro's network stack and the ordinary Connect lane."""
from __future__ import annotations

import asyncio
from collections import deque
import secrets
import time
import struct

from .ledger import Ledger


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
        self.connected = asyncio.Event()
        self.failed = asyncio.Event()
        self.ledger = Ledger(gateway.limits, enabled=lambda: gateway.cfg.enabled)

    async def start(self, helper):
        self.helper = helper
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
            elif not self.lease or not secrets.compare_digest(self.lease, lease):
                return None
            self.lease_at = time.monotonic()
            self.reply = asyncio.get_running_loop().create_future()
            self._write({"open": 4, "poll": 5, "close": 6}[op], data)
            result = await asyncio.wait_for(self.reply, 5)
            if op == "close":
                self.lease = ""
            return self.lease, result

    async def _tick(self):
        while True:
            await asyncio.sleep(.05)
            self._write(2)
            await self.proc.stdin.drain()

    def set_enabled(self, enabled):
        if self.lane is not None:
            self.lane.on_close()
            self.lane = None
        self._write(3, b"\0")
        if enabled and self.ledger.open_lane(0).ok:
            def send(data):
                if isinstance(data, bytes):
                    self._write(1, data)
            self.lane = self.gateway.new_lane(self.ledger, 0, send, lambda *_: self._write(3, b"\0"))
            self.lane.start()
            self._write(3, b"\1")

    async def close(self):
        if self.reply and not self.reply.done():
            self.reply.set_exception(ConnectionError("Local machine stopped"))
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
