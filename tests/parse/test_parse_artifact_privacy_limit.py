# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Parse artifacts and the Privacy content size cap.

A MATLAB page grows with the model rather than with what someone typed, so the
cap is lifted for MATLAB parse artifacts: every model has to be importable, and
the page still goes through the same matching and replacement. Every other
format keeps the cap, and an oversized artifact of those has to say which page
it was, because the import stops before anything is written.
"""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.matlab.parser import MatlabParser
from openviking.privacy.sanitizer import UNLIMITED_CONTENT_BYTES
from openviking.server.identity import RequestContext, Role
from openviking.server.user_config import ResolvedPrivacyConfig
from openviking.utils.resource_processor import ResourceProcessor
from openviking_cli.exceptions import ResourceExhaustedError
from openviking_cli.session.user_id import UserIdentifier

CAP_BYTES = 4096


class _LimitSanitizer:
    """A sanitizer with a cap, without reading any real credential."""

    def __init__(self, max_content_bytes: int, secret: str = "SECRET-VALUE") -> None:
        self._max_content_bytes = max_content_bytes
        self._secret = secret
        self.requested: list[str] = []

    @property
    def max_content_bytes(self) -> int:
        return self._max_content_bytes

    def content_limit(self, max_content_bytes: int | None = None) -> int:
        if max_content_bytes is None:
            return self._max_content_bytes
        return int(max_content_bytes)

    async def settings_for_uri(self, _uri, _ctx):
        return ResolvedPrivacyConfig(mode="auto_strict")

    async def sanitize_for_write(
        self,
        content,
        *,
        ctx,
        uri,
        settings=None,
        max_content_bytes=None,
    ):
        size = len(content.encode("utf-8"))
        self.requested.append(uri)
        if size > self.content_limit(max_content_bytes):
            raise ResourceExhaustedError(
                "Content exceeds the Privacy sanitizer size limit",
                details={"uri": uri, "size_bytes": size, "max_bytes": self.content_limit(max_content_bytes)},
            )
        # Stands in for the real replacement pass: the point of these tests is
        # whether the page is handed over at all.
        return content.replace(self._secret, "{{ov_privacy:test:secret}}")


def _write_large_slx(path: Path, children: int = 40) -> Path:
    """One model page listing every child subsystem, larger than the cap below."""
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


def _processor(cap: int = CAP_BYTES) -> tuple[ResourceProcessor, _LimitSanitizer]:
    sanitizer = _LimitSanitizer(cap)
    processor = ResourceProcessor(vikingdb=object())
    processor.set_privacy_sanitizer(sanitizer)
    return processor, sanitizer


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("test_account", "test_user"), role=Role.USER)


@pytest.mark.asyncio
async def test_matlab_pages_over_the_cap_are_sanitized_and_kept(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVIKING_MATLAB_KEYDES_DIR", str(tmp_path / "no-dictionary"))
    # The shipped dictionary is cached per process, so drop it or the pages of
    # other tests keep whatever this one loaded first.
    from openviking.parse.parsers.matlab import keydes

    monkeypatch.setattr(keydes, "_default_library", None)
    source = _write_large_slx(tmp_path / "big.slx")
    store = LocalParseOutputStore(tmp_path / "artifacts")
    parsed = await MatlabParser().parse(source, parse_output_store=store)
    page = Path(parsed.artifact_ref.root) / source.name / f"{source.name}.json"
    assert len(page.read_bytes()) > CAP_BYTES
    # The parser marks the result as MATLAB, which is what lifts the cap.
    assert parsed.meta.get("matlab_format") == "slx"
    assert ResourceProcessor._sanitize_limit_for(parsed) == UNLIMITED_CONTENT_BYTES

    sanitizer = _LimitSanitizer(CAP_BYTES, secret="Channel 001")
    processor = ResourceProcessor(vikingdb=object())
    processor.set_privacy_sanitizer(sanitizer)
    await processor._sanitize_parse_artifact(
        store=store,
        artifact_ref=parsed.artifact_ref,
        doc_rel="",
        target_root_uri="viking://resources/big",
        ctx=_ctx(),
        parse_result=parsed,
    )

    assert sanitizer.requested, "the page was never handed to the sanitizer"
    after = page.read_text(encoding="utf-8")
    assert "Channel 001" not in after, "the page skipped the replacement pass"
    assert "{{ov_privacy:test:secret}}" in after
    assert len(after.encode("utf-8")) > CAP_BYTES


def test_other_formats_keep_the_configured_cap():
    class _Result:
        meta = {"source_format": "markdown", "file_count": 1}

    assert ResourceProcessor._sanitize_limit_for(_Result()) is None


@pytest.mark.asyncio
async def test_an_oversized_page_of_another_format_names_the_artifact(tmp_path):
    source = tmp_path / "notes.md"
    source.write_text("# 标题\n" + "很长的说明。" * (CAP_BYTES // 3), encoding="utf-8")
    from openviking.parse.parsers.markdown import MarkdownParser

    store = LocalParseOutputStore(tmp_path / "artifacts")
    parsed = await MarkdownParser().parse(source, parse_output_store=store)
    assert ResourceProcessor._sanitize_limit_for(parsed) is None

    processor, sanitizer = _processor()
    with pytest.raises(ResourceExhaustedError) as raised:
        await processor._sanitize_parse_artifact(
            store=store,
            artifact_ref=parsed.artifact_ref,
            doc_rel="",
            target_root_uri="viking://resources/notes",
            ctx=_ctx(),
            parse_result=parsed,
        )

    assert sanitizer.requested, "the page was never handed to the sanitizer"
    error = raised.value
    page = error.details["artifact"]
    assert page.startswith("notes/") and page.endswith(".md")
    assert page in error.message
    assert f"limit {CAP_BYTES} bytes" in error.message
    assert error.details["max_bytes"] == CAP_BYTES


def test_the_sanitizer_takes_a_per_call_limit():
    from openviking.privacy.sanitizer import (
        DEFAULT_SANITIZER_MAX_CONTENT_BYTES,
        PrivacySanitizer,
    )

    sanitizer = PrivacySanitizer.__new__(PrivacySanitizer)
    sanitizer._max_content_bytes = DEFAULT_SANITIZER_MAX_CONTENT_BYTES
    assert sanitizer.content_limit() == DEFAULT_SANITIZER_MAX_CONTENT_BYTES
    assert sanitizer.content_limit(UNLIMITED_CONTENT_BYTES) == UNLIMITED_CONTENT_BYTES
    with pytest.raises(ValueError):
        sanitizer.content_limit(0)



class _RecordingAgfs:
    """Fake AGFS resource tree that records what the commit plan writes."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}

    async def write_file_bytes(self, uri, content, *, ctx=None, lease_ref=None):
        self.files[uri] = content

    async def mkdir(self, uri, exist_ok=False, ctx=None, lease_ref=None):
        return None

    async def read_file_bytes(self, uri, *, ctx=None):
        return self.files[uri]

    async def remove_files(self, uri, *, recursive=False, ctx=None, lease_ref=None):
        self.files.pop(uri, None)


