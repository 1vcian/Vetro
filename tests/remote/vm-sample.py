#!/usr/bin/env python3
"""What phone runs use on the build VM (tools/remote/README.md, "How many
functional jobs at once"): samples every 5 s the VM's CPU and memory and, per
Chrome profile (one per run: --user-data-dir), the CPU time and the
proportional memory (Pss) of all its processes; then summarises.

    python3 tests/remote/vm-sample.py record FILE SECONDS
    python3 tests/remote/vm-sample.py report FILE

Linux only (/proc). Reading /proc every 5 s costs next to nothing.
"""
import json
import os
import re
import sys
import time

HZ = os.sysconf('SC_CLK_TCK')


def cpu():
    with open('/proc/stat') as f:
        v = list(map(int, f.readline().split()[1:]))
    return sum(v), v[3] + v[4]


def groups():
    out = {}
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        try:
            with open(f'/proc/{p}/cmdline', 'rb') as f:
                cmd = f.read().replace(b'\0', b' ').decode(errors='replace')
            if 'chrome' not in cmd:
                continue
            m = re.search(r'--user-data-dir=(\S+)', cmd)
            if not m:
                continue
            with open(f'/proc/{p}/stat') as f:
                s = f.read().rsplit(')', 1)[1].split()
            pss = 0
            try:
                with open(f'/proc/{p}/smaps_rollup') as f:
                    for line in f:
                        if line.startswith('Pss:'):
                            pss = int(line.split()[1])
                            break
            except OSError:
                pass
            g = out.setdefault(m.group(1), {'ticks': 0, 'pss_kb': 0, 'n': 0})
            g['ticks'] += int(s[11]) + int(s[12])
            g['pss_kb'] += pss
            g['n'] += 1
        except (OSError, IndexError, ValueError):
            pass
    return out


def record(path, secs):
    end = time.time() + secs
    with open(path, 'a') as out:
        while time.time() < end:
            total, idle = cpu()
            with open('/proc/meminfo') as f:
                mem = {l.split(':')[0]: int(l.split()[1]) for l in f}
            with open('/proc/loadavg') as f:
                load = f.read().split()[:3]
            out.write(json.dumps({'t': time.time(), 'total': total, 'idle': idle, 'avail_kb': mem['MemAvailable'],
                                  'memtotal_kb': mem['MemTotal'], 'load': load, 'g': groups()}) + '\n')
            out.flush()
            time.sleep(5)


def q(a, f):
    a = sorted(a)
    return a[min(len(a) - 1, int(f * len(a)))] if a else 0


def report(path):
    with open(path) as f:
        rows = [json.loads(l) for l in f if l.strip()]
    threads = os.cpu_count()
    prev = None
    runs = {}
    sysrows = []
    for r in rows:
        if prev:
            dt = r['t'] - prev['t']
            busy = (1 - (r['idle'] - prev['idle']) / max(1, r['total'] - prev['total'])) * threads
            active = 0
            for k, g in r['g'].items():
                p = prev['g'].get(k)
                if not p:
                    continue
                active += 1
                runs.setdefault(k, []).append(((g['ticks'] - p['ticks']) / HZ / dt, g['pss_kb'] / 2**20))
            used = (r.get('memtotal_kb', 0) - r['avail_kb']) / 2**20
            sysrows.append((active, busy, float(r['load'][0]), used))
        prev = r
    for k, v in runs.items():
        if len(v) < 6:
            continue
        c = [x[0] for x in v]
        m = [x[1] for x in v]
        print(f'run {k[-48:]}: {len(v) * 5} s; CPU threads median {q(c, .5):.2f}, p90 {q(c, .9):.2f}, max {max(c):.2f}; Pss median {q(m, .5):.2f} GiB, max {max(m):.2f} GiB')
    for n in sorted({a for a, *_ in sysrows}):
        s = [x for x in sysrows if x[0] == n]
        if len(s) < 3:
            continue
        print(f'VM with {n} run(s) active: {len(s) * 5} s; threads busy median {q([x[1] for x in s], .5):.2f}, p90 {q([x[1] for x in s], .9):.2f} of {threads}; '
              f'load1 max {max(x[2] for x in s):.1f}; memory used max {max(x[3] for x in s):.1f} GiB')


if __name__ == '__main__':
    if len(sys.argv) == 4 and sys.argv[1] == 'record':
        record(sys.argv[2], float(sys.argv[3]))
    elif len(sys.argv) == 3 and sys.argv[1] == 'report':
        report(sys.argv[2])
    else:
        sys.exit(__doc__)
