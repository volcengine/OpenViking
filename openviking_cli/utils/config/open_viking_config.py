# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import hashlib
import json
import logging
from pathlib import Path
from threading import Lock
from typing import Any, Dict, List, Literal, Optional
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, PrivateAttr, ValidationError, model_validator

from openviking_cli.session.user_id import UserIdentifier

from .agent_evolution_config import AgentEvolutionConfig
from .cache_config import CacheConfig
from .config_loader import expand_config_environment, resolve_config_path
from .config_utils import (
    DEFAULT_SERVICE_NAME,
    format_validation_error,
    normalize_service_name,
    warn_unknown_config_fields,
    warn_unknown_fields,
)
from .consts import (
    DEFAULT_CONFIG_DIR,
    DEFAULT_OV_CONF,
    OPENVIKING_CONFIG_ENV,
    SYSTEM_CONFIG_DIR,
)
from .embedding_config import EmbeddingConfig
from .encryption_config import EncryptionConfig
from .expiry_config import ExpiryConfig, ExpirySQLiteConfig
from .git_config import GitConfig
from .glob_config import GlobConfig
from .grep_config import GrepConfig
from .ingest_config import IngestConfig
from .log_config import LogConfig
from .memory_config import MemoryConfig
from .oauth_config import OAuthConfig
from .openviking_gateway_config import EmbeddedGatewayConfig
from .parser_config import (
    AnydocConfig,
    AudioConfig,
    CodeConfig,
    DirectoryConfig,
    FeishuConfig,
    HTMLConfig,
    ImageConfig,
    MarkdownConfig,
    PDFConfig,
    SemanticConfig,
    TextConfig,
    VideoConfig,
    WebFeedConfig,
)
from .prompts_config import PromptsConfig
from .queue_worker_config import QueueWorkersConfig
from .rerank_config import RerankConfig
from .retrieval_config import RetrievalConfig
from .rules_config import RulesConfig
from .runtime_field import RuntimeField
from .storage_config import StorageConfig
from .telemetry_config import TelemetryConfig
from .vlm_config import VLMConfig


def _get_config_logger():
    """Use stdlib logging during config bootstrap to avoid early logger side effects."""
    return logging.getLogger(__name__)


class ConnectorConfig(BaseModel):
    """Configuration for external Connector service."""

    enable: bool = False
    connector: str = ""
    tracker: str = ""
    auth: str = ""
    timeout_seconds: int = 3600
    poll_interval_ms: int = 5000
    allowed_add_types: List[str] = Field(default_factory=lambda: ["tos"])

    @model_validator(mode="after")
    def _validate(self) -> "ConnectorConfig":
        self.auth = self.auth.strip()
        if self.auth:
            url = urlsplit(self.auth)
            if (
                url.scheme not in {"http", "https"}
                or not url.hostname
                or url.username
                or url.password
                or url.fragment
            ):
                raise ValueError(
                    "connector.auth must be an HTTP(S) endpoint URL without credentials or fragment"
                )
        if self.enable:
            for name, url in (("connector", self.connector), ("tracker", self.tracker)):
                if not url.strip():
                    raise ValueError(f"connector.{name} is required when connector.enable=true")
                if "://" not in url:
                    raise ValueError(
                        f"connector.{name} must be a full endpoint URL including scheme "
                        "(e.g., http://...)"
                    )
        if self.timeout_seconds <= 0:
            raise ValueError("connector.timeout_seconds must be > 0")
        if self.poll_interval_ms <= 0:
            raise ValueError("connector.poll_interval_ms must be > 0")
        return self

    def credential_resolve_url(self) -> str:
        """Derive the unified credential-resolve endpoint from ``auth``.

        The Feishu compatibility endpoint (``.../oauth/access_token``) and the
        unified resolver (``.../credential/resolve``) are two fixed paths on the
        same KernelAPI inner entry, so the resolver URL is derived from the
        configured ``auth`` rather than adding a second endpoint setting; this
        keeps existing Feishu deployments unchanged. Returns an empty string
        when ``auth`` is unset or uses an unrecognized path.
        """
        auth = self.auth.strip()
        if not auth:
            return ""
        compat_suffix = "/oauth/access_token"
        resolve_suffix = "/credential/resolve"
        if auth.endswith(compat_suffix):
            return auth[: -len(compat_suffix)] + resolve_suffix
        if auth.endswith(resolve_suffix):
            return auth
        return ""


