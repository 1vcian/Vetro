"""Prepare the published Vetro AOSP image for the local machine."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from threading import Event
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


def executable(name: str) -> str:
    binary = name + (".exe" if os.name == "nt" else "")
    if name == "vetro-connect-host" and getattr(sys, "frozen", False):
        bundled = Path(sys._MEIPASS) / binary
        if not bundled.is_file():
            raise FileNotFoundError("Vetro Connect's bundled machine helper is missing")
        return str(bundled)
    found = shutil.which(binary)
    if found:
        return found
    for folder in (Path(__file__).parent, Path(getattr(sys, "_MEIPASS", Path(__file__).parent)),
                   Path(__file__).resolve().parents[3] / "target/release", Path("/opt/homebrew/bin"),
                   Path("/usr/local/bin"), Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "qemu"):
        candidate = folder / binary
        if candidate.is_file():
            return str(candidate)
    raise FileNotFoundError(f"{name} is required. Install QEMU or build vetro-connect-host when running from source.")


def check_stop(stop: Event) -> None:
    if stop.is_set():
        raise InterruptedError("Local machine stopped")


def fetch(path: Path, remote: str, digest: str, stop: Event, progress=None) -> None:
    """Downloads `remote` to `path` and checks its digest; `progress(n)` after
    each chunk of n bytes."""
    h = hashlib.sha256()
    request = urllib.request.Request(BASE + "/" + remote, headers={"User-Agent": "VetroConnect (+https://github.com/1vcian/Vetro)"})
    with urllib.request.urlopen(request, timeout=30, context=tls.context()) as src, path.open("wb") as dest:
        while chunk := src.read(1 << 20):
            check_stop(stop)
            h.update(chunk)
            dest.write(chunk)
            if progress:
                progress(len(chunk))
    if h.hexdigest() != digest:
        raise ValueError(f"Image checksum mismatch for {remote}")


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
    image downloads (the sizes come from the manifest)."""
    base = directory / "base"
    if base.is_dir():
        return
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp) / "base"
        stage.mkdir()
        status("Downloading the Vetro Android image")
        fetch(stage / "manifest.json", "manifest.json", MANIFEST_HASH, stop)
        fetch(stage / "disk.json", "web/disk.json", LAYOUT_HASH, stop)
        manifest = json.loads((stage / "manifest.json").read_bytes())
        layout = json.loads((stage / "disk.json").read_bytes())
        wanted = {"boot.img", "init_boot.img", "vendor_boot.img", "userdata.img", "super.img"}
        files = [f for f in manifest["files"] if f["path"] in wanted]
        head = next(f for f in layout["files"] if f["path"] == "disk-head.bin")
        downloads = [(f["path"], f["sha256"]) for f in files] + [("web/disk-head.bin", head["sha256"])]
        total = sum(f.get("size", 0) for f in files) + head.get("size", 0)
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
        for name, _ in downloads:
            (stage / Path(name).name).unlink()
        check_stop(stop)
        try:
            stage.rename(base)
        except OSError:
            if not base.is_dir():
                raise
