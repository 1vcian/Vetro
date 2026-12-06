#!/usr/bin/env python3
"""Tests of the build VM's job queue (tools/remote/vm-queue.py) with dummy
jobs (sleeps), in a lock directory of their own: they disturb nothing else on
the machine. Linux only (/proc, flock).

    python3 tests/remote/test_vm_queue.py [-v] [TestQueue.test_name]

Covers: N functional jobs at once and never more; a timing job alone; a
waiting timing job not starved by a stream of functional ones; timing jobs in
arrival order; one waiting job per owner; the hard timeout killing the job's
whole tree (setsid'd and double-forked children too) and removing its
temporary directory; cancel; status; the job's environment; old-style
`flock` users of the measure lock excluded both ways; a supervisor killed with
SIGKILL cleaned up after by the next queue operation; backfill (a later
functional job in an idle slot, never delaying a job ahead, never passing a
timing job), also beside supervisors of the previous queue version
(tests/remote/fixtures/vm-queue-v4.py, the code those run); cancel by job id;
bump. TestPlan checks the admission rule itself on made-up queues.
"""

import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
QUEUE = os.environ.get('VM_QUEUE', os.path.join(ROOT, 'tools', 'remote', 'vm-queue.py'))
# The queue as version 4 (the code its supervisors run until they end): for the mixed state.
QUEUE_V4 = os.path.join(ROOT, 'tests', 'remote', 'fixtures', 'vm-queue-v4.py')


def read(path):
    with open(path) as f:
        return f.read()


def read_json(path):
    return json.loads(read(path))


