#!/usr/bin/env python3
"""Compare a local JSON plan and snapshot (Python 3.9+).

This tool does not access OpenViking, write files, or determine document identity.
"""
import json
import sys
from pathlib import Path
from typing import Any


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject duplicate JSON keys instead of silently overwriting values."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'Duplicate key: {key}')
        result[key] = value
    return result


def valid_value(value: Any) -> bool:
    """Accept exact text or the explicit absence marker, and nothing else."""
    return isinstance(value, str) or (
        isinstance(value, dict) and list(value) == ['$absent'] and value['$absent'] is True
    )


def inspect_plan(plan: dict, snapshot: dict) -> dict[str, str]:
    """Check paths, dependencies, and content in plan order; never infer absence."""
    decisions: dict[str, str] = {}
    if not isinstance(plan.get('ops'), list):
        raise ValueError('ops must be an array in dependency order')
    for op in plan['ops']:
        if not isinstance(op, dict):
            raise ValueError('Each operation must be an object')
        path = op.get('path')
        if (not isinstance(path, str) or any(c in path for c in ':\\%\x00')
                or any(s in ('', '.', '..') for s in path.split('/')) or path in decisions):
            raise ValueError(f'Invalid or duplicate library-relative path: {path!r}')
        deps = op.get('depends_on', [])
        if not isinstance(deps, list) or not all(isinstance(d, str) and d in decisions for d in deps):
            raise ValueError(f'{path}: depends_on must list paths from earlier operations')
        if path not in snapshot:
            raise ValueError(f'{path} was not observed; absence cannot be inferred')
        before, after, current = op['before'], op['after'], snapshot[path]
        if not valid_value(before) or not valid_value(current) or not isinstance(after, str):
            raise ValueError(f'{path}: invalid value format; deletions are not supported')
        decisions[path] = ('already_applied' if current == after else
                           'pending' if current == before else 'conflict')
    return decisions


def self_test() -> None:
    """Test comparison rules on three synthetic cases with predefined identities and operations."""
    absent = {'$absent': True}
    fixtures = [
        ('Second edition of the same book', 'books/water/ed2.md', absent,
         'Second edition; examples verified', absent, 'pending'),
        ('Revised standard', 'standards/example/2025.md', 'No supersession recorded',
         'Publisher: supersedes the 2020 edition', 'Publisher: supersedes the 2020 edition',
         'already_applied'),
        ('Industry reports with the same title', 'reports/example.md', 'Organization A; year 2024',
         'Organization A; year 2025', 'Organization B; year 2025', 'conflict'),
    ]
    for label, path, before, after, seen, expected in fixtures:
        op = {'path': path, 'before': before, 'after': after}
        observed = inspect_plan({'ops': [op]}, {path: seen})
        if observed != {path: expected}:
            raise RuntimeError(f'{label} self-test failed: {observed}')
        print(f'PASS {label}: {expected}')
    try:
        inspect_plan({'ops': [{'path': 'missing.md', 'before': absent, 'after': 'sample'}]}, {})
    except ValueError:
        print('PASS unobserved path is not treated as absent')
    else:
        raise RuntimeError('A missing snapshot entry was not rejected')


def main(args: list[str]) -> int:
    """Exit codes: 0 no conflicts or self-test passed; 1 conflict; 2 invalid input; 3 failed self-test."""
    try:
        if args == ['--self-test']:
            self_test()
            return 0
        if len(args) != 2:
            raise ValueError('Usage: check_plan.py --self-test or check_plan.py PLAN.json READBACK.json')
        plan, snapshot = [json.loads(Path(p).read_text(encoding='utf-8'), object_pairs_hook=unique)
                          for p in args]
        if not isinstance(plan, dict) or not isinstance(snapshot, dict):
            raise ValueError('Both inputs must be JSON objects')
        decisions = inspect_plan(plan, snapshot)
        print(json.dumps(decisions, ensure_ascii=False, sort_keys=True))
        return int('conflict' in decisions.values())
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(str(error), file=sys.stderr)
        return 2
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 3


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
