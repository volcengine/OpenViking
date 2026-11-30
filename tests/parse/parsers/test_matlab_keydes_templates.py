# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The shipped block-description templates.

Each parameter carries the name, the default, the documented values and the
grouping label the dictionary was built with; rendering reads the name and the
default. These tests pin that schema and the description that comes out of it.
"""

from __future__ import annotations

import json

from openviking.parse.parsers.matlab.keydes import KeydesLibrary
from openviking.parse.parsers.matlab.slx import Block


def test_keydes_params_carry_the_documented_fields():
    """``name``, ``default``, ``values`` and ``group`` are the documented fields.

    Rendering reads the name and the default; the other two describe the parameter
    and stay with the template as the dictionary was built.
    """
    library = KeydesLibrary()
    seen = 0
    for tree in ("en", "zh"):
        index = json.loads((library.root / tree / "index.json").read_text(encoding="utf-8"))
        for entry in index:
            document = json.loads((library.root / tree / entry["file"]).read_text(encoding="utf-8"))
            seen += 1
            for parameter in document["params"]:
                assert set(parameter) == {"name", "default", "values", "group"}
                assert parameter["name"] and parameter["default"] is not None
    assert seen == 2 * len(index)


def test_gain_description_renders_from_the_template():
    library = KeydesLibrary()
    chinese = library.describe(
        Block(sid="1", name="Gain", block_type="Gain", parameters={"Gain": "3.5"}), "zh"
    )
    assert chinese == (
        "Gain",
        "将输入乘以常量，输入 1 路、输出 1 路；按 Element-wise(K.*u) 指定乘法模式；"
        "3.5 指定要与输入相乘的值、-1 指定采样之间的时间间隔、[] 指定范围检查的最小输出值、"
        "[] 指定范围检查的最大输出值、off 用于防止定点工具覆盖输出数据类型、"
        "Floor 指定定点运算的舍入模式、off 指定溢出操作的方法、Signed 指定有符号或无符号、"
        "16 指定存储量化整数的字的位大小、[] 指定增益的最小值、[] 指定增益的最大值、"
        "rule 指定 Gain 参数的数据类型，按实例取值。",
    )
    english = library.describe(
        Block(
            sid="1",
            name="Gain",
            block_type="Gain",
            parameters={"Gain": "100", "Multiplication": "Matrix(K*u)", "SampleTime": "-1"},
        ),
        "en",
    )
    assert english[0] == "Gain"
    assert english[1].startswith(
        "Multiplies the input by the gain matrix as K*u; the output size follows the matrix product;"
    )
    assert "100 sets the value by which to multiply" in english[1]
    assert "Values come from the instance." in english[1]