class TestQueue(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='vmq-test-')
        self.state = os.path.join(self.dir, 'state')
        self.lock = os.path.join(self.dir, 'measure.lock')
        self.events = os.path.join(self.dir, 'events')
        open(self.events, 'w').close()
        self.env = dict(os.environ, VM_RUN_DIR=self.state, VM_RUN_MEASURE_LOCK=self.lock, VM_RUN_POLL='0.2',
                        VM_RUN_GRACE='2', VM_RUN_SLOTS='3', VETRO_MIRROR_DIR=os.path.join(self.dir, 'no-mirror'),
                        VM_RUN_MIRROR_PORT='1')
        self.legacy = []

    def tearDown(self):
        for p in self.legacy:
            if p.poll() is None:
                p.kill()
                p.wait()
        # Stop every job left (a failed test) before removing the directory.
        q = self.run_q('status')
        for line in q.stdout.splitlines():
            parts = line.split()
            if parts and '-' in parts[0] and parts[0][:5].isdigit():
                self.run_q('cancel', parts[0].split('-', 1)[1], '--running')
        self.wait_idle(30)
        shutil.rmtree(self.dir, ignore_errors=True)

    # ---------------------------------------------------------------- helpers

    def run_q(self, *args, timeout=60):
        return subprocess.run([sys.executable, QUEUE, *args], env=self.env, capture_output=True, text=True, timeout=timeout)

    def job_script(self, name, secs):
        return ['sh', '-c', f'echo "start {name} $(date +%s.%N)" >> {self.events}; sleep {secs}; echo "end {name} $(date +%s.%N)" >> {self.events}']

    def submit(self, cls, owner, cmd, timeout='5', extra=(), queue=None):
        if queue:
            return subprocess.run([sys.executable, queue, 'submit', '--class', cls, '--owner', owner, '--timeout', timeout,
                                   '--detach', '--cwd', self.dir, *extra, '--', *cmd],
                                  env=self.env, capture_output=True, text=True, timeout=60)
        r = self.run_q('submit', '--class', cls, '--owner', owner, '--timeout', timeout, '--detach', '--cwd', self.dir, *extra, '--', *cmd)
        return r

    def submit_ok(self, cls, owner, cmd, **kw):
        r = self.submit(cls, owner, cmd, **kw)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def tickets(self):
        out = []
        jobs = os.path.join(self.state, 'jobs')
        for n in os.listdir(jobs) if os.path.isdir(jobs) else []:
            try:
                out.append(read_json(os.path.join(jobs, n, 'ticket.json')))
            except (OSError, ValueError):
                pass
        return out

    def done(self, job_id):
        try:
            return read_json(os.path.join(self.state, 'done', job_id, 'exit'))
        except (OSError, ValueError):
            return None

    def wait_done(self, job_id, secs=60):
        end = time.time() + secs
        while time.time() < end:
            d = self.done(job_id)
            if d:
                return d
            time.sleep(0.2)
        self.fail(f'{job_id} not done in {secs} s; log:\n' + self.log(job_id))

    def wait_idle(self, secs=60):
        end = time.time() + secs
        while time.time() < end:
            if not [t for t in self.tickets() if t['state'] in ('waiting', 'running')]:
                return
            time.sleep(0.2)

    def log(self, job_id):
        for base in ('jobs', 'done'):
            p = os.path.join(self.state, base, job_id, 'log')
            if os.path.exists(p):
                return read(p)
        return '(no log)'

    def intervals(self):
        """{name: [start, end]} from the jobs' events."""
        out = {}
        for line in read(self.events).splitlines():
            kind, name, t = line.split()
            out.setdefault(name, [None, None])[0 if kind == 'start' else 1] = float(t)
        return out

    @staticmethod
    def max_overlap(iv):
        points = sorted([(s, 1) for s, e in iv] + [(e, -1) for s, e in iv], key=lambda x: (x[0], x[1]))
        n = best = 0
        for _, d in points:
            n += d
            best = max(best, n)
        return best

    def wait_for(self, pred, secs=20, what='condition'):
        end = time.time() + secs
        while time.time() < end:
            if pred():
                return
            time.sleep(0.1)
        self.fail(f'{what}: not within {secs} s')

    def running(self):
        return sorted(t['owner'] for t in self.tickets() if t['state'] == 'running')

    # ---------------------------------------------------------------- tests

    def test_functional_slots(self):
        ids = [self.submit_ok('functional', f'f{i}', self.job_script(f'f{i}', 3)) for i in range(5)]
        self.wait_for(lambda: len(self.running()) == 3, what='three running')
        time.sleep(1)
        self.assertEqual(len(self.running()), 3, 'never more than three')
        for i in ids:
            self.assertEqual(self.wait_done(i)['exit'], 0)
        iv = self.intervals()
        self.assertEqual(len(iv), 5)
        self.assertEqual(self.max_overlap(list(iv.values())), 3)
        # Arrival order: f3 and f4 started after the first three.
        self.assertGreater(min(iv['f3'][0], iv['f4'][0]), max(iv['f0'][0], iv['f1'][0], iv['f2'][0]))

    def test_weight(self):
        heavy = self.submit_ok('functional', 'heavy', self.job_script('heavy', 3), extra=('--weight', '2'))
        self.wait_for(lambda: self.running() == ['heavy'], what='heavy running')
        ids = [self.submit_ok('functional', f'w{i}', self.job_script(f'w{i}', 1)) for i in range(2)]
        for j in [heavy, *ids]:
            self.assertEqual(self.wait_done(j)['exit'], 0)
        iv = self.intervals()
        # Two slots + one: w0 beside heavy, w1 only after one of them ended.
        self.assertLess(iv['w0'][0], iv['heavy'][1])
        self.assertGreaterEqual(iv['w1'][0], min(iv['heavy'][1], iv['w0'][1]))
        self.assertNotEqual(self.submit('functional', 'too-heavy', ['true'], extra=('--weight', '4')).returncode, 0)

    def test_timing_excludes_and_turnstile(self):
        f1 = self.submit_ok('functional', 'a', self.job_script('f1', 3))
        self.wait_for(lambda: self.running() == ['a'], what='f1 running')
        t1 = self.submit_ok('timing', 'b', self.job_script('t1', 2))
        time.sleep(0.5)
        f2 = self.submit_ok('functional', 'c', self.job_script('f2', 1))  # arrives after the timing job: waits behind it
        t2 = self.submit_ok('timing', 'd', self.job_script('t2', 1))
        for j in (f1, t1, f2, t2):
            self.assertEqual(self.wait_done(j)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertGreaterEqual(iv['t1'][0], iv['f1'][1], 'timing started before the functional job ended')
        self.assertGreaterEqual(iv['f2'][0], iv['t1'][1], 'a later functional job overtook the waiting timing job')
        self.assertGreaterEqual(iv['t2'][0], iv['f2'][1], 'timing jobs and the turnstile: arrival order')
        self.assertEqual(self.max_overlap([iv['t1'], iv['f1'], iv['f2']]), 1)

    def test_no_starvation(self):
        # Three owners keep two to three functional jobs in the queue at all times; a timing job arrives.
        stop = time.time() + 14
        started_timing = {}
        t_id = None
        n = 0
        submitted_at = None
        while time.time() < stop:
            for o in ('s1', 's2', 's3'):
                if not [t for t in self.tickets() if t['owner'] == o and t['state'] == 'waiting']:
                    r = self.submit('functional', o, self.job_script(f'{o}-{n}', 2))
                    n += 1
                    self.assertIn(r.returncode, (0, 75))
            if t_id is None and time.time() > stop - 11:
                t_id = self.submit_ok('timing', 'tm', self.job_script('tm', 1))
                submitted_at = time.time()
            if t_id and 'start' not in started_timing:
                if any(t['id'] == t_id and t['state'] == 'running' for t in self.tickets()) or self.done(t_id):
                    started_timing['start'] = time.time()
            time.sleep(0.1)
        self.assertEqual(self.wait_done(t_id)['exit'], 0)
        self.wait_idle()
        iv = self.intervals()
        tm = iv.pop('tm')
        # Ran alone, within one functional job's length (+ polling) of arriving.
        for name, (s, e) in iv.items():
            if s is None or e is None:
                continue
            self.assertTrue(e <= tm[0] or s >= tm[1], f'{name} overlapped the timing job')
        self.assertLess(tm[0] - submitted_at, 2 + 2.5, 'the timing job waited longer than the running functional jobs')

    def test_one_waiting_job_per_owner(self):
        t = self.submit_ok('timing', 'holder', self.job_script('hold', 3))
        self.wait_for(lambda: self.running() == ['holder'], what='holder running')
        a = self.submit_ok('functional', 'agent', self.job_script('a1', 0.1))
        r = self.submit('functional', 'agent', self.job_script('a2', 0.1))
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('one waiting job per owner', r.stderr)
        r = self.run_q('precheck', '--owner', 'agent')
        self.assertEqual(r.returncode, 75)
        # Another owner is not refused; the owner may queue again once its job has started.
        b = self.submit_ok('functional', 'other', self.job_script('b1', 0.1))
        for j in (t, a, b):
            self.assertEqual(self.wait_done(j)['exit'], 0)
        self.assertEqual(self.run_q('precheck', '--owner', 'agent').returncode, 0)

    def test_precheck_busy_worktree(self):
        j = self.submit_ok('functional', 'x', self.job_script('x', 2))
        r = self.run_q('precheck', '--owner', 'y', '--cwd', self.dir)
        self.assertEqual(r.returncode, 75)
        self.assertIn('--no-sync', r.stderr)
        self.wait_done(j)

    def test_timeout_kills_tree_and_tmp(self):
        mark = f'{os.getpid() % 1000}{int(time.time()) % 1000}'
        script = (f'echo "$VETRO_RUN_TMP" > {self.dir}/tmpdir; mkdir -p "$VETRO_RUN_TMP/x"; '
                  f'sleep 7{mark}1 & setsid sleep 7{mark}2 & (setsid sh -c "sleep 7{mark}3 &" ) ; '
                  f'nohup sleep 7{mark}4 >/dev/null 2>&1 & '
                  f'trap "" TERM; sleep 7{mark}5')
        j = self.submit_ok('functional', 'slow', ['sh', '-c', script], timeout='0.05')  # 3 s
        d = self.wait_done(j, 40)
        self.assertEqual(d['exit'], 124, self.log(j))
        self.assertIn('timeout', d['reason'])
        tmp = read(os.path.join(self.dir, 'tmpdir')).strip()
        self.assertTrue(tmp)
        self.assertFalse(os.path.exists(tmp), 'temporary directory left')
        left = subprocess.run(['pgrep', '-f', f'sleep 7{mark}'], capture_output=True, text=True).stdout.split()
        self.assertEqual(left, [], 'processes of the job left running')
        # The lock is free again: a timing job can take it at once.
        t = self.submit_ok('timing', 'next', self.job_script('next', 0.1))
        self.assertEqual(self.wait_done(t, 10)['exit'], 0)

    def test_exit_code_and_cleanup_after_normal_exit(self):
        mark = f'{os.getpid() % 1000}{int(time.time()) % 1000}'
        j = self.submit_ok('functional', 'bg', ['sh', '-c', f'setsid sleep 8{mark}1 & exit 3'])
        d = self.wait_done(j)
        self.assertEqual(d['exit'], 3)
        self.assertIn('sleep x1', self.log(j), 'the leftovers are named in the log')
        time.sleep(0.5)
        self.assertEqual(subprocess.run(['pgrep', '-f', f'sleep 8{mark}1'], capture_output=True).stdout, b'')

    def test_environment(self):
        out = os.path.join(self.dir, 'env')
        j = self.submit_ok('functional', 'envy', ['sh', '-c', f'env | grep -E "^(VETRO_RUN|TMPDIR|VETRO_MIRROR)" > {out}; '
                                                              f'test -d "$VETRO_RUN_TMP" && test "$TMPDIR" = "$VETRO_RUN_TMP"'])
        self.assertEqual(self.wait_done(j)['exit'], 0, self.log(j))
        env = dict(line.split('=', 1) for line in read(out).splitlines())
        self.assertEqual(env['VETRO_RUN_OWNER'], 'envy')
        self.assertEqual(env['VETRO_RUN_CLASS'], 'functional')
        self.assertEqual(env['VETRO_RUN_ID'], j)
        self.assertEqual(env['VETRO_RUN_PORT'], '20000')
        self.assertEqual(env['VETRO_RUN_PORTS'], '20000-20099')
        self.assertTrue(env['VETRO_MIRROR'].startswith('http://127.0.0.1:'))
        t = self.submit_ok('timing', 'envy', ['sh', '-c', f'echo $VETRO_RUN_PORT > {out}'])
        self.wait_done(t)
        self.assertEqual(read(out).strip(), '8080')

    def test_ports_differ_between_concurrent_jobs(self):
        outs = [os.path.join(self.dir, f'port{i}') for i in range(3)]
        ids = [self.submit_ok('functional', f'p{i}', ['sh', '-c', f'echo $VETRO_RUN_PORTS > {outs[i]}; sleep 2']) for i in range(3)]
        for j in ids:
            self.wait_done(j)
        ports = sorted(read(o).strip() for o in outs)
        self.assertEqual(ports, ['20000-20099', '20100-20199', '20200-20299'])

    def test_cancel_and_status(self):
        t = self.submit_ok('timing', 'busy', self.job_script('busy', 3))
        self.wait_for(lambda: self.running() == ['busy'], what='busy running')
        w = self.submit_ok('functional', 'waiter', ['sh', '-c', 'echo ran-$((20 + 22))'])
        s = self.run_q('status').stdout
        self.assertIn('running (1)', s)
        self.assertIn('busy', s)
        self.assertIn('waiting (1)', s)
        self.assertIn('waiter', s)
        self.assertIn('a timing job is running', s.replace('1 job(s) running', 'a timing job is running'))
        r = self.run_q('cancel', 'waiter')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.wait_done(w)['exit'], 130)
        self.assertNotIn('ran-42', self.log(w))
        self.assertEqual(self.run_q('cancel', 'nobody').returncode, 1)
        # cancel --running stops a running job.
        r = self.run_q('cancel', 'busy', '--running')
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.wait_done(t)['exit'], 130)

    def test_follow_returns_exit_code(self):
        r = self.run_q('submit', '--class', 'functional', '--owner', 'fg', '--timeout', '1', '--cwd', self.dir, '--', 'sh', '-c', 'echo hello-from-job; exit 7')
        self.assertEqual(r.returncode, 7)
        self.assertIn('hello-from-job', r.stdout)

    def test_legacy_flock_holder_blocks_jobs(self):
        p = subprocess.Popen(['flock', self.lock, 'sleep', '3'])
        self.legacy.append(p)
        time.sleep(0.3)
        t0 = time.time()
        j = self.submit_ok('functional', 'after-legacy', self.job_script('al', 0.1))
        time.sleep(1)
        self.assertIn('held outside the queue', self.run_q('status').stdout)
        self.wait_done(j)
        self.assertGreaterEqual(self.intervals()['al'][0], t0 + 2.4)

    def test_legacy_flock_waits_for_jobs_and_turnstile(self):
        f = self.submit_ok('functional', 'f', self.job_script('f', 3))
        self.wait_for(lambda: self.running() == ['f'], what='f running')
        # Our functional job holds the lock shared: an old-style flock cannot take it.
        self.assertNotEqual(subprocess.run(['flock', '-n', self.lock, 'true']).returncode, 0)
        p = subprocess.Popen(['sh', '-c', f'flock {self.lock} sh -c \'echo "start legacy $(date +%s.%N)" >> {self.events}; sleep 1; echo "end legacy $(date +%s.%N)" >> {self.events}\''])
        self.legacy.append(p)
        time.sleep(0.5)
        g = self.submit_ok('functional', 'g', self.job_script('g', 0.5))  # behind the waiting old-style flock
        self.assertIn('old-style exclusive flock', self.run_q('status').stdout)
        p.wait(timeout=30)
        for j in (f, g):
            self.wait_done(j)
        iv = self.intervals()
        self.assertGreaterEqual(iv['legacy'][0], iv['f'][1])
        self.assertGreaterEqual(iv['g'][0], iv['legacy'][1], 'a functional job overtook a waiting old-style flock')

    def test_legacy_flock_chain_does_not_starve_jobs(self):
        # An old-style script that takes the lock again the moment it releases it.
        p = subprocess.Popen(['sh', '-c', f'while :; do flock {self.lock} sleep 1; done'])
        self.legacy.append(p)
        time.sleep(0.5)
        t0 = time.time()
        j = self.submit_ok('functional', 'patient', self.job_script('pt', 0.1))
        k = self.submit_ok('timing', 'patient-t', self.job_script('ptt', 0.1))
        self.wait_done(j, 20)
        self.wait_done(k, 20)
        iv = self.intervals()
        self.assertLess(iv['pt'][0] - t0, 3, 'a functional job starved by a chain of old-style flocks')
        self.assertLess(iv['ptt'][0] - t0, 5, 'a timing job starved by a chain of old-style flocks')

    def test_timing_job_holds_lock_exclusively(self):
        t = self.submit_ok('timing', 't', self.job_script('t', 2))
        self.wait_for(lambda: self.running() == ['t'], what='t running')
        self.assertNotEqual(subprocess.run(['flock', '-n', '-s', self.lock, 'true']).returncode, 0)
        self.wait_done(t)
        self.assertEqual(subprocess.run(['flock', '-n', self.lock, 'true']).returncode, 0)

    def test_killed_supervisor_is_cleaned_up(self):
        mark = f'{os.getpid() % 1000}{int(time.time()) % 1000}'
        j = self.submit_ok('functional', 'victim', ['sh', '-c', f'sleep 9{mark}1'], timeout='10')
        self.wait_for(lambda: self.running() == ['victim'], what='victim running')
        time.sleep(0.5)
        sup = [t for t in self.tickets() if t['id'] == j][0]['pid']
        os.kill(sup, signal.SIGKILL)
        time.sleep(0.5)
        self.run_q('status')  # any queue operation notices
        d = self.wait_done(j, 20)
        self.assertEqual(d['exit'], 137)
        self.assertIn('lost', d['reason'])
        self.assertEqual(subprocess.run(['pgrep', '-f', f'sleep 9{mark}1'], capture_output=True).stdout, b'')
        self.assertEqual(subprocess.run(['flock', '-n', self.lock, 'true']).returncode, 0, 'lock not released')

    def test_zombie_is_not_alive(self):
        # An unreaped dead child (state Z, e.g. adopted by a subreaper) still
        # has /proc/<pid>/stat with its start time, and must count as gone.
        q = load_queue()
        p = subprocess.Popen(['sleep', '30'])
        try:
            start = q.proc_start(p.pid)
            self.assertIsNotNone(start)
            self.assertTrue(q.alive(p.pid, start))
            p.kill()
            self.wait_for(lambda: q.proc_start(p.pid) is None, secs=5, what='zombie reported dead')
            self.assertFalse(q.alive(p.pid, start))
        finally:
            p.wait()

    def test_supervisor_signal_stops_job(self):
        mark = f'{os.getpid() % 1000}{int(time.time()) % 1000}'
        j = self.submit_ok('functional', 'sig', ['sh', '-c', f'sleep 6{mark}1'], timeout='10')
        self.wait_for(lambda: self.running() == ['sig'], what='sig running')
        time.sleep(0.3)
        os.kill([t for t in self.tickets() if t['id'] == j][0]['pid'], signal.SIGTERM)
        self.assertEqual(self.wait_done(j, 20)['exit'], 128 + signal.SIGTERM)
        self.assertEqual(subprocess.run(['pgrep', '-f', f'sleep 6{mark}1'], capture_output=True).stdout, b'')

    # ---------------------------------------------------------------- backfill, cancel by id, bump

    def test_backfill_beside_weight2_and_the_job_ahead_starts_when_the_first_ends(self):
        h = self.submit_ok('functional', 'heavy', self.job_script('heavy', 2), extra=('--weight', '2'))
        self.wait_for(lambda: self.running() == ['heavy'], what='heavy running')
        a = self.submit_ok('functional', 'ahead', self.job_script('ahead', 1), extra=('--weight', '2'))
        b = self.submit_ok('functional', 'light', self.job_script('light', 4))
        for j in (h, a, b):
            self.assertEqual(self.wait_done(j)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertLess(iv['light'][0], iv['heavy'][1], 'the weight-1 job did not use the idle slot')
        self.assertGreaterEqual(iv['ahead'][0], iv['heavy'][1])
        self.assertLess(iv['ahead'][0] - iv['heavy'][1], 1.5, 'the job ahead was delayed by the backfilled one')
        self.assertLess(iv['ahead'][0], iv['light'][1], 'the job ahead waited for the backfilled one')
        self.assertLessEqual(self.max_overlap([iv['heavy'], iv['ahead']]), 1)

    def test_timing_waiting_ahead_blocks_backfill(self):
        h = self.submit_ok('functional', 'heavy', self.job_script('heavy', 2), extra=('--weight', '2'))
        self.wait_for(lambda: self.running() == ['heavy'], what='heavy running')
        a = self.submit_ok('functional', 'ahead', self.job_script('ahead', 0.5), extra=('--weight', '2'))
        t = self.submit_ok('timing', 'meas', self.job_script('meas', 1))
        b = self.submit_ok('functional', 'light', self.job_script('light', 0.5))
        time.sleep(1)
        self.assertEqual(self.running(), ['heavy'], 'a job passed a waiting timing job')
        for j in (h, a, t, b):
            self.assertEqual(self.wait_done(j)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertGreaterEqual(iv['light'][0], iv['meas'][1], 'the functional job behind the timing job ran before it')
        self.assertGreaterEqual(iv['meas'][0], max(iv['heavy'][1], iv['ahead'][1]))

    def test_backfill_refused_when_it_would_delay_the_job_ahead(self):
        # Two weight-1 jobs run; a weight-2 job waits for one of them to end. A weight-1 job
        # behind it fits in the third slot now, but then the weight-2 job would wait for both.
        r1 = self.submit_ok('functional', 'r1', self.job_script('r1', 1.5))
        r2 = self.submit_ok('functional', 'r2', self.job_script('r2', 5))
        self.wait_for(lambda: self.running() == ['r1', 'r2'], what='two running')
        a = self.submit_ok('functional', 'ahead', self.job_script('ahead', 1), extra=('--weight', '2'))
        b = self.submit_ok('functional', 'light', self.job_script('light', 6))
        time.sleep(0.8)
        self.assertEqual(self.running(), ['r1', 'r2'], 'the weight-1 job backfilled although it could delay the job ahead')
        for j in (r1, r2, a, b):
            self.assertEqual(self.wait_done(j, 30)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertLess(iv['ahead'][0] - iv['r1'][1], 1.5, 'the job ahead did not start when the first slot freed')
        self.assertGreaterEqual(iv['light'][0], iv['ahead'][0])

    def test_mixed_versions(self):
        # A version 4 supervisor (strict order) beside version 5 ones (backfill), one state:
        # the old job ahead still starts as soon as its slots free and no slot is ever overused.
        h = self.submit_ok('functional', 'heavy', self.job_script('heavy', 2), extra=('--weight', '2'))
        self.wait_for(lambda: self.running() == ['heavy'], what='heavy running')
        r = self.submit('functional', 'old', self.job_script('old', 1), extra=('--weight', '2'), queue=QUEUE_V4)
        self.assertEqual(r.returncode, 0, r.stderr)
        old = r.stdout.strip()
        new = self.submit_ok('functional', 'new', self.job_script('new', 3))
        self.wait_for(lambda: 'new' in self.running(), what='the version 5 job backfilled')
        r = self.submit('functional', 'oldlight', self.job_script('oldlight', 0.5), queue=QUEUE_V4)
        self.assertEqual(r.returncode, 0, r.stderr)
        oldlight = r.stdout.strip()
        for j in (h, old, oldlight, new):
            self.assertEqual(self.wait_done(j, 30)['exit'], 0, self.log(j))
        iv = self.intervals()
        # The new job backfilled beside heavy; the old one (strict order) waited its turn.
        self.assertLess(iv['new'][0], iv['heavy'][1])
        self.assertGreaterEqual(iv['oldlight'][0], iv['old'][0], 'a version 4 job left arrival order')
        self.assertLess(iv['old'][0] - iv['heavy'][1], 1.5, 'the version 4 job ahead was delayed')
        w = {'heavy': 2, 'old': 2, 'oldlight': 1, 'new': 1}
        for t in sorted({p for v in iv.values() for p in v}):
            used = sum(w[n] for n, (s, e) in iv.items() if s <= t < e)
            self.assertLessEqual(used, 3, f'{used} slots in use at {t}')

    def test_cancel_by_id(self):
        t = self.submit_ok('timing', 'same', self.job_script('same-t', 3))
        self.wait_for(lambda: self.running() == ['same'], what='timing running')
        w = self.submit_ok('functional', 'same', ['sh', '-c', 'echo ran-$((20 + 22))'])
        r = self.run_q('cancel', t)
        self.assertEqual(r.returncode, 1, 'a running job by id without --running')
        r = self.run_q('cancel', w)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(w, r.stdout)
        self.assertNotIn(t, r.stdout, 'cancel by id touched another job of the same owner')
        self.assertEqual(self.wait_done(w)['exit'], 130)
        self.assertEqual(self.wait_done(t)['exit'], 0, 'the running job of the same owner was stopped')
        self.assertNotIn('ran-42', self.log(w))
        self.assertEqual(self.run_q('cancel', '99999-nobody').returncode, 1)

    def test_bump(self):
        h = self.submit_ok('functional', 'full', self.job_script('full', 2), extra=('--weight', '3'))
        self.wait_for(lambda: self.running() == ['full'], what='full running')
        a = self.submit_ok('functional', 'a', self.job_script('a', 1), extra=('--weight', '3'))
        b = self.submit_ok('functional', 'b', self.job_script('b', 1), extra=('--weight', '3'))
        r = self.run_q('bump', b)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        st = self.run_q('status').stdout
        self.assertLess(st.index(b), st.index(a), 'status order after bump')
        self.assertNotEqual(self.run_q('bump', h).returncode, 0, 'a running job cannot be bumped')
        for j in (h, a, b):
            self.assertEqual(self.wait_done(j, 30)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertGreaterEqual(iv['a'][0], iv['b'][1], 'the bumped job did not go first')

    def test_bump_refusals(self):
        h = self.submit_ok('functional', 'full', self.job_script('full', 3), extra=('--weight', '3'))
        self.wait_for(lambda: self.running() == ['full'], what='full running')
        # A job ahead queued by version 4 does not know the new order.
        r = self.submit('functional', 'old', self.job_script('old', 0.5), queue=QUEUE_V4)
        self.assertEqual(r.returncode, 0, r.stderr)
        old = r.stdout.strip()
        late = self.submit_ok('functional', 'late', self.job_script('late', 0.5))
        r = self.run_q('bump', late)
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('older queue version', r.stderr)
        t = self.submit_ok('timing', 'meas', self.job_script('meas', 3))
        f = self.submit_ok('functional', 'behind', self.job_script('behind', 0.5))
        r = self.run_q('bump', f)
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('timing job waits ahead', r.stderr)
        self.wait_for(lambda: 'meas' in self.running(), secs=30, what='timing running')
        r = self.run_q('bump', f)
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('timing job is running', r.stderr)
        for j in (h, old, late, t, f):
            self.assertEqual(self.wait_done(j, 30)['exit'], 0, self.log(j))
        iv = self.intervals()
        self.assertGreaterEqual(iv['behind'][0], iv['meas'][1])

    def test_refusals(self):
        self.assertNotEqual(self.submit('slow', 'o', ['true']).returncode, 0)
        self.assertNotEqual(self.submit('functional', 'bad owner', ['true']).returncode, 0)
        self.assertNotEqual(self.submit('functional', 'o', ['true'], timeout='0').returncode, 0)


def load_queue():
    spec = importlib.util.spec_from_file_location('vm_queue', QUEUE)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class TestPlan(unittest.TestCase):
    """The admission rule (vm-queue.py plan) on made-up queues: no processes, any platform."""

    def setUp(self):
        self.old = os.environ.get('VM_RUN_SLOTS')
        os.environ['VM_RUN_SLOTS'] = '3'
        self.q = load_queue()
        self.seq = 0

    def tearDown(self):
        if self.old is None:
            os.environ.pop('VM_RUN_SLOTS', None)
        else:
            os.environ['VM_RUN_SLOTS'] = self.old

    def job(self, state, cls='functional', w=1, **kw):
        self.seq += 1
        return dict({'id': f'{self.seq:05d}-j{self.seq}', 'seq': self.seq, 'owner': f'j{self.seq}', 'class': cls,
                     'state': state, 'weight': w if cls == 'functional' else 3}, **kw)

    def starts(self, ts, legacy=()):
        p = self.q.plan(ts, list(legacy))
        return [t['id'] for t in ts if p.get(t['id']) == '']

    def test_strict_order_when_it_fits(self):
        ts = [self.job('waiting'), self.job('waiting'), self.job('waiting'), self.job('waiting')]
        self.assertEqual(self.starts(ts), [t['id'] for t in ts[:3]])

    def test_weight1_beside_weight2_while_a_weight2_waits(self):
        h, a, b = self.job('running', w=2), self.job('waiting', w=2), self.job('waiting')
        self.assertEqual(self.starts([h, a, b]), [b['id']])
        # Once heavy ends, the job ahead fits beside the backfilled one.
        b['state'] = 'running'
        h['state'] = 'done'
        self.assertEqual(self.starts([h, a, b]), [a['id']])

    def test_no_backfill_that_could_delay(self):
        r1, r2, a, b = self.job('running'), self.job('running'), self.job('waiting', w=2), self.job('waiting')
        self.assertEqual(self.starts([r1, r2, a, b]), [])
        self.assertIn('could delay', self.q.plan([r1, r2, a, b], [])[b['id']])

    def test_timing_waiting_blocks_everything_behind(self):
        h, a, t, b = self.job('running', w=2), self.job('waiting', w=2), self.job('waiting', 'timing'), self.job('waiting')
        self.assertEqual(self.starts([h, a, t, b]), [])
        self.assertIn('timing job', self.q.plan([h, a, t, b], [])[b['id']])

    def test_timing_running_blocks_everything(self):
        t, a = self.job('running', 'timing'), self.job('waiting')
        self.assertEqual(self.starts([t, a]), [])

    def test_timing_first_and_alone(self):
        f, t = self.job('running'), self.job('waiting', 'timing')
        self.assertEqual(self.starts([f, t]), [])
        f['state'] = 'done'
        self.assertEqual(self.starts([f, t]), [t['id']])
        # A timing job behind functional jobs that start now waits for them.
        a, t2 = self.job('waiting'), self.job('waiting', 'timing')
        self.assertEqual(self.starts([a, t2]), [a['id']])

    def test_old_style_flock_waiting_blocks_functional(self):
        h, a, b = self.job('running', w=2), self.job('waiting', w=2), self.job('waiting')
        self.assertEqual(self.starts([h, a, b], legacy=[(123, 'WRITE')]), [])

    def test_weight3_ahead_is_never_passed(self):
        r, a, b = self.job('running'), self.job('waiting', w=3), self.job('waiting')
        self.assertEqual(self.starts([r, a, b]), [])

    def test_bumped_order(self):
        h, a, b = self.job('running', w=3), self.job('waiting', w=2), self.job('waiting', w=2)
        b['order'] = a['seq'] - 1
        h['state'] = 'done'
        self.assertEqual(self.starts([h, a, b]), [b['id']])


if __name__ == '__main__':
    unittest.main()
