# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import math
import os
from enum import Enum
from typing import Any, List, Literal, Optional
from urllib.parse import urlparse

from pydantic import BaseModel, Field, model_validator

from openviking_cli.utils.logger import get_logger

from .cache_config import validate_cache_instance_name

logger = get_logger(__name__)


class DirectoryMarkerMode(str, Enum):
    """How S3 directory markers should be persisted."""

    NONE = "none"
    EMPTY = "empty"
    NONEMPTY = "nonempty"


class S3Config(BaseModel):
    """Configuration for S3 backend."""

    bucket: Optional[str] = Field(default=None, description="S3 bucket name")

    region: Optional[str] = Field(
        default=None,
        description="AWS region where the bucket is located (e.g., us-east-1, cn-beijing)",
    )

    access_key: Optional[str] = Field(
        default=None,
        description="S3 access key ID. If not provided, RAGFS may attempt to use environment variables or IAM roles.",
    )

    secret_key: Optional[str] = Field(
        default=None,
        description="S3 secret access key corresponding to the access key ID.",
    )

    endpoint: Optional[str] = Field(
        default=None,
        description="Custom S3 endpoint URL. Required for S3-compatible services like MinIO or LocalStack. "
        "Leave empty for standard AWS S3.",
    )

    prefix: Optional[str] = Field(
        default="",
        description="Optional key prefix for namespace isolation. All objects will be stored under this prefix.",
    )

    use_ssl: bool = Field(
        default=True,
        description="Enable/Disable SSL (HTTPS) for S3 connections. Set to False for local testing without HTTPS.",
    )

    use_path_style: bool = Field(
        default=True,
        description="true represent UsePathStyle for MinIO and some S3-compatible services; false represent VirtualHostStyle for TOS  and some S3-compatible services.",
    )

    directory_marker_mode: DirectoryMarkerMode = Field(
        default=DirectoryMarkerMode.EMPTY,
        description="How to persist S3 directory markers: 'none' skips marker creation, 'empty' writes a zero-byte marker, and 'nonempty' writes a non-empty marker payload. Defaults to 'empty'.",
    )

    disable_batch_delete: bool = Field(
        default=False,
        description="Disable batch delete (DeleteObjects) and use sequential single-object deletes instead. "
        "Required for S3-compatible services like Alibaba Cloud OSS that require a Content-MD5 header "
        "for DeleteObjects but AWS SDK v2 does not send it by default. Defaults to False.",
    )

    normalize_encoding_chars: str = Field(
        default="?#%+@",
        description="Characters to escape in S3 object keys as !HH hexadecimal bytes. "
        "Set to an empty string to disable key normalization. Defaults to ?#%+@.",
    )

    auto_detect_content_type: bool = Field(
        default=False,
        description="Automatically infer S3 object Content-Type from the object key filename extension "
        "during uploads. Disabled by default for backward compatibility.",
    )

    cache_enabled: bool = Field(
        default=True,
        description="Enable the native S3 directory and stat caches. Disable when independent "
        "processes share a writable S3 namespace and require immediate visibility.",
    )

    def validate_config(self):
        """Validate S3 configuration completeness"""
        missing = []
        if not self.bucket:
            missing.append("bucket")
        if not self.endpoint:
            missing.append("endpoint")
        if not self.region:
            missing.append("region")
        if not self.access_key:
            missing.append("access_key")
        if not self.secret_key:
            missing.append("secret_key")

        if missing:
            raise ValueError(f"S3 backend requires the following fields: {', '.join(missing)}")

        return self


