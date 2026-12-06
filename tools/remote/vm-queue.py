#!/usr/bin/env python3
"""The build VM's job queue (tools/remote/README.md): the VM half of
tools/remote/vm-run.sh. Python 3.8+, standard library only, Linux only.

    vm-queue.py submit --class functional|timing --owner NAME --timeout MIN
                [--weight K] [--max-wait MIN] [--cwd DIR] [--detach] -- COMMAND...
    vm-queue.py status
    vm-queue.py cancel OWNER|ID [--running]
    vm-queue.py bump ID
    vm-queue.py follow OWNER|ID
    vm-queue.py precheck --owner NAME [--cwd DIR]
    vm-queue.py mirror-start | mirror-stop
    vm-queue.py version

Classes:
- timing: exclusive; nothing else of ours runs while it holds, and it holds
  ~/vm-measure.lock exclusively (flock), so an old-style
  `flock ~/vm-measure.lock CMD` neither overlaps it nor is overlapped.
- functional: up to SLOTS at once (default 3, $VM_RUN_SLOTS or
  <state>/slots; a job with --weight K counts as K, e.g. a phone with four
  cores online), never while a timing job holds; each holds
  ~/vm-measure.lock shared, so an old-style exclusive `flock` waits for them
  and they wait for it.

Fairness: one queue in arrival order. A job starts when its class allows it
and it is the first waiting job (a timing job: nothing running; a
functional job: no timing job running and a free slot), or, for a
functional job further back, by backfill: it fits in the free slots now and
cannot delay any job ahead of it (the rule is in `plan`). Nothing passes a
waiting timing job: functional jobs that arrived after it wait behind it (a
turnstile) and timing jobs are served in arrival order. An old-style
exclusive flock waiting on ~/vm-measure.lock (seen in /proc/locks) counts as
a waiting timing job: no new functional job starts until it has had its
turn. Each owner has at most one waiting job: a second submit is refused
(exit 75). `cancel ID` withdraws one job, `cancel OWNER` the owner's;
`bump ID` moves a waiting job to the front, refused while a timing job runs
or waits ahead of it.

Queue versions: vm-run.sh installs a newer vm-queue.py at the next submit,
but supervisors of jobs already queued keep the code they started with.
Version 4 supervisors start only the first waiting job and count every
running job in the slots, so beside version 5 supervisors nothing starts
wrongly: an old job only starts later than backfill would allow. `bump` is
refused over a version 4 job (it would not see the new order).

Each job runs in its own session with the environment below, its output in
<state>/jobs/<id>/log; on exit, timeout, cancel or a signal to its supervisor
every process of the job is killed (its session, every descendant: the
supervisor is a child subreaper, so a detached Chrome is still found, and any
process carrying VETRO_RUN_ID=<id>), and its temporary directory removed. A
supervisor that dies without cleaning up (SIGKILL, reboot) is noticed by the
next queue operation, which cleans up after it.

Job environment: VETRO_RUN_ID, VETRO_RUN_OWNER, VETRO_RUN_CLASS,
VETRO_RUN_TMP (also TMPDIR; removed at the end), VETRO_RUN_PORT (the first
of the job's ports; 8080 for a timing job, the only one allowed to use it),
VETRO_RUN_PORTS (a range of 100 ports of its own, "first-last"),
VETRO_RUN_LOG, VETRO_MIRROR (the mirror server's URL), VETRO_MIRROR_MANIFEST,
VETRO_MIRROR_CATALOG, VETRO_MIRROR_QUERY ("manifest=...&catalog=..." for a page
address), and the oracle/Chrome variables of tools/remote/test.sh.

The state lives in $VM_RUN_DIR (default ~/vm-run); the measure lock is
$VM_RUN_MEASURE_LOCK (default ~/vm-measure.lock). Tests use other ones.
"""

import argparse
import ctypes
import errno
import fcntl
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time

VERSION = 5
HOME = os.path.expanduser('~')
STATE = os.environ.get('VM_RUN_DIR', os.path.join(HOME, 'vm-run'))
MEASURE_LOCK = os.environ.get('VM_RUN_MEASURE_LOCK', os.path.join(HOME, 'vm-measure.lock'))
MIRROR_DIR = os.environ.get('VETRO_MIRROR_DIR', os.path.join(HOME, 'vetro-mirror'))
MIRROR_PORT = int(os.environ.get('VM_RUN_MIRROR_PORT', '18080'))
JOBS = os.path.join(STATE, 'jobs')
DONE = os.path.join(STATE, 'done')
POLL = float(os.environ.get('VM_RUN_POLL', '1'))
GRACE = float(os.environ.get('VM_RUN_GRACE', '20'))
MAX_TIMEOUT_MIN = 24 * 60
PORT_BASE = 20000
TIMING_PORT = 8080
EXIT_REFUSED = 75
EXIT_TIMEOUT = 124
CLASSES = ('functional', 'timing')


def now():
    return time.time()


def fmt_time(t):
    return time.strftime('%H:%M:%S', time.localtime(t)) if t else '-'