class ParserApiConfig(BaseModel):
    """Configuration for the Understanding files/responses API."""

    enable: bool = False
    extensions: List[str] = Field(default_factory=list)
    host: str = ""
    api_key: str = ""
    enable_feishu_url: bool = False
    enable_resumable_upload: bool = False
    upload_simple_max_bytes: int = 512 * 1024 * 1024
    upload_part_size_bytes: int = 8 * 1024 * 1024
    http_timeout_seconds: float = 10.0
    response_timeout_seconds: int = 1800
    poll_interval_ms: int = 3000

    @model_validator(mode="after")
    def _normalize_and_validate(self) -> "ParserApiConfig":
        normalized_extensions: List[str] = []
        for ext in self.extensions or []:
            s = str(ext).strip().lower()
            if not s:
                continue
            if s.startswith("."):
                s = s[1:]
            normalized_extensions.append(s)
        self.extensions = normalized_extensions

        if self.enable:
            if not self.host.strip():
                raise ValueError("parser_api.host is required when parser_api.enable=true")
            # The credential may be supplied by Account runtime configuration.
            # UnderstandingAPI validates it when an operation starts.
        if self.host and "://" not in self.host:
            raise ValueError("parser_api.host must include scheme (e.g., https://...)")
        if self.upload_simple_max_bytes <= 0:
            raise ValueError("parser_api.upload_simple_max_bytes must be > 0")
        if self.upload_part_size_bytes <= 0:
            raise ValueError("parser_api.upload_part_size_bytes must be > 0")
        if self.http_timeout_seconds <= 0:
            raise ValueError("parser_api.http_timeout_seconds must be > 0")
        if self.response_timeout_seconds <= 0:
            raise ValueError("parser_api.response_timeout_seconds must be > 0")
        if self.poll_interval_ms <= 0:
            raise ValueError("parser_api.poll_interval_ms must be > 0")
        return self


class ParserRuntimeConfig(BaseModel):
    """Runtime directories used by built-in parser download/extraction paths."""

    download_temp_dir: Optional[str] = Field(
        default=None,
        description=(
            "Directory for parser-owned downloads, Git checkouts, and archive extraction. "
            "Defaults to the system temporary directory."
        ),
    )


class CompileApiConfig(BaseModel):
    """Configuration for the external Compile task API."""

    base_url: str = ""
    gateway_token: str = ""
    http_timeout_seconds: float = 10.0
    poll_interval_ms: int = 30000
    # Run durable Compile scheduling on this instance.
    scheduler_enabled: bool = False
    scheduler_backend: Literal["redis", "sqlite"] = Field(
        default="redis",
        description="Legacy explicit override for Compile scheduling. Omit to inherit expiry.",
        json_schema_extra={"deprecated": True},
    )

    @model_validator(mode="after")
    def _validate(self) -> "CompileApiConfig":
        if self.base_url and "://" not in self.base_url:
            raise ValueError("compile_api.base_url must include scheme (e.g., https://...)")
        if self.http_timeout_seconds <= 0:
            raise ValueError("compile_api.http_timeout_seconds must be > 0")
        if self.poll_interval_ms <= 0:
            raise ValueError("compile_api.poll_interval_ms must be > 0")
        self.base_url = self.base_url.rstrip("/")
        return self


class RuntimeConfigSettings(BaseModel):
    """Startup selection of the runtime config source."""

    source: str = "file"
    module: Optional[str] = None
    params: Dict[str, Any] = Field(default_factory=dict)


