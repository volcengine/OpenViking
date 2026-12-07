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
    """Keep Compile targets durable while coordinating only overlapping paths."""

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
        fs_ctx = {"lease_ref": lease["lease_ref"]}
        await self.agfs.ensure_parent_dirs(path, fs_ctx=fs_ctx)
        temporary = path + ".tmp"
        # 同目录原子替换；中断只损坏临时文件，下一次事务会覆盖它。
        await self.agfs.write(
            temporary, json.dumps(state, ensure_ascii=False).encode(), fs_ctx=fs_ctx
        )
        await self.agfs.mv(temporary, path, fs_ctx=fs_ctx)

    @asynccontextmanager
    async def _scoped(self, ctx, paths):
        # 协调锁与真实文件锁分域，避免 rm/mv 内部再次取锁时发生重入死锁。
        prefix = f"/local/{ctx.account_id}/"
        lease = await self.agfs.pathlock_acquire_tree_batch(
            [prefix + "_system/compile_target_locks/" + p[len(prefix) :] for p in paths],
            timeout_secs=30.0,
        )
        try:
            yield
        finally:
            await run_to_completion(lambda: self.agfs.pathlock_release(lease))

    @asynccontextmanager
    async def _locked(self, ctx, paths):
        path = f"/local/{ctx.account_id}/_system/compile_targets.json"
        await self.fs._ensure_identity_not_deleting(ctx)
        # 所有API进程共用短时登记锁；不依赖本进程任务缓存或索引可见性。
        lease = await self.agfs.pathlock_acquire_exact_batch(
            [path, path + ".tmp"], timeout_secs=30.0
        )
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
            moves = state.setdefault("moves", [])
            for move in list(moves):
                if not any(
                    _contains(p, endpoint) or _contains(endpoint, p)
                    for p in paths
                    for endpoint in (move["from"], move["to"])
                ):
                    continue
                source_exists = await self._exists(move["from"])
                target_exists = await self._exists(move["to"])
                if not source_exists and target_exists:
                    state["targets"] = [
                        p for p in state["targets"] if not _contains(move["from"], p)
                    ]
                    state["targets"].extend(move["targets"])
                    moves.remove(move)
                elif not source_exists and not target_exists:
                    moves.remove(move)
            # 删除已落盘而登记更新中断时，仅清理确实不存在的目标。
            existing = [
                p
                for p in state["targets"]
                if not any(_contains(p, scope) or _contains(scope, p) for scope in paths)
                or await self._exists(p)
            ]
            state["targets"] = list(dict.fromkeys(existing))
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

    async def admit(self, uri, sources, ctx, submit, *, rejected=None):
        """Register before submission; release the account lock during queue I/O."""
        target = self._path(uri, ctx)
        if any(
            _contains(target, self._path(source, ctx)) or _contains(self._path(source, ctx), target)
            for source in sources
        ):
            raise ConflictError("Compile source and target must not overlap")

        async def execute():
            async with self._scoped(ctx, [target]):
                async with self._locked(ctx, [target]) as (path, state, lease):
                    self._check_moves(state, [target])
                    self._validate(state["targets"], target, uri)
                    added = target not in state["targets"]
                    if added:
                        if not await self._exists(target):
                            await self.agfs.ensure_parent_dirs(target)
                            await self.agfs.mkdir(target)
                        state["targets"].append(target)
                    await self._save(path, state, lease)
                try:
                    return await submit()
                except BaseException:
                    # 只回撤本次已确认未入队的请求，不根据其他历史任务推断。
                    if added and rejected is not None and rejected():
                        async with self._locked(ctx, [target]) as (path, state, lease):
                            state["targets"] = [p for p in state["targets"] if p != target]
                            await self._save(path, state, lease)
                    raise

        return await run_to_completion(execute)

    @staticmethod
    def _check_moves(state, paths, *, removal=False, source=None, target=None):
        for move in state["moves"]:
            if not any(
                _contains(p, endpoint) or _contains(endpoint, p)
                for p in paths
                for endpoint in (move["from"], move["to"])
            ):
                continue
            if removal or (source == move["from"] and target == move["to"]):
                continue
            raise ConflictError("Interrupted Compile target move requires recovery")

    async def _check_active(self, source, ctx):
        tracker = get_task_tracker()
        tasks = await tracker.list_tasks(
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
                # FileTaskStore列表可能含旧缓存；只对关联任务核对持久状态。
                status = await tracker.get_task_status(
                    task.task_id, account_id=ctx.account_id, user_id=task.user_id, fresh=True
                )
                if status in ACTIVE_TASK_STATUSES:
                    raise ConflictError("Compile target still has unfinished work")

    async def mutate(self, source_uri, target_uri, ctx, operation):
        """Keep persistent target identity consistent with removal and movement."""
        source = self._path(source_uri, ctx)
        target = self._path(target_uri, ctx) if target_uri else None
        # 原生 mv 在任何复制前拒绝重叠路径，不为非法请求留下移动意图。
        if target and (_contains(source, target) or _contains(target, source)):
            return await operation()
        paths = [source] + ([target] if target else [])

        async def execute():
            async with self._scoped(ctx, paths):
                async with self._locked(ctx, paths) as (path, state, lease):
                    self._check_moves(
                        state,
                        paths,
                        removal=target is None,
                        source=source,
                        target=target,
                    )
                    affected = [p for p in state["targets"] if _contains(source, p)]
                    retained = [p for p in state["targets"] if p not in affected]
                    moved = [target + p[len(source) :] for p in affected] if target else []
                    pending = [
                        m
                        for m in state["moves"]
                        if any(
                            _contains(source, p) or _contains(p, source)
                            for p in (m["from"], m["to"])
                        )
                    ]
                    if target and affected:
                        for destination in moved:
                            self._validate(retained, destination)
                            if destination in retained:
                                raise ConflictError("Move would merge registered Compile targets")
                    if target:
                        moved = list(
                            dict.fromkeys(moved + [p for m in pending for p in m["targets"]])
                        )
                if not affected and not pending:
                    return await operation()
                await self._check_active(source, ctx)
                if target:
                    await self._check_active(target, ctx)

                async def before_copy():
                    # 原生mv的授权、类型和路径预检完成后，复制前才持久化意图。
                    async with self._locked(ctx, paths) as (path, state, lease):
                        state["moves"] = [
                            m for m in state["moves"] if (m["from"], m["to"]) != (source, target)
                        ]
                        state["moves"].append({"from": source, "to": target, "targets": moved})
                        await self._save(path, state, lease)

                # 账号锁不覆盖长操作；路径锁阻止相关 Compile 准入和目录变更。
                completed = False
                try:
                    result = (
                        await operation(before_copy=before_copy) if target else await operation()
                    )
                    completed = True
                finally:
                    async with self._locked(ctx, paths) as (path, state, lease):
                        if target:
                            if completed:
                                state["targets"] = [
                                    p for p in state["targets"] if not _contains(source, p)
                                ] + moved
                            # 复制未开始或已清理目标时，源目录登记仍可继续使用。
                            if completed or not await self._exists(target):
                                state["moves"] = [
                                    m
                                    for m in state["moves"]
                                    if (m["from"], m["to"]) != (source, target)
                                ]
                        elif completed:
                            # 清理复制残留后，原目标继续登记；不再保留未决移动围栏。
                            state["moves"] = [
                                m
                                for m in state["moves"]
                                if not (
                                    _contains(source, m["to"]) and not await self._exists(m["to"])
                                )
                            ]
                        await self._save(path, state, lease)
                return result

        return await run_to_completion(execute)
