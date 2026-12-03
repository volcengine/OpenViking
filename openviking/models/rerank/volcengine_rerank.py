# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
VikingDB Rerank API Client.

Provides rerank functionality for hierarchical retrieval.
"""

import json
import math

# For logging, use Python's built-in logging
import time
from typing import List, Optional

import requests
from volcengine.auth.SignerV4 import SignerV4
from volcengine.base.Request import Request
from volcengine.Credentials import Credentials

from openviking.models.rerank.base import RerankBase
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class RerankClient(RerankBase):
    """
    VikingDB Rerank API client.

    Supports batch rerank for multiple documents against a query.
    """

    def __init__(
        self,
        ak: str,
        sk: str,
        host: str = "api-vikingdb.vikingdb.cn-beijing.volces.com",
        model_name: str = "doubao-seed-rerank",
        model_version: str = "251028",
    ):
        """
        Initialize rerank client.

        Args:
            ak: VikingDB Access Key
            sk: VikingDB Secret Key
            host: VikingDB API host
            model_name: Rerank model name
            model_version: Rerank model version
        """
        super().__init__()
        self.ak = ak
        self.sk = sk
        self.host = host
        self.model_name = model_name
        self.model_version = model_version
        self.provider = "vikingdb"

    def _prepare_request(
        self,
        method: str,
        path: str,
        params: Optional[dict] = None,
        data: Optional[dict] = None,
    ) -> Request:
        """Prepare signed request for VikingDB API."""
        r = Request()
        r.set_shema("https")
        r.set_method(method)
        r.set_connection_timeout(10)
        r.set_socket_timeout(30)
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Host": self.host,
        }
        r.set_headers(headers)
        if params:
            r.set_query(params)
        r.set_host(self.host)
        r.set_path(path)
        if data is not None:
            r.set_body(json.dumps(data))
        credentials = Credentials(self.ak, self.sk, "vikingdb", "cn-beijing")
        SignerV4.sign(r, credentials)
        return r

    def rerank_batch(self, query: str, documents: List[str]) -> Optional[List[float]]:
        """
        Batch rerank documents against a query.

        Args:
            query: Query text
            documents: List of document texts to rank

        Returns:
            List of rerank scores for each document (same order as input),
            or None when rerankver fails and the caller should fall back
        """
        if not documents:
            return []

        # Build request body
        req_body = {
            "model_name": self.model_name,
            "model_version": self.model_version,
            "data": [[{"text": doc}] for doc in documents],
            "query": [{"text": query}],
            "instruction": "Whether the Document answers the Query or matches the content retrieval intent",
        }

        try:
            started = time.monotonic()
            req = self._prepare_request(
                method="POST",
                path="/api/vikingdb/rerank",
                data=req_body,
            )

            response = requests.request(
                method=req.method,
                url=f"https://{self.host}{req.path}",
                headers=req.headers,
                data=req.body,
                timeout=30,
            )

            try:
                result = response.json()
            except Exception:
                logger.info(
                    "rerank response invalid; using vector scores http_status_code=%d degraded=true",
                    response.status_code,
                    extra={"http_status_code": response.status_code, "degraded": True},
                )
                return None

            if not isinstance(result, dict):
                logger.info(
                    "rerank response type invalid; using vector scores http_status_code=%d degraded=true",
                    response.status_code,
                    extra={"http_status_code": response.status_code, "degraded": True},
                )
                return None

            result_payload = result.get("result")
            if not isinstance(result_payload, dict):
                logger.info(
                    "rerank result missing; using vector scores http_status_code=%d degraded=true",
                    response.status_code,
                    extra={"http_status_code": response.status_code, "degraded": True},
                )
                return None

            if "data" not in result_payload:
                logger.info(
                    "rerank data missing; using vector scores http_status_code=%d degraded=true",
                    response.status_code,
                    extra={"http_status_code": response.status_code, "degraded": True},
                )
                return None

            # Update token usage tracking (estimate, VikingDB doesn't provide token info)
            self._extract_and_update_token_usage(
                result,
                query,
                documents,
                duration_seconds=time.monotonic() - started,
            )

            # The response is ranked by relevance; ids refer to input document groups.
            data = result_payload["data"]
            if not isinstance(data, list):
                raise ValueError("Rerank data must be a list")
            if len(data) != len(documents):
                logger.info(
                    "rerank result count mismatch; using vector scores total=%d returned=%d degraded=true",
                    len(documents),
                    len(data),
                    extra={"total": len(documents), "degraded": True},
                )
                return None
            scores = [0.0] * len(documents)
            seen = set()
            for item in data:
                if not isinstance(item, dict):
                    raise ValueError("Invalid rerank result item")
                index = item.get("id")
                if isinstance(index, str) and index.isdecimal():
                    index = int(index)
                if type(index) is not int or not 0 <= index < len(documents):
                    raise ValueError("Invalid rerank document id")
                if index in seen:
                    raise ValueError("Duplicate rerank document id")
                score = float(item["score"])
                if not math.isfinite(score):
                    raise ValueError("Non-finite rerank score")
                seen.add(index)
                scores[index] = score

            logger.debug(
                "rerank completed total=%d", len(documents), extra={"total": len(documents)}
            )
            return scores

        except Exception as e:
            logger.info(
                "rerank failed; using vector scores error_type=%s degraded=true",
                type(e).__name__,
                extra={"error_type": type(e).__name__, "degraded": True},
            )
            return None

    @classmethod
    def _from_target_config(cls, config) -> Optional[RerankBase]:
        """Create one provider client without fallback wrapping."""
        provider = config._effective_provider()

        if provider == "cohere":
            from openviking.models.rerank.cohere_rerank import CohereRerankClient

            return CohereRerankClient.from_config(config)

        if provider == "litellm":
            from openviking.models.rerank.litellm_rerank import LiteLLMRerankClient

            return LiteLLMRerankClient.from_config(config)

        if provider == "openai":
            from openviking.models.rerank.openai_rerank import OpenAIRerankClient

            return OpenAIRerankClient.from_config(config)

        if provider == "jev":
            from openviking.models.rerank.jev_rerank import JevRerankClient

            return JevRerankClient.from_config(config)

        return cls(
            ak=config.ak,
            sk=config.sk,
            host=config.host,
            model_name=config.model_name,
            model_version=config.model_version,
        )

    @classmethod
    def from_config(cls, config) -> Optional[RerankBase]:
        """Create the configured reranker, including its optional fallback."""
        if not config or not config.is_available():
            return None

        primary = cls._from_target_config(config)
        if primary is None:
            return None
        fallback_config = getattr(config, "fallback", None)
        if not fallback_config or not fallback_config.is_available():
            return primary

        fallback = cls._from_target_config(fallback_config)
        if fallback is None:
            return primary

        from openviking.models.rerank.fallback_rerank import FallbackRerankClient

        return FallbackRerankClient(
            primary=primary,
            fallback=fallback,
            fallback_max_input_tokens=fallback_config.max_input_tokens,
        )
