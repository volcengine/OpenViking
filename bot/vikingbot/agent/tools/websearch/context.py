"""Context.dev Search backend."""

import os
from typing import Any

import httpx

from .base import WebSearchBackend
from .registry import register_backend


@register_backend
class ContextBackend(WebSearchBackend):
    """Context.dev Search API backend."""

    name = "context"

    def __init__(self, api_key: str | None = None):
        self.api_key = (api_key or os.environ.get("CONTEXT_DEV_API_KEY", "")).strip()

    @property
    def is_available(self) -> bool:
        return bool(self.api_key)

    async def search(self, query: str, count: int, **kwargs: Any) -> str:
        if not self.api_key:
            return "Error: CONTEXT_DEV_API_KEY not configured"

        try:
            n = min(max(count, 1), 100)
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    "https://api.context.dev/v1/search",
                    headers={
                        "Authorization": f"Bearer {self.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={"query": query[:500], "index": {"id": "web"}, "limit": n},
                )
                resp.raise_for_status()
                data = resp.json()

            results = data.get("results", [])
            if not results:
                return f"No results for: {query}"

            lines = [f"Results for: {query}\n"]
            for i, item in enumerate(results[:n], 1):
                lines.append(f"{i}. {item.get('title', '')}\n   {item.get('url', '')}")
                if desc := item.get("description"):
                    snippet = desc[:500]
                    suffix = "..." if len(desc) > 500 else ""
                    lines.append(f"   {snippet}{suffix}")
            return "\n".join(lines)
        except Exception as e:
            return f"Error: {e}"
