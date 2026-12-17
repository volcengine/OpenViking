# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from pathlib import Path
from typing import Any, Dict

from pydantic import (
    BaseModel,
    Field,
    field_validator,
    model_serializer,
    model_validator,
)

from openviking_cli.utils.logger import get_logger

from .agfs_config import AGFSConfig
from .meta_store_config import MetaStoreConfig, warn_legacy_stores
from .parse_output_config import ParseOutputConfig
from .transaction_config import TransactionConfig
from .vectordb_config import VectorDBBackendConfig

logger = get_logger(__name__)

_DOMAIN_STORES = ("task_store", "watch_store", "compile_store")


class TaskStoreConfig(BaseModel):
    """Durable Task/Work backend selection."""

    provider: str = "file"
    params: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("provider")
    @classmethod
    def normalize_provider(cls, provider: str) -> str:
        provider = provider.strip().lower()
        if provider not in {"file", "mysql", "postgres", "sqlite"}:
            raise ValueError(
                "storage.task_store.provider must be 'file', 'mysql', 'postgres' or 'sqlite', "
                f"got {provider!r}"
            )
        return provider


class WatchStoreConfig(BaseModel):
    """Watch store: a single-process control file or shared relational metadata."""

    provider: str = "file"
    params: Dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def normalize_provider(self):
        self.provider = self.provider.strip().lower()
        if self.provider not in {"file", "mysql", "postgres", "sqlite"}:
            raise ValueError(
                "storage.watch_store.provider must be 'file', 'mysql', 'postgres' or 'sqlite', "
                f"got {self.provider!r}"
            )
        if self.provider == "sqlite":
            unknown = self.params.keys() - {
                "path",
                "busy_timeout_ms",
                "table",
                "credential_encryption_key",
            }
            if unknown:
                raise ValueError(
                    f"Unknown SQLite watch store parameters: {', '.join(sorted(unknown))}"
                )
            path = self.params.get("path")
            if path is not None and (
                not isinstance(path, str) or not path or not Path(path).is_absolute()
            ):
                raise ValueError("storage.watch_store.params.path must be an absolute local path")
            timeout = self.params.get("busy_timeout_ms", 5000)
            if isinstance(timeout, bool) or not isinstance(timeout, int) or timeout <= 0:
                raise ValueError(
                    "storage.watch_store.params.busy_timeout_ms must be a positive integer"
                )
        return self


class CompileStoreConfig(BaseModel):
    """Persistent Compile configuration and run history backend."""

    provider: str = "file"
    params: Dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def normalize_provider(self):
        self.provider = self.provider.strip().lower()
        if self.provider not in {"file", "mysql", "postgres", "sqlite"}:
            raise ValueError(
                "storage.compile_store.provider must be 'file', 'mysql', 'postgres' or 'sqlite'"
            )
        return self


