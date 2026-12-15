# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for routing parsed resources through parse modes."""

import zipfile
from pathlib import Path
from typing import Any

import pytest

from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.base import NodeType, ResourceNode, create_parse_result
from openviking.parse.mode import ParseMode
from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking.utils.media_processor import UnifiedResourceProcessor
from openviking_cli.exceptions import InvalidArgumentError


class _AccessorRegistry:
    def __init__(self, resource: LocalResource) -> None:
        self.resource = resource

    async def access(self, _source: str, **_kwargs: Any) -> LocalResource:
        return self.resource


class _RecordingParserRouter:
    def __init__(self) -> None:
        self.kwargs: dict[str, Any] | None = None

    async def parse(self, resource: LocalResource, **kwargs: Any):
        self.kwargs = kwargs
        return create_parse_result(
            root=ResourceNode(type=NodeType.ROOT, title=resource.path.stem),
            source_path=str(resource.path),
            source_format="markdown",
            parser_name="RecordingParser",
        )


class _UnusedRegistry:
    async def parse(self, _source: Any, **_kwargs: Any):
        raise AssertionError("internal parser must not run when Understanding is selected")


def _local_resource(path: Path) -> LocalResource:
    return LocalResource(
        path=path,
        source_type=SourceType.LOCAL,
        original_source=str(path),
        is_temporary=False,
    )


@pytest.mark.asyncio
async def test_unified_processor_routes_no_split_and_none_parse_modes(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    source = tmp_path / "guide.md"
    source.write_text("# guide", encoding="utf-8")
    router = _RecordingParserRouter()
    processor = UnifiedResourceProcessor(vlm_processor=object())
    processor._accessor_registry = _AccessorRegistry(_local_resource(source))
    processor._parser_router = router

    result = await processor.process(str(source), parse_mode="no_split")

    assert result.parser_name == "RecordingParser"
    assert router.kwargs is not None
    assert router.kwargs["split_content"] is False
    assert (
        processor.durable_route_requires_preparation(
            "https://files.test/report.zip", parse_mode=ParseMode.NONE
        )
        is False
    )

    # parse_mode="none" bypasses ParserRouter and UnderstandingAPI.__init__ and cleans temp input.
    temp_zip = tmp_path / "staged.zip"
    with zipfile.ZipFile(temp_zip, "w") as zipped:
        zipped.writestr("export/section.md", "# Chapter\n")

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("parse_mode='none' must not construct UnderstandingAPI or run parsers")

    monkeypatch.setattr(UnderstandingAPI, "__init__", forbidden)
    router.kwargs = None
    resource = LocalResource(
        path=temp_zip,
        source_type=SourceType.HTTP,
        original_source="https://files.test/report.docx.zip",
        meta={"original_filename": "report.docx.zip"},
        is_temporary=True,
    )
    imported = await processor.process(
        str(temp_zip),
        prepared_resource=resource,
        parse_mode=ParseMode.NONE,
        parse_output_store=LocalParseOutputStore(str(tmp_path / "imported")),
    )

    assert router.kwargs is None
    assert not temp_zip.exists()
    assert (imported.parser_name, imported.source_format, imported.root.title) == (
        "ArtifactImport",
        "docx",
        "report",
    )


@pytest.mark.asyncio
async def test_parser_router_rejects_no_split_for_understanding_backend(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    source = tmp_path / "manual.pdf"
    source.write_bytes(b"%PDF-fixture")
    router = ParserRouter(_UnusedRegistry())  # type: ignore[arg-type]
    monkeypatch.setattr(router, "should_use_understanding_api", lambda *_args, **_kwargs: True)

    with pytest.raises(InvalidArgumentError, match="no_split.*Understanding"):
        await router.parse(_local_resource(source), split_content=False)