class QueueFSConfig(BaseModel):
    """Configuration for QueueFS backend."""

    mode: str = Field(
        default="shared",
        description="QueueFS namespace mode: 'shared' | 'worker'",
    )

    backend: str = Field(
        default="sqlite",
        description="QueueFS backend: 'memory' | 'sqlite' | 'sqlite3' | 'cache' | 'postgres'",
    )
    instance: str = Field(
        default="default",
        description="Named cache runtime selected when backend is 'cache'.",
    )

    db_path: Optional[str] = Field(
        default=None,
        description="SQLite database path for QueueFS when backend is 'sqlite' or 'sqlite3'.",
    )

    recover_stale_sec: int = Field(
        default=0,
        description="Recover processing messages older than this many seconds on startup (0 = recover all).",
    )

    busy_timeout_ms: int = Field(
        default=5000,
        description="SQLite busy timeout for QueueFS in milliseconds.",
    )

    postgres_dsn_env: Optional[str] = Field(
        default=None,
        description="Environment variable holding the PostgreSQL QueueFS DSN.",
    )
    postgres_lease_seconds: int = Field(
        default=60,
        description="PostgreSQL consumer lease duration in seconds (10..=86400).",
    )

    @model_validator(mode="after")
    def validate_config(self):
        """Validate QueueFS mode and backend choices."""
        valid_modes = {"shared", "worker"}
        if self.mode not in valid_modes:
            raise ValueError("queuefs mode must be one of: 'shared', 'worker'")

        valid_backends = {"memory", "sqlite", "sqlite3", "cache", "postgres"}
        if self.backend not in valid_backends:
            raise ValueError(
                "queuefs backend must be one of: 'memory', 'sqlite', 'sqlite3', 'cache', 'postgres'; "
                "backend='redis' was removed, use backend='cache' with cache.instances"
            )
        if self.backend != "cache" and "instance" in self.model_fields_set:
            raise ValueError("queuefs.instance requires backend='cache'")
        if self.backend == "cache":
            validate_cache_instance_name(self.instance, "queuefs.instance")
        if self.recover_stale_sec < 0:
            raise ValueError("queuefs recover_stale_sec must be >= 0")
        if self.busy_timeout_ms < 0:
            raise ValueError("queuefs busy_timeout_ms must be >= 0")
        if not 10 <= self.postgres_lease_seconds <= 86400:
            raise ValueError("queuefs postgres_lease_seconds must be 10..=86400")
        if self.backend == "postgres":
            name = self.postgres_dsn_env or ""
            if not name or not name.isascii() or not (
                (name[0].isalpha() or name[0] == "_")
                and all(c.isalnum() or c == "_" for c in name)
            ):
                raise ValueError("queuefs postgres_dsn_env must be an environment variable name")
        return self


class AGFSCacheFSConfig(BaseModel):
    """CacheFS behavior independent from the selected global Provider."""

    backend: Literal["local", "cache"] = Field(
        default="local",
        description="CacheFS backend: 'local' | 'cache'",
    )
    instance: str = Field(
        default="default",
        description="Named cache runtime selected when backend is 'cache'.",
    )
    shared_redis_ttl_seconds: int = Field(
        default=0,
        description="TTL override for cache query buckets on a shared Redis service; 0 keeps the provider default",
    )

    @model_validator(mode="after")
    def validate_config(self):
        """Validate CacheFS query-cache settings."""
        if self.backend != "cache" and "instance" in self.model_fields_set:
            raise ValueError("cachefs.instance requires backend='cache'")
        if self.backend == "cache":
            validate_cache_instance_name(self.instance, "cachefs.instance")
        if self.shared_redis_ttl_seconds < 0:
            raise ValueError("cachefs shared_redis_ttl_seconds must be >= 0")
        return self


