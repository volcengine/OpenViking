# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
import zipfile
from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.matlab import keydes, system_pages
from openviking.parse.parsers.matlab.parser import MatlabParser
from openviking.parse.parsers.matlab.stateflow import STATE_FLOW_SCHEMA, chart_json, parse_stateflow


@pytest.mark.asyncio
async def test_slx_import_splits_large_system_pages_and_keeps_links(tmp_path, monkeypatch):
    monkeypatch.setattr(system_pages, "MAX_SYSTEM_PAGE_BYTES", 2048)
    monkeypatch.setenv("OPENVIKING_MATLAB_KEYDES_DIR", str(tmp_path / "empty-dictionary"))
    # The default dictionary is cached per process, so an earlier test that read
    # the shipped templates would defeat the environment variable above and put
    # a full description into every block record.
    monkeypatch.setattr(keydes, "_default_library", None)
    source = tmp_path / "sample.slx"
    block_count = 48
    blocks = "".join(
        f'<Block BlockType="Gain" Name="放大器{index}" SID="{index}"/>'
        for index in range(1, block_count + 1)
    )
    edges = "".join(
        f'<Line><P Name="Src">{index}#out:1</P><P Name="Dst">{index + 1}#in:1</P>'
        f'<P Name="Name">信号{index}</P></Line>'
        for index in range(1, block_count)
    )
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr(
            "simulink/blockdiagram.xml",
            '<BlockDiagram><Model><System Ref="system_root"/></Model></BlockDiagram>',
        )
        archive.writestr(
            "simulink/systems/system_root.xml",
            "<System>" + blocks + edges + "</System>",
        )
        archive.writestr(
            "simulink/stateflow/chart_7.xml",
            '<chart id="7"><P Name="name">Controller</P><Children>'
            '<state SSID="1"><P Name="labelString">Ready</P></state>'
            "</Children></chart>",
        )

    result = await MatlabParser().parse(
        source, parse_output_store=LocalParseOutputStore(tmp_path / "artifacts")
    )
    root = Path(result.artifact_ref.root) / source.name
    index_path = root / "sample.slx.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    assert index["schema"] == "ov.matlab.simulink-index/1"
    assert index["coverage"]["blocks"] == block_count
    assert index["coverage"]["edges"] == block_count - 1
    assert index["stateflow"]
    assert all((root / chart["path"]).is_file() for chart in index["stateflow"])

    records = {"blocks": [], "edges": []}
    for part in index["parts"]:
        part_path = root / part["path"]
        part_document = json.loads(part_path.read_text(encoding="utf-8"))
        assert part_document["schema"] == "ov.matlab.simulink-part/1"
        assert part_document["system_page"] == index_path.name
        assert len(part_document[part["section"]]) == part["count"]
        records[part["section"]].extend(part_document[part["section"]])
    assert [block["name"] for block in records["blocks"]] == [
        f"放大器{index}" for index in range(1, block_count + 1)
    ]
    assert [edge["signal"] for edge in records["edges"]] == [
        f"信号{index}" for index in range(1, block_count)
    ]
    assert all(page.stat().st_size <= 2048 for page in root.rglob("*.json"))


def test_unpartitioned_system_keeps_its_original_json():
    document = {
        "schema": "ov.matlab.simulink/1",
        "system": "one",
        "system_ref": "root",
        "blocks": [{"name": "增益"}],
        "edges": [],
    }
    parsed = dict(system_pages.system_json_pages({"one.slx.json": document}))
    assert parsed == {"one.slx.json": json.dumps(document, ensure_ascii=False, indent=2) + "\n"}


def test_unsplittable_record_preserves_the_existing_sanitizer_path():
    document = {
        "schema": "ov.matlab.simulink/1",
        "system": "one",
        "system_ref": "root",
        "blocks": [{"name": "增益" * 1024}],
        "edges": [],
    }
    pages = list(system_pages.system_json_pages({"one.slx.json": document}, max_bytes=1024))
    assert len(pages) == 1
    assert pages[0][0] == "one.slx.json"
    assert json.loads(pages[0][1]) == document


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", [".slx", ".sfx"])
async def test_large_stateflow_chart_keeps_nested_transition_owners(tmp_path, monkeypatch, suffix):
    limit = 2048
    monkeypatch.setattr(system_pages, "MAX_SYSTEM_PAGE_BYTES", limit)
    source = tmp_path / f"sample{suffix}"
    transition_count = 110
    transitions = "".join(
        f'<transition SSID="{index + 20}"><P Name="labelString">[观测值 == {index}]</P>'
        '<src><P Name="SSID">2</P></src><dst><P Name="SSID">3</P></dst>'
        "</transition>"
        for index in range(transition_count)
    )
    with zipfile.ZipFile(source, "w") as archive:
        if suffix == ".slx":
            archive.writestr(
                "simulink/blockdiagram.xml",
                '<BlockDiagram><Model><System Ref="system_root"/></Model></BlockDiagram>',
            )
            archive.writestr("simulink/systems/system_root.xml", "<System/>")
        archive.writestr(
            "simulink/stateflow/chart_7.xml",
            '<chart id="7"><P Name="name">Controller</P><Children>'
            '<state SSID="1"><P Name="labelString">Group</P><Children>'
            '<state SSID="2"><P Name="labelString">Ready</P></state>'
            '<state SSID="3"><P Name="labelString">Run</P></state>'
            + transitions
            + "</Children></state></Children></chart>",
        )

    expected = chart_json(parse_stateflow(source)[0])
    assert expected["summary"]["transitions"] == transition_count
    result = await MatlabParser().parse(
        source, parse_output_store=LocalParseOutputStore(tmp_path / "artifacts")
    )
    root = Path(result.artifact_ref.root) / source.name
    index_path = root / f"{source.name}.json"
    if suffix == ".slx":
        model = json.loads(index_path.read_text(encoding="utf-8"))
        index_path = root / model["stateflow"][0]["path"]
    else:
        expected = {"schema": STATE_FLOW_SCHEMA, "file": source.name, "charts": [expected]}
    index = json.loads(index_path.read_text(encoding="utf-8"))
    assert index["schema"] == "ov.matlab.stateflow-index/1"

    transition_scopes = []

    def restore(node):
        restored = {key: value for key, value in node.items() if key != "parts"}
        for part in node.get("parts", []):
            path = index_path.parent / part["path"]
            assert path.stat().st_size <= limit
            content = json.loads(path.read_text(encoding="utf-8"))
            assert content["chart_page"] == index_path.name
            section = part["section"]
            assert len(content[section]) == part["count"]
            if section == "transitions":
                transition_scopes.append(content["scope"])
            restored.setdefault(section, []).extend(content[section])
        for section in ("charts", "states", "functions"):
            if section in restored:
                restored[section] = [restore(item) for item in restored[section]]
        return restored

    restored = restore(index)
    restored["schema"] = STATE_FLOW_SCHEMA
    assert restored == expected
    assert transition_scopes and all("Group" in scope for scope in transition_scopes)
    assert all(page.stat().st_size <= limit for page in root.rglob("*.json"))
