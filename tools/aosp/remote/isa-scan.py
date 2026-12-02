#!/usr/bin/env python3
"""On the build VM: lists the instructions beyond ARMv8.0-A + CRC32 in an
image's native code (ADR 0066).

    isa-scan.py <pack dir> <work dir> [--symbols <out/target/product/X/symbols>]

<pack dir> holds what tools/aosp/remote/pack.sh collects (super.img,
init_boot.img, vendor_boot.img, boot.img). Everything is extracted under
<work dir>: the partitions in super (erofs or ext4), the APEX payloads in
them, the arm64 libraries inside APKs and JARs, and the ramdisks of
init_boot and vendor_boot (first-stage /init, kernel modules). Every AArch64
ELF is disassembled with llvm-objdump restricted to ARMv8.0 + CRC32 + FP +
AdvSIMD: an instruction of any later or optional extension (AES, SHA, PMULL
64-bit, LSE, FP16, dot product, RCpc, PAuth's non-hint forms, SVE, MTE...)
comes out as <unknown>. Those words are decoded again with every feature on: a word that is unknown both ways is data in .text, not an
instruction. Each hit is attributed to its function (the unstripped copy in
--symbols when its build id matches, else the binary's own symbols).

Output: <work dir>/report.json (per file: counts per mnemonic and per
function) and a summary on stdout. Whether a hit is guarded by a HWCAP check
is not decided here: see ADR 0066 for how the remaining functions were
checked.
"""
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor

TREE = os.path.expanduser('~/' + os.environ.get('VETRO_AOSP_TREE', 'aosp'))
HOST = os.path.join(TREE, 'out/host/linux-x86/bin')
CLANG = os.path.join(TREE, 'prebuilts/clang/host/linux-x86/clang-r536225/bin')
OBJDUMP = os.path.join(CLANG, 'llvm-objdump')
SYMBOLIZER = os.path.join(CLANG, 'llvm-symbolizer')
READELF = os.path.join(CLANG, 'llvm-readelf')
BASE = ['--mcpu=generic', '--mattr=+v8a,+crc,+fp-armv8,+neon']

CRYPTO = re.compile(r'^(aes[a-z]*|sha1[a-z0-9]*|sha256[a-z0-9]*|pmull2?)$')
LSE = re.compile(r'^(ld(add|clr|eor|set|smax|smin|umax|umin)|st(add|clr|eor|set|smax|smin|umax|umin)|swp|casp?)(a|l|al)?[bh]?$')


def run(cmd, **kw):
    return subprocess.run(cmd, check=True, **kw)


def fs_type(img):
    with open(img, 'rb') as f:
        f.seek(1024)
        head = f.read(64)
    if struct.unpack_from('<I', head, 0)[0] == 0xE0F5E1E2:
        return 'erofs'
    if struct.unpack_from('<H', head, 56)[0] == 0xEF53:
        return 'ext4'
    return None


