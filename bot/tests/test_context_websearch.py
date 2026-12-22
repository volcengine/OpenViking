"""Tests for the Context.dev web search backend."""

import json
import pytest
import httpx

from vikingbot.agent.tools.websearch import WebSearchTool
from vikingbot.agent.tools.websearch.context import ContextBackend


@pytest.mark.asyncio
async def test_context_backend_missing_key(monkeypatch):
    monkeypatch.delenv("CONTEXT_DEV_API_KEY", raising=False)
    backend = ContextBackend()
    assert backend.is_available is False
    out = await backend.search("test query", 5)
    assert "CONTEXT_DEV_API_KEY not configured" in out


@pytest.mark.asyncio
async def test_context_backend_search_success(monkeypatch):
    captured = {}

    class MockClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, headers=None, json=None):
            captured["url"] = url
            captured["headers"] = headers
            captured["json"] = json
            req = httpx.Request("POST", url)
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "title": "Context.dev Search",
                            "url": "https://docs.context.dev/search/web",
                            "description": "Search the web with Context.dev.",
                        }
                    ]
                },
                request=req,
            )

    monkeypatch.setattr(httpx, "AsyncClient", MockClient)
    backend = ContextBackend(api_key="ctxt-test-key")
    assert backend.is_available is True
    out = await backend.search("context search", 3)

    assert captured["url"] == "https://api.context.dev/v1/search"
    assert captured["headers"]["Authorization"] == "Bearer ctxt-test-key"
    assert captured["json"] == {"query": "context search", "index": {"id": "web"}, "limit": 3}
    assert "1. Context.dev Search" in out
    assert "https://docs.context.dev/search/web" in out
    assert "Search the web with Context.dev." in out


def test_web_search_tool_selects_context(monkeypatch):
    monkeypatch.delenv("TAVILY_API_KEY", raising=False)
    monkeypatch.delenv("EXA_API_KEY", raising=False)
    monkeypatch.delenv("BRAVE_API_KEY", raising=False)
    tool = WebSearchTool(backend="auto", context_api_key="ctxt-test-key")
    assert tool.backend.name == "context"
