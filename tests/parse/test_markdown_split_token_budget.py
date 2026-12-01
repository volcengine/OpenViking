"""Native section limits use characters, independently of legacy token settings."""

import pytest

from openviking.parse.output import LocalParseOutputStore, read_artifact_manifest
from openviking.parse.parsers.markdown import MarkdownParser
from openviking_cli.utils.config.parser_config import ParserConfig


async def _import_markdown(content, max_section_chars, tmp_path):
    store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    parser = MarkdownParser(config=ParserConfig(max_section_chars=max_section_chars))
    result = await parser.parse_content(
        content,
        source_path="guide.md",
        parse_output_store=store,
    )
    assert result.artifact_ref is not None
    manifest = await read_artifact_manifest(store, result.artifact_ref)
    return {path: (await store.read_bytes(result.artifact_ref, path)).decode() for path in manifest}


@pytest.mark.parametrize("character", ["中", "a", "🙂"])
def test_smart_split_character_budget_preserves_content(character):
    parser = MarkdownParser()
    paragraph = character * 5000
    parts = parser._smart_split_content(paragraph, max_size=2000)
    assert [len(part) for part in parts] == [2000, 2000, 1000]
    assert "".join(parts) == paragraph


def test_short_tail_does_not_overflow_character_budget():
    parser = MarkdownParser()
    parts = parser._smart_split_content("中" * 4000 + "\n\ntail", max_size=2000)
    assert all(len(part) <= 2000 for part in parts)
    assert parts[-1] == "tail"


@pytest.mark.asyncio
@pytest.mark.parametrize("with_headings", [False, True])
async def test_layout_uses_character_budget_ignoring_legacy_tokens(with_headings, tmp_path):
    parser = MarkdownParser(config=ParserConfig(max_section_size=1))
    content = ("# Title\n\n" if with_headings else "") + "中" * 1990
    store = LocalParseOutputStore(str(tmp_path / "out"))

    result = await parser.parse_content(content, source_path="doc.md", parse_output_store=store)

    assert result.artifact_ref is not None
    assert set(await read_artifact_manifest(store, result.artifact_ref)) == {"doc/doc.md"}
    assert await store.read_bytes(result.artifact_ref, "doc/doc.md") == content.encode()


@pytest.mark.asyncio
async def test_split_sections_keep_source_order_within_character_budget():
    parser = MarkdownParser()
    children = [f"## Chapter {i}\n\n" + "文" * 750 for i in range(1, 4)]
    content = "\n\n".join(["# Guide\n\nIntroduction", *children, "# Appendix\n\nNotes"])
    layout = await parser._compute_layout(content, "viking://temp/test", resource_name="doc")
    sections = [op.content for op in layout.ops if op.kind == "write"]
    assert all(len(section) <= 2000 for section in sections)
    assert "\n\n".join(sections) == content


@pytest.mark.asyncio
@pytest.mark.parametrize("underline", ["-", "="])
async def test_setext_sections_keep_names_and_source_markup(underline, tmp_path):
    install = f"Install\n{underline * 7}\n\n" + "I" * 800
    run = f"Run\n{underline * 3}\n\n" + "R" * 800

    files = await _import_markdown(f"{install}\n\n{run}", 950, tmp_path)

    assert files == {"guide/Install.md": install, "guide/Run.md": run}


@pytest.mark.asyncio
async def test_standalone_thematic_break_is_not_a_setext_heading(tmp_path):
    guide = "# Guide"
    body = "G" * 800
    next_section = "# Next\n\n" + "N" * 800

    files = await _import_markdown(f"{guide}\n---\n\n{body}\n\n{next_section}", 950, tmp_path)

    assert files == {
        "guide/Guide.md": f"{guide}\n\n---\n\n{body}",
        "guide/Next.md": next_section,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("child_heading", ["##", "###"])
async def test_child_headings_stay_with_their_body(child_heading, tmp_path):
    guide = "# Guide\n\n" + "G" * 520
    install = f"{child_heading} Install\n\n" + "I" * 780
    verify = f"{child_heading} Verify\n\n" + "V" * 790

    files = await _import_markdown(f"{guide}\n\n{install}\n\n{verify}", 950, tmp_path)

    assert files == {
        "guide/Guide/Guide.md": guide,
        "guide/Guide/Install.md": install,
        "guide/Guide/Verify.md": verify,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("separator", ["\n\n", "\n"], ids=["paragraph", "adjacent"])
@pytest.mark.parametrize("internal_blank", [False, True], ids=["continuous", "blank-line"])
async def test_fitting_fenced_code_stays_in_one_output(separator, internal_blank, tmp_path):
    fence = "~~~python\nfirst_sample = 1\n"
    if internal_blank:
        fence += "\n"
    fence += "next_sample = 2\n~~~"
    prose = "P" * 86

    files = await _import_markdown(f"{prose}{separator}{fence}", 120, tmp_path)

    assert files == {"guide/guide_1.md": prose, "guide/guide_2.md": fence}
    assert all(len(content) <= 120 for content in files.values())


@pytest.mark.parametrize("leading_row", ["", "| short |\n"])
def test_oversized_table_row_remains_intact_with_header(leading_row):
    parser = MarkdownParser()
    row = "| " + "文" * 2500 + " |"
    header = "| Column |\n| --- |"
    content = header + "\n" + leading_row + row
    parts = parser._smart_split_content(content, max_size=2000)
    assert header + "\n" + row in parts
    assert header not in parts
    assert sum(part.count(row) for part in parts) == 1


def test_table_header_does_not_push_ordinary_rows_over_budget():
    parser = MarkdownParser()
    rows = ["| " + "文" * 1950 + " |" for _ in range(2)]
    content = "| " + "标题" * 40 + " |\n| --- |\n" + "\n".join(rows)
    parts = parser._smart_split_content(content, max_size=2000)
    assert all(len(part) <= 2000 for part in parts)
    assert sum(part.count("文") for part in parts) == 3900
    assert all(any(row in part for part in parts) for row in rows)


@pytest.mark.parametrize("header_size", [1990, 2100])
def test_oversized_header_and_row_stay_together_without_duplicate_header(header_size):
    parser = MarkdownParser()
    header = "| " + "H" * header_size + " | X |\n| --- | --- |"
    row = "| " + "文" * 2500 + " | Y |"
    content = header + "\n" + row
    assert parser._smart_split_content(content, max_size=2000) == [content]
