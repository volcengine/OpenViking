# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Search Service for OpenViking.

Provides search operations: search, find.
"""

import asyncio
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Union

from openviking.core.item_search import validate_item_search_options
from openviking.core.namespace_policy import is_file_only_namespace
from openviking.core.retrieval_targets import ScopedTargets
from openviking.core.retrieval_types import SearchType
from openviking.core.search_args import validate_search_args
from openviking.models.rerank import RerankClient
from openviking.retrieve.rerank_scoring import Reranker
from openviking.server.identity import RequestContext, without_view
from openviking.service.view.operations import operation
from openviking.service.view.retrieval import retrieve, source_images
from openviking.storage.acl import AclAction
from openviking.storage.viking_fs import VikingFS
from openviking.utils.image_search import (
    image_bytes_to_data_uri,
    is_data_image_uri,
    is_http_url,
    is_viking_uri,
)
from openviking.utils.model_retry import model_retry_scope
from openviking_cli.exceptions import InvalidArgumentError, NotInitializedError
from openviking_cli.retrieve import ContextType
from openviking_cli.utils import get_logger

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


class SearchService:
    """Search service."""

    def __init__(self, viking_fs: Optional[VikingFS] = None):
        self._viking_fs = viking_fs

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
        VikingFS.search ignores session_info and searches with the raw query.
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

    @model_retry_scope(0)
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
        scoped_targets: ScopedTargets | None = None,
    ) -> Any:
        """Search with session context."""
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
        _validate_query(query, resolved_image_url)
        _reject_system_targets(target_uri)
        if search_type == "keywords" and not search_as_item:
            await self.ensure_keywords_search_supported(ctx)
        viking_fs = self._ensure_initialized()

        session_info = None
        if (
            not search_as_item
            and session is not None
            and self.is_intent_enabled()
            and not resolved_image_url
        ):
            session_info = await session.get_context_for_search(query)

        return await viking_fs.search(
            **({"scoped_targets": scoped_targets} if scoped_targets else {}),
            query=query,
            ctx=ctx,
            target_uri=target_uri,
            session_info=session_info,
            limit=limit,
            score_threshold=score_threshold,
            filter=filter,
            level=level,
            image_url=resolved_image_url,
            events_time_decay_protection=events_time_decay_protection,
            search_type=search_type,
            context_types=context_types,
            args=args,
            search_as_item=search_as_item,
        )

    @model_retry_scope(0)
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
        scoped_targets: ScopedTargets | None = None,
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
        viking_fs = self._ensure_initialized()
        return await viking_fs.find(
            **({"scoped_targets": scoped_targets} if scoped_targets else {}),
            query=query,
            ctx=ctx,
            target_uri=target_uri,
            limit=limit,
            score_threshold=score_threshold,
            filter=filter,
            level=level,
            image_url=resolved_image_url,
            events_time_decay_protection=events_time_decay_protection,
            search_type=search_type,
            search_as_item=search_as_item,
            args=args,
        )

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
        from openviking.core.retrieval_targets import resolve_retrieval_targets
        from openviking.retrieve.skill_package_retriever import SkillPackageRetriever
        from openviking.retrieve.skill_results import SkillResultResolver
        from openviking_cli.retrieve import ContextType, FindResult, TypedQuery

        _validate_query(query)
        _reject_system_targets(target_uri)
        fs = self._ensure_initialized()
        if ctx.view is not None:
            roots = [target_uri] if isinstance(target_uri, str) else target_uri
            target_uri = [uri for root in roots for uri in ctx.visible_entries(root)]
            if not target_uri:
                return FindResult(memories=[], resources=[], skills=[])
            ctx = without_view(ctx)
        targets = resolve_retrieval_targets(target_uri, ctx).target_directories
        await fs._ensure_retrieval_scope(targets, ctx)
        storage, embedder = fs._get_vector_store(), fs._get_embedder(ctx)
        if not storage:
            raise RuntimeError("Vector store not initialized. Call OpenViking.initialize() first.")
        if search_type == "semantic" and not embedder:
            raise RuntimeError("Embedder not configured.")
        retriever = SkillPackageRetriever(storage=storage, embedder=embedder)
        result = await retriever.retrieve_skills(
            TypedQuery(query, ContextType.SKILL, "", target_directories=targets),
            ctx,
            skill_resolver=SkillResultResolver(fs, ctx),
            limit=limit,
            score_threshold=score_threshold,
            level=level,
            scope_dsl=filter,
            search_type=search_type,
        )
        return FindResult(memories=[], resources=[], skills=result.matched_contexts)
