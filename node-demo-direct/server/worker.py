"""W-14 I1 / I6 (Round 2: R5, R10, R12): Local Python Worker entrypoint.

Reads a single JSON request from stdin, routes to `onboarding_remote` or
`remote`, injects:
  - `api = OpenStackApi(os_credentials.session_factory(cfg))`
  - `engine = JobEngine(db_path, runs_dir=runs_dir)`
  - `emit = emit`
  - `report_source = ReportSource(report_db_path, conductor_reader=..., cross_check=...)`
and streams:
    AIDC_DEMO_EVENT <json>
    AIDC_DEMO_RESULT <json>
on stdout while ensuring credentials and report tokens never leak to stdout or stderr.
"""
from __future__ import annotations

import inspect
import json
import os
from pathlib import Path
import sys
from typing import Any, Callable

# Ensure sibling modules in server/ are importable regardless of cwd.
SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from jobengine import JobEngine
from openstack_api import ApiFailure, OpenStackApi
import os_credentials


ONBOARDING_ACTIONS = frozenset({
    'enroll-node',
    'resolve-enrollment',
    'old-node-preview',
    'remove-old-node',
    'registration-preview',
    'registration-edit',
    'ip-preview',
    'set_ip',
    'ip-receipt',
})

REPORT_ACTIONS = frozenset({
    'inspect',
    'erase',
    'recycle',
})


def make_emitter(stream=None) -> Callable[[dict[str, Any]], None]:
    out = stream or sys.stdout

    def emit(event: dict[str, Any] | str) -> None:
        if isinstance(event, str):
            payload = {'message': event}
        elif isinstance(event, dict):
            payload = event
        else:
            payload = {'message': str(event)}
        out.write('AIDC_DEMO_EVENT ' + json.dumps(payload, ensure_ascii=True) + '\n')
        out.flush()

    return emit


def make_conductor_reader(config: dict[str, Any] | None = None) -> Callable[[str, str], dict[str, Any]] | None:
    """R12 finalized: No conductor SSH reader is implemented; returns None by default.

    Unless an explicit `reader` callable is injected in tests, `conductor_reader`
    stays `None` while `cross_check=True` remains enabled so `erase` report verification
    fails closed (`REPORT_CROSS_CHECK_UNAVAILABLE`) until HAProxy TLS is online.
    """
    cfg = dict(config or {})
    custom = cfg.get('reader')
    if callable(custom):
        return custom
    return None


def _resolve_config(request: dict[str, Any]) -> dict[str, Any]:
    state_dir = Path(os.environ.get('AIDC_STATE_DIR') or (SERVER_DIR.parent / '.state'))
    db_path = (
        request.get('_dbPath')
        or os.environ.get('AIDC_JOBENGINE_DB')
        or str(state_dir / 'jobengine.sqlite')
    )
    runs_dir = (
        request.get('_runsDir')
        or request.get('receiptRoot')
        or os.environ.get('AIDC_RUNS_DIR')
        or str(state_dir / 'runs')
    )
    report_db_path = (
        request.get('_reportDbPath')
        or os.environ.get('AIDC_REPORT_DB')
        or str(state_dir / 'ipa-reports.sqlite')
    )
    cred_cfg = (
        request.get('_credentialsConfig')
        or os.environ.get('AIDC_OS_CREDENTIALS_CONFIG')
        or '/etc/aidc-demo/credentials/openstack.json'
    )
    if '_crossCheckConductor' in request:
        cross_check = bool(request['_crossCheckConductor'])
    elif 'AIDC_CROSS_CHECK_CONDUCTOR' in os.environ:
        cross_check = os.environ['AIDC_CROSS_CHECK_CONDUCTOR'].strip().lower() not in ('0', 'false', 'no')
    else:
        cross_check = True

    return {
        'db_path': str(db_path),
        'runs_dir': str(runs_dir),
        'report_db_path': str(report_db_path),
        'cred_cfg': str(cred_cfg),
        'cross_check': cross_check,
        'conductor_config': request.get('_conductorConfig') or {},
    }


