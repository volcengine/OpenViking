# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from pathlib import Path
from typing import Any, Dict

from pydantic import BaseModel, Field, model_validator

from openviking_cli.utils.logger import get_logger

from .agfs_config import AGFSConfig
from .meta_store_config import MetaStoreConfig, reject_legacy_meta_store_config
from .parse_output_config import ParseOutputConfig
from .transaction_config import TransactionConfig
from .vectordb_config import VectorDBBackendConfig

logger = get_logger(__name__)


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

    meta_store: MetaStoreConfig | None = None

    params: Dict[str, Any] = Field(
        default_factory=dict, description="Additional storage-specific parameters"
    )

    @model_validator(mode="before")
    @classmethod
    def reject_legacy_store_configs(cls, data: Any) -> Any:
        reject_legacy_meta_store_config(data)
        return data

    @model_validator(mode="after")
    def resolve_paths(self):
        """Normalize storage paths and map legacy transaction settings into native pathlock config."""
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
        from openviking.service.task.store_base import TaskWorkStore
        from openviking.service.task.store_file import FileTaskWorkStore
        from openviking.service.task.tracker import TaskTracker

        meta = self.meta_store
        if meta is None:
            provider = "file" if FileTaskWorkStore.has_task_store(agfs) else "sqlite"
        elif meta.provider == "http":
            return TaskTracker(store=self._build_task_service(meta).tasks)
        else:
            provider = meta.provider
        params = (
            meta.store_params("task", self.workspace)
            if meta is not None and provider != "file"
            else {}
        )

        store: TaskWorkStore
        if provider == "mysql":
            from openviking.service.task.store_mysql import MySQLTaskWorkStore

            store = MySQLTaskWorkStore(params=params, service_name=service_name)
        elif provider == "postgres":
            from openviking.service.task.store_postgres import PostgresTaskWorkStore

            store = PostgresTaskWorkStore(params=params, service_name=service_name)
        elif provider == "sqlite":
            from openviking.service.task.store_sqlite import SQLiteTaskWorkStore

            params.setdefault("path", str(Path(self.workspace) / "task_store" / "tasks.db"))
            store = SQLiteTaskWorkStore(params=params, service_name=service_name)
        else:
            store = FileTaskWorkStore(agfs)
        return TaskTracker(store=store)

    def build_watch_store(self, *, service_name: str, viking_fs: Any):
        """Build the configured Watch store."""
        meta = self.meta_store
        if meta is None or meta.provider == "file":
            from openviking.resource.watch_store_file import FileWatchStore

            return FileWatchStore(viking_fs)
        if meta.provider == "http":
            return self._build_task_service(meta).watches
        provider = meta.provider
        params = meta.store_params("watch", self.workspace)
        if provider == "postgres":
            from openviking.resource.watch_store_postgres import PostgresWatchStore

            return PostgresWatchStore(service_name=service_name, params=params)
        if provider == "mysql":
            from openviking.resource.watch_store_mysql import MySQLWatchStore

            return MySQLWatchStore(service_name=service_name, params=params)
        from openviking.resource.watch_store_sqlite import SQLiteWatchStore

        return SQLiteWatchStore(service_name=service_name, params=params)

    def build_compile_store(self, service_name: str):
        """Build the selected Compile store; file is wired with AGFS."""
        meta = self.meta_store
        if meta is None or meta.provider == "file":
            return None
        if meta.provider == "http":
            from openviking.storage.task_service.compile import HTTPCompileStore

            return HTTPCompileStore(self._build_task_service(meta))
        provider = meta.provider
        params = meta.store_params("compile", self.workspace)
        try:
            if provider == "mysql":
                from openviking.service.compile.store_mysql import MySQLCompileStore

                return MySQLCompileStore(params=params, service_name=service_name)
            if provider == "postgres":
                from openviking.service.compile.store_postgres import PostgresCompileStore

                return PostgresCompileStore(params=params, service_name=service_name)
            from openviking.service.compile.store_sqlite import SQLiteCompileStore

            return SQLiteCompileStore(params=params, service_name=service_name)
        except ImportError as exc:
            raise RuntimeError(
                f"Compile {provider} storage requires openviking[{provider}]"
            ) from exc

    @staticmethod
    def _build_task_service(meta: MetaStoreConfig):
        from openviking.storage.task_service import HTTPTaskService

        return HTTPTaskService.from_meta_store(meta.params)
