# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Search Service for OpenViking.

Provides search operations: search, find.
"""

import asyncio
from dataclasses import replace
from datetime import datetime, timezone
from functools import wraps
from typing import TYPE_CHECKING, Any, Dict, List, Mapping, Optional, Sequence, Union

from openviking.core.context import ContextLevel
from openviking.core.item_search import validate_item_search_options
from openviking.core.namespace import context_type_for_uri
from openviking.core.namespace_policy import is_file_only_namespace
from openviking.core.retrieval_targets import ReaderDirectories, resolve_retrieval_targets
from openviking.core.retrieval_types import SearchType
from openviking.core.search_args import validate_search_args
from openviking.models.embedder.base import EmbedResult, embed_compat
from openviking.models.rerank import RerankClient
from openviking.observability.log_safety import safe_log_fields
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.retrieve.rerank_scoring import Reranker
from openviking.retrieve.skill_results import SkillResultResolver
from openviking.server.identity import RequestContext, without_view
from openviking.service.view.operations import operation
from openviking.service.view.retrieval import retrieve, source_images
from openviking.storage.acl import AclAction
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs._base import (
    build_matched_context_from_record,
    is_filter_only_query,
)
from openviking.telemetry import get_current_telemetry
from openviking.utils.image_search import (
    build_multimodal_embedding_input,
    image_bytes_to_data_uri,
    is_data_image_uri,
    is_http_url,
    is_viking_uri,
)
from openviking.utils.model_retry import model_retry_scope
from openviking.utils.time_decay import parse_duration_ms
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
)
from openviking_cli.retrieve import ContextType, FindResult, MatchedContext, QueryPlan, TypedQuery
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.retrieval_config import RetrievalConfig

if TYPE_CHECKING:
    from openviking.session import Session

logger = get_logger(__name__)


def _reject_system_targets(target_uri: Union[str, List[str]]) -> None:
    """Reject semantic search on namespaces that have no VikingDB index."""
    targets = [target_uri] if isinstance(target_uri, str) else target_uri
    for uri in targets:
        if uri and is_file_only_namespace(uri):
            raise InvalidArgumentError(f"search is not supported for namespace: {uri}")


def _validate_query(
    query: str,
    image_url: str | list[str] | None = None,
    filter: Optional[Dict] = None,
) -> None:
    """Reject malformed query text or a request with nothing to search for.

    A filter is an acceptable substitute for a query: the result set is then
    fully determined by the filter, which is exactly what an exact-match lookup
    (e.g. by a tag carrying an external id) needs. Without either one the call
    would return an arbitrary slice of the whole store.
    """
    try:
        query.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise InvalidArgumentError("Search query must contain valid Unicode text.") from exc
    if query.strip() or image_url or filter:
        return
    raise InvalidArgumentError(
        "Search query or image_url must not be empty unless a filter is provided."
    )


def _search_retry_scope(fn):
    @wraps(fn)
    async def wrapper(self, *args, **kwargs):
        if self._max_retries is None:
            return await fn(self, *args, **kwargs)
        async with model_retry_scope(self._max_retries):
            return await fn(self, *args, **kwargs)

    return wrapper


class SearchService:
    """Search service."""

    def __init__(self, viking_fs: Optional[VikingFS] = None, *, max_retries: Optional[int] = 0):
        self._viking_fs = viking_fs
        self._max_retries = max_retries

    def set_viking_fs(self, viking_fs: VikingFS) -> None:
        """Set VikingFS instance (for deferred initialization)."""
        self._viking_fs = viking_fs

    def _ensure_initialized(self) -> VikingFS:
        """Ensure VikingFS is initialized."""
        if not self._viking_fs:
            raise NotInitializedError("VikingFS")
        return self._viking_fs

    def is_intent_enabled(self) -> bool:
        """Whether search uses session context for LLM intent analysis.

        When false, callers should skip session.load / get_context_for_search:
        search ignores session context and queries with the raw query.
        Default is True (matches RetrievalConfig) when config is unset.
        """
        if not self._viking_fs or self._viking_fs.retrieval_config is None:
            return True
        return bool(self._viking_fs.retrieval_config.enable_intent)

    def context_reranker(self) -> Optional[Reranker]:
        """The reranker context assembly applies to its merged candidates, if any.

        None unless ``retrieval.apply_rerank_to_context`` is on and ``rerank`` has
        a usable provider config. Off by default, so context mode keeps vector
        scores, as find() does.
        """
        if not self._viking_fs or self._viking_fs.retrieval_config is None:
            return None
        if not self._viking_fs.retrieval_config.apply_rerank_to_context:
            return None
        return self.reranker()

    def reranker(self) -> Optional[Reranker]:
        """The configured reranker, or None without a usable provider config."""
        rerank_config = self._viking_fs.rerank_config
        if not rerank_config or not rerank_config.is_available():
            return None
        client = RerankClient.from_config(rerank_config)
        if client is None:
            return None
        return Reranker(
            client=client,
            threshold=rerank_config.threshold,
            max_input_tokens=rerank_config.max_input_tokens,
        )

    async def ensure_keywords_search_supported(self, ctx: RequestContext) -> None:
        """Validate keyword-search support at the top-level request boundary."""
        viking_fs = self._ensure_initialized()
        vector_store = viking_fs._get_vector_store()
        if not vector_store or not await viking_fs._collection_has_fulltext(
            vector_store,
            ctx,
            supported_modes=("volcengine", "vikingdb", "opengauss"),
            raise_on_error=True,
        ):
            raise InvalidArgumentError(
                "Keyword search is not supported by the configured vector backend, or full-text "
                "indexing is not enabled for the content field."
            )

    @operation(source_images)
    async def _resolve_image_url(
        self,
        image_url: str | list[str] | None,
        ctx: RequestContext,
    ) -> str | list[str] | None:
        is_list = isinstance(image_url, list)
        if not image_url:
            return [] if is_list else None
        urls = image_url if is_list else [image_url]
        viking_uris: List[str] = []
        for url in urls:
            if not url or is_data_image_uri(url) or is_http_url(url):
                continue
            if is_viking_uri(url):
                viking_uris.append(url)
            else:
                raise InvalidArgumentError(
                    "image_url must be a data:image base64 URI, http(s) URL, or viking:// URI."
                )
        resolved_bytes: Dict[str, bytes] = {}
        if viking_uris:
            viking_fs = self._ensure_initialized()
            unique_uris = list(dict.fromkeys(viking_uris))
            read_ctx = viking_fs.authorize_read(ctx, unique_uris)
            await viking_fs._ensure_access_many(unique_uris, read_ctx, action=AclAction.READ)
            raw_list = await asyncio.gather(
                *(viking_fs._read_bytes(uri, read_ctx) for uri in unique_uris)
            )
            resolved_bytes = dict(zip(unique_uris, raw_list, strict=True))
        resolved = [
            None
            if not url
            else image_bytes_to_data_uri(resolved_bytes[url], url)
            if is_viking_uri(url)
            else url
            for url in urls
        ]
        return resolved if is_list else resolved[0]

    @staticmethod
    def _validate_options(
        *,
        query: str,
        search_type: SearchType,
        image_url: str | list[str] | None,
        limit: int,
        args: Optional[Dict[str, Any]],
        search_as_item: bool,
        events_time_decay_protection: Optional[str],
    ) -> Optional[Dict[str, Any]]:
        if search_type == "keywords" and image_url:
            raise InvalidArgumentError("image_url is not supported when search_type='keywords'")
        try:
            normalized_args = validate_search_args(
                args, search_type=search_type, limit=limit, search_as_item=search_as_item
            )
            if search_as_item:
                validate_item_search_options(
                    query=query,
                    image_url=image_url,
                    events_time_decay_protection=events_time_decay_protection,
                )
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from exc
        return normalized_args

    @staticmethod
    def _prepare_targets(
        fs: VikingFS, ctx: Optional[RequestContext], target_uri: Union[str, List[str]]
    ) -> tuple[RequestContext, Any]:
        real_ctx = fs._require_request_context(ctx)
        retrieval_targets = resolve_retrieval_targets(target_uri, real_ctx)
        real_ctx = fs.authorize_read(real_ctx, retrieval_targets.target_directories)
        if real_ctx.data_access is not None:
            retrieval_targets = replace(
                retrieval_targets,
                target_directories=list(real_ctx.data_access.effective_targets),
            )
        return real_ctx, retrieval_targets

    @staticmethod
    def _contexts_to_find_result(
        fs: VikingFS,
        contexts: Sequence[MatchedContext],
        real_ctx: RequestContext,
        *,
        dedupe: bool = False,
        **extra: Any,
    ) -> FindResult:
        buckets: Dict[ContextType, List[MatchedContext]] = {
            ContextType.MEMORY: [],
            ContextType.RESOURCE: [],
            ContextType.SKILL: [],
        }
        seen_uris: set[str] = set()
        for hit in contexts:
            if real_ctx.data_access is not None and (
                not (hit.uri.startswith("viking://") and fs._is_accessible(hit.uri, real_ctx))
                or (
                    hit.level == ContextLevel.OVERVIEW
                    and not real_ctx.data_access.allows_overview(hit.uri)
                )
            ):
                continue
            if dedupe:
                if hit.uri in seen_uris:
                    continue
                seen_uris.add(hit.uri)
            if hit.context_type in buckets:
                buckets[hit.context_type].append(hit)
        return FindResult(
            memories=buckets[ContextType.MEMORY],
            resources=buckets[ContextType.RESOURCE],
            skills=buckets[ContextType.SKILL],
            **extra,
        )

    async def _retrieve_items(
        self,
        *,
        fs: VikingFS,
        query: str,
        image_url: str | list[str] | None,
        ctx: RequestContext,
        target_directories: List[str],
        limit: int,
        score_threshold: Optional[float],
        filter: Optional[Dict],
        level: Optional[List[int]],
        search_type: SearchType,
        args: Optional[Dict[str, Any]],
        reader_directories: ReaderDirectories | None = None,
        embed: Any = None,
    ) -> FindResult:
        """Ask the storage engine for ordered Item groups, then assemble FindResult."""
        storage = fs._get_vector_store()
        if not storage:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")
        await storage.require_item_support(ctx)
        for target_dir in target_directories:
            await fs._ensure_retrieval_scope(target_dir, ctx)

        query_vector, sparse_query_vector = None, None
        if search_type != "keywords":
            embedder = fs._get_embedder(ctx)
            if embedder is None:
                raise FailedPreconditionError("Item semantic search requires an embedder")
            embedded = await (embed or embed_compat)(
                embedder,
                build_multimodal_embedding_input(query, image_url) if image_url else query,
                is_query=True,
            )
            if not embedded.dense_vector:
                raise FailedPreconditionError("Item semantic search requires a dense query vector")
            query_vector = embedded.dense_vector
            sparse_query_vector = embedded.sparse_vector or None

        groups = await storage.search_items_in_tenant(
            ctx,
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            target_directories=reader_directories or target_directories,
            extra_filter=filter,
            level=level,
            limit=limit,
            aggregation=(args or {}).get("aggregation", "max"),
            score_threshold=score_threshold,
            keywords_query=query if search_type == "keywords" else None,
            keywords_args={k: v for k, v in (args or {}).items() if k != "aggregation"} or None,
        )
        if not groups:
            return FindResult(memories=[], resources=[], skills=[])

        root_uris = [g["item_uri"] for g in groups]
        access = await fs._can_access_many(root_uris, ctx) if ctx.data_access is not None else None
        buckets: dict[ContextType, list[MatchedContext]] = {
            ContextType.MEMORY: [],
            ContextType.RESOURCE: [],
            ContextType.SKILL: [],
        }
        for group in groups:
            root_uri = group["item_uri"]
            if access is not None and not access.get(root_uri, False):
                continue
            context_type = ContextType(context_type_for_uri(root_uri))
            buckets[context_type].append(
                MatchedContext(
                    uri=root_uri,
                    context_type=context_type,
                    level=ContextLevel.ABSTRACT,
                    score=group["item_score"],
                    match_reason="",
                    item_uuid=group["item_id"],
                    item_attrs=group["item_attrs"],
                )
            )
        result = FindResult(
            memories=buckets[ContextType.MEMORY],
            resources=buckets[ContextType.RESOURCE],
            skills=buckets[ContextType.SKILL],
        )
        get_current_telemetry().set("vector.returned", result.total)
        return result

    async def _find_by_filter(
        self,
        filter: Optional[Dict],
        ctx: Any,
        target_directories: Any,
        limit: int,
        level: Optional[List[int]] = None,
        reader_directories: ReaderDirectories | None = None,
    ) -> FindResult:
        """Resolve a query-less find purely from the metadata filter."""
        from openviking.storage.vikingdb_manager import VikingDBManagerProxy

        fs = self._ensure_initialized()
        telemetry = get_current_telemetry()
        store = fs._get_vector_store()
        if not store:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")

        await fs._ensure_retrieval_scope(target_directories, ctx)

        proxy = VikingDBManagerProxy(store, ctx)
        records = await proxy.filter_in_tenant(
            target_directories=reader_directories or list(target_directories or []),
            extra_filter=filter,
            level=level,
            limit=limit,
        )
        matched = [m for r in records if (m := build_matched_context_from_record(r)) is not None]
        find_result = self._contexts_to_find_result(fs, matched, ctx, dedupe=True)
        telemetry.set("vector.returned", find_result.total)
        return find_result

    async def _find_with_vector(
        self,
        query: str,
        *,
        fs: VikingFS,
        storage: Any,
        real_ctx: RequestContext,
        retrieval_targets: Any,
        limit: int = 10,
        score_threshold: Optional[float] = None,
        filter: Optional[Dict] = None,
        level: Optional[List[int]] = None,
        image_query: bool = False,
        events_time_decay_protection: Optional[str] = None,
        search_type: SearchType = "semantic",
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        reader_directories: ReaderDirectories | None = None,
    ) -> FindResult:
        """Execute a quick retrieval using precomputed vectors (or keywords) without embedding."""
        from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever, RetrieverMode

        request_now = (
            datetime.now(timezone.utc) if events_time_decay_protection is not None else None
        )
        retriever = HierarchicalRetriever(storage=storage, rerank_config=fs.rerank_config)
        typed_query = TypedQuery(
            query=query,
            context_type=None,
            intent="",
            target_directories=retrieval_targets.target_directories,
            image_query=image_query,
        )
        result = await retriever.retrieve(
            typed_query,
            ctx=real_ctx,
            limit=limit,
            mode=RetrieverMode.QUICK,
            score_threshold=score_threshold,
            has_explicit_target=bool(retrieval_targets.first_explicit_directory),
            scope_dsl=filter,
            level=level,
            events_time_decay_protection=events_time_decay_protection,
            request_now=request_now,
            search_type=search_type,
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            reader_directories=reader_directories,
        )
        find_result = self._contexts_to_find_result(fs, result.matched_contexts, real_ctx)
        get_current_telemetry().set("vector.returned", find_result.total)
        return find_result

    @_search_retry_scope
    @operation(retrieve)
    async def search(
        self,
        query: str,
        ctx: RequestContext,
        target_uri: Union[str, List[str]] = "",
        session: Optional["Session"] = None,
        limit: int = 10,
        score_threshold: Optional[float] = None,
        filter: Optional[Dict] = None,
        level: Optional[List[int]] = None,
        image_url: str | list[str] | None = None,
        events_time_decay_protection: Optional[str] = None,
        search_type: SearchType = "semantic",
        context_types: Optional[List[ContextType]] = None,
        args: Optional[Dict[str, Any]] = None,
        search_as_item: bool = False,
        reader_directories: ReaderDirectories | None = None,
        embed: Any = None,
        execute: Any = None,
        read_abstract: Any = None,
    ) -> Any:
        """Search with session context.

        Only a view plan passes ``execute``, after authorizing every source. It receives the
        rewritten queries and runs them on those sources, so the checks of the visible target
        are skipped here. ``read_abstract`` then describes that target to the query planner.
        """
        args = self._validate_options(
            query=query,
            search_type=search_type,
            image_url=image_url,
            # A view already checked the limit of the request, before raising it to rerank.
            limit=0 if execute or reader_directories else limit,
            args=args,
            search_as_item=search_as_item,
            events_time_decay_protection=events_time_decay_protection,
        )
        resolved_image_url = await self._resolve_image_url(image_url, ctx)
        _validate_query(query, resolved_image_url)
        if execute is None:
            _reject_system_targets(target_uri)
        if events_time_decay_protection is not None:
            parse_duration_ms(
                events_time_decay_protection, parameter_name="events_time_decay_protection"
            )
        request_now = (
            datetime.now(timezone.utc) if events_time_decay_protection is not None else None
        )
        if execute is None and search_type == "keywords" and not search_as_item:
            await self.ensure_keywords_search_supported(ctx)
        fs = self._ensure_initialized()
        from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
        from openviking.retrieve.intent_analyzer import IntentAnalyzer

        session_info = None
        if (
            not search_as_item
            and session is not None
            and self.is_intent_enabled()
            and not resolved_image_url
        ):
            session_info = await session.get_context_for_search(query)

        telemetry = get_current_telemetry()
        if execute is None:
            real_ctx, retrieval_targets = self._prepare_targets(fs, ctx, target_uri)
        else:
            real_ctx, retrieval_targets = ctx, resolve_retrieval_targets(target_uri, ctx)
        if search_as_item:
            return await self._retrieve_items(
                fs=fs,
                query=query,
                ctx=real_ctx,
                image_url=resolved_image_url,
                target_directories=retrieval_targets.target_directories,
                limit=limit,
                score_threshold=score_threshold,
                filter=filter,
                level=level,
                search_type=search_type,
                args=args,
                reader_directories=reader_directories,
                embed=embed,
            )

        primary_target_uri = retrieval_targets.first_explicit_directory
        session_summary = (
            str(session_info.get("latest_archive_overview") or "") if session_info else ""
        )
        current_messages = session_info.get("current_messages") if session_info else None
        query_plan: Optional[QueryPlan] = None
        if execute is None:
            await fs._ensure_retrieval_scope(retrieval_targets.target_directories, real_ctx)

        retrieval_config = fs.retrieval_config or RetrievalConfig()
        typed_queries = [
            TypedQuery(
                query=query,
                context_type=None,
                intent="",
                priority=1,
                target_directories=retrieval_targets.target_directories,
                embedding_input=(
                    build_multimodal_embedding_input(query, resolved_image_url)
                    if resolved_image_url
                    else None
                ),
                image_query=bool(resolved_image_url),
            )
        ]

        if (
            not resolved_image_url
            and retrieval_config.enable_intent
            and (session_summary or current_messages)
        ):
            target_abstract = ""
            if primary_target_uri:
                try:
                    read = read_abstract or fs.abstract
                    with telemetry.measure("search.target_abstract"):
                        target_abstract = await read(primary_target_uri, ctx=real_ctx)
                except Exception:
                    target_abstract = ""
            try:
                if fs._vlm_resolver is None:
                    raise RuntimeError(
                        "VikingFS requires a VLM resolver for account-owned intent analysis"
                    )
                analyzer = IntentAnalyzer(
                    max_recent_messages=5,
                    query_planner=await fs._vlm_resolver.get_query_planner(real_ctx.account_id),
                )
                with telemetry.measure("search.intent_analysis"):
                    query_plan = await asyncio.wait_for(
                        analyzer.analyze(
                            compression_summary=session_summary or "",
                            messages=current_messages or [],
                            current_message=query,
                            context_type=context_types[0]
                            if context_types and len(context_types) == 1
                            else None,
                            target_abstract=target_abstract,
                        ),
                        timeout=retrieval_config.recall_intent_timeout_s,
                    )
            except Exception as exc:
                logger.info(
                    "Intent analysis failed (%s); using original query: %s",
                    type(exc).__name__,
                    type(exc).__name__,
                )
            else:
                typed_queries = query_plan.queries
                for tq in typed_queries:
                    tq.target_directories = retrieval_targets.target_directories
                    if context_types and len(context_types) == 1:
                        tq.context_type = context_types[0]
                    elif context_types and tq.context_type not in context_types:
                        tq.context_type = None
        if execute is not None:
            return await execute(typed_queries, query_plan)
        if reader_directories and reader_directories.planned_query:
            typed_queries = [reader_directories.planned_query]
        telemetry.set("search.typed_queries_count", len(typed_queries))

        storage = fs._get_vector_store()
        embedder = fs._get_embedder(real_ctx)
        retriever = HierarchicalRetriever(
            storage=storage, rerank_config=None if reader_directories else fs.rerank_config
        )

        def _embed_key(tq: TypedQuery):
            raw = getattr(tq, "embedding_input", None) or tq.query
            return raw if isinstance(raw, str) else repr(raw)

        embeddings: Dict[Any, Any] = {}
        if search_type == "semantic" and embedder:
            unique_inputs = {
                _embed_key(tq): (getattr(tq, "embedding_input", None) or tq.query)
                for tq in typed_queries
            }
            embedded_list = await asyncio.gather(
                *(
                    (embed or embed_compat)(embedder, raw, is_query=True)
                    for raw in unique_inputs.values()
                )
            )
            embeddings = dict(zip(unique_inputs, embedded_list, strict=True))

        async def _execute(tq: TypedQuery):
            logger.debug(
                "Retrieval prepared",
                extra=safe_log_fields(
                    {"account_id": real_ctx.account_id, "user_id": real_ctx.user.user_id}
                ),
            )
            emb = embeddings.get(_embed_key(tq))
            return await retriever.retrieve(
                tq,
                ctx=real_ctx,
                limit=limit,
                score_threshold=score_threshold,
                has_explicit_target=bool(retrieval_targets.first_explicit_directory),
                scope_dsl=filter,
                level=level,
                events_time_decay_protection=events_time_decay_protection,
                request_now=request_now,
                search_type=search_type,
                keywords_args=args,
                query_vector=emb.dense_vector if emb else None,
                sparse_query_vector=emb.sparse_vector if emb else None,
                reader_directories=reader_directories,
            )

        query_results = await asyncio.gather(*[_execute(tq) for tq in typed_queries])
        find_result = self._contexts_to_find_result(
            fs,
            [hit for result in query_results for hit in result.matched_contexts],
            real_ctx,
            query_plan=query_plan,
            query_results=query_results,
        )
        telemetry.set("vector.returned", find_result.total)
        return find_result

    @_search_retry_scope
    @operation(retrieve)
    async def find(
        self,
        query: str,
        ctx: RequestContext,
        target_uri: Union[str, List[str]] = "",
        limit: int = 10,
        score_threshold: Optional[float] = None,
        filter: Optional[Dict] = None,
        level: Optional[List[int]] = None,
        image_url: str | list[str] | None = None,
        events_time_decay_protection: Optional[str] = None,
        search_type: SearchType = "semantic",
        search_as_item: bool = False,
        args: Optional[Dict[str, Any]] = None,
        reader_directories: ReaderDirectories | None = None,
        embed: Any = None,
    ) -> Any:
        """Search without session context."""
        args = self._validate_options(
            query=query,
            search_type=search_type,
            image_url=image_url,
            limit=limit,
            args=args,
            search_as_item=search_as_item,
            events_time_decay_protection=events_time_decay_protection,
        )
        resolved_image_url = await self._resolve_image_url(image_url, ctx)
        _validate_query(query, resolved_image_url, filter)
        _reject_system_targets(target_uri)
        filter_only = is_filter_only_query(query, resolved_image_url)
        if events_time_decay_protection is not None:
            if filter_only:
                raise InvalidArgumentError(
                    "events_time_decay_protection requires a semantic query or image"
                )
            parse_duration_ms(
                events_time_decay_protection, parameter_name="events_time_decay_protection"
            )

        fs = self._ensure_initialized()
        real_ctx, retrieval_targets = self._prepare_targets(fs, ctx, target_uri)
        if search_as_item:
            return await self._retrieve_items(
                fs=fs,
                query=query,
                image_url=resolved_image_url,
                ctx=real_ctx,
                target_directories=retrieval_targets.target_directories,
                limit=limit,
                score_threshold=score_threshold,
                filter=filter,
                level=level,
                search_type=search_type,
                args=args,
                reader_directories=reader_directories,
                embed=embed,
            )
        if filter_only:
            return await self._find_by_filter(
                filter=filter,
                ctx=real_ctx,
                target_directories=retrieval_targets.target_directories,
                limit=limit,
                level=level,
                reader_directories=reader_directories,
            )

        await fs._ensure_retrieval_scope(retrieval_targets.target_directories, real_ctx)
        storage = fs._get_vector_store()
        if not storage:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")

        query_vector, sparse_query_vector = None, None
        if search_type == "semantic":
            embedder = fs._get_embedder(real_ctx)
            if not embedder:
                raise RuntimeError("Embedder not configured.")
            content = (
                build_multimodal_embedding_input(query, resolved_image_url)
                if resolved_image_url
                else query
            )
            embedded = await (embed or embed_compat)(embedder, content, is_query=True)
            query_vector, sparse_query_vector = embedded.dense_vector, embedded.sparse_vector

        return await self._find_with_vector(
            query,
            fs=fs,
            storage=storage,
            real_ctx=real_ctx,
            retrieval_targets=retrieval_targets,
            limit=limit,
            score_threshold=score_threshold,
            filter=filter,
            level=level,
            image_query=bool(resolved_image_url),
            events_time_decay_protection=events_time_decay_protection,
            search_type=search_type,
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            reader_directories=reader_directories,
        )

    @_search_retry_scope
    async def find_scopes(
        self,
        query: str,
        ctx: RequestContext,
        scopes: Sequence[Mapping[str, Any]],
        *,
        image_url: str | list[str] | None = None,
        search_type: SearchType = "semantic",
    ) -> List[Any]:
        """Run scoped finds for context assembly, embedding once per query."""
        resolved_image = await self._resolve_image_url(image_url, ctx)
        for s in scopes:
            is_skill = s.get("kind") == "find_skills"
            _validate_query(
                query,
                None if is_skill else resolved_image,
                None if is_skill else s.get("filter"),
            )
            _reject_system_targets(s.get("target_uri", ""))
        fs = self._ensure_initialized()
        filter_only = is_filter_only_query(query, resolved_image)

        find_emb = skill_emb = EmbedResult()
        if search_type == "semantic" and not filter_only:
            embedder = fs._get_embedder(ctx)
            if not embedder:
                raise RuntimeError("Embedder not configured.")
            has_find = any(s.get("kind") != "find_skills" for s in scopes)
            has_skill = any(s.get("kind") == "find_skills" for s in scopes)
            if has_find:
                content = (
                    build_multimodal_embedding_input(query, resolved_image)
                    if resolved_image
                    else query
                )
                find_emb = await embed_compat(embedder, content, is_query=True)
            if has_skill and has_find and not resolved_image:
                skill_emb = find_emb
            elif has_skill:
                with bind_dashboard_token_source_type("skill_search"):
                    skill_emb = await embed_compat(embedder, query, is_query=True)

        storage = fs._get_vector_store()
        if not storage:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")

        async def _run(s: Mapping[str, Any]) -> Any:
            scope_ctx = s.get("ctx", ctx)
            target_uri = s.get("target_uri", "")
            if s.get("kind") == "find_skills":
                targets = resolve_retrieval_targets(target_uri, scope_ctx).target_directories
                await fs._ensure_retrieval_scope(targets, scope_ctx)
                return await self._retrieve_skills_with_vector(
                    query=query,
                    fs=fs,
                    storage=storage,
                    ctx=scope_ctx,
                    targets=targets,
                    query_vector=skill_emb.dense_vector,
                    sparse_query_vector=skill_emb.sparse_vector,
                    limit=s.get("limit", 10),
                    score_threshold=s.get("score_threshold"),
                    level=s.get("level"),
                    filter=s.get("filter"),
                    search_type=search_type,
                )
            if filter_only:
                kw = {"ctx": scope_ctx, **{k: v for k, v in s.items() if k not in ("kind", "ctx")}}
                return await self.find(query=query, search_type=search_type, **kw)
            real_ctx, retrieval_targets = self._prepare_targets(fs, scope_ctx, target_uri)
            await fs._ensure_retrieval_scope(retrieval_targets.target_directories, real_ctx)
            return await self._find_with_vector(
                query,
                fs=fs,
                storage=storage,
                real_ctx=real_ctx,
                retrieval_targets=retrieval_targets,
                image_query=bool(resolved_image),
                search_type=search_type,
                query_vector=find_emb.dense_vector,
                sparse_query_vector=find_emb.sparse_vector,
                limit=s.get("limit", 10),
                score_threshold=s.get("score_threshold"),
                filter=s.get("filter"),
                level=s.get("level"),
                events_time_decay_protection=s.get("events_time_decay_protection"),
            )

        return list(await asyncio.gather(*(_run(s) for s in scopes), return_exceptions=True))

    async def find_skills(
        self,
        query: str,
        ctx: RequestContext,
        target_uri: Union[str, List[str]],
        limit: int = 10,
        score_threshold: Optional[float] = None,
        level: Optional[List[int]] = None,
        filter: Optional[Dict] = None,
        search_type: SearchType = "semantic",
    ) -> Any:
        """Find distinct packages; general find/search stay item-based."""
        _validate_query(query)
        _reject_system_targets(target_uri)
        fs = self._ensure_initialized()
        embed = embed_compat
        if ctx.view is not None:
            embed = ctx.view.embed
            roots = [target_uri] if isinstance(target_uri, str) else target_uri
            target_uri = [uri for root in roots for uri in ctx.visible_entries(root)]
            if not target_uri:
                return FindResult(memories=[], resources=[], skills=[])
            ctx = without_view(ctx)
        targets = resolve_retrieval_targets(target_uri, ctx).target_directories
        await fs._ensure_retrieval_scope(targets, ctx)
        storage = fs._get_vector_store()
        if not storage:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")
        query_vector, sparse_vector = None, None
        if search_type == "semantic":
            embedder = fs._get_embedder(ctx)
            if not embedder:
                raise RuntimeError("Embedder not configured.")
            with bind_dashboard_token_source_type("skill_search"):
                embedded = await embed(embedder, query, is_query=True)
            query_vector, sparse_vector = embedded.dense_vector, embedded.sparse_vector
        return await self._retrieve_skills_with_vector(
            query=query,
            fs=fs,
            storage=storage,
            ctx=ctx,
            targets=targets,
            query_vector=query_vector,
            sparse_query_vector=sparse_vector,
            limit=limit,
            score_threshold=score_threshold,
            level=level,
            filter=filter,
            search_type=search_type,
        )

    async def _retrieve_skills_with_vector(
        self,
        query: str,
        *,
        fs: VikingFS,
        storage: Any,
        ctx: RequestContext,
        targets: List[str],
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        limit: int = 10,
        score_threshold: Optional[float] = None,
        level: Optional[List[int]] = None,
        filter: Optional[Dict] = None,
        search_type: SearchType = "semantic",
    ) -> Any:
        """Vector-only skill package search (or keywords) without calling the embedder."""
        from openviking.retrieve.skill_package_retriever import SkillPackageRetriever

        retriever = SkillPackageRetriever(storage=storage)
        result = await retriever.retrieve_skills(
            TypedQuery(query, ContextType.SKILL, "", target_directories=targets),
            ctx,
            skill_resolver=SkillResultResolver(fs, ctx),
            limit=limit,
            score_threshold=score_threshold,
            level=level,
            scope_dsl=filter,
            search_type=search_type,
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
        )
        return FindResult(memories=[], resources=[], skills=result.matched_contexts)
