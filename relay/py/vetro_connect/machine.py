"""A local Vetro Android machine. QMP is private stdio; only the desktop can start it."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import platform
import re
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time

from .gateway import Request, Response
from .machine_image import VERSION, clean_staging, executable, prepare, secure_storage, storage
from .machine_net import MachineNetwork

VIEWER = Path(__file__).with_name("viewer")


async def command(*args, cwd=None):
    proc = await asyncio.create_subprocess_exec(*args, cwd=cwd, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE)
    out, err = await proc.communicate()
    if proc.returncode:
        raise RuntimeError(err.decode(errors="replace").strip() or f"{Path(args[0]).name} failed")
    return out.decode(errors="replace")


async def output(*args):
    """What a command prints (both streams), whatever its exit status."""
    proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    out, _ = await proc.communicate()
    return out.decode(errors="replace")


def accelerators(available):
    if platform.machine().lower() in ("arm64", "aarch64"):
        preferred = {"darwin": "hvf", "win32": "whpx", "linux": "kvm"}.get(sys.platform)
        if preferred in available.split() and (preferred != "kvm" or os.access("/dev/kvm", os.R_OK | os.W_OK)):
            return [preferred, "tcg"]
    return ["tcg"]


QEMU_MINIMUM = (8, 1)
"""The oldest QEMU that has every device Connect gives the phone: the
multitouch screen (`virtio-multitouch-device`) is new in QEMU 8.1 (its
source, hw/input/virtio-input-hid.c, has it from tag v8.1.0, not in
v8.0.0). The other devices and options are older; `-run-with
exit-with-parent` is used only where QEMU lists it (exit_with_parent)."""
QEMU_DEVICES = ("virtio-multitouch-device", "virtio-gpu-device", "virtio-keyboard-device",
                "virtio-net-device", "virtio-blk-device")


def qemu_version(text):
    """(major, minor) from `qemu-system-aarch64 --version`, or None."""
    m = re.search(r"\bversion (\d+)\.(\d+)", text or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def qemu_problem(version_text, device_help):
    """None if this QEMU has every device Connect passes it (`-device help`
    lists it), else what is missing and what to do, in plain words."""
    missing = [d for d in QEMU_DEVICES if not re.search(r'name "%s"' % re.escape(d), device_help or "")]
    if not missing:
        return None
    version = qemu_version(version_text)
    have = "QEMU %d.%d" % version if version else "This QEMU"
    return ("%s is too old for Vetro: it has no %s. Vetro needs QEMU %d.%d or later. "
            "Debian 12 and Raspberry Pi OS 12 (bookworm) ship QEMU 7.2: install a newer one from "
            "bookworm-backports (sudo apt install -t bookworm-backports qemu-system-arm qemu-utils), "
            "or use Debian 13 (trixie); Ubuntu 22.04 ships 6.2: Ubuntu 24.04 or later has it."
            % (have, ", ".join(missing), *QEMU_MINIMUM))


def qemu_failure(log):
    """Why QEMU ended at its start, from the end of its log: its last
    message, or plain words for a cause we know."""
    lines = [l.strip() for l in (log or "").splitlines() if l.strip()]
    if not lines:
        return "QEMU did not start"
    last = lines[-1]
    if "does not support DES" in last:
        return ("This QEMU was built without a crypto library (nettle, gcrypt or gnutls), so it cannot protect "
                "the phone's display with a password. Install your system's QEMU package (Homebrew's on macOS), "
                "or build QEMU with one of those libraries. QEMU said: " + last)
    return last


async def check_qemu(qemu):
    """Raises with qemu_problem's text when this QEMU cannot run the phone,
    before the image is downloaded."""
    problem = qemu_problem(await output(qemu, "--version"), await output(qemu, "-device", "help"))
    if problem:
        raise RuntimeError(problem)


def machine_option(accel):
    """QEMU's machine for the accelerator. KVM uses the host's own interrupt
    controller: a Raspberry Pi 4 (GIC-400) only has GICv2, and KVM cannot
    emulate a GICv3 on it; HVF, WHPX and TCG keep GICv3."""
    return "virt,gic-version=host,its=off" if accel == "kvm" else "virt,gic-version=3,its=off"


PIDFILE = "qemu.pid"
"""QEMU's own pidfile in the data directory, given with its absolute path: the
path in QEMU's command line is how a QEMU left running by an earlier Connect
is told apart from any other process."""
LOCKFILE = "connect.lock"
"""Held by the Connect that runs this phone: a second one never touches it."""


class DirectoryLock:
    """An exclusive lock on a file, released by the system when the process
    ends however it ends (flock, or a byte-range lock on Windows). Python
    opens files non-inheritable, so QEMU never holds it."""

    def __init__(self, path):
        self.path = path
        self.file = None

    def acquire(self):
        f = open(self.path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            return False
        self.file = f
        return True

    def release(self):
        if self.file is not None:
            self.file.close()
            self.file = None


def command_line(pid):
    """The command line of process `pid` as one string, or None if there is no
    such process (or it cannot be read). System tools by their full path: a
    program in the current directory is never run (Windows searches it)."""
    if sys.platform.startswith("linux"):
        try:
            return Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace").strip() or None
        except OSError:
            return None
    if sys.platform == "win32":
        try:
            return _windows_command_line(pid)
        except (OSError, AttributeError, ValueError):
            pass  # PowerShell's CIM below (seconds, slower still on ARM)
        shell = Path(os.environ.get("SystemRoot", "C:\\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        args = [str(shell), "-NoProfile", "-NonInteractive", "-Command",
                f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine"]
    else:
        args = ["/bin/ps", "-ww", "-o", "command=", "-p", str(int(pid))]
    try:
        out = subprocess.run(args, capture_output=True, text=True, timeout=30,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() or None


def _windows_command_line(pid):
    """Windows: process `pid`'s command line through NtQueryInformationProcess
    (ProcessCommandLineInformation, Windows 8.1 and later), None if it has
    ended or cannot be opened."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll = ctypes.WinDLL("ntdll")
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    ntdll.NtQueryInformationProcess.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.ULONG,
                                                ctypes.POINTER(wintypes.ULONG)]

    class UnicodeString(ctypes.Structure):
        _fields_ = [("Length", ctypes.c_ushort), ("MaximumLength", ctypes.c_ushort), ("Buffer", ctypes.c_void_p)]

    handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != 259:  # STILL_ACTIVE
            return None
        buffer = ctypes.create_string_buffer(1 << 16)
        size = wintypes.ULONG()
        if ntdll.NtQueryInformationProcess(handle, 60, buffer, len(buffer), ctypes.byref(size)) != 0:
            raise OSError("NtQueryInformationProcess failed")
        text = UnicodeString.from_buffer(buffer)
        return ctypes.wstring_at(text.Buffer, text.Length // 2).strip() or None
    finally:
        kernel32.CloseHandle(handle)


def _terminate(pid, force):
    if os.name == "nt":
        os.kill(pid, signal.SIGTERM)  # TerminateProcess
    else:
        os.kill(pid, signal.SIGKILL if force else signal.SIGTERM)


def stop_stale_qemu(directory, *, cmdline=command_line, terminate=_terminate, sleep=time.sleep, wait_s=10.0):
    """Stops a QEMU left running on this phone by a Connect that died without
    stopping it (killed, crashed, its console closed): it would keep the
    computer's memory and cores, and the disk's write lock. Only a process
    whose command line is QEMU's with this directory's pidfile is stopped;
    anything else is left alone. True if one was stopped. Call it with the
    directory's lock held (DirectoryLock), so no live Connect owns it."""
    pidfile = Path(directory) / PIDFILE
    try:
        pid = int(pidfile.read_text().strip())
    except (OSError, ValueError):
        return False

    def ours():
        line = cmdline(pid)
        return bool(line) and "qemu-system-aarch64" in line and str(pidfile) in line

    if pid <= 0 or pid == os.getpid() or not ours():
        pidfile.unlink(missing_ok=True)
        return False
    try:
        terminate(pid, False)  # QEMU closes its disks cleanly on SIGTERM
    except OSError:
        pass
    steps = max(1, int(wait_s / 0.2))
    for _ in range(steps):
        sleep(0.2)
        if not ours():
            break
    else:
        try:
            terminate(pid, True)
        except OSError:
            pass
        for _ in range(steps):
            sleep(0.2)
            if not ours():
                break
    pidfile.unlink(missing_ok=True)
    return True


_JOB = None


def end_with_connect(pid):
    """Windows: puts process `pid` in a Job Object that kills it when Connect
    ends, however it ends (the job's last handle closes with the process).
    False where it is not possible; the pidfile still catches a QEMU left
    running at the next start."""
    global _JOB
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class Io(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                                             "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class Extended(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", Io), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        if _JOB is None:
            job = kernel32.CreateJobObjectW(None, None)
            if not job:
                return False
            info = Extended()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            # 9 = JobObjectExtendedLimitInformation
            if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
                kernel32.CloseHandle(job)
                return False
            _JOB = job
        process = kernel32.OpenProcess(0x0100 | 0x0001, False, pid)  # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        if not process:
            return False
        try:
            return bool(kernel32.AssignProcessToJobObject(_JOB, process))
        finally:
            kernel32.CloseHandle(process)
    except (OSError, AttributeError, ImportError, ValueError):
        return False


async def exit_with_parent(qemu):
    """`-run-with exit-with-parent=on` where this QEMU has it (QEMU 9.1 and
    later on Linux, also macOS builds that list it): QEMU ends when Connect
    ends, however Connect ends. Nothing where QEMU does not list it."""
    if os.name == "nt":
        return []
    try:
        # QEMU exits with status 1 after printing a `help` (11.1 does).
        text = await output(qemu, "-run-with", "help")
    except OSError:
        return []
    return ["-run-with", "exit-with-parent=on"] if re.search(r"^\s*exit-with-parent=", text, re.M) else []


ONCE_S = 120
"""How long the one-time address opened in the browser stays valid."""


def key_matches(header, token):
    """`Authorization: Bearer <token>`, compared in constant time as bytes:
    a header with non-ASCII characters is a wrong key, never an error."""
    if not token:
        return False
    return secrets.compare_digest((header or "").encode("utf-8", "surrogateescape"), ("Bearer " + token).encode())


SYNC_TIMEOUT_S = 5
"""How long the guest's `sync` may take before the machine stops anyway."""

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


# The display's rotation (ADR 0081 and its amendment for Connect): the
# page's own command, web/node/rotation-watch.mjs's ROTATION_LOG, character for
# character (relay/py/tests/test_machine.py reads that file and compares).
# It turns WindowManager's orientation log to text, prints the current
# rotation once (`rotation <n>`), then follows the log's lines for display 0.
ROTATION_LOG = ("for p in $(pidof logcat); do grep -q 'rotation changed to' /proc/$p/cmdline 2>/dev/null && kill $p; done; "
                "cmd window logging enable-text WM_DEBUG_ORIENTATION >/dev/null; "
                "t=$(date +'%m-%d %H:%M:%S.000'); "
                "dumpsys window displays | grep -o 'mRotation=[0-3]' | head -n 1 | sed 's/mRotation=/rotation /'; "
                "exec logcat -v raw -T \"$t\" -s WindowManager:V -e 'Display id=0 rotation changed to'")
ROTATION_RETRY_S = 5
"""Between two tries of the rotation's stream (Android not booted yet, or
adbd restarted)."""


def rotation_line(line):
    """The rotation (0..3) in a line of ROTATION_LOG's output, or None
    (web/app/rotation.mjs's parseRotationLine)."""
    m = (re.fullmatch(r"rotation ([0-3])\s*", line)
         or re.search(r"\bDisplay id=0 rotation changed to ([0-3]) from [0-3]\b", line))
    return int(m.group(1)) if m else None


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
        #: The display's rotation (Surface.ROTATION_*), followed by _follow_rotation.
        self.rotation = 0
        self.input_lock = asyncio.Lock()
        self.shutdown_task = None
        self.tracking = 0
        self.lock = None
        #: One-time addresses for the browser (open_url): name → expiry.
        self.once = {}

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

    def open_url(self):
        """The address Connect gives the browser: a one-time local address
        (/machine/open) that redirects to the phone's (`url`). A browser's
        command line can be read by the computer's other users; the key in
        `url` is not in it, and this address is worthless once used or after
        ONCE_S seconds."""
        now = time.monotonic()
        self.once = {k: t for k, t in self.once.items() if t > now}
        once = secrets.token_urlsafe(24)
        self.once[once] = now + ONCE_S
        return self.gateway.url + "/machine/open?once=" + once

    def _take_once(self, once):
        now = time.monotonic()
        for k, t in list(self.once.items()):
            if t <= now:
                del self.once[k]
        for k in list(self.once):
            if secrets.compare_digest(k.encode(), once.encode("utf-8", "replace")):
                del self.once[k]
                return True
        return False

    def start(self):
        if self.task and not self.task.done():
            return self.url
        self.stop_flag = threading.Event()
        self.shutdown_task = None
        self.token = secrets.token_urlsafe(32)
        self.password = secrets.token_urlsafe(8)[:8]  # RFB's VNC authentication takes eight bytes.
        self.status = "Preparing the local phone"
        self.progress = None
        self.backend = ""
        self.task = asyncio.create_task(self._run())
        return self.url

    def stop(self):
        self.stop_flag.set()
        self.token = ""
        self.once.clear()
        self.ws_port = 0
        if self.proc and self.proc.returncode is None and not self.shutdown_task:
            self.shutdown_task = asyncio.create_task(self._request_shutdown(self.proc))

    async def _request_shutdown(self, proc):
        # The guest's file systems written to disk first: `quit` is a hard
        # power-off for Android, and data still in its page cache would be
        # lost (or userdata left to be repaired at the next boot).
        network = self.network
        if network is not None and proc.returncode is None:
            try:
                await asyncio.wait_for(network.guest_shell("sync"), SYNC_TIMEOUT_S)
            except (ConnectionError, RuntimeError, OSError, ValueError, asyncio.TimeoutError):
                pass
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

    async def _launch(self, qemu, accel, ethernet, extra=()):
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
                "-device", "virtio-blk-device,drive=disk",
                "-pidfile", str(directory/PIDFILE), *extra]
        # Readable by this user only: the phone's log on a shared computer.
        with open(os.open(directory/"qemu.log", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as log:
            self.proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE, stderr=log, cwd=directory)
        end_with_connect(self.proc.pid)
        def failed():
            # What QEMU said before it ended, in plain words where we know it.
            log = (directory/"qemu.log").read_text(errors="replace")[-1000:] if (directory/"qemu.log").exists() else ""
            return RuntimeError(qemu_failure(log))
        try:
            greeting = await asyncio.wait_for(self.proc.stdout.readline(), 15)
            if not greeting or "QMP" not in json.loads(greeting):
                raise failed()
            await self._qmp("qmp_capabilities")
            await self._qmp("set_password", {"protocol": "vnc", "password": self.password})
            await self._qmp("cont")
        except (RuntimeError, ValueError, ConnectionError, asyncio.TimeoutError) as e:
            if self.proc.returncode is None:
                try:
                    await asyncio.wait_for(self.proc.wait(), 2)
                except asyncio.TimeoutError:
                    raise e from None
            raise failed() from e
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
            # Before the 1.7 GB download: an older QEMU could not run it.
            await check_qemu(qemu)
            await asyncio.to_thread(self.directory.mkdir, parents=True, exist_ok=True)
            lock = DirectoryLock(self.directory/LOCKFILE)
            if not await asyncio.to_thread(lock.acquire):
                raise RuntimeError("Another Vetro Connect is running this phone (" + str(self.directory) + ")")
            self.lock = lock
            await asyncio.to_thread(secure_storage, self.directory)
            await asyncio.to_thread(clean_staging, self.directory)
            if await asyncio.to_thread(stop_stale_qemu, self.directory):
                self.status = "Stopped the phone an earlier Vetro Connect left running"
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
                    if os.name != "nt":
                        new.chmod(0o600)  # the phone's data: this user only
                    try:
                        os.link(new, self.directory/"userdata.qcow2")
                    except FileExistsError:
                        pass
                finally:
                    new.unlink(missing_ok=True)
            # Any ARMv8.0 CPU will do, with or without the crypto extensions
            # (image fc198d7, ADR 0066): a Raspberry Pi 4 runs it under KVM.
            choices = accelerators(await command(qemu, "-accel", "help"))
            extra = await exit_with_parent(qemu)
            for accel in choices:
                if self.stop_flag.is_set():
                    return
                self.status = "Starting Android · " + accel.upper()
                self.network = MachineNetwork(self.gateway)
                port = await self.network.start(helper)
                try:
                    await self._launch(qemu, accel, port, extra)
                    break
                except (OSError, RuntimeError, asyncio.TimeoutError):
                    await self._cleanup()
                    if accel == choices[-1]:
                        raise
            wait = asyncio.create_task(self.proc.wait())
            failed = asyncio.create_task(self.network.failed.wait())
            rotation = asyncio.create_task(self._follow_rotation(self.network))
            try:
                await asyncio.wait([wait, failed], return_when=asyncio.FIRST_COMPLETED)
                if not self.stop_flag.is_set():
                    raise RuntimeError("Local machine or network helper exited; see " + str(self.directory/"qemu.log"))
            finally:
                failed.cancel()
                wait.cancel()
                rotation.cancel()
                await asyncio.gather(failed, wait, rotation, return_exceptions=True)
        except Exception as e:
            self.progress = None
            self.status = "Failed: " + (str(e) or type(e).__name__)
        finally:
            await self._cleanup()
            if self.lock is not None:
                self.lock.release()
                self.lock = None
            if self.stop_flag.is_set():
                self.status = "Stopped"

    async def _follow_rotation(self, network):
        """The display's rotation into self.rotation, on Connect's own adb
        connection (ADR 0081 amendment): once Android has booted, ROTATION_LOG
        until it ends, then again; never the page's adb lease."""
        self.rotation = 0
        if not getattr(network, "system_adb", False):
            # An older helper: no rotation (the viewer shows rotation 0), the phone runs.
            return

        def line(text):
            rotation = rotation_line(text)
            if rotation is not None:
                self.rotation = rotation

        while not self.stop_flag.is_set() and network is self.network:
            try:
                booted = []
                await network.guest_lines("getprop sys.boot_completed", booted.append)
                if booted[:1] == ["1"]:
                    await network.guest_lines(ROTATION_LOG, line)
            except (ConnectionError, OSError, RuntimeError, ValueError, asyncio.TimeoutError):
                pass
            await asyncio.sleep(ROTATION_RETRY_S)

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
                or not self.token or not secrets.compare_digest(key.encode("utf-8", "surrogateescape"), self.token.encode())):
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
                   "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://cdn.1vcian.me https://f-droid.org data: blob:; frame-src 'self'; connect-src 'self' ws://127.0.0.1:* https://cdn.1vcian.me https://apk.1vcian.me https://vetro-fdroid-apk.medrihanlucian.workers.dev; frame-ancestors 'self'; base-uri 'none'"}
        if req.headers.get("host") != f"127.0.0.1:{self.gateway.port}":
            return Response(403, headers)
        # The site (an allowed origin, `--origin`) drives this machine too: it
        # loads the workspace from here and calls the same endpoints with the
        # key Connect put in the address it opened (`#local=`).
        origin = req.headers.get("origin")
        trusted = origin is not None and (origin == self.gateway.url or origin in self.gateway.cfg.origins)
        same_site = trusted or (origin is None and req.headers.get("sec-fetch-site") == "same-origin")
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
            if req.method != "POST" or not trusted or not key_matches(req.headers.get("authorization"), self.token):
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
            if not same_site or not key_matches(req.headers.get("authorization"), self.token):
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
        if req.path == "/machine/open":
            # The one-time address of open_url: on to the phone's address.
            if not self.token or not self._take_once(req.param("once") or ""):
                return Response(410, {**headers, "content-type": "text/plain; charset=utf-8"},
                                b"This address has already been used or has expired. Use Open Vetro in Vetro Connect.")
            return Response(303, {**headers, "location": self.url})
        if req.path in ("/machine/status", "/machine/events"):
            # The answer holds the display's password: only the site or
            # Connect's own pages (a same-origin GET carries no Origin, but
            # the browser's Sec-Fetch-Site), with the key.
            if not same_site or not key_matches(req.headers.get("authorization"), self.token):
                return Response(403, headers)
            if req.path.endswith("/events"):
                events = list(self.network.events) if self.network else []
                return Response(200, {**headers, "content-type": "application/json"}, json.dumps(events).encode())
            payload = {"status": self.status_text, "backend": self.backend, "version": VERSION,
                       "internet": self.gateway.cfg.enabled, "port": self.ws_port,
                       "rotation": self.rotation if self.ws_port else 0,
                       "password": self.password if self.ws_port else ""}
            return Response(200, {**headers, "content-type": "application/json"}, json.dumps(payload).encode())
        shared = {
            "app/": "app/index.html", "app/app.css": "app/app.css", "app/analysis.mjs": "app/analysis.mjs",
            "app/sample-traffic.mjs": "app/sample-traffic.mjs", "app/sample-traffic.json": "app/sample-traffic.json", "app/files.mjs": "app/files.mjs", "app/sqlite.mjs": "app/sqlite.mjs",
            "app/isolation.js": "app/isolation.js", "app/start.mjs": "app/start.mjs", "app/coi-serviceworker.js": "app/coi-serviceworker.js",
            "app/catalog.mjs": "app/catalog.mjs", "node/catalog.mjs": "node/catalog.mjs",
            "app/fdroid.mjs": "app/fdroid.mjs", "node/fdroid.mjs": "node/fdroid.mjs",
            "app/wheel.mjs": "app/wheel.mjs", "app/local-key.mjs": "app/local-key.mjs", "app/rotation.mjs": "app/rotation.mjs",
            "node/apk.mjs": "node/apk.mjs",
            "app/icons/wordmark.png": "app/icons/wordmark.png",
            **{"app/icons/icon-%d.png" % n: "app/icons/icon-%d.png" % n for n in (32, 64, 180, 192)},
        }
        asset = req.path.removeprefix("/machine/")
        if asset in shared:
            web = VIEWER.parent / "web" if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[3] / "web"
            path = web / shared[asset]
            mime = {".html": "text/html", ".css": "text/css", ".png": "image/png", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json"}[path.suffix]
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
