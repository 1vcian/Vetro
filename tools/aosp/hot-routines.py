#!/usr/bin/env python3
# Which guest routines execute the most instructions (M4): names the hottest
# base blocks of a JIT profile (`bb <runs> <steps> <el> <pc> <words...>`
# lines of `?jitprofile=1` / `android-perf.mjs --profile`, vetro_jit::counts)
# by their code bytes, not by their address: every block's words are looked
# up in the executable segments of the image's ELF files (libraries,
# executables, oat files, unpacked APEXes) and of the kernel's Image, at the
# same offset within a page as its PC (code is mapped page-aligned), then
# named with the file's symbols (.symtab, .dynsym and the MiniDebugInfo in
# .gnu_debugdata; kallsyms for the kernel).
#
#   python3 -I tools/aosp/hot-routines.py PROFILE.txt --root DIR [--root DIR...]
#       --kernel Image --kallsyms kallsyms.txt [--top 60] [--json OUT]
#
# PROFILE.txt: the profile text (the `bb` lines are used). DIR: extracted
# partitions/APEXes (fsck.erofs --extract). Image: the decompressed kernel of
# boot.img; kallsyms.txt: `addr type name` lines of the same kernel.
#
# Prints the share of the counted instructions per function (library, share,
# instructions, calls = runs of the block at the function's start) and per
# library, and how much was not named (blocks not found in any file: ART's
# JIT code, code the dump left out, or too-short blocks with several places).

import argparse, bisect, collections, hashlib, json, lzma, os, struct, sys

import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument('profile')
ap.add_argument('--root', action='append', default=[])
ap.add_argument('--kernel')
ap.add_argument('--kallsyms')
ap.add_argument('--kernel-base', default='ffffffc080000000')
ap.add_argument('--top', type=int, default=60)
ap.add_argument('--json')
a = ap.parse_args()


