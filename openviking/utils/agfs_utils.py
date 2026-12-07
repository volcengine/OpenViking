# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
RAGFS Client utilities for creating and configuring RAGFS clients.
"""

import asyncio
import multiprocessing
import os
from dataclasses import dataclass, field
from pathlib import Path
from threading import Thread
from typing import Any, Callable, Dict
from urllib.parse import urlsplit

from openviking.observability.log_safety import DEFAULT_LOG_FORMAT, safe_path_for_log
from openviking_cli.utils.config.config_loader import resolve_config_path
from openviking_cli.utils.config.config_utils import (
    DEFAULT_SERVICE_NAME,
    normalize_service_name,
)
from openviking_cli.utils.config.consts import DEFAULT_OV_CONF, OPENVIKING_CONFIG_ENV
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


@dataclass(frozen=True)
class RagfsBindingConfig:
    """Single binding config object for both stack construction and backend mount setup."""

    agfs: Any
    cache: Any | None = None
    root_key: bytes | None = None
    provider_type: int | None = None
    log: Dict[str, Any] | None = None
    service_name: str = DEFAULT_SERVICE_NAME
    shared_redis_backend: bool = False
    required_cache_instances: dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        """Validate the service name used by cache-backed modules."""
        object.__setattr__(self, "service_name", normalize_service_name(self.service_name))

    def encryption_enabled(self) -> bool:
        """Return whether the binding stack should include the encryption layer."""
        return self.root_key is not None

    def to_binding_dict(self) -> Dict[str, Any]:
        """Convert the runtime config into the sectioned dict consumed by `RAGFSBindingClient`."""
        queuefs = getattr(self.agfs, "queuefs", None)
        queue_backend = getattr(queuefs, "backend", None)
        cachefs = getattr(self.agfs, "cachefs", None)
        cachefs_backend = getattr(cachefs, "backend", "local")
        cachefs_instance = getattr(cachefs, "instance", "default")
        pathlock = self.agfs.pathlock.model_dump(mode="json", exclude_none=True)
        if pathlock.get("provider") == "sqlite":
            sqlite_path = pathlock.get("sqlite_path")
            if sqlite_path is None:
                workspace = getattr(self.agfs, "path", None)
                if not workspace:
                    raise ValueError(
                        "agfs_config.path is required for the default SQLite lock database"
                    )
                # Resolve at binding time so later workspace overrides are respected.
                database = (
                    Path(workspace).expanduser().resolve() / "_system" / "pathlock" / "pathlock.db"
                )
            else:
                database = Path(sqlite_path).resolve()
            database.parent.mkdir(parents=True, exist_ok=True)
            pathlock["sqlite_path"] = str(database)
        pathlock_uses_cache = pathlock.get("provider") == "cache"
        if not pathlock_uses_cache:
            pathlock.pop("instance", None)
        coordination = self.agfs.coordination.model_dump(mode="json", exclude_none=True)
        if coordination["provider"] != "cache":
            coordination.pop("instance", None)
        backups = getattr(self.agfs, "backups", None)
        required_runtime_instances = bool(self.required_cache_instances)
        uses_runtime = (
            cachefs_backend == "cache"
            or queue_backend == "cache"
            or pathlock_uses_cache
            or coordination["provider"] == "cache"
            or _get_config_value(backups, "provider", "filesystem") == "cache"
            or required_runtime_instances
        )
        if self.cache is not None:
            for consumer, instance in self.required_cache_instances.items():
                selected_cache = _require_cache_instance(self.cache, instance, consumer)
                if _get_config_value(selected_cache, "provider") != "redis":
                    raise ValueError(
                        f"{consumer} requires cache instance '{instance}' to use provider='redis'"
                    )
                if consumer == "Expiry" and _cache_default_ttl_seconds(selected_cache) != 0:
                    raise ValueError(
                        f"Expiry requires cache instance '{instance}' "
                        "to set default_ttl_seconds=0"
                    )
            if cachefs_backend == "cache":
                _require_cache_instance(self.cache, cachefs_instance, "CacheFS")
            if queue_backend == "cache":
                _require_cache_instance(
                    self.cache,
                    getattr(queuefs, "instance", "default"),
                    "QueueFS",
                )
            if pathlock_uses_cache:
                pathlock_instance = pathlock.get("instance", "default")
                pathlock_cache = _require_cache_instance(
                    self.cache,
                    pathlock_instance,
                    "PathLock",
                )
                if _get_config_value(pathlock_cache, "provider").strip() != "redis":
                    raise ValueError(
                        f"cache-backed PathLock requires cache instance '{pathlock_instance}' "
                        "to use provider='redis'"
                    )
            if coordination["provider"] == "cache":
                _require_cache_instance(
                    self.cache,
                    coordination.get("instance", "default"),
                    "Coordination",
                )
            if _get_config_value(backups, "provider", "filesystem") == "cache":
                _require_cache_instance(
                    self.cache,
                    _get_config_value(backups, "instance", "default"),
                    "multi-write",
                )
            cache_config = _build_named_cache_config(
                self.cache,
                cachefs_backend == "cache",
                cachefs_instance,
                self.service_name,
                uses_runtime,
            )
            shared_redis_ttl = int(getattr(cachefs, "shared_redis_ttl_seconds", 0))
            cache_config["cachefs"]["shared_redis_ttl_seconds"] = (
                shared_redis_ttl if self.shared_redis_backend else 0
            )
        else:
            if uses_runtime:
                raise ValueError(
                    "top-level cache config is required when CacheFS, QueueFS, cache-backed "
                    "PathLock, coordination, cache-backed multi-write, or a required cache "
                    "consumer uses the shared Runtime"
                )
            cache_config = _disabled_cache_config(self.service_name)
        binding_config: Dict[str, Any] = {
            "service_name": self.service_name,
            "cache": cache_config,
            "pathlock": pathlock,
            "coordination": coordination,
        }

        if self.log is not None:
            binding_config["log"] = self.log

        if self.root_key is not None:
            if len(self.root_key) != 32:
                raise ValueError("root_key must be exactly 32 bytes")
            if self.provider_type is None:
                raise ValueError("provider_type is required when root_key is configured")
            binding_config["encryption"] = {
                "root_key": self.root_key,
                "provider_type": self.provider_type,
            }

        return binding_config


def _disabled_cache_config(service_name: str = DEFAULT_SERVICE_NAME) -> Dict[str, Any]:
    """Build the disabled cache config shape; service_name is carried at binding top level."""
    normalize_service_name(service_name)
    return {
        "enabled": False,
        "runtime_enabled": False,
        "instances": {},
        "cachefs": {
            "enabled": False,
            "instance": "default",
            "service_name": service_name,
            "shared_redis_ttl_seconds": 0,
        },
    }


def _require_cache_instance(cache_config: Any, instance: str, consumer: str) -> Any:
    """Return one configured cache instance or explain which consumer is invalid."""
    instances = _get_config_value(cache_config, "instances", {})
    configured = _get_config_value(instances, instance)
    if configured is None:
        raise ValueError(f"{consumer} references unknown cache instance '{instance}'")
    return configured


def _cache_default_ttl_seconds(instance: Any) -> int:
    """Return one cache instance's Redis default TTL after config defaults apply."""
    from openviking_cli.utils.config.agfs_config import RedisCacheConfig

    params = dict(_get_config_value(instance, "params", {}))
    return RedisCacheConfig.model_validate(params).default_ttl_seconds


