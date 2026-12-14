# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from openviking_sdk.arranger import _normalize_tags, _tags_by_key


def test_context_arranger_tags_follow_public_tag_contract():
    assert _normalize_tags([" Team=Search=Beta "]) == ("Team=Search=Beta",)
    long_value = "v" * 4096
    assert _normalize_tags([f"key={long_value}"]) == (f"key={long_value}",)
    assert _tags_by_key(["Team=Search=Beta", "team=search"]) == {
        "Team": "Search=Beta",
        "team": "search",
    }
