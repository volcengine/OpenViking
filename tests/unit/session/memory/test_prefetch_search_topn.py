# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace

import pytest

from openviking.session.memory.session_extract_context_provider import (
    SessionExtractContextProvider,
    logger,
)
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton


@pytest.fixture(autouse=True)
def _config(topn, eager_prefetch):
    OpenVikingConfigSingleton.reset_instance()
    OpenVikingConfigSingleton.initialize(
        config_dict={
            "memory": {"eager_prefetch": eager_prefetch, "prefetch_search_topn": topn},
        }
    )
    yield
    OpenVikingConfigSingleton.reset_instance()


class _Schema:
    stage = "user"
    directory = "viking://{user_space}/memories"
    operation_mode = "upsert"

    def filename_has_variables(self):
        return True


class _IsolationHandler:
    def allows_schema(self, schema):
        return True

    def get_read_scope(self):
        return SimpleNamespace(user_ids=["u"], peer_ids=[])

    def render_schema_directories(self, schema):
        return ["viking://u/memories"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("topn", "eager_prefetch", "missing_first"),
    [(2, True, False), (5, True, False), (20, True, False), (20, True, True), (20, False, False)],
)
async def test_prefetch_search_workload(
    topn, eager_prefetch, missing_first, monkeypatch, caplog, request
):
    provider = SessionExtractContextProvider(messages=[])
    monkeypatch.setattr(provider, "_isolation_handler", _IsolationHandler())
    monkeypatch.setattr(
        provider, "_build_conversation_message", lambda: {"role": "user", "content": ""}
    )
    monkeypatch.setattr(
        provider,
        "_get_registry",
        lambda: SimpleNamespace(list_all=lambda include_disabled=False: [_Schema()]),
    )
    monkeypatch.setattr(provider, "_build_prefetch_search_query", lambda: "q")

    candidates = [f"viking://u/memories/f{i}.md" for i in range(20)]
    body = "x" * 4096

    async def fake_search_files(query, search_uris=None, limit=5):
        return candidates[:limit]

    async def fake_read_file(uri):
        if missing_first and uri == candidates[0]:
            return None
        return {"uri": uri, "content": body}

    monkeypatch.setattr(provider, "search_files", fake_search_files)
    monkeypatch.setattr(provider, "read_file", fake_read_file)

    monkeypatch.setattr(logger, "propagate", False)
    logger.addHandler(caplog.handler)
    request.addfinalizer(lambda: logger.removeHandler(caplog.handler))
    with caplog.at_level("DEBUG", logger=logger.name):
        messages = await provider.prefetch()

    search_result, *read_results = [json.loads(message["content"]) for message in messages[1:]]
    search_limit = max(5, topn)
    expected_attempts = topn if eager_prefetch else 0
    expected_reads = candidates[int(missing_first) : expected_attempts]
    assert search_result["result"] == candidates[:search_limit]
    assert [item["result"]["uri"] for item in read_results] == expected_reads
    assert sum(len(item["result"]["content"]) for item in read_results) == (
        len(expected_reads) * len(body)
    )
    assert [record.getMessage() for record in caplog.records if record.name == logger.name] == [
        f"memory prefetch search_limit={search_limit} candidate_count={search_limit} "
        f"eager_read_attempts={expected_attempts} eager_read_results={len(expected_reads)}",
    ]
