"""TLS verification for Connect's own HTTPS downloads (catalog, Android image).

The python.org builds for macOS, and programs packaged from them, look for CA
certificates under their own framework directory, which is empty unless the
user ran "Install Certificates". Every request would then fail with
CERTIFICATE_VERIFY_FAILED. Verification is never turned off: when Python's
default store is empty, the operating system's CA bundle is loaded instead.
Windows needs nothing, because Python reads the system certificate store.
"""
from __future__ import annotations

import os
import ssl
from typing import Iterable, Optional

# macOS (kept up to date by system updates), Debian/Ubuntu/Alpine,
# Fedora/RHEL, openSUSE.
SYSTEM_BUNDLES = (
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
)

_context: Optional[ssl.SSLContext] = None


def _has_default_store(ctx: ssl.SSLContext) -> bool:
    if ctx.cert_store_stats()["x509_ca"]:
        return True
    # A hashed directory is read lazily, so it does not show in the stats.
    paths = ssl.get_default_verify_paths()
    return any(p and os.path.isdir(p) and os.listdir(p) for p in (paths.capath, os.environ.get(paths.openssl_capath_env)))


def make_context(bundles: Iterable[str] = SYSTEM_BUNDLES) -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if _has_default_store(ctx):
        return ctx
    for bundle in bundles:
        if os.path.isfile(bundle):
            ctx.load_verify_locations(cafile=bundle)
            break
    return ctx


def context() -> ssl.SSLContext:
    """The shared client context: certificate and host name verification on."""
    global _context
    if _context is None:
        _context = make_context()
    return _context