def build_report_source(
    report_db_path: str,
    *,
    cross_check: bool = True,
    conductor_reader: Callable[[str, str], Any] | None = None,
    required: bool = False,
) -> Any:
    """R12 / I6: Import `report_source.ReportSource` and construct it.

    If `report_source.py` is not yet present and `required=True`, raises a clear
    `RuntimeError('REPORT_SOURCE_MODULE_MISSING')`.
    """
    try:
        import report_source as rs_mod  # type: ignore[import-not-found]
    except ImportError:
        if required:
            raise RuntimeError('REPORT_SOURCE_MODULE_MISSING') from None
        return None
    if rs_mod is None:
        if required:
            raise RuntimeError('REPORT_SOURCE_MODULE_MISSING')
        return None

    cls = getattr(rs_mod, 'ReportSource', None)
    if not callable(cls):
        if required:
            raise RuntimeError('REPORT_SOURCE_CLASS_MISSING')
        return None

    return cls(report_db_path, conductor_reader=conductor_reader, cross_check=cross_check)


def _resume_await_step(
    *,
    job_id: str,
    step_row: dict[str, Any],
    saved_req: dict[str, Any] | None,
    request: dict[str, Any],
    api: Any,
    engine: JobEngine,
    emit_fn: Callable[[dict[str, Any]], None],
) -> dict[str, Any]:
    """R5 / T10 #2: Continue an already-submitted step via `engine.step()` ONLY.

    NEVER re-dispatches the original request (which would re-run pre-submit writes
    or fail on redacted reportUpload tokens), and NEVER calls `submit()`.
    """
    step_name = str(step_row.get('name') or '')
    intent = dict(step_row.get('intent') or {})
    profile = (saved_req or {}).get('profile') or request.get('profile') or {}
    node_id = str(intent.get('node_uuid') or profile.get('nodeUuid') or request.get('nodeUuid') or '')
    expected = intent.get('expected')
    op_name = str(intent.get('operation') or step_name)
    is_power = (op_name == 'power' or op_name.endswith('-power') or expected in ('power off', 'power on'))

    default_deadline = (
        7200 if expected == 'active'
        else (300 if is_power else (57600 if (saved_req or {}).get('action') in ('erase', 'recycle') else 1800))
    )
    deadline_s = int(request.get('_resumeDeadlineS') or intent.get('deadline_s') or default_deadline)
    poll_s = float(request.get('_resumePollS') if '_resumePollS' in request else (8 if expected == 'active' else 15))

    def forbidden_submit() -> dict[str, Any]:
        raise AssertionError('R5 violation: submit() must never be called during resume-job')

    def read() -> dict[str, Any]:
        if api is None:
            raise RuntimeError('OPENSTACK_API_REQUIRED')
        n = api.get_node(node_id)
        if n.get('uuid', n.get('id')) != node_id:
            raise RuntimeError('NODE_IDENTITY_CHANGED')
        if profile and profile.get('nodeUuid') == node_id and profile.get('nodeName'):
            if n.get('name') != profile['nodeName']:
                raise RuntimeError('NODE_IDENTITY_CHANGED')
        observed = {
            k: n.get(k)
            for k in (
                'uuid',
                'id',
                'name',
                'provision_state',
                'target_provision_state',
                'power_state',
                'target_power_state',
                'maintenance',
                'reservation',
            )
        }
        observed['last_error'] = 'PRESENT' if n.get('last_error') else None
        return observed

    def done(n: dict[str, Any]) -> bool | str:
        if expected is None:
            return True
        state = n.get('power_state' if is_power else 'provision_state')
        if (
            state == expected
            and not n.get('target_power_state' if is_power else 'target_provision_state')
            and not n.get('last_error')
        ):
            return True
        if n.get('last_error') or (not is_power and (str(state).endswith('failed') or state == 'error')):
            return (
                'failed:DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE'
                if expected == 'active'
                else 'failed:CLI_WRITE_RESULT_UNCERTAIN'
            )
        return False

    last_state: list[Any] = [None]

    def on_poll(observed: dict[str, Any]) -> None:
        state = observed.get('power_state' if is_power else 'provision_state')
        if state is not None and state != last_state[0]:
            last_state[0] = state
            emit_fn({'kind': 'info', 'message': 'Ironic 狀態：' + str(state)})

    step_res = engine.step(
        job_id,
        step_name,
        intent=intent,
        submit=forbidden_submit,
        read=read,
        done=done,
        deadline_s=deadline_s,
        poll_s=poll_s,
        on_poll=on_poll,
    )
    if step_res.get('outcome') == 'done':
        # Lifecycle readback verification after engine done (matching remote.wait_state)
        if expected is not None and done(read()) is not True:
            drift_reason = 'DEPLOYMENT_STATE_DRIFTED' if expected == 'active' else 'LIVE_STATE_DRIFTED'
            engine.record_job_failed(job_id, reason=drift_reason, writes_started=True, write_applied=True)
            return {
                'ok': False,
                'reason': drift_reason,
                'writesStarted': True,
                'writeApplied': True,
                'outcome': 'failed',
                'jobStatus': 'failed',
                'quarantine': False,
                'automatic_retry': False,
            }
        action_name = str((saved_req or {}).get('action') or intent.get('operation') or 'resume')
        if node_id:
            engine.record_job_completed(job_id, action=action_name, node_uuid=node_id)
    return step_res


