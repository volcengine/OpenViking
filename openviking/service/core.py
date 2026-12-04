# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
OpenViking Service Core.

Main service class that composes all sub-services and manages infrastructure lifecycle.
"""

from __future__ import annotations

import asyncio
import inspect
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Optional

from openviking.core.directories import DirectoryInitializer
from openviking.core.namespace import canonical_user_root
from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.privacy.sanitizer import PrivacySanitizer
from openviking.privacy.service import UserPrivacyConfigService
from openviking.resource.watch_manager import WatchManager
from openviking.resource.watch_runtime import WatchRuntime
from openviking.server.identity import RequestContext, Role
from openviking.service.agent_evolution_service import AgentEvolutionService
from openviking.service.compile_scheduler import CompileScheduler, build_credential_encryptor
from openviking.service.compile_service import CompileService
from openviking.service.compile_targets import CompileLifecycle, CompileStateStore, CompileStore
from openviking.service.debug_service import DebugService
from openviking.service.external_task_service import ExternalTaskService, set_external_task_service
from openviking.service.fs_service import FSService
from openviking.service.mcp_service import MCPService
from openviking.service.mineru_preflight import wait_for_mineru_ready
from openviking.service.pack_service import PackService
from openviking.service.pack_tasks import PackTasks
from openviking.service.resource_memory_link_service import ResourceMemoryLinkService
from openviking.service.resource_service import ResourceService
from openviking.service.rule_cleanup import RuleCleanupScheduler
from openviking.service.rule_service import RuleService
from openviking.service.search_service import SearchService
from openviking.service.session_auto_commit import SessionAutoCommitScheduler
from openviking.service.session_service import SessionService
from openviking.service.task_tracker import (
    get_task_tracker,
    run_tracked_operation,
    set_task_tracker,
)
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.service.task_work_index import (
    bind_task_context,
    get_enqueued_work_ids,
    get_task_context,
)
from openviking.session import create_session_compressor
from openviking.storage.acl import AclManager
from openviking.storage.collection_schemas import init_context_collection
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.index_consistency import check_index_consistency
from openviking.storage.live_context_mount_store import (
    LiveContextMountStore,
    resolve_mount_database_path,
)
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.queuefs.add_resource_processor import AddResourceProcessor
from openviking.storage.queuefs.compile_target_tag_processor import CompileTargetTagProcessor
from openviking.storage.queuefs.content_write_processor import ContentWriteProcessor
from openviking.storage.queuefs.external_task_processor import ExternalTaskProcessor
from openviking.storage.queuefs.queue_manager import QueueManager, init_queue_manager
from openviking.storage.queuefs.reindex_processor import ReindexProcessor
from openviking.storage.queuefs.session_commit_processor import SessionCommitProcessor
from openviking.storage.viking_fs import VikingFS, init_viking_fs
from openviking.storage.vikingdb_manager import VikingDBManager
from openviking.system_assets.reconcile import AccountLister, SystemAssetReconciler
from openviking.system_assets.sync import SystemAssetSynchronizer
from openviking.utils.agfs_utils import (
    build_runtime_ragfs_binding_config,
    resolve_queuefs_mount_point,
)
from openviking.utils.resource_processor import ResourceProcessor
from openviking.utils.skill_processor import SkillProcessor
from openviking_cli.exceptions import InvalidArgumentError, NotInitializedError, OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger
from openviking_cli.utils.config import OPENVIKING_ENABLE_RECORDER_ENV, get_openviking_config
from openviking_cli.utils.config.agent_evolution_config import AgentEvolutionConfig
from openviking_cli.utils.config.config_loader import load_json_config
from openviking_cli.utils.config.config_utils import DEFAULT_SERVICE_NAME
from openviking_cli.utils.config.git_config import GitConfig
from openviking_cli.utils.config.memory_config import SessionAutoCommitConfig
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfigSingleton,
    initialize_openviking_config,
)
from openviking_cli.utils.config.storage_config import StorageConfig

logger = get_logger(__name__)

if TYPE_CHECKING:
    from openviking.config.vlm import VLMResolver
    from openviking.scheduling.expiry.runtime import ExpiryRuntime
    from openviking.server.config import ServerConfig, UserConfigDefaults
    from openviking.session.compressor_v3 import SessionCompressorV3
    from openviking.ttl.adapter import TTLAdapter


class OpenVikingService:
    """
    OpenViking main service class.

    Composes all sub-services and manages infrastructure lifecycle.
    """

    def __init__(
        self,
        path: Optional[str] = None,
        user: Optional[UserIdentifier] = None,
    ):
        """Initialize OpenViking service.

        Args:
            path: Local storage path (overrides ov.conf storage path).
            user: Username for session management.
        """
        from openviking.server.config import UserConfigDefaults

        # Initialize config from ov.conf
        config = initialize_openviking_config(
            user=user,
            path=path,
        )
        self._config = config
        self._agent_evolution_base_config = config.agent_evolution.model_copy(deep=True)
        self._user = user or UserIdentifier(config.default_account, config.default_user)

        # Infrastructure
        self._agfs_client: Optional[Any] = None
        self._queue_manager: Optional[QueueManager] = None
        self._vikingdb_manager: Optional[VikingDBManager] = None
        self._viking_fs: Optional[VikingFS] = None
        self._embedder: Optional[Any] = None
        self._resource_processor: Optional[ResourceProcessor] = None
        self._skill_processor: Optional[SkillProcessor] = None
        self._session_compressor: Optional["SessionCompressorV3"] = None
        self._directory_initializer: Optional[DirectoryInitializer] = None
        self._user_config_defaults = UserConfigDefaults()
        self._system_asset_synchronizer: Optional[SystemAssetSynchronizer] = None
        self._watch_manager: Optional[WatchManager] = None
        self._watch_runtime: Optional[WatchRuntime] = None
        self._session_auto_commit_scheduler: Optional[SessionAutoCommitScheduler] = None
        self._rule_cleanup_scheduler: Optional[RuleCleanupScheduler] = None
        self._expiry_runtime: Optional["ExpiryRuntime"] = None
        self._ttl_adapter: Optional["TTLAdapter"] = None
        self._usage_reporter: Optional[Any] = None
        self._server_config: Optional[ServerConfig] = None
        self._compile_scheduler: Optional[CompileScheduler] = None
        self._close_compile_store: Optional[Callable[[], Awaitable[None]]] = None
        self.compile_config_cleanup: Optional[Callable[[str, Optional[str]], Awaitable[None]]] = (
            None
        )
        self._encryptor: Optional[Any] = None
        self._privacy_config_service: Optional[UserPrivacyConfigService] = None
        self._privacy_sanitizer: Optional[PrivacySanitizer] = None
        self._runtime_config_manager: Optional[Any] = None
        self._vlm_resolver: Optional["VLMResolver"] = None
        self._vector_config_resolver: Optional[Any] = None
        self._embedding_provider: Optional[Any] = None
        self._data_dir_lock_acquired = False
        self._data_dir_lock_path: Optional[str] = None

        # Sub-services
        self._live_context_mount_store = LiveContextMountStore(
            resolve_mount_database_path(config.storage.workspace)
        )
        self._fs_service = FSService()
        self._pack_service = PackService()
        self._pack_tasks = PackTasks(self._pack_service)
        self._search_service = SearchService()
        self._resource_memory_link_service = ResourceMemoryLinkService()
        self._resource_service = ResourceService()
        self._rule_service = RuleService()
        self._session_service = SessionService()
        self._debug_service = DebugService()
        self._agent_evolution_service = AgentEvolutionService()
        self._external_task_service = ExternalTaskService(
            credential_encryptor=build_credential_encryptor(config.encryption)
        )
        self._mcp_service = MCPService(self, self._live_context_mount_store)
        self._compile_service = CompileService(
            config.compile_api,
            self._external_task_service,
            self._fs_service,
        )
        self._external_task_service.register(self._compile_service)

        # State
        self._initialized = False
        self._shared_initialized = False
        self._background_prepared = False
        self._recovered = False

        # Acquire local-storage exclusivity before encryption and storage initialization.
        self._ensure_data_dir_lock_acquired()

        # Resolve encryption config (root_key) BEFORE building the agfs client, so the binding
        # stack is constructed with the encryption layer when encryption is enabled. The encryptor
        # is built here once and reused by initialize().
        binding_config = self._build_ragfs_binding_config()

        # Initialize storage
        from openviking.config.vlm import ClusterVLMResolver

        cluster_vlm = ClusterVLMResolver(lambda: config).get_vlm_sync()
        self._init_storage(
            config.storage,
            max_concurrent_embedding=config.embedding.max_concurrent,
            max_concurrent_semantic=cluster_vlm.max_concurrent,
            max_concurrent_external_parse=config.queue_workers.external_parse.max_concurrent,
            max_concurrent_add_resource=config.queue_workers.add_resource.max_concurrent,
            max_concurrent_reindex=config.queue_workers.reindex.max_concurrent,
            max_concurrent_session_commit=config.queue_workers.session_commit.max_concurrent,
            max_concurrent_external_task=config.queue_workers.external_task.max_concurrent,
            binding_config=binding_config,
            git_config=config.git,
            service_name=config.service_name,
        )

    def _init_storage(
        self,
        config: StorageConfig,
        max_concurrent_embedding: int = 10,
        max_concurrent_semantic: int = 32,
        max_concurrent_external_parse: int = 4,
        max_concurrent_add_resource: int = 4,
        max_concurrent_reindex: int = 4,
        max_concurrent_session_commit: int = 8,
        max_concurrent_external_task: int = 10,
        binding_config: Any = None,
        *,
        git_config: Optional[GitConfig] = None,
        service_name: str = DEFAULT_SERVICE_NAME,
    ) -> None:
        """Initialize storage resources."""
        from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client

        # Create RAGFS client using utility
        runtime_binding_config = binding_config or RagfsBindingConfig(agfs=config.agfs)
        self._agfs_client = create_agfs_client(runtime_binding_config, git_config=git_config)

        # Initialize QueueManager with agfs_client
        if self._agfs_client:
            queue_mount_point = resolve_queuefs_mount_point()
            self._queue_manager = init_queue_manager(
                agfs=self._agfs_client,
                timeout=config.agfs.timeout,
                mount_point=queue_mount_point,
                max_concurrent_embedding=max_concurrent_embedding,
                max_concurrent_semantic=max_concurrent_semantic,
                max_concurrent_external_parse=max_concurrent_external_parse,
                max_concurrent_add_resource=max_concurrent_add_resource,
                max_concurrent_reindex=max_concurrent_reindex,
                max_concurrent_session_commit=max_concurrent_session_commit,
                max_concurrent_external_task=max_concurrent_external_task,
            )
        else:
            logger.info("RAGFS client not initialized; skipping queue manager")

        # Initialize VikingDBManager with QueueManager
        self._vikingdb_manager = VikingDBManager(
            vectordb_config=config.vectordb,
            queue_manager=self._queue_manager,
        )
        self._vikingdb_manager.acl_manager = AclManager(self._vikingdb_manager)

        # PathLock has been moved to Rust ragfs; Python-layer LockManager is no longer needed.
        set_task_tracker(config.build_task_tracker(self._agfs_client, service_name=service_name))
        set_external_task_service(self._external_task_service)

    def _build_ragfs_binding_config(self) -> Any:
        """Build the single runtime binding config from OpenViking storage + encryption settings."""
        from openviking.server.dependencies import get_server_config

        config_file = OpenVikingConfigSingleton.get_config_file()
        required_cache_instances: dict[str, str] = {}
        server_config = get_server_config()
        if server_config is not None:
            account_store = server_config.account_store
            ttl_adapter = getattr(server_config, "ttl_adapter", None)
        elif config_file is not None:
            server = load_json_config(config_file).get("server")
            account_store = server.get("account_store") if isinstance(server, dict) else None
            raw_ttl_adapter = server.get("ttl_adapter") if isinstance(server, dict) else None
            if raw_ttl_adapter is None:
                ttl_adapter = None
            elif not isinstance(raw_ttl_adapter, dict):
                raise ValueError("server.ttl_adapter must be an object")
            else:
                from pydantic import TypeAdapter

                from openviking.scheduling.expiry.config import ExpiryCacheConfig

                ttl_config = raw_ttl_adapter.get("config", {})
                if not isinstance(ttl_config, dict):
                    raise ValueError("server.ttl_adapter.config must be an object")
                if "redis" in ttl_config:
                    raise ValueError(
                        "ttl_adapter.config.redis is not supported; configure "
                        "cache.instances.<name>.params and ttl_adapter.cache.instance"
                    )
                ttl_adapter = SimpleNamespace(
                    enabled=TypeAdapter(bool).validate_python(
                        raw_ttl_adapter.get("enabled", False)
                    ),
                    cache=ExpiryCacheConfig.model_validate(
                        raw_ttl_adapter.get("cache", {"instance": "default"})
                    ),
                )
        else:
            account_store = None
            ttl_adapter = None
        provider = (
            account_store.get("provider")
            if isinstance(account_store, dict)
            else getattr(account_store, "provider", None)
        )
        params = (
            account_store.get("params")
            if isinstance(account_store, dict)
            else getattr(account_store, "params", None)
        )
        if provider == "redis_mysql":
            from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore

            required_cache_instances["Redis MySQL Account Store"] = (
                RedisMySQLAccountStore.cache_instance_from_params(params)
            )
        if ttl_adapter is not None and ttl_adapter.enabled:
            required_cache_instances["Directory TTL"] = ttl_adapter.cache.instance

        binding_config, self._encryptor = build_runtime_ragfs_binding_config(
            self._config,
            required_cache_instances=required_cache_instances,
        )
        return binding_config

    @property
    def runtime_config_manager(self) -> Optional[Any]:
        """The runtime config manager bound to the cluster + account models."""
        return self._runtime_config_manager

    @property
    def vector_config_resolver(self) -> Optional[Any]:
        """The account-aware vector configuration resolver."""
        return self._vector_config_resolver

    @property
    def embedding_provider(self) -> Optional[Any]:
        """The account-aware embedding resource provider."""
        return self._embedding_provider

    async def release_account_vector_resources(self, account_id: str) -> None:
        """Release derived vector resources without deleting remote collections."""
        if self._vikingdb_manager is not None:
            await self._vikingdb_manager.release_account(account_id)
        if self._embedding_provider is not None:
            await self._embedding_provider.invalidate(account_id)

    async def _on_account_vector_config_change(self, event: Any) -> None:
        """Retire cached resources after eviction or a VectorDB source refresh."""
        from openviking.config.manager import ConfigChangeReason

        if (
            event.reason is not ConfigChangeReason.EVICT
            and "vectordb" not in event.changed_sections
        ):
            return
        account_id = event.scope.key
        if account_id:
            await self.release_account_vector_resources(account_id)

    @property
    def vlm_resolver(self) -> Optional["VLMResolver"]:
        """The account-aware VLM resolver owned by this service instance."""
        return self._vlm_resolver

    def set_agent_evolution_config(self, config: AgentEvolutionConfig) -> None:
        """Set the legacy server value used as the cluster startup baseline."""
        self._agent_evolution_base_config = config.model_copy(deep=True)
        self._session_service.set_agent_evolution_config(config)

    @property
    def user_config_defaults(self) -> UserConfigDefaults:
        """Deployment defaults shared with user workspace initialization."""
        return self._user_config_defaults

    @user_config_defaults.setter
    def user_config_defaults(self, config: UserConfigDefaults) -> None:
        self._user_config_defaults = config
        # create_app also accepts a service whose storage is already initialized.
        if self._directory_initializer is not None:
            self._directory_initializer.user_config_defaults = config

    async def apply_agent_evolution_config(self) -> None:
        """Apply the legacy server value to an already initialized manager."""
        manager = self._runtime_config_manager
        if manager is None:
            return
        base_config = self._config.model_copy(
            update={"agent_evolution": self._agent_evolution_base_config.model_copy(deep=True)}
        )
        await manager.replace_base_config(base_config)

    async def _init_runtime_config_manager(self) -> None:
        """Build and start the runtime config manager over the AGFS config source.

        Publishing a cluster override swaps the global ``OpenVikingConfig``
        singleton, so it is available process-wide through
        ``get_openviking_config`` exactly as before; account overrides are cached
        per account and loaded on demand by field.
        """
        from openviking.config.binding import build_runtime_config_manager
        from openviking.config.embedding import AccountEmbeddingProvider
        from openviking.config.scope import ScopeKind
        from openviking.config.vector import AccountVectorConfigResolver
        from openviking.config.vlm import AccountVLMProvider
        from openviking.pyagfs import AsyncAGFSClient

        if self._agfs_client is None:
            raise RuntimeError("AGFS client not initialized")
        base_config = self._config.model_copy(
            update={"agent_evolution": self._agent_evolution_base_config.model_copy(deep=True)},
        )
        manager = build_runtime_config_manager(
            AsyncAGFSClient(self._agfs_client),
            settings=self._config.runtime_config,
            base_config=base_config,
        )
        await manager.initialize()
        self._runtime_config_manager = manager
        if self._vikingdb_manager is None or self._vikingdb_manager.acl_manager is None:
            raise NotInitializedError("ACL")
        self._vikingdb_manager.acl_manager.set_runtime_config_manager(manager)
        self._vector_config_resolver = AccountVectorConfigResolver(manager)
        self._embedding_provider = AccountEmbeddingProvider(
            self._vector_config_resolver,
            manager,
        )
        self._vikingdb_manager.set_vector_config_resolver(self._vector_config_resolver)
        # Release the account's derived VectorDB backend when its config
        # publication is evicted (idle TTL) or deleted, so a cold account does
        # not keep its adapter/collection handles alive until process exit and a
        # later access re-resolves through the resolver instead of a stale cache.
        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"vectordb", "embedding"},
            consumer=self._on_account_vector_config_change,
        )
        self._session_service.set_runtime_config_manager(manager)
        self._vlm_resolver = AccountVLMProvider(manager)
        if self._queue_manager is not None:
            self._queue_manager.set_runtime_config_manager(manager)
            self._queue_manager.set_vlm_resolver(self._vlm_resolver)
            self._queue_manager.setup_standard_queues(
                self._vikingdb_manager,
                start=False,
                embedding_provider=self._embedding_provider,
            )

    def _ensure_data_dir_lock_acquired(self) -> None:
        """Protect embedded vector storage from concurrent processes in one workspace."""
        if self._data_dir_lock_acquired:
            return

        storage = self._config.storage
        if storage.vectordb is None or storage.vectordb.backend not in {"local", "cuvs"}:
            return

        if not storage.skip_process_lock:
            from openviking.utils.process_lock import acquire_data_dir_lock

            self._data_dir_lock_path = acquire_data_dir_lock(storage.workspace)
        else:
            logger.info(
                "Workspace process lock disabled; concurrent access may corrupt embedded vector storage",
                extra={"target_id": safe_path_for_log(storage.workspace)},
            )
        self._data_dir_lock_acquired = True

    def _release_data_dir_lock(self) -> None:
        """Release this service instance's process-level workspace lock."""
        lock_path = getattr(self, "_data_dir_lock_path", None)
        if lock_path:
            from openviking.utils.process_lock import release_data_dir_lock

            release_data_dir_lock(lock_path)
        self._data_dir_lock_path = None
        self._data_dir_lock_acquired = False

    @property
    def _agfs(self) -> Any:
        """Internal access to AGFS client for APIKeyManager."""
        return self._agfs_client

    @property
    def viking_fs(self) -> Optional[VikingFS]:
        """Get VikingFS instance."""
        return self._viking_fs

    def cache_runtime(self, instance: str) -> Any:
        """Return the initialized named RAGFS CacheRuntime."""
        if self._agfs_client is None:
            raise RuntimeError("AGFS client not initialized")
        return self._agfs_client.cache_runtime(instance)

    @property
    def vikingdb_manager(self) -> Optional[VikingDBManager]:
        """Get VikingDBManager instance."""
        return self._vikingdb_manager

    @property
    def session_compressor(self) -> Optional["SessionCompressorV3"]:
        """Get SessionCompressor instance."""
        return self._session_compressor

    @property
    def compile_scheduler(self) -> Optional[CompileScheduler]:
        """Get CompileScheduler instance (None when disabled)."""
        return self._compile_scheduler

    @property
    def watch_manager(self) -> Optional[WatchManager]:
        """Watch management and resource submission, available without Runtime."""
        return self._watch_manager

    @property
    def watch_runtime(self) -> Optional[WatchRuntime]:
        return self._watch_runtime

    @property
    def fs(self) -> FSService:
        """Get FSService instance."""
        return self._fs_service

    @property
    def mcps(self) -> MCPService:
        """Get MCP server registry service."""
        return self._mcp_service

    @property
    def pack(self) -> PackService:
        """Get PackService instance."""
        return self._pack_service

    @property
    def pack_tasks(self) -> PackTasks:
        """Get the OVPack task handler."""
        return self._pack_tasks

    @property
    def search(self) -> SearchService:
        """Get SearchService instance."""
        return self._search_service

    @property
    def user(self) -> UserIdentifier:
        """Get current user identifier."""
        return self._user

    @property
    def resources(self) -> ResourceService:
        """Get ResourceService instance."""
        return self._resource_service

    @property
    def rules(self) -> RuleService:
        """Get the rule compilation and retrieval service."""
        return self._rule_service

    @property
    def sessions(self) -> SessionService:
        """Get SessionService instance."""
        return self._session_service

    @property
    def privacy_configs(self) -> Optional[UserPrivacyConfigService]:
        """Get UserPrivacyConfigService instance."""
        return self._privacy_config_service

    @property
    def privacy_sanitizer(self) -> Optional[PrivacySanitizer]:
        """Get the shared PrivacySanitizer instance."""
        return self._privacy_sanitizer

    @property
    def debug(self) -> DebugService:
        """Get DebugService instance."""
        return self._debug_service

    @property
    def agent_evolution(self) -> AgentEvolutionService:
        """Get Agent Evolution query service."""
        return self._agent_evolution_service

    @property
    def compile(self) -> CompileService:
        """Get the Compile task service."""
        return self._compile_service

    def configure_runtime(self, config: ServerConfig) -> None:
        """Apply deployment defaults before wiring and activating execution."""
        if self._background_prepared or self._initialized:
            raise RuntimeError("Configure the service runtime before starting execution")
        if self._server_config is not None:
            raise RuntimeError("A prepared service already has a runtime configuration")
        from openviking.usage_reporter.config import build_usage_reporter

        self._server_config = config.model_copy(deep=True)
        self.user_config_defaults = self._server_config.user_config_defaults
        self._session_service.set_tool_output_externalization_config(
            self._server_config.tool_output_externalization
        )
        self._pack_service.set_pack_config(self._server_config.pack)
        self._usage_reporter = build_usage_reporter(self._server_config.usage_reporter)
        self._session_service.set_usage_reporter(self._usage_reporter)
        self.set_agent_evolution_config(self._server_config.agent_evolution)
        self._session_service.set_default_user_memory_policy(
            self._server_config.user_config_defaults.memory_policy
        )
        self._session_service.set_default_user_auto_commit_policy(
            self._server_config.user_config_defaults.auto_commit_policy
        )

    def wire_runtime(self, manager: Any) -> None:
        """Bind account capabilities without taking ownership of the auth plugin."""
        from openviking.ttl.wiring import build_ttl_adapter, install_ttl_hook, set_ttl_adapter

        if manager is not None:
            assert self._privacy_config_service is not None
            manager.bind_data_policy_service(self._privacy_config_service.data_policies)
        self._compile_service.lifecycle.resolve_groups = (
            manager.get_user_group_ids if manager is not None else None
        )
        if self._compile_scheduler is not None:
            self._compile_scheduler.set_identity_resolver(
                manager.resolve_identity if manager is not None else None,
                manager.get_user_group_ids if manager is not None else None,
            )
        if self._server_config is not None:
            if manager is not None and self._server_config.get_effective_auth_mode() == "api_key":
                self._pack_tasks.resolve_role = manager.get_registered_user_role
                self._pack_tasks.resolve_groups = manager.get_user_group_ids
            ttl_config = self._server_config.ttl_adapter
            cache_runtime = (
                self.cache_runtime(ttl_config.cache.instance)
                if ttl_config is not None and ttl_config.enabled
                else None
            )
            self._ttl_adapter = build_ttl_adapter(ttl_config, cache_runtime=cache_runtime)
            set_ttl_adapter(self._ttl_adapter)
            if self._ttl_adapter is not None:
                self._ttl_adapter.bind_runtime(self, manager)
                install_ttl_hook(self._viking_fs, self._ttl_adapter)

    def detach_runtime(self) -> None:
        """Remove host callbacks after draining, before their owners close."""
        self._pack_tasks.upload_store = None
        self._pack_tasks.resolve_role = None
        self._pack_tasks.resolve_groups = None
        if self._compile_service.lifecycle is not None:
            self._compile_service.lifecycle.resolve_groups = None
            self._compile_service.lifecycle.creation_guard = None
        if self._compile_scheduler is not None:
            self._compile_scheduler.set_identity_resolver(None, None)
        if self._viking_fs is not None:
            self._viking_fs.set_deletion_guard(None)
            if self._privacy_config_service is not None:
                self._privacy_config_service.data_policies.bind_account_store(None)
        get_task_tracker().set_deletion_guard(None)
        if self._watch_manager is not None:
            self._watch_manager.set_deletion_guard(None)
        if self._shared_initialized and self._queue_manager is not None:
            queue = self._queue_manager.get_queue(self._queue_manager.DATA_CLEANUP)
            queue.set_dequeue_handler(None)

    @property
    def ttl_adapter(self) -> Optional["TTLAdapter"]:
        return self._ttl_adapter

    async def initialize(self) -> None:
        """Prepare storage and sub-services without starting background execution.

        Embedded callers wire dependencies, then call ``recover()`` and
        ``start_background()``. HTTP hosting performs those phases in ServerRuntime.
        """
        if self._shared_initialized:
            return

        try:
            await self._initialize()
        except BaseException:
            if getattr(self, "_close_compile_store", None) is not None:
                try:
                    await run_to_completion(self.close)
                except (Exception, asyncio.CancelledError):
                    logger.exception("Failed to clean up after SQL Compile startup failed")
            raise

    async def _initialize(self) -> None:
        self._ensure_data_dir_lock_acquired()
        await get_task_tracker().load()

        config = get_openviking_config()

        if self._encryptor:
            logger.info("Encryption module initialized")
        else:
            logger.info("Encryption module not enabled")

        # Initialize VikingFS and VikingDB with recorder if enabled
        enable_recorder = os.environ.get(OPENVIKING_ENABLE_RECORDER_ENV, "").lower() == "true"

        await self._init_runtime_config_manager()

        # Create context collection
        if self._vikingdb_manager is None:
            raise RuntimeError("VikingDBManager not initialized")
        if self._config.storage.vectordb is not None and any(
            getattr(self._config.embedding, mode) is not None
            for mode in ("dense", "sparse", "hybrid")
        ):
            await init_context_collection(self._vikingdb_manager)

        if self._vlm_resolver is None:
            raise RuntimeError("VLM resolver not initialized")
        self._viking_fs = init_viking_fs(
            agfs=self._agfs_client,
            query_embedder=None,
            rerank_config=config.rerank,
            vector_store=self._vikingdb_manager,
            acl_manager=self._vikingdb_manager.acl_manager,
            retrieval_config=config.retrieval,
            grep_config=config.grep,
            glob_config=config.glob,
            enable_recorder=enable_recorder,
            encryptor=self._encryptor,
            vlm_resolver=self._vlm_resolver,
            embedding_provider=self._embedding_provider,
            vector_config_resolver=self._vector_config_resolver,
        )
        if enable_recorder:
            logger.info("VikingFS IO Recorder enabled")
        self._resource_processor = ResourceProcessor(
            vikingdb=self._vikingdb_manager,
            runtime_config_manager=self._runtime_config_manager,
            vlm_resolver=self._vlm_resolver,
        )

        # Initialize directories
        system_asset_synchronizer = SystemAssetSynchronizer(
            viking_fs=self._viking_fs,
        )
        self._system_asset_synchronizer = system_asset_synchronizer
        directory_initializer = DirectoryInitializer(
            vikingdb=self._vikingdb_manager,
            viking_fs=self._viking_fs,
            system_asset_synchronizer=system_asset_synchronizer,
            user_config_defaults=self.user_config_defaults,
        )
        self._directory_initializer = directory_initializer
        if self._config.enable_default_resources:
            default_ctx = RequestContext(user=self._user, role=Role.ROOT)
            # The vector collection can be pre-created externally. Existing resource
            # metadata distinguishes a workspace restart from initial provisioning.
            new_workspace = not await self._viking_fs.exists(
                "viking://resources/.abstract.md", ctx=default_ctx
            )
            source_type = "create_collection" if new_workspace else "workspace_init"
            with bind_dashboard_token_source_type(source_type):
                (
                    account_count,
                    user_count,
                ) = await directory_initializer.initialize_account_workspace(
                    default_ctx,
                    sync_system_assets=False,
                )
            logger.info(
                "Initialized preset directories account=%d user=%d",
                account_count,
                user_count,
            )
        self._privacy_config_service = UserPrivacyConfigService(self._viking_fs)
        self._viking_fs.set_data_policy_service(self._privacy_config_service.data_policies)
        self._privacy_sanitizer = PrivacySanitizer(self._privacy_config_service)
        self._viking_fs.set_privacy_sanitizer(self._privacy_sanitizer)
        self._resource_processor.set_privacy_sanitizer(self._privacy_sanitizer)

        # Initialize processors
        self._skill_processor = SkillProcessor(
            vikingdb=self._vikingdb_manager,
            privacy_config_service=self._privacy_config_service,
            privacy_sanitizer=self._privacy_sanitizer,
            vlm_resolver=self._vlm_resolver,
        )
        self._session_compressor = create_session_compressor(
            vikingdb=self._vikingdb_manager,
            skill_processor=self._skill_processor,
            vlm_resolver=self._vlm_resolver,
            runtime_config_manager=self._runtime_config_manager,
        )

        self._watch_manager = WatchManager(
            self._config.storage.build_watch_store(
                service_name=self._config.service_name, viking_fs=self._viking_fs
            ),
            viking_fs=self._viking_fs,
            resource_service=self._resource_service,
            runtime_config_manager=self._runtime_config_manager,
        )
        await self._watch_manager.initialize()
        self._watch_runtime = WatchRuntime(
            self._watch_manager,
            leader_enabled=self._config.enable_watch_scheduler,
        )

        # Wire up sub-services
        await self._live_context_mount_store.initialize()
        self._fs_service.set_dependencies(
            viking_fs=self._viking_fs,
            vikingdb=self._vikingdb_manager,
            privacy_config_service=self._privacy_config_service,
            privacy_sanitizer=self._privacy_sanitizer,
            watch_manager=self._watch_manager,
            semantic_processor=self._queue_manager.semantic_processor
            if self._queue_manager
            else None,
        )
        self._pack_service.set_dependencies(
            viking_fs=self._viking_fs,
            vector_store=self._vikingdb_manager,
            vector_config_resolver=self._vector_config_resolver,
            reindex=self.reindex,
            reindex_directory=self._repair_pack_directory_index,
        )
        get_task_tracker().pack_artifact_cleanup = self._pack_tasks.cleanup_expired
        self._search_service.set_viking_fs(self._viking_fs)
        self._resource_service.set_dependencies(
            vikingdb=self._vikingdb_manager,
            viking_fs=self._viking_fs,
            resource_processor=self._resource_processor,
            skill_processor=self._skill_processor,
            watch_manager=self._watch_manager,
            resource_memory_link_service=self._resource_memory_link_service,
            runtime_config_manager=self._runtime_config_manager,
        )
        self._external_task_service.register(self._resource_service._connector)
        self._session_service.set_dependencies(
            vikingdb=self._vikingdb_manager,
            viking_fs=self._viking_fs,
            session_compressor=self._session_compressor,
            vlm_resolver=self._vlm_resolver,
            privacy_config_service=self._privacy_config_service,
            privacy_sanitizer=self._privacy_sanitizer,
        )
        self._resource_memory_link_service.set_dependencies(
            vikingdb=self._vikingdb_manager,
            viking_fs=self._viking_fs,
            session_service=self._session_service,
        )
        try:
            session_auto_commit_config = get_openviking_config().memory.session_auto_commit
        except Exception:
            session_auto_commit_config = SessionAutoCommitConfig()
        self._session_service.set_session_auto_commit_config(session_auto_commit_config)
        if (
            session_auto_commit_config.enabled
            and getattr(session_auto_commit_config, "idle_backend", "local") == "local"
        ):
            self._session_auto_commit_scheduler = SessionAutoCommitScheduler(
                self._session_service,
                session_auto_commit_config,
                check_interval=session_auto_commit_config.check_interval_seconds,
            )
        else:
            self._session_auto_commit_scheduler = None
        self._debug_service.set_dependencies(
            vikingdb=self._vikingdb_manager,
            config=self._config,
            agfs_client=self._agfs_client,
            embedding_provider=self._embedding_provider,
            vlm_resolver=self._vlm_resolver,
        )
        self._agent_evolution_service.set_dependencies(
            vikingdb=self._vikingdb_manager,
            viking_fs=self._viking_fs,
        )
        self._compile_service.configure_memory_runner(
            vikingdb=self._vikingdb_manager,
            runtime_config_manager=self._runtime_config_manager,
            vlm_resolver=self._vlm_resolver,
        )
        self._rule_service.set_dependencies(
            fs=self._fs_service,
            resources=self._resource_service,
            search=self._search_service,
            vlm_resolver=self._vlm_resolver,
            rules_config=config.rules,
            config=config,
        )
        if config.rules.archived_cleanup_enabled:
            self._rule_cleanup_scheduler = RuleCleanupScheduler(
                self._rule_service,
                self._viking_fs,
                config.rules,
            )
        else:
            self._rule_cleanup_scheduler = None
        compile_config = self._config.compile_api
        compile_store: CompileStore
        sql_compile_store = config.storage.build_compile_store(config.service_name)
        if sql_compile_store is not None:
            await sql_compile_store.load()
            self._close_compile_store = sql_compile_store.close
            self.compile_config_cleanup = sql_compile_store.delete_config
            compile_store = sql_compile_store
        else:
            compile_store = CompileStateStore(self._agfs_client)
            self.compile_config_cleanup = compile_store.delete_config
        compile_lifecycle = CompileLifecycle(compile_store, self._viking_fs)
        self._compile_service.configure_lifecycle(compile_lifecycle)
        get_task_tracker().compile_history_cleanup = compile_lifecycle.delete_expired
        if compile_config.scheduler_enabled:
            self._compile_scheduler = CompileScheduler(
                self._compile_service,
                compile_store,
            )
            self._compile_scheduler.credential_encryptor = (
                self._external_task_service.credential_encryptor
            )
            self._compile_service.configure_scheduler(self._compile_scheduler)

        if self._queue_manager:
            self._queue_manager.get_queue(self._queue_manager.DATA_CLEANUP, allow_create=True)
            for queue_name in (
                self._queue_manager.EXTERNAL_PARSE,
                self._queue_manager.ADD_RESOURCE,
            ):
                self._queue_manager.get_queue(
                    queue_name,
                    dequeue_handler=AddResourceProcessor(
                        self._resource_service,
                        queue_name,
                        self._viking_fs,
                    ),
                    allow_create=True,
                )
            self._queue_manager.get_queue(
                self._queue_manager.REINDEX,
                dequeue_handler=ReindexProcessor(self._viking_fs),
                allow_create=True,
            )
            self._queue_manager.get_queue(
                self._queue_manager.PACK,
                dequeue_handler=self._pack_tasks,
                allow_create=True,
            )
            self._queue_manager.get_queue(
                self._queue_manager.CONTENT_WRITE,
                dequeue_handler=ContentWriteProcessor(self._viking_fs, self._vikingdb_manager),
                allow_create=True,
            )
            self._queue_manager.get_queue(
                self._queue_manager.COMPILE_TARGET_TAG,
                dequeue_handler=CompileTargetTagProcessor(self._fs_service),
                allow_create=True,
            )
            self._queue_manager.get_queue(
                self._queue_manager.SESSION_COMMIT,
                dequeue_handler=SessionCommitProcessor(
                    self._session_service,
                ),
                allow_create=True,
            )
            self._queue_manager.get_queue(
                self._queue_manager.EXTERNAL_TASK,
                dequeue_handler=ExternalTaskProcessor(
                    self._external_task_service,
                ),
                allow_create=True,
            )
        self._shared_initialized = True
        logger.info("OpenVikingService prepared")

    async def recover(self) -> None:
        """Recover durable work after all guards and handlers are installed."""
        if self._recovered:
            return
        if not self._shared_initialized:
            raise RuntimeError("Prepare shared services before recovering work")
        if self._queue_manager:
            tracker = get_task_tracker()
            await self._queue_manager.prepare_task_tracking(tracker)
            # Target reservations need recovery even when Work is already durable.
            restored_tasks = await self._queue_manager.get_queued_tasks(
                tracker, self._queue_manager.EXTERNAL_TASK
            )
            await self._external_task_service.restore_tasks(restored_tasks)

        self._recovered = True

    async def prepare_background(self, *, queue_worker: bool, scheduler: bool) -> None:
        """Prepare expiry storage and handlers without activating any roles."""
        if self._background_prepared:
            raise RuntimeError("Background execution has already been prepared")
        if not self._shared_initialized:
            raise RuntimeError("Shared services must be initialized before roles")
        config = get_openviking_config()
        expiry_config = config.expiry
        idle = config.memory.session_auto_commit
        session_expiry_enabled = idle.enabled and idle.idle_backend != "local"
        snapshot_expiry_enabled = config.uses_snapshot_gc_expiry()
        compile_expiry_enabled = self._compile_scheduler is not None
        ttl_expiry_enabled = self._ttl_adapter is not None and self._ttl_adapter.supports_config()
        if (
            session_expiry_enabled
            or compile_expiry_enabled
            or ttl_expiry_enabled
            or snapshot_expiry_enabled
        ):
            from openviking.scheduling.expiry.runtime import ExpiryRuntime, ExpiryRuntimeRoles

            expiry_config.validate_for_runtime()
            cache_runtime = None
            if expiry_config.cache is not None:
                if self._agfs_client is None:
                    raise RuntimeError("Expiry requires an initialized RAGFS CacheRuntime")
                cache_runtime = self._agfs_client.cache_runtime(expiry_config.cache.instance)
            self._expiry_runtime = ExpiryRuntime(
                expiry_config,
                cache_runtime=cache_runtime,
                roles=ExpiryRuntimeRoles(
                    report=True,
                    publish=scheduler and not expiry_config.publisher_separate_process,
                    consume=queue_worker,
                ),
            )
            try:
                if session_expiry_enabled:
                    self._session_service.configure_expiry(
                        self._expiry_runtime.scheduler,
                        consumer_concurrency=expiry_config.session_consumer_concurrency,
                    )
                if compile_expiry_enabled:
                    self._compile_scheduler.install_expiry(self._expiry_runtime.scheduler)
                if ttl_expiry_enabled:
                    self._ttl_adapter.install_expiry(self._expiry_runtime.scheduler)
                if snapshot_expiry_enabled:
                    if self._viking_fs is None:
                        raise RuntimeError("Snapshot GC requires an initialized VikingFS")
                    reporter = self._expiry_runtime.install_snapshot_gc(self._viking_fs._async_agfs)
                    self._viking_fs.set_snapshot_gc_reporter(reporter)
                await self._expiry_runtime.start_storage()
            except Exception:
                await self._stop_expiry()
                raise
            logger.info("Expiry storage prepared")

        # Preflight the MinerU endpoint when it will be used, so endpoint
        # misconfiguration or a stopped service surfaces now instead of on the
        # first PDF import. Required for strategy="mineru"; advisory for "auto".
        pdf_config = self._config.pdf
        should_preflight_mineru = pdf_config.strategy == "mineru" or (
            pdf_config.strategy == "auto" and pdf_config.mineru_endpoint is not None
        )

        if queue_worker and should_preflight_mineru and pdf_config.mineru_endpoint:
            try:
                await wait_for_mineru_ready(
                    pdf_config.mineru_endpoint, token=pdf_config.mineru_token
                )
                logger.info(
                    "MinerU preflight passed",
                    extra={"target_id": safe_uri_for_log(pdf_config.mineru_endpoint)},
                )
            except RuntimeError as exc:
                if pdf_config.strategy == "mineru":
                    await self._stop_expiry()
                    raise
                logger.info(
                    "MinerU preflight failed; fallback will retry on first parse",
                    extra={"error_type": type(exc).__name__, "degraded": True},
                )

        self._background_prepared = True

    async def reconcile_default_system_assets(self) -> None:
        """Persist packaged files under the system asset lock."""
        if (
            self._config.enable_default_resources
            and self._config.reconcile_system_assets_on_startup
        ):
            await self._system_asset_synchronizer.sync(
                RequestContext(user=self._user, role=Role.ROOT)
            )

    async def start_scheduler(self) -> None:
        """Start periodic producers using already prepared shared services."""
        if self._watch_runtime is not None:
            await self._watch_runtime.start()
        if self._session_auto_commit_scheduler is not None:
            await self._session_auto_commit_scheduler.start()
        if self._rule_cleanup_scheduler is not None:
            await self._rule_cleanup_scheduler.start()
        if self._compile_scheduler is not None:
            await self._compile_scheduler.start()

    async def start_queue_worker(self) -> None:
        """Start queue workers and TTL maintenance after guards are installed."""
        if self._queue_manager is not None:
            self._queue_manager.start()

    async def start_background(self, *, queue_worker: bool = True, scheduler: bool = True) -> None:
        """Activate selected execution roles after dependency wiring and recovery."""
        if self._initialized:
            raise RuntimeError("Background execution has already been started")
        if not self._recovered:
            raise RuntimeError("Recover work before starting background execution")
        await self.prepare_background(queue_worker=queue_worker, scheduler=scheduler)
        if self._ttl_adapter is not None:
            if queue_worker:
                await self._ttl_adapter.start()
            else:
                await self._ttl_adapter.start_reporting()
        if self._expiry_runtime is not None:
            await self._expiry_runtime.start_roles()
        if self._runtime_config_manager is not None:
            self._runtime_config_manager.start_refresh_loop()
        get_task_tracker().start_cleanup_loop(
            cleanup_history=(
                self._server_config is None or self._server_config.enable_task_history_cleanup
            )
        )
        if scheduler:
            await self.start_scheduler()
        if queue_worker:
            await self.start_queue_worker()
        await self.reconcile_default_system_assets()
        self._initialized = True

    def configure_ttl(self, adapter: "TTLAdapter") -> None:
        """Install optional TTL before background producers and expiry roles start."""
        self._ttl_adapter = adapter

    async def _stop_expiry(self) -> None:
        """Stop expiry work before releasing dependencies used by callbacks."""
        ttl_adapter = getattr(self, "_ttl_adapter", None)
        if ttl_adapter is not None:
            await ttl_adapter.aclose()
        runtime = getattr(self, "_expiry_runtime", None)
        if runtime is None:
            session_service = getattr(self, "_session_service", None)
            if session_service is not None:
                session_service.set_session_expiry_adapter(None)
            return
        try:
            await runtime.close()
        except Exception as exc:
            logger.error("Expiry shutdown failed", extra={"error_type": type(exc).__name__})
            if getattr(exc, "code", None) == "shard_not_stopped":
                # Retain the runtime and leave QueueFS/AGFS open for still-running
                # callbacks. The caller can retry close after they terminate.
                raise
        else:
            self._session_service.set_session_expiry_adapter(None)
            if self._viking_fs is not None:
                self._viking_fs.set_snapshot_gc_reporter(None)
            self._expiry_runtime = None
            logger.info("Expiry stopped")

    async def stop_scheduler(self) -> None:
        """Drain periodic producers before stopping consumers and shared stores."""
        if getattr(self, "_compile_scheduler", None) is not None:
            await self._compile_scheduler.stop()
            logger.info("CompileScheduler stopped")
        if getattr(self, "_watch_runtime", None) is not None:
            await self._watch_runtime.stop()
            logger.info("WatchRuntime stopped")
        if getattr(self, "_session_auto_commit_scheduler", None):
            await self._session_auto_commit_scheduler.stop()
            logger.info("SessionAutoCommitScheduler stopped")
        rule_cleanup_scheduler = getattr(self, "_rule_cleanup_scheduler", None)
        if rule_cleanup_scheduler:
            await rule_cleanup_scheduler.stop()
            logger.info("RuleCleanupScheduler stopped")

    async def stop_queue_worker(self) -> None:
        """Stop callbacks, then drain writers while reporting remains available."""
        if getattr(self, "_expiry_runtime", None) is not None:
            await self._expiry_runtime.stop_roles(keep_reporting=True)
        if self._queue_manager:
            await asyncio.to_thread(self._queue_manager.stop_workers)
            logger.info("Queue workers stopped")

    async def stop_background(self) -> None:
        """Drain execution and reporting, retaining borrowed storage resources."""
        self._initialized = False
        await self.stop_scheduler()
        await self._resource_service.close_background_tasks()
        await self.stop_queue_worker()

        if self._runtime_config_manager:
            await self._runtime_config_manager.stop_refresh_loop()
            logger.info("Runtime config manager stopped")

        # Draining writers still need post-write registration.
        # Stop TTL consumers only after those writers settle, while their storage
        # and vector clients remain available for in-flight recycling.
        from openviking.ttl.wiring import get_ttl_adapter, set_ttl_adapter

        ttl_adapter = getattr(self, "_ttl_adapter", None)
        await self._stop_expiry()
        if get_ttl_adapter() is ttl_adapter:
            set_ttl_adapter(None)
        if ttl_adapter is not None and self._viking_fs is not None:
            self._viking_fs.set_post_write_hook(None)
        self._ttl_adapter = None

        # Queue workers and scheduled producers persist their final Task/Work
        # transitions while stopping, so keep their store open until they drain.
        tracker = get_task_tracker()
        stop_tracker_loops = getattr(tracker, "stop_background_loops", None)
        if stop_tracker_loops is not None:
            await stop_tracker_loops()
        self._background_prepared = False

    async def release_runtime(self) -> None:
        """Release service-owned reporting after host plugins have flushed."""
        if getattr(self, "_usage_reporter", None) is not None:
            await self._usage_reporter.close()
            self._usage_reporter = None
        if getattr(self, "_session_service", None) is not None:
            self._session_service.set_usage_reporter(None)

    async def close(self) -> None:
        """Drain standalone execution and release its owned resources."""
        await self.stop_background()
        await self.release_runtime()
        await self.release_storage()

    async def release_storage(self) -> None:
        """Release core storage after execution and host dependencies have closed."""
        if self._initialized or self._background_prepared:
            raise RuntimeError("Drain execution before releasing service storage")
        vlm_resolver = getattr(self, "_vlm_resolver", None)
        self._compile_scheduler = None
        self._watch_runtime = None
        self._session_auto_commit_scheduler = None
        self._rule_cleanup_scheduler = None
        if self._queue_manager:
            await asyncio.to_thread(self._queue_manager.stop)
        self._queue_manager = None
        self._runtime_config_manager = None
        if self._watch_manager is not None:
            await self._watch_manager.close()
            self._watch_manager = None
        task_tracker = get_task_tracker()
        close_compile_store = getattr(self, "_close_compile_store", None)
        if close_compile_store is not None:
            task_tracker.stop_cleanup_loop()
            task_tracker.compile_history_cleanup = None
        await task_tracker.close()
        if close_compile_store is not None:
            await close_compile_store()
            self._close_compile_store = None
        self.compile_config_cleanup = None

        close_vlm_resolver = getattr(vlm_resolver, "close", None)
        if callable(close_vlm_resolver):
            result = close_vlm_resolver()
            if inspect.isawaitable(result):
                await result
        self._vlm_resolver = None
        self._config.vlm.close()
        await asyncio.sleep(0)

        if self._vikingdb_manager:
            self._vikingdb_manager.mark_closing()

        embedding_provider = getattr(self, "_embedding_provider", None)
        if embedding_provider:
            await embedding_provider.close()
            self._embedding_provider = None

        if self._vikingdb_manager:
            await self._vikingdb_manager.close()
            self._vikingdb_manager = None
        self._vector_config_resolver = None

        if self._agfs_client:
            close_agfs = getattr(self._agfs_client, "close", None)
            if callable(close_agfs):
                await asyncio.to_thread(close_agfs)
            self._agfs_client = None
            logger.info("RAGFS binding closed")

        embedder = getattr(self, "_embedder", None)
        if embedder is not None:
            embedder.close()
            self._embedder = None
            await asyncio.sleep(0)

        self._viking_fs = None
        self._resource_processor = None
        self._skill_processor = None
        self._session_compressor = None
        self._directory_initializer = None
        self._privacy_config_service = None
        self._initialized = False
        self._shared_initialized = False
        self._background_prepared = False
        self._recovered = False

        # Clear the process-wide registration if it still points at us, so a
        # closed service is never resolved via the dependency global.
        from openviking.server.dependencies import get_service_or_none, set_service

        if get_service_or_none() is self:
            set_service(None)

        # Keep embedded storage exclusive until cleanup succeeds. If cleanup
        # fails or is cancelled, this service may still own live storage state.
        self._release_data_dir_lock()

        logger.info("OpenVikingService closed")

    async def _repair_pack_directory_index(
        self, *, uri: str, levels: list[int], ctx: RequestContext
    ) -> None:
        """Repair saved directory markers without rebuilding unrelated subtrees."""
        from openviking.core.context import ContextLevel
        from openviking.service.reindex_executor import ReindexExecutor

        async def repair() -> dict[str, Any]:
            executor = ReindexExecutor()
            context = get_task_context()
            failures = []
            # Isolate this repair's queue work even when called inside a pack task.
            with bind_task_context(
                context.task_id, ctx.account_id, ctx.user.user_id, enqueued_work=[]
            ):
                for level in levels:
                    try:
                        await executor.reindex_directory_marker(
                            dir_uri=uri, level=ContextLevel(level), ctx=ctx
                        )
                    except Exception as exc:
                        failures.append({"level": level, "error_type": type(exc).__name__})
                        logger.debug(
                            "ovpack directory fix failed uri=%s level=%d error_type=%s",
                            safe_uri_for_log(uri),
                            level,
                            type(exc).__name__,
                            extra={"operation": "ovpack.fix", "error_type": type(exc).__name__},
                        )
                work_ids = get_enqueued_work_ids("Embedding")
                if work_ids:
                    tracker = get_task_tracker()
                    await tracker.wait_for_work(context.task_id, work_ids, timeout=None)
                    status = await tracker.build_queue_status(context.task_id, work_ids)
                    errors = int(status.get("Embedding", {}).get("error_count", 0) or 0)
                    if errors:
                        logger.debug(
                            "ovpack directory embedding failed uri=%s failed_records=%d",
                            safe_uri_for_log(uri),
                            errors,
                            extra={
                                "operation": "ovpack.fix",
                                "error_code": "EMBEDDING_ERROR",
                                "failed": errors,
                            },
                        )
                        failures.append({"error_type": "EmbeddingError", "failed_records": errors})
            if failures:
                raise OpenVikingError(
                    "Directory index repair failed",
                    code="PROCESSING_ERROR",
                    details={"failures": failures},
                )
            return {"uri": uri, "indexed_levels": levels}

        await run_tracked_operation(
            "ovpack_index_repair",
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            resource_id=uri,
            operation=repair,
            wait=True,
        )

    async def reindex(
        self,
        *,
        uri: str,
        mode: str = "vectors_only",
        force: bool = False,
        wait: bool = True,
        recursive: bool = True,
        tags: list[str] | None = None,
        tag_mode: str = "replace",
        ctx: RequestContext | None = None,
        task_id: str | None = None,
    ) -> dict[str, Any]:
        """Reindex a URI; task_id preserves internal async submission identity."""
        if not self._initialized:
            await self.initialize()

        effective_ctx = ctx or RequestContext(user=self.user, role=Role.ROOT)
        from openviking.service.reindex_executor import ReindexExecutor

        executor = ReindexExecutor()
        execute_kwargs = {
            "uri": uri,
            "mode": mode,
            "wait": wait,
            "ctx": effective_ctx,
        }
        if force:
            execute_kwargs["force"] = True
        if not recursive:
            execute_kwargs["recursive"] = False
        if tags is not None or tag_mode == "clear":
            execute_kwargs["tags"] = tags
            execute_kwargs["tag_mode"] = tag_mode
        if task_id is not None:
            execute_kwargs["task_id"] = task_id
        return await executor.execute(**execute_kwargs)

    async def check_consistency(
        self,
        *,
        uri: str,
        ctx: RequestContext | None = None,
    ) -> dict[str, Any]:
        """Check filesystem/vector-index consistency for a URI subtree."""
        if not self._initialized:
            await self.initialize()
        if not self._viking_fs:
            raise NotInitializedError("VikingFS")

        effective_ctx = ctx or RequestContext(user=self.user, role=Role.ROOT)
        stat = await self._viking_fs.stat(uri, ctx=effective_ctx, skip_count=True)
        if not stat.get("isDir", False):
            raise InvalidArgumentError("Consistency check only supports directory URIs.")
        entries = await self._viking_fs.tree(
            uri,
            show_all_hidden=True,
            node_limit=None,
            level_limit=None,
            ctx=effective_ctx,
        )
        report = await check_index_consistency(
            self._viking_fs,
            self._vikingdb_manager,
            uri,
            entries,
            effective_ctx,
        )
        return report.to_dict()

    def _ensure_initialized(self) -> None:
        """Ensure service is initialized."""
        if not getattr(self, "_shared_initialized", self._initialized):
            raise NotInitializedError("OpenVikingService")

    async def initialize_account_directories(self, ctx: RequestContext) -> int:
        """Initialize account-shared preset roots."""
        self._ensure_initialized()
        if not self._directory_initializer:
            return 0
        return await self._directory_initializer.initialize_account_directories(ctx)

    @asynccontextmanager
    async def account_workspace_lock(self, ctx: RequestContext):
        """Hold one Tree lease for all account-scoped provisioning writes."""
        self._ensure_initialized()
        if not self._viking_fs:
            raise NotInitializedError("VikingFS")
        agfs = self._viking_fs._async_agfs
        path = self._viking_fs._uri_to_path("viking://", ctx=ctx)
        guard = PathLockGuard(agfs)
        try:
            try:
                lease = await guard.acquire(
                    lambda: agfs.pathlock_acquire_tree(path, timeout_secs=10.0)
                )
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    f"Account workspace is busy and cannot be initialized now: {ctx.account_id}",
                    uri="viking://",
                ) from exc
            yield lease
        finally:
            await guard.close()

    async def initialize_account_workspace(
        self,
        ctx: RequestContext,
        *,
        lease_ref: Any = None,
    ) -> tuple[int, int]:
        """Initialize a new account's workspace under one account Tree lease."""
        self._ensure_initialized()
        if not self._directory_initializer:
            return 0, 0
        with bind_dashboard_token_source_type("create_account"):
            if lease_ref is not None:
                return await self._directory_initializer.initialize_account_workspace(
                    ctx, lease_ref=lease_ref
                )
            async with self.account_workspace_lock(ctx) as lease:
                return await self._directory_initializer.initialize_account_workspace(
                    ctx, lease_ref=lease
                )

    async def reconcile_system_assets(self, account_lister: AccountLister) -> int:
        """Synchronize packaged system assets for every active account."""
        self._ensure_initialized()
        if not self._system_asset_synchronizer or not self._viking_fs:
            return 0
        return await SystemAssetReconciler(
            self._system_asset_synchronizer,
            account_lister,
            self._viking_fs._async_agfs,
            user_id=self._config.default_user or self._user.user_id,
            skip_account_ids={self._user.account_id},
        ).sync_if_changed()

    async def initialize_user_directories(self, ctx: RequestContext) -> int:
        """Initialize the user's preset directories under one user Tree lease."""
        self._ensure_initialized()
        if not self._directory_initializer:
            return 0
        agfs = self._viking_fs._async_agfs
        uri = canonical_user_root(ctx)
        path = self._viking_fs._uri_to_path(uri, ctx=ctx)
        guard = PathLockGuard(agfs)
        try:
            try:
                lease = await guard.acquire(lambda: agfs.pathlock_acquire_tree(path))
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    f"User workspace is busy and cannot be initialized now: {ctx.user.user_id}",
                    uri=uri,
                ) from exc
            with bind_dashboard_token_source_type("register_user"):
                return await self._directory_initializer.initialize_user_directories(
                    ctx, lease_ref=lease
                )
        finally:
            await guard.close()
