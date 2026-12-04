# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.utils.path_safety import (
    normalize_storage_path_segments,
    normalize_storage_target_uri,
    safe_join_viking_uri,
    sanitize_relative_viking_path,
)
from openviking_cli.utils.uri import VikingURI


@pytest.mark.parametrize("extension", ["md", "py"])
def test_normalize_storage_target_uri_preserves_long_filenames(extension):
    prefix = "viking://resources/notes/"
    filename = f"quarterly planning meeting notes for project alpha v2.{extension}"
    expected = f"quarterly_planning_meeting_notes_for_project_alpha_v2.{extension}"
    assert normalize_storage_target_uri(prefix + filename) == prefix + expected


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("issue #12 notes.md", "issue_#12_notes.md"),
        ("c++ notes.md", "c++_notes.md"),
        ("notes @work (draft).md", "notes_@work_(draft).md"),
        ("《三体》 读后感.md", "《三体》_读后感.md"),
        ("会议纪要（第一次） 草稿.md", "会议纪要（第一次）_草稿.md"),
        ("हिंदी शब्द.md", "हिंदी_शब्द.md"),
        (".my notes/a.md", ".my_notes/a.md"),
        (".my notes.md", ".my_notes.md"),
    ],
)
def test_normalize_storage_target_uri_preserves_non_whitespace_characters(path, expected):
    prefix = "viking://resources/"
    assert normalize_storage_target_uri(prefix + path) == prefix + expected


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("c++ notes.md", "c notes.md"),
        (
            "quarterly planning meeting notes for project alpha v2.md",
            "quarterly planning meeting notes for project alpha v3.md",
        ),
    ],
)
def test_normalize_storage_target_uri_preserves_distinct_filenames(first, second):
    prefix = "viking://resources/"
    assert normalize_storage_target_uri(prefix + first) != normalize_storage_target_uri(
        prefix + second
    )


@pytest.mark.parametrize(
    ("segment", "expected"),
    [
        ("my notes.md", "my_notes.md"),
        (" \tfoo   bar\tbaz.md \t", "foo_bar_baz.md"),
        ("a.b. ", "a.b"),
        (" CON ", "_CON"),
        (" CON.txt ", "_CON.txt"),
        (" nul.md ", "_nul.md"),
        (" nul .md", "nul_.md"),
        (" nul . ", "_nul"),
        (" LPT1 ", "_LPT1"),
        ("   ", "unnamed"),
        (" . ", "unnamed"),
        (" .. ", "unnamed"),
    ],
)
def test_normalize_storage_path_segments_handles_whitespace_and_windows_names(segment, expected):
    assert normalize_storage_path_segments(segment) == expected


def test_sanitize_segment_keeps_title_length_limit():
    assert VikingURI.sanitize_segment(f"{'a' * 50} extra text") == "a" * 50


def test_sanitize_relative_viking_path_normalizes_windows_separators():
    assert (
        sanitize_relative_viking_path("scripts\\check_bounding_boxes.py")
        == "scripts/check_bounding_boxes.py"
    )


def test_sanitize_relative_viking_path_preserves_posix_separators():
    assert (
        sanitize_relative_viking_path("scripts/check_bounding_boxes.py")
        == "scripts/check_bounding_boxes.py"
    )


def test_sanitize_relative_viking_path_preserves_literal_current_directory_segment():
    assert sanitize_relative_viking_path("./scripts/check.py") == "./scripts/check.py"


@pytest.mark.parametrize(
    "rel_path",
    [
        "%2e/scripts/check.py",
        "%2e%2e/outside.py",
        "scripts%2fcheck.py",
        "scripts%5ccheck.py",
    ],
)
def test_sanitize_relative_viking_path_rejects_encoded_path_escape(rel_path):
    with pytest.raises(ValueError):
        sanitize_relative_viking_path(rel_path)


@pytest.mark.parametrize(
    "rel_path",
    [
        "",
        "/absolute/file.txt",
        "\\absolute\\file.txt",
        "C:\\Windows\\System32",
        "C:Windows\\System32",
        "../outside.txt",
        "nested/../../outside.txt",
    ],
)
def test_sanitize_relative_viking_path_rejects_unsafe_paths(rel_path):
    with pytest.raises(ValueError):
        sanitize_relative_viking_path(rel_path)


def test_safe_join_viking_uri_sanitizes_relative_path():
    assert (
        safe_join_viking_uri(
            "viking://user/default/skills/pdf/",
            "scripts\\check_bounding_boxes.py",
        )
        == "viking://user/default/skills/pdf/scripts/check_bounding_boxes.py"
    )


def test_safe_join_viking_uri_preserves_posix_relative_path():
    assert (
        safe_join_viking_uri(
            "viking://user/default/skills/pdf/",
            "scripts/check_bounding_boxes.py",
        )
        == "viking://user/default/skills/pdf/scripts/check_bounding_boxes.py"
    )