def fmt_dur(s):
    s = int(s)
    return f'{s // 3600}h{s % 3600 // 60:02d}m' if s >= 3600 else f'{s // 60}m{s % 60:02d}s'


def slots():
    v = os.environ.get('VM_RUN_SLOTS')
    if not v:
        try:
            v = open(os.path.join(STATE, 'slots')).read().strip()
        except OSError:
            v = '3'
    return max(1, int(v))


# ------------------------------------------------------------------ processes

def proc_start(pid):
    """The start time of `pid` (clock ticks since boot), or None if it is gone or a zombie."""
    try:
        with open(f'/proc/{pid}/stat') as f:
            rest = f.read().rsplit(')', 1)[1].split()
        if rest[0] in ('Z', 'X'):
            return None
        return int(rest[19])
    except (OSError, IndexError, ValueError):
        return None


def alive(pid, start):
    return pid is not None and start is not None and proc_start(pid) == start


def all_procs():
    """{pid: (ppid, sid)} of every process."""
    out = {}
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        try:
            with open(f'/proc/{p}/stat') as f:
                rest = f.read().rsplit(')', 1)[1].split()
            out[int(p)] = (int(rest[1]), int(rest[3]))
        except (OSError, IndexError, ValueError):
            pass
    return out


def env_tagged(job_id):
    """Pids whose environment carries VETRO_RUN_ID=<job_id>."""
    tag = f'VETRO_RUN_ID={job_id}'.encode()
    out = []
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        try:
            with open(f'/proc/{p}/environ', 'rb') as f:
                if tag in f.read().split(b'\0'):
                    out.append(int(p))
        except OSError:
            pass
    return out


def job_pids(job_id, root=None, sid=None):
    """Every process of a job: descendants of `root`, members of session `sid`, env-tagged ones."""
    procs = all_procs()
    found = set(env_tagged(job_id))
    if sid:
        found |= {p for p, (_, s) in procs.items() if s == sid}
    if root:
        children = {}
        for p, (pp, _) in procs.items():
            children.setdefault(pp, []).append(p)
        stack = [root]
        while stack:
            for c in children.get(stack.pop(), []):
                found.add(c)
                stack.append(c)
    found.discard(os.getpid())
    if root:
        found.discard(root)
    return found


def reap():
    """Collect exited children (a subreaper adopts orphans: their zombies are ours)."""
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return


def proc_names(pids):
    """'chrome x6, node x1': what is left of a job, for its log."""
    names = {}
    for p in pids:
        try:
            with open(f'/proc/{p}/comm') as f:
                n = f.read().strip()
        except OSError:
            n = '?'
        names[n] = names.get(n, 0) + 1
    return ', '.join(f'{n} x{c}' for n, c in sorted(names.items(), key=lambda x: -x[1]))


def kill_job(job_id, root=None, sid=None, grace=GRACE, log=None):
    """SIGTERM to every process of the job, SIGKILL after `grace` s to what is left. Returns how many."""
    pids = job_pids(job_id, root, sid)
    if not pids:
        return 0
    if log:
        log(f'stopping {len(pids)} processes of the job: {proc_names(pids)}')
    for p in pids:
        try:
            os.kill(p, signal.SIGTERM)
        except OSError:
            pass
    end = now() + grace
    while now() < end:
        reap()
        if not job_pids(job_id, root, sid):
            return len(pids)
        time.sleep(0.2)
    left = job_pids(job_id, root, sid)
    if log and left:
        log(f'SIGKILL to {len(left)} processes still running after {grace:.0f} s')
    for _ in range(3):
        for p in left:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
        time.sleep(0.3)
        reap()
        left = job_pids(job_id, root, sid)
        if not left:
            break
    return len(pids)


# ------------------------------------------------------------------ state

class Mutex:
    """The queue's mutex (flock on <state>/state.lock), held for a few milliseconds at a time."""

    def __enter__(self):
        os.makedirs(JOBS, exist_ok=True)
        self.fd = os.open(os.path.join(STATE, 'state.lock'), os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o644)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        os.close(self.fd)


def job_dir(job_id):
    return os.path.join(JOBS, job_id)


def read_ticket(job_id):
    try:
        with open(os.path.join(job_dir(job_id), 'ticket.json')) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_ticket(t):
    d = job_dir(t['id'])
    tmp = os.path.join(d, '.ticket.tmp')
    with open(tmp, 'w') as f:
        json.dump(t, f, indent=1)
    os.replace(tmp, os.path.join(d, 'ticket.json'))


def tickets():
    out = []
    try:
        names = os.listdir(JOBS)
    except OSError:
        return out
    for n in names:
        t = read_ticket(n)
        if t:
            out.append(t)
    return sorted(out, key=order)


def next_seq():
    p = os.path.join(STATE, 'seq')
    try:
        n = int(open(p).read().strip()) + 1
    except (OSError, ValueError):
        n = 1
    with open(p + '.tmp', 'w') as f:
        f.write(str(n))
    os.replace(p + '.tmp', p)
    return n


