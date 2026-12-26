# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.utils.resource_refs import (
    contains_resource_uri,
    sync_memory_resource_refs,
)


@pytest.mark.parametrize(
    ("name", "encoded"),
    [("a#one.md", "a%23one.md"), ("a%23one.md", "a%2523one.md")],
)
@pytest.mark.parametrize("bare", [False, True])
def test_resource_refs_preserve_literal_filenames(name, encoded, bare):
    root = "viking://resources/source/"
    uri = root + name
    content = f"Source {uri}" if bare else f"[Source]({root}{encoded}#intro)"
    mf = MemoryFile(content=content, extra_fields={})

    assert sync_memory_resource_refs(mf, source="compile")
    assert mf.extra_fields["resource_refs"][0]["resource_uri"] == uri
    assert f"]({root}{encoded}" in mf.content
    assert not sync_memory_resource_refs(mf, source="compile")


def test_sync_memory_resource_refs_stops_at_common_sentence_delimiters():
    cases = [
        (
            "看了 viking://resources/images/foo.jpeg，觉得不错",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg。还看了别的",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg；然后记录",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg！真的好",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg？真的好",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg、还有别的",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg）然后记录",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "看了 viking://resources/images/foo.jpeg（临时上传）",
            "viking://resources/images/foo.jpeg",
        ),
        (
            "read viking://resources/images/foo.jpeg, then commented",
            "viking://resources/images/foo.jpeg",
        ),
    ]

    for content, expected in cases:
        mf = MemoryFile(content=content, extra_fields={})
        assert sync_memory_resource_refs(mf, source="session.commit")
        assert [ref["resource_uri"] for ref in mf.extra_fields["resource_refs"]] == [expected]


def test_sync_memory_resource_refs_does_not_match_resource_prefix_words():
    cases = [
        "viking://resources2/images/foo",
        "viking://resources-old/images/foo",
        "viking://user/alice/resources2/images/foo",
        "viking://user/alice/resources-old/images/foo",
        "viking://user/alice/peers/bob/resources2/images/foo",
        "viking://user/alice/peers/bob/resources-old/images/foo",
    ]

    for content in cases:
        assert not contains_resource_uri(content)
        mf = MemoryFile(content=content, extra_fields={})
        assert not sync_memory_resource_refs(mf, source="session.commit")


def test_sync_memory_resource_refs_keeps_bare_uri_clean_before_chinese_punctuation():
    resource_uri = "viking://resources/images/2026/06/12/yueqian_jpeg"
    mf = MemoryFile(
        content=(
            f"昨天晚上我看了 {resource_uri}，这张图是越前龙马的照片。"
            "以后提到越前龙马照片，可以参考这个资源。"
        ),
        extra_fields={},
    )

    changed = sync_memory_resource_refs(mf, source="session.commit")

    assert changed is True
    assert f"]({resource_uri})，这张图是越前龙马的照片。" in mf.content
    refs = mf.extra_fields["resource_refs"]
    assert refs == [
        {
            "resource_uri": resource_uri,
            "source": "session.commit",
            "created_at": refs[0]["created_at"],
            "match_text": "昨天晚上我看了",
        }
    ]


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (
            "## Notes\n- saved at viking://resources/a\n- other",
            "## Notes\n- [saved at](viking://resources/a)\n- other",
        ),
        ("# Title viking://resources/a", "# [Title](viking://resources/a)"),
        (
            "> quote viking://resources/a",
            "> [quote](viking://resources/a)",
        ),
        (
            "| col | viking://resources/a |",
            "| col | viking://resources/a |",
        ),
        (
            "| A \\| B viking://resources/a |",
            "| [A \\| B](viking://resources/a) |",
        ),
        (
            "fallback A | use B viking://resources/a",
            "[fallback A | use B](viking://resources/a)",
        ),
        (
            "- handoff viking://resources/a（temp_upload 通道）",
            "- [handoff](viking://resources/a)（temp_upload 通道）",
        ),
        (
            "> 2. [x] handoff viking://resources/a",
            "> 2. [x] [handoff](viking://resources/a)",
        ),
        (
            "1. step\n    - nested viking://resources/a",
            "1. step\n    - [nested](viking://resources/a)",
        ),
        (
            "- step\n\t- tabbed viking://resources/a",
            "- step\n\t- [tabbed](viking://resources/a)",
        ),
        (
            "#5 release viking://resources/a",
            "[#5 release](viking://resources/a)",
        ),
        (
            "-42 release viking://resources/a",
            "[-42 release](viking://resources/a)",
        ),
        (
            "1. viking://resources/a",
            "1. viking://resources/a",
        ),
        (
            "- [ ] viking://resources/a",
            "- [ ] viking://resources/a",
        ),
    ],
)
def test_sync_memory_resource_refs_preserves_markdown_line_structure(content, expected):
    mf = MemoryFile(content=content, extra_fields={})

    assert sync_memory_resource_refs(mf, source="session.commit")
    assert mf.content == expected
    assert mf.extra_fields["resource_refs"][0]["resource_uri"] == "viking://resources/a"
