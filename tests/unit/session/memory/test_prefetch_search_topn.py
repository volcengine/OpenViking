# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.session.memory.session_extract_context_provider import (
    SessionExtractContextProvider,
)
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton


@pytest.fixture(autouse=True)
def _config(request):
    OpenVikingConfigSingleton.reset_instance()
    memory = {"eager_prefetch": True, "prefetch_search_topn": 20}
    memory.update(getattr(request, "param", {}))
    OpenVikingConfigSingleton.initialize(config_dict={"memory": memory})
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
    ("_config", "read_count"),
    [({}, 20), ({"eager_prefetch": False, "prefetch_triage": {}}, 0)],
    indirect=["_config"],
)
async def test_prefetch_search_topn_reaches_configured_value(monkeypatch, read_count):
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

    async def fake_search_files(query, search_uris=None, limit=5):
        captured["limit"] = limit
        return [f"viking://u/memories/f{i}.md" for i in range(limit)]

    captured = {}
    read_uris = []

    async def fake_read_file(uri):
        read_uris.append(uri)
        return {"uri": uri}

    monkeypatch.setattr(provider, "search_files", fake_search_files)
    monkeypatch.setattr(provider, "read_file", fake_read_file)

    await provider.prefetch()

    assert captured["limit"] == 20
    assert len(read_uris) == read_count


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "_config",
    [{"prefetch_search_topn": 2, "prefetch_triage": {"candidate_limit": 20, "min_score": 0.6}}],
    indirect=True,
)
@pytest.mark.parametrize(
    ("triage_response", "expected"),
    [
        pytest.param(
            '{"candidate_ids": [11, 11, 1, 3]}', [11, 1], id="rank-12-sidecar-like-filename"
        ),
        ('{"candidate_ids": []}', []),
        ('{"candidate_ids": [18]}', [0, 1]),
        ('{"candidate_ids": ["11"]}', [0, 1]),
        ("timeout", [0, 1]),
        ("vlm-unavailable", [0, 1]),
        ("no-indexed-abstracts", [0, 1]),
        ("all-below-threshold", []),
    ],
)
async def test_abstract_first_prefetch_limits_full_reads(monkeypatch, triage_response, expected):
    prefix = "viking://u/memories/"
    target_uri = f"{prefix}paper.abstract.md"
    cards = [
        {
            "uri": target_uri if i == 11 else f"{prefix}f{i}.md",
            "score": (
                0.5 if triage_response == "all-below-threshold" or i >= 18 else 0.95 - i * 0.01
            ),
            "abstract": (
                ""
                if triage_response == "no-indexed-abstracts"
                else f"Card {i} abstract " + "x" * 4096
            ),
        }
        for i in range(20)
    ]
    if triage_response != "no-indexed-abstracts":
        cards[11]["abstract"] = "The client still uses the retired proxy."
    search_hits = [
        {"uri": f"{prefix}.overview.md", "score": 1.0, "abstract": "Generated overview"},
        {"uri": f"{prefix}.abstract.md", "score": 0.99, "abstract": "Generated abstract"},
        *cards,
    ]
    search = AsyncMock(return_value=SimpleNamespace(to_dict=lambda: {"memories": search_hits}))
    vfs = SimpleNamespace(search=search)
    complete = AsyncMock(
        return_value=triage_response,
        side_effect=TimeoutError if triage_response == "timeout" else None,
    )
    vlm = SimpleNamespace(
        is_available=lambda: triage_response != "vlm-unavailable", get_completion_async=complete
    )
    provider = SessionExtractContextProvider(messages=[])
    monkeypatch.setattr(provider, "_vlm_config", vlm)
    monkeypatch.setattr(provider, "_isolation_handler", _IsolationHandler())
    monkeypatch.setattr(
        provider, "_build_conversation_message", lambda: {"role": "user", "content": ""}
    )
    monkeypatch.setattr(
        provider,
        "_get_registry",
        lambda: SimpleNamespace(list_all=lambda include_disabled=False: [_Schema()]),
    )
    monkeypatch.setattr(provider, "_build_prefetch_search_query", lambda: "Proxy was retired")
    monkeypatch.setattr(
        provider,
        "create_tool_context",
        lambda dirs: SimpleNamespace(default_search_uris=dirs, viking_fs=vfs, request_ctx=None),
    )

    body = "x" * 4096

    read_attempts = []

    async def fake_read_file(uri):
        read_attempts.append(uri)
        return {"uri": uri, "content": body}

    monkeypatch.setattr(provider, "read_file", fake_read_file)
    messages = await provider.prefetch()

    search_call = search.await_args
    assert search_call is not None
    assert search_call.kwargs["level"] == [2]
    assert search_call.kwargs["limit"] == 30  # Includes the tool's existing overfetch.
    search_result, *read_results = [json.loads(message["content"]) for message in messages[1:]]
    expected_uris = [cards[index]["uri"] for index in expected]
    assert search_result["result"] == expected_uris
    assert read_attempts == expected_uris
    assert [item["result"]["uri"] for item in read_results] == expected_uris
    assert sum(len(item["result"]["content"]) for item in read_results) == 4096 * len(expected)
    if triage_response in {"vlm-unavailable", "no-indexed-abstracts", "all-below-threshold"}:
        complete.assert_not_awaited()
    else:
        complete.assert_awaited_once()
        completion = complete.await_args
        assert completion is not None
        prompt_data = json.loads(completion.args[0].split("\n\n", 1)[1])
        assert prompt_data["session"] == "Proxy was retired"
        assert [card["id"] for card in prompt_data["candidates"]] == list(range(18))
        assert prompt_data["candidates"][11]["abstract"] == cards[11]["abstract"]
        assert all(len(card["abstract"]) <= 512 for card in prompt_data["candidates"])