class OpenVikingConfig(BaseModel):
    """Main configuration for OpenViking."""

    _expiry_sqlite_path_derived: bool = PrivateAttr(default=False)
    _declared_expiry: ExpiryConfig = PrivateAttr()

    def model_post_init(self, __context: Any) -> None:
        # Keep the declared default separate from the store assembled for this process.
        self._declared_expiry = self.expiry
        default = self.expiry.storage_backend()
        if default is None:
            return
        idle = self.memory.session_auto_commit
        if "idle_backend" not in idle.model_fields_set:
            idle = idle.model_copy(update={"idle_backend": default})
            idle.model_fields_set.discard("idle_backend")
            self.memory = self.memory.model_copy(update={"session_auto_commit": idle})
        if "scheduler_backend" not in self.compile_api.model_fields_set:
            self.compile_api = self.compile_api.model_copy(update={"scheduler_backend": default})
            self.compile_api.model_fields_set.discard("scheduler_backend")

    enable_default_resources: bool = Field(
        default=True,
        strict=True,
        description="Create default local Embedding/VectorDB resources and initialize the default account",
    )

    @model_validator(mode="before")
    @classmethod
    def _prepare_default_resources(cls, data: Any) -> Any:
        if not isinstance(data, dict) or data.get("enable_default_resources", True):
            return data
        data = dict(data)
        embedding = data.get("embedding", {})
        if embedding is None:
            embedding = {}
        if isinstance(embedding, dict):
            data["embedding"] = EmbeddingConfig.model_validate(
                embedding, context={"enable_default_resources": False}
            )
        storage = data.get("storage", {})
        if isinstance(storage, dict):
            data["storage"] = {**storage, "vectordb": storage.get("vectordb") or None}
        return data

    default_account: Optional[str] = Field(
        default="default", description="Default account identifier"
    )
    default_user: Optional[str] = Field(default="default", description="Default user identifier")
    default_agent: Optional[str] = Field(
        default=None,
        description="Deprecated and ignored. User is the only data-plane identity.",
    )
    service_name: str = Field(
        default=DEFAULT_SERVICE_NAME,
        description="OpenViking deployment name shared by cache namespaces and OTel defaults",
    )

    cache: Optional[CacheConfig] = Field(
        default=None,
        description="Global cache Provider configuration",
    )

    storage: StorageConfig = Field(
        default_factory=StorageConfig, description="Storage configuration"
    )

    parser: ParserRuntimeConfig = Field(
        default_factory=ParserRuntimeConfig,
        description="Runtime directories used by built-in parsers",
    )

    embedding: EmbeddingConfig = Field(
        default_factory=EmbeddingConfig, description="Embedding configuration"
    )

    vlm: VLMConfig = Field(default_factory=VLMConfig, description="VLM configuration")

    query_planner: Optional[VLMConfig] = Field(
        default=None,
        description=(
            "Optional lightweight model configuration for retrieval intent analysis and query "
            "planning. Falls back to vlm when unset or empty."
        ),
    )

    rerank: RerankConfig = Field(default_factory=RerankConfig, description="Rerank configuration")

    rules: RulesConfig = Field(
        default_factory=RulesConfig,
        description="Rule compilation and applicability model configuration",
    )

    retrieval: RetrievalConfig = Field(
        default_factory=RetrievalConfig,
        description="Retrieval behavior configuration",
    )

    grep: GrepConfig = Field(
        default_factory=GrepConfig,
        description="Grep engine configuration",
    )

    glob: GlobConfig = Field(
        default_factory=GlobConfig,
        description="Glob engine configuration",
    )

    # Encryption configuration
    encryption: EncryptionConfig = Field(
        default_factory=EncryptionConfig, description="Encryption configuration"
    )

    git: GitConfig = Field(
        default_factory=GitConfig, description="Git version control configuration"
    )

    pdf: PDFConfig = Field(default_factory=PDFConfig, description="PDF parsing configuration")

    code: CodeConfig = Field(default_factory=CodeConfig, description="Code parsing configuration")

    image: ImageConfig = Field(
        default_factory=ImageConfig, description="Image parsing configuration"
    )

    audio: AudioConfig = Field(
        default_factory=AudioConfig, description="Audio parsing configuration"
    )

    video: VideoConfig = Field(
        default_factory=VideoConfig, description="Video parsing configuration"
    )

    markdown: MarkdownConfig = Field(
        default_factory=MarkdownConfig, description="Markdown parsing configuration"
    )

    anydoc: AnydocConfig = Field(
        default_factory=AnydocConfig,
        description="Shared anydoc Office conversion configuration",
    )

    html: HTMLConfig = Field(default_factory=HTMLConfig, description="HTML parsing configuration")

    text: TextConfig = Field(default_factory=TextConfig, description="Text parsing configuration")

    directory: DirectoryConfig = Field(
        default_factory=DirectoryConfig, description="Directory parsing configuration"
    )

    feishu: FeishuConfig = Field(
        default_factory=FeishuConfig,
        description="Feishu/Lark document parsing configuration",
    )

    webfeed: WebFeedConfig = Field(
        default_factory=WebFeedConfig,
        description="Whole-site ingestion via sitemap / RSS / Atom feeds",
    )

    semantic: SemanticConfig = Field(
        default_factory=SemanticConfig,
        description="Semantic processing configuration (overview/abstract limits)",
    )

    queue_workers: QueueWorkersConfig = Field(
        default_factory=QueueWorkersConfig,
        description="Queue worker runtime configuration",
    )

    parser_api: ParserApiConfig = Field(
        default_factory=ParserApiConfig,
        description="Third-party parser API configuration (files/responses)",
    )

    compile_api: CompileApiConfig = Field(
        default_factory=CompileApiConfig,
        description="External Compile task API configuration",
    )

    connector: ConnectorConfig = Field(
        default_factory=ConnectorConfig,
        description="External Connector service configuration for data import",
    )

    gateway: EmbeddedGatewayConfig = Field(default_factory=EmbeddedGatewayConfig)

    enable_watch_scheduler: bool = Field(
        default=True,
        description=(
            "Whether this node may become the Watch scheduler leader that polls due "
            "watches and settles their runs. Every node serves the Watch API either way; "
            "disable on nodes that should never run the background watch/refresh loop."
        ),
    )
    watch_leader_provider: Literal["local", "cache"] | None = Field(
        default=None,
        description=(
            "Deprecated; will be removed in the next version. Use "
            "storage.agfs.coordination.provider instead; explicit coordination takes precedence."
        ),
        json_schema_extra={"deprecated": True},
    )
    reconcile_system_assets_on_startup: bool = Field(
        default=True,
        description=(
            "Whether to reconcile packaged system assets for active accounts during startup. "
            "Disable on read-only replicas that share a writer's data."
        ),
    )

    auto_generate_l0: bool = Field(
        default=True, description="Automatically generate L0 (abstract) if not provided"
    )

    auto_generate_l1: bool = Field(
        default=True, description="Automatically generate L1 (overview) if not provided"
    )

    default_search_mode: str = Field(
        default="thinking",
        description="Default search mode: 'fast' (vector only) or 'thinking' (vector + LLM rerank)",
    )

    default_search_limit: int = Field(default=3, description="Default number of results to return")

    language_fallback: str = Field(
        default="en",
        description=(
            "Deprecated. No longer used — detection falls back to 'en' when no language can be "
            "inferred. Set output_language_override instead to pin an explicit language."
        ),
    )

    output_language_override: str = Field(
        default="",
        description=(
            "When non-empty, bypasses content-based language detection for memory extraction "
            "and semantic summaries/overviews and forces this language instead. Use when your "
            "corpus is mixed-language but you want summaries pinned to a single language "
            "(e.g., 'en', 'zh-CN', 'ja'). Leave empty (default) to auto-detect per content."
        ),
    )

    @model_validator(mode="after")
    def _warn_on_deprecated_language_fallback(self) -> "OpenVikingConfig":
        if self.language_fallback and self.language_fallback != "en":
            _get_config_logger().warning(
                "Config field 'language_fallback=%s' is deprecated and has no effect; "
                "remove it, or set 'output_language_override' to pin an explicit language.",
                self.language_fallback,
            )
        return self

    @model_validator(mode="after")
    def _validate_service_name(self) -> "OpenVikingConfig":
        """Validate and normalize the top-level service name."""
        self.service_name = normalize_service_name(self.service_name)
        return self

    @model_validator(mode="after")
    def _normalize_watch_leader_provider(self) -> "OpenVikingConfig":
        if "watch_leader_provider" in self.model_fields_set:
            _get_config_logger().warning(
                "Config field 'watch_leader_provider' is deprecated and will be removed "
                "in the next version; use 'storage.agfs.coordination.provider' instead."
            )
        coordination = self.storage.agfs.coordination
        if "provider" in coordination.model_fields_set:
            return self
        if self.watch_leader_provider == "cache":
            self.storage.agfs.coordination = coordination.model_copy(update={"provider": "cache"})
        elif (
            self.watch_leader_provider is None
            and self.enable_watch_scheduler
            and (
                (
                    self.storage.meta_store is not None
                    and self.storage.meta_store.provider in {"http", "mysql", "postgres"}
                )
                or self.storage.watch_store.provider in {"mysql", "postgres"}
            )
        ):
            raise ValueError(
                "Set storage.agfs.coordination.provider explicitly when scheduling Watch "
                "with a shared store; use cache for multiple nodes"
            )
        return self

    @model_validator(mode="after")
    def _validate_cache_runtime_config(self) -> "OpenVikingConfig":
        """Require the shared cache Provider whenever AGFS selects a cache-backed runtime."""
        agfs = self.storage.agfs
        backups = agfs.backups or {}
        uses_canonical_cache = (
            agfs.cachefs.backend == "cache"
            or agfs.queuefs.backend == "cache"
            or agfs.pathlock.provider == "cache"
            or agfs.coordination.provider == "cache"
            or backups.get("provider", "filesystem") == "cache"
        )
        if uses_canonical_cache and self.cache is None:
            raise ValueError("top-level cache config is required when an AGFS backend uses cache")
        return self

    @model_validator(mode="before")
    @classmethod
    def _inherit_git_defaults_from_agfs(cls, data: Any) -> Any:
        """Let the `git` section inherit unset defaults from `storage.agfs`.

        - `git.backend` defaults to `storage.agfs.backend` (a 'memory' storage
          backend maps to 'local') when not set explicitly.
        - When the effective git backend is 's3', the `git.s3` fields
          bucket/region/endpoint/access_key/secret_key default to the matching
          `storage.agfs.s3` values when not set explicitly and the source value
          is non-empty.

        Injecting into the raw dict keeps GitConfig's own validation intact.
        """
        if not isinstance(data, dict):
            return data

        storage = data.get("storage")
        agfs = storage.get("agfs", {}) if isinstance(storage, dict) else {}
        if not isinstance(agfs, dict):
            agfs = {}

        git = data.get("git")
        if not isinstance(git, dict):
            if git is not None:
                # git provided as a model instance; respect it as-is.
                return data
            git = {}
        git = dict(git)

        if "backend" not in git:
            agfs_backend = agfs.get("backend", "local")
            if agfs_backend == "memory":
                agfs_backend = "local"
            if agfs_backend in ("local", "s3"):
                git["backend"] = agfs_backend

        if git.get("backend", "local") == "s3":
            agfs_s3 = agfs.get("s3", {})
            if not isinstance(agfs_s3, dict):
                agfs_s3 = {}
            git_s3 = git.get("s3")
            git_s3 = dict(git_s3) if isinstance(git_s3, dict) else {}
            for field in ("bucket", "region", "endpoint", "access_key", "secret_key"):
                if field not in git_s3 and agfs_s3.get(field):
                    git_s3[field] = agfs_s3[field]
            git["s3"] = git_s3

        data = dict(data)
        data["git"] = git
        return data

    allow_private_networks: bool = Field(
        default=False,
        description=(
            "Allow fetching resources from private/non-public network addresses. "
            "Configured code hosts may also use private networks. Loopback, link-local, "
            "unspecified, multicast, reserved and known metadata addresses are always rejected."
        ),
    )

    log: LogConfig = Field(default_factory=LogConfig, description="Logging configuration")

    memory: MemoryConfig = Field(default_factory=MemoryConfig, description="Memory configuration")

    expiry: ExpiryConfig = Field(
        default_factory=ExpiryConfig,
        description="Distributed expiry scheduling configuration",
    )

    @model_validator(mode="after")
    def _validate_expiry_backend(self) -> "OpenVikingConfig":
        self._check_expiry_backend()
        return self

    @model_validator(mode="after")
    def _validate_watch_store(self) -> "OpenVikingConfig":
        if self.storage.watch_store.provider in {"mysql", "sqlite"}:
            if not self.storage.watch_store.params.get("credential_encryption_key"):
                raise ValueError(
                    f"storage.watch_store.provider='{self.storage.watch_store.provider}' requires "
                    "storage.watch_store.params.credential_encryption_key"
                )
        return self

    def _check_expiry_backend(self) -> None:
        backends = self.expiry_backends()
        configured_backend = self._declared_expiry.storage_backend()
        if self.uses_snapshot_gc_expiry() and configured_backend is not None:
            # Snapshot GC, when opted in, uses the shared default too.
            backends.add(configured_backend)
        if len(backends) > 1:
            raise ValueError("Expiry-backed features must use the same scheduler backend")
        backend = next(iter(backends)) if backends else configured_backend
        if backend is None and not self.uses_snapshot_gc_expiry():
            return
        self.expiry = self._declared_expiry.model_copy()
        if not self.expiry.service_name:
            self.expiry.service_name = self.service_name
        if backend == "sqlite":
            self.expiry.cache = None
            sqlite = self.expiry.sqlite or ExpirySQLiteConfig()
            if sqlite.path is None:
                sqlite = sqlite.model_copy(
                    update={
                        "path": str(
                            Path(self.storage.workspace) / "_system" / "expiry" / "expiry.db"
                        )
                    }
                )
                self._expiry_sqlite_path_derived = True
            self.expiry.sqlite = sqlite
        elif backend == "redis" and self.expiry.cache is None:
            raise ValueError("Expiry backend 'redis' requires expiry.cache configuration")
        self.expiry.validate_for_runtime()

    def uses_redis_session_expiry(self) -> bool:
        idle = self.memory.session_auto_commit
        return idle.enabled and idle.idle_backend == "redis"

    def uses_redis_compile_schedule(self) -> bool:
        return self.compile_api.scheduler_enabled and self.compile_api.scheduler_backend == "redis"

    def uses_snapshot_gc_expiry(self) -> bool:
        gc = self.git.snapshot.gc
        return self.git.enabled and gc.enabled and gc.scheduler == "expiry"

    def uses_redis_expiry(self) -> bool:
        """Whether any feature selects Redis expiry scheduling."""
        return self.uses_expiry() and self.expiry.storage_backend() == "redis"

    def expiry_backends(self) -> set[Literal["redis", "sqlite"]]:
        backends: set[Literal["redis", "sqlite"]] = set()
        idle = self.memory.session_auto_commit
        if idle.enabled and idle.idle_backend != "local":
            backends.add(idle.idle_backend)
        if self.compile_api.scheduler_enabled:
            backends.add(self.compile_api.scheduler_backend)
        return backends

    def uses_expiry(self) -> bool:
        """Whether any configured feature needs the shared ExpiryScheduler."""
        return bool(self.expiry_backends()) or self.uses_snapshot_gc_expiry()

    agent_evolution: AgentEvolutionConfig = RuntimeField(
        default_factory=AgentEvolutionConfig,
        description="Dynamic cluster default for Agent Evolution.",
    )

    oauth: OAuthConfig = Field(
        default_factory=OAuthConfig,
        description="OAuth 2.1 (MCP) configuration",
    )

    telemetry: "TelemetryConfig" = Field(
        default_factory=TelemetryConfig, description="Telemetry configuration"
    )
    prompts: PromptsConfig = Field(
        default_factory=PromptsConfig,
        description="Prompt template configuration",
    )

    ingest: IngestConfig = Field(
        default_factory=IngestConfig,
        description="Conversation-log ingest (openviking-server ingest) configuration",
    )

    runtime_config: RuntimeConfigSettings = Field(
        default_factory=RuntimeConfigSettings,
        description=(
            "Boot-level selection of the runtime config source. "
            "Read once at startup and never mutated by the dynamic config API."
        ),
    )

    model_config = {"arbitrary_types_allowed": True, "hide_input_in_errors": True}

    @classmethod
    def from_dict(cls, config: Dict[str, Any]) -> "OpenVikingConfig":
        """Create configuration from dictionary."""
        try:
            # Make a copy to avoid modifying the original
            config_copy = config.copy()
            expiry = config_copy.get("expiry")
            if isinstance(expiry, dict) and "redis" in expiry:
                raise ValueError("expiry.redis is no longer supported; use expiry.cache.instance")

            parser_types = [
                "pdf",
                "code",
                "image",
                "audio",
                "video",
                "markdown",
                "anydoc",
                "html",
                "text",
                "directory",
                "feishu",
                "webfeed",
            ]

            warn_unknown_config_fields(
                data=config_copy,
                model=cls,
                extra_valid_fields={"server", "bot", "parsers"},
                logger=_get_config_logger(),
            )

            # Remove sections managed by other loaders (e.g. server config)
            config_copy.pop("server", None)
            config_copy.pop("bot", None)

            # Handle parser configurations from nested "parsers" section
            parser_configs = {}
            missing_parser_download_temp_dir = object()
            parser_download_temp_dir = missing_parser_download_temp_dir
            if "parsers" in config_copy:
                parser_configs = config_copy.pop("parsers")
                if parser_configs is None:
                    parser_configs = {}
                if not isinstance(parser_configs, dict):
                    raise ValueError("Invalid parsers config: 'parsers' section must be an object")
                parser_configs = parser_configs.copy()
                if "excel" in parser_configs:
                    parser_configs.pop("excel")
                    _get_config_logger().error(
                        "Config field 'parsers.excel' was removed and is ignored; "
                        "spreadsheet parsing now uses 'parsers.anydoc'."
                    )
                parser_download_temp_dir = parser_configs.pop(
                    "download_temp_dir", missing_parser_download_temp_dir
                )
                warn_unknown_fields(
                    data=parser_configs,
                    valid_fields=set(parser_types) | {"download_temp_dir"},
                    path_prefix="parsers",
                    logger=_get_config_logger(),
                )
            for parser_type in parser_types:
                if parser_type in config_copy:
                    parser_configs[parser_type] = config_copy.pop(parser_type)

            # Handle log configuration from nested "log" section
            log_config_data = None
            if "log" in config_copy:
                log_config_data = config_copy.pop("log")

            # Handle memory configuration from nested "memory" section
            if "memory" in config_copy:
                memory_config_data = config_copy.pop("memory")
                try:
                    config_copy["memory"] = MemoryConfig.from_dict(memory_config_data)
                except ValidationError as e:
                    raise ValueError(
                        format_validation_error(
                            root_model=MemoryConfig,
                            error=e,
                            path_prefix="memory",
                        )
                    ) from None

            instance = cls(**config_copy)

            # Apply log configuration
            if log_config_data is not None:
                instance.log = LogConfig.from_dict(log_config_data)

            # Apply parser configurations
            if parser_download_temp_dir is not missing_parser_download_temp_dir:
                instance.parser = ParserRuntimeConfig(download_temp_dir=parser_download_temp_dir)

            for parser_type in parser_types:
                if parser_type in parser_configs:
                    parser_data = parser_configs[parser_type]
                    config_class = getattr(instance, parser_type).__class__
                    if isinstance(parser_data, dict):
                        warn_unknown_fields(
                            data=parser_data,
                            valid_fields=set(config_class.__dataclass_fields__),
                            path_prefix=f"parsers.{parser_type}",
                            logger=_get_config_logger(),
                        )
                    setattr(instance, parser_type, config_class.from_dict(parser_data))

            # Check dimension consistency
            if (
                getattr(instance, "storage", None)
                and getattr(instance.storage, "vectordb", None)
                and getattr(instance, "embedding", None)
            ):
                instance.storage.vectordb.apply_resolved_dimension(instance.embedding.dimension)
                db_dim = instance.storage.vectordb.dimension
                emb_dim = instance.embedding.dimension
                if db_dim > 0 and emb_dim > 0 and db_dim != emb_dim:
                    logging.warning(
                        f"Dimension mismatch: VectorDB dimension is {db_dim}, "
                        f"but Embedding dimension is {emb_dim}. "
                        "This may cause errors during vector search."
                    )
            return instance
        except ValidationError as e:
            # The formatted error omits input values; do not reattach a raw
            # validation traceback which could expose nested credentials.
            raise ValueError(format_validation_error(root_model=cls, error=e)) from None

    def to_dict(self) -> Dict[str, Any]:
        """Convert configuration to dictionary."""
        config = self.model_dump()
        # Export the selected default, not a store or overrides inferred at startup.
        config["expiry"] = self._declared_expiry.model_dump(exclude_unset=True)
        if "idle_backend" not in self.memory.session_auto_commit.model_fields_set:
            config["memory"]["session_auto_commit"].pop("idle_backend", None)
        if "scheduler_backend" not in self.compile_api.model_fields_set:
            config["compile_api"].pop("scheduler_backend", None)
        if config["cache"] is None:
            config.pop("cache")
        agfs = config["storage"]["agfs"]
        if agfs["queuefs"]["backend"] != "cache":
            agfs["queuefs"].pop("instance", None)
        if agfs["cachefs"]["backend"] != "cache":
            agfs["cachefs"].pop("instance", None)
        if agfs["pathlock"]["provider"] != "cache":
            agfs["pathlock"].pop("instance", None)
        if agfs["coordination"]["provider"] != "cache":
            agfs["coordination"].pop("instance", None)
        return config

    def get_query_planner(self) -> VLMConfig:
        """Return the model config used for retrieval intent analysis and query planning."""
        if self.query_planner is not None and self.query_planner._has_any_config():
            return self.query_planner
        return self.vlm


