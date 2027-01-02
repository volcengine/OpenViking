# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Task execution and temporary download storage for OVPack."""

from __future__ import annotations

import asyncio
import json
import tempfile
import time
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, AsyncIterator, Awaitable, Callable, Iterable
from zipfile import BadZipFile

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.error_mapping import map_exception
from openviking.server.identity import RequestContext, Role
from openviking.service.pack.full_dump import (
    FULL_DUMP_ARTIFACT_DIR,
    FULL_DUMP_TASK_TYPES,
    FullDumpTransfer,
)
from openviking.service.task.domain import DeletedTask, TaskPatch, TaskStatus
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.service.task.work_index import bind_task_context, extract_task_metadata
from openviking.service.view.model import MountTable, RequestView
from openviking.storage.ovpack.format import (
    OVPACK_BUNDLE_KIND,
    OVPACK_FORMAT_VERSION,
    OVPACK_MANIFEST_FILENAME,
    normalize_max_part_size,
    sha256_hex,
)
from openviking.storage.ovpack.full_dump import _disk
from openviking.storage.ovpack.policy import validate_export_source_uri, validate_public_scope
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.queue_manager import QueueManager, get_queue_manager
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    NotInitializedError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.service.pack.service import PackService
    from openviking_cli.utils.config.pack_config import PackConfig

logger = get_logger(__name__)
_CHUNK_SIZE = 8 * 1024 * 1024
_ARCHIVE_TASK_TYPES = {"pack_export", "pack_backup"}
_UPLOAD_OPERATIONS = {"import", "restore"}
_FULL_OPERATIONS = {"backup_full", "restore_full"}


def build_store_part_resolver(
    store: Any,
    part_temp_file_ids: list[str],
    ctx: RequestContext,
):
    """Build a lazy per-part temp-upload resolver that materializes at most one part at a time."""

    @asynccontextmanager
    async def resolve_part(part_index: int) -> AsyncIterator[str]:
        if part_index < 1 or part_index > len(part_temp_file_ids):
            raise InvalidArgumentError(
                "ovpack bundle part_temp_file_ids is missing requested part",
                details={"part_index": part_index, "provided": len(part_temp_file_ids)},
            )
        resolved = await store.resolve_for_consume(part_temp_file_ids[part_index - 1], ctx)
        try:
            yield resolved.local_path
        finally:
            await resolved.cleanup()

    return resolve_part


def _upload_ids_from_args(args: dict[str, Any]) -> list[str]:
    if "manifest_temp_file_id" in args:
        return [args["manifest_temp_file_id"], *args["part_temp_file_ids"]]
    return [args["temp_file_id"]]


async def _write_file_chunks_to_vfs(
    vfs: Any,
    local_path: str | Path,
    dest_prefix: str,
    ctx: RequestContext,
) -> int:
    size = Path(local_path).stat().st_size
    with open(local_path, "rb") as archive:
        index = 0
        while chunk := await asyncio.to_thread(archive.read, _CHUNK_SIZE):
            await vfs.write_file_bytes(f"{dest_prefix}/{index}", chunk, ctx=ctx)
            index += 1
    return size


