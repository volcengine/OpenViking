# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.core.context import ContextLevel
from openviking.storage.abstract_overview import (
    AbstractOverviewFormatError,
    AbstractOverviewMetadataError,
    parse_abstract_overview,
    prepare_abstract_overview_write,
    render_abstract_overview,
    write_abstract_overview,
)
from openviking.storage.queuefs.semantic_ops.directory_generation import (
    generate_directory_semantics,
)
from openviking_cli.utils.config.parser_config import SemanticConfig
from tests.storage.test_abstract_overview_freshness import _FakeFS


@pytest.mark.asyncio
async def test_directory_generation_uses_the_same_summary_for_l0_and_l1():
    first_sentence = "Documentation for the search service."
    full_abstract = f"{first_sentence} It covers configuration and deployment."
    complete = AsyncMock(return_value=full_abstract)
    result = await generate_directory_semantics(
        "viking://resources/product docs",
        {
            "guide #1.md": {"kind": "file", "summary": "### Summary\n\nGetting started."},
            "api": {"kind": "directory", "summary": "API references."},
        },
        previous=None,
        total_entries=513,
        config=SemanticConfig(abstract_max_chars=17),
        language="en",
        complete=complete,
        max_concurrent_llm=2,
    )
    assert result.abstract == first_sentence
    assert f"\n\n{full_abstract}\n\n" in result.overview
    assert "- [api](./api): API references." in result.overview
    assert "- [guide #1.md](./guide%20%231.md): Summary Getting started." in result.overview
    assert "viking://resources/product%20docs/" not in result.overview
    assert result.overview.index("[api]") < result.overview.index("[guide #1.md]")
    assert "Only some entries are listed" in result.overview
    assert "Access guide" in result.overview
    complete.assert_awaited_once()
    prompt = complete.await_args.args[0]
    assert "Coverage: 2 of 513" in prompt
    assert "50-150 words" in prompt
    assert "Include core keywords from the provided summaries for easy searching" in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["user_edit", "preset", "existing_preset"])
async def test_manual_l0_survives_generation_and_rejects_public_metadata_changes(origin):
    uri = "viking://resources/docs"
    if origin == "user_edit":
        raw = render_abstract_overview(ContextLevel.ABSTRACT, uri, "Generated description.")
        manual_raw = prepare_abstract_overview_write(
            f"{uri}/.abstract.md", raw, "Curated description."
        )
    else:
        metadata = {
            "generated_by": {"component": "VikingFS.write_context", "trigger": "context_write"}
        }
        if origin == "preset":
            metadata["maintenance"] = "manual"
        manual_raw = render_abstract_overview(
            ContextLevel.ABSTRACT, uri, "Curated description.", metadata
        )
    previous = parse_abstract_overview(manual_raw)
    assert previous.is_manual_abstract
    complete = AsyncMock(return_value="New automatic description.")
    entries = {"new.md": {"kind": "file", "summary": "New content."}}
    result = await generate_directory_semantics(
        uri,
        entries,
        previous=previous,
        total_entries=1,
        config=SemanticConfig(),
        language="en",
        complete=complete,
        max_concurrent_llm=2,
    )
    complete.assert_not_awaited()
    assert result.abstract == "Curated description."
    assert "new.md" in result.overview
    fs = _FakeFS({f"{uri}/.abstract.md": manual_raw})
    await write_abstract_overview(
        viking_fs=fs,
        dir_uri=uri,
        abstract="Must not overwrite manual text.",
        overview=result.overview,
        ctx=None,
    )
    written = parse_abstract_overview(fs.files[f"{uri}/.abstract.md"])
    assert written.body.strip() == result.abstract
    assert written.metadata["maintenance"] == "manual"
    assert "maintenance" not in parse_abstract_overview(fs.files[f"{uri}/.overview.md"]).metadata
    without_marker = render_abstract_overview(
        ContextLevel.ABSTRACT,
        uri,
        written.body,
        {key: value for key, value in written.metadata.items() if key != "maintenance"},
    )
    with pytest.raises(AbstractOverviewMetadataError):
        prepare_abstract_overview_write(
            f"{uri}/.abstract.md", fs.files[f"{uri}/.abstract.md"], without_marker
        )
    with pytest.raises(AbstractOverviewFormatError, match="maintenance must be manual"):
        prepare_abstract_overview_write(
            f"{uri}/.abstract.md",
            fs.files[f"{uri}/.abstract.md"],
            fs.files[f"{uri}/.abstract.md"].replace("maintenance: manual", "maintenance: auto"),
        )


