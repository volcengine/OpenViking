# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from typing import Any

from openviking.storage.expr import required_account_ids


def is_account_sharded(meta: dict[str, Any]) -> bool:
    return meta.get("ShardBy", meta.get("PartitionBy")) == "account_id"


def is_search_or_agg(path: str) -> bool:
    return path.startswith("/api/vikingdb/data/search/") or path == "/api/vikingdb/data/agg"


def with_account_partition(data: dict[str, Any], *, require_scope: bool = False) -> dict[str, Any]:
    scopes = required_account_ids(data.get("filter"))
    if len(scopes) == 1:
        scope = scopes.pop()
        if data.get("partition", scope) == scope:
            return {**data, "partition": scope}
        raise ValueError("VikingDB partition does not match the account_id filter")
    if require_scope:
        raise ValueError("VikingDB partitioned queries require one account_id scope")
    return data