class OpenVikingConfigSingleton:
    """Global singleton for OpenVikingConfig.

    Resolution chain for ov.conf:
      1. Explicit path passed to initialize()
      2. OPENVIKING_CONFIG_FILE environment variable
      3. ~/.openviking/ov.conf
      4. /etc/openviking/ov.conf
      5. Error with clear guidance

    ``_initializing`` prevents a same-thread deadlock: loading the config
    triggers pydantic validation which can import modules whose module-level
    ``get_logger()`` calls ``get_instance()`` again *before* the lock is
    released.  The flag is checked **before** ``_lock.acquire()`` so the
    re-entrant call raises immediately, letting ``_load_log_config()``
    fall back to default logging.
    """

    _instance: Optional[OpenVikingConfig] = None
    _lock: Lock = Lock()
    _initializing: bool = False
    _config_file: Optional[Path] = None
    _config_file_revision: Optional[str] = None
    _config_file_content: Optional[bytes] = None

    @classmethod
    def get_instance(cls) -> OpenVikingConfig:
        """Get the global singleton instance.

        Raises FileNotFoundError if no config file is found.
        Raises RuntimeError if called re-entrantly during initialization.
        """
        if cls._initializing:
            raise RuntimeError(
                "OpenVikingConfigSingleton is still initializing "
                "(re-entrant call detected, falling back to defaults)"
            )
        if cls._instance is None:
            with cls._lock:
                if cls._instance is None:
                    cls._initializing = True
                    try:
                        config_path = resolve_config_path(
                            None, OPENVIKING_CONFIG_ENV, DEFAULT_OV_CONF
                        )
                        if config_path is not None:
                            cls._instance = cls._load_from_file(str(config_path))
                        else:
                            default_path_user = DEFAULT_CONFIG_DIR / DEFAULT_OV_CONF
                            default_path_system = SYSTEM_CONFIG_DIR / DEFAULT_OV_CONF
                            raise FileNotFoundError(
                                f"OpenViking configuration file not found.\n"
                                f"Please create {default_path_user} or {default_path_system}, "
                                f"or set {OPENVIKING_CONFIG_ENV}.\n"
                                f"See: https://openviking.ai/docs"
                            )
                    finally:
                        cls._initializing = False
                    from openviking_cli.utils.logger import reconfigure_logging

                    reconfigure_logging()
        return cls._instance

    @classmethod
    def initialize(
        cls,
        config_dict: Optional[Dict[str, Any]] = None,
        config_path: Optional[str] = None,
    ) -> OpenVikingConfig:
        """Initialize the global singleton.

        Args:
            config_dict: Direct config dictionary (highest priority).
            config_path: Explicit path to ov.conf file.
        """
        with cls._lock:
            cls._initializing = True
            try:
                if config_dict is not None:
                    cls._instance = OpenVikingConfig.from_dict(config_dict)
                    cls._config_file = None
                    cls._config_file_revision = None
                    cls._config_file_content = None
                else:
                    path = resolve_config_path(config_path, OPENVIKING_CONFIG_ENV, DEFAULT_OV_CONF)
                    if path is not None:
                        cls._instance = cls._load_from_file(str(path))
                    else:
                        default_path_user = DEFAULT_CONFIG_DIR / DEFAULT_OV_CONF
                        default_path_system = SYSTEM_CONFIG_DIR / DEFAULT_OV_CONF
                        raise FileNotFoundError(
                            f"OpenViking configuration file not found.\n"
                            f"Please create {default_path_user} or {default_path_system}, "
                            f"or set {OPENVIKING_CONFIG_ENV}.\n"
                            f"See: https://openviking.ai/docs"
                        )
            finally:
                cls._initializing = False
        from openviking_cli.utils.logger import reconfigure_logging

        reconfigure_logging()
        return cls._instance

    @classmethod
    def _load_from_file(cls, config_file: str) -> "OpenVikingConfig":
        """Load configuration from JSON config file."""
        try:
            config_path = Path(config_file)
            if not config_path.exists():
                raise FileNotFoundError(f"Config file does not exist: {config_file}")

            data = config_path.read_bytes()
            raw = data.decode("utf-8-sig")

            raw = expand_config_environment(raw)
            config_data = json.loads(raw)

            config = OpenVikingConfig.from_dict(config_data)
            cls._config_file = config_path.resolve()
            cls._config_file_revision = hashlib.sha256(data).hexdigest()
            cls._config_file_content = data
            return config
        except json.JSONDecodeError as e:
            raise ValueError(f"Config file JSON format error: {e}")
        except ValueError:
            raise
        except Exception as e:
            raise RuntimeError(f"Failed to load config file: {e}")

    @classmethod
    def set_instance(cls, config: "OpenVikingConfig") -> None:
        """Atomically publish an already-built validated configuration."""
        with cls._lock:
            cls._instance = config

    @classmethod
    def reset_instance(cls) -> None:
        """Reset the singleton instance (mainly for testing)."""
        with cls._lock:
            cls._instance = None
            cls._config_file = None
            cls._config_file_revision = None
            cls._config_file_content = None

    @classmethod
    def get_config_file_content(cls) -> Optional[bytes]:
        """Return the exact startup bytes for recovery, even after subsequent saves."""
        return cls._config_file_content

    @classmethod
    def get_config_file_revision(cls) -> Optional[str]:
        """Return the revision of the complete file read at startup."""
        return cls._config_file_revision

    @classmethod
    def get_config_file(cls) -> Optional[Path]:
        """Return the actual startup file, not a newly resolved default path."""
        return cls._config_file


