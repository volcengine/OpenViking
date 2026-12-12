# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import pytest
from openviking_sdk.arranger import _normalize_tags, _tags_by_key


def test_context_arranger_tags_follow_public_tag_contract():
    assert _normalize_tags([" Team=Search=Beta "]) == ("Team=Search=Beta",)
    assert _normalize_tags([f"key={'v' * 512}"]) == (f"key={'v' * 512}",)
    with pytest.raises(ValueError, match="512"):
        _normalize_tags([f"key={'v' * 513}"])
    assert _tags_by_key(["Team=Search=Beta", "team=search"]) == {
        "Team": "Search=Beta",
        "team": "search",
    }
