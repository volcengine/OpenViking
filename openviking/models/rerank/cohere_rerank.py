# Copyright (c) 2026 Antigravity / Dico Angelo
# SPDX-License-Identifier: AGPL-3.0
"""
Cohere Rerank API Client.

Drop-in replacement for VikingDB RerankClient, using Cohere's Rerank v3.5 API.
Same interface: rerank_batch(query, documents) -> List[float]
"""

# For logging, use Python's built-in logging
import time
from typing import List, Optional

import httpx

from openviking.models.rerank.base import RerankBase
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class CohereRerankClient(RerankBase):
    """Cohere Rerank API client — same interface as VikingDB RerankClient."""

    def __init__(
        self,
        api_key: str,
        model: str = "rerank-v3.5",
        api_base: str = "https://api.cohere.com",
        timeout: float = 30.0,
    ):
        super().__init__()
        self.api_key = api_key
        self.model = model
        self.api_base = api_base.rstrip("/")
        self.provider = "cohere"
        self._timeout = timeout
        self._client = httpx.Client(
            base_url=self.api_base,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            timeout=self._timeout,
        )

    def rerank_batch(self, query: str, documents: List[str]) -> Optional[List[float]]:
        """
        Rerank documents against a query using Cohere Rerank API.

        Args:
            query: Query text
            documents: List of document texts to rank

        Returns:
            List of relevance scores (0-1) in same order as input documents,
            or None on failure (caller should fall back to vector scores).
        """
        if not documents:
            return []

        try:
            started = time.monotonic()
            resp = self._client.post(
                "/v2/rerank",
                json={
                    "model": self.model,
                    "query": query,
                    "documents": documents,
                    "top_n": len(documents),
                    "return_documents": False,
                },
            )
            resp.raise_for_status()
            data = resp.json()

            # Update token usage tracking
            self._extract_and_update_token_usage(
                data,
                query,
                documents,
                duration_seconds=time.monotonic() - started,
            )

            # We request every document, so each input index must occur exactly once.
            results = data.get("results", [])
            if len(results) != len(documents):
                raise ValueError("Unexpected Cohere rerank result count")

            scores = [0.0] * len(documents)
            seen: set[int] = set()
            for result in results:
                idx = result["index"]
                if type(idx) is not int or not 0 <= idx < len(documents) or idx in seen:
                    raise ValueError("Invalid Cohere rerank result index")
                seen.add(idx)
                scores[idx] = result["relevance_score"]

            logger.debug(
                "rerank completed total=%d", len(documents), extra={"total": len(documents)}
            )
            return scores

        except httpx.HTTPStatusError as e:
            logger.info(
                "rerank request rejected; using vector scores http_status_code=%d degraded=true",
                e.response.status_code,
                extra={"http_status_code": e.response.status_code, "degraded": True},
            )
            return None
        except Exception as e:
            logger.info(
                "rerank failed; using vector scores error_type=%s degraded=true",
                type(e).__name__,
                extra={"error_type": type(e).__name__, "degraded": True},
            )
            return None

    def close(self):
        self._client.close()

    @classmethod
    def from_config(cls, config) -> Optional["CohereRerankClient"]:
        """
        Create CohereRerankClient from RerankConfig.

        Args:
            config: RerankConfig instance with provider='cohere'

        Returns:
            CohereRerankClient instance or None if config is not available
        """
        if not config or not config.is_available():
            return None
        return cls(
            api_key=config.api_key,
            model=config.model_name if config.model_name != "doubao-seed-rerank" else "rerank-v3.5",
            timeout=config.timeout,
        )
