"""W-14 C2 / I3 (Round 2: R4, R5, R7, R8, R10):
SQLite WAL JobEngine for durable step state and receipts.

Every step executes strictly through:
    intent -> submit -> await -> verify -> receipt

Core safety invariants:
- Intent is committed to SQLite before `submit()` is invoked.
- R4 outcome & receipt mapping:
  - `submit` raises `ApiFailure(..., outcome='rejected')`:
    -> `outcome = 'failed'`, `writesStarted = False`, receipt `writeApplied = False`.
  - `submit` raises `ApiFailure(..., outcome='unknown')` or process was
    interrupted after `intent` without a `submit` result:
    -> `outcome = 'unknown'`, `writesStarted = True`, never resends `submit()`.
  - `submit` succeeded, then `done(observed)` returns `'failed:<reason>'`:
    -> `outcome = 'failed'`, `writesStarted = True`, receipt retains `intent`
       and `submit` evidence (`writeApplied = True`).
  - `submit` succeeded, then `deadline_s` expires during `await`:
    -> `outcome = 'timeout'` (mapped to job `unknown` + quarantine at job level),
       `writesStarted = True`.
- R5 resume:
  - If the worker restarts after `submit` succeeded (`phase in ('submit', 'await')`
    and `outcome is None`), `resume()` / `step()` continues polling `read()` /
    `done()` without calling `submit()` again.
- R7 progress callback:
  - `step(..., on_poll=...)`: called ONLY when the observed state changes.
- R8 read resilience during `await`:
  - If `read()` raises an exception during `await`, the engine records the
    read error in step state and continues polling until `deadline_s` expires
    (producing `outcome = 'timeout'`).
- R10 `runs_dir`:
  - Configurable via `JobEngine(db_path, runs_dir=...)` so receipts live on the
    Demo host and `receiptDirectory` points to the Demo path.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import time
from typing import Any, Callable


SCHEMA_VERSION = '2'


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _json_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=True, sort_keys=True)


def _json_loads(raw: str | None) -> Any:
    if raw is None:
        return None
    return json.loads(raw)


def map_step_to_job_status(step_result: dict[str, Any]) -> dict[str, Any]:
    """R4 canonical mapping from step outcome to job-level status & quarantine."""
    outcome = step_result.get('outcome')
    writes_started = bool(step_result.get('writesStarted', outcome != 'failed' or step_result.get('writeApplied') is True))
    reason = step_result.get('reason')
    if outcome == 'done':
        return {
            'jobStatus': 'completed',
            'quarantine': False,
            'writesStarted': True,
            'writeApplied': True,
            'reason': None,
        }
    if outcome == 'failed':
        write_applied = bool(step_result.get('writeApplied', writes_started))
        return {
            'jobStatus': 'failed',
            'quarantine': False,
            'writesStarted': write_applied,
            'writeApplied': write_applied,
            'reason': reason or 'STEP_FAILED',
        }
    # 'unknown' or 'timeout' -> job 'unknown' + quarantine
    return {
        'jobStatus': 'unknown',
        'quarantine': True,
        'writesStarted': True,
        'writeApplied': True,
        'reason': reason or ('STEP_TIMEOUT' if outcome == 'timeout' else 'CLI_WRITE_RESULT_UNCERTAIN'),
    }


class JobEngine:
    def __init__(
        self,
        db_path: str | Path,
        *,
        runs_dir: str | Path | None = None,
        time_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] = time.sleep,
    ):
        self.db_path = str(db_path)
        if runs_dir is not None:
            self.runs_dir: Path | None = Path(runs_dir)
        elif os.environ.get('AIDC_RUNS_DIR'):
            self.runs_dir = Path(os.environ['AIDC_RUNS_DIR'])
        elif self.db_path != ':memory:':
            self.runs_dir = Path(self.db_path).resolve().parent / 'runs'
        else:
            self.runs_dir = None

        self._time_fn = time_fn
        self._sleep_fn = sleep_fn
        if self.db_path != ':memory:':
            parent = Path(self.db_path).parent
            parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.db_path, timeout=30.0, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _enable_wal(self) -> None:
        # Switching a brand-new file to WAL needs an exclusive lock and ignores the busy
        # timeout, so concurrent first opens must retry. An existing WAL file returns at once.
        deadline = time.monotonic() + 30.0
        while True:
            try:
                row = self._conn.execute('PRAGMA journal_mode=WAL').fetchone()
                if row is not None and str(row[0]).lower() == 'wal':
                    return
            except sqlite3.OperationalError as error:
                if 'locked' not in str(error) and 'busy' not in str(error):
                    raise
            if time.monotonic() >= deadline:
                raise sqlite3.OperationalError('database is locked')
            time.sleep(0.05)

    def _add_column(self, statement: str) -> None:
        # Another process opening the same old database may have just added this column.
        try:
            self._conn.execute(statement)
        except sqlite3.OperationalError as error:
            if 'duplicate column name' not in str(error):
                raise

    def _init_schema(self) -> None:
        self._enable_wal()
        self._conn.executescript(
            """
            PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS job_runs (
                job_id TEXT PRIMARY KEY,
                action TEXT,
                node_uuid TEXT,
                receipt_dir TEXT,
                request_json TEXT,
                intent_json TEXT NOT NULL,
                completed_json TEXT,
                failed_json TEXT,
                writes_started INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS job_steps (
                job_id TEXT NOT NULL,
                step_seq INTEGER NOT NULL,
                name TEXT NOT NULL,
                phase TEXT NOT NULL,
                outcome TEXT,
                reason TEXT,
                writes_started INTEGER NOT NULL DEFAULT 0,
                write_applied INTEGER NOT NULL DEFAULT 0,
                read_errors INTEGER NOT NULL DEFAULT 0,
                last_read_error TEXT,
                intent_json TEXT NOT NULL,
                submit_json TEXT,
                observed_json TEXT,
                receipt_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (job_id, name)
            );

            CREATE TABLE IF NOT EXISTS job_receipts (
                job_id TEXT NOT NULL,
                filename TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (job_id, filename)
            );
            """
        )
        # Only the first opener writes this, so ordinary opens do not contend for the write lock.
        version = self._conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version is None or version['value'] != '2':
            self._conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '2')")
        # Ensure columns added in schema v2 exist on v1 DBs
        run_cols = {r['name'] for r in self._conn.execute("PRAGMA table_info(job_runs)").fetchall()}
        if 'request_json' not in run_cols:
            self._add_column("ALTER TABLE job_runs ADD COLUMN request_json TEXT")
        step_cols = {r['name'] for r in self._conn.execute("PRAGMA table_info(job_steps)").fetchall()}
        if 'write_applied' not in step_cols:
            self._add_column("ALTER TABLE job_steps ADD COLUMN write_applied INTEGER NOT NULL DEFAULT 0")
        if 'read_errors' not in step_cols:
            self._add_column("ALTER TABLE job_steps ADD COLUMN read_errors INTEGER NOT NULL DEFAULT 0")
        if 'last_read_error' not in step_cols:
            self._add_column("ALTER TABLE job_steps ADD COLUMN last_read_error TEXT")

    def close(self) -> None:
        self._conn.close()

    def _write_run_file(self, job_id: str, filename: str, payload: Any) -> Path | None:
        now_ts = _utc_now()
        self._conn.execute(
            """
            INSERT OR REPLACE INTO job_receipts(job_id, filename, payload_json, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (job_id, filename, _json_dumps(payload), now_ts),
        )
        row = self._conn.execute(
            "SELECT receipt_dir FROM job_runs WHERE job_id = ?", (job_id,)
        ).fetchone()
        receipt_dir = row['receipt_dir'] if row and row['receipt_dir'] else None
        if receipt_dir is None and self.runs_dir is not None:
            day = datetime.now(timezone.utc).strftime('%Y%m%d')
            receipt_dir = str(self.runs_dir / f'demo-{day}-{job_id}')
        if not receipt_dir:
            return None
        folder = Path(receipt_dir)
        folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        target = folder / filename
        tmp = folder / f'.{filename}.tmp-{os.getpid()}'
        tmp.write_text(json.dumps(payload, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(target)
        return target

    def save_receipt(self, job_id: str, filename: str, payload: dict) -> Path | None:
        """Persist a named receipt in SQLite and (if configured) in runs/ directory."""
        return self._write_run_file(job_id, filename, payload)

    def get_receipt(self, job_id: str, filename: str) -> dict | None:
        row = self._conn.execute(
            "SELECT payload_json FROM job_receipts WHERE job_id = ? AND filename = ?",
            (job_id, filename),
        ).fetchone()
        return _json_loads(row['payload_json']) if row else None

    def list_receipts(self, job_id: str) -> dict[str, Any]:
        rows = self._conn.execute(
            "SELECT filename, payload_json FROM job_receipts WHERE job_id = ? ORDER BY filename ASC",
            (job_id,),
        ).fetchall()
        return {row['filename']: _json_loads(row['payload_json']) for row in rows}

    def record_job_request(self, job_id: str, request_payload: dict) -> None:
        """Save a sanitized copy of the job request (without plaintext reportUpload tokens) for R5 resume."""
        sanitized = dict(request_payload)
        if 'reportUpload' in sanitized and isinstance(sanitized['reportUpload'], dict):
            # Never store plaintext tokens in SQLite; keep only runId metadata
            ru = dict(sanitized['reportUpload'])
            if isinstance(ru.get('runs'), dict):
                ru['runs'] = {
                    rk: {'runId': rv.get('runId')}
                    for rk, rv in ru['runs'].items()
                    if isinstance(rv, dict)
                }
            sanitized['reportUpload'] = ru
        now_ts = _utc_now()
        row = self._conn.execute("SELECT job_id FROM job_runs WHERE job_id = ?", (job_id,)).fetchone()
        if row:
            self._conn.execute(
                "UPDATE job_runs SET request_json = ?, updated_at = ? WHERE job_id = ?",
                (_json_dumps(sanitized), now_ts, job_id),
            )
        else:
            self._conn.execute(
                """
                INSERT INTO job_runs(job_id, action, node_uuid, request_json, intent_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, '{}', ?, ?)
                """,
                (
                    job_id,
                    sanitized.get('action'),
                    (sanitized.get('profile') or {}).get('nodeUuid'),
                    _json_dumps(sanitized),
                    now_ts,
                    now_ts,
                ),
            )

    def get_job_request(self, job_id: str) -> dict | None:
        row = self._conn.execute(
            "SELECT request_json FROM job_runs WHERE job_id = ?", (job_id,)
        ).fetchone()
        return _json_loads(row['request_json']) if row and row['request_json'] else None

    def resumable_jobs(self) -> list[str]:
        """R5: Return job_ids that have a step in ('submit', 'await') without a receipt/outcome."""
        rows = self._conn.execute(
            """
            SELECT DISTINCT job_id
            FROM job_steps
            WHERE phase IN ('submit', 'await') AND outcome IS NULL
            ORDER BY created_at ASC
            """
        ).fetchall()
        return [str(r['job_id']) for r in rows]

    def record_job_intent(
        self,
        job_id: str,
        intent_payload: dict,
        *,
        receipt_dir: str | Path | None = None,
    ) -> dict:
        """Record top-level job intent compatible with runs/demo-.../intent.json."""
        now_ts = _utc_now()
        if receipt_dir is None and self.runs_dir is not None:
            day = datetime.now(timezone.utc).strftime('%Y%m%d')
            receipt_dir = str(self.runs_dir / f'demo-{day}-{job_id}')
        full_intent = {
            'action': intent_payload.get('action'),
            'node_uuid': intent_payload.get('node_uuid'),
            'job_id': job_id,
            'storageMode': intent_payload.get('storageMode', 'direct'),
            'retry_of': intent_payload.get('retry_of'),
            'operator_authorized': intent_payload.get('operator_authorized', True),
            'no_retry': intent_payload.get('no_retry', True),
            'storage_target': intent_payload.get('storage_target'),
            'resume_network_only': bool(intent_payload.get('resume_network_only', False)),
            'refresh_inventory': bool(intent_payload.get('refresh_inventory', False)),
            'restore_available': bool(intent_payload.get('restore_available', False)),
            'recycle_source_job': intent_payload.get('recycle_source_job'),
            'recycle_receipt_digest': intent_payload.get('recycle_receipt_digest'),
            'configdrive_version': intent_payload.get('configdrive_version'),
            **intent_payload,
        }
        self._conn.execute(
            """
            INSERT INTO job_runs(job_id, action, node_uuid, receipt_dir, intent_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET
                action = COALESCE(excluded.action, job_runs.action),
                node_uuid = COALESCE(excluded.node_uuid, job_runs.node_uuid),
                receipt_dir = COALESCE(excluded.receipt_dir, job_runs.receipt_dir),
                intent_json = excluded.intent_json,
                updated_at = excluded.updated_at
            """,
            (
                job_id,
                full_intent.get('action'),
                full_intent.get('node_uuid'),
                str(receipt_dir) if receipt_dir else None,
                _json_dumps(full_intent),
                now_ts,
                now_ts,
            ),
        )
        self._write_run_file(job_id, 'intent.json', full_intent)
        return full_intent

    def record_job_completed(self, job_id: str, *, action: str, node_uuid: str) -> dict:
        payload = {
            'action': action,
            'completed_at': _utc_now(),
            'node_uuid': node_uuid,
        }
        self._conn.execute(
            "UPDATE job_runs SET completed_json = ?, updated_at = ? WHERE job_id = ?",
            (_json_dumps(payload), payload['completed_at'], job_id),
        )
        self._write_run_file(job_id, 'completed.json', payload)
        return payload

    def record_job_failed(
        self,
        job_id: str,
        *,
        reason: str,
        writes_started: bool,
        write_applied: bool | None = None,
    ) -> dict:
        applied = bool(writes_started if write_applied is None else write_applied)
        payload = {
            'reason': reason,
            'writesStarted': bool(writes_started),
            'writeApplied': applied,
            'no_retry': True,
        }
        now_ts = _utc_now()
        self._conn.execute(
            "UPDATE job_runs SET failed_json = ?, writes_started = MAX(writes_started, ?), updated_at = ? WHERE job_id = ?",
            (_json_dumps(payload), 1 if writes_started else 0, now_ts, job_id),
        )
        self._write_run_file(job_id, 'failed-or-uncertain.json', payload)
        return payload

    def _row_to_step_dict(self, row: sqlite3.Row) -> dict:
        return {
            'job_id': row['job_id'],
            'step_seq': row['step_seq'],
            'name': row['name'],
            'phase': row['phase'],
            'outcome': row['outcome'],
            'reason': row['reason'],
            'writesStarted': bool(row['writes_started']),
            'writeApplied': bool(row['write_applied']),
            'readErrors': int(row['read_errors'] or 0),
            'lastReadError': row['last_read_error'],
            'intent': _json_loads(row['intent_json']),
            'submit': _json_loads(row['submit_json']),
            'observed': _json_loads(row['observed_json']),
            'receipt': _json_loads(row['receipt_json']),
            'createdAt': row['created_at'],
            'updatedAt': row['updated_at'],
        }

    def resume(self, job_id: str) -> list[dict]:
        """Inspect and reconcile unfinished steps for `job_id` on worker startup/resume.

        - Any step stuck in `phase == 'intent'` (process died before `submit()`
          returned) is immediately transitioned to `outcome = 'unknown'` and
          `phase = 'receipt'` so it will NEVER re-submit.
        - Any step in `phase in ('submit', 'await')` remains in `'await'` so a
          subsequent `step()` call skips `submit()` and resumes polling `read()`.
        """
        now_ts = _utc_now()
        rows = self._conn.execute(
            "SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_seq ASC",
            (job_id,),
        ).fetchall()
        for row in rows:
            if row['phase'] == 'intent' and row['outcome'] is None:
                reason = 'SUBMIT_INTERRUPTED_UNKNOWN'
                receipt = {
                    'at': now_ts,
                    'step': row['name'],
                    'outcome': 'unknown',
                    'reason': reason,
                    'intent': _json_loads(row['intent_json']),
                    'writesStarted': True,
                    'writeApplied': True,
                    'no_retry': True,
                }
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET phase = 'receipt',
                        outcome = 'unknown',
                        reason = ?,
                        writes_started = 1,
                        write_applied = 1,
                        receipt_json = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (reason, _json_dumps(receipt), now_ts, job_id, row['name']),
                )
                self.record_job_failed(job_id, reason=reason, writes_started=True, write_applied=True)
            elif row['phase'] == 'submit' and row['outcome'] is None:
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET phase = 'await',
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (now_ts, job_id, row['name']),
                )
        updated_rows = self._conn.execute(
            "SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_seq ASC",
            (job_id,),
        ).fetchall()
        return [self._row_to_step_dict(r) for r in updated_rows]

    def step(
        self,
        job_id: str,
        name: str,
        *,
        intent: dict,
        submit: Callable[[], dict | None],
        read: Callable[[], dict],
        done: Callable[[dict], bool | str],
        deadline_s: int,
        poll_s: int = 15,
        on_poll: Callable[[dict], None] | None = None,
    ) -> dict:
        """Execute or resume a single step through intent -> submit -> await -> verify -> receipt.

        Returns:
            {
                'outcome': 'done' | 'failed' | 'unknown' | 'timeout',
                'observed': dict,
                'submit': dict | None,
                'reason': str | None,
                'writesStarted': bool,
                'writeApplied': bool,
                'receipt': dict,
                'jobStatus': 'completed' | 'failed' | 'unknown',
                'quarantine': bool,
            }
        """
        existing = self._conn.execute(
            "SELECT * FROM job_steps WHERE job_id = ? AND name = ?",
            (job_id, name),
        ).fetchone()

        submit_res: dict | None = None
        step_intent: dict = {}

        if existing is not None:
            phase = existing['phase']
            outcome = existing['outcome']
            step_intent = _json_loads(existing['intent_json']) or {}
            # Terminal outcomes are immutable; never re-submit.
            if outcome in ('done', 'failed', 'unknown', 'timeout'):
                observed = _json_loads(existing['observed_json']) or {}
                if outcome == 'unknown' and not observed:
                    try:
                        observed = read() or {}
                    except Exception:
                        observed = {}
                receipt = _json_loads(existing['receipt_json']) or {}
                res = {
                    'outcome': outcome,
                    'observed': observed,
                    'submit': _json_loads(existing['submit_json']),
                    'reason': existing['reason'],
                    'writesStarted': bool(existing['writes_started']),
                    'writeApplied': bool(existing['write_applied']),
                    'receipt': receipt,
                }
                res.update(map_step_to_job_status(res))
                return res

            # Interrupted during `intent` before `submit` returned -> mark unknown, NEVER resend!
            if phase == 'intent':
                now_ts = _utc_now()
                reason = existing['reason'] or 'SUBMIT_INTERRUPTED_UNKNOWN'
                observed = {}
                try:
                    observed = read() or {}
                except Exception:
                    observed = {}
                receipt = {
                    'at': now_ts,
                    'step': name,
                    'outcome': 'unknown',
                    'reason': reason,
                    'intent': step_intent,
                    'submit': None,
                    'writesStarted': True,
                    'writeApplied': True,
                    'no_retry': True,
                }
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET phase = 'receipt',
                        outcome = 'unknown',
                        reason = ?,
                        writes_started = 1,
                        write_applied = 1,
                        observed_json = ?,
                        receipt_json = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (
                        reason,
                        _json_dumps(observed),
                        _json_dumps(receipt),
                        now_ts,
                        job_id,
                        name,
                    ),
                )
                self.record_job_failed(job_id, reason=reason, writes_started=True, write_applied=True)
                res = {
                    'outcome': 'unknown',
                    'observed': observed,
                    'submit': None,
                    'reason': reason,
                    'writesStarted': True,
                    'writeApplied': True,
                    'receipt': receipt,
                }
                res.update(map_step_to_job_status(res))
                return res

            # Phase is 'submit' or 'await': submit already succeeded earlier. Skip submit()!
            submit_res = _json_loads(existing['submit_json'])
        else:
            # 1. INTENT phase: write intent to SQLite before touching the API.
            now_ts = _utc_now()
            seq_row = self._conn.execute(
                "SELECT COALESCE(MAX(step_seq), 0) + 1 AS next_seq FROM job_steps WHERE job_id = ?",
                (job_id,),
            ).fetchone()
            step_seq = int(seq_row['next_seq']) if seq_row else 1
            step_intent = {
                'at': now_ts,
                'step': name,
                'automatic_retry': False,
                **intent,
            }
            self._conn.execute(
                """
                INSERT INTO job_steps(
                    job_id, step_seq, name, phase, outcome, reason,
                    writes_started, write_applied, intent_json, created_at, updated_at
                )
                VALUES (?, ?, ?, 'intent', NULL, NULL, 1, 0, ?, ?, ?)
                """,
                (job_id, step_seq, name, _json_dumps(step_intent), now_ts, now_ts),
            )
            self._write_run_file(job_id, f'{step_seq:02d}-intent.json', step_intent)

            # 2. SUBMIT phase: invoke submit() exactly once.
            try:
                raw_submit = submit()
                submit_res = raw_submit if isinstance(raw_submit, dict) else (
                    {'value': raw_submit} if raw_submit is not None else {'accepted': True}
                )
            except Exception as error:
                now_ts = _utc_now()
                err_outcome = getattr(error, 'outcome', None)
                err_reason = str(error) or type(error).__name__
                observed = {}
                try:
                    observed = read() or {}
                except Exception:
                    observed = {}

                if err_outcome == 'rejected':
                    # R4 Row 1: Explicit 4xx rejection before state mutation.
                    final_outcome = 'failed'
                    writes_started = 0
                    write_applied = 0
                else:
                    # R4 Row 3: Unknown write outcome (timeout, connection drop, 5xx, or unclassified exception).
                    final_outcome = 'unknown'
                    writes_started = 1
                    write_applied = 1

                receipt = {
                    'at': now_ts,
                    'step': name,
                    'outcome': final_outcome,
                    'reason': err_reason,
                    'intent': step_intent,
                    'submit': None,
                    'writesStarted': bool(writes_started),
                    'writeApplied': bool(write_applied),
                    'no_retry': True,
                }
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET phase = 'receipt',
                        outcome = ?,
                        reason = ?,
                        writes_started = ?,
                        write_applied = ?,
                        observed_json = ?,
                        receipt_json = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (
                        final_outcome,
                        err_reason,
                        writes_started,
                        write_applied,
                        _json_dumps(observed),
                        _json_dumps(receipt),
                        now_ts,
                        job_id,
                        name,
                    ),
                )
                self.record_job_failed(
                    job_id,
                    reason=err_reason,
                    writes_started=bool(writes_started),
                    write_applied=bool(write_applied),
                )
                res = {
                    'outcome': final_outcome,
                    'observed': observed,
                    'submit': None,
                    'reason': err_reason,
                    'writesStarted': bool(writes_started),
                    'writeApplied': bool(write_applied),
                    'receipt': receipt,
                }
                res.update(map_step_to_job_status(res))
                return res

            now_ts = _utc_now()
            self._conn.execute(
                """
                UPDATE job_steps
                SET phase = 'submit',
                    submit_json = ?,
                    writes_started = 1,
                    write_applied = 1,
                    updated_at = ?
                WHERE job_id = ? AND name = ?
                """,
                (_json_dumps(submit_res), now_ts, job_id, name),
            )

        # 3. AWAIT phase: transition to 'await' and poll read() / done() until deadline.
        self._conn.execute(
            """
            UPDATE job_steps
            SET phase = 'await',
                updated_at = ?
            WHERE job_id = ? AND name = ?
            """,
            (_utc_now(), job_id, name),
        )

        start = self._time_fn()
        deadline = start + max(0.0, float(deadline_s))
        last_observed: dict = _json_loads(existing['observed_json']) if existing and existing['observed_json'] else {}
        prev_poll_snapshot: str | None = None
        read_error_count = int(existing['read_errors'] or 0) if existing else 0
        last_read_err: str | None = existing['last_read_error'] if existing else None

        while True:
            read_ok = False
            try:
                observed_val = read()
                last_observed = observed_val if isinstance(observed_val, dict) else {'value': observed_val}
                read_ok = True
            except Exception as error:
                # R8: During await, if read() raises an exception, record it and continue polling until deadline!
                read_error_count += 1
                last_read_err = str(error) or type(error).__name__
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET read_errors = ?,
                        last_read_error = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (read_error_count, last_read_err, _utc_now(), job_id, name),
                )

            if read_ok:
                obs_serialized = _json_dumps(last_observed)
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET observed_json = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (obs_serialized, _utc_now(), job_id, name),
                )

                # R7: Call on_poll(observed) ONLY when state changes!
                if on_poll is not None and obs_serialized != prev_poll_snapshot:
                    prev_poll_snapshot = obs_serialized
                    try:
                        on_poll(last_observed)
                    except Exception:
                        pass

                verdict = done(last_observed)
                if verdict is True:
                    # 4. VERIFY -> 5. RECEIPT
                    now_ts = _utc_now()
                    self._conn.execute(
                        "UPDATE job_steps SET phase = 'verify', updated_at = ? WHERE job_id = ? AND name = ?",
                        (now_ts, job_id, name),
                    )
                    receipt = {
                        'at': now_ts,
                        'step': name,
                        'outcome': 'done',
                        'intent': step_intent,
                        'submit': submit_res,
                        'observed': last_observed,
                        'writesStarted': True,
                        'writeApplied': True,
                    }
                    self._conn.execute(
                        """
                        UPDATE job_steps
                        SET phase = 'receipt',
                            outcome = 'done',
                            reason = NULL,
                            writes_started = 1,
                            write_applied = 1,
                            observed_json = ?,
                            receipt_json = ?,
                            updated_at = ?
                        WHERE job_id = ? AND name = ?
                        """,
                        (
                            obs_serialized,
                            _json_dumps(receipt),
                            now_ts,
                            job_id,
                            name,
                        ),
                    )
                    res = {
                        'outcome': 'done',
                        'observed': last_observed,
                        'submit': submit_res,
                        'reason': None,
                        'writesStarted': True,
                        'writeApplied': True,
                        'receipt': receipt,
                    }
                    res.update(map_step_to_job_status(res))
                    return res

                if isinstance(verdict, str) and verdict.startswith('failed'):
                    # R4 Row 2: submit succeeded, then done() judged failed -> outcome 'failed',
                    # receipt retains intent and submit evidence, writesStarted=True!
                    reason = verdict.split(':', 1)[1] if ':' in verdict else verdict
                    now_ts = _utc_now()
                    receipt = {
                        'at': now_ts,
                        'step': name,
                        'outcome': 'failed',
                        'reason': reason,
                        'intent': step_intent,
                        'submit': submit_res,
                        'observed': last_observed,
                        'writesStarted': True,
                        'writeApplied': True,
                        'no_retry': True,
                    }
                    self._conn.execute(
                        """
                        UPDATE job_steps
                        SET phase = 'receipt',
                            outcome = 'failed',
                            reason = ?,
                            writes_started = 1,
                            write_applied = 1,
                            observed_json = ?,
                            receipt_json = ?,
                            updated_at = ?
                        WHERE job_id = ? AND name = ?
                        """,
                        (
                            reason,
                            obs_serialized,
                            _json_dumps(receipt),
                            now_ts,
                            job_id,
                            name,
                        ),
                    )
                    self.record_job_failed(
                        job_id, reason=reason, writes_started=True, write_applied=True
                    )
                    res = {
                        'outcome': 'failed',
                        'observed': last_observed,
                        'submit': submit_res,
                        'reason': reason,
                        'writesStarted': True,
                        'writeApplied': True,
                        'receipt': receipt,
                    }
                    res.update(map_step_to_job_status(res))
                    return res

            now_mono = self._time_fn()
            if now_mono >= deadline:
                # R4 Row 4 & R8: deadline reached -> outcome 'timeout' (job-level 'unknown' + quarantine)
                reason = 'STEP_TIMEOUT'
                now_ts = _utc_now()
                receipt = {
                    'at': now_ts,
                    'step': name,
                    'outcome': 'timeout',
                    'reason': reason,
                    'intent': step_intent,
                    'submit': submit_res,
                    'observed': last_observed,
                    'readErrors': read_error_count,
                    'lastReadError': last_read_err,
                    'writesStarted': True,
                    'writeApplied': True,
                    'no_retry': True,
                }
                self._conn.execute(
                    """
                    UPDATE job_steps
                    SET phase = 'receipt',
                        outcome = 'timeout',
                        reason = ?,
                        writes_started = 1,
                        write_applied = 1,
                        observed_json = ?,
                        receipt_json = ?,
                        updated_at = ?
                    WHERE job_id = ? AND name = ?
                    """,
                    (
                        reason,
                        _json_dumps(last_observed),
                        _json_dumps(receipt),
                        now_ts,
                        job_id,
                        name,
                    ),
                )
                self.record_job_failed(
                    job_id, reason=reason, writes_started=True, write_applied=True
                )
                res = {
                    'outcome': 'timeout',
                    'observed': last_observed,
                    'submit': submit_res,
                    'reason': reason,
                    'writesStarted': True,
                    'writeApplied': True,
                    'readErrors': read_error_count,
                    'lastReadError': last_read_err,
                    'receipt': receipt,
                }
                res.update(map_step_to_job_status(res))
                return res

            sleep_dur = min(float(poll_s), max(0.0, deadline - now_mono))
            if sleep_dur > 0:
                self._sleep_fn(sleep_dur)
            elif float(poll_s) == 0.0:
                # Advance minimal tick when poll_s == 0 to avoid busy-spin in tests if clock doesn't advance
                self._sleep_fn(0.0)
