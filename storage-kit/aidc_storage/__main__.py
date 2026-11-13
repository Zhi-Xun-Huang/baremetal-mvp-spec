"""Local JSON planning CLI. No apply flag, API client or hardware entry point."""
import argparse
import json
import math
from pathlib import Path
import sys

from .core import Blocked, ansible_handoff, compile_plan, digest, os_raid_config, simulate


def load(path):
    def pairs(items):
        obj = {}
        for key, value in items:
            if key in obj:
                raise Blocked('Duplicate JSON key')
            obj[key] = value
        return obj
    with Path(path).open('rb') as source:
        raw = source.read(4 * 1024 * 1024 + 1)
    if len(raw) > 4 * 1024 * 1024:
        raise Blocked('Input exceeds 4 MiB')
    try:
        result = json.loads(raw, object_pairs_hook=pairs,
                            parse_constant=lambda _: (_ for _ in ()).throw(Blocked('Non-finite JSON')))
    except RecursionError as error:
        raise Blocked('JSON nesting exceeds parser limit') from error
    # Python versions have different parser recursion limits; enforce our own
    # portable maximum without recursive traversal or a breadth-sized worklist.
    stack = [(iter([result]), 0)]
    while stack:
        iterator, depth = stack[-1]
        try:
            value = next(iterator)
        except StopIteration:
            stack.pop()
            continue
        if isinstance(value, float) and not math.isfinite(value):
            raise Blocked('Non-finite JSON number')
        if isinstance(value, (dict, list)):
            if depth >= 64:
                raise Blocked('JSON nesting exceeds 64 levels')
            stack.append((iter(value.values() if isinstance(value, dict) else value), depth + 1))
    return result


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(1, 'Invalid arguments: ' + message + '\n')


def save_new(path, value):
    with Path(path).open('x', encoding='utf-8') as target:
        json.dump(value, target, ensure_ascii=True, indent=2, allow_nan=False)
        target.write('\n')


def save_plan_bundle(destination, plan):
    artifacts = {'plan.json': plan}
    if plan['mode'] != 'erase-only':
        artifacts.update({'target-raid-config.candidate.json': os_raid_config(plan),
                          'ansible-handoff.candidate.json': ansible_handoff(plan)})
    for name, value in artifacts.items():
        save_new(destination / name, value)
    save_new(destination / 'candidate-manifest.json', {
        'schema_version': 'aidc-storage-candidate-bundle/v1', 'node_uuid': plan['node_uuid'],
        'plan_sha256': plan['plan_sha256'], 'executable': False,
        'files_canonical_sha256': {name: digest(value) for name, value in artifacts.items()}})


def main():
    parser = Parser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    plan = commands.add_parser('plan')
    plan.add_argument('--inventory', required=True)
    plan.add_argument('--profile', required=True)
    plan.add_argument('--mode', choices=['full-recycle', 'os-reinstall', 'erase-only'], required=True)
    plan.add_argument('--bindings')
    plan.add_argument('--output-dir', required=True)
    sim = commands.add_parser('simulate')
    sim.add_argument('--plan', required=True)
    sim.add_argument('--inventory', required=True)
    sim.add_argument('--profile', required=True)
    sim.add_argument('--failure-at', type=int)
    sim.add_argument('--output', required=True)
    sim.add_argument('--verbose', action='store_true')
    args = parser.parse_args()
    try:
        if args.command == 'plan':
            report, profile = load(args.inventory), load(args.profile)
            result = compile_plan(report, profile, args.mode, load(args.bindings) if args.bindings else None)
            destination = Path(args.output_dir)
            destination.mkdir(parents=False, exist_ok=False)
            save_plan_bundle(destination, result)
            print(json.dumps({'status': 'candidate-only', 'output_dir': str(destination),
                              'plan_sha256': result['plan_sha256'], 'executable': False}))
            return 0
        # Reserve output before simulation so a rerun cannot overwrite prior evidence.
        with Path(args.output).open('x', encoding='utf-8') as target:
            def checkpoint(value):
                target.seek(0)
                target.truncate()
                json.dump(value, target, indent=2, allow_nan=False)
                target.write('\n')
                target.flush()
            checkpoint({'status': 'validation-pending', 'simulation': True,
                        'hardware_actions_executed': False})
            def event(record):
                if args.verbose:
                    print('AIDC_STORAGE ' + json.dumps(record), file=sys.stderr, flush=True)
            try:
                report, profile = load(args.inventory), load(args.profile)
                result = simulate(load(args.plan), report, profile, args.failure_at, event)
            except (Blocked, OSError, ValueError, KeyError, TypeError, RecursionError):
                checkpoint({'status': 'validation-blocked', 'simulation': True,
                            'hardware_actions_executed': False})
                raise
            checkpoint(result)
        print(json.dumps({'status': result['status'], 'hardware_actions_executed': False}))
        return 0 if result['status'] == 'simulated-completed' else 2
    except (Blocked, OSError, ValueError, KeyError, TypeError, RecursionError) as error:
        print('Storage planning stopped: ' + str(error) + '. No hardware actions or automatic retry.',
              file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
