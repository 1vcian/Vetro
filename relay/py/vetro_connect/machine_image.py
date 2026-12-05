"""Prepare the published Vetro AOSP image for the local machine."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import sys
import time
from threading import Event
import http.client
import urllib.error
import urllib.request

from . import tls

VERSION = "android-15.0.0_r36-BP1A.250505.005.D1-fc198d7"
BASE = "https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp/" + VERSION
MANIFEST_HASH = "8a76344de2359b30762dddefa5e247228e274a7b5566afa0d4a2bd5c30a0876f"
LAYOUT_HASH = "b2e7221d1c23ec37e67c379b6990bcc82036f849603d77c9b262ce105b70f35f"


def storage() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library/Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share"))
    return base / "Vetro" / VERSION


def on_path(binary: str) -> "str | None":
    """`binary` in the PATH's folders, never in the current directory:
    Windows' own search (and shutil.which there) looks in the current
    directory first, so a packaged Connect started from Downloads would run a
    `qemu-img.exe` planted next to it. Relative PATH entries (".", "") are
    the current directory too, and are skipped."""
    try:
        here = os.path.normcase(os.path.realpath(os.getcwd()))
    except OSError:
        here = None
    for folder in os.environ.get("PATH", "").split(os.pathsep):
        folder = folder.strip().strip('"')
        if not folder or not os.path.isabs(folder):
            continue
        if here is not None and os.path.normcase(os.path.realpath(folder)) == here:
            continue
        candidate = os.path.join(folder, binary)
        if os.path.isfile(candidate) and (os.name == "nt" or os.access(candidate, os.X_OK)):
            return candidate
    return None


def executable(name: str) -> str:
    binary = name + (".exe" if os.name == "nt" else "")
    if name == "vetro-connect-host" and getattr(sys, "frozen", False):
        bundled = Path(sys._MEIPASS) / binary
        if not bundled.is_file():
            raise FileNotFoundError("Vetro Connect's bundled machine helper is missing")
        return str(bundled)
    found = on_path(binary)
    if found:
        return found
    for folder in (Path(__file__).parent, Path(getattr(sys, "_MEIPASS", Path(__file__).parent)),
                   Path(__file__).resolve().parents[3] / "target/release", Path("/opt/homebrew/bin"),
                   Path("/usr/local/bin"), Path("/usr/bin"), Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "qemu"):
        candidate = folder / binary
        if candidate.is_file():
            return str(candidate)
    raise FileNotFoundError(f"{name} is required. Install QEMU or build vetro-connect-host when running from source.")


#: Files with the phone's data or about it: this user only.
PRIVATE_FILES = ("userdata.qcow2", "qemu.log", "qemu.pid", "connect.lock")


def secure_storage(directory: Path) -> None:
    """The phone's directory readable by this user only (0700, its files
    0600), also for an install made by an earlier Connect (0755, 0644): on a
    shared computer other users must not read the phone's data. The folder
    above it too when it is Connect's own ("Vetro"), which holds the older
    versions' phones. Nothing to do on Windows (the per-user AppData)."""
    if os.name == "nt":
        return
    directory = Path(directory)
    folders = [directory] + ([directory.parent] if directory.parent.name == "Vetro" else [])
    for folder in folders:
        try:
            if not folder.is_symlink() and folder.is_dir() and stat.S_IMODE(folder.stat().st_mode) != 0o700:
                folder.chmod(0o700)
        except OSError:
            pass
    for name in PRIVATE_FILES:
        path = directory / name
        try:
            if not path.is_symlink() and path.is_file() and stat.S_IMODE(path.stat().st_mode) & 0o077:
                path.chmod(0o600)
        except OSError:
            pass


#: Staging left by `prepare` of an older Connect (tempfile's "tmp…") and by
#: the writable disk's creation ("new-….qcow2") when Connect stopped halfway.
#: Today's `prepare` keeps its work in DOWNLOAD, which a later start resumes.
_STAGING = re.compile(r"tmp[a-z0-9_]{8}|new-[0-9a-f]{16}\.qcow2")
STALE_S = 6 * 60 * 60