@pytest.mark.asyncio
async def test_overview_truncates_an_overlong_summary_and_keeps_the_access_guide():
    abstract = "Short abstract."
    full_abstract = (
        f"{abstract} " + "This directory contains implementation notes for the service. " * 80
    ).strip()
    config = SemanticConfig(abstract_max_chars=len(abstract))
    result = await generate_directory_semantics(
        "viking://resources/docs",
        {
            "api.py": {"kind": "file", "summary": "x" * 12_000},
            "readme.md": {"kind": "file", "summary": "Getting started."},
        },
        previous=None,
        total_entries=3,
        config=config,
        language="en",
        complete=AsyncMock(return_value=full_abstract),
        max_concurrent_llm=2,
    )
    assert result.abstract == abstract
    assert len(result.overview) <= config.overview_max_chars
    summary = result.overview.split("\n\n", 2)[1]
    assert summary.startswith(abstract)
    assert full_abstract.startswith(summary)
    assert len(summary) < len(full_abstract)
    lines = [line for line in result.overview.splitlines() if line.startswith("- [")]
    assert lines == []
    assert "Only some entries are listed" in result.overview
    assert result.overview.endswith("support these operations.")

    crowded = await generate_directory_semantics(
        "viking://resources/team/XFN_Projects/Data-Arch_GEC_Resource_Tracker",
        {
            f"screenshot_{index:02d}_BqeSblz4Qoq8WvxYU5muVK6Eswc.png": {
                "kind": "file",
                "summary": (
                    f"### Image Summary\n\nSpreadsheet {index} tracking USTTP cloud "
                    "resource allocation, HDD capacity, and GPU scaling approvals."
                ),
            }
            for index in range(32)
        },
        previous=None,
        total_entries=32,
        config=SemanticConfig(),
        language="en",
        complete=AsyncMock(return_value="Resource allocation tracker for USTTP."),
        max_concurrent_llm=2,
    )
    assert len(crowded.overview) <= SemanticConfig().overview_max_chars
    crowded_lines = [line for line in crowded.overview.splitlines() if line.startswith("- [")]
    assert 1 < len(crowded_lines) < 32
    assert "Only some entries are listed" in crowded.overview
    for line in crowded_lines:
        _, desc = line.split("): ", 1)
        assert not desc.startswith("#")
        assert len(desc) >= 60

    skipped_long_first = await generate_directory_semantics(
        "viking://resources/docs",
        {
            f"{'a' * 120}.md": {"kind": "file", "summary": "Description"},
            "b.md": {"kind": "file", "summary": "Description"},
        },
        previous=None,
        total_entries=2,
        config=SemanticConfig(overview_max_chars=600),
        language="en",
        complete=AsyncMock(return_value="Intro"),
        max_concurrent_llm=2,
    )
    assert len(skipped_long_first.overview) <= 600
    assert "- [b.md](./b.md): Description" in skipped_long_first.overview
    assert "Only some entries are listed" in skipped_long_first.overview


@pytest.mark.asyncio
async def test_empty_directory_skips_model_and_renders_navigation():
    complete = AsyncMock()
    result = await generate_directory_semantics(
        "viking://resources/empty",
        {},
        previous=None,
        total_entries=0,
        config=SemanticConfig(),
        language="zh-CN",
        complete=complete,
        max_concurrent_llm=2,
    )
    complete.assert_not_awaited()
    assert result.abstract == ""
    assert "目录导航" in result.overview
    assert "使用指引" in result.overview


@pytest.mark.asyncio
@pytest.mark.parametrize("response", ["", RuntimeError("model unavailable")])
async def test_generation_failure_uses_a_placeholder(response):
    complete = (
        AsyncMock(side_effect=response)
        if isinstance(response, Exception)
        else AsyncMock(return_value=response)
    )
    result = await generate_directory_semantics(
        "viking://resources/docs",
        {"a.md": {"kind": "file", "summary": "Summary."}},
        previous=None,
        total_entries=1,
        config=SemanticConfig(),
        language="en",
        complete=complete,
        max_concurrent_llm=2,
    )
    assert result.abstract == "[Directory overview is not generated]"
    assert result.abstract in result.overview
    assert "[a.md]" in result.overview


@pytest.mark.asyncio
async def test_abstract_that_opens_with_a_numbered_marker_keeps_its_text():
    # The generation prompt opens the overview with "1. **<name>**". The "." of that
    # marker is a list marker, not a sentence end: a long first sentence must not be
    # truncated down to the marker itself.
    abstract = (
        "1. **Alpha** a directory of quarterly reports and the modelling spreadsheets "
        "that feed them, written without an inner sentence break"
    )
    result = await generate_directory_semantics(
        "viking://resources/reports",
        {"q3.pdf": {"kind": "file", "summary": "Q3 results."}},
        previous=None,
        total_entries=1,
        config=SemanticConfig(abstract_max_chars=40),
        language="en",
        complete=AsyncMock(return_value=abstract),
        max_concurrent_llm=2,
    )

    assert result.abstract != "1."
    assert result.abstract.startswith("1. **Alpha** a directory")
    assert len(result.abstract) > len("1. **Alpha**")


def test_abstract_truncation_still_prefers_a_sentence_end():
    from openviking.storage.queuefs.semantic_ops.directory_generation import (
        _truncate_generated_text,
    )

    text = "First sentence ends here. Second sentence would be cut."
    assert _truncate_generated_text(text, 30) == "First sentence ends here."


def test_abstract_truncation_does_not_treat_a_decimal_as_a_list_marker():
    from openviking.storage.queuefs.semantic_ops.directory_generation import (
        _truncate_generated_text,
    )

    # "2.5" is a number inside the sentence, so the period after "2" is neither a
    # sentence end nor a numbered marker; the text is kept whole as one sentence.
    text = "Raised 2.5 million in total funding for the quarter without a break anywhere."
    assert _truncate_generated_text(text, 40) == text

    # A real sentence end still wins when it falls inside the limit.
    mixed = "Raised 2.5 million. The rest of this sentence is cut off by the limit."
    assert _truncate_generated_text(mixed, 40) == "Raised 2.5 million."


@pytest.mark.parametrize("terminal", ["?", "!"])
def test_abstract_truncation_keeps_a_question_or_exclamation_after_a_number(terminal):
    from openviking.storage.queuefs.semantic_ops.directory_generation import (
        _truncate_generated_text,
    )

    text = (
        f"The release shipped in 2026{terminal} It also shipped a lot of other things "
        "that go well past the limit."
    )
    assert _truncate_generated_text(text, 40) == f"The release shipped in 2026{terminal}"


def test_abstract_truncation_treats_a_sentence_end_on_a_year_as_an_end():
    from openviking.storage.queuefs.semantic_ops.directory_generation import (
        _truncate_generated_text,
    )

    text = "We grew in 2026. Then the rest of this sentence continues far beyond the limit."
    assert _truncate_generated_text(text, 40) == "We grew in 2026."
