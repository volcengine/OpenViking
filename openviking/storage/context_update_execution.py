# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Execute a single-file :class:`ContextUpdatePlan` outside the parser pipeline.

``add_resources`` already builds and executes a :class:`ContextUpdatePlan`
inside :class:`ResourceProcessor`. Content write does not have parsed artifact
files or the directory-level vector sources that executor consumes, so this
module adapts the same plan contract to an inline file body. Keeping this
adapter separate avoids making the resource-ingest executor depend on
single-file write state.

The helper deliberately does not own the resource lock or the request wait
tracker: those lifecycles differ per caller (write releases the lock between
enqueue and wait; ingest hands the lock off to the queue). Callers keep that
control and only ask this module to perform the plan's own work.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING, Any, Optional

from openviking.core.context import ContextLevel
from openviking.core.namespace import context_type_for_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.identity import RequestContext
from openviking.storage.abstract_overview import AbstractOverviewWriteResult
from openviking.storage.acl import AclUpdate
from openviking.storage.context_update_plan import (
    ContextUpdatePlan,
    FileRefreshIntent,
    execute_content_tree_actions,
)
from openviking.storage.index_action import FieldPatch, IndexAction
from openviking.storage.queuefs.semantic_ops.directory_refresh import directory_refresh_action
from openviking.storage.queuefs.semantic_ops.freshness_policy import FreshnessAction
from openviking.utils.ingest_options import IngestOptions
from openviking.utils.log_correlation import log_correlation
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils import VikingURI, get_logger

if TYPE_CHECKING:
    from openviking.utils.embedding_utils import EmbeddingWriter

logger = get_logger(__name__)


@dataclass(frozen=True)
class PlanWork:
    """Which downstream work a plan actually requested.

    The caller finalizes ``semantic_status`` / ``vector_status`` after it waits,
    because only the caller knows the queue status once its lock is released.
    """

    semantic_requested: bool = False
    vector_requested: bool = False


async def enqueue_direct_index_actions(
    actions: Any,
    *,
    ctx: RequestContext,
    acl_update: AclUpdate | None = None,
    write_embedding: EmbeddingWriter | None = None,
) -> bool:
    """Apply plan-level index mutations through the supplied writer or background queue.

    This is the inline-file counterpart of ``ResourceProcessor``'s richer
    artifact executor. Deletes are coalesced into one message, file L2 upserts
    reuse :func:`vectorize_file`, and scalar-only mutations enqueue an
    ``update_fields`` message. Returns whether any embedding work was enqueued.
    """
    if not actions:
        return False

    from openviking.storage.queuefs import get_queue_manager
    from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
    from openviking.telemetry import get_current_telemetry
    from openviking.utils.embedding_utils import _enqueue_embedding_message

    submit: EmbeddingWriter
    if write_embedding is None:
        manager = get_queue_manager()
        queue = manager.get_queue(manager.EMBEDDING, allow_create=True)

        submit = partial(_enqueue_embedding_message, queue)
    else:
        submit = write_embedding
    telemetry_id = get_current_telemetry().telemetry_id
    action_counts = Counter(action.action.value for action in actions)
    enqueued_any = False

    delete_ids = [action.record_id for action in actions if action.action == IndexAction.DELETE]
    if delete_ids:
        message = EmbeddingMsg.for_delete(
            record_ids=delete_ids,
            context_data={
                "uri": actions[0].uri,
                "account_id": ctx.account_id,
                "owner_user_id": ctx.user.user_id,
            },
            telemetry_id=telemetry_id,
        )
        enqueued_any = await submit(message) or enqueued_any
    for action in actions:
        if action.action in {IndexAction.UPSERT, IndexAction.MERGE}:
            if action.level != int(ContextLevel.DETAIL):
                raise ValueError("Direct index upsert only supports file detail records")
            vector_enqueued = await vectorize_resource_file(
                action.uri,
                ctx=ctx,
                acl_update=acl_update,
                file_md5=action.md5,
                scalar_override={
                    **dict(action.upsert_fields),
                    "_record_id": action.record_id,
                },
                summary=action.summary,
                action=action.action.value,
                field_patch=action.field_patch,
                write_embedding=write_embedding,
            )
            if vector_enqueued:
                enqueued_any = True
            else:
                # An empty/unsupported replacement cannot produce a new
                # embedding. Delete the planned record ID so an older vector
                # cannot keep representing content that is no longer present.
                delete_message = EmbeddingMsg.for_delete(
                    record_ids=[action.record_id],
                    context_data={
                        "uri": action.uri,
                        "account_id": ctx.account_id,
                        "owner_user_id": ctx.user.user_id,
                    },
                    telemetry_id=telemetry_id,
                )
                enqueued_any = await submit(delete_message) or enqueued_any
            continue
        if action.action != IndexAction.UPDATE_FIELDS:
            continue
        assert action.field_patch is not None
        message = EmbeddingMsg.for_update_fields(
            record_id=action.record_id,
            field_patch=action.field_patch,
            context_data={
                "uri": action.uri,
                "level": action.level,
                "account_id": ctx.account_id,
                "owner_user_id": ctx.user.user_id,
            },
            telemetry_id=telemetry_id,
        )
        enqueued_any = await submit(message) or enqueued_any
    logger.debug(
        "%s root=%s action_counts=%s action_count=%d",
        log_correlation(),
        safe_uri_for_log(str(actions[0].uri if actions else "")),
        dict(action_counts),
        len(actions),
    )
    return enqueued_any


