from __future__ import annotations

import pytest

from openviking.session.memory.utils.line_numbers import (
    render_source_index,
    source_line_offsets,
    strip_line_numbers,
)


@pytest.mark.parametrize(
    "source,expected",
    [
        ("", [0]),
        ("a", [0, 1]),
        ("a\nb", [0, 2, 3]),
        ("a\n", [0, 2]),
        ("\n", [0, 1]),
        ("a\n\n", [0, 2, 3]),
        ("a\r\nb\n", [0, 3, 5]),
        ("甲🙂\r\n乙\n", [0, 4, 6]),
        ("a\u2028b\nc", [0, 4, 5]),
        ("a\rb", [0, 3]),
        ("a\tb\n\n", [0, 4, 5]),
    ],
)
def test_source_index_preserves_every_character_and_has_no_phantom_eof_line(source, expected):
    offsets = source_line_offsets(source)
    assert offsets == expected
    assert offsets[0] == 0 and offsets[-1] == len(source)
    rendered = render_source_index(source)
    recovered = []
    for number, (start, end) in enumerate(zip(offsets[:-1], offsets[1:], strict=True), 1):
        line = source[start:end]
        ending = "CRLF" if line.endswith("\r\n") else "LF" if line.endswith("\n") else "NONE"
        prefix = f"{number}\t[{start},{end})\t{ending}\t"
        assert rendered.startswith(prefix + line)
        recovered.append(rendered[len(prefix) : len(prefix) + len(line)])
        rendered = rendered[len(prefix) + len(line) :]
    assert rendered == ""
    assert "".join(recovered) == source


@pytest.mark.parametrize("replacement", ["B", "B\n", "B\r\n", "B\n\n", ""])
def test_replacement_ending_is_independent_of_original_ending(replacement):
    for source in ("a\nb", "a\nb\n", "a\r\nb\r\n"):
        offsets = source_line_offsets(source)
        actual = source[: offsets[1]] + replacement + source[offsets[2] :]
        assert actual == source[: offsets[1]] + replacement


def test_legacy_line_prefix_removal_does_not_normalize_crlf():
    assert strip_line_numbers("1\ta\r\n2\tb\r\n3\t") == "a\r\nb\r\n"


@pytest.mark.parametrize("source", ["", "a", "a\nb", "a\n", "甲🙂\r\n乙\n", "a\n\n"])
def test_one_based_boundaries_use_line_numbers_directly_for_replace_and_insert(source):
    from openviking.session.memory.dataclass import MemoryFile
    from openviking.session.memory.experience.experience_context import _experience_read_values

    values = _experience_read_values(MemoryFile(content=source, memory_type="experiences"))
    starts, ends = values["_content_line_starts"], values["_content_line_ends"]
    offsets = source_line_offsets(source)
    assert starts[1] == ends[0] == 0
    assert starts[len(offsets)] == ends[len(offsets) - 1] == len(source)
    for line in range(1, len(offsets)):
        assert source[starts[line] : ends[line]] == source[offsets[line - 1] : offsets[line]]
    for line in range(1, len(offsets) + 1):
        assert starts[line] == ends[line - 1]
        assert (
            source[: starts[line]] + "X" + source[ends[line - 1] :]
            == source[: offsets[line - 1]] + "X" + source[offsets[line - 1] :]
        )
