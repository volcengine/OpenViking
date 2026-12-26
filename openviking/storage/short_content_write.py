# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""普通文本覆盖：在文件锁外计算，只在复核正文和发布时持锁。"""

from __future__ import annotations

import hashlib
import json
from time import monotonic

from openviking.config.generation import get_output_language_override
from openviking.core.index_metadata import deserialize_index_metadata, merge_index_metadata
from openviking.metrics.datasources.resource import ResourceIngestionEventDataSource
from openviking.parse.parsers.media.utils import get_media_type
from openviking.parse.parsers.upload_utils import is_text_file
from openviking.prompts import get_manager
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.storage.index_action import IndexAction
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.queuefs.semantic_ops.directory_refresh import enqueue_directory_refresh
from openviking.storage.vector_ids import vector_record_id
from openviking.utils.content_hash import content_md5
from openviking.utils.embedding_utils import vectorize_file
from openviking.utils.ingest_options import IngestOptions
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils.config import get_openviking_config


def observe_hold(stage, started, ctx):
    ResourceIngestionEventDataSource.record_stage(
        stage=stage,
        status="released",
        duration_seconds=monotonic() - started,
        account_id=ctx.account_id,
    )


def eligible(uri, context_type, mode, content, options, resolve_conflicts):
    return (
        context_type == "resource"
        and mode == "replace"
        and not resolve_conflicts
        and (options is None or options == IngestOptions())
        and get_openviking_config().semantic.short_lock_content_replace
        and is_text_file(uri)
        and get_media_type(uri, None, content=content) not in {"image", "audio", "video"}
    )


def supported_plan(plan, uri, final_bytes):
    return get_media_type(uri, None, content=final_bytes) not in {
        "image",
        "audio",
        "video",
    } and all(
        a.action in {IndexAction.MERGE, IndexAction.UPSERT} and a.level == 2
        for a in plan.direct_index_actions
    )