def extract_fs(img, dest):
    os.makedirs(dest, exist_ok=True)
    t = fs_type(img)
    if t == 'erofs':
        run([os.path.join(HOST, 'fsck.erofs'), '--extract=' + dest, '--overwrite', '--no-preserve', img],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif t == 'ext4':
        subprocess.run([os.path.join(HOST, 'debugfs_static'), '-R', 'rdump / ' + dest, img],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return t


def extract_cpio(blob, dest):
    os.makedirs(dest, exist_ok=True)
    with open(blob, 'rb') as f:
        magic = f.read(4)
    if magic in (b'\x02\x21\x4c\x18', b'\x04\x22\x4d\x18'):
        data = subprocess.run([os.path.join(HOST, 'lz4'), '-dc', blob], check=True, stdout=subprocess.PIPE).stdout
    elif magic[:2] == b'\x1f\x8b':
        data = subprocess.run(['gzip', '-dc', blob], check=True, stdout=subprocess.PIPE).stdout
    else:
        with open(blob, 'rb') as f:
            data = f.read()
    subprocess.run(['cpio', '-idm', '--quiet', '--no-absolute-filenames'], input=data, cwd=dest,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def extract_all(pack, work):
    root = os.path.join(work, 'fs')
    if os.path.isdir(root):
        return root
    tmp = os.path.join(work, 'tmp')
    os.makedirs(tmp, exist_ok=True)
    raw = os.path.join(tmp, 'super.raw')
    run([os.path.join(HOST, 'simg2img'), os.path.join(pack, 'super.img'), raw])
    parts = os.path.join(tmp, 'parts')
    os.makedirs(parts, exist_ok=True)
    run([os.path.join(HOST, 'lpunpack'), raw, parts], stdout=subprocess.DEVNULL)
    os.remove(raw)
    for p in sorted(os.listdir(parts)):
        img = os.path.join(parts, p)
        if os.path.getsize(img) == 0:
            continue
        name = re.sub(r'_[ab]\.img$', '', p).replace('.img', '')
        extract_fs(img, os.path.join(root, name))
        os.remove(img)
    for bi in ('init_boot', 'vendor_boot', 'boot'):
        src = os.path.join(pack, bi + '.img')
        if not os.path.exists(src):
            continue
        d = os.path.join(tmp, bi)
        run([os.path.join(HOST, 'unpack_bootimg'), '--boot_img', src, '--out', d], stdout=subprocess.DEVNULL)
        for f in sorted(os.listdir(d)):
            if f.startswith('ramdisk') or f.startswith('vendor_ramdisk'):
                extract_cpio(os.path.join(d, f), os.path.join(root, bi + '.' + f))
    # APEX payloads (an APEX is a zip with apex_payload.img), then the native
    # libraries inside APKs and JARs, in what was extracted so far.
    for dirpath, _, files in os.walk(root):
        for f in files:
            path = os.path.join(dirpath, f)
            if os.path.islink(path) or not (f.endswith('.apex') or f.endswith('.capex')):
                continue
            try:
                with zipfile.ZipFile(path) as z:
                    if f.endswith('.capex'):
                        z.extract('original_apex', tmp)
                        z = zipfile.ZipFile(os.path.join(tmp, 'original_apex'))
                    z.extract('apex_payload.img', tmp)
            except (KeyError, zipfile.BadZipFile):
                continue
            extract_fs(os.path.join(tmp, 'apex_payload.img'), path + '.payload')
            os.remove(os.path.join(tmp, 'apex_payload.img'))
    for dirpath, _, files in os.walk(root):
        for f in files:
            path = os.path.join(dirpath, f)
            if os.path.islink(path) or not f.endswith(('.apk', '.jar', '.zip')):
                continue
            try:
                with zipfile.ZipFile(path) as z:
                    libs = [n for n in z.namelist() if re.match(r'^lib/arm64[^/]*/.+\.so$', n)]
                    if libs:
                        z.extractall(path + '.libs', libs)
            except (zipfile.BadZipFile, OSError):
                continue
    shutil.rmtree(tmp, ignore_errors=True)
    return root


def is_a64_elf(path):
    try:
        with open(path, 'rb') as f:
            h = f.read(20)
    except OSError:
        return False
    return len(h) == 20 and h[:4] == b'\x7fELF' and h[4] == 2 and struct.unpack_from('<H', h, 18)[0] == 183


def build_id(path):
    out = subprocess.run([READELF, '-n', path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
    m = re.search(r'Build ID: ([0-9a-f]+)', out)
    return m.group(1) if m else None


def scan_file(args):
    """Returns (path, [(addr, word, label)]) for the words beyond the base ISA."""
    path, = args
    p = subprocess.Popen(['nice', '-n', '10', OBJDUMP, '-d'] + BASE + [path],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors='replace')
    hits = []
    label = None
    for line in p.stdout:
        if line.endswith('>:\n') and line[0] != ' ':
            label = line[line.find('<') + 1:-3]
        elif '<unknown>' in line:
            # Only whole 32-bit words: a section's odd tail bytes are data.
            parts = line.split()
            if len(parts[1]) == 8:
                hits.append((int(parts[0].rstrip(':'), 16), parts[1], label))
    p.wait()
    return path, hits


def decode_words(words, work):
    """Decodes 32-bit words with every feature on: {word: mnemonic or None}.
    The words are assembled with .inst into an object (the prebuilts have no
    llvm-mc) and disassembled with llvm-objdump's default, all features."""
    words = sorted(words)
    src, obj = os.path.join(work, 'words.s'), os.path.join(work, 'words.o')
    with open(src, 'w') as f:
        f.write('.text\n' + ''.join('.inst 0x%s\n' % w for w in words))
    run([os.path.join(CLANG, 'clang'), '--target=aarch64-linux-android', '-c', src, '-o', obj])
    out = subprocess.run([OBJDUMP, '-d', obj], check=True, stdout=subprocess.PIPE, text=True).stdout
    res = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0].endswith(':') and re.fullmatch(r'[0-9a-f]{8}', parts[1]):
            # udf is base ARMv8.0 (and padding): not an extension.
            res[parts[1]] = None if parts[2] in ('<unknown>', 'udf') else parts[2]
    missing = set(words) - set(res)
    if missing:
        sys.exit(f'{len(missing)} words not decoded, e.g. {sorted(missing)[:3]}')
    return res


def symbolize(obj, addrs):
    text = '\n'.join('0x%x' % a for a in addrs) + '\n'
    out = subprocess.run([SYMBOLIZER, '--obj=' + obj, '--functions=linkage', '--no-inlines', '--output-style=GNU'],
                         input=text, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout.splitlines()
    names = out[0::2]
    return names if len(names) == len(addrs) else None


def category(m):
    if CRYPTO.match(m):
        return 'crypto'
    if LSE.match(m):
        return 'lse'
    return 'other'


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    pack, work = sys.argv[1], sys.argv[2]
    symbols = sys.argv[sys.argv.index('--symbols') + 1] if '--symbols' in sys.argv else None
    os.makedirs(work, exist_ok=True)
    root = extract_all(pack, work)
    elfs = []
    for dirpath, _, files in os.walk(root):
        for f in files:
            path = os.path.join(dirpath, f)
            if not os.path.islink(path) and is_a64_elf(path):
                elfs.append(path)
    elfs.sort()
    print(f'{len(elfs)} AArch64 ELF files under {root}', flush=True)
    cache = os.path.join(work, 'raw-hits.json')
    if os.path.exists(cache):
        with open(cache) as f:
            raw = json.load(f)
    else:
        raw = {}
        with ProcessPoolExecutor(int(os.environ.get('ISA_SCAN_JOBS', '4'))) as ex:
            for path, hits in ex.map(scan_file, [(p,) for p in elfs], chunksize=4):
                if hits:
                    raw[path] = hits
        with open(cache, 'w') as f:
            json.dump(raw, f)
    words = {w for hits in raw.values() for _, w, _ in hits}
    print(f'{len(words)} distinct words outside the base ISA, decoding', flush=True)
    mn = decode_words(words, work)
    report = {}
    for path, hits in sorted(raw.items()):
        real = [(a, mn[w], lab) for a, w, lab in hits if mn.get(w)]
        if not real:
            continue
        rel = os.path.relpath(path, root)
        names = None
        if symbols:
            # fs/<partition>/<path> -> symbols/<partition>/<path>; ramdisks
            # and APEX payloads are tried by their installed path.
            part, _, sub = rel.partition('/')
            cands = [os.path.join(symbols, part, sub)]
            if part == 'system':
                # The system partition's root holds system/: symbols/system/<path>.
                cands.append(os.path.join(symbols, sub))
            if part.startswith('init_boot.'):
                cands.append(os.path.join(symbols, 'ramdisk', sub))
            if part.startswith('vendor_boot.'):
                cands.append(os.path.join(symbols, 'vendor_ramdisk', sub))
            m = re.match(r'(?:[^/]+/)*apex/([^/]+?)(?:\.c?apex)\.payload/(.*)', rel)
            if m:
                cands.append(os.path.join(symbols, 'apex', m.group(1), m.group(2)))
            bid = build_id(path)
            for c in cands:
                if os.path.isfile(c) and bid and build_id(c) == bid:
                    names = symbolize(c, [a for a, _, _ in real])
                    break
        byfn = defaultdict(Counter)
        for i, (a, m, lab) in enumerate(real):
            fn = names[i] if names and names[i] != '??' else (lab or '?')
            byfn[fn][m] += 1
        tot = Counter(m for _, m, _ in real)
        report[rel] = {
            'symbols': bool(names),
            'counts': dict(tot),
            'categories': dict(Counter(category(m) for _, m, _ in real)),
            'functions': {f: dict(c) for f, c in sorted(byfn.items())},
        }
    with open(os.path.join(work, 'report.json'), 'w') as f:
        json.dump(report, f, indent=1, sort_keys=True)
    agg = Counter()
    for rel, r in report.items():
        agg.update(r['categories'])
        print(f"{rel}: " + ', '.join(f'{k} {v}' for k, v in sorted(r['categories'].items())))
    print(f'{len(report)} files with instructions beyond ARMv8.0+CRC32; totals: {dict(agg)}')


if __name__ == '__main__':
    main()