def _build_named_cache_config(
    named_config: Any,
    cachefs_enabled: bool,
    cachefs_instance: str,
    service_name: str,
    runtime_enabled: bool,
) -> Dict[str, Any]:
    """Build named cache provider configs that share the top-level service name."""
    instances = {}
    for name, provider_config in _get_config_value(named_config, "instances", {}).items():
        provider = _get_config_value(provider_config, "provider").strip()
        params = dict(_get_config_value(provider_config, "params", {}))
        instance_config: Dict[str, Any] = {"provider": provider}
        if provider == "redis":
            from openviking_cli.utils.config.agfs_config import RedisCacheConfig

            instance_config["redis"] = RedisCacheConfig.model_validate(params).model_dump(
                mode="json"
            )
        else:
            instance_config["dynamic"] = params
        instances[name] = instance_config
    cache_config = _disabled_cache_config(service_name)
    cache_config.update(
        {
            "enabled": cachefs_enabled,
            "runtime_enabled": runtime_enabled,
            "instances": instances,
        }
    )
    cache_config["cachefs"]["enabled"] = cachefs_enabled
    cache_config["cachefs"]["instance"] = cachefs_instance
    return cache_config


def _run_coro_blocking(coro: Any) -> Any:
    """Run an async coroutine from sync startup code, even if an event loop is already running."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)

    result: list[Any] = []
    error: list[BaseException] = []

    def _runner() -> None:
        try:
            result.append(asyncio.run(coro))
        except BaseException as exc:
            error.append(exc)

    thread = Thread(target=_runner, daemon=True)
    thread.start()
    thread.join()
    if error:
        raise error[0]
    return result[0] if result else None


def _redis_service_keys(endpoints: Any, tls: bool = False) -> set[str]:
    """Normalize Redis endpoints into comparable service keys.

    The transport scheme is not part of the key: one host and port identifies
    one Redis service, and Redis applies ``maxmemory`` and the eviction policy
    to the whole service.
    """
    if not endpoints:
        return set()
    if isinstance(endpoints, str):
        endpoints = [endpoints]
    keys = set()
    for endpoint in endpoints:
        address = str(endpoint).strip()
        if not address:
            continue
        if "://" not in address:
            address = ("rediss" if tls else "redis") + f"://{address}"
        try:
            parsed = urlsplit(address)
            host = (parsed.hostname or "").lower()
            port = parsed.port
        except ValueError:
            continue
        if not host:
            continue
        default_port = 6380 if parsed.scheme.lower() == "rediss" else 6379
        keys.add(f"{host}:{port if port is not None else default_port}")
    return keys


def _cache_redis_service_keys(instance: Any) -> set[str]:
    """Return Redis service keys after applying cache instance defaults."""
    from openviking_cli.utils.config.agfs_config import RedisCacheConfig

    params = dict(_get_config_value(instance, "params", {}))
    redis = RedisCacheConfig.model_validate(params)
    return _redis_service_keys(redis.endpoints)


def _cache_shares_redis_backend(cache_config: Any, agfs_config: Any, expiry_config: Any) -> bool:
    """Whether the CacheFS-selected Redis service is shared with stateful users."""
    if cache_config is None:
        return False
    cachefs = _get_config_value(agfs_config, "cachefs")
    if _get_config_value(cachefs, "backend") != "cache":
        return False
    cachefs_instance = _get_config_value(cachefs, "instance", "default")
    cachefs_config = _require_cache_instance(cache_config, cachefs_instance, "CacheFS")
    if _get_config_value(cachefs_config, "provider") != "redis":
        return False
    cache_keys = _cache_redis_service_keys(cachefs_config)
    if not cache_keys:
        return False

    def shares_instance(consumer: Any, consumer_name: str) -> bool:
        """Compare CacheFS against the selected Redis instance for one consumer."""
        instance = _get_config_value(consumer, "instance", "default")
        selected = _require_cache_instance(cache_config, instance, consumer_name)
        if _get_config_value(selected, "provider") != "redis":
            return False
        selected_keys = _cache_redis_service_keys(selected)
        return bool(cache_keys & selected_keys)

    queuefs = _get_config_value(agfs_config, "queuefs")
    if _get_config_value(queuefs, "backend") == "cache" and shares_instance(queuefs, "QueueFS"):
        return True
    pathlock = _get_config_value(agfs_config, "pathlock")
    if _get_config_value(pathlock, "provider") == "cache" and shares_instance(pathlock, "PathLock"):
        return True
    coordination = _get_config_value(agfs_config, "coordination")
    if _get_config_value(coordination, "provider") == "cache" and shares_instance(
        coordination,
        "Coordination",
    ):
        return True
    backups = _get_config_value(agfs_config, "backups")
    if _get_config_value(backups, "provider", "filesystem") == "cache" and shares_instance(
        backups,
        "multi-write",
    ):
        return True
    expiry_cache = _get_config_value(expiry_config, "cache")
    expiry_instance = _get_config_value(expiry_cache, "instance")
    return (
        isinstance(expiry_instance, str)
        and bool(expiry_instance)
        and shares_instance({"instance": expiry_instance}, "Expiry")
    )


def _dump_openviking_config(config: Any) -> Dict[str, Any]:
    """Return a full OpenViking config dict for encryption bootstrap."""
    if hasattr(config, "to_dict"):
        dumped = config.to_dict()
    elif hasattr(config, "model_dump"):
        dumped = config.model_dump()
    elif isinstance(config, dict):
        dumped = config
    else:
        raise TypeError("OpenViking config must expose to_dict() or model_dump()")
    if not isinstance(dumped, dict):
        raise TypeError("OpenViking config dump must be a dictionary")
    return dumped


def build_runtime_ragfs_binding_config(
    config: Any,
    *,
    required_cache_instances: dict[str, str] | None = None,
) -> tuple[RagfsBindingConfig, Any | None]:
    """Build the runtime AGFS binding config from storage and encryption settings."""
    from openviking.crypto.config import bootstrap_encryption

    storage = _get_config_value(config, "storage")
    agfs_config = _get_config_value(storage, "agfs") if storage is not None else None
    if agfs_config is None:
        raise ValueError("OpenViking config storage.agfs is required")
    cache_config = _get_config_value(config, "cache")
    expiry_config = _get_config_value(config, "expiry")
    shared_redis_backend = _cache_shares_redis_backend(cache_config, agfs_config, expiry_config)
    required = dict(required_cache_instances or {})
    expiry_cache = _get_config_value(expiry_config, "cache")
    expiry_instance = _get_config_value(expiry_cache, "instance")
    if isinstance(expiry_instance, str) and expiry_instance:
        required["Expiry"] = expiry_instance

    log_config = _get_config_value(config, "log")
    log_level = _get_config_value(log_config, "level", "INFO")
    log_level = log_level.upper() if isinstance(log_level, str) else "INFO"
    log_output = _get_config_value(log_config, "output", "stdout")
    if log_output == "file":
        workspace = _get_config_value(storage, "workspace")
        log_dir = Path(workspace).resolve() / "log"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_output = str(log_dir / "openviking.log")
    binding_log = {
        "level": log_level,
        "output": log_output,
        "format": _get_config_value(log_config, "format", DEFAULT_LOG_FORMAT),
    }

    encryptor = _run_coro_blocking(bootstrap_encryption(_dump_openviking_config(config)))
    if encryptor is None:
        return RagfsBindingConfig(
            agfs=agfs_config,
            cache=cache_config,
            log=binding_log,
            service_name=_get_config_value(config, "service_name", DEFAULT_SERVICE_NAME),
            shared_redis_backend=shared_redis_backend,
            required_cache_instances=required,
        ), None

    root_key = _run_coro_blocking(encryptor.provider.get_root_key())
    if not isinstance(root_key, (bytes, bytearray)) or len(root_key) != 32:
        raise RuntimeError("encryption root_key must be exactly 32 bytes")

    return (
        RagfsBindingConfig(
            agfs=agfs_config,
            cache=cache_config,
            root_key=bytes(root_key),
            provider_type=encryptor.provider_type,
            log=binding_log,
            service_name=_get_config_value(config, "service_name", DEFAULT_SERVICE_NAME),
            shared_redis_backend=shared_redis_backend,
            required_cache_instances=required,
        ),
        encryptor,
    )


def resolve_queuefs_mount_point(config: Any = None) -> str:
    """Resolve QueueFS mount point for the current process.

    `shared` keeps the historical global queue root (`/queue`).
    `worker` isolates each worker under `/queue/worker-<index|pid>`.
    """
    mode = None
    if config is not None:
        storage = getattr(config, "storage", None)
        if storage is None and hasattr(config, "agfs"):
            storage = config
        agfs = getattr(storage, "agfs", None) if storage is not None else None
        queuefs = getattr(agfs, "queuefs", None) if agfs is not None else None
        mode = getattr(queuefs, "mode", None)

    if not mode:
        try:
            from openviking_cli.utils.config import get_openviking_config

            mode = get_openviking_config().storage.agfs.queuefs.mode
        except Exception:
            mode = "shared"

    if mode == "worker":
        identity = getattr(multiprocessing.current_process(), "_identity", ())
        if identity:
            worker_id = str(identity[0] - 1)
        else:
            worker_id = str(os.getpid())
        return f"/queue/worker-{worker_id}"
    return "/queue"


def _build_queuefs_plugin_config(
    agfs_config: Any, data_path: Path, service_name: str = DEFAULT_SERVICE_NAME
) -> Dict[str, Any]:
    """Build QueueFS plugin configuration from AGFS config."""
    default_queue_db_path = data_path / "_system" / "queue" / "queue.db"
    queuefs_config = getattr(agfs_config, "queuefs", None)

    backend = getattr(queuefs_config, "backend", "sqlite") if queuefs_config else "sqlite"
    plugin_config: Dict[str, Any] = {"backend": backend}

    if backend in {"sqlite", "sqlite3"}:
        plugin_config["recover_stale_sec"] = getattr(queuefs_config, "recover_stale_sec", 0)
        plugin_config["busy_timeout_ms"] = getattr(queuefs_config, "busy_timeout_ms", 5000)
        configured_queue_db_path = None
        if queuefs_config is not None:
            configured_queue_db_path = getattr(queuefs_config, "db_path", None)
        if not configured_queue_db_path:
            configured_queue_db_path = getattr(agfs_config, "queue_db_path", None)

        if configured_queue_db_path:
            queue_db_path = str(Path(configured_queue_db_path).expanduser().resolve())
        else:
            queue_db_path = str(default_queue_db_path)

        plugin_config["db_path"] = queue_db_path

    if backend in {"cache", "postgres"}:
        plugin_config["service_name"] = service_name
    if backend == "cache":
        plugin_config["instance"] = getattr(queuefs_config, "instance", "default")
    if backend == "postgres":
        plugin_config["postgres_dsn_env"] = getattr(queuefs_config, "postgres_dsn_env", None)
        plugin_config["postgres_lease_seconds"] = getattr(
            queuefs_config, "postgres_lease_seconds", 60
        )

    return plugin_config


def _generate_plugin_config(
    agfs_config: Any,
    data_path: Path,
    server_encryption_enabled: bool = False,
    *,
    service_name: str = DEFAULT_SERVICE_NAME,
) -> Dict[str, Any]:
    """Dynamically generate RAGFS plugin configuration based on backend type."""
    service_name = normalize_service_name(service_name)
    config = {
        "serverinfofs": {
            "enabled": True,
            "path": "/serverinfo",
            "config": {
                "version": "1.0.0",
            },
        },
        "queuefs": {
            "enabled": True,
            "path": "/queue",
            "config": _build_queuefs_plugin_config(agfs_config, data_path, service_name),
        },
    }

    backend = getattr(agfs_config, "backend", "local")
    s3_config = getattr(agfs_config, "s3", None)
    vikingfs_path = data_path / "viking"

    # Check for multi-write configuration
    backups_config = getattr(agfs_config, "backups", None)
    redirects_config = getattr(agfs_config, "redirects", None)
    if redirects_config is not None:
        logger.info("storage.agfs.redirects is deprecated and ignored")

    # Build primary backend plugin config
    primary_plugin_config: Dict[str, Any] = {}

    if backend == "local":
        primary_plugin_config = {
            "local_dir": str(vikingfs_path),
        }
    elif backend == "s3" and s3_config:
        primary_plugin_config = _serialize_s3_plugin_params(s3_config)

    # Build the mount config dict for the primary backend
    mount_config: Dict[str, Any] = dict(primary_plugin_config)

    # Add multi-write fields if backups are configured
    if backups_config is not None:
        # Serialize backups config to dict for FFI JSON passthrough
        mount_config["backups"] = _serialize_backups_config(backups_config, data_path, service_name)
        mount_config["server_encryption_enabled"] = server_encryption_enabled
        mount_config["primary_encryption_enabled"] = server_encryption_enabled

    # Determine the plugin type name for the primary backend
    if backend == "local":
        plugin_name = "localfs"
    elif backend == "s3":
        plugin_name = "s3fs"
    elif backend == "memory":
        plugin_name = "memfs"
    else:
        plugin_name = backend

    config[plugin_name] = {
        "enabled": True,
        "path": "/local",
        "config": mount_config,
    }

    snapshot = getattr(agfs_config, "grep_snapshot", None)
    if snapshot is not None:
        if backend != "local" or backups_config is not None or server_encryption_enabled:
            raise ValueError("grep_snapshot requires a plaintext local backend without backups")
        config["grep_snapshot"] = {
            "enabled": True,
            "path": f"/local/{snapshot.account}/resources/{snapshot.resource}",
            "config": {
                "file": str(Path(snapshot.file).resolve(strict=True)),
                "mode": snapshot.mode,
            },
        }

    return config


def _map_backend_to_plugin_name(backend: str) -> str:
    """Map user-facing backend name to Rust plugin name."""
    mapping = {
        "local": "localfs",
        "s3": "s3fs",
        "memory": "memfs",
    }
    return mapping.get(backend, backend)


def _get_config_value(config: Any, key: str, default: Any = None) -> Any:
    """Read one value from a dict-like or object-like config."""
    if isinstance(config, dict):
        return config.get(key, default)
    return getattr(config, key, default)


def _get_backend_specific_params(item: Any) -> Any:
    """Return backend-specific nested params from one backup item using the backend name key."""
    params = _get_config_value(item, "params")
    if params is not None:
        return params
    backend_params = _get_config_value(item, "backend_params")
    if backend_params is not None:
        return backend_params

    backend_type = _get_config_value(item, "backend")
    if not isinstance(backend_type, str):
        return None
    return _get_config_value(item, backend_type)


def _serialize_s3_plugin_params(s3_config: Any) -> Dict[str, Any]:
    """Serialize user-facing S3 config into Rust s3fs plugin parameters."""
    directory_marker_mode = _get_config_value(s3_config, "directory_marker_mode")
    return {
        "bucket": _get_config_value(s3_config, "bucket"),
        "region": _get_config_value(s3_config, "region"),
        "access_key_id": _get_config_value(s3_config, "access_key"),
        "secret_access_key": _get_config_value(s3_config, "secret_key"),
        "endpoint": _get_config_value(s3_config, "endpoint"),
        "prefix": _get_config_value(s3_config, "prefix", ""),
        "disable_ssl": not _get_config_value(s3_config, "use_ssl", True),
        "use_path_style": _get_config_value(s3_config, "use_path_style", True),
        "directory_marker_mode": directory_marker_mode.value
        if hasattr(directory_marker_mode, "value")
        else directory_marker_mode,
        "disable_batch_delete": _get_config_value(s3_config, "disable_batch_delete", False),
        "normalize_encoding_chars": _get_config_value(
            s3_config, "normalize_encoding_chars", "?#%+@"
        ),
        "auto_detect_content_type": _get_config_value(s3_config, "auto_detect_content_type", False),
        "cache_enabled": _get_config_value(s3_config, "cache_enabled", True),
    }


def _dump_config_object(config: Any) -> Dict[str, Any]:
    """Dump a pydantic or attribute-style config object without None values."""
    if hasattr(config, "model_dump"):
        return config.model_dump(exclude_none=True)
    if isinstance(config, dict):
        return {key: value for key, value in config.items() if value is not None}
    return {
        key: value
        for key, value in vars(config).items()
        if value is not None and not key.startswith("_")
    }


def _serialize_s3_backup_params(
    _item: Any, backend_config: Any, _data_path: Path
) -> Dict[str, Any]:
    """Serialize one S3 backup item into the Rust s3fs parameter shape."""
    if backend_config is None:
        return {}
    return _serialize_s3_plugin_params(backend_config)


def _serialize_local_backup_params(
    item: Any, backend_config: Any, data_path: Path
) -> Dict[str, Any]:
    """Serialize one local backup item and map workspace to the localfs local_dir param."""
    local_dir = (
        _get_config_value(backend_config, "workspace") if backend_config is not None else None
    )
    if local_dir is None:
        local_dir = data_path / "_backups" / _get_config_value(item, "name")
    local_dir_path = Path(local_dir).expanduser()
    return {"local_dir": str(local_dir_path)}


def _serialize_generic_backup_params(
    _item: Any, backend_config: Any, _data_path: Path
) -> Dict[str, Any]:
    """Serialize one backup item with the generic config dumper."""
    if backend_config is None:
        return {}
    return _dump_config_object(backend_config)


def _backup_param_serializers() -> Dict[str, Callable[[Any, Any, Path], Dict[str, Any]]]:
    """Return the serializer registry keyed by user-facing backup backend type."""
    return {
        "s3": _serialize_s3_backup_params,
        "local": _serialize_local_backup_params,
    }


def _serialize_backup_params(item: Any, data_path: Path) -> Dict[str, Any]:
    """Serialize backend-specific params for one backup item via the serializer registry."""
    backend_type = _get_config_value(item, "backend")
    backend_config = _get_backend_specific_params(item)
    serializer = _backup_param_serializers().get(backend_type, _serialize_generic_backup_params)
    return serializer(item, backend_config, data_path)


def _normalize_backup_item(item: Any, data_path: Path) -> Dict[str, Any]:
    """Normalize one raw backup item for Rust while preserving unknown future fields."""
    item_dict = _dump_config_object(item)
    backend_type = _get_config_value(item, "backend")
    item_dict["backend"] = _map_backend_to_plugin_name(backend_type)
    item_dict.pop("backend_params", None)
    if isinstance(backend_type, str):
        item_dict.pop(backend_type, None)

    params = _serialize_backup_params(item, data_path)
    if params:
        item_dict["params"] = params
    else:
        item_dict.pop("params", None)

    return item_dict


def _serialize_backups_config(
    backups_config: Any, data_path: Path, service_name: str = DEFAULT_SERVICE_NAME
) -> Dict[str, Any]:
    """Serialize V2 backups while warning about and stripping legacy fields."""
    result = _dump_config_object(backups_config)
    deprecated_fields = []
    for field_name in (
        "sync_type",
        "write_ack_count",
        "write_ack_timeout_ms",
        "write_concurrency",
        "retry_interval_ms",
        "retry_backoff_base_ms",
        "retry_max_retries_per_round",
        "retry_quarantine_after_failures",
        "read_probe_cache_ttl_ms",
    ):
        if field_name in result:
            deprecated_fields.append(field_name)
            result.pop(field_name)

    items = []
    for item in _get_config_value(backups_config, "items", []):
        normalized = _normalize_backup_item(item, data_path)
        for field_name in ("timeout", "operations", "excludes"):
            if field_name in normalized:
                deprecated_fields.append(f"items.{field_name}")
                normalized.pop(field_name)
        items.append(normalized)
    result["items"] = items

    if deprecated_fields:
        logger.info(
            "deprecated backups configuration fields ignored fields=%s",
            ", ".join(dict.fromkeys(deprecated_fields)),
        )
    result["service_name"] = service_name
    return result


def _build_git_config_dict(git_config: Any, storage_path: Path) -> Dict[str, Any]:
    """Build an in-memory git config dict consumed by the ragfs binding.

    The returned dict mirrors the Rust ``GitConfig`` serde struct so the binding
    deserializes it verbatim from the ``config["git"]`` section, without writing
    any TOML file. For ``backend == "local"`` a ``local`` sub-dict is emitted
    (defaulting ``base_dir`` to ``{storage_path}/.ovgit`` when empty); for
    ``backend == "s3"`` an ``s3`` sub-dict is emitted with keys matching the Rust
    ``GitS3ConfigPy`` struct. ``snapshot`` is copied from the Python config
    model, with the default SnapshotLog SQLite path resolved under
    ``storage_path`` so independent workspaces do not share one index DB.
    """
    backend = getattr(git_config, "backend", "local")
    result: Dict[str, Any] = {
        "enabled": bool(getattr(git_config, "enabled", False)),
        "backend": backend,
        "default_branch": getattr(git_config, "default_branch", "main"),
        "author_name": getattr(git_config, "author_name", "viking-bot"),
        "author_email": getattr(git_config, "author_email", "bot@viking.local"),
    }
    snapshot = getattr(git_config, "snapshot", None)
    if snapshot is not None:
        if hasattr(snapshot, "model_dump"):
            result["snapshot"] = snapshot.model_dump(mode="json", exclude_none=True)
        elif isinstance(snapshot, dict):
            result["snapshot"] = dict(snapshot)
        snapshot_log = result.get("snapshot", {}).get("log")
        if isinstance(snapshot_log, dict) and snapshot_log.get("provider", "sqlite") == "sqlite":
            sqlite_cfg = snapshot_log.setdefault("sqlite", {})
            if isinstance(sqlite_cfg, dict) and not sqlite_cfg.get("path"):
                sqlite_cfg["path"] = str(
                    storage_path / "_system" / "snapshot" / "log" / "snapshot_log.db"
                )

    if backend == "s3":
        s3_cfg = getattr(git_config, "s3", None)
        if s3_cfg is None:
            raise ValueError("git backend 's3' requires a [git.s3] section")
        s3_dict: Dict[str, Any] = {
            "bucket": getattr(s3_cfg, "bucket", ""),
            "region": getattr(s3_cfg, "region", "us-east-1"),
            "prefix": getattr(s3_cfg, "prefix", ".ovgit"),
            "endpoint": getattr(s3_cfg, "endpoint", ""),
            "cas_mode": getattr(s3_cfg, "cas_mode", "native"),
            "use_path_style": bool(getattr(s3_cfg, "use_path_style", True)),
        }
        # Only emit credentials when provided; otherwise the binding falls back
        # to the SDK default credentials chain.
        access_key = getattr(s3_cfg, "access_key", None)
        secret_key = getattr(s3_cfg, "secret_key", None)
        if access_key:
            s3_dict["access_key"] = access_key
        if secret_key:
            s3_dict["secret_key"] = secret_key
        result["s3"] = s3_dict
        return result

    # Default: local backend
    local_cfg = getattr(git_config, "local", None)
    base_dir = getattr(local_cfg, "base_dir", "") if local_cfg is not None else ""
    if not base_dir:
        base_dir = str(storage_path / ".ovgit")
    else:
        base_dir = str(Path(base_dir).expanduser())

    result["local"] = {"base_dir": base_dir}
    return result


def create_agfs_client(config: RagfsBindingConfig, *, git_config: Any = None) -> Any:
    """
    Create a RAGFS client based on the provided configuration.

    Args:
        config: Single runtime config object containing both backend mount settings and
            construction-time binding sections.
        git_config: Optional GitConfig. When provided and ``enabled`` is True,
            the git config is built into an in-memory dict and injected into the
            binding ``config`` under the ``git`` key so the binding exposes git_*
            methods. No file is written to disk. When None or disabled, the client
            is constructed without a git section (legacy behavior).

    Returns:
        A RAGFSBindingClient instance.
    """
    if config is None:
        raise ValueError("config cannot be None")

    # Import binding client
    from openviking.pyagfs import get_binding_client

    RAGFSBindingClient, _ = get_binding_client()

    if RAGFSBindingClient is None:
        raise ImportError(
            "RAGFS binding client is not available. The native library (ragfs_python) "
            "could not be loaded. Please run 'pip install -e .' in the project root "
            "to build and install the RAGFS SDK with native bindings."
        )

    agfs_config = config.agfs if isinstance(config, RagfsBindingConfig) else config
    binding_dict = config.to_binding_dict()
    if git_config is not None and getattr(git_config, "enabled", False):
        path_str = getattr(agfs_config, "path", None)
        if path_str is None:
            raise ValueError("agfs_config.path is required when git is enabled")
        storage_path = Path(path_str).resolve()
        binding_dict["git"] = _build_git_config_dict(git_config, storage_path)

    # Construction-time decides whether the stack includes the encryption layer.
    config_path = resolve_config_path(None, OPENVIKING_CONFIG_ENV, DEFAULT_OV_CONF)
    client = RAGFSBindingClient(
        str(config_path) if config_path else None,
        config=binding_dict,
    )

    # Automatically mount backend for binding client
    mount_agfs_backend(client, config)

    return client


def mount_agfs_backend(agfs: Any, config: RagfsBindingConfig | Any) -> None:
    """
    Mount backend filesystem for a RAGFS client based on configuration.

    Args:
        agfs: RAGFS client instance.
        config: RagfsBindingConfig or raw AGFS backend config for direct mount tests.
    """
    # Check for the presence of a `mount` method
    if not callable(getattr(agfs, "mount", None)):
        return

    agfs_config = config.agfs if isinstance(config, RagfsBindingConfig) else config
    path_str = getattr(agfs_config, "path", None)
    if path_str is None:
        raise ValueError("agfs_config.path is required for mounting backend")

    data_path = Path(path_str).resolve()
    vikingfs_path = data_path / "viking"

    vikingfs_path.mkdir(parents=True, exist_ok=True)

    # 1. Mount standard plugins
    server_encryption_enabled = (
        config.encryption_enabled() if isinstance(config, RagfsBindingConfig) else False
    )
    config = _generate_plugin_config(
        agfs_config,
        data_path,
        server_encryption_enabled=server_encryption_enabled,
        service_name=config.service_name
        if isinstance(config, RagfsBindingConfig)
        else DEFAULT_SERVICE_NAME,
    )

    for plugin_name, plugin_config in config.items():
        mount_path = plugin_config["path"]
        if plugin_name == "grep_snapshot":
            # Parent listings are served by LocalFS. An empty mountpoint makes the
            # snapshot discoverable without shadowing live files in that backend.
            mountpoint = vikingfs_path / mount_path.removeprefix("/local/")
            if mountpoint.resolve() != mountpoint:
                raise ValueError("grep_snapshot requires a local resource path without symlinks")
            mountpoint.mkdir(parents=True, exist_ok=True)
            if any(mountpoint.iterdir()):
                raise ValueError("grep_snapshot requires an empty local resource mountpoint")
        # Ensure localfs directory exists before mounting
        if plugin_name == "localfs" and "local_dir" in plugin_config.get("config", {}):
            local_dir = plugin_config["config"]["local_dir"]
            os.makedirs(local_dir, exist_ok=True)
            logger.debug("localfs storage directory ensured")
        for backup_item in plugin_config.get("config", {}).get("backups", {}).get("items", []):
            if backup_item.get("backend") != "localfs":
                continue
            backup_local_dir = backup_item.get("params", {}).get("local_dir")
            if backup_local_dir:
                os.makedirs(backup_local_dir, exist_ok=True)
        # Ensure queuefs db_path parent directory exists before mounting
        if plugin_name == "queuefs" and "db_path" in plugin_config.get("config", {}):
            db_path = plugin_config["config"]["db_path"]
            os.makedirs(os.path.dirname(db_path), exist_ok=True)

        try:
            agfs.unmount(mount_path)
        except Exception:
            pass
        try:
            cfg = plugin_config.get("config", {})
            logger.debug(
                "mounting storage plugin=%s path=%s config_fields=%d",
                plugin_name,
                safe_path_for_log(mount_path),
                len(cfg) if isinstance(cfg, dict) else 0,
            )
            agfs.mount(plugin_name, mount_path, cfg)
            logger.debug("storage plugin mounted plugin=%s", plugin_name)
        except Exception as e:
            logger.debug(
                "storage plugin mount failed plugin=%s error_type=%s",
                plugin_name,
                type(e).__name__,
            )
            raise
