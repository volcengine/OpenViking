# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persistent target admission for the v0.5.2 one-off Compile API."""

import json
from contextlib import asynccontextmanager
from typing import Any

from openviking.pyagfs import AGFSNotFoundError
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext
from openviking.service.task_domain import ACTIVE_TASK_STATUSES
from openviking.service.task_tracker import get_task_tracker
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import ConflictError


def _contains(parent: str, child: str) -> bool:
    return child == parent or child.startswith(parent + "/")


class CompileTargetRegistry:
    """Serialize target admission and directory mutation with account-scoped AGFS locks."""

    def __init__(self, fs: VikingFS):
        self.fs = fs
        self.agfs = fs._async_agfs

    def _path(self, uri: str, ctx: RequestContext) -> str:
        return self.fs._uri_to_path(uri, ctx=ctx).rstrip("/")

    async def _exists(self, path):
        try:
            await self.agfs.stat(path, bypass_cache=True)
        except Exception as exc:
            if not is_not_found_error(exc):
                raise
            return False
        return True

    async def _save(self, path, state, lease):
        await self.agfs.ensure_parent_dirs(path, fs_ctx={"lease_ref": lease["lease_ref"]})
        await self.agfs.write(
            path,
            json.dumps(state, ensure_ascii=False).encode(),
            fs_ctx={"lease_ref": lease["lease_ref"]},
        )

    @asynccontextmanager
    async def _locked(self, ctx):
        path = f"/local/{ctx.account_id}/_system/compile_targets.json"
        await self.fs._ensure_identity_not_deleting(ctx)
        # 所有API进程共用短时登记锁；不依赖本进程任务缓存或索引可见性。
        lease = await self.agfs.pathlock_acquire_exact(path, timeout_secs=30.0)
        try:
            await self.fs._ensure_identity_not_deleting(ctx)
            state: dict[str, Any]
            try:
                raw = await self.agfs.read(path)
            except (AGFSNotFoundError, FileNotFoundError):
                state = {"targets": []}
            else:
                state = json.loads(raw)
            targets = state["targets"]
            if not isinstance(targets, list) or not all(
                isinstance(p, str) and p.startswith(f"/local/{ctx.account_id}/") for p in targets
            ):
                raise ValueError("Invalid Compile target registry")
            move = state.get("move")
            if move:
                source_exists = await self._exists(move["from"])
                target_exists = await self._exists(move["to"])
                if not source_exists and target_exists:
                    state["targets"] = move["targets"]
                elif source_exists and target_exists:
                    raise ConflictError("Interrupted Compile target move requires recovery")
                state.pop("move")
            # 删除已落盘而登记更新中断时，仅清理确实不存在的目标。
            state["targets"] = [p for p in state["targets"] if await self._exists(p)]
            yield path, state, lease
        finally:
            await run_to_completion(lambda: self.agfs.pathlock_release(lease))

    @staticmethod
    def _validate(targets, target, uri=None):
        if any(p != target and (_contains(p, target) or _contains(target, p)) for p in targets):
            # 不向调用者暴露不可见的其他用户目标路径。
            error = ConflictError(
                "Compile target is busy or its parent/child is already a Compile target. "
                "Choose another directory or retry later.",
                resource=uri,
            )
            if uri is not None:
                error.details.update(uri=uri, conflict_type="compile_target_busy", retryable=True)
            raise error

    async def admit(self, uri, sources, ctx, submit):
        """Register an authorized target and submit while retaining the admission lock."""
        target = self._path(uri, ctx)
        if any(
            _contains(target, self._path(source, ctx)) or _contains(self._path(source, ctx), target)
            for source in sources
        ):
            raise ConflictError("Compile source and target must not overlap")

        async def execute():
            async with self._locked(ctx) as (path, state, lease):
                self._validate(state["targets"], target, uri)
                previous = list(state["targets"])
                if target not in previous:
                    # 授权已由CompileService完成；登记先于任务，崩溃时保守保留目标。
                    if not await self._exists(target):
                        await self.agfs.ensure_parent_dirs(target)
                        await self.agfs.mkdir(target)
                    state["targets"].append(target)
                    await self._save(path, state, lease)
                try:
                    return await submit()
                except BaseException:
                    state["targets"] = previous
                    await self._save(path, state, lease)
                    raise

        return await run_to_completion(execute)

    async def _check_active(self, source, ctx):
        tasks = await get_task_tracker().list_tasks(
            task_type="compile",
            account_id=ctx.account_id,
            limit=None,
        )
        for task in tasks:
            target = (task.meta.get("request") or {}).get("to")
            if (
                task.status in ACTIVE_TASK_STATUSES
                and target
                and _contains(source, self._path(target, ctx))
            ):
                raise ConflictError("Compile target still has unfinished work")

    async def mutate(self, source_uri, target_uri, ctx, operation):
        """Keep persistent target identity consistent with removal and movement."""
        source = self._path(source_uri, ctx)
        target = self._path(target_uri, ctx) if target_uri else None

        async def execute():
            async with self._locked(ctx) as (path, state, lease):
                affected = [p for p in state["targets"] if _contains(source, p)]
                if not affected:
                    return await operation()
                await self._check_active(source, ctx)
                retained = [p for p in state["targets"] if p not in affected]
                moved = [target + p[len(source) :] for p in affected] if target else []
                for destination in moved:
                    self._validate(retained, destination)
                    if destination in retained:
                        raise ConflictError("Move would merge registered Compile targets")
                if target:
                    # 先记录移动意图；进程中断后按真实目录位置恢复登记。
                    state["move"] = {"from": source, "to": target, "targets": retained + moved}
                    await self._save(path, state, lease)
                try:
                    result = await operation()
                finally:
                    if target and not await self._exists(source) and await self._exists(target):
                        state["targets"] = retained + moved
                    elif not target:
                        state["targets"] = [p for p in state["targets"] if await self._exists(p)]
                    state.pop("move", None)
                    await self._save(path, state, lease)
                return result

        return await run_to_completion(execute)
