# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Execute the index work of one synchronous content write in the request."""

from openviking.core.namespace import context_type_for_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.identity import RequestContext
from openviking.storage.abstract_overview import AbstractOverviewWriteResult
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.context_update_plan import FileRefreshIntent
from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor
from openviking.storage.queuefs.semantic_ops.directory_refresh import directory_refresh_action
from openviking.storage.queuefs.semantic_ops.freshness_policy import FreshnessAction
from openviking.storage.queuefs.semantic_processor import SemanticProcessor
from openviking.utils.ingest_options import IngestOptions
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


class InlineContentIndex:
    def __init__(self, vector_store, embedding_provider, vlm_resolver, runtime_config_manager):
        self.write_embedding = TextEmbeddingHandler(
            vector_store, embedding_provider
        ).write_embedding
        self.semantic = SemanticProcessor(
            vlm_resolver=vlm_resolver,
            runtime_config_manager=runtime_config_manager,
            write_embedding=self.write_embedding,
        )

    async def _run(
        self, directory: str, ctx: RequestContext, **options
    ) -> AbstractOverviewWriteResult:
        executor = SemanticTreeExecutor(
            processor=self.semantic,
            context_type=context_type_for_uri(directory),
            max_concurrent_llm=1,
            ctx=ctx,
            recursive=False,
            incremental_update=True,
            inline=True,
            **options,
        )
        await executor.run(directory)
        errors = executor.get_stats().failures
        if errors:
            raise OpenVikingError(
                "Content indexing failed", code="PROCESSING_ERROR", details={"errors": errors}
            )
        return executor.root_write_result

    async def refresh_file(
        self,
        parent: str,
        refresh: FileRefreshIntent,
        *,
        created: bool,
        options: IngestOptions,
        ctx: RequestContext,
        lease: dict,
    ) -> None:
        uri = refresh.file_uri
        await self._run(
            parent,
            ctx,
            target_uri=parent,
            lock=lease,
            aggregate_directory=False,
            generation_trigger="content_write",
            changes={"added" if created else "modified": [uri]},
            file_md5s={uri: refresh.md5},
            file_vector_actions={uri: "upsert"} if created else {},
            ingest_options=options,
            file_ingest_options={uri: options},
        )

    async def refresh_directory(self, directory: str, *, ctx: RequestContext) -> str:
        """Apply the ordinary freshness threshold before regenerating each ancestor."""
        current = directory
        while current:
            try:
                action = await directory_refresh_action(current, 1, ctx=ctx)
                if action is not FreshnessAction.REFRESH_NOW:
                    if current == directory:
                        return "deferred" if action is FreshnessAction.MARK_PENDING else "skipped"
                    break
                outcome = await self._run(
                    current, ctx, target_uri=current, generation_trigger="directory_refresh"
                )
            except Exception as exc:
                logger.info(
                    "Directory refresh failed uri=%s error_type=%s",
                    safe_uri_for_log(current),
                    type(exc).__name__,
                    extra={"degraded": True},
                )
                if current == directory:
                    return "failed"
                break
            if not outcome.abstract_body_changed:
                break
            parent = self.semantic.parent_refresh_uri(current, context_type_for_uri(current))
            if parent is None:
                break
            current = parent
        return "complete"
