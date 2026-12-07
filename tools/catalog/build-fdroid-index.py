#!/usr/bin/env python3
"""Build a compact client-side F-Droid catalog JSON for Vetro.

Downloads F-Droid's official index-v2.json (or reads a local copy), keeps only
apps with an arm64-v8a or ABI-independent APK targeting Android <= 15 (API 35),
and writes a compact JSON index suitable for R2 / static hosting (~400 KB gzip)
so browsing and searching use zero Cloudflare Worker requests.

Usage:
  python3 tools/catalog/build-fdroid-index.py \
      [--input path/to/index-v2.json] \
      [--out target/fdroid/fdroid-index.json]
"""
import argparse
import gzip
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

INDEX_V2_URL = "https://f-droid.org/repo/index-v2.json"
TARGET_SDK_MAX = 35  # Android 15
COMPAT_ABIS = {"arm64-v8a"}

# Hardware features absent from Vetro's slim virt machine (ADR 0043).
# Apps requiring these (e.g. camera apps) can loop or stall when opened.
UNSUPPORTED_FEATURE_PREFIXES = (
    "android.hardware.camera",
    "android.hardware.bluetooth",
    "android.hardware.telephony",
    "android.hardware.nfc",
    "android.hardware.usb.host",
    "android.hardware.usb.accessory",
    "android.hardware.fingerprint",
    "android.hardware.biometrics",
    "android.hardware.sensor.heartrate",
)

UNSUPPORTED_PERMISSIONS = {
    "android.permission.CAMERA",
    "android.permission.FOREGROUND_SERVICE_CAMERA",
    "android.permission.CALL_PHONE",
    "android.permission.SEND_SMS",
    "android.permission.RECEIVE_SMS",
    "android.permission.NFC",
}

UNSUPPORTED_CATEGORIES = {"Phone & SMS"}


def is_unsupported_version(mf):
    for feat in mf.get("features") or ():
        name = feat.get("name") if isinstance(feat, dict) else feat
        if isinstance(name, str) and name.startswith(UNSUPPORTED_FEATURE_PREFIXES):
            return True
    for perm in mf.get("usesPermission") or ():
        name = perm.get("name") if isinstance(perm, dict) else perm
        if name in UNSUPPORTED_PERMISSIONS:
            return True
    return False


def pick_en(val):
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, dict):
        for k in ("en-US", "en", "en-GB"):
            if k in val and isinstance(val[k], str) and val[k].strip():
                return val[k].strip()
        for v in val.values():
            if isinstance(v, str) and v.strip():
                return v.strip()
    return ""


def pick_icon(meta):
    icon = meta.get("icon")
    if isinstance(icon, dict):
        for k in ("en-US", "en", "en-GB"):
            v = icon.get(k)
            if isinstance(v, dict) and isinstance(v.get("name"), str):
                return v["name"].lstrip("/")
        for v in icon.values():
            if isinstance(v, dict) and isinstance(v.get("name"), str):
                return v["name"].lstrip("/")
    return ""


def pick_screenshots(meta):
    ss = meta.get("screenshots")
    if not isinstance(ss, dict):
        return []
    for kind in ("phone", "sevenInch", "tenInch"):
        by_loc = ss.get(kind)
        if not isinstance(by_loc, dict):
            continue
        for k in ("en-US", "en", "en-GB", *by_loc.keys()):
            items = by_loc.get(k)
            if isinstance(items, list) and items:
                out = []
                for it in items[:3]:
                    if isinstance(it, dict) and isinstance(it.get("name"), str):
                        out.append(it["name"].lstrip("/"))
                if out:
                    return out
    return []