class StorageConfig(BaseModel):
    """Configuration for storage backend.

    The `workspace` field is the primary configuration for local data storage.
    When `workspace` is set, it overrides the deprecated `path` fields in
    `agfs` and `vectordb` configurations.
    """

    workspace: str = Field(default="./data", description="Local data storage path (primary)")
    skip_process_lock: bool = Field(
        default=False,
        description=(
            "Skip the workspace file lock for embedded vector backends ('local', 'cuvs'). "
            "Other backends do not acquire this lock. Use only when you explicitly accept "
            "the risk of multi-process contention on embedded vector storage."
        ),
    )

    agfs: AGFSConfig = Field(default_factory=AGFSConfig, description="AGFS configuration")

    transaction: TransactionConfig = Field(
        default_factory=TransactionConfig,
        description="Transaction mechanism configuration",
    )

    vectordb: VectorDBBackendConfig | None = Field(
        default_factory=VectorDBBackendConfig,
        description="VectorDB backend configuration",
    )

    parse_output: ParseOutputConfig = Field(
        default_factory=ParseOutputConfig,
        description="Where parsers write intermediate artifacts (agfs temp or local dir)",
    )

    task_store: TaskStoreConfig = Field(
        default_factory=TaskStoreConfig,
        description="Persistent Task/Work storage backend",
    )

    watch_store: WatchStoreConfig = Field(
        default_factory=WatchStoreConfig,
        description="Watch task and scheduling storage backend",
    )

    compile_store: CompileStoreConfig = Field(default_factory=CompileStoreConfig)
    meta_store: MetaStoreConfig | None = None

    params: Dict[str, Any] = Field(
        default_factory=dict, description="Additional storage-specific parameters"
    )

    @model_validator(mode="before")
    @classmethod
    def ignore_deprecated_task_tracker(cls, data: Any) -> Any:
        if isinstance(data, dict) and "task_service" in data:
            raise ValueError("Use storage.meta_store instead of storage.task_service")
        if isinstance(data, dict) and data.get("meta_store") is None:
            legacy = [f"storage.{name}" for name in _DOMAIN_STORES if name in data]
            if legacy:
                warn_legacy_stores(*legacy)
        if isinstance(data, dict) and "task_tracker" in data:
            data = dict(data)
            data.pop("task_tracker", None)
            logger.info(
                "'task_tracker' is deprecated and ignored. Task records are always persisted.",
                extra={"degraded": True},
            )
        return data

    @model_validator(mode="after")
    def resolve_paths(self):
        """Normalize storage paths and map legacy transaction settings into native pathlock config."""
        if self.meta_store is not None and self.model_fields_set.intersection(_DOMAIN_STORES):
            raise ValueError(
                "storage.meta_store cannot be combined with task_store, watch_store, "
                "or compile_store"
            )
        if "lock_timeout" in self.transaction.model_fields_set:
            logger.info(
                "'transaction.lock_timeout' is deprecated and ignored. The runtime wait timeout is fixed at 0.0 seconds.",
                extra={"degraded": True},
            )

        if (
            "lock_expire" in self.transaction.model_fields_set
            and "lock_expire_secs" not in self.agfs.pathlock.model_fields_set
        ):
            self.agfs.pathlock.lock_expire_secs = self.transaction.lock_expire
            logger.info(
                "'transaction.lock_expire' is deprecated. Mapped to 'storage.agfs.pathlock.lock_expire_secs'."
            )
        elif "lock_expire" in self.transaction.model_fields_set:
            logger.info(
                "'transaction.lock_expire' is deprecated and ignored because 'storage.agfs.pathlock.lock_expire_secs' is set.",
                extra={"degraded": True},
            )

        if "redo_recovery_enabled" in self.transaction.model_fields_set:
            logger.info(
                "'transaction.redo_recovery_enabled' is deprecated and ignored. Session commit phase-2 recovery now resumes from the persistent 'session_commit' queue.",
                extra={"degraded": True},
            )

        # Update paths to use workspace (expand ~ first)
        workspace_path = Path(self.workspace).expanduser().resolve()
        workspace_path.mkdir(parents=True, exist_ok=True)
        self.workspace = str(workspace_path)
        self.agfs.path = self.workspace
        if self.vectordb is not None:
            self.vectordb.path = self.workspace
        # logger.info(f"StorageConfig: Using workspace '{self.workspace}' for storage")
        return self

    def get_upload_temp_dir(self) -> Path:
        """Get the temporary directory for file uploads.

        Returns:
            Path to {workspace}/temp/upload directory
        """
        workspace_path = Path(self.workspace).expanduser().resolve()
        upload_temp_dir = workspace_path / "temp" / "upload"
        upload_temp_dir.mkdir(parents=True, exist_ok=True)
        return upload_temp_dir

    def build_task_tracker(self, agfs: Any, *, service_name: str | None = None):
        """Build the persistent TaskTracker from storage config."""
        from openviking.service.task.store import PersistentTaskStore, TaskWorkStore
        from openviking.service.task.tracker import TaskTracker

        if self.meta_store is not None and self.meta_store.provider == "http":
            return TaskTracker(store=self._build_task_service(self.meta_store).tasks)
        provider = self.meta_store.provider if self.meta_store else self.task_store.provider
        if self.meta_store is None and "provider" not in self.task_store.model_fields_set:
            provider = "file" if PersistentTaskStore.has_task_store(agfs) else "sqlite"

        store: TaskWorkStore
        if provider == "mysql":
            from openviking.service.task.store_mysql import MySQLTaskWorkStore

            store = MySQLTaskWorkStore(params=self.task_store.params, service_name=service_name)
        elif provider == "postgres":
            from openviking.service.task.store_postgres import PostgresTaskWorkStore

            store = PostgresTaskWorkStore(params=self.task_store.params, service_name=service_name)
        elif provider == "sqlite":
            from openviking.service.task.store_sqlite import SQLiteTaskWorkStore

            params = (
                self.meta_store.sqlite_store_params("task", self.workspace)
                if self.meta_store
                else dict(self.task_store.params)
            )
            params.setdefault("path", str(Path(self.workspace) / "task_store" / "tasks.db"))
            store = SQLiteTaskWorkStore(params=params, service_name=service_name)
        else:
            store = PersistentTaskStore(agfs)
        return TaskTracker(store=store)

    def build_watch_store(self, *, service_name: str, viking_fs: Any):
        """Build the configured Watch store."""
        if self.meta_store is not None and self.meta_store.provider == "http":
            return self._build_task_service(self.meta_store).watches
        provider = self.meta_store.provider if self.meta_store else self.watch_store.provider
        if provider == "postgres":
            from openviking.resource.watch_store_postgres import PostgresWatchStore

            return PostgresWatchStore(service_name=service_name, params=self.watch_store.params)
        if provider == "mysql":
            from openviking.resource.watch_store_mysql import MySQLWatchStore

            return MySQLWatchStore(service_name=service_name, params=self.watch_store.params)
        if provider == "sqlite":
            from openviking.resource.watch_store_sqlite import SQLiteWatchStore

            params = (
                self.meta_store.sqlite_store_params("watch", self.workspace)
                if self.meta_store
                else dict(self.watch_store.params)
            )
            if params.get("path") is None:
                params["path"] = str(Path(self.workspace) / "_system" / "watch" / "watch.db")
            return SQLiteWatchStore(service_name=service_name, params=params)
        from openviking.resource.watch_store_file import FileWatchStore

        return FileWatchStore(viking_fs)

    def build_compile_store(self, service_name: str):
        """Build the selected Compile store; file is wired with AGFS."""
        if self.meta_store is not None and self.meta_store.provider == "http":
            from openviking.storage.task_service.compile import HTTPCompileStore

            return HTTPCompileStore(self._build_task_service(self.meta_store))
        provider = self.meta_store.provider if self.meta_store else self.compile_store.provider
        if provider == "file":
            return None
        params = (
            self.meta_store.sqlite_store_params("compile", self.workspace)
            if self.meta_store
            else dict(self.compile_store.params)
        )
        try:
            if provider == "mysql":
                from openviking.service.compile.store_mysql import MySQLCompileStore

                return MySQLCompileStore(params=params, service_name=service_name)
            if provider == "postgres":
                from openviking.service.compile.store_postgres import PostgresCompileStore

                return PostgresCompileStore(params=params, service_name=service_name)
            from openviking.service.compile.store_sqlite import SQLiteCompileStore

            params.setdefault("path", str(Path(self.workspace) / "compile_store" / "compile.db"))
            return SQLiteCompileStore(params=params, service_name=service_name)
        except ImportError as exc:
            raise RuntimeError(
                f"Compile {provider} storage requires openviking[{provider}]"
            ) from exc

    @staticmethod
    def _build_task_service(meta: MetaStoreConfig):
        from openviking.storage.task_service import HTTPTaskService

        return HTTPTaskService.from_meta_store(meta.params)

    @model_serializer(mode="wrap")
    def _serialize_storage(self, handler):
        data = handler(self)
        if self.meta_store is not None:
            for field in _DOMAIN_STORES:
                data.pop(field, None)
            return data

        # Defaults are not explicit backend selections. Emitting them would
        # disable Task auto-detection and trigger deprecation warnings on reload.
        for field in _DOMAIN_STORES:
            store = getattr(self, field)
            if (
                field not in self.model_fields_set
                and not store.model_fields_set
                and not store.params
            ):
                data.pop(field, None)
        if "task_store" in data and "provider" not in self.task_store.model_fields_set:
            data["task_store"].pop("provider", None)
        return data
