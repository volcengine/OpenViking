# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Temporary upload storage backends for HTTP server uploads."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import tempfile
import time
import uuid
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Optional, Sequence

from openviking.core.namespace import BUCKET_TEMP_ROOT
from openviking.resource.shared_source import copy_shared_upload_to_file
from openviking.server.config import ServerConfig, TempUploadConfig
from openviking.server.dependencies import get_service_or_none
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext, Role, without_view
from openviking.server.local_input_guard import _read_upload_meta
from openviking.service.task.handlers.directory_expire.targets import DirectoryTaskTarget
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.viking_fs import get_viking_fs
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from openviking_cli.utils.config.open_viking_config import get_openviking_config

if TYPE_CHECKING:
    from openviking.resource.shared_source import SharedSource

_CHUNK_SIZE = 1024 * 1024
_SHARED_STORAGE_CHUNK_SIZE = 8 * 1024 * 1024
_ADMIN_FULL_RESTORE_ROOT = "viking://upload/.full-restore"
_TEMP_TTL_MARKER = ".scan.ovttl"
_OVPACK_TASK_REFS = ".ovpack-tasks"
_FULL_RESTORE_PREFIX = "full_restore_"

logger = logging.getLogger(__name__)


def _write_json(path: Path, data: dict[str, Any]) -> None:
    with path.open("w", encoding="utf-8") as f:
        json.dump(data, f)


def _open_binary_for_write(path: str | Path):
    return open(path, "wb")


def _open_binary_for_read(path: str | Path):
    return open(path, "rb")


def _close_file(file_obj: Any) -> None:
    file_obj.close()


async def write_shared_upload_from_file(
    vfs: Any,
    content_uri: str,
    local_path: str | Path,
    total_size: int,
    ctx: RequestContext,
    *,
    chunk_size: Optional[int] = None,
) -> int:
    """Persist a local temporary upload into VikingFS shared storage.

    Uploads up to ``chunk_size`` are stored as a single object at ``content_uri``
    (returns ``0``). Larger uploads are streamed as bounded chunks under
    ``{content_uri}/{index}`` (returns ``chunk_count``).
    """
    effective_chunk_size = _SHARED_STORAGE_CHUNK_SIZE if chunk_size is None else chunk_size
    if total_size <= effective_chunk_size:
        content = await asyncio.to_thread(Path(local_path).read_bytes)
        await vfs.write_file_bytes(content_uri, content, ctx=ctx, auto_pathlock=False)
        return 0

    f = await asyncio.to_thread(_open_binary_for_read, local_path)
    chunk_index = 0
    try:
        while True:
            chunk = await asyncio.to_thread(f.read, effective_chunk_size)
            if not chunk:
                break
            await vfs.write_file_bytes(
                f"{content_uri}/{chunk_index}",
                chunk,
                ctx=ctx,
                auto_pathlock=False,
            )
            chunk_index += 1
    finally:
        await asyncio.to_thread(_close_file, f)
    return chunk_index


def _create_temp_file(*, prefix: str, suffix: str) -> str:
    fd, temp_path = tempfile.mkstemp(prefix=prefix, suffix=suffix)
    os.close(fd)
    return temp_path


@dataclass
class ResolvedTempUpload:
    mode: str
    temp_file_id: str
    original_filename: Optional[str]
    local_path: str

    async def cleanup(self) -> None:
        if self.mode == "shared" and self.local_path:
            with suppress(FileNotFoundError):
                await asyncio.to_thread(os.unlink, self.local_path)


def get_temp_upload_config(server_config: ServerConfig) -> TempUploadConfig:
    return server_config.temp_upload


def _utc_day() -> str:
    return time.strftime("%Y%m%d", time.gmtime())


def _new_shared_upload_id() -> str:
    """Return a new day-bucketed upload id: ``<YYYYMMDD>-<uuid hex>``."""
    return f"{_utc_day()}-{uuid.uuid4().hex}"


def _parse_shared_temp_file_id(temp_file_id: str) -> Optional[str]:
    if not temp_file_id.startswith("shared_"):
        return None
    upload_id = temp_file_id[len("shared_") :].strip()
    if not upload_id or "/" in upload_id or "\\" in upload_id:
        return None
    return upload_id


