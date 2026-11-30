# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The shipped block-description templates.

``params[].values`` (the parameter values and the official sentences describing
them) and ``params[].group`` are documentation quotes the renderer never reads,
so the dictionary ships without them. These tests pin that schema and the
description that comes out of it.
"""

from __future__ import annotations

import json
import re

from openviking.parse.parsers.matlab.keydes import KeydesLibrary
from openviking.parse.parsers.matlab.slx import Block


def test_keydes_keeps_only_parameter_names_and_defaults():
    """``params[].values`` and ``params[].group`` are documentation quotes, not input.

    Rendering reads the name and the default only, so the two fields are not
    shipped; every template has to stay renderable without them.
    """
    library = KeydesLibrary()
    seen = 0
    for tree in ("en", "zh"):
        index = json.loads((library.root / tree / "index.json").read_text(encoding="utf-8"))
        for entry in index:
            document = json.loads((library.root / tree / entry["file"]).read_text(encoding="utf-8"))
            seen += 1
            for parameter in document["params"]:
                assert set(parameter) == {"name", "default"}
    assert seen == 2 * len(index)


def test_gain_description_is_the_same_without_the_dropped_fields():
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


# Lead sentences that used to repeat the documentation wording word for word. The
# parameters, options and formulas behind them are unchanged, so these templates
# still render every placeholder; only the opening sentence is this repository's.
REWRITTEN_LEADS = {
    "Detect Rise Positive": (
        "Flag a rising edge when the input has just gone above zero",
        "输入刚从零或负值跳成严格正值时",
    ),
    "Tapped Delay Enabled Resettable Synchronous": (
        "Hold a scalar signal for several sample periods and emit every delayed copy",
        "把标量信号缓存若干采样周期并逐拍输出每份延迟副本",
    ),
    "DemStatusInject": (
        "Force an event failure so the diagnostic recovery path can be exercised",
        "人为造一个事件故障",
    ),
    "Rr L Estimator": (
        "Derive four induction machine quantities from the AC induction motor (ACIM)",
        "从所接的交流感应电机 (ACIM) 模型反推四个量",
    ),
}


def test_rewritten_leads_keep_their_parameters_and_options():
    library = KeydesLibrary()
    for key, (english_lead, chinese_lead) in REWRITTEN_LEADS.items():
        for tree, lead in (("en", english_lead), ("zh", chinese_lead)):
            document = library.template(key, tree)
            assert document is not None, (key, tree)
            assert document["text"].startswith(lead), (key, tree)
            names = {parameter["name"] for parameter in document["params"]}
            for text in [document["text"]] + [value["text"] for value in document["variants"]]:
                for placeholder in re.findall(r"\{([^{}]+)\}", text):
                    # The document quotes braces of its own in a few templates; a
                    # parameter placeholder always names one of the parameters.
                    assert placeholder in names or "e.g." in placeholder or "[" in placeholder


def test_rewritten_template_still_renders_its_options():
    library = KeydesLibrary()
    block = Block(
        sid="1",
        name="Rise",
        block_type="Detect Rise Positive",
        parameters={"InitialCondition": "1", "InputProcessing": "Elements as channels (sample based)"},
    )
    key, description = library.describe(block, "en")
    assert key == "Detect Rise Positive"
    assert description.startswith("Flag a rising edge when the input has just gone above zero")
    assert "1 input, 1 output" in description
    assert "{" not in description and "}" not in description
    assert "1" in description
