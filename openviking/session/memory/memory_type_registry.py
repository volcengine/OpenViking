# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Memory type registry - loads YAML configurations.
"""

from pathlib import Path
from threading import Lock
from typing import Any, Dict, List, Optional

import yaml

from openviking.core.namespace import user_space_fragment
from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log, short_hash
from openviking.prompts.manager import PromptManager
from openviking.session.memory.constants import RETIRED_MEMORY_TYPES
from openviking.session.memory.dataclass import MemoryField, MemoryTypeSchema
from openviking.session.memory.merge_op import MergeOp
from openviking.session.memory.merge_op.base import FieldType
from openviking.session.memory.utils.template_utils import TemplateUtils
from openviking.system_assets import builtin_memory_templates_dir
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


def resolve_memory_templates_dir() -> Path:
    """Resolve the memory templates directory from PromptManager semantics."""
    templates_dir = PromptManager._resolve_templates_dir(None)
    if templates_dir == PromptManager._get_bundled_templates_dir():
        return builtin_memory_templates_dir()
    return templates_dir / "memory"


class MemoryTypeRegistry:
    """
    Registry for memory types.

    Loads memory type definitions from YAML files and provides
    access to memory type configurations.
    """

    def __init__(self, load_schemas: bool = True):
        self._types: Dict[str, MemoryTypeSchema] = {}

        if load_schemas:
            self._load_schemas()

    def _load_schemas(self) -> None:
        """Load schemas from built-in templates, then custom/configured overrides."""
        import os

        from openviking_cli.utils.config import get_openviking_config

        memory_templates_dir = str(builtin_memory_templates_dir())
        config = get_openviking_config()
        custom_dir = config.memory.custom_templates_dir

        if not os.path.exists(memory_templates_dir):
            raise RuntimeError(f"Memory templates directory not found: {memory_templates_dir}")
        loaded = self.load_from_directory(memory_templates_dir)
        if loaded == 0:
            raise RuntimeError(
                f"No memory schemas loaded from memory templates directory: {memory_templates_dir}"
            )
        logger.info(
            "memory schemas loaded total=%d path=%s",
            loaded,
            safe_path_for_log(str(memory_templates_dir)),
        )

        # Load experimental memory templates when the experimental memory switch is enabled.
        if getattr(config.memory, "experimental_memory_switch", False):
            experimental_memory_dir = str(Path(memory_templates_dir) / "experimental_memory")
            if os.path.exists(experimental_memory_dir):
                experimental_memory_loaded = self.load_from_directory(
                    experimental_memory_dir, replace=True
                )
                logger.info(
                    "experimental memory schemas loaded total=%d path=%s",
                    experimental_memory_loaded,
                    safe_path_for_log(str(experimental_memory_dir)),
                )

        if custom_dir:
            custom_dir_expanded = os.path.expanduser(custom_dir)
            if os.path.exists(custom_dir_expanded):
                custom_loaded = self.load_from_directory(custom_dir_expanded, replace=True)
                logger.info(
                    "custom memory schemas loaded total=%d path=%s",
                    custom_loaded,
                    safe_path_for_log(str(custom_dir_expanded)),
                )
        else:
            memory_templates_dir = str(resolve_memory_templates_dir())
            if memory_templates_dir != str(builtin_memory_templates_dir()) and os.path.exists(
                memory_templates_dir
            ):
                loaded = self.load_from_directory(memory_templates_dir, replace=True)
                logger.info(
                    "configured memory schemas loaded total=%d path=%s",
                    loaded,
                    safe_path_for_log(str(memory_templates_dir)),
                )

        # Deployment overrides must not revive the retired automatic agent memories.
        for name in RETIRED_MEMORY_TYPES:
            self._types.pop(name, None)

    def register(self, memory_type: MemoryTypeSchema) -> None:
        """Register a memory type. Raises error if already exists."""
        if memory_type.memory_type in self._types:
            raise ValueError(f"Duplicate memory type '{memory_type.memory_type}'")
        self._types[memory_type.memory_type] = memory_type
        logger.debug(
            "memory schema registered type_hash=%s", short_hash(str(memory_type.memory_type))
        )

    def replace(self, memory_type: MemoryTypeSchema) -> None:
        """Replace an existing memory type."""
        self._types[memory_type.memory_type] = memory_type
        logger.debug(
            "memory schema replaced type_hash=%s", short_hash(str(memory_type.memory_type))
        )

    def get(self, name: str) -> Optional[MemoryTypeSchema]:
        """Get a memory type by name."""
        return self._types.get(name)

    def list_all(self, include_disabled: bool = False) -> List[MemoryTypeSchema]:
        """List all registered memory types.

        Args:
            include_disabled: If True, include disabled memory types

        Returns:
            List of memory type schemas
        """
        if include_disabled:
            return list(self._types.values())
        return [mt for mt in self._types.values() if mt.enabled]

    def list_names(self, include_disabled: bool = False) -> List[str]:
        """List all registered memory type names.

        Args:
            include_disabled: If True, include disabled memory types

        Returns:
            List of memory type names
        """
        if include_disabled:
            return list(self._types.keys())
        return [mt.memory_type for mt in self._types.values() if mt.enabled]

    def load_from_yaml(self, yaml_path: str, replace: bool = False) -> None:
        """
        Load memory type from a YAML file.

        Args:
            yaml_path: Path to YAML file
            replace: If True, replace existing memory type; if False, raise error on duplicate
        """
        with open(yaml_path, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f)

        memory_type = self._parse_memory_type(data)
        if replace:
            previous = self.get(memory_type.memory_type)
            if previous is not None and previous.filename_template == memory_type.filename_template:
                if "directory_maintenance" not in data:
                    memory_type.directory_maintenance = previous.directory_maintenance
                if "range_repair_identity" not in data:
                    memory_type.range_repair_identity = previous.range_repair_identity
            self.replace(memory_type)
        else:
            self.register(memory_type)

    def load_from_directory(self, dir_path: str, replace: bool = False) -> int:
        """
        Load all YAML files from a directory.

        Args:
            dir_path: Directory path
            replace: If True, replace existing memory types; if False, raise error on duplicate

        Returns:
            Number of types loaded
        """
        count = 0
        failed_schemas = 0
        dir_path_obj = Path(dir_path)

        if not dir_path_obj.exists():
            logger.info(
                "memory schema directory missing; skipping path=%s",
                safe_path_for_log(str(dir_path)),
            )
            return 0

        for yaml_file in dir_path_obj.glob("*.yaml"):
            try:
                self.load_from_yaml(str(yaml_file), replace=replace)
                count += 1
            except Exception as e:
                failed_schemas += 1
                logger.debug(
                    "memory schema load failed path=%s error_type=%s",
                    safe_path_for_log(str(yaml_file)),
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )

        for yaml_file in dir_path_obj.glob("*.yml"):
            try:
                self.load_from_yaml(str(yaml_file), replace=replace)
                count += 1
            except Exception as e:
                failed_schemas += 1
                logger.debug(
                    "memory schema load failed path=%s error_type=%s",
                    safe_path_for_log(str(yaml_file)),
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )

        if failed_schemas:
            logger.info(
                "memory schema loading partial; skipping invalid schemas total=%d failed=%d",
                count + failed_schemas,
                failed_schemas,
                extra={"degraded": True, "total": count + failed_schemas, "failed": failed_schemas},
            )
        return count

    def _parse_memory_type(self, data: dict) -> MemoryTypeSchema:
        """Parse memory type from YAML data."""
        fields_data = data.get("fields", [])
        fields = []
        stage = data.get("stage")
        if stage is None and data.get("agent_only", False):
            stage = "agent"
        if stage is None:
            stage = "user"

        for field_data in fields_data:
            field = MemoryField(
                name=field_data.get("name", ""),
                field_type=FieldType(field_data.get("type", "string")),
                description=field_data.get("description", ""),
                merge_op=MergeOp(field_data.get("merge_op", "patch")),
                init_value=field_data.get("init_value"),
                required=field_data.get("required", True),
            )
            fields.append(field)

        return MemoryTypeSchema(
            memory_type=data.get("memory_type", data.get("name", "")),
            description=data.get("description", ""),
            fields=fields,
            filename_template=data.get("filename_template", ""),
            content_template=data.get("content_template"),
            embedding_template=data.get("embedding_template"),
            directory=data.get("directory", ""),
            enabled=data.get("enabled", data.get("enable", True)),
            operation_mode=data.get("operation_mode", "upsert"),
            stage=stage,
            peer_enabled=data.get("peer_enabled", True),
            overview_template=data.get("overview_template"),
            abstract_template=data.get("abstract_template"),
            directory_maintenance=data.get("directory_maintenance"),
            range_repair_identity=data.get("range_repair_identity"),
        )

    async def initialize_memory_files(
        self,
        ctx: Any,
        allowed_memory_types: Optional[set[str]] = None,
    ) -> None:
        """
        Initialize memory files with init_value for fields that have it.

        Only initializes single-file templates (filename_template doesn't require external fields).
        Skip templates whose filenames require record fields.

        Args:
            ctx: Request context.
            allowed_memory_types: Optional memory type whitelist. When set, only
                initializes templates whose memory_type is included.
        """
        from openviking.storage.viking_fs import get_viking_fs

        logger = get_logger(__name__)

        user_space = user_space_fragment(ctx) if ctx and ctx.user else "default"

        logger.debug("memory file initialization planned")

        viking_fs = get_viking_fs()

        for schema in self.list_all(include_disabled=False):
            if allowed_memory_types is not None and schema.memory_type not in allowed_memory_types:
                continue

            # Must be enabled, have filename_template and content_template
            if not schema.enabled or not schema.filename_template or not schema.content_template:
                continue

            # Skip multi-file templates (filename requires external parameters like {{ name }})
            if "{{" in schema.filename_template:
                continue

            # Seed template variables with every field so that placeholders for
            # fields without an explicit init_value render as empty instead of
            # leaking the literal "{{ field }}" text into the initialized file.
            fields_with_init = {
                f.name: f.init_value if f.init_value is not None else "" for f in schema.fields
            }
            if not fields_with_init:
                continue

            # Render directory and filename from schema
            try:
                directory = TemplateUtils.render(
                    schema.directory,
                    {"user_space": user_space},
                )
                filename = TemplateUtils.render(
                    schema.filename_template,
                    {"user_space": user_space},
                )
            except Exception:
                continue

            file_uri = f"{directory}/{filename}"

            # Check if file already exists
            try:
                await viking_fs.read_file(file_uri, ctx=ctx)
                continue
            except Exception:
                pass

            # Add MEMORY_FIELDS comment with field metadata
            from openviking.session.memory.dataclass import MemoryFile
            from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

            mf = MemoryFile(
                uri=file_uri,
                memory_type=schema.memory_type,
                extra_fields=fields_with_init,
            )
            full_content = MemoryFileUtils.write(
                mf,
                content_template=schema.content_template,
                account_content_template_type=(
                    schema.memory_type if schema._account_content_template else None
                ),
            )

            # Write the file
            try:
                from openviking.observability.reporting.facts import bind_memory_type

                with bind_memory_type(schema.memory_type):
                    await viking_fs.write_file(file_uri, full_content, ctx=ctx)
                logger.debug("memory file initialized uri=%s", safe_uri_for_log(file_uri))
            except Exception:
                pass


_default_registry: Optional[MemoryTypeRegistry] = None
_default_registry_lock = Lock()


def get_default_registry() -> MemoryTypeRegistry:
    """Return the shared default registry, loaded on first use.

    Template changes take effect after restarting the process. Callers must
    not modify this registry or its schemas; use a separate registry to load
    additional templates.
    """
    global _default_registry
    if _default_registry is None:
        with _default_registry_lock:
            if _default_registry is None:
                _default_registry = MemoryTypeRegistry()
    return _default_registry
