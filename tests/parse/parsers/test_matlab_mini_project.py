# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The self-made sample project under ``matlab_mini/project``.

The official example corpus is not distributed with this repository, so the
tests here keep the directory import, the system and chart pages and the block
descriptions covered on files the repository writes itself: one model, one
subsystem, one named signal and one Stateflow transition.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.directory import DirectoryParser

HERE = Path(__file__).parent / "matlab_mini"
SAMPLE = HERE / "project"


def _generator():
    spec = importlib.util.spec_from_file_location("matlab_mini_make", HERE / "make.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_committed_sample_is_what_the_generator_writes(tmp_path):
    _generator().build_project(tmp_path / "project")
    for name in ("mini_controller.slx", "init_params.m"):
        assert (tmp_path / "project" / name).read_bytes() == (SAMPLE / name).read_bytes()


async def _import(tmp_path, matlab=True):
    result = await DirectoryParser().parse(
        SAMPLE,
        matlab=matlab,
        parse_output_store=LocalParseOutputStore(tmp_path / "artifacts"),
        preserve_structure=True,
    )
    return Path(result.artifact_ref.root) / SAMPLE.name


@pytest.mark.asyncio
async def test_model_subsystem_and_chart_become_separate_pages(tmp_path):
    root = await _import(tmp_path)
    model_path = root / "mini_controller.slx" / "mini_controller.slx.json"
    assert model_path.is_file()
    model = json.loads(model_path.read_text(encoding="utf-8"))
    assert model["schema"] == "ov.matlab.simulink/1"
    assert model["system"] == "mini_controller"
    assert model["type"] == "simulink-model"
    assert [(edge["signal"], edge["from"], edge["to"]) for edge in model["edges"]] == [
        ("torque_cmd", ["cmd_in", "cmd_in"], [["Control", "cmd_in"]]),
        (None, ["Control", "cmd_out"], [["TorqueGain", 1]]),
        (None, ["TorqueGain", 1], [["torque_out", "torque_out"]]),
    ]

    subsystem_path = root / "mini_controller.slx" / "Control.slx.json"
    subsystem = json.loads(subsystem_path.read_text(encoding="utf-8"))
    assert subsystem["type"] == "simulink-subsystem"
    chart_path = root / "mini_controller.slx" / subsystem["stateflow"][0]["path"]
    assert chart_path.is_file()
    assert subsystem["stateflow"][0]["chart"] == "Control/Chart1"


@pytest.mark.asyncio
async def test_chart_page_keeps_the_transition_in_its_own_state(tmp_path):
    root = await _import(tmp_path)
    chart = json.loads(
        (root / "mini_controller.slx" / "Control" / "Chart1.stateflow.slx.json").read_text(
            encoding="utf-8"
        )
    )
    assert chart["chart"] == "Control/Chart1"
    assert chart["summary"]["states"] == 2
    assert chart["summary"]["transitions"] == 1
    assert [state["name"] for state in chart["states"]] == ["Idle", "Run"]
    assert chart["states"][1]["entry"] == "cmd = 1;"
    assert chart["transitions"] == [
        {"from": "Idle", "to": "Run", "condition": "speed > 5", "order": "1"}
    ]


@pytest.mark.asyncio
async def test_blocks_carry_a_description_from_the_shipped_templates(tmp_path):
    root = await _import(tmp_path)
    model = json.loads(
        (root / "mini_controller.slx" / "mini_controller.slx.json").read_text(encoding="utf-8")
    )
    blocks = {block["name"]: block for block in model["blocks"]}
    assert blocks["TorqueGain"]["key"] == "Gain"
    assert blocks["TorqueGain"]["description"].startswith("将输入乘以常量")
    assert "2" in blocks["TorqueGain"]["description"]
    # The subsystem is expanded into its own page instead of being described.
    assert blocks["Control"]["key"] is None
    assert blocks["Control"]["description"] == ""


@pytest.mark.asyncio
async def test_sample_without_the_matlab_argument_stays_unsupported(tmp_path):
    root = await _import(tmp_path, matlab=False)
    assert not list(root.rglob("*.slx.json"))
    assert not list(root.rglob("matlab-classification.json"))