def finish(t, code, reason):
    """Record a job's end (under the mutex): exit file, the job directory moved to done/."""
    d = job_dir(t['id'])
    t = dict(t, state='done', ended=now(), exit=code, reason=reason)
    try:
        with open(os.path.join(d, 'exit'), 'w') as f:
            json.dump({'exit': code, 'reason': reason, 'ended': t['ended']}, f)
        write_ticket(t)
        os.makedirs(DONE, exist_ok=True)
        dst = os.path.join(DONE, t['id'])
        shutil.rmtree(dst, ignore_errors=True)
        os.replace(d, dst)
    except OSError:
        pass


def gc():
    """(Under the mutex.) Jobs whose supervisor is gone: their processes killed, temp dir removed, recorded as lost."""
    for t in tickets():
        if t['state'] == 'done' or alive(t.get('pid'), t.get('pid_start')):
            continue
        if not t.get('pid') and now() - t['created'] < 60:
            continue  # its supervisor is still starting
        if t['state'] == 'running':
            kill_job(t['id'], sid=t.get('sid'), grace=5)
        shutil.rmtree(t.get('tmp') or os.path.join(job_dir(t['id']), 'tmp'), ignore_errors=True)
        finish(t, 137, 'lost: its supervisor died (killed or the VM restarted); its processes were stopped')
    # Old logs: a week.
    try:
        for n in os.listdir(DONE):
            p = os.path.join(DONE, n)
            if now() - os.path.getmtime(p) > 7 * 86400:
                shutil.rmtree(p, ignore_errors=True)
    except OSError:
        pass


# ------------------------------------------------------------------ the measure lock and old-style flock users

def lock_inode():
    try:
        st = os.stat(MEASURE_LOCK)
        return st.st_ino
    except OSError:
        return None


def legacy_locks(ours):
    """Old-style flock users of the measure lock from /proc/locks: ([holders], [exclusive waiters]) as (pid, mode)."""
    ino = lock_inode()
    holders, waiters = [], []
    if ino is None:
        return holders, waiters
    try:
        lines = open('/proc/locks').read().splitlines()
    except OSError:
        return holders, waiters
    for line in lines:
        f = line.split()
        if len(f) < 6:
            continue
        waiting = f[1] == '->'
        if waiting:
            f = f[:1] + f[2:]
        if f[1] != 'FLOCK':
            continue
        try:
            pid = int(f[4])
            inode = int(f[5].split(':')[2])
        except (ValueError, IndexError):
            continue
        if inode != ino or pid in ours:
            continue
        mode = f[3]
        (waiters if waiting else holders).append((pid, mode))
    return holders, [w for w in waiters if w[1] == 'WRITE']


def cmdline(pid):
    try:
        return open(f'/proc/{pid}/cmdline', 'rb').read().replace(b'\0', b' ').decode(errors='replace').strip()
    except OSError:
        return '?'


