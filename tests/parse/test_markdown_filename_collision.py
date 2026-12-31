# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.registry import ParserRegistry
from openviking_cli.utils.config.parser_config import ParserConfig


@pytest.mark.parametrize("vary_size", [True, False])
async def test_repeated_headings_preserve_all_merged_groups(tmp_path, vary_size):
    source = tmp_path / "notes.md"
    sections = [
        f"# Repeated heading\n\nSection {i} " + ("内容" * (22 + i if vary_size else 22))
        for i in range(8)
    ]
    source.write_text("\n\n".join(sections), encoding="utf-8")
    store = LocalParseOutputStore(str(tmp_path / "out"))
    registry = ParserRegistry({"markdown": ParserConfig(max_section_chars=180)})

    result = await registry.parse(source, parse_output_store=store)

    assert result.artifact_ref is not None
    files = list(Path(result.artifact_ref.root).rglob("*.md"))
    assert len(files) == 4
    assert all("Repeated_heading" in file.name for file in files)
    bodies = [file.read_text(encoding="utf-8") for file in files]
    assert all(sum(section in body for body in bodies) == 1 for section in sections)


@pytest.mark.parametrize("nested", [False, True])
async def test_colliding_section_names_preserve_each_body(tmp_path, nested):
    source = tmp_path / "notes.md"
    store = LocalParseOutputStore(str(tmp_path / "out"))
    sections = []
    expected = {}
    titles_and_names = [
        ("结论", "结论"),
        ("结论_1", "结论_1"),
        ("结论", "结论_2"),
        ("结、论", "结论_3"),
        ("1.2 概览", "1.2_概览"),
        ("1.2 概览", "1.2_概览_1"),
    ]
    for i, (title, name) in enumerate(titles_and_names):
        body = f"Page {i + 1} " + "文" * (1100 if nested else 600)
        if nested:
            sections.append(f"# {title}\n\n## Details\n\n{body}\n\n## Notes\n\n{body}")
            expected[f"notes/{name}/Details.md"] = f"## Details\n\n{body}"
            expected[f"notes/{name}/Notes.md"] = f"## Notes\n\n{body}"
        else:
            sections.append(f"# {title}\n\n{body}")
            expected[f"notes/{name}.md"] = sections[-1]
    source.write_text("\n\n".join(sections), encoding="utf-8")

    result = await ParserRegistry().parse(source, parse_output_store=store)

    assert result.artifact_ref is not None
    for path, body in expected.items():
        assert await store.read_text(result.artifact_ref, path) == body


@pytest.mark.parametrize(
    ("source_name", "output"),
    [
        ("notes.txt", "notes/notes.md"),
        ("main.py", "main.py/main.md"),
        ("style.css", "style/style.md"),
    ],
)
async def test_staged_source_keeps_the_name_used_by_the_importer(tmp_path, source_name, output):
    original = "source content"
    staged = tmp_path / "temporary-download"
    staged.write_text(original, encoding="utf-8")
    store = LocalParseOutputStore(str(tmp_path / "out"))

    result = await ParserRegistry().parse(staged, source_name=source_name, parse_output_store=store)

    assert result.artifact_ref is not None
    assert await store.read_bytes(result.artifact_ref, output) == original.encode()