def clean_staging(directory: Path, *, now: "float | None" = None, older_than: float = STALE_S) -> list:
    """Removes what a crash during `prepare` left in the phone's directory
    (each up to gigabytes), once older than `older_than` seconds, so that a
    Connect preparing it right now is not disturbed. Only names of ours, only
    inside this directory, never through a link. The names removed."""
    now = time.time() if now is None else now
    removed = []
    try:
        entries = list(Path(directory).iterdir())
    except OSError:
        return removed
    for entry in entries:
        if not _STAGING.fullmatch(entry.name):
            continue
        try:
            info = entry.lstat()
            if stat.S_ISLNK(info.st_mode) or now - info.st_mtime < older_than:
                continue
            if stat.S_ISDIR(info.st_mode):
                shutil.rmtree(entry)
            else:
                entry.unlink()
            removed.append(entry.name)
        except OSError:
            pass
    return removed


def disk_usage(path: Path) -> int:
    """Bytes a folder takes on disk (its sparse files counted as stored)."""
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                info = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            blocks = getattr(info, "st_blocks", None)
            total += blocks * 512 if blocks is not None else info.st_size
    return total


def old_versions(directory: Path) -> list:
    """The phones of earlier image versions next to this one, as (folder,
    bytes): each one is a whole other phone (its own userdata.qcow2), left
    where it is (never deleted for the user). Only in Connect's own folder
    ("Vetro"), not in a folder given with --machine-dir."""
    directory = Path(directory)
    if directory.parent.name != "Vetro":
        return []
    found = []
    try:
        entries = sorted(directory.parent.iterdir())
    except OSError:
        return []
    for entry in entries:
        if entry.name != directory.name and entry.name.startswith("android-") and entry.is_dir() and not entry.is_symlink():
            found.append((entry, disk_usage(entry)))
    return found


def check_stop(stop: Event) -> None:
    if stop.is_set():
        raise InterruptedError("Local machine stopped")


DOWNLOAD = "download"
"""The image's download and the disk being built from it, kept between
starts until the base is complete (`prepare` resumes it)."""
ATTEMPTS = 6
"""Tries per file before the download stops; each one resumes where the
last one ended."""
RETRY_S = (2, 5, 10, 20, 30)
SPACE_MARGIN = 1 << 30
"""Room asked for beyond the image and its disk: the phone's own data."""


def _sha256_of(path: Path, h=None):
    h = h or hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h


def fetch(path: Path, remote: str, digest: str, stop: Event, progress=None, *, sleep=time.sleep) -> None:
    """Downloads `remote` to `path` and checks its digest; `progress(n)` after
    each chunk of n bytes (also for the bytes already there). Resumable: the
    bytes arrive in `path`.part, kept when the connection breaks or Connect
    stops; the next try (up to ATTEMPTS, then the next start) asks the server
    for the rest (an HTTP range) and starts again from zero only if it
    refuses. A complete `path` with the right digest is not fetched again."""
    if path.is_file():
        if _sha256_of(path).hexdigest() == digest:
            if progress:
                progress(path.stat().st_size)
            return
        path.unlink()
    part = path.with_name(path.name + ".part")
    h = hashlib.sha256()
    have = 0
    if part.is_file():
        _sha256_of(part, h)
        have = part.stat().st_size
        if progress and have:
            progress(have)
    for attempt in range(ATTEMPTS):
        check_stop(stop)
        headers = {"User-Agent": "VetroConnect (+https://github.com/1vcian/Vetro)"}
        if have:
            headers["Range"] = "bytes=%d-" % have
        request = urllib.request.Request(BASE + "/" + remote, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=30, context=tls.context()) as src:
                if have and src.status != 206:
                    # The server sent the whole file: start again from zero.
                    if progress:
                        progress(-have)
                    h, have = hashlib.sha256(), 0
                with part.open("ab" if have else "wb") as dest:
                    while chunk := src.read(1 << 20):
                        check_stop(stop)
                        h.update(chunk)
                        dest.write(chunk)
                        have += len(chunk)
                        if progress:
                            progress(len(chunk))
                    if src.length:
                        # The connection ended before the answer's length.
                        raise http.client.IncompleteRead(b"", src.length)
            break
        except InterruptedError:
            raise
        except urllib.error.HTTPError as e:
            if e.code == 416 and have:
                break  # nothing left to send: the part is whole
            if e.code < 500 or attempt == ATTEMPTS - 1:
                raise RuntimeError("The image download failed: HTTP %d for %s" % (e.code, remote)) from e
        except (OSError, http.client.HTTPException) as e:
            if attempt == ATTEMPTS - 1:
                raise RuntimeError("The image download failed (%s); start the phone again to resume it" % (e,)) from e
        sleep(RETRY_S[min(attempt, len(RETRY_S) - 1)])
    if h.hexdigest() != digest:
        part.unlink()
        raise ValueError(f"Image checksum mismatch for {remote}")
    os.replace(part, path)