async def vectorize_resource_file(
    file_uri: str,
    *,
    ctx: RequestContext,
    acl_update: AclUpdate | None = None,
    file_md5: str | None = None,
    scalar_override: Optional[dict[str, Any]] = None,
    field_patch: FieldPatch | None = None,
    summary: str = "",
    action: str = "merge",
    write_embedding: EmbeddingWriter | None = None,
) -> bool:
    """Enqueue a single file's L2 vector using the standard file text policy.

    In ``vectors_only`` mode no semantic node regenerates a summary, but the RNFV
    V snapshot already carries the existing L2 ``abstract`` (it is projected into
    the inventory and travels through the direct index action's scalar fields).
    Seed ``summary_dict`` with that abstract so ``vectorize_file`` can honor the
    configured ``text_source``: ``summary_first`` embeds the existing abstract
    when present, ``content_only`` still embeds the file body. When no abstract is
    available (new file / empty record) the summary stays empty and the body is
    used regardless of ``text_source``.
    """
    from openviking.utils.embedding_utils import vectorize_file

    parent = VikingURI(file_uri).parent
    if parent is None:
        return False
    name = file_uri.rsplit("/", 1)[-1]
    existing_abstract = str(summary or (scalar_override or {}).get("abstract") or "")
    return await vectorize_file(
        file_path=file_uri,
        summary_dict={"name": name, "summary": existing_abstract},
        parent_uri=parent.uri,
        context_type=context_type_for_uri(file_uri),
        ctx=ctx,
        # Direct actions carry planner-resolved tag fields in
        # ``scalar_override`` / ``field_patch``. Forward only ACL intent here so
        # the first asynchronous upsert can materialize it without applying tag
        # modes a second time.
        ingest_options=IngestOptions(acl_update=acl_update),
        file_md5=file_md5,
        scalar_override=scalar_override,
        field_patch=field_patch,
        action=action,
        write_embedding=write_embedding,
    )


async def commit_and_enqueue_plan(
    plan: ContextUpdatePlan,
    *,
    ctx: RequestContext,
    semantic_lock_handoff: dict[str, Any] | None = None,
    inline_store: Any = None,
    inline_ref: Any = None,
    target: Any = None,
    ingest_options: IngestOptions | None = None,
    file_created: bool = False,
    generation_trigger: str = "content_write",
    summarizer: Any = None,
) -> PlanWork:
    """Commit content synchronously, then enqueue index + file-refresh work.

    Content-tree actions run under the caller's lease before any queue handoff.
    Direct index actions and the flat-file ``file_refresh`` are enqueued next.
    The caller owns the lock lifecycle and the request wait tracker (register
    before calling, wait/finalize after); this helper only performs the plan's
    own work and reports which downstream work it requested.

    """
    if plan.content_tree_actions:
        if target is None:
            raise ValueError("content-tree actions require a resource target")
        await execute_content_tree_actions(
            plan.content_tree_actions,
            store=inline_store,
            artifact_ref=inline_ref,
            target=target,
        )

    vector_requested = False
    if plan.direct_index_actions:
        options = IngestOptions.from_value(ingest_options)
        vector_requested = await enqueue_direct_index_actions(
            plan.direct_index_actions,
            ctx=ctx,
            acl_update=options.acl_update,
        )

    semantic_requested = False
    if plan.file_refresh is not None:
        if summarizer is None:
            from openviking.utils.summarizer import Summarizer

            summarizer = Summarizer(vlm_processor=None)
        refresh_result = await summarizer.refresh_file_parent(
            file_uri=plan.file_refresh.file_uri,
            ctx=ctx,
            lock_handoff=semantic_lock_handoff,
            ingest_options=IngestOptions.from_value(ingest_options),
            created=file_created,
            file_md5=plan.file_refresh.md5,
            file_abstract="",
            file_vector_action="upsert" if file_created else "",
            generation_trigger=generation_trigger,
        )
        semantic_requested = refresh_result.get("enqueued_count", 0) > 0
        vector_requested = True

    return PlanWork(
        semantic_requested=semantic_requested,
        vector_requested=vector_requested,
    )


__all__ = [
    "PlanWork",
    "commit_and_enqueue_plan",
    "enqueue_direct_index_actions",
    "vectorize_resource_file",
]


class InlineContentIndex:
    def __init__(self, vector_store, embedding_provider, vlm_resolver, runtime_config_manager):
        from openviking.storage.collection_schemas import TextEmbeddingHandler
        from openviking.storage.queuefs.semantic_processor import SemanticProcessor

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
        from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor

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
