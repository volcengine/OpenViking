# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import logging

import pytest

from openviking.server.routers.search import resolve_search_filter
from openviking.utils import tags as tags_module
from openviking.utils.tags import (
    build_search_tags_filter,
    merge_search_tags,
    normalize_search_tag,
    normalize_search_tags,
    preserve_memory_type_tag,
)
from openviking_cli.exceptions import InvalidArgumentError


def test_search_tags_filter_keeps_single_tag_as_single_must():
    assert build_search_tags_filter(["Team=Search"]) == {
        "op": "must",
        "field": "search_tags",
        "conds": ["Team=Search"],
    }


def test_search_tags_filter_preserves_case_before_building_and_filter():
    assert build_search_tags_filter(["Env=Prod", " env=prod ", "Team=Search"]) == {
        "op": "and",
        "conds": [
            {"op": "must", "field": "search_tags", "conds": ["Env=Prod"]},
            {"op": "must", "field": "search_tags", "conds": ["env=prod"]},
            {"op": "must", "field": "search_tags", "conds": ["Team=Search"]},
        ],
    }


def test_search_tags_duplicate_keys_keep_last_value():
    assert normalize_search_tags(["channel=web", "channel=app"]) == ["channel=app"]


def test_search_tag_allows_dot_dash_underscore():
    assert normalize_search_tag("doc_type=api-v1.2") == "doc_type=api-v1.2"


def test_search_tag_preserves_case_and_allows_equals_in_value():
    assert normalize_search_tag(" Team=Search=Beta ") == "Team=Search=Beta"


@pytest.mark.parametrize(
    "tag",
    [
        "team=search platform",  # internal space
        "team=with/slash",
        "team=值",  # non-ascii
        "-team=search",
        "team=-search",
        "team=search,platform",
        "team,owner=search",
        "viking://user/alice/memories/experiences/workflow.md=1",
        "viking://user/%41lice/memories/experiences/%45xchange%3d%46low.md=1",
    ],
)
def test_search_tag_accepts_special_characters(tag):
    assert normalize_search_tag(tag) == tag
    assert normalize_search_tags([tag], discard_invalid=True) == [tag]


@pytest.mark.parametrize("tag", ["", "team", "=search", "team="])
def test_search_tag_still_requires_non_empty_kv_format(tag):
    with pytest.raises(InvalidArgumentError):
        normalize_search_tag(tag)


@pytest.mark.parametrize("key_length,value_length", [(64, 128), (65, 1), (4, 129), (256, 512)])
def test_search_tag_accepts_long_keys_and_values(key_length, value_length):
    key = "k" * key_length
    value = "v" * value_length
    assert normalize_search_tag(f"{key}={value}") == f"{key}={value}"


def test_search_tag_rejects_value_longer_than_512_characters():
    with pytest.raises(InvalidArgumentError, match="value.*512"):
        normalize_search_tag(f"key={'v' * 513}")


def test_discard_invalid_search_tags_logs_one_summary_for_batch(caplog):
    tags_module.logger.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.INFO, logger="openviking.utils.tags"):
            result = normalize_search_tags(
                ["bad-one", "also-bad", "team=search"],
                discard_invalid=True,
            )
    finally:
        tags_module.logger.removeHandler(caplog.handler)

    assert result == ["team=search"]
    summaries = [record for record in caplog.records if record.levelno == logging.INFO]
    assert len(summaries) == 1
    assert summaries[0].skipped == 2
    assert summaries[0].degraded is True
    assert "invalid_tags" not in summaries[0].__dict__
    assert "bad-one" not in summaries[0].getMessage()
    assert "also-bad" not in summaries[0].getMessage()


def test_merge_search_tags_applies_ordered_patches_and_discards_invalid_tags(caplog):
    tags_module.logger.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.INFO, logger="openviking.utils.tags"):
            result = merge_search_tags(
                ["bad-existing", "team=old", "score=0.1"],
                [
                    "score+=0.2",
                    "score+=0.2",
                    "score-=1",
                    "count+=2",
                    "count=0",
                    "count+=1",
                    "owner=alice",
                ],
            )
    finally:
        tags_module.logger.removeHandler(caplog.handler)

    assert result == ["team=old", "score=-0.5", "count=1", "owner=alice"]
    summaries = [record for record in caplog.records if record.levelno == logging.INFO]
    assert len(summaries) == 1
    assert summaries[0].skipped == 1
    assert summaries[0].degraded is True
    assert "invalid_tags" not in summaries[0].__dict__
    assert "bad-existing" not in summaries[0].getMessage()

    with pytest.raises(InvalidArgumentError):
        merge_search_tags(result, ["owner+=1"])
    with pytest.raises(InvalidArgumentError):
        merge_search_tags(result, ["count+=NaN"])


def test_preserve_memory_type_tag_does_not_reapply_tag_operations():
    assert preserve_memory_type_tag(
        ["memory_type=profile", "c++=cpp", "used_count=3"],
        ["memory_type=other", "c++=cpp", "used_count=4"],
    ) == ["memory_type=profile", "c++=cpp", "used_count=4"]


def test_find_tags_filter_requires_all_tags():
    result = resolve_search_filter(
        request_filter=None,
        context_type=None,
        since=None,
        until=None,
        time_field=None,
        tags=["Env=Prod", "team=Search"],
    )

    assert result == {
        "op": "and",
        "conds": [
            {"op": "must", "field": "search_tags", "conds": ["Env=Prod"]},
            {"op": "must", "field": "search_tags", "conds": ["team=Search"]},
        ],
    }


def test_find_tags_filter_ands_all_tags_with_existing_filter():
    existing_filter = {"op": "must", "field": "kind", "conds": ["email"]}

    result = resolve_search_filter(
        request_filter=existing_filter,
        context_type=None,
        since=None,
        until=None,
        time_field=None,
        tags=["env=prod", "team=search"],
    )

    assert result == {
        "op": "and",
        "conds": [
            existing_filter,
            {"op": "must", "field": "search_tags", "conds": ["env=prod"]},
            {"op": "must", "field": "search_tags", "conds": ["team=search"]},
        ],
    }
