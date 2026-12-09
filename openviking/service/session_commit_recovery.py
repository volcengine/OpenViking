# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Repair Session publication from the existing durable Task intent."""

import asyncio
from collections.abc import Mapping

from openviking.observability.log_safety import short_hash
from openviking.server.identity import RequestContext, Role
from openviking.service.task_domain import TaskPatch, WorkRecoveryMode
from openviking.service.task_execution import StaleTaskExecution
from openviking.service.task_work_index import bind_task_context
from openviking.session.archive_store import is_storage_not_found
from openviking.storage.queuefs import QueueManager
from openviking.storage.queuefs.session_commit_msg import SessionCommitMsg
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

logger = get_logger(__name__)
PUBLICATION_KEY = "session_commit_publication"


async def publish_session_commit(tracker, payload):
    """复用持久 ID；队列确认后只追加发布标记，不修改执行者检查点。"""
    from openviking.storage.queuefs import get_queue_manager

    task_id = payload["task_id"]
    owner = {"account_id": payload["account_id"], "user_id": payload["user_id"]}
    with bind_task_context(task_id, **owner, task_type="session_commit"):
        await get_queue_manager().enqueue(
            QueueManager.SESSION_COMMIT,
            payload,
            group_key=SessionCommitMsg.from_dict(payload).queue_group_key,
        )
    await tracker.patch_task(
        task_id,
        TaskPatch(add_enqueue_complete_work_ids=frozenset({payload["_task_work_id"]})),
        **owner,
    )


class SessionCommitRecovery:
    """Repair unpublished intents without introducing a second task store."""

    def __init__(self, session_service, interval=30.0):
        self._service = session_service
        self._interval = interval
        self._task = None

    async def start(self):
        if self._task is None:
            self._task = asyncio.create_task(self._run())

    async def stop(self):
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def _run(self):
        while True:
            await asyncio.sleep(self._interval)
            try:
                await self.recover()
            except Exception as exc:
                logger.error(
                    "Session publication repair round failed error_type=%s",
                    type(exc).__name__,
                )

    async def recover(self, *, warm_file_store=False):
        """SQL 按活跃 Task 分页；文件后端启动时加载已有 owner 的记录。"""
        from openviking.service.task_tracker import get_task_tracker

        tracker = get_task_tracker()
        if warm_file_store and tracker.work_recovery_mode is WorkRecoveryMode.QUEUE_SNAPSHOT:
            agfs = self._service.viking_fs._async_agfs
            for account in await agfs.ls("/local"):
                if not account.get("isDir") or account["name"] == "_system":
                    continue
                account_id = account["name"]
                try:
                    users = await agfs.ls(f"/local/{account_id}/user")
                except Exception as exc:
                    if is_storage_not_found(exc):
                        continue
                    raise
                for user in users:
                    if user.get("isDir"):
                        await tracker.list_tasks(
                            account_id=account_id,
                            user_id=user["name"],
                            task_type="session_commit",
                            limit=None,
                        )
        for status in ("pending", "running"):
            cursor = None
            while True:
                tasks = await tracker.list_tasks(
                    task_type="session_commit", status=status, limit=100, before=cursor
                )
                if not tasks:
                    break
                cursor = (tasks[-1].created_at, tasks[-1].task_id)
                for task in tasks:
                    try:
                        await self._repair(tracker, task)
                    except Exception as exc:
                        logger.error(
                            "Session publication repair failed task_hash=%s error_type=%s",
                            short_hash(task.task_id),
                            type(exc).__name__,
                        )

    async def _fail_unclaimed(self, tracker, task, message):
        """已领取者拥有失败结算权；恢复扫描不能借用或替换其身份。"""
        try:
            await tracker.fail(
                task.task_id, message, account_id=task.account_id, user_id=task.user_id
            )
        except StaleTaskExecution:
            logger.warning(
                "Session publication invalid but claimed task_hash=%s", short_hash(task.task_id)
            )

    async def _repair(self, tracker, task):
        """与在线发布者共用锁，保留原 Task/Work 和后来追加的消息。"""
        owner = {"account_id": task.account_id, "user_id": task.user_id}
        auth = await tracker.get_task_auth(task.task_id, **owner)
        payload = auth.get(PUBLICATION_KEY)
        if not isinstance(payload, Mapping) or not payload.get("_task_work_id"):
            return
        if payload["_task_work_id"] in set(auth.get("enqueue_complete_work_ids") or ()):
            return
        ctx = RequestContext(user=UserIdentifier(**owner), role=Role.USER)
        session = self._service.session(
            ctx, payload["session_id"], session_uri=payload["session_uri"]
        )
        archive_uri = payload["archive_uri"]
        async with session._state_lock():
            marker = await session._read_phase1_meta(archive_uri)
            if not marker or await session._archives.file_exists(archive_uri, ".failed.json"):
                await self._fail_unclaimed(
                    tracker, task, "Session archive intent was not persisted"
                )
                return
        if not await session._ensure_phase1_ready(archive_uri):
            await self._fail_unclaimed(
                tracker, task, "Session publication intent is not recoverable"
            )
            return
        agfs = self._service.viking_fs._async_agfs
        path = self._service.viking_fs._uri_to_path(archive_uri, ctx=ctx)
        lease = await agfs.pathlock_acquire_exact(path, timeout_secs=30)
        try:
            if await tracker.is_enqueue_complete(task.task_id, payload["_task_work_id"], **owner):
                return
            if await tracker.get_task_status(task.task_id, **owner) not in ("pending", "running"):
                return
            await publish_session_commit(tracker, dict(payload))
            logger.info("Session publication repaired task_hash=%s", short_hash(task.task_id))
        finally:
            await agfs.pathlock_release(lease)
