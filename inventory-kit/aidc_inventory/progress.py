"""Bounded, allowlisted journal/KVM progress. Never mirror arguments or reports."""
from contextlib import contextmanager
from contextvars import ContextVar
import logging
import os
import re
import stat
import threading
import time

LOG = logging.getLogger(__name__)
ACTIVE = ContextVar('aidc_inventory_progress', default=None)
STAGES = frozenset({'inventory', 'identity', 'system', 'cpu', 'memory', 'gpus',
                    'interfaces', 'disks', 'disk_probe', 'report', 'journal'})
STATUSES = frozenset({'complete', 'partial', 'unavailable'})


def console_write(line):
    payload = (line + '\n').encode('ascii', errors='replace')[:1024]
    for path, device in (('/dev/tty1', (4, 1)), ('/dev/console', (5, 1))):
        try:
            fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK | getattr(os, 'O_NOCTTY', 0)
                         | getattr(os, 'O_NOFOLLOW', 0))
            try:
                mode = os.fstat(fd)
                if stat.S_ISCHR(mode.st_mode) and (os.major(mode.st_rdev), os.minor(mode.st_rdev)) == device:
                    os.write(fd, payload)
            finally:
                os.close(fd)
        except (OSError, ValueError, AttributeError):
            pass  # An unavailable console must not change collection outcome.


def reason_categories(errors):
    categories = set()
    for item in errors:
        reason = item.get('reason', '') if isinstance(item, dict) else item
        if not isinstance(reason, str):
            categories.add('unknown')
            continue
        found = False
        for fragment, token in [('tool_missing', 'missing_tool'), ('timeout', 'timeout'),
                                ('unreadable', 'unreadable'), ('symlink', 'unsafe_path'),
                                ('duplicate', 'duplicate'), ('unknown', 'unknown'),
                                ('missing', 'missing_data'), ('invalid', 'invalid_data'),
                                ('failed', 'query_failed'), ('unparseable', 'invalid_data')]:
            if fragment in reason:
                categories.add(token)
                found = True
                break
        if not found:
            categories.add('see_report')
    return ','.join(sorted(categories)) or 'none'


class Progress:
    def __init__(self, node_uuid, run_id, console=False, sink=None, interval=15):
        self.node = str(node_uuid)
        self.run = str(run_id)
        # Context identifiers are validated again to prevent log injection.
        import uuid
        self.node = str(uuid.UUID(self.node))
        self.run = str(uuid.UUID(self.run))
        self.console = console
        self.sink = sink
        self.interval = interval

    def emit(self, stage, event, **fields):
        if stage not in STAGES or event not in ('start', 'running', 'done', 'failed'):
            raise ValueError('Unknown progress event')
        safe = []
        for key, value in sorted(fields.items()):
            if key in ('elapsed_ms', 'devices', 'issues', 'index', 'supported', 'unknown', 'chunks') and type(value) is int and value >= 0:
                safe.append(f'{key}={value}')
            elif key == 'status' and value in STATUSES:
                safe.append(f'{key}={value}')
            elif key == 'reason' and isinstance(value, str) and re.fullmatch(r'[a-z_,]{1,160}', value):
                safe.append(f'{key}={value}')
        line = f'[AIDC INVENTORY] node={self.node} run={self.run} stage={stage} event={event}'
        line += (' ' + ' '.join(safe)) if safe else ''
        try:
            if self.sink is not None:
                self.sink(line)
            else:
                LOG.info('%s', line)
        except Exception:
            pass
        if self.console:
            console_write(line)

    @contextmanager
    def stage(self, name, **fields):
        started = time.monotonic()
        stop = threading.Event()
        result = dict(fields)
        self.emit(name, 'start', **fields)
        def heartbeat():
            while not stop.wait(self.interval):
                self.emit(name, 'running', elapsed_ms=int((time.monotonic() - started) * 1000), **fields)
        thread = None
        try:
            candidate = threading.Thread(target=heartbeat, daemon=True)
            candidate.start()
            thread = candidate
        except (RuntimeError, OSError):
            pass  # Progress is optional even when no heartbeat thread can start.
        try:
            yield result
        except BaseException:
            self.emit(name, 'failed', elapsed_ms=int((time.monotonic() - started) * 1000), reason='operation_failed', **fields)
            raise
        else:
            self.emit(name, 'done', elapsed_ms=int((time.monotonic() - started) * 1000), **result)
        finally:
            stop.set()
            if thread is not None:
                thread.join(timeout=1)


@contextmanager
def session(node_uuid, run_id, console=False, sink=None):
    current = ACTIVE.get()
    if current is not None:
        yield current
        return
    current = Progress(node_uuid, run_id, console, sink)
    token = ACTIVE.set(current)
    try:
        yield current
    finally:
        ACTIVE.reset(token)


def section(name, function, *args):
    observer = ACTIVE.get()
    if observer is None:
        return function(*args)
    with observer.stage(name) as details:
        result = function(*args)
        info, status, errors = result
        details.update(status=status, issues=len(errors), reason=reason_categories(errors))
        if isinstance(info.get('devices'), list):
            details['devices'] = len(info['devices'])
        return result


def disk_probe(function, disk, runner, index):
    observer = ACTIVE.get()
    if observer is None:
        return function(disk, runner)
    with observer.stage('disk_probe', index=index) as details:
        result = function(disk, runner)
        if isinstance(result, dict):
            methods = result.get('methods') or {}
            errors = result.get('errors') or []
            details.update(status=result.get('status'), issues=len(errors), reason=reason_categories(errors),
                           supported=sum(value == 'supported' for value in methods.values()),
                           unknown=sum(value == 'unknown' for value in methods.values()))
        return result