@pytest.mark.asyncio
async def test_a_big_matlab_page_reaches_the_resource_tree(tmp_path, monkeypatch):
    """The commit path with a capping sanitizer: the oversized page still lands."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking.storage.context_update_plan import ContentTreeAction, ContextUpdatePlan
    from openviking.utils.content_hash import content_md5

    monkeypatch.setenv("OPENVIKING_MATLAB_KEYDES_DIR", str(tmp_path / "no-dictionary"))
    # The shipped dictionary is cached per process, so drop it or the pages of
    # other tests keep whatever this one loaded first.
    from openviking.parse.parsers.matlab import keydes

    monkeypatch.setattr(keydes, "_default_library", None)
    source = _write_large_slx(tmp_path / "big.slx")
    store = LocalParseOutputStore(tmp_path / "artifacts")
    parsed = await MatlabParser().parse(source, parse_output_store=store)
    ref = parsed.artifact_ref
    page_rel = f"{source.name}/{source.name}.json"
    page = Path(ref.root) / page_rel
    original = page.read_bytes()
    assert len(original) > CAP_BYTES

    agfs = _RecordingAgfs()
    monkeypatch.setattr("openviking.utils.resource_processor.get_viking_fs", lambda: agfs)
    sanitizer = _LimitSanitizer(CAP_BYTES, secret="Channel 001")
    processor = ResourceProcessor(vikingdb=object())
    processor.set_privacy_sanitizer(sanitizer)

    plan = ContextUpdatePlan(
        root_uri="viking://resources/big",
        context_type="resource",
        content_tree_actions=(
            ContentTreeAction(
                "upsert",
                f"{source.name}.json",
                new_kind="file",
                artifact_path=page_rel,
                md5=content_md5(original),
            ),
        ),
    )
    snapshot = SimpleNamespace(
        new=SimpleNamespace(entries={}),
        formal=SimpleNamespace(entries={}),
        vectors=SimpleNamespace(records_by_id={}),
    )
    monkeypatch.setattr(
        "openviking.storage.resource_diff.build_rnfv_snapshot", AsyncMock(return_value=snapshot)
    )
    monkeypatch.setattr(
        "openviking.storage.context_update_plan.build_context_update_plan_from_snapshot",
        AsyncMock(return_value=(SimpleNamespace(entries={}), plan)),
    )

    await processor._commit_directory_artifact_with_plan(
        output_store=store,
        artifact_ref=ref,
        doc_rel="",
        root_uri="viking://resources/big",
        target_preexisting=False,
        ctx=_ctx(),
        lease_ref=None,
        vectorize=False,
        summarize=False,
        processing_mode="vectors_only",
        is_code_repo=False,
        ingest_options=None,
        source_metadata=None,
        parse_result=parsed,
    )

    written = agfs.files[f"viking://resources/big/{source.name}.json"].decode("utf-8")
    assert len(written.encode("utf-8")) > CAP_BYTES
    assert "Channel 001" not in written
    assert "{{ov_privacy:test:secret}}" in written
