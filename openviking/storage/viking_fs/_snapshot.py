# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Snapshot/git-like version control mixin for VikingFS."""

import asyncio
import sys
from collections.abc import Awaitable, Callable
from dataclasses import replace
from functools import partial
from typing import Any, Dict, List, Literal, Optional, Union

from openviking.observability.log_safety import safe_uri_for_log, short_hash
from openviking.observability.reporting.facts import report_restored_files
from openviking.pyagfs.exceptions import (
    AGFSInvalidOperationError,
    AGFSNotADirectoryError,
    AGFSNotFoundError,
    AGFSPathNotFoundError,
    AGFSResourceExhaustedError,
    GitConcurrentCommitError,
)
from openviking.server.error_mapping import is_not_found_error, map_exception
from openviking.server.identity import AccessDecision, RequestContext, Role
from openviking.server.skill_history import reject_generic_skill_mutation
from openviking.service.task.domain import TaskPatch
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.service.task.work_index import detach_task_context
from openviking.storage.acl import AclAction
from openviking.storage.viking_fs._base import (
    _prepare_snapshot_diff,
    logger,
)
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)


def _pkg():
    return sys.modules[__package__]


_DERIVED_FILE_NAMES = frozenset({".abstract.md", ".overview.md", ".relations.json"})


class _SnapshotMixin:
    """Snapshot/git-like version control (commit/restore/show/diff/log)."""

    _snapshot_gc_reporter: Optional[Callable[[str, int], Awaitable[None]]] = None

    def set_snapshot_gc_reporter(
        self, reporter: Optional[Callable[[str, int], Awaitable[None]]]
    ) -> None:
        self._snapshot_gc_reporter = reporter

    def _snapshot_read_check_uris(self, uris: List[str], ctx: RequestContext) -> List[str]:
        """Return commit/diff-paths targets that require ordinary read authorization."""
        checked = []
        for uri in uris:
            parts = self._safe_uri_parts(uri)
            if (
                ctx.role == Role.GLOBAL
                and parts[:1] == ["user"]
                and (len(parts) < 2 or parts[1] != ctx.user.user_id)
            ):
                if len(parts) >= 3 and parts[2] in {"memories", "resources", "peers", "skills"}:
                    continue
                raise PermissionDeniedError(
                    "GLOBAL cross-user snapshots require memories/resources/peers/skills",
                    resource=uri,
                )
            checked.append(uri)
        return checked

    def _ensure_snapshot_admin(self, ctx: RequestContext) -> None:
        if ctx.role not in {Role.ROOT, Role.ADMIN}:
            raise PermissionDeniedError(
                "Managing snapshot ignore rules requires an administrator",
                resource=".ovgitignore",
            )

    async def _snapshot_scope_uris(
        self,
        uris: List[str],
        ctx: RequestContext,
    ) -> List[str]:
        """Return each requested snapshot scope and all current descendants."""
        result: List[str] = []
        acl_enabled = await self._acl_enabled(ctx)
        for uri in uris:
            path = self._uri_to_path(uri, ctx=ctx)
            try:
                stat = await self._async_agfs.stat(path)
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
            else:
                if isinstance(stat, dict) and stat.get("isDir", False):
                    entries = await self._async_agfs.tree_directory(
                        path,
                        show_hidden=True,
                        node_limit=None,
                        level_limit=None,
                    )
                    result.extend(
                        self._path_to_uri(entry["path"], ctx=ctx)
                        for entry in entries
                        if self._is_tree_entry_visible(
                            entry,
                            path,
                            ctx,
                            acl_enabled=acl_enabled,
                        )
                    )
            result.append(uri)
        return list(dict.fromkeys(result))

    async def _ensure_restore_plan_access(
        self,
        plan: Dict[str, Any],
        *,
        tree_dir: str,
        ctx: RequestContext,
    ) -> None:
        """Authorize every VFS mutation reported by a restore dry-run."""
        diff = plan["diff"]
        # ACL creation checks may use parents; administrator freezes always check
        # the actual restored files, including currently missing destinations.
        changed_uris = [
            self._tree_path_to_uri(f"{tree_dir}/{item['path']}".strip("/"))
            for item in diff["to_write"]
        ] + [self._tree_path_to_uri(f"{tree_dir}/{path}".strip("/")) for path in diff["to_delete"]]
        await self._ensure_file_changes_allowed(changed_uris, ctx, recursive=True)
        write_targets: List[str] = []
        for item in diff["to_write"]:
            tree_path = f"{tree_dir}/{item['path']}".strip("/")
            uri = self._tree_path_to_uri(tree_path)
            try:
                await self._async_agfs.stat(self._uri_to_path(uri, ctx=ctx))
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
                parent_tree_path = tree_path.rsplit("/", 1)[0]
                write_targets.append(self._tree_path_to_uri(parent_tree_path))
            else:
                write_targets.append(uri)

        delete_targets = [
            self._tree_path_to_uri(f"{tree_dir}/{path}".strip("/")) for path in diff["to_delete"]
        ]
        if write_targets:
            await self._ensure_access_many(
                list(dict.fromkeys(write_targets)),
                ctx,
                action=AclAction.WRITE,
            )
        if delete_targets:
            await self._ensure_access_many(
                list(dict.fromkeys(delete_targets)),
                ctx,
                action=AclAction.WRITE,
            )

    @staticmethod
    def _restore_reindex_context(ctx: RequestContext) -> RequestContext:
        return replace(ctx, bypass_acl=True)

    async def get_gitignore(self, ctx: Optional[RequestContext] = None) -> str:
        """Return the account-level .ovgitignore content, or an empty string if absent.

        Raises ``AGFSInvalidOperationError`` if the stored content is not valid
        UTF-8, mirroring the Rust layer's reject-non-UTF-8 behavior at commit
        time rather than leaking a raw ``UnicodeDecodeError``.
        """
        real_ctx = self._ctx_or_default(ctx)
        self._ensure_snapshot_admin(real_ctx)
        path = self._gitignore_agfs_path(real_ctx)
        try:
            raw = await self._async_agfs.read(path, 0, -1)
        except Exception as exc:
            if is_not_found_error(exc):
                return ""
            mapped = map_exception(exc, resource=path)
            if mapped is not None:
                raise mapped from exc
            raise
        if isinstance(raw, bytes):
            data = raw
        elif raw is not None and hasattr(raw, "content"):
            data = raw.content
        else:
            data = b""
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AGFSInvalidOperationError(
                f"invalid ignore file {path}: must be UTF-8: {exc}"
            ) from exc

    async def set_gitignore(
        self,
        content: str,
        ctx: Optional[RequestContext] = None,
    ) -> None:
        """Write the account-level .ovgitignore control file without semantic indexing.

        Validates the size limit up front so a too-large file can never be
        persisted only to make every later ``commit`` fail. Syntax (negation,
        escaping) is still validated at commit time by the Rust layer.
        """
        if not isinstance(content, str):
            raise TypeError("content must be a string")
        real_ctx = self._ctx_or_default(ctx)
        self._ensure_snapshot_admin(real_ctx)
        path = self._gitignore_agfs_path(real_ctx)
        data = content.encode("utf-8")
        if len(data) > self._OVGITIGNORE_MAX_BYTES:
            raise AGFSInvalidOperationError(
                f"ignore file too large: {path} is {len(data)} bytes, "
                f"limit {self._OVGITIGNORE_MAX_BYTES} bytes"
            )
        await self._ensure_parent_dirs(path, ctx=ctx)
        try:
            await self._async_agfs.write(path, data)
        finally:
            # The backend may fail after a partial write. Never let a cached
            # ignore file survive any attempted mutation.
            read_cache = getattr(self, "_read_cache", None)
            if read_cache is not None:
                read_cache.invalidate(path)

    async def delete_gitignore(self, ctx: Optional[RequestContext] = None) -> None:
        """Delete the account-level .ovgitignore control file. Missing is success."""
        real_ctx = self._ctx_or_default(ctx)
        self._ensure_snapshot_admin(real_ctx)
        path = self._gitignore_agfs_path(real_ctx)
        try:
            await self._async_agfs.rm(path, recursive=False)
        except Exception as exc:
            if is_not_found_error(exc):
                return
            mapped = map_exception(exc, resource=path)
            if mapped is not None:
                raise mapped from exc
            raise
        finally:
            # Missing means the file may have been removed outside this
            # process; a stale cached copy must not survive that path either.
            read_cache = getattr(self, "_read_cache", None)
            if read_cache is not None:
                read_cache.invalidate(path)

    async def commit(
        self,
        *,
        message: str,
        paths: Optional[List[str]] = None,
        branch: str = "main",
        author_name: Optional[str] = None,
        author_email: Optional[str] = None,
        ctx: Optional[RequestContext] = None,
        lease_ref: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Create a git snapshot of the account's tree.

        Args:
            message: Commit message.
            paths: Optional list of ``viking://`` URIs to scope the commit to;
                entries may be files or directories. Directories are expanded
                recursively with the snapshot pruning rules applied. ``None``
                (default) enumerates the whole account tree. An empty list is
                forwarded as an explicit empty path list (no file changes). A
                path that exists in neither the VFS nor the previous snapshot
                logs a warning and is treated as a no-op deletion.
            branch: Branch to advance. Defaults to ``"main"``.
            author_name / author_email: Override the default bot author.
            ctx: Request context (provides ``account_id``).
            lease_ref: Existing content lease whose ownership the snapshot shares.

        Returns:
            Dict with ``result`` (``"created"`` / ``"noop"``) and ``commit_oid``.
            When ``result == "created"`` it also includes ``changed`` (paths
            added/updated/removed). Both variants include ``ignored``: the
            number of candidate paths skipped by the account ``.ovgitignore``
            rules (system pruning is not counted). Noop omits ``changed``.
            The first commit creates a valid snapshot even with no file changes.
        """
        real_ctx = self._ctx_or_default(ctx)
        account = real_ctx.account_id
        if real_ctx.role != Role.ROOT and paths is None:
            raise PermissionDeniedError(
                "Snapshot commit requires explicit paths",
                resource="viking://",
            )
        if paths is None:
            tree_paths: Optional[List[str]] = None
        else:
            tree_paths = [self._uri_to_tree_path(p, ctx=real_ctx) for p in paths]
        kwargs = {
            "account": account,
            "branch": branch,
            "message": message,
            "paths": tree_paths,
            "author_name": author_name or self._DEFAULT_GIT_AUTHOR_NAME,
            "author_email": author_email or self._DEFAULT_GIT_AUTHOR_EMAIL,
        }
        if real_ctx.role == Role.ROOT or not paths:
            return await self._async_agfs.run("git_commit", **kwargs)
        read_uris = self._snapshot_read_check_uris(paths, real_ctx)

        from openviking.storage.errors import LockAcquisitionError, ResourceBusyError

        # Lock by current state: Tree for a directory, Exact for a file. With
        # the filesystem PathLock provider a missing target gets no lock: a
        # Tree token there is stored as `{target}/.path.ovlock`, which creates
        # the target as a directory, and an Exact sidecar creates a missing
        # parent chain (#4966). Nothing is read under a missing name; the
        # commit only records its deletion. If another writer recreates the
        # name meanwhile the snapshot may miss it or read a partially written
        # file; the next commit records the final content. Logical-path
        # providers keep tokens off the filesystem and can lock missing targets.
        missing_kind = self._snapshot_missing_target_lock_kind()
        lock_requests: List[Dict[str, str]] = []
        tree_roots: List[str] = []
        for path in sorted(
            {self._uri_to_path(uri, ctx=real_ctx) for uri in paths},
            key=lambda value: (value.count("/"), value),
        ):
            if any(path == root or path.startswith(f"{root.rstrip('/')}/") for root in tree_roots):
                continue
            try:
                stat = await self._async_agfs.stat(path)
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
                if missing_kind is not None:
                    tree_roots.append(path)
                    lock_requests.append({"path": path, "kind": missing_kind})
                continue
            if isinstance(stat, dict) and stat.get("isDir", False):
                tree_roots.append(path)
                lock_requests.append({"path": path, "kind": "tree"})
            else:
                lock_requests.append({"path": path, "kind": "exact"})
        lease = None
        if lock_requests:
            try:
                lock_options = {"owner_lease_ref": lease_ref} if lease_ref is not None else {}
                lease = await self._async_agfs.pathlock_acquire_batch(lock_requests, **lock_options)
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    "A snapshot path is being processed",
                    uri=paths[0],
                ) from exc
        try:
            scope_uris = await self._snapshot_scope_uris(read_uris, real_ctx)
            await self._ensure_access_many(scope_uris, real_ctx, action=AclAction.READ)
            return await self._async_agfs.run("git_commit", **kwargs)
        finally:
            if lease is not None:
                await self._async_agfs.pathlock_release(lease)

    def _snapshot_missing_target_lock_kind(self) -> Optional[str]:
        """Logical-path providers can protect a missing commit target with a Tree lock."""
        mode = self._async_agfs.pathlock_handle_mode()
        if mode == "logical_path":
            return "tree"
        if mode == "lock_path":
            return None
        raise ValueError(f"Unknown PathLock handle mode: {mode!r}")

    async def _ensure_delete_plan_access(self, plan: List[dict], ctx: RequestContext) -> None:
        paths = {path for entry in plan for path in entry["changed_paths"]}
        if ctx.role == Role.USER:
            for path in paths:
                parts = path.split("/", 2)
                if len(parts) >= 2 and parts[0] == "user" and parts[1] != ctx.user.user_id:
                    raise PermissionDeniedError(
                        "Snapshot contains changes the current user cannot delete",
                        resource="viking://",
                    )

        for path in paths:
            reject_generic_skill_mutation(self._tree_path_to_uri(path), "snapshot delete")
        if ctx.role != Role.USER:
            return

        write_targets = set()
        for path in paths:
            candidate = path
            while candidate:
                uri = self._tree_path_to_uri(candidate)
                try:
                    stat = await self._async_agfs.stat(self._uri_to_path(uri, ctx=ctx))
                except (AGFSNotADirectoryError, NotADirectoryError):
                    pass  # A directory in the historical path has become a file.
                except Exception as exc:
                    if not is_not_found_error(exc):
                        raise
                else:
                    if candidate == path or stat.get("isDir"):
                        write_targets.add(uri)
                        break
                candidate = candidate.rpartition("/")[0]
            else:
                write_targets.add("viking://")
        await self._ensure_access_many(sorted(write_targets), ctx, action=AclAction.WRITE)

    async def delete_snapshots(
        self, *, commit_ids: List[str], dry_run: bool = False, ctx: Optional[RequestContext] = None
    ) -> Dict[str, Any]:
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role not in {Role.ROOT, Role.ADMIN, Role.USER}:
            raise PermissionDeniedError("This role cannot delete snapshots", resource="viking://")
        kwargs = {"account": real_ctx.account_id, "commit_ids": commit_ids}
        reporter = self._snapshot_gc_reporter
        for attempt in range(3):
            result = await self._async_agfs.run("git_delete", **kwargs, dry_run=True)
            await self._ensure_delete_plan_access(result["plan"], real_ctx)
            if dry_run:
                break
            try:
                apply_args = {
                    **kwargs,
                    "dry_run": False,
                    "expected_overlay_root": result["overlay_root"],
                }
                if reporter is None:
                    result = await self._async_agfs.run("git_delete", **apply_args)
                else:
                    # A cancelled request can still commit inside the native binding.
                    # Finish the registration before propagating that cancellation.
                    result = await run_to_completion(
                        partial(self._delete_and_report_snapshot_gc, apply_args, reporter)
                    )
                break
            except GitConcurrentCommitError:
                if attempt == 2:
                    raise
        response = {
            "result": result["result"],
            "deleted": result["deleted"],
            "reparented": result["reparented"],
            "reclaim_after": result["reclaim_after"],
        }
        if dry_run:
            response["changed_paths"] = {
                entry["commit"]: len(entry["changed_paths"]) for entry in result["plan"]
            }
        return response

    async def _delete_and_report_snapshot_gc(
        self, apply_args: Dict[str, Any], reporter: Callable[[str, int], Awaitable[None]]
    ) -> Dict[str, Any]:
        result = await self._async_agfs.run("git_delete", **apply_args, external_gc=True)
        if result["gc_enabled"]:
            # The overlay is already committed. Retry only the scheduling write.
            for attempt in range(3):
                try:
                    await reporter(apply_args["account"], result["reclaim_after"])
                    break
                except Exception as exc:
                    if attempt == 2:
                        logger.error(
                            "Failed to schedule snapshot GC after committed delete",
                            extra={
                                "account_hash": short_hash(apply_args["account"]),
                                "reclaim_after": result["reclaim_after"],
                                "error_type": type(exc).__name__,
                            },
                        )
                    else:
                        await asyncio.sleep(0.05 * (2**attempt))
        return result

    async def restore(
        self,
        *,
        project_dir: Optional[str] = None,
        source_commit: str,
        branch: str = "main",
        dry_run: bool = False,
        message: Optional[str] = None,
        author_name: Optional[str] = None,
        author_email: Optional[str] = None,
        ctx: Optional[RequestContext] = None,
        allow_missing_source: bool = False,
        lease_ref: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Restore a project subtree to the state at ``source_commit``.

        Generates a new commit whose parent is the current HEAD (not the
        source commit) and writes the diff through the VFS. Paths outside
        ``project_dir`` are left untouched.

        Args:
            project_dir: ``viking://`` URI of the subtree, e.g.
                ``"viking://resources/proj_a"``. May also be passed as a
                short form like ``"resources/proj_a"``. Trailing slashes are
                stripped. Internal scopes are rejected with ``ValueError``.
                If None, restore the entire tree.
            source_commit: 40-hex OID, branch name, or full ref path.
            branch: Branch to advance. Defaults to ``"main"``.
            dry_run: If True, returns the planned diff without writing.
            message: Optional commit message; defaults to a generated string.
            author_name / author_email: Override the default bot author.
            ctx: Request context (provides ``account_id``).
            allow_missing_source: Restore an absent source subtree as empty.
                Existing source files remain invalid directory targets.
            lease_ref: Existing content lease shared during restore writeback.
                The caller schedules indexing from returned paths (or partial-error
                paths) after releasing this lease.

        Returns:
            Dict containing ``result`` (``"applied"`` / ``"noop"`` / ``"dry_run"``)
            and corresponding oid / diff fields. When an ``Applied`` result has
            vector side-effects, a ``task_id`` is included for polling the
            background reindex via ``GET /api/v1/tasks/{task_id}``.

        After an ``Applied`` result, this method schedules background vector
        maintenance for the affected paths via :class:`ReindexExecutor`:
        directory markers (``.abstract.md`` / ``.overview.md``) recompute or
        delete only that directory's L0/L1 vector; source files reindex (write)
        or delete (removal) their DETAIL vector. ``.relations.json`` has no
        vector side-effect. The rebuild is tracked as a single task
        (``snapshot_restore_reindex``); per-path failures are logged and do not
        block the return value. The task reaches ``completed`` only after each
        affected vector has been written to (or deleted from) the index, so
        polling ``task_id`` to ``completed`` guarantees subsequent ``find``
        reads see the restored state.
        """
        real_ctx = self._ctx_or_default(ctx)
        account = real_ctx.account_id
        acl_project_dir: Optional[str] = None
        if real_ctx.role != Role.ROOT:
            if project_dir is None:
                raise PermissionDeniedError(
                    "Snapshot restore requires an explicit project_dir",
                    resource="viking://",
                )
            acl_project_dir = project_dir
        tree_dir: Optional[str]
        if project_dir is None:
            tree_dir = None
        else:
            tree_dir = self._uri_to_tree_path(project_dir, ctx=real_ctx).rstrip("/")
            if not tree_dir:
                raise ValueError(f"project_dir must not be empty: {project_dir!r}")
        # Build kwargs dynamically, only include project_dir if it's not None
        kwargs = {
            "account": account,
            "branch": branch,
            "source_commit": source_commit,
            "dry_run": dry_run,
            "message": message,
            "author_name": author_name or self._DEFAULT_GIT_AUTHOR_NAME,
            "author_email": author_email or self._DEFAULT_GIT_AUTHOR_EMAIL,
        }
        if tree_dir is not None:
            kwargs["project_dir"] = tree_dir
        if allow_missing_source:
            kwargs["allow_missing_source"] = True
        # ROOT is used by the local, unauthenticated deployment mode and by
        # trusted internal callers. Keep its existing dry-run path unchanged.
        if dry_run and real_ctx.role == Role.ROOT:
            return await self._async_agfs.run("git_restore", **kwargs)
        # A dry run only computes a plan; it must not take the tree lock,
        # which would recreate a deleted project_dir to hold lock metadata.
        if dry_run:
            assert acl_project_dir is not None
            await self._ensure_access(acl_project_dir, real_ctx)
            plan = await self._async_agfs.run("git_restore", **kwargs)
            await self._ensure_restore_plan_access(plan, tree_dir=tree_dir or "", ctx=real_ctx)
            return plan

        from openviking.pyagfs.exceptions import GitRestoreWritebackPartialError
        from openviking.storage.errors import LockAcquisitionError, ResourceBusyError

        # Serialize the writeback against concurrent VFS mutations on the same
        # subtree. A scoped restore tree-locks project_dir; a full restore
        # (project_dir is None) locks the account root so only one restore runs
        # per account at a time. The lock covers only the writeback — the
        # background reindex is scheduled after release, otherwise its per-path
        # child locks would conflict with this tree lock.
        lock_path = (
            self._uri_to_path(project_dir, ctx=real_ctx)
            if project_dir is not None
            else f"/local/{account}"
        )
        partial_exc: Optional[GitRestoreWritebackPartialError] = None
        policies = getattr(self, "_data_policy_service", None)
        has_frozen_files = policies is not None and await policies.has_frozen_files(
            real_ctx, project_dir or "viking://", recursive=True
        )
        try:
            lock_options = {"owner_lease_ref": lease_ref} if lease_ref is not None else {}
            lease = await self._async_agfs.pathlock_acquire_tree(lock_path, **lock_options)
        except LockAcquisitionError:
            raise ResourceBusyError(
                f"Resource is being processed: {project_dir or '*'}",
                uri=project_dir or "*",
            )

        try:
            if acl_project_dir is not None or has_frozen_files:
                if acl_project_dir is not None:
                    await self._ensure_access(acl_project_dir, real_ctx)
                plan = await self._async_agfs.run(
                    "git_restore",
                    **{**kwargs, "dry_run": True},
                )
                await self._ensure_restore_plan_access(
                    plan,
                    tree_dir=tree_dir or "",
                    ctx=real_ctx,
                )
            try:
                try:
                    result = await self._async_agfs.run(
                        "git_restore", **kwargs, ctx=self._pathlock_fs_ctx(real_ctx, lease)
                    )
                finally:
                    # git_restore writes directly through AGFS and may leave a
                    # partial writeback before raising. Invalidate after every
                    # non-dry-run attempt, including failures.
                    read_cache = getattr(self, "_read_cache", None)
                    if read_cache is not None:
                        if project_dir is None:
                            # A whole-account restore cannot affect another
                            # account's cached bodies on this instance.
                            read_cache.invalidate_prefix(f"/local/{real_ctx.account_id}")
                        else:
                            tree_uri = self._tree_path_to_uri(tree_dir or "")
                            read_cache.invalidate_prefix(
                                self._uri_to_path(tree_uri, ctx=real_ctx)
                            )
            except GitRestoreWritebackPartialError as exc:
                # The ref already advanced — capture the exception and
                # finish the lock scope cleanly. Reindex scheduling and
                # re-raise happen below, outside the tree lock.
                partial_exc = exc
                result = None
        finally:
            await self._async_agfs.pathlock_release(lease)

        if partial_exc is not None:
            if lease_ref is not None:
                raise partial_exc
            # HEAD has moved forward but some VFS writes/deletes failed.
            # Still schedule reindex for the paths that *did* reach the VFS so
            # the vector index doesn't stay stale, then re-raise so the caller
            # learns about the partial failure (and can inspect failed_writes
            # / failed_deletes / task_id on the exception).
            try:
                partial_exc.task_id = await self._schedule_restore_reindex_for_paths(
                    written_paths=partial_exc.written_paths,
                    deleted_paths=partial_exc.deleted_paths,
                    project_dir=project_dir,
                    real_ctx=real_ctx,
                )
            except Exception as _log_error:
                logger.error(
                    "git restore partial: reindex scheduling failed; HEAD advanced but reindex was not queued error_type=%s",
                    type(_log_error).__name__,
                )
            raise partial_exc

        # Shared-lease callers start indexing after their outer content lock is released.
        if result.get("result") != "applied" or lease_ref is not None:
            return result

        written = list(result.get("written_paths") or [])
        deleted = list(result.get("deleted_paths") or [])
        if written or deleted:
            try:
                task_id = await self._schedule_restore_reindex_for_paths(
                    written_paths=written,
                    deleted_paths=deleted,
                    project_dir=project_dir,
                    real_ctx=real_ctx,
                )
                if task_id is not None:
                    result["task_id"] = task_id
            except Exception as _log_error:
                logger.info(
                    "git restore reindex task creation failed; falling back to fire-and-forget rebuild error_type=%s",
                    type(_log_error).__name__,
                )
                self._schedule_vector_rebuild(
                    written=written,
                    deleted=deleted,
                    ctx=self._restore_reindex_context(real_ctx),
                )
        return result

    async def _schedule_restore_reindex_for_paths(
        self,
        *,
        written_paths: List[str],
        deleted_paths: List[str],
        project_dir: Optional[str],
        real_ctx: RequestContext,
    ) -> Optional[str]:
        """Classify ``written``/``deleted`` paths into vector tasks and queue
        them as a single tracked background rebuild. Returns the task id, or
        ``None`` if there is nothing to do.

        Shared by the applied path and the partial-writeback recovery path —
        both schedule reindex for paths that actually reached the VFS.
        """
        if not written_paths and not deleted_paths:
            return None
        tasks = self._collect_restore_vector_tasks(written_paths, deleted_paths)
        if not tasks:
            report_restored_files(written_paths, deleted_paths, self._tree_path_to_uri, real_ctx)
            return None

        from openviking.service.task.tracker import get_task_tracker

        tracker = get_task_tracker()
        task = await tracker.create(
            "snapshot_restore_reindex",
            resource_id=project_dir or "*",
            account_id=real_ctx.account_id,
            user_id=real_ctx.user.user_id,
        )
        await tracker.patch_task(
            task.task_id,
            TaskPatch(stage="queued"),
            account_id=real_ctx.account_id,
            user_id=real_ctx.user.user_id,
        )
        background = asyncio.create_task(
            self._run_restore_rebuild_tracked(task.task_id, tasks, real_ctx),
            name=f"vikingfs-git-restore-reindex:{task.task_id}",
        )
        self._background_tasks.add(background)
        background.add_done_callback(self._background_tasks.discard)
        report_restored_files(written_paths, deleted_paths, self._tree_path_to_uri, real_ctx, task)
        return task.task_id

    async def show(
        self,
        target_ref: str,
        *,
        path: Optional[str] = None,
        max_blob_bytes: Optional[int] = None,
        ctx: Optional[RequestContext] = None,
    ) -> Union[Dict[str, Any], bytes]:
        """Read a commit's metadata or a single blob.

        ``path=None`` returns the commit metadata dict (oid, tree, parents,
        author, committer, message). ``path=str`` returns the blob bytes
        directly, stripping the oid/size envelope returned by the binding.
        """
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role != Role.ROOT and path is None:
            raise PermissionDeniedError(
                "Snapshot show requires an explicit path",
                resource="viking://",
            )
        if path is not None:
            await self._ensure_access(path, real_ctx)
        account = real_ctx.account_id
        tree_path = self._uri_to_tree_path(path, ctx=real_ctx) if path else None
        kwargs: Dict[str, Any] = {
            "account": account,
            "target_ref": target_ref,
            "path": tree_path,
        }
        if max_blob_bytes is not None:
            kwargs["max_blob_bytes"] = max_blob_bytes
        resp = await self._async_agfs.run("git_show", **kwargs)
        if path is not None and isinstance(resp, dict) and "bytes" in resp:
            return resp["bytes"]
        return resp

    async def show_blob_raw(
        self,
        target_ref: str,
        *,
        path: str,
        ctx: Optional[RequestContext] = None,
    ) -> Dict[str, Any]:
        """Read an authorized path at a fixed commit, retaining blob and commit metadata.

        ``target_ref`` accepts a commit, branch, or tag; ``path`` is a Viking URI.
        Returns ``oid`` (blob ID), ``size``, ``bytes``, ``commit_oid``, and
        ``commit_time_seconds`` (committer Unix seconds, not file modification time).
        Access is checked before resolving the ref; missing commits or paths propagate.
        A missing tree path carries whether it was a file in the first parent.
        """
        real_ctx = self._ctx_or_default(ctx)
        await self._ensure_access(path, real_ctx)
        account = real_ctx.account_id
        tree_path = self._uri_to_tree_path(path, ctx=real_ctx)
        commit = await self._async_agfs.run(
            "git_show", account=account, target_ref=target_ref, path=None
        )
        # Pin moving refs so the content and timestamp always describe the same commit.
        commit_oid = commit["oid"]
        try:
            resp = await self._async_agfs.run(
                "git_show",
                account=account,
                target_ref=commit_oid,
                path=tree_path,
            )
        except AGFSPathNotFoundError as exc:
            first_parent = next(iter(commit["parents"]), None)
            exc.deleted_file = first_parent is not None and await self._async_agfs.run(
                "git_path_is_file", account=account, commit_oid=first_parent, path=tree_path
            )
            raise
        if not isinstance(resp, dict) or "bytes" not in resp:
            raise TypeError(
                f"git_show returned unexpected shape for blob path: {type(resp).__name__}"
            )
        return {
            **resp,
            "commit_oid": commit_oid,
            "commit_time_seconds": commit["committer"]["time_seconds"],
        }

    async def diff(
        self,
        *,
        path: str,
        from_ref: Optional[str],
        to_ref: str,
        raw: bool = True,
        ctx: Optional[RequestContext] = None,
    ) -> Dict[str, Any]:
        """Return a unified text diff for one path between two snapshots."""
        real_ctx = self._ctx_or_default(ctx)
        await self._ensure_access(path, real_ctx)

        account = real_ctx.account_id
        tree_path = self._uri_to_tree_path(path, ctx=real_ctx)
        from_meta: Optional[Dict[str, Any]] = None
        if from_ref:
            try:
                from_meta = await self._async_agfs.run(
                    "git_show",
                    account=account,
                    target_ref=from_ref,
                    path=None,
                )
            except AGFSNotFoundError as exc:
                raise NotFoundError(from_ref, "git_ref") from exc
        try:
            to_meta = await self._async_agfs.run(
                "git_show",
                account=account,
                target_ref=to_ref,
                path=None,
            )
        except AGFSNotFoundError as exc:
            raise NotFoundError(to_ref, "git_ref") from exc

        from_oid = str(from_meta.get("oid", from_ref)) if isinstance(from_meta, dict) else ""
        to_oid = str(to_meta.get("oid", to_ref)) if isinstance(to_meta, dict) else to_ref

        async def read_optional(ref: str) -> Optional[bytes]:
            try:
                response = await self._async_agfs.run(
                    "git_show",
                    account=account,
                    target_ref=ref,
                    path=tree_path,
                    max_blob_bytes=_pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES,
                )
            except AGFSPathNotFoundError:
                return None
            except AGFSResourceExhaustedError as exc:
                raise ResourceExhaustedError(
                    f"snapshot diff file size limit exceeded "
                    f"({_pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES} bytes)",
                    details={"limit_bytes": _pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES, "path": path},
                ) from exc
            if not isinstance(response, dict) or "bytes" not in response:
                raise TypeError(
                    f"git_show returned unexpected blob response: {type(response).__name__}"
                )
            return response["bytes"]

        before_bytes = await read_optional(from_oid) if from_ref else None
        after_bytes = await read_optional(to_oid)
        if before_bytes is None and after_bytes is None:
            raise NotFoundError(path, "git_blob")

        for value in (before_bytes, after_bytes):
            if value is not None and len(value) > _pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES:
                raise ResourceExhaustedError(
                    f"snapshot diff file size limit exceeded ({_pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES} bytes)",
                    details={"limit_bytes": _pkg().SNAPSHOT_DIFF_MAX_FILE_BYTES, "path": path},
                )

        if not raw:
            from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

            def visible_content(value: Optional[bytes]) -> Optional[bytes]:
                if value is None:
                    return None
                try:
                    text = value.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise InvalidArgumentError("raw=false requires UTF-8 snapshot content") from exc
                return MemoryFileUtils.read(text, uri=path).content.encode("utf-8")

            before_bytes = visible_content(before_bytes)
            after_bytes = visible_content(after_bytes)

        change_type, before, after = await asyncio.to_thread(
            _prepare_snapshot_diff,
            path=path,
            before_bytes=before_bytes,
            after_bytes=after_bytes,
            max_lines=_pkg().SNAPSHOT_DIFF_MAX_LINES,
        )
        try:
            diff_text = await self._async_agfs.run(
                "git_diff_text",
                before=before,
                after=after,
                fromfile=f"{path}@{from_oid}",
                tofile=f"{path}@{to_oid}",
                timeout_ms=_pkg().SNAPSHOT_DIFF_TIMEOUT_MS,
                max_output_bytes=_pkg().SNAPSHOT_DIFF_MAX_OUTPUT_BYTES,
            )
        except AGFSResourceExhaustedError as exc:
            raise ResourceExhaustedError(
                f"snapshot diff output size limit exceeded "
                f"({_pkg().SNAPSHOT_DIFF_MAX_OUTPUT_BYTES} bytes)",
                details={"limit_bytes": _pkg().SNAPSHOT_DIFF_MAX_OUTPUT_BYTES, "path": path},
            ) from exc
        return {
            "path": path,
            "from_commit": from_oid,
            "to_commit": to_oid,
            "change_type": change_type,
            "diff_text": diff_text,
        }

    async def log(
        self,
        *,
        branch: str = "main",
        limit: int = 20,
        offset: int = 0,
        paths: Optional[List[str]] = None,
        ctx: Optional[RequestContext] = None,
    ) -> List[Dict[str, Any]]:
        """Walk back from ``branch``'s HEAD along ``parents[0]`` up to ``limit`` commits.

        Skip ``offset`` matching commits before collecting results. Returns a
        list of commit metadata dicts (same shape as ``show(target_ref)``).
        """
        if limit <= 0:
            return []
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role != Role.ROOT:
            if not paths:
                raise PermissionDeniedError(
                    "Snapshot log requires explicit paths",
                    resource="viking://",
                )
            scope_uris = await self._snapshot_scope_uris(paths, real_ctx)
            await self._ensure_access_many(scope_uris, real_ctx, action=AclAction.READ)
        account = real_ctx.account_id
        tree_paths = (
            None if not paths else [self._uri_to_tree_path(path, ctx=real_ctx) for path in paths]
        )
        return await self._async_agfs.run(
            "git_log",
            account=account,
            branch=branch,
            limit=limit,
            offset=offset,
            paths=tree_paths,
        )

    async def diff_paths(
        self,
        *,
        dirs: List[str],
        base: Optional[str],
        head: str,
        ctx: Optional[RequestContext] = None,
    ) -> List[Dict[str, str]]:
        """List files changed under ``dirs`` between two commits.

        ``base=None`` treats every file as added.
        Omit derived summaries so regeneration does not count as a source change.
        """
        real_ctx = self._ctx_or_default(ctx)
        checked_dirs = self._snapshot_read_check_uris(dirs, real_ctx)
        await self._ensure_access_many(checked_dirs, real_ctx, action=AclAction.READ)
        scoped_contexts: Dict[str, RequestContext] = {}
        if len(checked_dirs) < len(dirs):
            allowed_dirs = set(checked_dirs)
            owner_dirs: Dict[str, List[str]] = {}
            for uri in dirs:
                if uri not in allowed_dirs:
                    owner_dirs.setdefault(self._safe_uri_parts(uri)[1], []).append(uri)
            for owner, targets in owner_dirs.items():
                try:
                    scoped_ctx = self.authorize_read(real_ctx, targets)
                except PermissionDeniedError:
                    continue
                scoped_contexts[owner] = scoped_ctx
                # A directory can contain readable files even if it cannot be read itself.
                allowed_dirs.update(uri for uri in targets if self._is_traversable(uri, scoped_ctx))
            dirs = [uri for uri in dirs if uri in allowed_dirs]
            if not dirs:
                return []

        changes = await self._async_agfs.run(
            "git_diff_paths",
            account=real_ctx.account_id,
            base=base,
            head=head,
            paths=[self._uri_to_tree_path(uri, ctx=real_ctx) for uri in dirs],
        )
        source_changes = [
            {"uri": self._tree_path_to_uri(path), "change_type": change}
            for path, change in changes
            if path.rsplit("/", 1)[-1] not in _DERIVED_FILE_NAMES
        ]
        if real_ctx.role == Role.GLOBAL and source_changes:
            return self._filter_global_snapshot_changes(source_changes, real_ctx, scoped_contexts)
        return source_changes

    def _filter_global_snapshot_changes(
        self,
        changes: List[Dict[str, str]],
        ctx: RequestContext,
        scoped_contexts: Dict[str, RequestContext],
    ) -> List[Dict[str, str]]:
        """Filter cross-user file changes using the owner scopes resolved before Git traversal."""
        visible = []
        for change in changes:
            uri = change["uri"]
            parts = self._safe_uri_parts(uri)
            if parts[:1] == ["user"] and len(parts) >= 2 and parts[1] != ctx.user.user_id:
                scoped_ctx = scoped_contexts.get(parts[1])
                if (
                    scoped_ctx is None
                    or self._access_decision(uri, scoped_ctx) is not AccessDecision.ALLOWED
                ):
                    continue
            visible.append(change)
        return visible

    def _collect_restore_vector_tasks(
        self,
        written: List[str],
        deleted: List[str],
    ) -> set[tuple]:
        """Classify restore-affected paths into deduplicated ``(op, uri, level)`` tasks.

        Tasks are deduplicated on the exact ``(op, uri, level)`` key (no ancestor
        subsumption — each change is handled independently because no operation
        recurses into descendants).
        """
        tasks: set[tuple] = set()
        for tree_path in written:
            try:
                task = self._classify_restore_path(tree_path, deleted=False)
            except ValueError:
                continue
            if task is not None:
                tasks.add(task)
        for tree_path in deleted:
            try:
                task = self._classify_restore_path(tree_path, deleted=True)
            except ValueError:
                continue
            if task is not None:
                tasks.add(task)
        return tasks

    def _schedule_vector_rebuild(
        self,
        *,
        written: List[str],
        deleted: List[str],
        ctx: RequestContext,
    ) -> None:
        """Fire-and-forget precise vector maintenance for a git restore.

        Each affected path is classified by :py:meth:`_classify_restore_path`
        into a ``(op, uri, level)`` task and scheduled independently:

        - ``reindex_marker`` — recompute only a directory's L0/L1 vector.
        - ``reindex_file`` — recompute only a source file's DETAIL vector
          (non-recursive ``execute(mode="vectors_only")``).
        - ``delete`` — remove only the ``(uri, level)`` vector (directory
          marker removal, or deleted source file).

        Failures are logged and never propagate.
        """
        try:
            from openviking.service.search.reindex import ReindexExecutor
        except Exception as _log_error:
            logger.info(
                "ReindexExecutor import failed; skipping rebuild error_type=%s",
                type(_log_error).__name__,
            )
            return

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError as _log_error:
            logger.info(
                "git restore vector rebuild skipped: no running event loop error_type=%s",
                type(_log_error).__name__,
            )
            return

        tasks = self._collect_restore_vector_tasks(written, deleted)
        if not tasks:
            return

        executor = ReindexExecutor()
        with detach_task_context():
            for op, uri, level in tasks:
                loop.create_task(
                    self._run_vector_rebuild(
                        executor,
                        op,
                        uri,
                        level,
                        ctx,
                        file_task_owner="standalone",
                    ),
                    name=f"vikingfs-git-{op}:{uri}:{int(level)}",
                )

    async def _run_restore_rebuild_tracked(
        self,
        task_id: str,
        tasks: set[tuple],
        ctx: RequestContext,
    ) -> None:
        """Background worker driving a tracked restore vector rebuild.

        Runs all classified ``(op, uri, level)`` rebuild tasks concurrently and
        drives the task through start → complete/fail. Per-task failures are
        logged inside :py:meth:`_run_vector_rebuild`; if any task fails the
        tracked task is failed after all of them settle, so a ``completed``
        status keeps its documented guarantee that every restored vector is
        already visible to ``find``.
        """
        from openviking.service.search.reindex import ReindexExecutor
        from openviking.service.task.tracker import get_task_tracker
        from openviking.service.task.work_index import bind_task_context

        tracker = get_task_tracker()
        running_work_id = await tracker.register_running_task(
            task_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        try:
            await tracker.start(
                task_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
                stage="reindexing",
            )
            executor = ReindexExecutor()
            reindex_ctx = self._restore_reindex_context(ctx)
            with bind_task_context(
                task_id,
                ctx.account_id,
                ctx.user.user_id,
                work_id=running_work_id,
            ):
                results = await asyncio.gather(
                    *[
                        self._run_vector_rebuild(
                            executor,
                            op,
                            uri,
                            level,
                            reindex_ctx,
                            file_task_owner="current",
                        )
                        for (op, uri, level) in tasks
                    ]
                )
            failed = results.count(False)
            if failed:
                raise RuntimeError(
                    f"{failed} of {len(tasks)} vector rebuild task(s) failed; "
                    "restored vectors may still be stale"
                )
            await tracker.complete(
                task_id,
                {"status": "completed", "task_count": len(tasks)},
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            )
        except asyncio.CancelledError:
            # TaskWorkIndex finalizes after this active task and its queue work settle.
            return
        except Exception as exc:
            await tracker.fail(
                task_id,
                str(exc),
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            )
        finally:
            await tracker.unregister_running_task(task_id)

    async def _run_vector_rebuild(
        self,
        executor: Any,
        op: str,
        uri: str,
        level: Any,
        ctx: RequestContext,
        *,
        file_task_owner: Literal["current", "standalone"],
    ) -> bool:
        """Wrapper coroutine: dispatch one vector task and report its outcome."""
        try:
            if op == "reindex_marker":
                await executor.reindex_directory_marker(dir_uri=uri, level=level, ctx=ctx)
            elif op == "reindex_file":
                if file_task_owner == "current":
                    await executor.execute_in_current_task(
                        uri=uri,
                        mode="vectors_only",
                        ctx=ctx,
                    )
                else:
                    await executor.execute(
                        uri=uri,
                        mode="vectors_only",
                        wait=True,
                        ctx=ctx,
                    )
            elif op == "delete":
                await executor.delete_uri_level(uri=uri, level=level, ctx=ctx)
            else:  # pragma: no cover - defensive
                logger.info(
                    "unknown vector rebuild op %s for %s",
                    short_hash(str(op)),
                    safe_uri_for_log(str(uri)),
                )
                return False
        except Exception as _log_error:
            logger.error(
                "git restore vector task %s failed for %s error_type=%s",
                short_hash(str(op)),
                safe_uri_for_log(str(uri)),
                type(_log_error).__name__,
            )
            return False
        return True
