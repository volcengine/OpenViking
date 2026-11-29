# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A parse artifact over the Privacy limit must say which page it was.

A MATLAB model page can be large on its own. When it cannot be split, the import
stops before anything is written, so the error has to name the page that was too
big; otherwise the reader only learns that *some* content exceeded the cap.
"""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.matlab import system_pages
from openviking.parse.parsers.matlab.parser import MatlabParser
from openviking.server.identity import RequestContext, Role
from openviking.server.user_config import ResolvedPrivacyConfig
from openviking.utils.resource_processor import ResourceProcessor
from openviking_cli.exceptions import ResourceExhaustedError
from openviking_cli.session.user_id import UserIdentifier

CAP_BYTES = 4096


class _LimitSanitizer:
    """A sanitizer with a cap, without reading any real credential."""

    def __init__(self, max_content_bytes: int) -> None:
        self._max_content_bytes = max_content_bytes
        self.requested: list[str] = []

    @property
    def max_content_bytes(self) -> int:
        return self._max_content_bytes

    async def settings_for_uri(self, _uri, _ctx):
        return ResolvedPrivacyConfig(mode="auto_strict")

    async def sanitize_for_write(self, content, *, ctx, uri, settings=None):
        from openviking_cli.exceptions import ResourceExhaustedError

        size = len(content.encode("utf-8"))
        self.requested.append(uri)
        if size > self._max_content_bytes:
            raise ResourceExhaustedError(
                "Content exceeds the Privacy sanitizer size limit",
                details={"uri": uri, "size_bytes": size, "max_bytes": self._max_content_bytes},
            )
        return content


def _write_unsplittable_slx(path: Path, children: int = 40) -> Path:
    """The page index lists every child subsystem, so it cannot be split."""
    label = "通道" * 10
    blocks = "".join(
        f'<Block BlockType="SubSystem" Name="Channel {index:03d} {label}" SID="{index}">'
        f'<System Ref="system_child{index}"/></Block>'
        for index in range(1, children + 1)
    )
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(
            "simulink/blockdiagram.xml",
            '<BlockDiagram><Model><System Ref="system_root"/></Model></BlockDiagram>',
        )
        archive.writestr("simulink/systems/system_root.xml", f"<System>{blocks}</System>")
        for index in range(1, children + 1):
            archive.writestr(
                f"simulink/systems/system_child{index}.xml",
                '<System><Block BlockType="Inport" Name="in" SID="1"/>'
                '<Block BlockType="Outport" Name="out" SID="2"/></System>',
            )
    return path


@pytest.mark.asyncio
async def test_an_oversized_page_names_the_artifact_and_writes_nothing(tmp_path, monkeypatch):
    # A page limit the sample can exceed, so the split cannot hide the failure.
    monkeypatch.setattr(system_pages, "MAX_SYSTEM_PAGE_BYTES", CAP_BYTES)
    monkeypatch.setenv("OPENVIKING_MATLAB_KEYDES_DIR", str(tmp_path / "no-dictionary"))
    source = _write_unsplittable_slx(tmp_path / "huge.slx")
    store = LocalParseOutputStore(tmp_path / "artifacts")
    parsed = await MatlabParser().parse(source, parse_output_store=store)
    page = Path(parsed.artifact_ref.root) / source.name / f"{source.name}.json"
    before = page.read_bytes()
    assert len(before) > CAP_BYTES

    sanitizer = _LimitSanitizer(CAP_BYTES)
    processor = ResourceProcessor(vikingdb=object())
    processor.set_privacy_sanitizer(sanitizer)
    ctx = RequestContext(
        user=UserIdentifier("test_account", "test_user"),
        role=Role.USER,
    )

    with pytest.raises(ResourceExhaustedError) as raised:
        await processor._sanitize_parse_artifact(
            store=store,
            artifact_ref=parsed.artifact_ref,
            doc_rel="",
            target_root_uri="viking://resources/huge",
            ctx=ctx,
        )

    assert sanitizer.requested, "the page was never handed to the sanitizer"
    error = raised.value
    assert f"huge.slx/{source.name}.json" in error.message
    assert f"limit {CAP_BYTES} bytes" in error.message
    assert error.details["artifact"] == f"huge.slx/{source.name}.json"
    assert error.details["max_bytes"] == CAP_BYTES
    assert error.details["size_bytes"] >= len(before)
    # Nothing was rewritten: the page still holds exactly what the parser wrote.
    assert page.read_bytes() == before