class RedisCacheConfig(BaseModel):
    """Configuration for Redis cache provider."""

    mode: str = Field(default="standalone", description="Redis deployment mode")
    endpoints: list[str] = Field(
        default_factory=lambda: ["redis://127.0.0.1:6379"],
        description="Redis endpoint URLs",
    )
    username: str = Field(default="", description="Redis ACL username")
    password_env: str = Field(default="", description="Environment variable containing password")
    password: str = Field(
        default="",
        description="Legacy plaintext Redis password; prefer password_env",
        repr=False,
    )
    master_name: Optional[str] = Field(default=None, description="Sentinel master name")
    sentinel_username: str = Field(default="", description="Sentinel ACL username")
    sentinel_password_env: str = Field(
        default="", description="Environment variable containing Sentinel password"
    )
    sentinel_password: str = Field(
        default="",
        description="Legacy plaintext Sentinel password; prefer sentinel_password_env",
        repr=False,
    )
    db: int = Field(default=0, description="Redis database number")
    pool_size: int = Field(default=32, description="Redis command concurrency")
    connect_timeout_ms: int = Field(default=10000, description="Redis connect timeout")
    command_timeout_ms: int = Field(
        default=5000, gt=0, description="Redis command timeout in milliseconds"
    )
    default_ttl_seconds: int = Field(default=300, description="Redis default cache TTL")
    tls_insecure_skip_verify: bool = Field(
        default=False, description="Skip Redis TLS certificate verification"
    )

    @model_validator(mode="after")
    def validate_config(self):
        if self.mode not in {"standalone", "cluster", "sentinel"}:
            raise ValueError("redis mode must be standalone, cluster, or sentinel")
        if not self.endpoints:
            raise ValueError("redis endpoints must not be empty")
        schemes = set()
        for endpoint in self.endpoints:
            parsed = urlparse(endpoint)
            if parsed.scheme not in {"redis", "rediss"} or not parsed.hostname:
                raise ValueError("redis endpoints must use redis:// or rediss:// URLs")
            schemes.add(parsed.scheme)
            try:
                port = parsed.port
            except ValueError as error:
                raise ValueError("redis endpoint port is invalid") from error
            if port == 0:
                raise ValueError("redis endpoint port is invalid")
            if (
                parsed.username is not None
                or parsed.password is not None
                or parsed.path not in {"", "/"}
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError(
                    "redis endpoints must not include credentials, database paths, "
                    "query parameters, or fragments; use dedicated redis fields"
                )
        if self.mode == "standalone" and len(self.endpoints) != 1:
            raise ValueError("redis standalone mode requires exactly one endpoint")
        if self.mode == "cluster" and self.db != 0:
            raise ValueError("redis cluster mode requires db=0")
        if self.mode == "sentinel" and not (self.master_name or "").strip():
            raise ValueError("redis sentinel mode requires master_name")
        if self.db < 0 or self.db > 255:
            raise ValueError("redis db must be between 0 and 255")
        if self.pool_size <= 0:
            raise ValueError("redis pool_size must be > 0")
        if self.connect_timeout_ms <= 0:
            raise ValueError("redis connect_timeout_ms must be > 0")
        if self.default_ttl_seconds < 0:
            raise ValueError("redis default_ttl_seconds must be >= 0")
        if len(schemes) != 1:
            raise ValueError("redis endpoints must use the same URL scheme")
        if self.password_env and self.password:
            raise ValueError("redis password and password_env cannot both be configured")
        if self.sentinel_password_env and self.sentinel_password:
            raise ValueError(
                "redis sentinel_password and sentinel_password_env cannot both be configured"
            )
        if self.tls_insecure_skip_verify and schemes != {"rediss"}:
            raise ValueError("redis tls_insecure_skip_verify requires rediss:// endpoints")
        return self


class AGFSPathLockConfig(BaseModel):
    """Configuration for the native RAGFS path lock service."""

    @model_validator(mode="after")
    def ignore_deprecated_lock_timeout(self):
        """Warn and force the deprecated timeout back to the fixed runtime value."""
        if "lock_timeout_secs" in self.model_fields_set:
            logger.info(
                "'storage.agfs.pathlock.lock_timeout_secs' is deprecated and ignored; the runtime wait timeout is fixed at 0.0 seconds.",
                extra={"degraded": True},
            )
            self.lock_timeout_secs = 0.0
        return self

    provider: str = Field(
        default="filesystem",
        description="PathLock provider: 'filesystem' | 'memory' | 'sqlite' | 'postgres' | 'cache'",
    )
    instance: str = Field(
        default="default",
        description="Named cache runtime selected when provider is 'cache'.",
    )
    postgres_dsn_env: Optional[str] = Field(
        default=None,
        description="Environment variable containing the PostgreSQL connection string.",
    )
    sqlite_path: Optional[str] = Field(
        default=None,
        description="Absolute local SQLite lock database file shared by all participating processes. "
        "Defaults to '{storage.workspace}/_system/pathlock/pathlock.db' when not set.",
    )
    lock_timeout_secs: float = Field(
        default=0.0,
        description="Deprecated internal field. Runtime auto-pathlock wait timeout is fixed at 0.0 seconds.",
    )
    lock_expire_secs: float = Field(
        default=30.0,
        description=(
            "Seconds before an unrefreshed lock token becomes stale. "
            "Should stay below the 300s memory-apply lock wait timeout so stale locks can be reclaimed."
        ),
    )

    @model_validator(mode="after")
    def validate_config(self):
        """Validate provider and timeout/expiry ranges."""
        if self.provider not in {"filesystem", "memory", "sqlite", "postgres", "cache"}:
            raise ValueError(
                "pathlock provider must be one of: 'filesystem', 'memory', 'sqlite', 'postgres', 'cache'"
            )
        if self.provider != "cache" and "instance" in self.model_fields_set:
            raise ValueError("pathlock.instance requires provider='cache'")
        if self.provider == "cache":
            validate_cache_instance_name(self.instance, "pathlock.instance")
        if self.postgres_dsn_env is not None and not self.postgres_dsn_env.strip():
            raise ValueError("pathlock postgres_dsn_env must be nonempty")
        if self.provider == "postgres" and self.postgres_dsn_env is None:
            raise ValueError("pathlock postgres_dsn_env is required for PostgreSQL")
        if (
            self.provider == "sqlite"
            and self.sqlite_path is not None
            and not os.path.isabs(self.sqlite_path)
        ):
            raise ValueError("pathlock sqlite_path must be an absolute local file path")
        if not math.isfinite(self.lock_expire_secs) or self.lock_expire_secs < 1.0:
            raise ValueError("pathlock lock_expire_secs must be finite and >= 1.0")
        # Matches openviking.session.memory.streaming_memory_updater._MEMORY_APPLY_LOCK_TIMEOUT_SECONDS.
        if self.lock_expire_secs > 300.0:
            logger.warning(
                "storage.agfs.pathlock.lock_expire_secs=%.1f exceeds the 300.0s memory-apply "
                "lock wait timeout; stale locks may outlive a single wait attempt before being "
                "reclaimed (recommended default: 30.0).",
                self.lock_expire_secs,
                extra={"degraded": True},
            )
        return self


class AGFSCoordinationConfig(BaseModel):
    """Native coordination backend for leadership and revisions."""

    provider: Literal["memory", "sqlite", "cache"] = Field(
        default="memory",
        description="memory: process-wide; sqlite: local cross-process; cache: distributed.",
    )
    instance: str = Field(
        default="default",
        description="Named cache runtime selected when provider is 'cache'.",
    )
    sqlite_path: Optional[str] = Field(
        default=None,
        description="Absolute local SQLite file shared by participating processes. Required "
        "for sqlite; independent of storage.workspace so it can stay off EFS/NFS.",
    )
    operation_timeout_ms: Optional[int] = Field(
        default=None,
        gt=0,
        description="Deadline for one cache coordination operation in milliseconds. Defaults "
        "to 5000 in Rust; independent of cache command timeouts and cannot be disabled.",
    )

    @model_validator(mode="after")
    def validate_config(self):
        """Validate the selected coordination provider and cache instance."""
        if self.provider == "sqlite":
            if not self.sqlite_path or not os.path.isabs(self.sqlite_path):
                raise ValueError("coordination.sqlite_path must be an absolute local file path")
        elif self.sqlite_path is not None:
            raise ValueError("coordination.sqlite_path requires provider='sqlite'")
        if self.provider != "cache" and self.operation_timeout_ms is not None:
            raise ValueError("coordination.operation_timeout_ms requires provider='cache'")
        if self.provider != "cache" and "instance" in self.model_fields_set:
            raise ValueError("coordination.instance requires provider='cache'")
        if self.provider == "cache":
            validate_cache_instance_name(self.instance, "coordination.instance")
        return self


class AGFSContentCacheConfig(BaseModel):
    """Process-local cache for complete text bodies read through VikingFS."""

    enabled: bool = Field(
        default=False,
        description=(
            "Cache complete text-body reads in memory. Disabled by default because "
            "the cache is process-local and must not span independently writable replicas."
        ),
    )
    ttl_seconds: float = Field(
        default=600.0,
        gt=0,
        allow_inf_nan=False,
        description="Lifetime of a cached text body in seconds.",
    )
    max_entries: int = Field(
        default=4096,
        gt=0,
        description="Maximum number of cached text bodies.",
    )
    max_entry_bytes: int = Field(
        default=256 * 1024,
        gt=0,
        description="Maximum UTF-8 body size eligible for caching.",
    )


class AGFSConfig(BaseModel):
    """Configuration for RAGFS (Rust-based AGFS)."""

    name: str = Field(
        default="primary",
        description="Logical backend name, globally unique across primary and all backups",
    )

    path: Optional[str] = Field(
        default=None,
        description="[Deprecated in favor of `storage.workspace`] RAGFS data storage path. This will be ignored if `storage.workspace` is set.",
    )

    port: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS service port. Ignored by RAGFS.",
    )

    log_level: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS log level. Ignored by RAGFS.",
    )

    url: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS service URL. Ignored by RAGFS.",
    )

    mode: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS client mode. Ignored by RAGFS.",
    )

    impl: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS binding implementation selector. Ignored by RAGFS.",
    )

    backend: str = Field(
        default="local",
        description=(
            "RAGFS storage backend: 'local' | 'local_to_nas' | 's3' | 'memory'. "
            "'local_to_nas' mounts the same local directory as 'local' but enables "
            "parallel directory grep for NAS-backed volumes."
        ),
    )

    timeout: int = Field(default=10, description="RAGFS request timeout (seconds)")

    grep_respect_ignore_files: Optional[bool] = Field(
        default=True,
        description=(
            "Read .ignore and Git ignore rules during ordinary LocalFS grep. "
            "Both local and local_to_nas treat null as true. "
            "Hidden-file filtering is independent."
        ),
    )

    queue_db_path: Optional[str] = Field(
        default=None,
        description="Override path of the queuefs sqlite database file. "
        "Defaults to '{storage.workspace}/_system/queue/queue.db' when not set. "
        "Useful when the workspace volume does not support sqlite (e.g. some network filesystems).",
    )

    queuefs: QueueFSConfig = Field(
        default_factory=QueueFSConfig,
        description="QueueFS configuration.",
    )

    cachefs: AGFSCacheFSConfig = Field(
        default_factory=AGFSCacheFSConfig,
        description="CacheFS configuration.",
    )

    content_cache: AGFSContentCacheConfig = Field(
        default_factory=AGFSContentCacheConfig,
        description="Process-local file-content cache configuration.",
    )

    pathlock: AGFSPathLockConfig = Field(
        default_factory=AGFSPathLockConfig,
        description="Native RAGFS path lock configuration.",
    )

    coordination: AGFSCoordinationConfig = Field(
        default_factory=AGFSCoordinationConfig,
        description="Native coordination for leader leases and revisions; defaults to memory.",
    )

    retry_times: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS retry count. Ignored by RAGFS.",
    )

    use_ssl: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS SSL switch. Ignored by RAGFS.",
    )

    lib_path: Any = Field(
        default=None,
        exclude=True,
        description="[Deprecated] Legacy AGFS binding library path. Ignored by RAGFS.",
    )

    # S3 backend configuration
    # These settings are used when backend is set to 's3'.
    # RAGFS will act as a gateway to the specified S3 bucket.
    s3: S3Config = Field(default_factory=lambda: S3Config(), description="S3 backend configuration")

    # Multi-write configuration
    backups: Optional[dict[str, Any]] = Field(
        default=None, description="Multi-write backups configuration. None = single backend mode."
    )
    redirects: Optional[List[dict[str, Any]]] = Field(
        default=None, description="[Deprecated] Primary redirect policies. Ignored by V2."
    )

    @model_validator(mode="after")
    def validate_config(self):
        """Validate configuration completeness and consistency"""
        deprecated_fields = (
            "port",
            "log_level",
            "url",
            "mode",
            "impl",
            "retry_times",
            "use_ssl",
            "lib_path",
        )
        for field_name in deprecated_fields:
            if field_name in self.model_fields_set:
                logger.info(
                    "deprecated AGFS configuration field ignored field=%s",
                    field_name,
                    extra={"degraded": True},
                )

        if self.backend not in ["local", "local_to_nas", "s3", "memory"]:
            raise ValueError(
                f"Invalid RAGFS backend: '{self.backend}'. Must be one of: 'local', "
                "'local_to_nas', 's3', 'memory'"
            )

        if self.backend in ("local", "local_to_nas"):
            pass

        elif self.backend == "s3":
            # Validate S3 configuration
            self.s3.validate_config()

        if self.queue_db_path is not None and self.queuefs.db_path is None:
            logger.info(
                "'storage.agfs.queue_db_path' is deprecated; prefer 'storage.agfs.queuefs.db_path'."
            )

        if self.queuefs.backend == "memory":
            if self.queuefs.db_path is not None or self.queue_db_path is not None:
                logger.info(
                    "queueFS backend is 'memory'; db_path/queue_db_path will be ignored.",
                    extra={"degraded": True},
                )

        if self.backups is not None:
            initial_partitions = self.backups.get("initial_partitions", 16)
            if (
                not isinstance(initial_partitions, int)
                or isinstance(initial_partitions, bool)
                or not 1 <= initial_partitions <= 1024
            ):
                raise ValueError("backups initial_partitions must be between 1 and 1024")

            checkpoint_interval_secs = self.backups.get("checkpoint_interval_secs", 86400)
            if (
                not isinstance(checkpoint_interval_secs, int)
                or isinstance(checkpoint_interval_secs, bool)
                or checkpoint_interval_secs < 60
            ):
                raise ValueError("backups checkpoint_interval_secs must be at least 60")

            backups_provider = self.backups.get("provider", "filesystem")
            if backups_provider not in {"filesystem", "cache"}:
                raise ValueError("backups provider must be 'filesystem' or 'cache'")
            if backups_provider != "cache" and "instance" in self.backups:
                raise ValueError("backups.instance requires provider='cache'")
            if backups_provider == "cache":
                instance = self.backups.get("instance", "default")
                if not isinstance(instance, str):
                    raise ValueError("backups.instance must be a string")
                validate_cache_instance_name(instance, "backups.instance")

            names = set()
            for item in self.backups.get("items", []):
                if not isinstance(item, dict):
                    raise ValueError("backups items must be objects")
                name = item.get("name")
                if not isinstance(name, str) or not name.strip():
                    raise ValueError("backup name must not be empty")
                name = name.strip()
                if name == "primary":
                    raise ValueError("backup name 'primary' is reserved")
                if name in names:
                    raise ValueError("backup names must be unique")
                names.add(name)

        return self
