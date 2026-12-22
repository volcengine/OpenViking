# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio
import contextvars
import random
import time
import weakref
from abc import ABC, abstractmethod
from contextlib import asynccontextmanager
from dataclasses import dataclass
from threading import Lock
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional, TypeVar, Union

from openviking.models.model_error import model_error_kind
from openviking.models.usage_guard import observe_model_usage, usage_field
from openviking.telemetry import get_current_telemetry
from openviking.utils.embedding_input import (
    resolve_embedding_max_input_tokens,
    truncate_embedding_input,
)
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking.utils.model_retry import OrderedCredentialSwitcher
from openviking_cli.utils import get_logger

T = TypeVar("T")
logger = get_logger(__name__)


@dataclass
class _SharedQueryEmbedding:
    task: "asyncio.Task[EmbedResult]"
    waiters: int = 0


class QueryEmbeddingCache(dict[Any, _SharedQueryEmbedding]):
    """Own in-flight query work for one request and track its waiters."""

    def __init__(self) -> None:
        super().__init__()
        self._pending_tasks: set[asyncio.Task] = set()

    async def run(
        self,
        key: Any,
        factory: Callable[[], Awaitable["EmbedResult"]],
    ) -> "EmbedResult":
        entry = self.get(key)
        if entry is None:
            entry = _SharedQueryEmbedding(asyncio.create_task(factory()))
            self[key] = entry
            entry.task.add_done_callback(lambda done: self._discard_unsuccessful(key, entry, done))

        entry.waiters += 1
        try:
            return await asyncio.shield(entry.task)
        finally:
            entry.waiters -= 1
            if entry.waiters == 0 and not entry.task.done():
                if self.get(key) is entry:
                    self.pop(key, None)
                self._pending_tasks.add(entry.task)
                entry.task.cancel()

    def _discard_unsuccessful(
        self,
        key: Any,
        entry: _SharedQueryEmbedding,
        done: "asyncio.Task[EmbedResult]",
    ) -> None:
        self._pending_tasks.discard(done)
        if (done.cancelled() or done.exception() is not None) and self.get(key) is entry:
            self.pop(key, None)

    async def close(self) -> None:
        pending = {entry.task for entry in self.values() if not entry.task.done()} | {
            task for task in self._pending_tasks if not task.done()
        }
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self.clear()
        self._pending_tasks.clear()


# Request handlers install one cache around the fan-out that issues sibling
# finds. Context copying gives every child task the same cache instance.
query_embed_cache_var: contextvars.ContextVar[Optional[QueryEmbeddingCache]] = (
    contextvars.ContextVar("ov_query_embed_cache", default=None)
)


@asynccontextmanager
async def query_embed_cache_scope() -> AsyncIterator[None]:
    """Install and clean up the request-scoped query embedding cache."""
    cache = QueryEmbeddingCache()
    token = query_embed_cache_var.set(cache)
    try:
        yield
    finally:
        await cache.close()
        query_embed_cache_var.reset(token)


def _query_cache_key(embedder: "EmbedderBase", embedding_input: "EmbeddingInput") -> tuple:
    """Stable cache key for a prepared embedding input and its embedder.

    Keyed by embedder identity rather than ``model_name`` so two embedder
    instances that happen to share a name (e.g. a future dense/sparse pair)
    never serve each other's vectors. The embedder is a long-lived process
    singleton, so its id stays stable for the lifetime of the request scope.
    """
    if isinstance(embedding_input, str):
        return (id(embedder), embedding_input)
    return (id(embedder), repr(embedding_input))


# A multimodal embedding input is a list of content parts, e.g.
# [{"type": "text", "text": "..."}, {"type": "image_url", "image_url": {"url": "..."}}]
EmbeddingInput = Union[str, List[Dict[str, Any]]]


_token_tracker_instance = None
_ASYNC_EMBED_SEMAPHORES: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, Dict[int, asyncio.Semaphore]]" = weakref.WeakKeyDictionary()
_ASYNC_EMBED_LOCK = Lock()


