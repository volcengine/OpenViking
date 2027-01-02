# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.merge_op import MergeOp
from openviking.session.memory.utils.uri import generate_uri
from openviking.system_assets import builtin_memory_templates_dir


@pytest.mark.parametrize(
    ("template", "fields", "expected"),
    [
        ("entities", {"category": "Tools", "name": "OpenViking"}, "tools/OpenViking.md"),
        ("entities", {"category": "功能", "name": "图片记忆"}, "功能/图片记忆.md"),
        (
            "experimental_memory/entities",
            {"category": "Tools", "name": "ChatGPT"},
            "tools/ChatGPT.md",
        ),
        (
            "preferences",
            {"user": "Alice", "topic": "Python code style"},
            "alice/Python_code_style.md",
        ),
        ("preferences", {"user": "Alice", "topic": "周报写法"}, "alice/周报写法.md"),
    ],
)
def test_builtin_card_uris_preserve_name_case_and_normalize_directories(template, fields, expected):
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_yaml(str(builtin_memory_templates_dir() / f"{template}.yaml"))
    memory_type = template.split("/")[-1]
    schema = registry.get(memory_type)

    assert generate_uri(schema, fields, user_space="u") == (
        f"viking://user/u/memories/{memory_type}/{expected}"
    )
    if memory_type == "entities":
        fields_by_name = {field.name: field for field in schema.fields}
        assert fields_by_name["category"].merge_op == MergeOp.REPLACE
        assert fields_by_name["name"].merge_op == MergeOp.REPLACE
