# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.utils.path_safety import (
    StorageWriteTarget,
    resolve_storage_write_target,
    safe_join_viking_uri,
    sanitize_relative_viking_path,
)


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
    assert (
        safe_join_viking_uri(
            "viking://user/default/skills/pdf/",
            "scripts/check_bounding_boxes.py",
        )
        == "viking://user/default/skills/pdf/scripts/check_bounding_boxes.py"
    )


@pytest.mark.asyncio
async def test_resolve_storage_write_target_preserves_existing_parents_and_renames_leaf():
    occupied: set[str] = set()
    probed: list[str] = []

    async def fake_exists(candidate: str) -> bool:
        probed.append(candidate)
        return candidate in occupied

    # Clean URIs do not probe storage; missing whitespace ancestors short-circuit deeper probes.
    assert await resolve_storage_write_target(
        "viking://resources/docs/api_guide.md", exists=fake_exists
    ) == StorageWriteTarget("viking://resources/docs/api_guide.md")
    assert probed == []

    assert await resolve_storage_write_target(
        "viking://resources/team notes/sub dir/final draft.md", exists=fake_exists
    ) == StorageWriteTarget("viking://resources/team_notes/sub_dir/final_draft.md")
    assert probed == ["viking://resources/team notes", "viking://resources/team_notes"]

    # Existing whitespace parents stay literal; existing whitespace leaves mark rename under either parent form.
    occupied = {
        "viking://user/default/memories/preferences/jane doe",
        "viking://user/default/memories/preferences/jane doe/iced tea.md",
        "viking://resources/team_notes",
        "viking://resources/team_notes/old draft.md",
    }
    assert await resolve_storage_write_target(
        "viking://user/default/memories/preferences/jane doe/tea.md", exists=fake_exists
    ) == StorageWriteTarget("viking://user/default/memories/preferences/jane doe/tea.md")
    assert await resolve_storage_write_target(
        "viking://user/default/memories/preferences/jane doe/iced tea.md", exists=fake_exists
    ) == StorageWriteTarget(
        "viking://user/default/memories/preferences/jane doe/iced_tea.md",
        "viking://user/default/memories/preferences/jane doe/iced tea.md",
    )
    assert await resolve_storage_write_target(
        "viking://resources/team notes/old draft.md", exists=fake_exists
    ) == StorageWriteTarget(
        "viking://resources/team_notes/old_draft.md",
        "viking://resources/team_notes/old draft.md",
    )