def _get_async_embed_semaphore(limit: int) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    normalized_limit = max(1, limit)
    with _ASYNC_EMBED_LOCK:
        semaphores_by_limit = _ASYNC_EMBED_SEMAPHORES.setdefault(loop, {})
        semaphore = semaphores_by_limit.get(normalized_limit)
        if semaphore is None:
            semaphore = asyncio.Semaphore(normalized_limit)
            semaphores_by_limit[normalized_limit] = semaphore
        return semaphore


def _get_token_tracker():
    """Lazy import to avoid circular dependency."""
    global _token_tracker_instance
    if _token_tracker_instance is None:
        from openviking.models.vlm.token_usage import TokenUsageTracker

        _token_tracker_instance = TokenUsageTracker()
    return _token_tracker_instance


def extract_text_from_content(content: "EmbeddingInput") -> str:
    """Extract and join the text parts from a multimodal input.

    ``content`` may be a plain string (returned as-is) or a list of content
    parts such as ``[{"type": "text", "text": "..."}, {"type": "image_url", ...}]``.
    Non-text parts (e.g. images) are ignored.
    """
    if isinstance(content, str):
        return content
    text_parts = [
        part.get("text", "")
        for part in content
        if isinstance(part, dict) and part.get("type") == "text"
    ]
    return "\n".join(p for p in text_parts if p)


async def embed_compat(
    embedder: "EmbedderBase", content: "EmbeddingInput", *, is_query: bool = False
) -> "EmbedResult":
    from contextlib import nullcontext

    from openviking.observability.reporting.facts import bind_embedding_purpose

    with bind_embedding_purpose("search_query") if is_query else nullcontext():
        return await _embed_compat_impl(embedder, content, is_query=is_query)


async def _embed_compat_impl(
    embedder: "EmbedderBase", content: "EmbeddingInput", *, is_query: bool = False
) -> "EmbedResult":
    """Prepare input, then call the embedder's async-compatible entrypoint.

    Accepts either a plain text string or a multimodal input (a list of content
    parts). ``prepare_embedding_input`` downgrades multimodal inputs to text for
    embedders that do not support images, so all embedders can be called the same
    way.
    """
    from openviking.config.embedding import AccountBoundEmbedder
    from openviking.telemetry import bind_telemetry_stage

    if isinstance(embedder, AccountBoundEmbedder):
        if is_query:
            key = await embedder.query_embedding_cache_key(content)
            return await _embed_from_request_cache(
                key,
                lambda: embedder.embed_compatible(content, is_query=True),
            )
        return await embedder.embed_compatible(content, is_query=is_query)
    stage = "embed_query" if is_query else "embed_resource"
    embedding_input = embedder.prepare_embedding_input(content)
    if is_query:
        return await _embed_from_request_cache(
            _query_cache_key(embedder, embedding_input),
            lambda: _embed_with_stage(embedder, embedding_input, stage),
        )
    with bind_telemetry_stage(stage):
        return await embedder.embed_async(embedding_input, is_query=is_query)


async def embedder_supports_multimodal(embedder: Any) -> bool:
    """Whether ``embedder`` accepts image inputs.

    Account-bound embedders resolve the account's current resource, so the
    capability must be read asynchronously instead of from an attribute.
    """
    from openviking.config.embedding import AccountBoundEmbedder

    if isinstance(embedder, AccountBoundEmbedder):
        return await embedder.supports_multimodal_async()
    return bool(getattr(embedder, "supports_multimodal", False))


async def _embed_from_request_cache(
    key: Any, factory: Callable[[], Awaitable["EmbedResult"]]
) -> "EmbedResult":
    """Run a query embed directly or through the current request cache."""
    cache = query_embed_cache_var.get()
    if cache is None:
        return await factory()
    return await cache.run(key, factory)


async def _embed_with_stage(
    embedder: "EmbedderBase", embedding_input: "EmbeddingInput", stage: str
) -> "EmbedResult":
    from openviking.telemetry import bind_telemetry_stage

    with bind_telemetry_stage(stage):
        return await embedder.embed_async(embedding_input, is_query=True)


def truncate_and_normalize(embedding: List[float], dimension: Optional[int]) -> List[float]:
    """Truncate and L2 normalize embedding vector

    Args:
        embedding: The embedding vector to process
        dimension: Target dimension for truncation, None to skip truncation

    Returns:
        Processed embedding vector
    """
    if not dimension or len(embedding) <= dimension:
        return embedding

    import math

    embedding = embedding[:dimension]
    norm = math.sqrt(sum(x**2 for x in embedding))
    if norm > 0:
        embedding = [x / norm for x in embedding]
    return embedding


