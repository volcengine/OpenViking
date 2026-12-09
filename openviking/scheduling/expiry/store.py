# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persistence contract for expiry scheduling."""

from __future__ import annotations

from typing import Literal, Protocol, Sequence

from .api import ExpiryRegistration, ExpiryRegistrationResult
from .models import (
    BucketItem,
    BucketPage,
    BucketRef,
    Claim,
    ItemMetadata,
    NamespaceSpec,
    OwnerRole,
    OwnerToken,
    PublishResult,
    RegistryCursor,
    RegistryPage,
    ShardWindow,
    SourceCursor,
    SourcePage,
)


class ExpiryStore(Protocol):
    """Expiry 调度的持久化契约。

    Protocol 只约束调用方式，不提供公共实现。Redis 和 SQLite 后端需要各自保证
    发布、领取和租约操作的原子性。
    """

    # 生命周期与命名空间校验。namespace 中的分片参数一旦创建便不可变更。
    async def open(self) -> None: ...

    async def close(self) -> None: ...

    async def ensure_namespace(self, spec: NamespaceSpec) -> None: ...

    # lazy consumer 的启用状态必须持久化，以便进程重启后恢复对应消费者。
    def consumer_enabled(self, item_type: str) -> bool: ...

    async def enable_consumer(self, item_type: str) -> None: ...

    # 上报入口：source 保存到期时间，metadata 保存执行回调所需的资源身份。
    async def ensure_metadata(self, item_id: str, task: ExpiryRegistration) -> None: ...

    async def read_metadata(self, item_id: str) -> ItemMetadata | None: ...

    async def upsert_resource(
        self, shard_id: int, item_id: str, task: ExpiryRegistration
    ) -> ExpiryRegistrationResult: ...

    async def snapshot_gc(
        self,
        shard_id: int,
        item_id: str,
        operation: Literal["report", "begin", "complete", "failed"],
        value: int = 0,
    ) -> int: ...

    async def unregister_resource(
        self,
        shard_id: int,
        item_id: str,
        *,
        delete_metadata: bool = True,
    ) -> None: ...

    # Publisher 按分片和分钟推进。发布 bucket 与推进 progress 必须原子完成。
    async def read_progress(self, shard_id: int) -> int: ...

    async def read_scan_window(self, shard_id: int) -> ShardWindow: ...

    async def read_source_page(
        self,
        shard_id: int,
        *,
        lower_exclusive_ms: int,
        upper_inclusive_ms: int,
        after: SourceCursor | None,
        limit: int,
    ) -> SourcePage: ...

    async def reset_unpublished_minute(
        self,
        owner: OwnerToken,
        *,
        minute_ms: int,
        expected_progress_ms: int,
        item_types: Sequence[str],
    ) -> None: ...

    async def stage_items(
        self, owner: OwnerToken, bucket: BucketRef, item_ids: Sequence[str]
    ) -> None: ...

    async def publish_minute(
        self,
        owner: OwnerToken,
        *,
        expected_progress_ms: int,
        minute_ms: int,
        buckets: Sequence[BucketRef],
    ) -> PublishResult: ...

    async def cleanup_source_page(
        self, shard_id: int, through_ms: int, *, limit: int
    ) -> int: ...

    async def read_registry_page(
        self, shard_id: int, *, after: RegistryCursor | None, limit: int
    ) -> RegistryPage: ...

    # 时间必须来自后端的一致时钟；Redis 使用服务端时间，SQLite 使用宿主机时间。
    async def read_time_ms(self) -> int: ...

    # Consumer 通过 CAS 领取、重试或确认 bucket item，避免并发进程重复修改状态。
    async def read_bucket_page(
        self,
        bucket: BucketRef,
        *,
        attempt: int,
        limit: int,
    ) -> BucketPage: ...

    async def defer_registration(
        self,
        owner: OwnerToken,
        bucket: BucketRef,
        *,
        next_poll_at_ms: int,
    ) -> bool: ...

    async def claim(
        self,
        bucket: BucketRef,
        item: BucketItem,
        *,
        attempt: int,
        started_at_seconds: int,
    ) -> Claim | None: ...

    async def advance_retry(self, claim: Claim) -> bool: ...

    async def ack(self, claim: Claim) -> bool: ...

    async def remove_registration_if_empty(self, bucket: BucketRef) -> bool: ...

    # 分片租约：只有持有相同 token 的进程才能续租、校验或释放 owner。
    async def try_acquire_owner(
        self,
        role: OwnerRole,
        shard_id: int,
        token: str,
        ttl_seconds: int,
        *,
        item_type: str | None = None,
    ) -> OwnerToken | None: ...

    async def renew_owner(self, owner: OwnerToken, ttl_seconds: int) -> OwnerToken | None: ...

    async def release_owner(self, owner: OwnerToken) -> bool: ...