def _digest(*values):
    return hashlib.sha256(
        json.dumps(values, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


async def _profiles(fs, index, ctx, semantic):
    settings = await fs._vector_config_resolver.resolve(ctx.account_id)
    embedding = _digest(
        "file-vector-v1", settings.embedding_profile, settings.embedding.model_dump(mode="json")
    )
    if not semantic:
        return "", embedding
    config = get_openviking_config()
    vlm = await index._vlm_resolver.effective_vlm_config(ctx.account_id)
    language = await get_output_language_override(
        index._runtime_config_manager, ctx.account_id, cluster_config=config
    )
    templates = [
        get_manager().load_template("semantic." + name).model_dump(mode="json")
        for name in ("file_summary", "document_summary", "code_summary", "live_context_summary")
    ]
    return _digest(
        "file-summary-v1",
        vlm.model_dump(mode="json"),
        language,
        templates,
        config.semantic.max_file_content_chars,
        config.semantic.max_skeleton_chars,
    ), embedding


async def _read(fs, uri, ctx):
    try:
        return await fs.read_file_bytes(uri, ctx=ctx)
    except (NotFoundError, FileNotFoundError):
        return None


async def refresh_text(fs, db, index, uri, ctx, refresh, body=None):
    """同步和异步共用；body 只在本次执行内持有，不写入持久化任务。"""
    statuses = {"semantic_status": "skipped", "vector_status": "skipped"}
    md5 = refresh["md5"]
    semantic = refresh["processing_mode"] == "semantic_and_vectors"
    if body is None:
        body = await _read(fs, uri, ctx)
    if body is None or content_md5(body) != md5:
        return statuses
    parent, name = uri.rsplit("/", 1)
    rid = vector_record_id(ctx.account_id, uri, 2)
    manager = index._runtime_config_manager

    async def publication():
        return await manager.resolve_account(
            ctx.account_id, lambda view: (view.account, view.cluster)
        )

    # 保留引用以识别一次计算期间配置切走又切回的情况。
    config_pair = await publication()
    profiles = await _profiles(fs, index, ctx, semantic)
    summary_key = _digest(uri, ctx.user.user_id, md5, profiles[0]) if semantic else ""

    async def current():
        records = await db.get_strict([rid], ctx=ctx)
        if records and (
            records[0].get("uri") != uri or records[0].get("account_id") != ctx.account_id
        ):
            raise ValueError("文件索引记录归属不匹配")
        return records[0] if records else {}

    original = await current()
    old_summary = original.get("abstract") or ""
    summary = old_summary
    saved = deserialize_index_metadata(original.get("description")).get("content_write") or {}
    reuse_summary = (
        original.get("md5") == md5
        and bool(summary)
        and saved.get("semantic") == _digest(summary_key, summary)
    )
    if body.strip() and semantic and not reuse_summary:
        breaker = index._account_breaker(ctx.account_id)
        breaker.check()
        try:
            summary = (await index._generate_single_file_summary(uri, ctx=ctx, file_content=body))[
                "summary"
            ]
        except Exception as exc:
            from openviking.models.model_error import model_error_kind

            if model_error_kind(exc) is not None:
                breaker.record_failure(exc)
            raise
        breaker.record_success()

    changed = False
    computed_vector = False

    async def publish(data, embedding_key):
        nonlocal changed
        # TODO(content-write-lock): 向量库 upsert 目前仍在文件 exact 锁内执行；正常路径约几毫秒，
        # 暂保留以保证版本复核与索引写回串行一致。若后续观测到慢写库导致前台 409，
        # 再改为按文件串行化索引写回、在锁外执行 upsert，并在写回前后复核正文版本与配置指纹。
        guard = PathLockGuard(fs._async_agfs)
        started = None
        try:
            await guard.acquire(
                lambda: fs._async_agfs.pathlock_acquire_exact(
                    fs._uri_to_path(uri, ctx=ctx), timeout_secs=1.0
                )
            )
            started = monotonic()
            raw = await _read(fs, uri, ctx)
            if raw != body or await _profiles(fs, index, ctx, semantic) != profiles:
                return {}
            if any(a is not b for a, b in zip(config_pair, await publication(), strict=True)):
                raise RuntimeError("计算期间配置已重新发布，请重试文件索引")
            latest = await current()
            if data is None:
                if raw.strip():
                    raise RuntimeError("非空正文不能因向量化失败而删除索引")
                if latest:
                    await db.strict_delete([rid], ctx=ctx)
                    changed = True
            else:
                if not (data.get("vector") or data.get("sparse_vector")):
                    raise RuntimeError("模型未返回有效向量")
                if not semantic and (latest.get("abstract") or "") != old_summary:
                    # 向量输入可能来自摘要，不能发布旧摘要产生的向量。
                    return {}
                abstract = data.get("abstract") or ""
                stamps = {
                    "embedding": embedding_key,
                    "semantic": _digest(summary_key, abstract) if semantic and abstract else "",
                }
                if not semantic and latest.get("md5") == md5:
                    stamps["semantic"] = (
                        deserialize_index_metadata(latest.get("description")).get("content_write")
                        or {}
                    ).get("semantic", "")
                description = merge_index_metadata(
                    latest.get("description"),
                    json.dumps({"content_write": stamps, "file_info": {"size": len(raw)}}),
                )
                if latest:
                    record = dict(latest)
                    for field in ("vector", "sparse_vector"):
                        record.pop(field, None)
                    record.update(
                        {
                            k: data[k]
                            for k in ("abstract", "vector", "sparse_vector", "updated_at")
                            if k in data
                        }
                    )
                else:
                    record = {k: v for k, v in data.items() if not k.startswith("_")}
                record.update(id=rid, md5=md5, description=description)
                if await db.account_uses_content_field(ctx.account_id):
                    record["content"] = data["_materialized_content"]
                if not await db.upsert(record, ctx=ctx):
                    raise RuntimeError("文件向量写入未返回记录 ID")
                changed = True
            return {}
        finally:
            await guard.close()
            if started is not None:
                observe_hold("content_write_index_lock", started, ctx)

    async def submit(msg):
        nonlocal computed_vector
        key = _digest(md5, profiles[1], msg.message)
        if (
            saved.get("embedding") == key
            and original.get("md5") == md5
            and (original.get("vector") or original.get("sparse_vector"))
        ):
            if semantic and not reuse_summary:
                # 摘要重新生成，但实际向量输入未变，只更新派生字段。
                data = dict(msg.context_data)
                data.update(
                    {k: original[k] for k in ("vector", "sparse_vector") if original.get(k)}
                )
                await run_to_completion(lambda: publish(data, key))
            return True
        computed_vector = True
        await index.inline_embedding_writer(
            msg, publish=lambda data: run_to_completion(lambda: publish(data, key))
        )
        return True

    if not body.strip():
        await run_to_completion(lambda: publish(None, None))
    else:
        success = await vectorize_file(
            uri,
            {"name": name, "summary": summary},
            parent,
            ctx=ctx,
            file_content=body,
            file_md5=md5,
            action="upsert",
            materialize_content=True,
            write_embedding=submit,
            viking_fs=fs,
        )
        if not success:
            raise RuntimeError("未能从已验证的正文生成文件索引")
    if changed:
        statuses["vector_status"] = "complete" if computed_vector or not body.strip() else "skipped"
        if semantic:
            statuses["semantic_status"] = "skipped" if reuse_summary else "complete"
            await enqueue_directory_refresh(parent, 1, ctx=ctx)
    return statuses