def _split_shared_upload_id(upload_id: str) -> Optional[tuple[str, str]]:
    """Split a user upload id into ``(YYYYMMDD, uuid hex)``, else None."""
    prefix, sep, rest = upload_id.partition("-")
    if not sep or len(prefix) != 8 or not prefix.isdigit():
        return None
    if len(rest) != 32 or any(char not in "0123456789abcdef" for char in rest):
        return None
    try:
        time.strptime(prefix, "%Y%m%d")
    except ValueError:
        return None
    return prefix, rest


def _shared_day_dir_uri(user_id: str, upload_id: str) -> str:
    split = _split_shared_upload_id(upload_id)
    if split is None:
        raise PermissionDeniedError("Invalid temporary upload ID.")
    day, _ = split
    return f"{BUCKET_TEMP_ROOT}/{user_id}/{day[:4]}/{day[4:6]}/{day[6:8]}"


def _shared_upload_dir_uri(user_id: str, upload_id: str) -> str:
    split = _split_shared_upload_id(upload_id)
    if split is None:
        raise PermissionDeniedError("Invalid temporary upload ID.")
    day, nonce = split
    return f"{BUCKET_TEMP_ROOT}/{user_id}/{day[:4]}/{day[4:6]}/{day[6:8]}/up-{nonce}"


def _parse_full_restore_temp_file_id(temp_file_id: str) -> Optional[str]:
    if not temp_file_id.startswith(_FULL_RESTORE_PREFIX):
        return None
    upload_id = temp_file_id[len(_FULL_RESTORE_PREFIX) :].strip()
    if not upload_id or "/" in upload_id or "\\" in upload_id:
        return None
    return upload_id


def _admin_full_restore_dir_uri(upload_id: str) -> str:
    return f"{_ADMIN_FULL_RESTORE_ROOT}/{upload_id}"


