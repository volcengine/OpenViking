# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Resource media directory names must stay below the media root."""

import pytest

from openviking_cli.utils.storage import StoragePath


@pytest.mark.parametrize("name", [".", "..", "...", " .. ", " . . ", "." * 120])
def test_dot_only_resource_names_are_replaced(name: str) -> None:
    assert StoragePath._sanitize_name(name) == "unnamed"


def test_normal_resource_names_are_preserved() -> None:
    assert StoragePath._sanitize_name("Industry Analysis") == "Industry Analysis"
    assert StoragePath._sanitize_name("a/b") == "a_b"
    assert StoragePath._sanitize_name("...notes") == "...notes"


@pytest.mark.parametrize("name", [".", ".."])
def test_resource_media_dir_stays_inside_media_root(tmp_path, name: str) -> None:
    storage = StoragePath(tmp_path)
    media_dir = storage.get_resource_media_dir(name)
    assert media_dir == storage.media_dir / "unnamed" / "images"
    assert media_dir.resolve().is_relative_to(storage.media_dir.resolve())


def test_cleanup_does_not_delete_media_root_or_siblings(tmp_path) -> None:
    storage = StoragePath(tmp_path)
    storage.save_image("..", b"parent-image", filename="one")
    storage.save_image("docs", b"docs-image", filename="two")
    storage.downloads_dir.mkdir(parents=True, exist_ok=True)
    (storage.downloads_dir / "kept.txt").write_text("kept", encoding="utf-8")

    storage.cleanup_resource_media("..")

    assert not (storage.media_dir / "unnamed").exists()
    assert (storage.media_dir / "docs" / "images" / "two.png").is_file()
    assert (storage.downloads_dir / "kept.txt").is_file()