def pick_best_version(versions):
    best = None
    best_key = (-1, -1)
    for ver in (versions or {}).values():
        if not isinstance(ver, dict):
            continue
        f = ver.get("file") or {}
        name = f.get("name") or ""
        sha = f.get("sha256") or ""
        size = f.get("size") or 0
        if not name.endswith(".apk") or len(sha) != 64 or size <= 0:
            continue
        mf = ver.get("manifest") or {}
        uses = mf.get("usesSdk") or {}
        min_sdk = uses.get("minSdkVersion") or 1
        max_sdk = uses.get("maxSdkVersion")
        if min_sdk > TARGET_SDK_MAX:
            continue
        if max_sdk is not None and max_sdk < TARGET_SDK_MAX:
            continue
        abis = mf.get("nativecode") or []
        if abis and not (set(abis) & COMPAT_ABIS):
            continue
        if is_unsupported_version(mf):
            continue
        vc = mf.get("versionCode") or 0
        # Prefer arm64-v8a specific or universal, highest versionCode.
        abi_score = 2 if (abis and "arm64-v8a" in abis) else 1
        key = (vc, abi_score)
        if key > best_key:
            best_key = key
            best = {
                "v": str(mf.get("versionName") or vc),
                "vc": int(vc),
                "a": name.lstrip("/"),
                "sz": int(size),
                "h": sha.lower(),
            }
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", help="Local index-v2.json path (skips download)")
    ap.add_argument("--out", default="target/fdroid/fdroid-index.json")
    ap.add_argument("--cache", default="target/fdroid/index-v2.json")
    args = ap.parse_args()

    src = args.input
    if not src:
        os.makedirs(os.path.dirname(args.cache) or ".", exist_ok=True)
        if not os.path.exists(args.cache):
            print(f"Downloading {INDEX_V2_URL} ...", file=sys.stderr)
            req = urllib.request.Request(INDEX_V2_URL, headers={"User-Agent": "Vetro-Catalog/0.2"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(args.cache + ".tmp", "wb") as fh:
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    fh.write(chunk)
            os.replace(args.cache + ".tmp", args.cache)
        src = args.cache

    print(f"Parsing {src} ...", file=sys.stderr)
    with open(src, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    pkgs = data.get("packages") or {}
    apps = []
    cat_counts = {}
    for pkg_id, entry in pkgs.items():
        if not isinstance(entry, dict):
            continue
        meta = entry.get("metadata") or {}
        if meta.get("antiFeatures") and "KnownVuln" in meta.get("antiFeatures", {}):
            continue
        cats = [c for c in (meta.get("categories") or []) if isinstance(c, str)]
        if set(cats) & UNSUPPORTED_CATEGORIES:
            continue
        best = pick_best_version(entry.get("versions"))
        if not best:
            continue
        name = pick_en(meta.get("name")) or pkg_id
        summary = pick_en(meta.get("summary"))
        for c in cats:
            cat_counts[c] = cat_counts.get(c, 0) + 1
        rec = {
            "id": pkg_id,
            "n": name,
            "s": summary[:160],
            "c": cats[:3],
            "l": str(meta.get("license") or "Unknown"),
            "u": int(meta.get("lastUpdated") or 0),
            **best,
        }
        icon = pick_icon(meta)
        if icon:
            rec["i"] = icon
        shots = pick_screenshots(meta)
        if shots:
            rec["ss"] = shots[:2]
        src_url = meta.get("sourceCode") or meta.get("webSite") or ""
        if isinstance(src_url, str) and src_url.startswith(("https://", "http://")):
            rec["src"] = src_url
        apps.append(rec)

    apps.sort(key=lambda a: (-a["u"], a["n"].lower()))
    out_obj = {
        "format": 1,
        "source": "https://f-droid.org/repo",
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "categories": [k for k, _ in sorted(cat_counts.items(), key=lambda kv: -kv[1])],
        "apps": apps,
    }
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    raw = json.dumps(out_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(args.out, "wb") as fh:
        fh.write(raw)
    gz = gzip.compress(raw, compresslevel=9)
    with open(args.out + ".gz", "wb") as fh:
        fh.write(gz)
    print(f"Wrote {args.out}: {len(apps)} apps, {len(raw)/1024:.0f} KiB raw, {len(gz)/1024:.0f} KiB gzip", file=sys.stderr)


if __name__ == "__main__":
    main()
