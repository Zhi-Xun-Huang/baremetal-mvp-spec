"""Conservative adapter for NVIDIA's category/test/entity-result JSON shape.

Sources and limits (including the unverified installed release) are in README.
Unknown shapes return no rows, never a fabricated pass.
"""
import json

STATUSES = {'pass': 'pass', 'warn': 'warn', 'fail': 'fail', 'skip': 'skip',
            'not supported': 'not_supported', 'not_supported': 'not_supported'}


def normalize(raw, *, redact=lambda text: text):
    bad = {'results': [], 'failure': {'reason': 'DIAG_OUTPUT_UNPARSED', 'detail': 'Unrecognized DCGM diagnostic JSON'}}
    try:
        data = json.loads(raw)
        top = data['DCGM Diagnostic']
        if top.get('runtime_error') or data.get('runtime_error'):
            return bad
        categories = top['test_categories']
        if not isinstance(categories, list) or not categories:
            return bad
        rows = []
        for category in categories:
            tests = category['tests']
            if not isinstance(tests, list) or not tests:
                return bad
            for test in tests:
                name = test['name']
                if not isinstance(name, str) or not name or len(name) > 200:
                    return bad
                results = test.get('results', [])
                if not isinstance(results, list):
                    return bad
                entries = list(results)
                if 'test_summary' in test:
                    entries.append(test['test_summary'])
                if not entries:
                    return bad
                for entry in entries:
                    status = STATUSES.get(entry['status'].lower())
                    if status is None:
                        return bad
                    gpu = None
                    if any(k in entry for k in ('entity_id', 'entity_group', 'entity_group_id')):
                        group, group_id = entry.get('entity_group'), entry.get('entity_group_id')
                        if group == 'CPU' and group_id in (None, 7):
                            # Never mislabel CPU entity IDs as physical GPU IDs.
                            continue
                        if group not in (None, 'GPU') or group_id not in (None, 1):
                            return bad  # Unknown/contradictory entities cannot hide a failure.
                        gpu = entry['entity_id']
                        if type(gpu) is not int or gpu < 0:
                            return bad
                    info = redact(json.dumps({'info': entry.get('info'), 'warnings': entry.get('warnings')}, ensure_ascii=False))
                    rows.append({'test': redact(name), 'gpu_index': gpu, 'status': status, 'info': info[:1000]})
                    if len(rows) > 1024:
                        return bad
        if 'Overall Result' in data:
            overall = data['Overall Result']
            if not isinstance(overall, str) or overall.lower() not in STATUSES:
                return bad
            rows.append({'test': 'overall', 'gpu_index': None, 'status': STATUSES[overall.lower()], 'info': ''})
        return {'results': rows, 'failure': None} if rows else bad
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return bad
