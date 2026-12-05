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
# JIT code, code the dump left out). A block found in exactly one place gives
# its file's load address (pc - vaddr); blocks too short to be found in one
# place are then placed by their pc.
#
# --cpuprofile FILE (repeatable): V8 CPU profiles of the machine's Worker with
# the region functions named r<el>_<pc> (?jitcount=1, live-path.mjs
# --cpu-profile-actions): each sample is given to the nearest region on its
# stack (its code, and the runtime and host calls under it), the region to
# the function of its pc: the time per function next to its instructions.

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
ap.add_argument('--cpuprofile', action='append', default=[])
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


# Load addresses: a block found in exactly one place says where its file is
# mapped (pc - vaddr); blocks found in several places, or not at all (too
# short to search), are then placed by their pc.
bias = collections.Counter()
for i, m in found.items():
    if len(m) == 1:
        fi, va = m[0]
        bias[(fi, bbs[i]['pc'] - va, bbs[i]['el'])] += bbs[i]['runs'] * bbs[i]['steps']
by_el = collections.defaultdict(list)
for (fi, b, el), w in bias.most_common():
    by_el[el].append((fi, b, w))


def place(el, pc):
    """(file index, vaddr) for a pc, from the learned load addresses."""
    for fi, b, _ in by_el[el]:
        va = pc - b
        for off, vaddr, size in files[fi][1]:
            if vaddr <= va < vaddr + size:
                return fi, va
    return None


def locate(i):
    b = bbs[i]
    m = found.get(i, [])
    if len(m) == 1:
        return m[0]
    p = place(b['el'], b['pc'])
    if p and (not m or p in m):
        return p
    return m[0] if m else None


func = collections.defaultdict(lambda: {'ins': 0, 'calls': 0, 'blocks': 0, 'ms': 0.0})
lib = collections.Counter()
where = {}
unnamed = 0
for i, b in enumerate(bbs):
    ins = b['runs'] * b['steps']
    loc = locate(i)
    if not loc:
        unnamed += ins
        lib['(not found: JIT code, anonymous or too short)'] += ins
        continue
    fi, va = loc
    n, at_start = name_of(fi, va)
    where[(b['el'], b['pc'])] = (files[fi][0], n)
    f = func[(files[fi][0], n)]
    f['ins'] += ins
    f['blocks'] += 1
    if at_start:
        f['calls'] += b['runs']
    lib[files[fi][0]] += ins

pct = lambda x: 100 * x / max(total, 1)
print(f'not found {pct(unnamed):.1f}%; load addresses learned: {len(bias)}')

# Time: V8 CPU profiles of the machine's Worker with the regions named
# r<el>_<pc> (?jitcount=1 or ?jitprofile=1): each sample goes to the nearest
# region frame on its stack (its own code, the runtime and host calls it
# made), or to "not in a region".
cpu_total = 0.0
cpu_cat = collections.Counter()
for path in a.cpuprofile:
    pr = json.load(open(path))
    nodes = {n['id']: n for n in pr['nodes']}
    parent = {}
    for n in pr['nodes']:
        for c in n.get('children', []):
            parent[c] = n['id']
    region_of = {}

    def reg(nid):
        if nid in region_of:
            return region_of[nid]
        r = None
        x = nid
        while x is not None:
            fn = nodes[x]['callFrame']['functionName']
            if fn.startswith('r0_') or fn.startswith('r1_'):
                r = fn
                break
            x = parent.get(x)
        region_of[nid] = r
        return r

    deltas = pr.get('timeDeltas', [])
    for k, sid in enumerate(pr['samples']):
        d = (deltas[k] if k < len(deltas) else 0) / 1000.0
        cpu_total += d
        r = reg(sid)
        if r is None:
            fn = nodes[sid]['callFrame']['functionName'] or nodes[sid]['callFrame'].get('url', '') or '(anonymous)'
            cpu_cat['not in a region: ' + ('(idle)' if fn == '(idle)' else 'other')] += d
            continue
        el, pc = int(r[1]), int(r[3:], 16)
        w = where.get((el, pc))
        if not w:
            p = place(el, pc)
            w = (files[p[0]][0], name_of(*p)[0]) if p else None
        if not w:
            cpu_cat['regions not named'] += d
            continue
        func[w]['ms'] += d
        cpu_cat['regions named'] += d

if cpu_total:
    busy = cpu_total - cpu_cat.get('not in a region: (idle)', 0)
    print(f'\n== Worker CPU profiles: {cpu_total / 1000:.1f} s sampled, {busy / 1000:.1f} s busy')
    for k, v in cpu_cat.most_common():
        print(f'{100 * v / max(busy, 1e-9):6.2f}% of busy  {v / 1000:8.2f} s  {k}')

print(f'\n== functions (share of the counted instructions in these {len(bbs)} blocks' + ('; time under their regions, % of the busy Worker' if cpu_total else '') + ')')
rows = sorted(func.items(), key=lambda x: -x[1]['ins'])
for (l, n), f in rows[: a.top]:
    t = f'  time {100 * f["ms"] / max(busy, 1e-9):5.2f}%' if cpu_total else ''
    print(f"{pct(f['ins']):6.2f}%  {f['ins']:>13}  calls {f['calls']:>10}{t}  {n}  [{l}]")
if cpu_total:
    print('\n== functions by time under their regions (% of the busy Worker; their instruction share)')
    for (l, n), f in sorted(func.items(), key=lambda x: -x[1]['ms'])[: a.top]:
        print(f"{100 * f['ms'] / max(busy, 1e-9):6.2f}%  ins {pct(f['ins']):5.2f}%  {n}  [{l}]")
print('\n== files')
for l, x in lib.most_common(a.top // 2):
    print(f'{pct(x):6.2f}%  {x:>13}  {l}')
if a.json:
    json.dump({'total': total, 'functions': [{'file': l, 'name': n, **f} for (l, n), f in rows], 'files': lib.most_common()}, open(a.json, 'w'), indent=1)