def take_measure_lock(cls):
    """A non-blocking flock on the measure lock (exclusive for timing, shared for functional): the fd, or None."""
    fd = os.open(MEASURE_LOCK, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o664)
    try:
        fcntl.flock(fd, (fcntl.LOCK_EX if cls == 'timing' else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        return fd
    except OSError as e:
        os.close(fd)
        if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
            return None
        raise


class _LockTimeout(Exception):
    pass


def wait_measure_lock(cls, secs):
    """A blocking flock on the measure lock for at most `secs` s: the fd, or None."""
    fd = os.open(MEASURE_LOCK, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o664)

    def on_alarm(*_):
        raise _LockTimeout()

    old = signal.signal(signal.SIGALRM, on_alarm)
    got = False
    try:
        signal.setitimer(signal.ITIMER_REAL, secs)
        fcntl.flock(fd, fcntl.LOCK_EX if cls == 'timing' else fcntl.LOCK_SH)
        got = True
    except _LockTimeout:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old)
    if got:
        return fd
    os.close(fd)
    return None


# ------------------------------------------------------------------ admission

def order(t):
    """A ticket's place in the queue: its arrival (seq), or the place `bump` gave it."""
    return t.get('order', t['seq'])


def weight(t):
    return min(t.get('weight', 1), slots())


def plan(ts, legacy_waiting):
    """{id: why} for every waiting job: '' for those that may start now, else why not.

    The queue is scanned in order with the free slots. A functional job that
    fits and has no held job ahead of it starts (strict order). A job that
    cannot start is held. A functional job behind a held one starts beside
    it (backfill) only if all of these hold:
    - it fits in the slots left free now;
    - the first held job F is never delayed by it: every job running now
      (or starting in this round) frees, alone, enough for F beside the new
      job when it ends; without the new job F also needs at least one of them
      to end, so F starts no later than it would have;
    - every held job B ahead of it still fits beside every job that overtook
      B (running jobs behind B in the queue) plus the new one, so overtakers
      never pile up: B starts at the latest when the jobs ahead of it end.
    Nothing passes a waiting timing job (the turnstile) or an old-style
    exclusive flock waiting on the measure lock, and nothing starts while a
    timing job runs. A timing job starts only first in the queue with
    nothing running.
    """
    waiting = sorted((x for x in ts if x['state'] == 'waiting'), key=order)
    running = [x for x in ts if x['state'] == 'running']
    out = {}
    if any(x['class'] == 'timing' for x in running):
        return {x['id']: 'a timing job is running' for x in waiting}
    n = slots()
    started = list(running)  # running now, plus the jobs this round starts
    free = n - sum(weight(x) for x in running)
    held = []
    stop = None
    for x in waiting:
        if stop:
            out[x['id']] = stop
            continue
        if x['class'] == 'timing':
            if held or len(started) > len(running):
                first = held[0] if held else started[len(running)]
                out[x['id']] = f"behind {first['owner']}'s {first['class']} job ({first['id']})"
            elif running:
                out[x['id']] = f'{len(running)} job(s) running: ' + ', '.join(f"{r['owner']} ({r['class']})" for r in running)
            else:
                out[x['id']] = ''
                started.append(x)
            stop = f"behind {x['owner']}'s timing job ({x['id']})"
            continue
        if legacy_waiting:
            out[x['id']] = ('an old-style exclusive flock on the measure lock is waiting (pid '
                            + ', '.join(str(p) for p, _ in legacy_waiting) + ')')
            stop = out[x['id']]
            continue
        w = weight(x)
        why = ''
        if w > free:
            why = f'{n - free} of {n} functional slots busy' + (f' (this job takes {w})' if w > 1 else '')
            if held:
                f = held[0]
                why = f"behind {f['owner']}'s functional job ({f['id']}); " + why
        elif held:
            f = held[0]
            if any(free - w + weight(r) < weight(f) for r in started):
                why = (f"behind {f['owner']}'s functional job ({f['id']}, {weight(f)} slots): "
                       f'starting beside it now could delay it')
            for b in held:
                if why:
                    break
                over = sum(weight(r) for r in started if order(r) > order(b))
                if weight(b) + w + over > n:
                    why = (f"behind {b['owner']}'s functional job ({b['id']}, {weight(b)} slots): "
                           f'{over} slot(s) already taken by jobs that passed it')
        out[x['id']] = why
        if why:
            held.append(x)
        else:
            started.append(x)
            free -= w
    return out


def admissible(t, ts, legacy_waiting):
    """Whether waiting ticket `t` may start now, else why not (see plan)."""
    why = plan(ts, legacy_waiting).get(t['id'], 'not waiting')
    return not why, why


def free_slot(ts):
    used = {x.get('slot') for x in ts if x['state'] == 'running'}
    i = 0
    while i in used:
        i += 1
    return i


# ------------------------------------------------------------------ the mirror server

def mirror_url():
    return f'http://127.0.0.1:{MIRROR_PORT}'


def mirror_up():
    try:
        with socket.create_connection(('127.0.0.1', MIRROR_PORT), timeout=2) as s:
            s.sendall(b'GET /__mirror/status HTTP/1.0\r\nHost: x\r\n\r\n')
            return b'"root"' in s.recv(4096) + s.recv(4096)
    except OSError:
        return False


def mirror_start():
    """Starts the mirror server if it is not answering; left running (in a session of its own, not any job's)."""
    if mirror_up():
        return True
    if not os.path.isdir(MIRROR_DIR):
        return False
    serve = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mirror-serve.mjs')
    node = shutil.which('node')
    if not node or not os.path.exists(serve):
        return False
    env = {k: v for k, v in os.environ.items() if not k.startswith('VETRO_RUN_')}
    logf = open(os.path.join(STATE, 'mirror-server.log'), 'a')
    # Double fork through setsid: the server belongs to no job and survives every one.
    subprocess.Popen(['setsid', '-f', node, serve, '--root', MIRROR_DIR, '--port', str(MIRROR_PORT)],
                     stdin=subprocess.DEVNULL, stdout=logf, stderr=logf, env=env, close_fds=True)
    for _ in range(50):
        if mirror_up():
            return True
        time.sleep(0.1)
    return False


def mirror_info():
    try:
        with open(os.path.join(MIRROR_DIR, '.mirror', 'state.json')) as f:
            s = json.load(f)
        return s.get('manifest'), s.get('catalog'), s.get('version'), s.get('syncedAt')
    except (OSError, ValueError):
        return None, None, None, None


# ------------------------------------------------------------------ submit / supervise

def job_env(t):
    env = dict(os.environ)
    env['PATH'] = ':'.join([os.path.join(HOME, 'qemu/bin'), os.path.join(HOME, '.cargo/bin'), env.get('PATH', '/usr/bin:/bin')])
    for name, exe in (('VETRO_QEMU_AARCH64', 'qemu-aarch64'), ('VETRO_QEMU_SYSTEM_AARCH64', 'qemu-system-aarch64'), ('VETRO_CHROME', 'google-chrome')):
        found = shutil.which(exe, path=env['PATH'])
        if found and name not in env:
            env[name] = found
    env.update({
        'VETRO_RUN_ID': t['id'], 'VETRO_RUN_OWNER': t['owner'], 'VETRO_RUN_CLASS': t['class'],
        'VETRO_RUN_TMP': t['tmp'], 'TMPDIR': t['tmp'], 'VETRO_RUN_LOG': t['log'],
        'VETRO_RUN_PORT': str(t['port']), 'VETRO_RUN_PORTS': f"{t['ports'][0]}-{t['ports'][1]}",
        'VETRO_MIRROR': mirror_url(),
    })
    manifest, catalog, _, _ = mirror_info()
    if manifest:
        env['VETRO_MIRROR_MANIFEST'] = f'{mirror_url()}/{manifest}'
        env['VETRO_MIRROR_CATALOG'] = f'{mirror_url()}/{catalog}'
        env['VETRO_MIRROR_QUERY'] = f"manifest={env['VETRO_MIRROR_MANIFEST']}&catalog={env['VETRO_MIRROR_CATALOG']}"
    return env


def supervise(job_id):
    """The job's supervisor (a daemon): waits for its turn, runs it, cleans up."""
    d = job_dir(job_id)
    logf = open(os.path.join(d, 'log'), 'a', buffering=1)

    def log(s):
        logf.write(f'[vm-run {time.strftime("%H:%M:%S")}] {s}\n')

    child = None
    lock_fd = None
    stop = {'sig': None}

    def on_signal(sig, _frame):
        stop['sig'] = sig

    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, on_signal)

    t = read_ticket(job_id)
    t['pid'] = os.getpid()
    t['pid_start'] = proc_start(os.getpid())
    with Mutex():
        write_ticket(t)
    log(f"queued: {t['class']} job of {t['owner']}, timeout {t['timeout_min']} min: {t['cmd']}")
    last_why = None
    held = None  # the measure lock, taken by waiting on it outside the mutex
    while True:
        if stop['sig'] or os.path.exists(os.path.join(d, 'cancel')):
            with Mutex():
                finish(read_ticket(job_id), 130, 'cancelled while waiting' if not stop['sig'] else f'signal {stop["sig"]} while waiting')
            log('withdrawn from the queue')
            return 130
        if t.get('max_wait_min') and now() - t['created'] > t['max_wait_min'] * 60:
            with Mutex():
                finish(read_ticket(job_id), EXIT_REFUSED, f"waited more than {t['max_wait_min']} min")
            log(f"gave up: waited more than {t['max_wait_min']} min")
            return EXIT_REFUSED
        blocked = False
        with Mutex():
            gc()
            ts = tickets()
            ours = {x.get('pid') for x in ts}
            _, legacy_waiting = legacy_locks(ours)
            t = read_ticket(job_id)
            # Holding the lock already (we were waiting on it before an old-style flock asked): our turn.
            ok, why = admissible(t, ts, [] if held is not None else legacy_waiting)
            if ok:
                lock_fd = held if held is not None else take_measure_lock(t['class'])
                held = None
                if lock_fd is None:
                    holders, _ = legacy_locks(ours)
                    ok, why = False, 'the measure lock is held outside the queue: ' + (', '.join(f'pid {p} ({cmdline(p)[:80]})' for p, _ in holders) or '?')
                    blocked = True
            elif held is not None:
                os.close(held)
                held = None
            if ok:
                slot = free_slot(ts)
                if t['class'] == 'timing':
                    t['port'], t['ports'] = TIMING_PORT, [PORT_BASE - 100, PORT_BASE - 1]
                else:
                    base = PORT_BASE + 100 * slot
                    t['port'], t['ports'] = base, [base, base + 99]
                t.update(state='running', started=now(), slot=slot, why='')
                write_ticket(t)
            elif why != t.get('why'):
                t['why'] = why
                write_ticket(t)
        if ok:
            break
        if why != last_why:
            log(f'waiting: {why}')
            last_why = why
        if blocked:
            # First in the queue, kept out only by an old-style flock: wait on the lock
            # itself, so the kernel wakes us when it is released and a script that takes
            # it again at once does not always win against our polling.
            held = wait_measure_lock(t['class'], 5)
        else:
            time.sleep(POLL)

    waited = t['started'] - t['created']
    log(f"started after {fmt_dur(waited)} in the queue; ports {t['ports'][0]}-{t['ports'][1]} (VETRO_RUN_PORT={t['port']}), tmp {t['tmp']}")
    if not mirror_start():
        log(f'note: the mirror server is not running ({MIRROR_DIR} missing or not synced: tools/remote/vm-run.sh mirror sync)')
    os.makedirs(t['tmp'], exist_ok=True)
    # From here on, orphans of the job are re-parented to us, so none escapes the cleanup.
    try:
        ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
    except OSError:
        pass
    code, reason = None, None
    try:
        child = subprocess.Popen(t['argv'], cwd=t['cwd'], env=job_env(t), stdin=subprocess.DEVNULL,
                                 stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
        t['sid'] = child.pid
        with Mutex():
            cur = read_ticket(job_id)
            cur['sid'] = child.pid
            cur['child'] = child.pid
            write_ticket(cur)
        deadline = t['started'] + t['timeout_min'] * 60
        while True:
            rc = child.poll()
            if rc is not None:
                code, reason = (rc if rc >= 0 else 128 - rc), 'exited'
                break
            if stop['sig']:
                code, reason = 128 + stop['sig'], f'signal {stop["sig"]} to the supervisor'
                break
            if os.path.exists(os.path.join(d, 'cancel')):
                code, reason = 130, 'cancelled while running'
                break
            if now() > deadline:
                code, reason = EXIT_TIMEOUT, f"timeout: still running after {t['timeout_min']} min, killed"
                break
            reap_others(child.pid)
            time.sleep(POLL)
    except OSError as e:
        code, reason = 127, f'could not start: {e}'
    finally:
        log(f'{reason or "ended"}: exit {code}')
        n = kill_job(job_id, root=os.getpid(), sid=t.get('sid'), log=log)
        if child and child.poll() is None:
            child.wait()
        reap()
        shutil.rmtree(t['tmp'], ignore_errors=True)
        log(f"cleaned up ({n} leftover processes stopped, {t['tmp']} removed); ran {fmt_dur(now() - t['started'])}")
        with Mutex():
            finish(read_ticket(job_id), code if code is not None else 1, reason or 'error')
        if lock_fd is not None:
            os.close(lock_fd)
    return code


def reap_others(keep):
    """Collect adopted orphans' zombies without touching the job's main child."""
    procs = all_procs()
    me = os.getpid()
    for p, (pp, _) in procs.items():
        if pp == me and p != keep:
            try:
                os.waitpid(p, os.WNOHANG)
            except ChildProcessError:
                pass


def daemonize(job_id):
    """Forks the supervisor off as a daemon (its own session; no terminal, no ssh needed)."""
    pid = os.fork()
    if pid:
        os.waitpid(pid, 0)
        return
    os.setsid()
    if os.fork():
        os._exit(0)
    fd = os.open(os.devnull, os.O_RDWR)
    for i in (0, 1, 2):
        os.dup2(fd, i)
    try:
        rc = supervise(job_id)
    except Exception as e:  # noqa: BLE001 - the daemon records any failure
        try:
            with open(os.path.join(job_dir(job_id), 'log'), 'a') as f:
                f.write(f'[vm-run] supervisor error: {e!r}\n')
            with Mutex():
                t = read_ticket(job_id)
                if t:
                    finish(t, 1, f'supervisor error: {e!r}')
        except Exception:  # noqa: BLE001
            pass
        rc = 1
    os._exit(rc or 0)


def owner_jobs(owner, ts):
    return [x for x in ts if x['owner'] == owner]


def precheck(owner, cwd):
    """(Under the mutex.) Why a submit would be refused, or None."""
    gc()
    ts = tickets()
    w = [x for x in owner_jobs(owner, ts) if x['state'] == 'waiting']
    if w:
        return (f"{owner} already has a job waiting ({w[0]['id']}, {w[0]['class']}, queued at {fmt_time(w[0]['created'])}): "
                f"one waiting job per owner. Wait for it to start, or withdraw it: vm-run.sh cancel {owner}")
    if cwd:
        busy = [x for x in ts if x['state'] in ('waiting', 'running') and os.path.realpath(x['cwd']) == os.path.realpath(cwd)]
        if busy:
            b = busy[0]
            return (f"{b['owner']}'s job {b['id']} ({b['state']}) uses {cwd}: syncing the worktree now would change its files "
                    f'under it. Wait for it, or run with --no-sync.')
    return None


def submit(a):
    if a.cls not in CLASSES:
        sys.exit(f'class must be one of {", ".join(CLASSES)}')
    if not a.owner or not all(c.isalnum() or c in '-_.' for c in a.owner) or len(a.owner) > 40:
        sys.exit('owner: letters, digits, - _ . (at most 40)')
    if not (0 < a.timeout <= MAX_TIMEOUT_MIN):
        sys.exit(f'timeout: minutes, 1 to {MAX_TIMEOUT_MIN}')
    if not a.command:
        sys.exit('no command (after --)')
    if a.weight < 1 or a.weight > slots():
        sys.exit(f'weight: 1 to {slots()} functional slots')
    cwd = os.path.abspath(a.cwd or os.getcwd())
    with Mutex():
        why = precheck(a.owner, None)
        if why:
            print(f'vm-run: refused: {why}', file=sys.stderr)
            return EXIT_REFUSED
        seq = next_seq()
        job_id = f'{seq:05d}-{a.owner}'
        d = job_dir(job_id)
        os.makedirs(d)
        t = {
            'id': job_id, 'seq': seq, 'owner': a.owner, 'class': a.cls, 'argv': a.command,
            'cmd': ' '.join(a.command), 'cwd': cwd, 'timeout_min': a.timeout, 'max_wait_min': a.max_wait,
            'weight': a.weight if a.cls == 'functional' else slots(),
            'created': now(), 'started': None, 'state': 'waiting', 'why': '', 'pid': None, 'pid_start': None,
            'tmp': os.path.join(d, 'tmp'), 'log': os.path.join(d, 'log'), 'version': VERSION,
        }
        write_ticket(t)
        open(t['log'], 'a').close()
    daemonize(job_id)
    # The supervisor writes its pid within moments; until then gc() must not take it for dead.
    for _ in range(100):
        t = read_ticket(job_id)
        if not t or t.get('pid'):
            break
        time.sleep(0.05)
    print(f'vm-run: job {job_id} queued ({a.cls}, owner {a.owner}, timeout {a.timeout} min); log {os.path.join(d, "log")}', file=sys.stderr)
    if a.detach:
        print(job_id)
        return 0
    return follow(job_id)


def find_job(ref):
    """A job id, or an owner's newest job (waiting, running or done)."""
    for base in (JOBS, DONE):
        if os.path.isdir(os.path.join(base, ref)):
            return ref
    cands = []
    for base in (JOBS, DONE):
        try:
            cands += [n for n in os.listdir(base) if n.split('-', 1)[1:] == [ref]]
        except OSError:
            pass
    return max(cands) if cands else None


def follow(ref):
    """Prints a job's log as it grows until it ends; returns its exit code."""
    job_id = find_job(ref)
    if not job_id:
        print(f'vm-run: no job {ref}', file=sys.stderr)
        return 2
    pos = 0
    while True:
        base = job_dir(job_id) if os.path.isdir(job_dir(job_id)) else os.path.join(DONE, job_id)
        try:
            with open(os.path.join(base, 'log'), 'rb') as f:
                f.seek(pos)
                data = f.read()
                pos += len(data)
                if data:
                    sys.stdout.buffer.write(data)
                    sys.stdout.flush()
        except OSError:
            pass
        ex = os.path.join(DONE, job_id, 'exit')
        if os.path.exists(ex) and base == os.path.join(DONE, job_id):
            try:
                with open(os.path.join(base, 'log'), 'rb') as f:
                    f.seek(pos)
                    sys.stdout.buffer.write(f.read())
                    sys.stdout.flush()
            except OSError:
                pass
            return json.load(open(ex))['exit']
        if not os.path.isdir(job_dir(job_id)) and not os.path.isdir(os.path.join(DONE, job_id)):
            return 1
        with Mutex():
            gc()
        time.sleep(1)


def cancel(ref, running):
    """Withdraws one job (REF a job id) or an owner's jobs (REF an owner): waiting ones, running ones with --running."""
    with Mutex():
        gc()
        ts = tickets()
        by_id = [x for x in ts if x['id'] == ref]
        ts = by_id or owner_jobs(ref, ts)
        ts = [x for x in ts if x['state'] == 'waiting' or (running and x['state'] == 'running')]
        for x in ts:
            open(os.path.join(job_dir(x['id']), 'cancel'), 'w').close()
    if not ts:
        what = f'job {ref} is not' if by_id else f'{ref} has no'
        print(f'vm-run: {what} waiting' + (' or running' if running else '') + (' job' if not by_id else '') +
              ('' if running else ' (a running one is stopped with --running)'))
        return 1
    for x in ts:
        print(f"vm-run: {x['id']} ({x['class']}, {x['state']}) withdrawn")
    return 0


def bump(job_id):
    """Moves one waiting job to the front of the queue, unless that could break the rules."""
    with Mutex():
        gc()
        ts = tickets()
        t = next((x for x in ts if x['id'] == job_id), None)
        if not t or t['state'] != 'waiting':
            print(f'vm-run: refused: {job_id} is not a waiting job', file=sys.stderr)
            return 1
        ahead = [x for x in ts if x['state'] == 'waiting' and order(x) < order(t)]
        why = None
        if any(x['class'] == 'timing' for x in ts if x['state'] == 'running'):
            why = 'a timing job is running'
        elif any(x['class'] == 'timing' for x in ahead):
            why = 'a timing job waits ahead of it (the turnstile: nothing passes a waiting timing job)'
        elif any(x.get('version', 0) < 5 for x in ahead):
            # Their supervisors run code before version 5: they keep arrival order and would not see the bump.
            why = 'a job ahead of it was queued by an older queue version that does not know about bump'
        if why:
            print(f'vm-run: refused: {why}', file=sys.stderr)
            return EXIT_REFUSED
        if ahead:
            t['order'] = min(order(x) for x in ahead) - 1
            write_ticket(t)
    print(f"vm-run: {job_id} moved to the front ({len(ahead)} job(s) passed)")
    return 0


def mirror_status():
    try:
        with open(os.path.join(MIRROR_DIR, '.mirror', 'state.json')) as f:
            s = json.load(f)
    except (OSError, ValueError):
        print(f'{MIRROR_DIR}: not synced (tools/remote/vm-run.sh mirror sync)')
        return 1
    files = s.get('files', {})
    size = sum(f['size'] for f in files.values())
    print(f"{MIRROR_DIR}: image {s.get('version')}, synced {s.get('syncedAt')}, {len(files)} files verified ({size / 2**30:.2f} GiB)")
    for ph in s.get('phones', []):
        print(f"  {ph['info']}" + (f" -> {ph['base']}" if ph.get('base') else f" ({ph.get('profile')}, {ph.get('cpus')} cores{', ' + ph['app'] if ph.get('app') else ''})"))
    print(f"server {mirror_url()}: {'up' if mirror_up() else 'down (started with the next job, or: vm-queue.py mirror-start)'}")
    if s.get('manifest'):
        print(f"page address options: manifest={mirror_url()}/{s['manifest']}&catalog={mirror_url()}/{s['catalog']}")
    return 0


def status():
    with Mutex():
        gc()
        ts = tickets()
    ours = {x.get('pid') for x in ts}
    holders, waiters = legacy_locks(ours)
    t = now()
    load = open('/proc/loadavg').read().split()[:3]
    mem = {l.split(':')[0]: int(l.split()[1]) for l in open('/proc/meminfo')}
    print(f"VM: load {' '.join(load)}, {os.cpu_count()} threads, memory available {mem['MemAvailable'] / 2**20:.1f} of {mem['MemTotal'] / 2**20:.1f} GiB; functional slots {slots()}")
    running = [x for x in ts if x['state'] == 'running']
    waiting = [x for x in ts if x['state'] == 'waiting']
    print(f'running ({len(running)}):' if running else 'running: none')
    for x in running:
        left = x['started'] + x['timeout_min'] * 60 - t
        w = f" x{x['weight']}" if x['class'] == 'functional' and x.get('weight', 1) > 1 else ''
        print(f"  {x['id']:<24} {x['class'] + w:<10} {x['owner']:<16} since {fmt_time(x['started'])} ({fmt_dur(t - x['started'])}, "
              f"killed in {fmt_dur(max(0, left))}) ports {x['ports'][0]}-{x['ports'][1]}  {x['cmd'][:100]}")
    print(f'waiting ({len(waiting)}), in order:' if waiting else 'waiting: none')
    for x in waiting:
        print(f"  {x['id']:<24} {x['class']:<10} {x['owner']:<16} since {fmt_time(x['created'])} ({fmt_dur(t - x['created'])})  {x['cmd'][:100]}")
        if x.get('why'):
            print(f"  {'':<24} ({x['why']})")
    for p, mode in holders:
        print(f"outside the queue, holding {MEASURE_LOCK} ({'exclusive' if mode == 'WRITE' else 'shared'}): pid {p} {cmdline(p)[:120]}")
    for p, _ in waiters:
        print(f'outside the queue, waiting for {MEASURE_LOCK} (exclusive): pid {p} {cmdline(p)[:120]}')
    manifest, _, version, synced = mirror_info()
    print(f"mirror: {MIRROR_DIR} {'image ' + version + ', synced ' + synced if version else 'not synced'}; server {mirror_url()} {'up' if mirror_up() else 'down (started with the next job)'}")
    return 0


def main():
    p = argparse.ArgumentParser(prog='vm-queue.py', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('submit')
    s.add_argument('--class', dest='cls', required=True)
    s.add_argument('--owner', required=True)
    s.add_argument('--timeout', type=float, required=True, help='hard limit in minutes')
    s.add_argument('--max-wait', type=float, default=None, help='give up after this many minutes in the queue')
    s.add_argument('--weight', type=int, default=1, help='functional slots the job takes (a phone with 4 cores online: 2)')
    s.add_argument('--cwd')
    s.add_argument('--detach', action='store_true')
    s.add_argument('command', nargs=argparse.REMAINDER)
    sub.add_parser('status')
    c = sub.add_parser('cancel')
    c.add_argument('ref', help='a job id or an owner')
    c.add_argument('--running', action='store_true')
    bp = sub.add_parser('bump')
    bp.add_argument('id')
    f = sub.add_parser('follow')
    f.add_argument('ref')
    pc = sub.add_parser('precheck')
    pc.add_argument('--owner', required=True)
    pc.add_argument('--cwd')
    sub.add_parser('mirror-start')
    sub.add_parser('mirror-stop')
    sub.add_parser('mirror-status')
    sub.add_parser('version')
    a = p.parse_args()
    os.makedirs(JOBS, exist_ok=True)
    if a.cmd == 'submit':
        if a.command and a.command[0] == '--':
            a.command = a.command[1:]
        return submit(a)
    if a.cmd == 'status':
        return status()
    if a.cmd == 'cancel':
        return cancel(a.ref, a.running)
    if a.cmd == 'bump':
        return bump(a.id)
    if a.cmd == 'follow':
        try:
            return follow(a.ref)
        except KeyboardInterrupt:
            print('\nvm-run: stopped following; the job goes on (vm-run.sh follow / cancel)', file=sys.stderr)
            return 130
    if a.cmd == 'precheck':
        with Mutex():
            why = precheck(a.owner, a.cwd)
        if why:
            print(f'vm-run: refused: {why}', file=sys.stderr)
            return EXIT_REFUSED
        return 0
    if a.cmd == 'mirror-start':
        ok = mirror_start()
        print(f"mirror server {mirror_url()}: {'up' if ok else 'not started (' + MIRROR_DIR + ' missing?)'}")
        return 0 if ok else 1
    if a.cmd == 'mirror-status':
        return mirror_status()
    if a.cmd == 'mirror-stop':
        out = subprocess.run(['pkill', '-f', f'mirror-serve.mjs --root {MIRROR_DIR} --port {MIRROR_PORT}'])
        return 0 if out.returncode in (0, 1) else 1
    if a.cmd == 'version':
        print(VERSION)
        return 0
    return 2


if __name__ == '__main__':
    sys.exit(main())