@dataclass
class EmbedResult:
    """Embedding result that supports dense, sparse, or hybrid vectors

    Attributes:
        dense_vector: Dense vector in List[float] format
        sparse_vector: Sparse vector in Dict[str, float] format, e.g. {'token1': 0.5, 'token2': 0.3}
    """

    dense_vector: Optional[List[float]] = None
    sparse_vector: Optional[Dict[str, float]] = None

    @property
    def is_dense(self) -> bool:
        """Check if result contains dense vector"""
        return self.dense_vector is not None

    @property
    def is_sparse(self) -> bool:
        """Check if result contains sparse vector"""
        return self.sparse_vector is not None

    @property
    def is_hybrid(self) -> bool:
        """Check if result is hybrid (contains both dense and sparse vectors)"""
        return self.dense_vector is not None and self.sparse_vector is not None


class EmbedderBase(ABC):
    """Base class for all embedders

    Provides unified embedding interface supporting dense, sparse, and hybrid modes.
    """

    def __init__(self, model_name: str, config: Optional[Dict[str, Any]] = None):
        """Initialize embedder

        Args:
            model_name: Model name
            config: Configuration dict containing api_key, api_base, etc.
        """
        self.model_name = model_name
        self.config = config or {}
        self.max_input_tokens = resolve_embedding_max_input_tokens(self.config)
        self.max_retries = int(self.config.get("max_retries", 3))
        self.max_concurrent = int(self.config.get("max_concurrent", 10))
        self.provider = self.config.get("provider", "unknown")

        # Token usage tracking
        self._token_tracker = _get_token_tracker()
        self._active_call_started_at: float | None = None

    def prepare_embedding_input(self, content: "EmbeddingInput") -> "EmbeddingInput":
        """Apply this embedder's input guard before provider calls.

        Plain text is truncated to ``max_input_tokens``. For embedders that
        support images, multimodal inputs (a list of content parts) are kept as a
        list. Embedders that do not support multimodal input get the
        text parts extracted, so image parts are safely dropped.
        """
        if isinstance(content, list) and self.supports_multimodal:
            if self.max_input_tokens is None:
                return content
            truncated_parts = []
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    part = {
                        **part,
                        "text": truncate_embedding_input(
                            part.get("text", ""), self.max_input_tokens
                        ),
                    }
                truncated_parts.append(part)
            return truncated_parts
        else:
            content = extract_text_from_content(content)
            if self.max_input_tokens is None:
                return content
            return truncate_embedding_input(content, self.max_input_tokens)

    @property
    def supports_multimodal(self) -> bool:
        """Whether this embedder can consume multimodal (image) inputs directly.

        Text-only embedders return False so that multimodal inputs are downgraded
        to their text parts before being embedded.
        """
        return False

    @abstractmethod
    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Embed text or multimodal content.

        Args:
            content: Input text, or a list of multimodal content parts such as
                ``[{"type": "text", "text": "..."}, {"type": "image_url", "image_url": {"url": "..."}}]``
            is_query: Flag to indicate if this is a query embedding

        Returns:
            EmbedResult: Embedding result containing dense_vector, sparse_vector, or both
        """
        pass

    def embed_query(self, text: str) -> EmbedResult:
        """Embed query text with explicit retrieval-side semantics."""
        return self.embed(text, is_query=True)

    async def embed_async(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Async embed text or multimodal content.

        Subclasses should override this with a non-blocking implementation.
        The default implementation preserves compatibility for test doubles and
        third-party embedders that only implement the sync interface.
        """
        return self.embed(content, is_query=is_query)

    async def embed_query_async(self, text: str) -> EmbedResult:
        return await self.embed_async(text, is_query=True)

    def close(self):
        """Release resources, subclasses can override as needed"""
        pass

    def _run_once(
        self,
        func: Callable[[], T],
        *,
        logger=None,
        operation_name: str = "embedding",
    ) -> T:
        """Run one provider request with per-attempt timing state."""
        previous_started_at = self._active_call_started_at
        self._active_call_started_at = time.monotonic()
        try:
            return func()
        finally:
            self._active_call_started_at = previous_started_at

    async def _run_once_async(
        self,
        func: Callable[[], Awaitable[T]],
        *,
        is_query: bool,
        logger=None,
        operation_name: str,
    ) -> T:
        """Limit document embedding concurrency while letting retrieval queries through."""
        semaphore = None
        wait_elapsed = 0.0
        if not is_query:
            semaphore = getattr(self, "_account_semaphore", None)
            if semaphore is None:
                semaphore = _get_async_embed_semaphore(self.max_concurrent)
            wait_started = time.monotonic()
            await semaphore.acquire()
        previous_started_at = self._active_call_started_at
        telemetry = None
        started = None
        try:
            with observe_model_usage():
                if semaphore is not None:
                    wait_elapsed = time.monotonic() - wait_started
                telemetry = get_current_telemetry()
                telemetry.set("embedding.async.max_concurrent", self.max_concurrent)
                telemetry.set("embedding.async.wait_ms", round(wait_elapsed * 1000, 3))
            started = time.monotonic()
            self._active_call_started_at = started
            return await func()
        finally:
            self._active_call_started_at = previous_started_at
            if semaphore is not None:
                semaphore.release()
            # A failed observer must not leak a permit or mask the provider outcome.
            if started is not None:
                with observe_model_usage():
                    elapsed = time.monotonic() - started
                    if telemetry is not None:
                        telemetry.set("embedding.async.duration_ms", round(elapsed * 1000, 3))
                    if logger and elapsed >= 3.0:
                        logger.info(
                            "slow model call operation=%s wait_ms=%.2f duration_ms=%.2f",
                            operation_name,
                            wait_elapsed * 1000,
                            elapsed * 1000,
                            extra={"operation": operation_name, "duration_ms": elapsed * 1000},
                        )

    @property
    def is_dense(self) -> bool:
        """Check if result contains dense vector"""
        return True

    @property
    def is_sparse(self) -> bool:
        """Check if result contains sparse vector"""
        return False

    @property
    def is_hybrid(self) -> bool:
        """Check if result is hybrid (contains both dense and sparse vectors)"""
        return False

    def _resolve_metrics_duration_seconds(self, duration_seconds: float = 0.0) -> float:
        """Resolve per-call metrics duration from an explicit value or the active call timer."""
        try:
            normalized_duration = max(float(duration_seconds), 0.0)
        except (TypeError, ValueError):
            normalized_duration = 0.0
        if normalized_duration > 0:
            return normalized_duration
        if self._active_call_started_at is None:
            return 0.0
        return max(time.monotonic() - self._active_call_started_at, 0.0)

    def _record_embedding_tokens(
        self, response, usage, telemetry, *, duration_seconds=0.0, api_base=None
    ):
        """Preserve the legacy integer conversion but validate provider input separately."""
        raw = usage_field(usage, "prompt_tokens")
        invalid = raw is not None and type(raw) is not int
        try:
            prompt = int(raw or 0)
            total = int(usage_field(usage, "total_tokens") or prompt)
        except (TypeError, ValueError, OverflowError):
            # The legacy tracker had no call in this case. A malformed total
            # cannot invalidate a measured embedding input.
            from openviking.metrics.datasources.model_usage import record_missing_usage

            record_missing_usage(
                "embedding",
                self.provider,
                self.model_name,
                response,
                api_base,
                self._resolve_metrics_duration_seconds(duration_seconds),
                account_id=getattr(self, "_account_id", None),
                cost_bearer=getattr(self, "cost_bearer", None),
                known_input=raw if not invalid else None,
                input_invalid=invalid,
            )
            return
        completion = max(total - prompt, 0)
        with observe_model_usage():
            telemetry().add_token_usage_by_source("embedding", prompt, completion)
        self.update_token_usage(
            model_name=self.model_name,
            provider=self.provider,
            response_model=usage_field(response, "model"),
            usage_api_base=api_base,
            prompt_tokens=prompt,
            usage_missing=raw is None,
            input_invalid=invalid,
            completion_tokens=completion,
            duration_seconds=duration_seconds,
        )

    def record_call_without_usage(self) -> None:
        """Record a successful provider call whose response omitted token usage."""
        self.update_token_usage(
            model_name=self.model_name,
            provider=self.provider,
            prompt_tokens=None,
            completion_tokens=None,
        )

    def update_token_usage(
        self,
        model_name: str,
        provider: str,
        prompt_tokens: int | None,
        completion_tokens: int | None,
        duration_seconds: float = 0.0,
        response_model: str | None = None,
        usage_missing: bool = False,
        input_invalid: bool = False,
        usage_api_base: str | None = None,
    ) -> None:
        """Update token usage

        Args:
            model_name: Model name
            provider: Provider name (openai, volcengine, etc.)
            prompt_tokens: Number of input tokens, or None if unknown
            completion_tokens: Number of output tokens, or None if unknown
            duration_seconds: Wall-clock duration of the embedding provider call in seconds
        """
        self._token_tracker.update(
            model_name=model_name,
            provider=provider,
            prompt_tokens=prompt_tokens or 0,
            completion_tokens=completion_tokens or 0,
        )
        try:
            from openviking.metrics.datasources import EmbeddingEventDataSource
            from openviking.observability.context import get_root_observability_context
            from openviking.telemetry import get_ingestion_source_type

            root_context = get_root_observability_context()

            EmbeddingEventDataSource.record_call(
                response_model=response_model,
                **({"usage_missing": True} if usage_missing else {}),
                **({"input_invalid": True} if input_invalid else {}),
                api_base=usage_api_base or usage_field(self, "api_base"),
                provider=str(provider),
                model_name=str(model_name),
                duration_seconds=self._resolve_metrics_duration_seconds(duration_seconds),
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                account_id=getattr(self, "_account_id", None)
                or (root_context.account_id if root_context is not None else None),
                source_type=get_ingestion_source_type(),
                cost_bearer=getattr(self, "cost_bearer", None),
            )
        except Exception as e:
            # Metrics must never break embedding execution.
            logger.info(
                "embedder metrics unavailable; continuing without observation error_type=%s degraded=true",
                type(e).__name__,
                extra={"error_type": type(e).__name__, "degraded": True},
            )

    def get_token_usage(self) -> Dict[str, Any]:
        """Get token usage

        Returns:
            Dict[str, Any]: Token usage dictionary
        """
        return self._token_tracker.to_dict()

    def reset_token_usage(self) -> None:
        """Reset token usage"""
        self._token_tracker.reset()

    def _estimate_tokens(self, text: str) -> int:
        """Estimate token count from text (1 token ≈ 4 characters for English)

        Args:
            text: Input text to estimate tokens for

        Returns:
            Estimated token count
        """
        if not text:
            return 0
        # Approximate: 1 token ≈ 4 characters
        # For Chinese characters, 1 token ≈ 1-2 characters
        chinese_chars = sum(1 for c in text if "\u4e00" <= c <= "\u9fff")
        other_chars = len(text) - chinese_chars
        return max(1, (chinese_chars // 1) + (other_chars // 4))


class DenseEmbedderBase(EmbedderBase):
    """Dense embedder base class that returns dense vectors

    Subclasses must implement:
    - embed(): Return EmbedResult containing only dense_vector
    - get_dimension(): Return vector dimension
    """

    @abstractmethod
    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Perform dense embedding on text or multimodal content

        Args:
            content: Input text, or a list of multimodal content parts
            is_query: Flag to indicate if this is a query embedding

        Returns:
            EmbedResult: Result containing only dense_vector
        """
        pass

    @abstractmethod
    def get_dimension(self) -> int:
        """Get embedding dimension

        Returns:
            int: Vector dimension
        """
        pass


class SparseEmbedderBase(EmbedderBase):
    """Sparse embedder base class that returns sparse vectors

    Sparse vector format is Dict[str, float], mapping terms to weights.
    Example: {'information': 0.8, 'retrieval': 0.6, 'system': 0.4}

    Subclasses must implement:
    - embed(): Return EmbedResult containing only sparse_vector
    """

    @abstractmethod
    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Perform sparse embedding on text or multimodal content

        Args:
            content: Input text, or a list of multimodal content parts
            is_query: Flag to indicate if this is a query embedding

        Returns:
            EmbedResult: Result containing only sparse_vector
        """
        pass

    @property
    def is_sparse(self) -> bool:
        """Check if result contains sparse vector"""
        return True


class HybridEmbedderBase(EmbedderBase):
    """Hybrid embedder base class that returns both dense and sparse vectors

    Used for hybrid search, combining advantages of both dense and sparse vectors.

    Subclasses must implement:
    - embed(): Return EmbedResult containing both dense_vector and sparse_vector
    - get_dimension(): Return dense vector dimension
    """

    @abstractmethod
    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Perform hybrid embedding on text or multimodal content

        Args:
            content: Input text, or a list of multimodal content parts
            is_query: Flag to indicate if this is a query embedding

        Returns:
            EmbedResult: Result containing both dense_vector and sparse_vector
        """
        pass

    @abstractmethod
    def get_dimension(self) -> int:
        """Get dense embedding dimension

        Returns:
            int: Dense vector dimension
        """
        pass

    @property
    def is_sparse(self) -> bool:
        """Check if result contains sparse vector"""
        return True

    @property
    def is_hybrid(self) -> bool:
        """Check if result is hybrid (contains both dense and sparse vectors)"""
        return True


class CompositeHybridEmbedder(HybridEmbedderBase):
    """Composite Hybrid Embedder that combines a dense embedder and a sparse embedder

    Example:
        >>> dense = OpenAIDenseEmbedder(...)
        >>> sparse = VolcengineSparseEmbedder(...)
        >>> embedder = CompositeHybridEmbedder(dense, sparse)
        >>> result = embedder.embed("test")
    """

    def __init__(self, dense_embedder: DenseEmbedderBase, sparse_embedder: SparseEmbedderBase):
        """Initialize with two separate embedders"""
        super().__init__(
            model_name=f"{dense_embedder.model_name}+{sparse_embedder.model_name}",
            config={},
        )
        self.dense_embedder = dense_embedder
        self.sparse_embedder = sparse_embedder

    @property
    def supports_multimodal(self) -> bool:
        """Images are handled by the dense channel; sparse consumes only text."""
        return self.dense_embedder.supports_multimodal

    def _sparse_input(self, content: "EmbeddingInput") -> Optional[str]:
        text = extract_text_from_content(content)
        if isinstance(content, list) and not text.strip():
            return None
        return self.sparse_embedder.prepare_embedding_input(text)

    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Combine results from both embedders"""
        dense_input = self.dense_embedder.prepare_embedding_input(content)
        sparse_input = self._sparse_input(content)
        dense_res = self.dense_embedder.embed(dense_input, is_query=is_query)
        sparse_res = (
            self.sparse_embedder.embed(sparse_input, is_query=is_query)
            if sparse_input is not None
            else None
        )

        return EmbedResult(
            dense_vector=dense_res.dense_vector,
            sparse_vector=sparse_res.sparse_vector if sparse_res is not None else None,
        )

    async def embed_async(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        dense_input = self.dense_embedder.prepare_embedding_input(content)
        sparse_input = self._sparse_input(content)
        providers = [self.dense_embedder.embed_async(dense_input, is_query=is_query)]
        if sparse_input is not None:
            providers.append(self.sparse_embedder.embed_async(sparse_input, is_query=is_query))
        calls = asyncio.gather(*providers, return_exceptions=True)
        # Keep the parent borrow alive until every child has stopped. Shielding
        # also lets cancellation wait for providers with asynchronous cleanup.
        from openviking.service.task.tracker_concurrency import run_to_completion

        results = await run_to_completion(lambda: calls)
        errors = [result for result in results if isinstance(result, BaseException)]
        if errors:
            from openviking.utils.model_aimd import any_route_rate_limited, skip_rate_limit_backoff

            if skip_rate_limit_backoff.get():
                # A 429 from one required component must not mask a different failure.
                for error in errors:
                    if not any_route_rate_limited(error):
                        raise error
            raise errors[0]
        dense_res = results[0]
        sparse_res = results[1] if sparse_input is not None else None
        return EmbedResult(
            dense_vector=dense_res.dense_vector,
            sparse_vector=sparse_res.sparse_vector if sparse_res is not None else None,
        )

    def get_dimension(self) -> int:
        return self.dense_embedder.get_dimension()

    def close(self):
        self.dense_embedder.close()
        self.sparse_embedder.close()


def exponential_backoff_retry(
    func: Callable[[], T],
    max_wait: float = 10.0,
    base_delay: float = 0.5,
    max_delay: float = 2.0,
    jitter: bool = True,
    is_retryable: Optional[Callable[[Exception], bool]] = None,
    logger=None,
) -> T:
    """
    指数退避重试函数

    Args:
        func: 要执行的函数
        max_wait: 最大总等待时间（秒）
        base_delay: 基础延迟时间（秒）
        max_delay: 单次最大延迟时间（秒）
        jitter: 是否添加随机抖动
        is_retryable: 判断异常是否可重试的函数
        logger: 日志记录器

    Returns:
        函数执行结果

    Raises:
        最后一次尝试的异常
    """
    start_time = time.time()
    attempt = 0

    while True:
        try:
            return func()
        except Exception as e:
            attempt += 1
            elapsed = time.time() - start_time

            if elapsed >= max_wait:
                # The caller decides whether this exhausted retry is a final failure.
                raise

            if is_retryable and not is_retryable(e):
                raise

            delay = min(base_delay * (2 ** (attempt - 1)), max_delay)

            if jitter:
                delay = delay * (0.5 + random.random())

            remaining_time = max_wait - elapsed
            delay = min(delay, remaining_time)

            if logger:
                logger.info(
                    "retry operation=embed attempt=%d delay=%.2fs elapsed_seconds=%.2f error_type=%s",
                    attempt,
                    delay,
                    elapsed,
                    type(e).__name__,
                    extra={"operation": "embed", "error_type": type(e).__name__},
                )

            time.sleep(delay)


class FailoverEmbedder(EmbedderBase):
    """Embedder wrapper that provides failover across multiple ordered credentials.

    When a credential fails with a credential-level (auth) or quota/transient
    error, this wrapper advances to the next credential in the list. After
    failback thresholds are met, it attempts to move back to a higher-priority
    credential.

    Credentials are tried in order (index 0 is highest priority).
    """

    def __init__(
        self,
        embedders: List[EmbedderBase],
        credential_ids: List[str],
        failback_timeout_seconds: float = 600.0,
        failback_request_count: int = 50,
    ):
        """Initialize FailoverEmbedder with multiple embedder instances.

        Args:
            embedders: List of embedder instances in priority order (0 is highest)
            credential_ids: List of credential IDs corresponding to the embedder instances
            failback_timeout_seconds: Time after which to attempt failback
            failback_request_count: Number of requests after which to attempt failback

        Note:
            Request-level errors (e.g. HTTP 400 parameter error, input too
            large, content safety) fail fast and re-raise the original
            exception, since the same request fails on every credential of the
            same model. Credential-level auth errors (401/403) advance to the
            next credential; only the last credential fails fast. Per-credential
            retry counts are handled by each underlying embedder; there is no
            global retry cap.
        """
        if not embedders:
            raise ValueError("At least one embedder instance is required")
        if len(embedders) != len(credential_ids):
            raise ValueError("embedders and credential_ids must have the same length")

        # Use the first embedder's config as base
        first = embedders[0]
        super().__init__(
            model_name=first.model_name,
            config=first.config,
        )

        self._embedders = embedders
        self._credential_ids = credential_ids
        self._switcher = OrderedCredentialSwitcher(
            n=len(embedders),
            failback_timeout_seconds=failback_timeout_seconds,
            failback_request_count=failback_request_count,
        )

    def _embed_with_failover(self, method_name: str, *args, **kwargs) -> EmbedResult:
        """Execute an embedder method with multi-credential failover support.

        Args:
            method_name: Name of the method to call on embedder instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the embedder method

        Raises:
            AllCredentialsFailedError if all credentials fail
        """
        aggregated_errors = []

        # Start from the current (possibly failed-back) active credential, then
        # cycle through the whole ring once so an unavailable active credential
        # does not block the request. A credential that succeeds this cycle
        # becomes the new active one (fast failover); slow sticky failback to
        # higher priority is still handled by maybe_failback() across requests.
        start = self._switcher.maybe_failback()
        n = self._switcher.n

        for offset in range(n):
            idx = (start + offset) % n
            credential_id = self._credential_ids[idx]
            embedder = self._embedders[idx]

            try:
                method = getattr(embedder, method_name)
                result = method(*args, **kwargs)
                self._switcher.commit_success(idx)
                return result
            except Exception as exc:
                kind = model_error_kind(exc)

                if self._switcher.is_fail_fast(kind):
                    # Request-level failure: re-raise the original exception;
                    # trying other credentials is useless.
                    raise
                aggregated_errors.append((credential_id, kind, exc, idx))

                logger.info(
                    "embedding credential attempt failed credential_index=%d attempt=%d/%d error_code=%s",
                    idx,
                    offset + 1,
                    n,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        raise AllCredentialsFailedError(aggregated_errors)

    async def _embed_with_failover_async(self, method_name: str, *args, **kwargs) -> EmbedResult:
        """Execute an async embedder method with multi-credential failover support.

        Args:
            method_name: Name of the async method to call on embedder instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the async embedder method

        Raises:
            AllCredentialsFailedError if all credentials fail
        """
        aggregated_errors = []

        # See the sync variant for the ring-traversal rationale.
        start = self._switcher.maybe_failback()
        n = self._switcher.n

        for offset in range(n):
            idx = (start + offset) % n
            credential_id = self._credential_ids[idx]
            embedder = self._embedders[idx]

            try:
                method = getattr(embedder, method_name)
                result = await method(*args, **kwargs)
                self._switcher.commit_success(idx)
                return result
            except Exception as exc:
                kind = model_error_kind(exc)

                if self._switcher.is_fail_fast(kind):
                    # Request-level failure: re-raise the original exception;
                    # trying other credentials is useless.
                    raise
                aggregated_errors.append((credential_id, kind, exc, idx))

                logger.info(
                    "embedding credential attempt failed credential_index=%d attempt=%d/%d error_code=%s",
                    idx,
                    offset + 1,
                    n,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        raise AllCredentialsFailedError(aggregated_errors)

    @property
    def supports_multimodal(self) -> bool:
        """Whether all embedders support multimodal input."""
        return all(embedder.supports_multimodal for embedder in self._embedders)

    def embed(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Embed text or multimodal content with multi-credential failover support."""
        return self._embed_with_failover("embed", content, is_query=is_query)

    async def embed_async(self, content: "EmbeddingInput", is_query: bool = False) -> EmbedResult:
        """Async embed with multi-credential failover support."""
        return await self._embed_with_failover_async("embed_async", content, is_query=is_query)

    def get_dimension(self) -> int:
        """Get the dense dimension from the first embedder.

        Raises:
            AttributeError: if the wrapped embedders are sparse; sparse
                embedders have no fixed dense dimension, so a dimension should
                never be requested from them.
        """
        first = self._embedders[0]
        if not hasattr(first, "get_dimension"):
            raise AttributeError(
                f"{type(first).__name__} has no get_dimension "
                "(sparse embedders have no fixed dimension)"
            )
        return first.get_dimension()

    @property
    def active_credential_id(self) -> str:
        """Get the ID of the currently active credential."""
        idx = self._switcher.get_active_index()
        if idx < len(self._credential_ids):
            return self._credential_ids[idx]
        return "exhausted"

    @property
    def is_dense(self) -> bool:
        """Check if the first embedder is dense."""
        return self._embedders[0].is_dense

    @property
    def is_sparse(self) -> bool:
        """Check if the first embedder is sparse."""
        return self._embedders[0].is_sparse

    @property
    def is_hybrid(self) -> bool:
        """Check if the first embedder is hybrid."""
        return self._embedders[0].is_hybrid

    def close(self):
        """Close all embedder instances."""
        for embedder in self._embedders:
            embedder.close()

    def get_token_usage(self) -> Dict[str, Any]:
        """Get combined token usage across credential instances.

        Embedders share a process-wide singleton token tracker (see
        ``_get_token_tracker``), so every wrapped embedder reports the same
        usage. Return a single instance's usage directly; merging would
        double-count.
        """
        if not self._embedders:
            return {}
        return self._embedders[0].get_token_usage()

    def reset_token_usage(self) -> None:
        """Reset token usage for all credential instances."""
        for embedder in self._embedders:
            embedder.reset_token_usage()
