#!/usr/bin/env python3
"""只读比较本地 JSON 计划与快照；不访问 OpenViking、不写文件、不判断文献身份。Python 3.9+。"""
import json
import sys
from pathlib import Path
from typing import Any


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """拒绝静默覆盖重复 JSON 键。"""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'重复键：{key}')
        result[key] = value
    return result


def valid_value(value: Any) -> bool:
    """接受精确文本，或严格的显式缺失标记。"""
    return isinstance(value, str) or (
        isinstance(value, dict) and list(value) == ['$absent'] and value['$absent'] is True
    )


def inspect_plan(plan: dict, snapshot: dict) -> dict[str, str]:
    """按计划顺序比较路径、依赖和内容；不把未观察当作不存在。"""
    decisions: dict[str, str] = {}
    if not isinstance(plan.get('ops'), list):
        raise ValueError('ops 必须是按依赖排序的数组')
    for op in plan['ops']:
        if not isinstance(op, dict):
            raise ValueError('每项操作必须是对象')
        path = op.get('path')
        if (not isinstance(path, str) or any(c in path for c in ':\\%\x00')
                or any(s in ('', '.', '..') for s in path.split('/')) or path in decisions):
            raise ValueError(f'非法或重复的库内相对路径：{path!r}')
        deps = op.get('depends_on', [])
        if not isinstance(deps, list) or not all(isinstance(d, str) and d in decisions for d in deps):
            raise ValueError(f'{path} 的依赖未列在它之前')
        if path not in snapshot:
            raise ValueError(f'{path} 未观察；不能推断为不存在')
        before, after, current = op['before'], op['after'], snapshot[path]
        if not valid_value(before) or not valid_value(current) or not isinstance(after, str):
            raise ValueError(f'{path} 的值不符合格式；不支持删除操作')
        decisions[path] = ('already_applied' if current == after else
                           'pending' if current == before else 'conflict')
    return decisions


def self_test() -> None:
    """三个合成场景验证比较规则；领域身份和操作均由夹具预先声明。"""
    absent = {'$absent': True}
    fixtures = [
        ('同书第二版', 'books/water/ed2.md', absent, '第二版；例证已核', absent, 'pending'),
        ('标准修订版', 'standards/example/2025.md', '未登记替代关系', '据发布方：替代2020版',
         '据发布方：替代2020版', 'already_applied'),
        ('同名行业报告', 'reports/example.md', '机构甲；年度2024', '机构甲；年度2025',
         '机构乙；年度2025', 'conflict'),
    ]
    for label, path, before, after, seen, expected in fixtures:
        op = {'path': path, 'before': before, 'after': after}
        observed = inspect_plan({'ops': [op]}, {path: seen})
        if observed != {path: expected}:
            raise RuntimeError(f'{label} 自检失败：{observed}')
        print(f'PASS {label}: {expected}')
    try:
        inspect_plan({'ops': [{'path': 'missing.md', 'before': absent, 'after': '样本'}]}, {})
    except ValueError:
        print('PASS 未观察的路径不当作缺失')
    else:
        raise RuntimeError('缺少快照路径却未被拒绝')


def main(args: list[str]) -> int:
    """退出码：0 比对无冲突或自检通过；1 有冲突；2 输入错误；3 自检失败。"""
    try:
        if args == ['--self-test']:
            self_test()
            return 0
        if len(args) != 2:
            raise ValueError('用法：check_plan.py --self-test 或 check_plan.py PLAN.json READBACK.json')
        plan, snapshot = [json.loads(Path(p).read_text(encoding='utf-8'), object_pairs_hook=unique)
                          for p in args]
        if not isinstance(plan, dict) or not isinstance(snapshot, dict):
            raise ValueError('输入必须是两个 JSON 对象')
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
