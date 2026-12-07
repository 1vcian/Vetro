#!/usr/bin/env python3
"""Local dev server to test Vetro /app/ + live F-Droid catalog & 1-click installs.

Serves:
  /                     -> web/ (so /app/ is at http://127.0.0.1:PORT/app/)
  /wasm/<file>.wasm     -> target/wasm32-unknown-unknown/release/<file>.wasm
  /fdroid/fdroid-index.json -> target/fdroid/fdroid-index.json (gzipped if accepted)
  /fdroid/apk/<file>.apk    -> streams https://f-droid.org/repo/<file>.apk with CORS/CORP
  /fdroid/repo/<path>       -> streams https://f-droid.org/repo/<path> (icons/screenshots)

Usage:
  python3 tools/catalog/fdroid-dev-server.py [--port 8080]
"""
import argparse
import http.server
import mimetypes
import os
import re
import socketserver
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / "web"
WASM_DIR = ROOT / "target/wasm32-unknown-unknown/release"
FDROID_INDEX = ROOT / "target/fdroid/fdroid-index.json"
FDROID_INDEX_GZ = ROOT / "target/fdroid/fdroid-index.json.gz"

APK_RE = re.compile(r"^/fdroid/apk/([A-Za-z0-9._-]+\.apk)$")
REPO_RE = re.compile(r"^/fdroid/repo/([A-Za-z0-9._/=+-]+\.(?:png|jpg|jpeg|webp))$")

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript; charset=utf-8", ".mjs")
mimetypes.add_type("text/javascript; charset=utf-8", ".js")


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[fdroid-dev] {self.command} {self.path} -> {args[1] if len(args) > 1 else ''}", flush=True)

    def _iso_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")

    def _serve_file(self, path: Path, content_type=None, gzip_path: Path = None):
        if not path.is_file():
            self.send_response(404)
            self._iso_headers()
            self.send_header("Content-Length", "9")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(b"not found")
            return
        use_gz = gzip_path and gzip_path.is_file() and "gzip" in self.headers.get("Accept-Encoding", "")
        target = gzip_path if use_gz else path
        data = target.read_bytes()
        ctype = content_type or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        self.send_response(200)
        self._iso_headers()
        self.send_header("Content-Type", ctype)
        if use_gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _proxy_fdroid(self, upstream_path: str, cache_secs: int = 86400):
        url = f"https://f-droid.org/repo/{upstream_path}"
        req = urllib.request.Request(url, method=self.command, headers={"User-Agent": "Vetro-Local-FDroid/0.2"})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                self.send_response(resp.status)
                self._iso_headers()
                self.send_header("Access-Control-Allow-Origin", "*")
                ctype = resp.headers.get("Content-Type") or "application/octet-stream"
                self.send_header("Content-Type", ctype)
                clen = resp.headers.get("Content-Length")
                if clen:
                    self.send_header("Content-Length", clen)
                self.send_header("Cache-Control", f"public, max-age={cache_secs}")
                self.end_headers()
                if self.command != "HEAD":
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
        except urllib.error.HTTPError as e:
            body = f"upstream {e.code}".encode()
            self.send_response(e.code)
            self._iso_headers()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except Exception as e:
            body = f"proxy error: {e}".encode()
            self.send_response(502)
            self._iso_headers()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if path == "/fdroid/fdroid-index.json":
            return self._serve_file(FDROID_INDEX, "application/json; charset=utf-8", FDROID_INDEX_GZ)
        m = APK_RE.match(path)
        if m:
            return self._proxy_fdroid(m.group(1), cache_secs=86400)
        m = REPO_RE.match(path)
        if m and ".." not in m.group(1):
            return self._proxy_fdroid(m.group(1), cache_secs=604800)
        if path.startswith("/wasm/"):
            name = os.path.basename(path)
            return self._serve_file(WASM_DIR / name, "application/wasm")
        rel = path.lstrip("/")
        target = (WEB / rel).resolve()
        if not str(target).startswith(str(WEB.resolve())):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if target.is_dir():
            target = target / "index.html"
        return self._serve_file(target)


class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    srv = ThreadingServer((args.host, args.port), Handler)
    print(f"Serving Vetro + F-Droid dev proxy at http://{args.host}:{args.port}/app/", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