def _needs_report_source(request: dict[str, Any]) -> bool:
    action = request.get('action')
    if action in REPORT_ACTIONS:
        return True
    if request.get('refreshInventory'):
        return True
    if request.get('retryOf') and action in ('ready', 'deploy'):
        return True
    return False


def dispatch_request(
    request: dict[str, Any],
    *,
    api: Any = None,
    engine: JobEngine | None = None,
    emit: Callable[[dict[str, Any]], None] | None = None,
    report_source: Any = None,
) -> dict[str, Any]:
    if not isinstance(request, dict):
        return {'ok': False, 'writesStarted': False, 'reason': 'INVALID_WORKER_REQUEST'}

    emit_fn = emit or make_emitter()
    action = request.get('action')
    cfg = _resolve_config(request)

    own_engine = False
    if engine is None:
        engine = JobEngine(cfg['db_path'], runs_dir=cfg['runs_dir'])
        own_engine = True

    try:
        # Built-in worker-level R5 resume action for interrupted jobs:
        if action == 'resume-job':
            job_id = str(request.get('jobId') or '')
            if not job_id:
                return {'ok': False, 'writesStarted': False, 'reason': 'JOB_ID_REQUIRED'}
            saved_hold = engine.get_job_request(job_id)
            if (saved_hold or {}).get('origin') in ('active','manageable') and saved_hold.get('action') in ('burnin','burnin_finish'):
                if api is None and os.path.exists(cfg['cred_cfg']):
                    api = OpenStackApi(os_credentials.session_factory(cfg['cred_cfg']))
                if report_source is None:
                    report_source = build_report_source(cfg['report_db_path'],cross_check=cfg['cross_check'],
                        conductor_reader=make_conductor_reader(cfg['conductor_config']),required=True)
                import remote
                return remote.run({**saved_hold,'burninResume':True,'holdBackup':request.get('holdBackup'),
                                   'reportUpload':request.get('reportUpload')},
                                  api=api,engine=engine,emit=emit_fn,report_source=report_source)
            if request.get('burninAction'):
                return {'ok':False,'jobStatus':'unknown','outcome':'unknown','reason':'BURNIN_RESUME_INVALID'}
            if (saved_hold or {}).get('action') in ('hold_start','hold_restore'):
                if api is None and os.path.exists(cfg['cred_cfg']):
                    api = OpenStackApi(os_credentials.session_factory(cfg['cred_cfg']))
                import remote
                return remote.run({**saved_hold,'holdResume':True,'holdBackup':request.get('holdBackup')},
                                  api=api,engine=engine,emit=emit_fn)
            if 'holdBackup' in request:
                return {'ok':False,'jobStatus':'unknown','quarantine':True,'reason':'CUSTOMER_HOLD_RESUME_INVALID'}
            steps = engine.resume(job_id)
            writes_started = any(s.get('writesStarted') for s in steps)
            unknown_step = next((s for s in steps if s.get('outcome') in ('unknown', 'timeout')), None)
            if unknown_step is not None:
                return {
                    'ok': False,
                    'writesStarted': True,
                    'writeApplied': None,
                    'outcome': 'unknown',
                    'jobStatus': 'unknown',
                    'quarantine': True,
                    'reason': unknown_step.get('reason') or 'SUBMIT_INTERRUPTED_UNKNOWN',
                    'steps': steps,
                }
            # T10 #2: NEVER re-dispatch the original request (which would re-run pre-submit writes
            # and fail on redacted reportUpload tokens). Only resume steps in 'await' via engine.step().
            await_steps = [s for s in steps if s.get('phase') == 'await' and s.get('outcome') is None]
            if await_steps:
                if api is None and os.path.exists(cfg['cred_cfg']):
                    sf = os_credentials.session_factory(cfg['cred_cfg'])
                    api = OpenStackApi(sf)
                saved_req = engine.get_job_request(job_id)
                for await_step in await_steps:
                    step_res = _resume_await_step(
                        job_id=job_id,
                        step_row=await_step,
                        saved_req=saved_req,
                        request=request,
                        api=api,
                        engine=engine,
                        emit_fn=emit_fn,
                    )
                    if step_res.get('outcome') != 'done':
                        updated_steps = [
                            engine._row_to_step_dict(r)
                            for r in engine._conn.execute(
                                "SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_seq ASC",
                                (job_id,),
                            ).fetchall()
                        ]
                        outcome = step_res.get('outcome') or 'unknown'
                        job_status = step_res.get('jobStatus') or (
                            'failed' if outcome == 'failed' else 'unknown'
                        )
                        return {
                            'ok': False,
                            'writesStarted': True,
                            'writeApplied': step_res.get('writeApplied'),
                            'outcome': outcome,
                            'jobStatus': job_status,
                            'quarantine': bool(step_res.get('quarantine', job_status == 'unknown')),
                            'reason': step_res.get('reason') or 'STEP_TIMEOUT',
                            'steps': updated_steps,
                        }
                updated_steps = [
                    engine._row_to_step_dict(r)
                    for r in engine._conn.execute(
                        "SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_seq ASC",
                        (job_id,),
                    ).fetchall()
                ]
                return {
                    'ok': True,
                    'writesStarted': True,
                    'writeApplied': True,
                    'outcome': 'done',
                    'jobStatus': 'completed',
                    'quarantine': False,
                    'steps': updated_steps,
                }
            failed_step = next((s for s in steps if s.get('outcome') == 'failed'), None)
            if failed_step is not None:
                return {
                    'ok': False,
                    'writesStarted': writes_started,
                    'writeApplied': failed_step.get('writeApplied'),
                    'outcome': 'failed',
                    'jobStatus': 'failed',
                    'quarantine': False,
                    'reason': failed_step.get('reason') or 'STEP_FAILED',
                    'steps': steps,
                }
            return {
                'ok': True,
                'writesStarted': writes_started,
                'writeApplied': writes_started,
                'outcome': 'done',
                'jobStatus': 'completed',
                'quarantine': False,
                'steps': steps,
            }

        # R10: Ensure request carries receiptRoot = engine.runs_dir when not explicitly set
        if engine.runs_dir is not None and 'receiptRoot' not in request:
            request = {**request, 'receiptRoot': str(engine.runs_dir)}

        if request.get('jobId') and action in ('prepare', 'inspect', 'erase', 'ready', 'deploy', 'recycle'):
            engine.record_job_request(str(request['jobId']), request)

        if api is None and os.path.exists(cfg['cred_cfg']):
            sf = os_credentials.session_factory(cfg['cred_cfg'])
            api = OpenStackApi(sf)

        if report_source is None and action not in ONBOARDING_ACTIONS:
            reader = make_conductor_reader(cfg['conductor_config'])
            report_source = build_report_source(
                cfg['report_db_path'],
                cross_check=cfg['cross_check'],
                conductor_reader=reader,
                required=bool(request.get('_requireReportSource')) or (api is not None and _needs_report_source(request)),
            )

        if action in ONBOARDING_ACTIONS:
            import onboarding_remote as target_mod
        else:
            import remote as target_mod

        # Prefer W-14 I1 `run(request, *, api, engine, emit, report_source=...)`
        run_fn = getattr(target_mod, 'run', None)
        if callable(run_fn):
            sig = inspect.signature(run_fn)
            has_var_kw = any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
            kwargs: dict[str, Any] = {}
            if 'api' in sig.parameters or has_var_kw:
                kwargs['api'] = api
            if 'engine' in sig.parameters or has_var_kw:
                kwargs['engine'] = engine
            if 'emit' in sig.parameters or has_var_kw:
                kwargs['emit'] = emit_fn
            if 'report_source' in sig.parameters or has_var_kw:
                kwargs['report_source'] = report_source
            if 'runs_dir' in sig.parameters:
                kwargs['runs_dir'] = str(engine.runs_dir) if engine.runs_dir else None
            return run_fn(request, **kwargs)

        if action in ONBOARDING_ACTIONS and hasattr(target_mod, 'run_request'):
            conn_factory = (lambda: api._connection('onboard')) if api is not None else None
            return target_mod.run_request(
                request,
                connection_factory=conn_factory,
                receipt_root=str(engine.runs_dir) if engine.runs_dir else None,
            )
        if hasattr(target_mod, 'main'):
            return target_mod.main(request)
        return {'ok': False, 'writesStarted': False, 'reason': 'WORKER_ENTRYPOINT_MISSING'}
    except os_credentials.CredentialConfigError as error:
        return {'ok': False, 'writesStarted': False, 'reason': error.code}
    except ApiFailure as error:
        return {
            'ok': False,
            'writesStarted': bool(error.write and error.outcome != 'rejected'),
            'reason': str(error),
            'failure': error.context,
        }
    except RuntimeError as error:
        writes_started = bool(getattr(error, 'writes_started', False))
        return {'ok': False, 'writesStarted': writes_started, 'reason': str(error)}
    except Exception as error:
        return {
            'ok': False,
            'writesStarted': False,
            'reason': type(error).__name__,
        }
    finally:
        if own_engine and engine is not None:
            try:
                engine.close()
            except Exception:
                pass


def main(stdin=None, stdout=None) -> int:
    in_stream = stdin or sys.stdin
    out_stream = stdout or sys.stdout
    emit = make_emitter(out_stream)
    try:
        raw = in_stream.read()
        if not raw or not raw.strip():
            result = {'ok': False, 'writesStarted': False, 'reason': 'EMPTY_WORKER_REQUEST'}
        else:
            request = json.loads(raw)
            result = dispatch_request(request, emit=emit)
    except json.JSONDecodeError:
        result = {'ok': False, 'writesStarted': False, 'reason': 'INVALID_WORKER_JSON'}
    except Exception as error:
        result = {'ok': False, 'writesStarted': False, 'reason': type(error).__name__}

    out_stream.write('AIDC_DEMO_RESULT ' + json.dumps(result, ensure_ascii=True) + '\n')
    out_stream.flush()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
