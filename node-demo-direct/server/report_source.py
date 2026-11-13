"""W-14 I6: read IPA reports that ipa_reports.mjs stored, for the Python worker.

Read-only on the receiver's SQLite. A missing report is None (the flow then uses
its existing "report missing" reason code); it never waits. During the 3b
transition an erase report must also match the copy decoded from conductor
logs, because over plain http a node on the provisioning network could have
uploaded a forged report with a sniffed token.
"""
import hashlib
import json
import sqlite3

KINDS = ('inventory', 'diagnostic', 'preflight', 'erase', 'os_raid', 'burnin')
CROSS_CHECK_KINDS = ('erase',)


class ReportMismatch(RuntimeError):
    """The uploaded report disagrees with the conductor-log copy (or is corrupt)."""

    def __init__(self, reason, node, run, kind):
        super().__init__(reason)
        self.reason, self.node, self.run, self.kind = reason, node, run, kind


def canonical_sha256(report):
    return hashlib.sha256(json.dumps(report, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


class ReportSource:
    def __init__(self, db_path, *, conductor_reader=None, cross_check=True):
        self.db_path = db_path
        self.conductor_reader = conductor_reader
        self.cross_check = cross_check

    def _row(self, node, run, kind):
        conn = sqlite3.connect('file:' + self.db_path + '?mode=ro', uri=True, timeout=10)
        try:
            # IPA publishes several checkpoints per run/kind; the latest received is the result.
            return conn.execute('SELECT sha256,file,received_at FROM report_versions WHERE node=? AND run=? AND kind=?'
                                ' ORDER BY seq DESC LIMIT 1', (node, run, kind)).fetchone()
        except sqlite3.OperationalError:
            pass  # receiver predates versioning
        try:
            return conn.execute('SELECT sha256,file,received_at FROM reports WHERE node=? AND run=? AND kind=?',
                                (node, run, kind)).fetchone()
        except sqlite3.OperationalError:
            return None  # receiver has not created its tables yet: nothing uploaded
        finally:
            conn.close()

    def read(self, node, run, kind):
        if kind not in KINDS:
            raise ValueError('unsupported report kind')
        row = self._row(node, run, kind)
        if row is None:
            return None
        expected, path, received_at = row
        with open(path, 'rb') as handle:
            body = handle.read()
        if hashlib.sha256(body).hexdigest() != expected:
            raise ReportMismatch('REPORT_FILE_ALTERED', node, run, kind)
        report = json.loads(body.decode('utf-8'))
        if report.get('node_uuid') != node or report.get('run_id') != run:
            raise ReportMismatch('REPORT_BINDING_MISMATCH', node, run, kind)
        if self.cross_check and kind in CROSS_CHECK_KINDS:
            if self.conductor_reader is None:
                raise ReportMismatch('REPORT_CROSS_CHECK_UNAVAILABLE', node, run, kind)
            logged = self.conductor_reader(node, run)
            if logged is None:
                raise ReportMismatch('REPORT_CROSS_CHECK_MISSING', node, run, kind)
            if canonical_sha256(logged) != canonical_sha256(report):
                raise ReportMismatch('REPORT_CROSS_CHECK_MISMATCH', node, run, kind)
        return {'report': report, 'sha256': expected, 'receivedAt': received_at, 'channel': 'upload'}
