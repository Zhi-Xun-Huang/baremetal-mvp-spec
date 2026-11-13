"""W-16 S0: several worker processes sharing one jobengine.sqlite (and one runs/ directory).

Fleet hands every node's LocalWorkerBridge the same db and runs paths, and each job is a separate worker
process, so concurrent jobs of different nodes open and write the same SQLite file. These tests start real
processes (spawn context: the same start method on Windows and Linux) against a fake engine workload.
Synthetic data only; no network, no OpenStack. This file does not touch jobengine.py or worker.py.
"""
import multiprocessing as mp
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent.parent / 'server'
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from jobengine import JobEngine  # noqa: E402

PROCESSES = 4
STEPS = 12
READY_TIMEOUT = 60


def job_id(i):
    return '00000000-0000-4000-8000-%012d' % i


def node_uuid(i):
    return 'aaaaaaaa-0000-4000-8000-%012d' % i


def one_step(engine, jid, name, *, submit=None):
    return engine.step(
        jid, name,
        intent={'op': 'synthetic', 'name': name},
        submit=submit or (lambda: {'accepted': True, 'by': jid}),
        read=lambda: {'provision_state': 'active', 'job': jid},
        done=lambda observed: observed.get('provision_state') == 'active',
        deadline_s=30, poll_s=0)


def worker(index, db_path, runs_dir, barrier, result_queue, mode, progress, started):
    """One synthetic worker process. Reports ('ok'|'error', index, detail) on result_queue."""
    jid = job_id(index)
    try:
        barrier.wait(READY_TIMEOUT)  # all processes open the database at the same moment
        engine = JobEngine(db_path, runs_dir=runs_dir)
        engine.record_job_intent(jid, {'action': 'synthetic', 'node_uuid': node_uuid(index)})
        if mode == 'hang-in-submit':
            def hang():
                started.set()
                time.sleep(120)
            one_step(engine, jid, 'step-hang', submit=hang)
        elif mode == 'loop-forever':
            n = 0
            while True:
                n += 1
                one_step(engine, jid, 'step-%04d' % n)
                progress.value = n
                if n >= 5:
                    started.set()
        else:
            for n in range(STEPS):
                result = one_step(engine, jid, 'step-%02d' % n)
                if result['outcome'] != 'done':
                    raise AssertionError('unexpected outcome %r' % result['outcome'])
            engine.record_job_completed(jid, action='synthetic', node_uuid=node_uuid(index))
        engine.close()
        result_queue.put(('ok', index, ''))
    except BaseException as error:  # report anything, including 'database is locked'
        result_queue.put(('error', index, '%s: %s' % (type(error).__name__, error)))


class MultiProcessEngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='aidc-mp-')
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / 'jobengine.sqlite')
        self.runs = str(Path(self.tmp.name) / 'runs')
        self.ctx = mp.get_context('spawn')
        self.procs = []
        self.addCleanup(self._reap)

    def _reap(self):
        for p in self.procs:
            if p.is_alive():
                p.kill()
            p.join(10)

    def launch(self, modes, precreate=True):
        if precreate:
            JobEngine(self.db, runs_dir=self.runs).close()
        barrier = self.ctx.Barrier(len(modes))
        queue = self.ctx.Queue()
        events = [self.ctx.Event() for _ in modes]
        progress = [self.ctx.Value('i', 0) for _ in modes]
        for i, mode in enumerate(modes):
            p = self.ctx.Process(target=worker, args=(i, self.db, self.runs, barrier, queue, mode, progress[i], events[i]))
            p.start()
            self.procs.append(p)
        return queue, events, progress

    @staticmethod
    def collect(queue, count, timeout=120):
        results, deadline = [], time.monotonic() + timeout
        while len(results) < count:
            left = deadline - time.monotonic()
            if left <= 0:
                raise AssertionError('workers did not report in time: got %r' % (results,))
            results.append(queue.get(timeout=left))
        return results

    def rows(self, sql, args=()):
        conn = sqlite3.connect(self.db, timeout=30)
        try:
            conn.row_factory = sqlite3.Row
            return conn.execute(sql, args).fetchall()
        finally:
            conn.close()

    def assert_integrity(self):
        self.assertEqual(self.rows('PRAGMA integrity_check')[0][0], 'ok')

    def assert_clean_job(self, i):
        steps = self.rows('SELECT name, phase, outcome, intent_json FROM job_steps WHERE job_id=? ORDER BY step_seq', (job_id(i),))
        self.assertEqual([s['name'] for s in steps], ['step-%02d' % n for n in range(STEPS)])
        self.assertTrue(all(s['outcome'] == 'done' and s['phase'] == 'receipt' for s in steps), [tuple(s) for s in steps])
        self.assertFalse(any(job_id(j) in s['intent_json'] for s in steps for j in range(PROCESSES) if j != i))

    def test_four_processes_write_different_jobs_without_lock_errors_or_crosstalk(self):
        queue, _, _ = self.launch(['normal'] * PROCESSES)
        results = self.collect(queue, PROCESSES)
        self.assertEqual([r for r in results if r[0] != 'ok'], [], 'a worker saw an error (database locked?)')
        for p in self.procs:
            p.join(30)
            self.assertEqual(p.exitcode, 0)
        runs = self.rows('SELECT job_id, node_uuid, action, completed_json FROM job_runs ORDER BY job_id')
        self.assertEqual([r['job_id'] for r in runs], [job_id(i) for i in range(PROCESSES)])
        for i, run in enumerate(runs):
            self.assertEqual(run['node_uuid'], node_uuid(i))
            self.assertIsNotNone(run['completed_json'])
            self.assert_clean_job(i)
        total = self.rows('SELECT COUNT(*) AS n FROM job_steps')[0]['n']
        self.assertEqual(total, PROCESSES * STEPS)
        self.assert_integrity()

    def test_process_killed_after_intent_leaves_only_its_own_step_unresolved(self):
        modes = ['hang-in-submit', 'normal', 'normal', 'normal']
        queue, events, _ = self.launch(modes)
        self.assertTrue(events[0].wait(READY_TIMEOUT), 'victim never reached submit')
        victim = self.procs[0]
        victim.kill()
        victim.join(30)
        self.assertNotEqual(victim.exitcode, 0)
        results = self.collect(queue, PROCESSES - 1)
        self.assertEqual([r for r in results if r[0] != 'ok'], [])
        for i in (1, 2, 3):
            self.assert_clean_job(i)
        victim_steps = self.rows('SELECT name, phase, outcome FROM job_steps WHERE job_id=?', (job_id(0),))
        self.assertEqual([tuple(s) for s in victim_steps], [('step-hang', 'intent', None)])
        self.assert_integrity()
        # Recovery touches only the killed job: its step becomes unknown and is never re-submitted.
        engine = JobEngine(self.db, runs_dir=self.runs)
        try:
            self.assertEqual([s['outcome'] for s in engine.resume(job_id(0))], ['unknown'])
            self.assertEqual(engine.resume(job_id(1)), engine.resume(job_id(1)))
            self.assertEqual(engine.resumable_jobs(), [])
        finally:
            engine.close()
        for i in (1, 2, 3):
            self.assert_clean_job(i)

    def test_process_killed_mid_loop_does_not_disturb_the_others(self):
        modes = ['loop-forever', 'normal', 'normal', 'normal']
        queue, events, progress = self.launch(modes)
        self.assertTrue(events[0].wait(READY_TIMEOUT), 'loop worker made no progress')
        victim = self.procs[0]
        victim.kill()
        victim.join(30)
        self.assertNotEqual(victim.exitcode, 0)
        results = self.collect(queue, PROCESSES - 1)
        self.assertEqual([r for r in results if r[0] != 'ok'], [])
        for i in (1, 2, 3):
            self.assert_clean_job(i)
        self.assert_integrity()
        victim_rows = self.rows('SELECT phase, outcome FROM job_steps WHERE job_id=?', (job_id(0),))
        self.assertGreaterEqual(len(victim_rows), 5)
        unresolved = [tuple(r) for r in victim_rows if r['outcome'] is None]
        self.assertLessEqual(len(unresolved), 1, 'a killed process may leave at most its one in-flight step open')
        engine = JobEngine(self.db, runs_dir=self.runs)
        try:
            engine.resume(job_id(0))
            self.assertEqual(engine.resumable_jobs(), [job_id(0)] if any(p == 'await' for p, _ in unresolved) else [])
        finally:
            engine.close()
        for i in (1, 2, 3):
            self.assert_clean_job(i)


class FreshDatabaseRaceTest(unittest.TestCase):
    """Several processes opening a NOT-YET-EXISTING jobengine.sqlite at the same moment must all
    succeed: the WAL switch of a new file ignores the busy timeout, so JobEngine retries it."""
    KNOWN_ERRORS = ()
    ROUNDS = 6

    def test_fresh_database_first_open_race(self):
        ctx, seen = mp.get_context('spawn'), []
        for _ in range(self.ROUNDS):
            with tempfile.TemporaryDirectory(prefix='aidc-mp-fresh-') as tmp:
                db, runs = str(Path(tmp) / 'jobengine.sqlite'), str(Path(tmp) / 'runs')
                barrier, queue = ctx.Barrier(PROCESSES), ctx.Queue()
                procs = [ctx.Process(target=worker, args=(i, db, runs, barrier, queue, 'normal', ctx.Value('i', 0), ctx.Event()))
                         for i in range(PROCESSES)]
                for p in procs:
                    p.start()
                results = MultiProcessEngineTests.collect(queue, PROCESSES)
                for p in procs:
                    p.join(30)
                errors = [r[2] for r in results if r[0] != 'ok']
                seen.extend(errors)
                self.assertTrue(all(e in self.KNOWN_ERRORS for e in errors), errors)
                conn = sqlite3.connect(db, timeout=30)
                try:
                    done = conn.execute("SELECT COUNT(*) FROM job_steps WHERE outcome='done'").fetchone()[0]
                    ok_workers = sum(1 for r in results if r[0] == 'ok')
                    self.assertEqual(done, ok_workers * STEPS)
                    self.assertEqual(conn.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
                finally:
                    conn.close()
        print('\nfresh-database races observed: %d error(s) in %d rounds' % (len(seen), self.ROUNDS), file=sys.stderr)

if __name__ == '__main__':
    mp.freeze_support()
    unittest.main()
