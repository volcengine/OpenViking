"""Server-owned receipts for local recoverable training commits."""

import hashlib
import os
import re
import json

from openviking.session.archive_store import is_storage_not_found
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

RECEIPTS = "_commit_effects_v1"


def enabled():
    return os.environ.get("OPENVIKING_LOCAL_RECOVERABLE_TRAINING") == "1"


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(
            value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()


async def read_optional(fs, uri, ctx):
    try:
        return await fs.read_file(uri, ctx=ctx)
    except Exception as exc:
        if not is_storage_not_found(exc):
            raise
        return None


async def apply_case_plan(request, updater):
    """Freeze this archive's resolved targets before its first Case contribution."""
    from openviking.session.memory.dataclass import ResolvedOperation, ResolvedOperations
    from openviking.session.memory.memory_updater import (
        ExtractContext,
        MemoryUpdater,
        MemoryUpdateResult,
    )
    from openviking.session.memory.streaming_memory_updater import (
        StreamingMemoryUpdateResult,
        _acquire_stable_operation_lease,
        safe_get_viking_fs,
    )
    from openviking.session.memory.validation.create import validate_create_operations

    fs, ctx = safe_get_viking_fs(), request.ctx
    archive = request.metadata["archive_uri"]
    origin = request.metadata["recoverable_input"]
    plan_uri = archive + "/.case-plan-v1.json"
    await fs._publish_local_document(plan_uri, ctx=ctx)
    plan_lock = await fs._async_agfs.pathlock_acquire_exact(
        fs._uri_to_path(plan_uri, ctx=ctx), timeout_secs=30
    )
    try:
        plan = await read_optional(fs, plan_uri, ctx)
        if plan is None:
            ops = await updater._merge_requests([request])
            if (
                ops.errors
                or ops.delete_file_contents
                or ops.delete_replacements
                or ops.resolved_links
            ):
                raise ValueError("Recoverable training requires a Case-only contribution plan")
            plan = json.dumps(
                {
                    "archive": archive,
                    "input": origin,
                    "upserts": [
                        {**op.model_dump(mode="json"), "create_only": op.create_only}
                        for op in ops.upsert_operations
                    ],
                    "refs": [op.model_dump(mode="json") for op in ops.case_references],
                },
                ensure_ascii=False,
            )
        obj = json.loads(plan)
        if obj["archive"] != archive or obj["input"] != origin:
            raise ValueError("Archive identity changed during Case recovery")
        ops = ResolvedOperations(
            upsert_operations=[ResolvedOperation.model_validate(v) for v in obj["upserts"]],
            case_references=[ResolvedOperation.model_validate(v) for v in obj["refs"]],
            delete_file_contents=[],
            errors=[],
        )
        targets = set()
        for op in [*ops.upsert_operations, *ops.case_references]:
            if (
                op.memory_type != "cases"
                or len(op.uris) != 1
                or not re.fullmatch(
                    re.escape(f"viking://user/{ctx.user.user_id}/memories/cases/")
                    + r"[^/.][^/]*\.md",
                    op.uris[0],
                )
            ):
                raise ValueError("Invalid recoverable Case target")
        for op in ops.upsert_operations:
            if (
                op.uris[0] in targets
                or type(op.memory_fields.get("execution_count")) is not int
                or op.memory_fields["execution_count"] != 1
            ):
                raise ValueError("Expected a single execution per Case and source")
            targets.add(op.uris[0])
        if await read_optional(fs, plan_uri, ctx) is None:
            await fs._publish_local_document(
                plan_uri, plan, expected=None, ctx=ctx, lease_ref=plan_lock
            )
    finally:
        await fs._async_agfs.pathlock_release(plan_lock)
    result = MemoryUpdateResult()
    lease = await _acquire_stable_operation_lease(ops, fs, ctx)
    try:
        writer = MemoryUpdater(
            registry=request.memory_registry or updater.registry,
            vikingdb=updater.vikingdb,
            transaction_handle=lease,
        )
        writer._viking_fs = fs
        extract = ExtractContext(request.messages)
        for op in ops.upsert_operations:
            uri = op.uris[0]
            raw = await read_optional(fs, uri, ctx)

            async def render():
                await validate_create_operations(
                    ResolvedOperations(upsert_operations=[op], delete_file_contents=[], errors=[]),
                    fs,
                    ctx,
                )
                if raw is None and op.old_memory_file_content is not None:
                    raise ValueError("Observed Case disappeared")
                [(target, candidate)] = await writer._prepare_upsert(
                    op, ctx, extract_context=extract
                )
                if target != uri:
                    raise ValueError("Case target changed")
                before = (
                    0
                    if raw is None
                    else MemoryFileUtils.read(raw, uri=uri).extra_fields.get("execution_count", 0)
                )
                if (
                    MemoryFileUtils.read(candidate, uri=uri).extra_fields.get("execution_count")
                    != before + 1
                ):
                    raise ValueError("Case merge did not contribute one execution")
                return candidate

            await publish_effect(
                fs,
                uri,
                source=archive,
                effect=[origin, uri, op.memory_fields],
                previous=raw,
                render=render,
                ctx=ctx,
                lease=lease,
            )
            (result.add_edited if op.is_edit() else result.add_written)(uri)
        if targets:
            await writer._vectorize_memories(
                result,
                ctx,
                extract_context=extract,
                uri_memory_type_map=dict.fromkeys(targets, "cases"),
            )
            for directory in {uri.rsplit("/", 1)[0] for uri in targets}:
                await writer.generate_overview("cases", directory, ctx, extract, lease_ref=lease)
        return StreamingMemoryUpdateResult(ops, result, 1)
    finally:
        if lease:
            await fs._async_agfs.pathlock_release(lease)


async def publish_effect(fs, uri, *, source, effect, previous, render, ctx, lease):
    """Caller holds target lease. Only the backend-published document is a receipt."""
    receipts = (
        {}
        if previous is None
        else MemoryFileUtils.read(previous, uri=uri).extra_fields.get(RECEIPTS, {})
    )
    digest = fingerprint(effect)
    if not isinstance(receipts, dict):
        raise ValueError(f"Invalid stored commit receipts: {uri}")
    if source in receipts:
        if receipts[source] != digest:
            raise ValueError(f"Commit source payload changed: {uri}")
        return previous
    candidate = await render()
    memory = MemoryFileUtils.read(candidate, uri=uri)
    memory.extra_fields[RECEIPTS] = {**receipts, source: digest}
    raw = MemoryFileUtils.write(memory)
    await fs._publish_local_document(uri, raw, expected=previous, ctx=ctx, lease_ref=lease)
    return raw