class PackTasks(DequeueHandlerBase):
    def __init__(self, pack: PackService) -> None:
        self._pack = pack
        self.upload_store: Any = None
        self.resolve_role: Callable[[str, str], Awaitable[Role | None]] | None = None
        self.resolve_groups: Callable[[str, str], Awaitable[Iterable[str]]] | None = None
        self.full_dump_factory: Callable[[], Any] | None = None
        self.full_dump_config: PackConfig | None = None
        self.full_restore_exclusive: Callable[[], bool] = lambda: False
        self._full_staging = asyncio.Lock()

    def _full_transfer(self, operation: str, ctx: RequestContext) -> FullDumpTransfer:
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full dump requires ROOT")
        if (
            self.full_dump_factory is None
            or self.upload_store is None
            or self.full_dump_config is None
        ):
            raise NotInitializedError("Full dump task storage")
        if operation == "restore_full" and not self.full_restore_exclusive():
            raise FailedPreconditionError(
                "Full restore requires local VikingFS and an exclusive workspace process lock."
            )
        return FullDumpTransfer(self.full_dump_factory(), self.upload_store, self.full_dump_config)

    async def submit(
        self, operation: str, args: dict[str, Any], ctx: RequestContext
    ) -> dict[str, str]:
        view = ctx.view if operation == "import" else None
        # Export only reads. Its archive is kept outside the exported directory.
        ctx = ctx.native_for(
            args.get("uri") or args.get("parent") or "viking://",
            write=operation != "export",
            whole=operation != "import",
        )
        transfer = None
        if operation in _FULL_OPERATIONS:
            transfer = self._full_transfer(operation, ctx)
            if operation == "backup_full":
                normalize_max_part_size(args.get("max_part_size"))
            else:
                await _disk(transfer.validate_uploads, args["files"])
        elif operation in _UPLOAD_OPERATIONS:
            if operation == "import":
                validate_public_scope(args["parent"], operation="import", allow_root=True)
        elif operation == "export":
            validate_export_source_uri(args["uri"])
            await self._pack._ensure_initialized().stat(args["uri"], ctx=ctx)
            normalize_max_part_size(args.get("max_part_size"))
        elif operation == "backup":
            normalize_max_part_size(args.get("max_part_size"))
        else:
            raise InvalidArgumentError("Unknown OVPack operation")

        tracker = get_task_tracker()
        queue = get_queue_manager()
        owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
        store = self.upload_store

        async def dispatch(
            upload_leases: list[tuple[str, dict | None]] | None = None,
        ) -> dict[str, str]:
            resource_id = (
                ",".join(uri for uri, _ in upload_leases) if upload_leases else args.get("uri")
            )
            task = await tracker.create(
                f"pack_{operation}",
                resource_id=resource_id,
                meta={"parent": args["parent"]} if operation == "import" else None,
                **owner,
            )
            payload = {
                "operation": operation,
                "args": args,
                "role": str(ctx.role),
                "group_ids": list(ctx.group_ids),
                "actor_peer_id": ctx.actor_peer_id,
                "from_oauth": ctx.from_oauth,
                "view": view and view.table.stored,
                **owner,
            }
            try:
                if upload_leases:
                    for upload_dir, lease_ref in upload_leases:
                        await store.record_pack_task(
                            upload_dir, task.task_id, ctx, lease_ref=lease_ref
                        )
                with bind_task_context(task.task_id, task_type=task.task_type, **owner):
                    await queue.enqueue(QueueManager.PACK, payload)
            except Exception:
                if not await tracker.has_work(task.task_id, **owner):
                    await tracker.fail(task.task_id, "Could not enqueue OVPack task", **owner)
                raise
            return {"task_id": task.task_id, "status": "accepted"}

        if operation == "restore_full":
            upload_ids = [item["temp_file_id"] for item in args["files"]]

            def check_sizes(sizes):
                transfer.check_sizes(
                    {item["path"]: sizes[item["temp_file_id"]] for item in args["files"]}
                )

            async with store.hold_pack_uploads(upload_ids, ctx, check_sizes=check_sizes) as leases:
                return await run_to_completion(lambda: dispatch(leases))
        if operation in _UPLOAD_OPERATIONS:
            if store is None:
                raise NotInitializedError("OVPack upload storage")
            upload_ids = _upload_ids_from_args(args)
            async with store.hold_pack_uploads(upload_ids, ctx) as upload_leases:
                return await run_to_completion(lambda: dispatch(upload_leases))
        return await run_to_completion(dispatch)

    async def submit_full_restore(self, manifest_id, part_ids, ctx):
        transfer = self._full_transfer("restore_full", ctx)
        files = await transfer.bundle_uploads(manifest_id, part_ids, ctx)
        return await self.submit("restore_full", {"files": files}, ctx)

    async def run_archive_sync(
        self, operation: str, args: dict[str, Any], ctx: RequestContext
    ) -> dict[str, Any]:
        """Run an archive job synchronously while storing downloadable artifacts under a durable task."""
        ctx = ctx.native_for(args.get("uri") or "viking://", write=False)
        if operation == "export":
            validate_export_source_uri(args["uri"])
            await self._pack._ensure_initialized().stat(args["uri"], ctx=ctx)
        normalize_max_part_size(args.get("max_part_size"))

        tracker = get_task_tracker()
        owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
        task = await tracker.create(
            f"pack_{operation}",
            resource_id=args.get("uri"),
            **owner,
        )
        try:
            result = await self._archive(task.task_id, operation, dict(args), ctx)
            await tracker.complete(task.task_id, result, **owner)
            return {"task_id": task.task_id, **result}
        except Exception as exc:
            error = map_exception(exc)
            message = str(error) if error else "OVPack task failed"
            fail_result: dict[str, Any] = {"code": error.code if error else "INTERNAL"}
            if error and error.details:
                fail_result["details"] = error.details
            await tracker.fail(task.task_id, message, result=fail_result, **owner)
            raise

    async def on_dequeue(self, data: dict | None) -> ProcessResult:
        if not data:
            return ProcessResult.success()
        metadata = extract_task_metadata(data)
        if metadata is None:
            return ProcessResult.failed("OVPack delivery has no task owner")
        payload = data.get("data", data)
        if isinstance(payload, str):
            payload = json.loads(payload)
        ctx = RequestContext(
            user=UserIdentifier(metadata.account_id, metadata.user_id),
            role=Role(payload["role"]),
            group_ids=tuple(payload["group_ids"]),
            actor_peer_id=payload["actor_peer_id"],
            from_oauth=payload["from_oauth"],
        )
        tracker = get_task_tracker()
        task_id = metadata.task_id
        owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
        task = await tracker.get(task_id, **owner)
        if task is None:
            return ProcessResult.failed("OVPack task is missing")
        if not task.is_active():
            return ProcessResult.success()
        result = dict(task.result or {})
        if (task.task_type == "pack_restore_full" and result.get("restored") is True) or (
            task.task_type == "pack_backup_full" and result.get("download_path")
        ):
            # The outcome was committed before the previous delivery was acknowledged.
            return ProcessResult.success()

        async def record_write(uri: str, files_written: bool) -> None:
            next_result = dict(result)
            next_result["uri"] = uri
            if files_written is True:
                next_result["files_written"] = True
                stage = "files_written"
            else:
                next_result["target_may_be_partial"] = True
                next_result.pop("files_written", None)
                stage = "writing"
            updated = await tracker.patch_task(
                task_id,
                TaskPatch(stage=stage, result=next_result),
                **owner,
            )
            if not updated.is_applied:
                raise FailedPreconditionError("Could not record OVPack write state.")
            result.clear()
            result.update(next_result)

        try:
            if task.stage in {"writing", "files_written"}:
                if task.task_type == "pack_restore_full":
                    raise FailedPreconditionError(
                        "Full restore was interrupted during writes; submit the unchanged dump again."
                    )
                raise FailedPreconditionError(
                    "OVPack write was interrupted; submit a fresh task with restore options to retry."
                )
            if ctx.role != Role.ROOT and self.resolve_role is not None:
                current_role = await self.resolve_role(ctx.account_id, ctx.user.user_id)
                if current_role is None or not current_role.allows_token_role(ctx.role):
                    raise PermissionDeniedError("OVPack task owner's permissions have changed.")
            if ctx.role != Role.ROOT and self.resolve_groups is not None:
                ctx.group_ids = tuple(await self.resolve_groups(ctx.account_id, ctx.user.user_id))
            operation = payload["operation"]
            if task.task_type != f"pack_{operation}" or operation not in {
                *_UPLOAD_OPERATIONS,
                *_FULL_OPERATIONS,
                "backup",
                "export",
            }:
                raise InvalidArgumentError("Invalid OVPack task operation")
            args = dict(payload["args"])
            write_callbacks = {"on_write": record_write}
            pack_ctx = ctx
            if payload.get("view"):
                table = MountTable.load(*payload["view"], ctx.account_id, ctx.user.user_id)
                pack_ctx = replace(ctx, view=RequestView(table, None))
            if operation in _FULL_OPERATIONS:
                transfer = self._full_transfer(operation, ctx)
                async with self._full_staging:
                    # The task may have changed while a previous delivery held the staging slot.
                    current = await tracker.get(task_id, **owner)
                    if current is None or not current.is_active():
                        return ProcessResult.success()
                    if current.stage == "writing":
                        result = dict(current.result or {})
                        raise FailedPreconditionError("Full restore was interrupted during writes.")
                    if operation == "restore_full":

                        async def before_write():
                            await record_write("viking://", False)

                        await transfer.restore(
                            args["files"],
                            ctx,
                            before_write,
                        )
                        result = {"restored": True}
                    else:
                        result = await transfer.archive(
                            task_id,
                            args,
                            ctx,
                            self._pack._ensure_initialized(),
                            _write_file_chunks_to_vfs,
                        )
                    await tracker.complete(task_id, result, **owner)
                    if operation == "restore_full" and self.upload_store is not None:
                        try:
                            await self.upload_store.cleanup_full_restore_uploads(
                                [item["temp_file_id"] for item in args["files"]],
                                ctx,
                            )
                        except Exception:
                            logger.warning(
                                "Full restore upload cleanup failed task_id=%s",
                                task_id,
                                exc_info=True,
                            )
                    return ProcessResult.success()
            elif operation in _UPLOAD_OPERATIONS:
                store = self.upload_store
                if store is None:
                    raise NotInitializedError("OVPack upload storage")
                vfs = self._pack._ensure_initialized()
                agfs = vfs._async_agfs
                lock_path = vfs._uri_to_path("viking://temp/.ovpack-write", ctx=ctx)
                guard = PathLockGuard(agfs)
                try:
                    await guard.acquire(lambda: agfs.pathlock_acquire_exact(lock_path))
                    if "manifest_temp_file_id" in args:
                        manifest_id = args.pop("manifest_temp_file_id")
                        part_ids = list(args.pop("part_temp_file_ids"))
                        manifest_source = await store.resolve_for_consume(manifest_id, ctx)
                        try:
                            part_resolver = build_store_part_resolver(store, part_ids, ctx)
                            apply_bundle = (
                                self._pack.import_ovpack_bundle
                                if operation == "import"
                                else self._pack.restore_ovpack_bundle
                            )
                            uri = await apply_bundle(
                                manifest_source.local_path,
                                ctx=pack_ctx,
                                resolve_part=part_resolver,
                                expected_part_count=len(part_ids),
                                **write_callbacks,
                                **args,
                            )
                            result["uri"] = uri
                        finally:
                            await manifest_source.cleanup()
                    else:
                        source = await store.resolve_for_consume(args.pop("temp_file_id"), ctx)
                        try:
                            apply_pack = (
                                self._pack.import_ovpack
                                if operation == "import"
                                else self._pack.restore_ovpack
                            )
                            uri = await apply_pack(
                                source.local_path, ctx=pack_ctx, **write_callbacks, **args
                            )
                            result["uri"] = uri
                        finally:
                            await source.cleanup()
                finally:
                    await guard.close()
            else:
                result = await self._archive(task_id, operation, args, ctx)
            await tracker.complete(task_id, result, **owner)
            return ProcessResult.success()
        except Exception as exc:
            error = (
                InvalidArgumentError("Invalid OVPack ZIP archive.")
                if isinstance(exc, BadZipFile)
                else map_exception(exc)
            )
            if error is None:
                logger.exception("OVPack task failed task_id=%s", task_id)
            message = str(error) if error else "OVPack task failed"
            result.update({"code": error.code if error else "INTERNAL"})
            if error and error.details:
                result["details"] = error.details
            await tracker.fail(task_id, message, result=result, **owner)
            return ProcessResult.failed(message)

    @staticmethod
    def _archive_uri(task_id: str, ctx: RequestContext) -> str:
        return f"viking://temp/{ctx.user.user_space_name()}/ovpack/{task_id}"

    async def _archive(
        self, task_id: str, operation: str, args: dict[str, Any], ctx: RequestContext
    ) -> dict[str, Any]:
        vfs = self._pack._ensure_initialized()
        root = self._archive_uri(task_id, ctx)
        with suppress(AGFSNotFoundError):
            await vfs.remove_files(root, recursive=True, ctx=ctx)

        max_part_size = args.pop("max_part_size", None)
        try:
            if max_part_size is not None:
                return await self._archive_bundle(
                    task_id, operation, args, max_part_size, root, ctx
                )
            with tempfile.TemporaryDirectory(prefix="ovpack-") as directory:
                if operation == "export":
                    uri = args.pop("uri")
                    filename = f"{uri.rstrip('/').rsplit('/', 1)[-1]}.ovpack"
                    path = await self._pack.export_ovpack(
                        uri, f"{directory}/archive.ovpack", ctx=ctx, **args
                    )
                else:
                    filename = "openviking-backup.ovpack"
                    path = await self._pack.backup_ovpack(
                        f"{directory}/archive.ovpack", ctx=ctx, **args
                    )
                size = await _write_file_chunks_to_vfs(vfs, path, root, ctx)
        except Exception:
            await vfs.delete_temp(root, ctx=ctx)
            raise
        return {
            "filename": filename,
            "size": size,
            "download_path": f"/api/v1/pack/download/{task_id}",
        }

    async def _archive_bundle(
        self,
        task_id: str,
        operation: str,
        args: dict[str, Any],
        max_part_size: int,
        root: str,
        ctx: RequestContext,
    ) -> dict[str, Any]:
        vfs = self._pack._ensure_initialized()

        async def on_part_ready(part_record: dict[str, Any], part_path: str) -> None:
            part_index = part_record["part_index"]
            await _write_file_chunks_to_vfs(vfs, part_path, f"{root}/parts/{part_index}", ctx)

        if operation == "export":
            uri = args.pop("uri")
            bundle_manifest = await self._pack.export_ovpack_bundle(
                uri,
                ctx=ctx,
                max_part_size=max_part_size,
                on_part_ready=on_part_ready,
                **args,
            )
        else:
            bundle_manifest = await self._pack.backup_ovpack_bundle(
                ctx=ctx,
                max_part_size=max_part_size,
                on_part_ready=on_part_ready,
                **args,
            )

        manifest_bytes = json.dumps(
            bundle_manifest, ensure_ascii=False, sort_keys=True, indent=2
        ).encode("utf-8")
        await vfs.write_file_bytes(f"{root}/{OVPACK_MANIFEST_FILENAME}", manifest_bytes, ctx=ctx)
        total_size = sum(part["size"] for part in bundle_manifest["parts"]) + len(manifest_bytes)
        return {
            "kind": OVPACK_BUNDLE_KIND,
            "format_version": OVPACK_FORMAT_VERSION,
            "bundle_id": bundle_manifest["bundle_id"],
            "root_name": bundle_manifest["root"]["name"],
            "max_part_size": bundle_manifest["max_part_size"],
            "total_parts": bundle_manifest["total_parts"],
            "total_files": bundle_manifest["total_files"],
            "total_bytes": bundle_manifest["total_bytes"],
            "total_size": total_size,
            "manifest": {
                "filename": OVPACK_MANIFEST_FILENAME,
                "size": len(manifest_bytes),
                "sha256": sha256_hex(manifest_bytes),
                "download_path": f"/api/v1/pack/download/{task_id}/manifest",
            },
            "parts": [
                {
                    **part,
                    "download_path": f"/api/v1/pack/download/{task_id}/parts/{part['part_index']}",
                }
                for part in bundle_manifest["parts"]
            ],
        }

    async def _load_completed_archive_task(self, task_id: str, ctx: RequestContext):
        tracker = get_task_tracker()
        task = await tracker.get(task_id, account_id=ctx.account_id, user_id=ctx.user.user_id)
        if task is None and ctx.role == Role.ROOT:
            candidate = await tracker.get(task_id)
            if candidate is not None and candidate.task_type == "pack_backup_full":
                task = candidate
        if task is None or task.task_type not in {*_ARCHIVE_TASK_TYPES, "pack_backup_full"}:
            raise NotFoundError(task_id, "OVPack task")
        if task.task_type in {"pack_backup", "pack_backup_full"}:
            ctx.require_no_view()
        if task.task_type == "pack_backup_full" and ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full dump requires ROOT")
        if task.task_type == "pack_backup" and ctx.role not in {Role.ROOT, Role.ADMIN}:
            raise PermissionDeniedError("OVPack backups require ROOT or ADMIN role")
        # Check the original target at download time, then read the private artifact.
        ctx = ctx.native_for(task.resource_id or "viking://", write=False, record=task_id)
        if task.status != TaskStatus.COMPLETED or not task.result:
            raise FailedPreconditionError("OVPack archive is available after the task completes.")
        if time.time() >= task.updated_at + tracker.TTL_COMPLETED:
            raise NotFoundError(task_id, "OVPack archive")
        return task, ctx

    async def _stream_vfs_chunks(
        self, prefix: str, size: int, ctx: RequestContext
    ) -> AsyncIterator[bytes]:
        vfs = self._pack._ensure_initialized()
        first = await vfs.read_file_bytes(f"{prefix}/0", ctx=ctx)

        async def stream() -> AsyncIterator[bytes]:
            yield first
            for index in range(1, (size + _CHUNK_SIZE - 1) // _CHUNK_SIZE):
                yield await vfs.read_file_bytes(f"{prefix}/{index}", ctx=ctx)

        return stream()

    async def _read_full_index(self, task):
        ctx = RequestContext(UserIdentifier(task.account_id, task.user_id), Role.ROOT)
        root = f"{FULL_DUMP_ARTIFACT_DIR}/{task.task_id}"
        vfs = self._pack._ensure_initialized()
        return json.loads(await vfs.read_file_bytes(f"{root}/index.json", ctx=ctx))

    async def _artifact_index(self, task, ctx):
        if task.task_type == "pack_backup_full":
            return await self._read_full_index(task)
        if task.result.get("kind") != OVPACK_BUNDLE_KIND:
            return None
        result = task.result
        return {
            "files": [
                {
                    "path": item["filename"],
                    **{key: item[key] for key in ("size", "sha256", "download_path")},
                }
                for item in [result["manifest"], *result["parts"]]
            ]
        }

    async def _download_full_file(self, task, index, position: int, ctx: RequestContext):
        ctx = RequestContext(UserIdentifier(task.account_id, task.user_id), Role.ROOT)
        if not 0 <= position < min(task.result["file_count"], len(index["files"])):
            raise NotFoundError(str(position), "Full dump file")
        prefix = f"{FULL_DUMP_ARTIFACT_DIR}/{task.task_id}/{position}"
        size = index["files"][position]["size"]
        if not size:

            async def empty():
                yield b""

            return size, empty()
        return size, await self._stream_vfs_chunks(prefix, size, ctx)

    async def download_artifact(self, task_id: str, ctx: RequestContext):
        """Return an index or file stream after loading the authorized task once."""
        task, ctx = await self._load_completed_archive_task(task_id, ctx)
        index = await self._artifact_index(task, ctx)
        if index is not None:
            return index
        return await self._download(task, ctx)

    async def download(
        self, task_id: str, ctx: RequestContext
    ) -> tuple[str, int, AsyncIterator[bytes]]:
        task, ctx = await self._load_completed_archive_task(task_id, ctx)
        return await self._download(task, ctx)

    async def _download(self, task, ctx: RequestContext) -> tuple[str, int, AsyncIterator[bytes]]:
        if task.result.get("kind") == OVPACK_BUNDLE_KIND:
            raise InvalidArgumentError(
                "Multi-part OVPack archives must be downloaded via manifest and part endpoints."
            )
        root = self._archive_uri(task.task_id, ctx)
        size = task.result["size"]
        stream = await self._stream_vfs_chunks(root, size, ctx)
        return task.result["filename"], size, stream

    async def download_manifest(
        self, task_id: str, ctx: RequestContext
    ) -> tuple[str, int, AsyncIterator[bytes]]:
        task, ctx = await self._load_completed_archive_task(task_id, ctx)
        if task.task_type == "pack_backup_full":
            index = await self._read_full_index(task)
            size, stream = await self._download_full_file(task, index, 0, ctx)
            return "full-dump.json", size, stream
        if task.result.get("kind") != OVPACK_BUNDLE_KIND:
            raise NotFoundError(f"{task_id}/manifest", "OVPack bundle manifest")
        root = self._archive_uri(task_id, ctx)
        vfs = self._pack._ensure_initialized()
        data = await vfs.read_file_bytes(f"{root}/{OVPACK_MANIFEST_FILENAME}", ctx=ctx)

        async def stream_bundle_manifest() -> AsyncIterator[bytes]:
            yield data

        return task.result["manifest"]["filename"], len(data), stream_bundle_manifest()

    async def download_part(
        self, task_id: str, part_index: int, ctx: RequestContext
    ) -> tuple[str, int, AsyncIterator[bytes]]:
        task, ctx = await self._load_completed_archive_task(task_id, ctx)
        if task.task_type == "pack_backup_full":
            index = await self._read_full_index(task)
            if not 1 <= part_index < len(index["files"]):
                raise NotFoundError(str(part_index), "OVPack part")
            size, stream = await self._download_full_file(task, index, part_index, ctx)
            return index["files"][part_index]["path"], size, stream
        if task.result.get("kind") != OVPACK_BUNDLE_KIND:
            raise NotFoundError(f"{task_id}/parts/{part_index}", "OVPack bundle part")
        parts = task.result.get("parts") or []
        part_info = next((item for item in parts if item.get("part_index") == part_index), None)
        if part_info is None:
            raise NotFoundError(f"{task_id}/parts/{part_index}", "OVPack bundle part")
        root = self._archive_uri(task_id, ctx)
        size = part_info["size"]
        stream = await self._stream_vfs_chunks(f"{root}/parts/{part_index}", size, ctx)
        return part_info["filename"], size, stream

    async def cleanup_expired(self, task: DeletedTask) -> None:
        if task.task_type in _ARCHIVE_TASK_TYPES or task.task_type in FULL_DUMP_TASK_TYPES:
            if task.task_type == "pack_restore_full":
                return
            ctx = RequestContext(user=UserIdentifier(task.account_id, task.user_id), role=Role.ROOT)
            root = (
                f"{FULL_DUMP_ARTIFACT_DIR}/{task.task_id}"
                if task.task_type == "pack_backup_full"
                else self._archive_uri(task.task_id, ctx)
            )
            with suppress(AGFSNotFoundError):
                await self._pack._ensure_initialized().remove_files(root, recursive=True, ctx=ctx)