def disk_data_bytes(layout: dict) -> int:
    """The bytes of the phone's disk that hold data once it is built (the
    rest of its 15.1 GiB is holes in a sparse file)."""
    return sum(size for _, size, index, offset in layout["extents"] if index >= 0 or (index == -2 and offset != 0))


def check_space(folder: Path, need: int, free=None) -> None:
    """Raises with a plain message when `folder`'s disk has less than `need`
    bytes free."""
    free = shutil.disk_usage(folder).free if free is None else free
    if free < need:
        raise RuntimeError("Not enough free space for the phone: %.1f GB free in %s, %.1f GB needed (the image "
                           "download, the phone's disk built from it, and 1 GB for the phone's own data). Free some "
                           "space and start the phone again." % (free / 1e9, folder, need / 1e9))


def assemble_disk(directory: Path, layout: dict, stop: Event) -> None:
    with (directory / "disk.img").open("wb") as disk:
        disk.truncate(layout["size"])
        for at, size, index, offset in layout["extents"]:
            check_stop(stop)
            if index == -1 or (index == -2 and offset == 0):
                continue
            disk.seek(at)
            if index == -2:
                word = struct.pack("<I", offset)
                while size:
                    check_stop(stop)
                    count = min(size, 1 << 20)
                    disk.write((word * ((count + 3) // 4))[:count])
                    size -= count
                continue
            with (directory / Path(layout["files"][index]["path"]).name).open("rb") as src:
                src.seek(offset)
                while size:
                    check_stop(stop)
                    chunk = src.read(min(size, 1 << 20))
                    if not chunk:
                        raise ValueError("Truncated disk extent")
                    disk.write(chunk)
                    size -= len(chunk)


def prepare(directory: Path, helper: str, stop: Event, status, progress=None) -> None:
    """Expose a complete, verified base atomically. Never overwrite the writable disk.
    `status(text)` at each step; `progress(done, total)` in bytes while the
    image downloads (the sizes come from the manifest). The work is kept in
    DOWNLOAD until the base is complete, so a broken download or a stop
    resumes at the next start; the computer's free space is checked first."""
    base = directory / "base"
    wanted = {"boot.img", "init_boot.img", "vendor_boot.img", "userdata.img", "super.img"}
    if base.is_dir():
        # Downloads a stop right after the rename left in the base.
        for name in [*wanted, "disk-head.bin"]:
            (base / name).unlink(missing_ok=True)
        return
    directory.mkdir(parents=True, exist_ok=True)
    stage = directory / DOWNLOAD
    stage.mkdir(exist_ok=True)
    status("Downloading the Vetro Android image")
    fetch(stage / "manifest.json", "manifest.json", MANIFEST_HASH, stop)
    fetch(stage / "disk.json", "web/disk.json", LAYOUT_HASH, stop)
    manifest = json.loads((stage / "manifest.json").read_bytes())
    layout = json.loads((stage / "disk.json").read_bytes())
    files = [f for f in manifest["files"] if f["path"] in wanted]
    head = next(f for f in layout["files"] if f["path"] == "disk-head.bin")
    downloads = [(f["path"], f["sha256"]) for f in files] + [("web/disk-head.bin", head["sha256"])]
    sizes = {f["path"]: f.get("size", 0) for f in files}
    sizes["web/disk-head.bin"] = head.get("size", 0)
    total = sum(sizes.values())

    def present(name):
        local = stage / Path(name).name
        part = local.with_name(local.name + ".part")
        return local.stat().st_size if local.is_file() else part.stat().st_size if part.is_file() else 0
    remaining = sum(max(0, sizes[name] - present(name)) for name, _ in downloads)
    check_space(stage, remaining + disk_data_bytes(layout) + SPACE_MARGIN)
    done = 0

    def advance(n: int) -> None:
        nonlocal done
        done += n
        if progress:
            progress(done, max(total, done))
    for name, digest in downloads:
        fetch(stage / Path(name).name, name, digest, stop, advance)
    status("Preparing Android storage")
    assemble_disk(stage, layout, stop)
    subprocess.run([helper, "boot", str(stage)], check=True, timeout=90)
    check_stop(stop)
    try:
        stage.rename(base)
    except OSError:
        if not base.is_dir():
            raise
        return
    for name, _ in downloads:
        (base / Path(name).name).unlink(missing_ok=True)