async def _stream_upload_to_local_temp(upload_file: Any, max_size_bytes: int) -> tuple[str, int]:
    suffix = Path(upload_file.filename or "upload.tmp").suffix or ".tmp"
    temp_path = await asyncio.to_thread(_create_temp_file, prefix="ov_http_upload_", suffix=suffix)
    total = 0
    f = None
    try:
        f = await asyncio.to_thread(_open_binary_for_write, temp_path)
        while True:
            chunk = await upload_file.read(_CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > max_size_bytes:
                raise InvalidArgumentError(f"Upload exceeds size limit ({max_size_bytes} bytes).")
            # UploadFile reads already yield to the event loop.  Local disk writes do
            # not, so run each bounded write in the default executor rather than
            # stalling the Core worker event loop on slow local storage.
            await asyncio.to_thread(f.write, chunk)
        return temp_path, total
    except Exception:
        with suppress(FileNotFoundError):
            await asyncio.to_thread(os.unlink, temp_path)
        raise
    finally:
        if f is not None:
            await asyncio.to_thread(_close_file, f)


class TempUploadStore:
    def __init__(self, server_config: ServerConfig):
        self.server_config = server_config
        self.temp_cfg = get_temp_upload_config(server_config)

    @staticmethod
    def build(server_config: ServerConfig) -> "TempUploadStore":
        return TempUploadStore(server_config)

    async def save_upload(
        self,
        upload_file: Any,
        upload_mode: str,
        ctx: RequestContext,
    ) -> str:
        if upload_mode == "local":
            return await self._save_local(upload_file, ctx)
        if upload_mode == "shared":
            return await self._save_shared(upload_file, without_view(ctx))
        raise InvalidArgumentError("upload_mode must be 'local' or 'shared'.")

    async def save_full_restore_upload(self, upload_file: Any, ctx: RequestContext) -> str:
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full restore uploads require ROOT.")
        return await self._save_admin_full_restore(upload_file, ctx)

    async def resolve_for_consume(
        self,
        temp_file_id: str,
        ctx: RequestContext,
        *,
        _shared_meta: dict[str, Any] | None = None,
    ) -> ResolvedTempUpload:
        admin_id = _parse_full_restore_temp_file_id(temp_file_id)
        if admin_id is not None:
            return await self._resolve_admin_full_restore(temp_file_id, admin_id, ctx)
        shared_id = _parse_shared_temp_file_id(temp_file_id)
        if shared_id is None:
            return await asyncio.to_thread(self._resolve_local, temp_file_id, ctx)
        return await self._resolve_shared(
            temp_file_id, shared_id, without_view(ctx), _shared_meta=_shared_meta
        )

    async def resolve_shared_reference(
        self,
        temp_file_id: str,
        ctx: RequestContext,
    ) -> Optional["SharedSource"]:
        """Validate a user shared upload and return a download-free SOURCE reference.

        The API only checks ownership and existence; the worker downloads the
        content once (see :func:`materialize_shared_source`). Returns ``None`` for
        local and admin full-restore ids so callers can fall back to the local-copy
        path.
        """
        from openviking.resource.shared_source import SharedSource

        shared_id = _parse_shared_temp_file_id(temp_file_id)
        if shared_id is None:
            return None
        ctx = without_view(ctx)
        meta = await self._read_shared_meta(shared_id, ctx)
        self._validate_shared_meta(meta, temp_file_id, ctx)
        content_uri = meta["storage_uri"]
        chunk_count = self._shared_chunk_count(meta)
        vfs = get_viking_fs()
        probe_uri = f"{content_uri}/0" if chunk_count > 0 else content_uri
        if not await vfs.exists(probe_uri, ctx=ctx):
            raise PermissionDeniedError("Temporary upload is invalid: content missing.")
        original_filename = meta.get("original_filename") or ""
        return SharedSource.from_dict(
            {
                "temp_file_id": temp_file_id,
                "content_uri": content_uri,
                "account_id": ctx.account_id,
                "user_id": ctx.user.user_id,
                "original_filename": original_filename,
                "file_ext": meta.get("file_ext") or Path(original_filename).suffix,
                "meta": {"chunk_count": chunk_count} if chunk_count > 0 else {},
            }
        )

    @asynccontextmanager
    async def hold_pack_uploads(
        self,
        temp_file_ids: Sequence[str],
        ctx: RequestContext,
        *,
        check_sizes: Callable[[dict[str, int]], None] | None = None,
    ):
        """Hold uploads through admission; check_sizes requires dedicated full restore uploads."""
        if not temp_file_ids:
            raise InvalidArgumentError("At least one temp_file_id is required.")
        lease_uris: set[str] = set()
        for temp_file_id in temp_file_ids:
            admin_id = _parse_full_restore_temp_file_id(temp_file_id)
            if admin_id is not None:
                lease_uris.add(_admin_full_restore_dir_uri(admin_id))
                continue
            upload_id = _parse_shared_temp_file_id(temp_file_id)
            if upload_id is None:
                raise InvalidArgumentError("Asynchronous OVPack requires upload_mode=shared.")
            lease_uris.add(_shared_day_dir_uri(ctx.user.user_id, upload_id))

        leases: list[tuple[str, dict | None]] = []
        async with AsyncExitStack() as stack:
            for uri in sorted(lease_uris):
                lease = await stack.enter_async_context(self._lock_shared_upload_dir(uri, ctx))
                leases.append((uri, lease))
            sizes = {}
            for temp_file_id in temp_file_ids:
                if check_sizes is not None:
                    meta = await self.full_restore_upload_metadata(
                        temp_file_id, ctx, check_expiry=True
                    )
                    sizes[temp_file_id] = meta["size"]
                elif _parse_full_restore_temp_file_id(temp_file_id) is not None:
                    await self.full_restore_upload_metadata(temp_file_id, ctx)
                else:
                    await self.resolve_shared_reference(temp_file_id, ctx)
            if check_sizes is not None:
                check_sizes(sizes)
            yield leases

    async def full_restore_upload_metadata(
        self, temp_file_id: str, ctx: RequestContext, *, check_expiry: bool = False
    ) -> dict[str, Any]:
        """Read and validate admin full-restore upload metadata."""
        upload_id = _parse_full_restore_temp_file_id(temp_file_id)
        if upload_id is None:
            raise PermissionDeniedError("A dedicated shared upload is required.")
        meta = await self._read_admin_meta(upload_id, ctx)
        self._validate_admin_meta(meta, temp_file_id, ctx)
        created_at = meta.get("created_at")
        ttl = self.temp_cfg.ttl_seconds
        if check_expiry and (
            type(created_at) not in {int, float} or (ttl and time.time() >= created_at + ttl)
        ):
            raise PermissionDeniedError("Temporary upload has expired.")
        size = meta.get("size")
        if type(size) is not int or not 0 <= size <= self.temp_cfg.shared_max_size_bytes:
            raise InvalidArgumentError("Invalid shared upload size.")
        if meta.get("full_restore") is not True:
            raise PermissionDeniedError("Full restore requires dedicated admin uploads.")
        return meta

    async def cleanup_full_restore_uploads(
        self, temp_file_ids: Sequence[str], ctx: RequestContext
    ) -> None:
        """Delete admin full-restore upload directories after a successful restore."""
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full restore uploads require ROOT.")
        vfs = get_viking_fs()
        for temp_file_id in temp_file_ids:
            upload_id = _parse_full_restore_temp_file_id(temp_file_id)
            if upload_id is None:
                continue
            with suppress(Exception):
                await vfs.remove_files(
                    _admin_full_restore_dir_uri(upload_id),
                    recursive=True,
                    ctx=ctx,
                    auto_pathlock=False,
                )

    async def record_pack_task(
        self, uri: str, task_id: str, ctx: RequestContext, *, lease_ref: dict
    ) -> None:
        """Record the owning user for an OVPack task while holding the upload directory lease."""
        if uri.startswith(f"{BUCKET_TEMP_ROOT}/"):
            ctx = without_view(ctx)
        await get_viking_fs().write_file_bytes(
            f"{uri}/{_OVPACK_TASK_REFS}/{task_id}",
            ctx.user.user_id.encode(),
            ctx=ctx,
            lease_ref=lease_ref,
        )

    @staticmethod
    @asynccontextmanager
    async def _lock_shared_upload_dir(uri: str, ctx: RequestContext):
        if uri.startswith(f"{BUCKET_TEMP_ROOT}/"):
            ctx = without_view(ctx)
        vfs = get_viking_fs()
        guard = PathLockGuard(vfs.async_agfs)
        try:
            await guard.acquire(lambda: vfs.pathlock_tree(uri, ctx=ctx))
            yield guard.lease
        finally:
            await guard.close()

    async def _save_local(self, upload_file: Any, ctx: RequestContext) -> str:
        config = get_openviking_config()
        temp_dir = config.storage.get_upload_temp_dir()
        await asyncio.to_thread(self._cleanup_local_temp_files, temp_dir)

        file_ext = Path(upload_file.filename).suffix if upload_file.filename else ".tmp"
        temp_filename = f"upload_{uuid.uuid4().hex}{file_ext}"
        temp_file_path = temp_dir / temp_filename

        total = 0
        f = await asyncio.to_thread(_open_binary_for_write, temp_file_path)
        try:
            while True:
                chunk = await upload_file.read(_CHUNK_SIZE)
                if not chunk:
                    break
                total += len(chunk)
                if total > self.temp_cfg.shared_max_size_bytes:
                    with suppress(FileNotFoundError):
                        await asyncio.to_thread(temp_file_path.unlink)
                    raise InvalidArgumentError(
                        f"Upload exceeds size limit ({self.temp_cfg.shared_max_size_bytes} bytes)."
                    )
                await asyncio.to_thread(f.write, chunk)
        finally:
            await asyncio.to_thread(_close_file, f)

        meta_path = temp_dir / f"{temp_filename}.ov_upload.meta"
        meta = {
            "original_filename": upload_file.filename,
            "upload_time": time.time(),
            "account": ctx.account_id,
            "user": ctx.user.user_id,
        }
        await asyncio.to_thread(_write_json, meta_path, meta)

        return temp_filename

    async def _save_shared(self, upload_file: Any, ctx: RequestContext) -> str:
        temp_path, total_size = await _stream_upload_to_local_temp(
            upload_file, self.temp_cfg.shared_max_size_bytes
        )
        upload_id = _new_shared_upload_id()
        temp_file_id = f"shared_{upload_id}"
        upload_dir = _shared_upload_dir_uri(ctx.user.user_id, upload_id)
        content_uri = f"{upload_dir}/content"
        meta_uri = f"{upload_dir}/meta"
        meta = {
            "version": 3,
            "temp_file_id": temp_file_id,
            "account": ctx.account_id,
            "user": ctx.user.user_id,
            "original_filename": upload_file.filename or "",
            "content_type": getattr(upload_file, "content_type", None),
            "file_ext": Path(upload_file.filename or "").suffix,
            "size": total_size,
            "storage_uri": content_uri,
            "created_at": time.time(),
        }

        vfs = get_viking_fs()
        try:
            chunk_count = await write_shared_upload_from_file(
                vfs,
                content_uri,
                temp_path,
                total_size,
                ctx,
            )
            if chunk_count > 0:
                meta["chunk_count"] = chunk_count
                meta["chunk_size"] = _SHARED_STORAGE_CHUNK_SIZE
            await vfs.write_file(
                meta_uri,
                json.dumps(meta, ensure_ascii=False),
                ctx=ctx,
                auto_pathlock=False,
            )
            await self._maybe_trigger_temp_cleanup(ctx)
            return temp_file_id
        except Exception:
            with suppress(Exception):
                await vfs.remove_files(
                    upload_dir,
                    recursive=True,
                    ctx=ctx,
                    auto_pathlock=False,
                )
            raise
        finally:
            with suppress(FileNotFoundError):
                await asyncio.to_thread(os.unlink, temp_path)

    async def _save_admin_full_restore(self, upload_file: Any, ctx: RequestContext) -> str:
        temp_path, total_size = await _stream_upload_to_local_temp(
            upload_file, self.temp_cfg.shared_max_size_bytes
        )
        upload_id = uuid.uuid4().hex
        temp_file_id = f"{_FULL_RESTORE_PREFIX}{upload_id}"
        upload_dir = _admin_full_restore_dir_uri(upload_id)
        content_uri = f"{upload_dir}/content"
        meta_uri = f"{upload_dir}/meta"
        meta = {
            "version": 3,
            "temp_file_id": temp_file_id,
            "account": ctx.account_id,
            "user": ctx.user.user_id,
            "original_filename": upload_file.filename or "",
            "content_type": getattr(upload_file, "content_type", None),
            "file_ext": Path(upload_file.filename or "").suffix,
            "size": total_size,
            "storage_uri": content_uri,
            "full_restore": True,
            "created_at": time.time(),
        }

        vfs = get_viking_fs()
        try:
            chunk_count = await write_shared_upload_from_file(
                vfs,
                content_uri,
                temp_path,
                total_size,
                ctx,
            )
            if chunk_count > 0:
                meta["chunk_count"] = chunk_count
                meta["chunk_size"] = _SHARED_STORAGE_CHUNK_SIZE
            await vfs.write_file(
                meta_uri,
                json.dumps(meta, ensure_ascii=False),
                ctx=ctx,
                auto_pathlock=False,
            )
            return temp_file_id
        except Exception:
            with suppress(Exception):
                await vfs.remove_files(
                    upload_dir,
                    recursive=True,
                    ctx=ctx,
                    auto_pathlock=False,
                )
            raise
        finally:
            with suppress(FileNotFoundError):
                await asyncio.to_thread(os.unlink, temp_path)

    async def _maybe_trigger_temp_cleanup(self, ctx: RequestContext) -> None:
        """Trigger the day-bucket TTL task at most once per user per UTC day."""
        if self.temp_cfg.ttl_seconds == 0:
            return
        try:
            vfs = get_viking_fs()
            marker_uri = f"{BUCKET_TEMP_ROOT}/{ctx.user.user_id}/{_TEMP_TTL_MARKER}"
            today = _utc_day()
            try:
                current = await vfs.read_file(marker_uri, ctx=ctx)
            except Exception as exc:
                if not is_not_found_error(exc):
                    logger.warning(
                        "[TempUpload] temp cleanup marker read failed user=%s",
                        ctx.user.user_id,
                        exc_info=True,
                    )
                    return
                current = b""
            if isinstance(current, bytes):
                current = current.decode("utf-8", errors="ignore")
            if str(current).strip() == today:
                return
            await vfs.write_file(marker_uri, today, ctx=ctx, auto_pathlock=False)
            try:
                service = get_service_or_none()
                if service is None or getattr(service, "task_emitter", None) is None:
                    raise RuntimeError("OpenViking service is unavailable")
                days = max(1, math.ceil(self.temp_cfg.ttl_seconds / 86400))
                await service.task_emitter.emit_directory_expire(
                    ctx,
                    target=DirectoryTaskTarget.TEMP,
                    older_than=f"{days}d",
                )
            except ConflictError:
                return
            except Exception:
                with suppress(Exception):
                    await vfs.remove_files(marker_uri, ctx=ctx, auto_pathlock=False)
                raise
        except Exception:
            logger.warning(
                "[TempUpload] temp cleanup trigger failed user=%s",
                ctx.user.user_id,
                exc_info=True,
            )

    def _resolve_local(self, temp_file_id: str, ctx: RequestContext) -> ResolvedTempUpload:
        upload_temp_dir = get_openviking_config().storage.get_upload_temp_dir()
        if not temp_file_id or temp_file_id in {".", ".."}:
            raise PermissionDeniedError(
                "HTTP server only accepts regular files from the upload temp directory."
            )
        raw_name = Path(temp_file_id)
        if raw_name.name != temp_file_id or "/" in temp_file_id or "\\" in temp_file_id:
            raise PermissionDeniedError(
                "HTTP server only accepts temp_file_id values issued from the upload temp directory."
            )

        raw_path = upload_temp_dir / temp_file_id
        if raw_path.is_symlink():
            raise PermissionDeniedError(
                "HTTP server only accepts regular files from the upload temp directory."
            )

        try:
            resolved_path = raw_path.resolve(strict=True)
        except (FileNotFoundError, OSError) as exc:
            raise PermissionDeniedError(
                "HTTP server only accepts regular files from the upload temp directory."
            ) from exc

        upload_root = upload_temp_dir.resolve()
        try:
            resolved_path.relative_to(upload_root)
        except ValueError as exc:
            raise PermissionDeniedError(
                "HTTP server only accepts temp_file_id values issued from the upload temp directory."
            ) from exc

        if not resolved_path.is_file():
            raise PermissionDeniedError(
                "HTTP server only accepts regular files from the upload temp directory."
            )

        meta_path = upload_temp_dir / f"{temp_file_id}.ov_upload.meta"
        meta = _read_upload_meta(meta_path)
        if meta is None:
            # Dev/root callers may still use pre-owner local temp files; real
            # user uploads always have owner metadata written by _save_local.
            if ctx.role != Role.ROOT:
                raise PermissionDeniedError(
                    "Temporary upload does not belong to current account."
                )
        elif (
            meta.get("account") != ctx.account_id
            or meta.get("user") != ctx.user.user_id
        ):
            raise PermissionDeniedError(
                "Temporary upload does not belong to current account."
            )
        original_filename = meta.get("original_filename") if meta else None
        return ResolvedTempUpload(
            mode="local",
            temp_file_id=temp_file_id,
            original_filename=original_filename,
            local_path=str(resolved_path),
        )

    async def _resolve_shared(
        self,
        temp_file_id: str,
        upload_id: str,
        ctx: RequestContext,
        *,
        _shared_meta: dict[str, Any] | None = None,
    ) -> ResolvedTempUpload:
        meta = (
            _shared_meta
            if _shared_meta is not None
            else await self._read_shared_meta(upload_id, ctx)
        )
        self._validate_shared_meta(meta, temp_file_id, ctx)

        content_uri = meta["storage_uri"]
        chunk_count = self._shared_chunk_count(meta)
        vfs = get_viking_fs()
        probe_uri = f"{content_uri}/0" if chunk_count > 0 else content_uri
        if _shared_meta is None and not await vfs.exists(probe_uri, ctx=ctx):
            raise PermissionDeniedError("Temporary upload is invalid: content missing.")

        file_ext = meta.get("file_ext") or ".tmp"
        temp_path = await asyncio.to_thread(
            _create_temp_file, prefix="ov_shared_upload_", suffix=file_ext
        )
        try:
            await copy_shared_upload_to_file(
                vfs,
                content_uri,
                temp_path,
                ctx,
                chunk_count=chunk_count,
            )
        except BaseException as exc:
            with suppress(FileNotFoundError):
                await asyncio.to_thread(os.unlink, temp_path)
            if is_not_found_error(exc):
                raise PermissionDeniedError(
                    "Temporary upload is invalid: content missing."
                ) from exc
            raise
        return ResolvedTempUpload(
            mode="shared",
            temp_file_id=temp_file_id,
            original_filename=meta.get("original_filename") or None,
            local_path=temp_path,
        )

    async def _resolve_admin_full_restore(
        self,
        temp_file_id: str,
        upload_id: str,
        ctx: RequestContext,
    ) -> ResolvedTempUpload:
        meta = await self._read_admin_meta(upload_id, ctx)
        self._validate_admin_meta(meta, temp_file_id, ctx)

        content_uri = meta["storage_uri"]
        chunk_count = self._shared_chunk_count(meta)
        vfs = get_viking_fs()
        probe_uri = f"{content_uri}/0" if chunk_count > 0 else content_uri
        if not await vfs.exists(probe_uri, ctx=ctx):
            raise PermissionDeniedError("Temporary upload is invalid: content missing.")

        file_ext = meta.get("file_ext") or ".tmp"
        temp_path = await asyncio.to_thread(
            _create_temp_file, prefix="ov_shared_upload_", suffix=file_ext
        )
        try:
            await copy_shared_upload_to_file(
                vfs,
                content_uri,
                temp_path,
                ctx,
                chunk_count=chunk_count,
            )
        except BaseException as exc:
            with suppress(FileNotFoundError):
                await asyncio.to_thread(os.unlink, temp_path)
            if is_not_found_error(exc):
                raise PermissionDeniedError(
                    "Temporary upload is invalid: content missing."
                ) from exc
            raise
        return ResolvedTempUpload(
            mode="shared",
            temp_file_id=temp_file_id,
            original_filename=meta.get("original_filename") or None,
            local_path=temp_path,
        )

    @staticmethod
    def _shared_chunk_count(meta: dict[str, Any]) -> int:
        raw = meta.get("chunk_count")
        if raw is None:
            return 0
        if not isinstance(raw, int) or isinstance(raw, bool) or raw < 0:
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.")
        return raw

    async def _read_shared_meta(self, upload_id: str, ctx: RequestContext) -> dict[str, Any]:
        vfs = get_viking_fs()
        meta_uri = f"{_shared_upload_dir_uri(ctx.user.user_id, upload_id)}/meta"
        try:
            data = json.loads(await vfs.read_file(meta_uri, ctx=ctx))
        except Exception as exc:
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.") from exc
        if not isinstance(data, dict):
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.")
        return data

    async def _read_admin_meta(self, upload_id: str, ctx: RequestContext) -> dict[str, Any]:
        vfs = get_viking_fs()
        meta_uri = f"{_admin_full_restore_dir_uri(upload_id)}/meta"
        try:
            data = json.loads(await vfs.read_file(meta_uri, ctx=ctx))
        except Exception as exc:
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.") from exc
        if not isinstance(data, dict):
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.")
        return data

    def _validate_shared_meta(
        self,
        meta: dict[str, Any],
        temp_file_id: str,
        ctx: RequestContext,
    ) -> None:
        if meta.get("temp_file_id") != temp_file_id:
            raise PermissionDeniedError("Invalid temp_file_id.")
        if meta.get("account") != ctx.account_id:
            raise PermissionDeniedError("Temporary upload does not belong to current account.")
        if meta.get("user") != ctx.user.user_id:
            raise PermissionDeniedError("Temporary upload does not belong to current user.")
        upload_id = _parse_shared_temp_file_id(temp_file_id) or ""
        content_uri = f"{_shared_upload_dir_uri(ctx.user.user_id, upload_id)}/content"
        if meta.get("storage_uri") != content_uri:
            raise PermissionDeniedError("Temporary upload metadata is invalid or missing.")

    def _validate_admin_meta(
        self,
        meta: dict[str, Any],
        temp_file_id: str,
        ctx: RequestContext,
    ) -> None:
        if meta.get("temp_file_id") != temp_file_id:
            raise PermissionDeniedError("Invalid temp_file_id.")
        if ctx.role != Role.ROOT or meta.get("account") != ctx.account_id:
            raise PermissionDeniedError("Temporary upload does not belong to current account.")
        if meta.get("user") != ctx.user.user_id:
            raise PermissionDeniedError("Temporary upload has the wrong owner or role.")
        if meta.get("full_restore") is not True:
            raise PermissionDeniedError("Full restore requires dedicated admin uploads.")

    def _cleanup_local_temp_files(self, temp_dir: Path) -> None:
        if self.temp_cfg.ttl_seconds == 0:
            return
        if not temp_dir.exists():
            return
        now = time.time()
        for file_path in temp_dir.iterdir():
            if not file_path.is_file():
                continue
            file_age = now - file_path.stat().st_mtime
            if file_age > self.temp_cfg.ttl_seconds:
                file_path.unlink(missing_ok=True)
                if not file_path.name.endswith(".ov_upload.meta"):
                    meta_path = temp_dir / f"{file_path.name}.ov_upload.meta"
                    if meta_path.exists():
                        meta_path.unlink(missing_ok=True)