def elf_info(data):
    """Executable segments [(file offset, vaddr, size)] and function symbols [(start, size, name)]."""
    if data[:4] != b'\x7fELF' or data[4] != 2:
        return None
    phoff, shoff = struct.unpack_from('<QQ', data, 0x20)
    phentsize, phnum, shentsize, shnum, shstrndx = struct.unpack_from('<HHHHH', data, 0x36)
    segs = []
    for i in range(phnum):
        p_type, p_flags, p_off, p_vaddr, _, p_filesz = struct.unpack_from('<IIQQQQ', data, phoff + i * phentsize)
        if p_type == 1 and p_flags & 1:
            segs.append((p_off, p_vaddr, p_filesz))
    syms = []
    secs = []
    for i in range(shnum):
        o = shoff + i * shentsize
        if o + 64 > len(data):
            break
        name, typ, _, addr, off, size, link, _, _, entsize = struct.unpack_from('<IIQQQQIIQQ', data, o)
        secs.append((name, typ, off, size, link, entsize))
    if secs and shstrndx < len(secs):
        so = secs[shstrndx][2]
        names = [data[so + s[0]: data.index(b'\0', so + s[0])].decode('latin1') for s in secs]
        for (n, typ, off, size, link, entsize), nm in zip(secs, names):
            if typ in (2, 11) and entsize == 24:  # SYMTAB, DYNSYM
                stro = secs[link][2]
                for k in range(size // 24):
                    st_name, st_info, _, st_shndx, st_value, st_size = struct.unpack_from('<IBBHQQ', data, off + 24 * k)
                    if st_info & 0xf == 2 and st_value:  # FUNC
                        e = data.index(b'\0', stro + st_name)
                        syms.append((st_value, st_size, data[stro + st_name: e].decode('latin1')))
            if nm == '.gnu_debugdata':
                try:
                    inner = elf_info(lzma.decompress(data[off: off + size]))
                    if inner:
                        syms += inner[1]
                except Exception:
                    pass
    return segs, syms


# The hot blocks.
bbs = []
for line in open(a.profile, encoding='latin1'):
    if line.startswith('bb '):
        f = line.split()
        bbs.append({'runs': int(f[1]), 'steps': int(f[2]), 'el': int(f[3]), 'pc': int(f[4], 16), 'words': [int(w, 16) for w in f[5:]]})
total = sum(b['runs'] * b['steps'] for b in bbs)
print(f'{len(bbs)} hot base blocks, {total} instructions')

# Candidate keys: the first two words of every block.
key = lambda w0, w1: (w0 << 32) | w1
keys = np.array(sorted({key(b['words'][0], b['words'][1] if len(b['words']) > 1 else 0) for b in bbs}), dtype=np.uint64)
by_key = collections.defaultdict(list)
for i, b in enumerate(bbs):
    by_key[key(b['words'][0], b['words'][1] if len(b['words']) > 1 else 0)].append(i)

# The files: one copy of each content.
files = []  # (label, segs, syms, data)
seen = set()
for root in a.root:
    for d, _, names in os.walk(root):
        for n in names:
            p = os.path.join(d, n)
            if os.path.islink(p) or not os.path.isfile(p) or os.path.getsize(p) < 1024:
                continue
            with open(p, 'rb') as fh:
                if fh.read(4) != b'\x7fELF':
                    continue
                data = fh.read()
                data = b'\x7fELF' + data
            h = hashlib.sha1(data).digest()
            if h in seen:
                continue
            seen.add(h)
            info = elf_info(data)
            if not info or not info[0]:
                continue
            files.append((os.path.relpath(p, root), info[0], sorted(info[1]), data))
if a.kernel:
    data = open(a.kernel, 'rb').read()
    base = int(a.kernel_base, 16)
    ks = []
    for line in open(a.kallsyms):
        x = line.split()
        if len(x) >= 3 and x[1] in 'tTwW':
            ks.append((int(x[0], 16), 0, x[2]))
    ks.sort()
    files.append(('[kernel]', [(0, base, len(data))], ks, data))
print(f'{len(files)} distinct ELF files')

# Matches: block index -> [(file index, vaddr)].
found = collections.defaultdict(list)
for fi, (label, segs, syms, data) in enumerate(files):
    for off, vaddr, size in segs:
        start = off - (off % 4)
        seg = np.frombuffer(data, dtype='<u4', count=(min(len(data), off + size) - start) // 4, offset=start)
        if len(seg) < 2:
            continue
        pairs = (seg[:-1].astype(np.uint64) << np.uint64(32)) | seg[1:].astype(np.uint64)
        hit = np.nonzero(np.isin(pairs, keys))[0]
        for h in hit:
            fo = start + 4 * int(h)
            va = vaddr + (fo - off)
            for i in by_key[int(pairs[h])]:
                b = bbs[i]
                if (b['pc'] & 0xfff) != (va & 0xfff) or (b['el'] == 1) != (label == '[kernel]'):
                    continue
                n = len(b['words'])
                if fo + 4 * n > len(data):
                    continue
                if list(struct.unpack_from(f'<{n}I', data, fo)) == b['words']:
                    found[i].append((fi, va))


def name_of(fi, va):
    syms = files[fi][2]
    k = bisect.bisect_right(syms, (va, 1 << 62, '')) - 1
    if k < 0:
        return '?', False
    s, size, n = syms[k]
    if size and va >= s + size and files[fi][0] != '[kernel]':
        return f'?+{va:x}', False
    return n, va == s


func = collections.defaultdict(lambda: {'ins': 0, 'calls': 0, 'blocks': 0})
lib = collections.Counter()
unnamed = ambiguous = 0
for i, b in enumerate(bbs):
    ins = b['runs'] * b['steps']
    m = found.get(i, [])
    labels = {files[fi][0] for fi, _ in m}
    if not m:
        unnamed += ins
        lib['(not found: JIT code, anonymous or too short)'] += ins
        continue
    if len({(files[fi][0], name_of(fi, va)[0]) for fi, va in m}) > 1:
        ambiguous += ins
    fi, va = m[0]
    n, at_start = name_of(fi, va)
    f = func[(files[fi][0], n)]
    f['ins'] += ins
    f['blocks'] += 1
    if at_start:
        f['calls'] += b['runs']
    lib[files[fi][0] if len(labels) == 1 else '|'.join(sorted(labels)[:2])] += ins

pct = lambda x: 100 * x / max(total, 1)
print(f'not found {pct(unnamed):.1f}%, ambiguous (several files or functions) {pct(ambiguous):.1f}%')
print(f'\n== functions (share of the counted instructions in these {len(bbs)} blocks)')
rows = sorted(func.items(), key=lambda x: -x[1]['ins'])
for (l, n), f in rows[: a.top]:
    print(f"{pct(f['ins']):6.2f}%  {f['ins']:>13}  calls {f['calls']:>10}  {n}  [{l}]")
print('\n== files')
for l, x in lib.most_common(a.top // 2):
    print(f'{pct(x):6.2f}%  {x:>13}  {l}')
if a.json:
    json.dump({'total': total, 'functions': [{'file': l, 'name': n, **f} for (l, n), f in rows], 'files': lib.most_common()}, open(a.json, 'w'), indent=1)