# Global convenience function
def get_openviking_config() -> OpenVikingConfig:
    """Get the global OpenVikingConfig instance."""
    return OpenVikingConfigSingleton.get_instance()


def set_openviking_config(config: OpenVikingConfig) -> None:
    """Atomically publish an already-built OpenVikingConfig."""
    OpenVikingConfigSingleton.set_instance(config)


def is_valid_openviking_config(config: OpenVikingConfig) -> bool:
    """
    Check if OpenVikingConfig is valid.

    Note: Most validation is now handled by Pydantic validators in individual config classes.
    This function only validates cross-config consistency.

    Raises:
        ValueError: If configuration is invalid with detailed error messages

    Returns:
        bool: True if configuration is valid
    """
    errors = []

    # Validate account identifier
    if not config.default_account or not config.default_account.strip():
        errors.append("Default account identifier cannot be empty")
    if errors:
        error_message = "Invalid OpenViking configuration:\n" + "\n".join(
            f"  - {e}" for e in errors
        )
        raise ValueError(error_message)

    return True


def initialize_openviking_config(
    user: Optional[UserIdentifier] = None,
    path: Optional[str] = None,
) -> OpenVikingConfig:
    """
    Initialize OpenViking configuration with provided parameters.

    Loads ov.conf from the standard resolution chain, then applies
    parameter overrides.

    Args:
        user: UserIdentifier for session management
        path: Optional local workspace override for the service

    Returns:
        Configured OpenVikingConfig instance

    Raises:
        ValueError: If the resulting configuration is invalid
        FileNotFoundError: If no config file is found
    """
    config = get_openviking_config()

    if user:
        # Set user if provided, like a email address or a account_id
        config.default_account = user._account_id
        config.default_user = user._user_id

    # Configure storage based on provided parameters
    if path:
        # Explicit local workspace override
        config.storage.agfs.backend = config.storage.agfs.backend or "local"
        if config.storage.vectordb is not None:
            config.storage.vectordb.backend = config.storage.vectordb.backend or "local"
        # Resolve and update workspace + dependent paths (model_validator won't
        # re-run on attribute assignment, so sync agfs.path / vectordb.path here).
        workspace_path = Path(path).expanduser().resolve()
        workspace_path.mkdir(parents=True, exist_ok=True)
        resolved = str(workspace_path)
        config.storage.workspace = resolved
        config.storage.agfs.path = resolved
        if config.storage.vectordb is not None:
            config.storage.vectordb.path = resolved
        if config._expiry_sqlite_path_derived and config.expiry.sqlite is not None:
            config.expiry.sqlite = config.expiry.sqlite.model_copy(
                update={"path": str(workspace_path / "_system" / "expiry" / "expiry.db")}
            )

    if config.storage.vectordb is not None:
        config.storage.vectordb.apply_resolved_dimension(config.embedding.dimension)

    # Validate configuration
    if not is_valid_openviking_config(config):
        raise ValueError("Invalid OpenViking configuration")

    return config
