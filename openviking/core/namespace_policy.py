# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Processing and capability policy for Viking URI namespaces."""

from dataclasses import dataclass
from enum import Enum

from openviking.core import namespace_constants as _namespace_constants
from openviking.core.namespace import uri_parts

SYSTEM_ROOT_URI = _namespace_constants.SYSTEM_ROOT_URI
SYSTEM_COMPILE_ROOT = _namespace_constants.SYSTEM_COMPILE_ROOT
SYSTEM_COMPILE_GLOBAL_ROOT = _namespace_constants.SYSTEM_COMPILE_GLOBAL_ROOT
SYSTEM_EXAMPLE_SKILLS_ROOT = _namespace_constants.SYSTEM_EXAMPLE_SKILLS_ROOT
SYSTEM_MEMORY_ROOT = _namespace_constants.SYSTEM_MEMORY_ROOT
SYSTEM_MEMORY_TEMPLATES_ROOT = _namespace_constants.SYSTEM_MEMORY_TEMPLATES_ROOT
SYSTEM_MEMORY_BUILTIN_ROOT = _namespace_constants.SYSTEM_MEMORY_BUILTIN_ROOT
SYSTEM_MEMORY_CUSTOM_ROOT = _namespace_constants.SYSTEM_MEMORY_CUSTOM_ROOT
SYSTEM_STRATEGY_ROOT = _namespace_constants.SYSTEM_STRATEGY_ROOT
SYSTEM_STRATEGY_SEARCH_ROOT = _namespace_constants.SYSTEM_STRATEGY_SEARCH_ROOT
CONTEXT_QUOTAS_FILENAME = _namespace_constants.CONTEXT_QUOTAS_FILENAME
SYSTEM_CONTEXT_QUOTAS_URI = _namespace_constants.SYSTEM_CONTEXT_QUOTAS_URI
SYSTEM_FIXED_DIRECTORIES = _namespace_constants.SYSTEM_FIXED_DIRECTORIES
SYSTEM_OFFICIAL_ASSET_ROOTS = _namespace_constants.SYSTEM_OFFICIAL_ASSET_ROOTS


class NamespaceProcessingMode(str, Enum):
    INDEXED = "indexed"
    FILE_ONLY = "file_only"


@dataclass(frozen=True)
class NamespacePolicy:
    processing_mode: NamespaceProcessingMode
    supports_acl: bool
    supports_tags: bool
    supports_reindex: bool


# Namespaces that have no VikingDB index and therefore no semantic capabilities
# (search, tags, reindex, abstract/overview). grep/glob still work because the
# filesystem service layer dispatches FILE_ONLY to force_fs fallback.
_FILE_ONLY_FLAT_SCOPES = frozenset({"system", "buckets", "upload", "temp", "queue"})

_INDEXED_NAMESPACE_POLICY = NamespacePolicy(
    processing_mode=NamespaceProcessingMode.INDEXED,
    supports_acl=True,
    supports_tags=True,
    supports_reindex=True,
)
_FILE_ONLY_NAMESPACE_POLICY = NamespacePolicy(
    processing_mode=NamespaceProcessingMode.FILE_ONLY,
    supports_acl=False,
    supports_tags=False,
    supports_reindex=False,
)


def _is_same_or_descendant(uri: str, root_uri: str) -> bool:
    parts = uri_parts(uri)
    root_parts = uri_parts(root_uri)
    return parts[: len(root_parts)] == root_parts


def is_system_uri(uri: str) -> bool:
    """Return whether uri is the system namespace root or one of its descendants."""
    return _is_same_or_descendant(uri, SYSTEM_ROOT_URI)


def is_system_compile_global_uri(uri: str) -> bool:
    """Identify the externally managed Compile subtree without creating directories."""
    return _is_same_or_descendant(uri, SYSTEM_COMPILE_GLOBAL_ROOT)


def is_system_fixed_directory_uri(uri: str) -> bool:
    """Return whether uri is one of the fixed system directory paths."""
    normalized_parts = tuple(uri_parts(uri))
    return any(normalized_parts == tuple(uri_parts(root)) for root in SYSTEM_FIXED_DIRECTORIES)


def is_system_custom_asset_uri(uri: str) -> bool:
    """Return whether uri is an asset below the mutable custom template root."""
    parts = uri_parts(uri)
    root_parts = uri_parts(SYSTEM_MEMORY_CUSTOM_ROOT)
    return len(parts) > len(root_parts) and parts[: len(root_parts)] == root_parts


def is_system_strategy_asset_uri(uri: str) -> bool:
    """Return whether uri is an asset strictly below the system strategy search root."""
    parts = uri_parts(uri)
    root_parts = uri_parts(SYSTEM_STRATEGY_SEARCH_ROOT)
    return len(parts) > len(root_parts) and parts[: len(root_parts)] == root_parts


def is_system_context_quotas_uri(uri: str) -> bool:
    """Return whether uri is the account-level context search quotas config file."""
    return tuple(uri_parts(uri)) == tuple(uri_parts(SYSTEM_CONTEXT_QUOTAS_URI))


def namespace_policy_for_uri(uri: str) -> NamespacePolicy:
    """Return processing and capability policy for uri's namespace.

    FILE_ONLY scopes have no VikingDB index — semantic search, tags, reindex,
    abstract, and overview are all rejected. grep/glob still work because the
    filesystem service layer dispatches them to force_fs fallback (AGFS).
    """
    parts = uri_parts(uri)
    if parts and parts[0] in _FILE_ONLY_FLAT_SCOPES:
        return _FILE_ONLY_NAMESPACE_POLICY
    return _INDEXED_NAMESPACE_POLICY


def is_file_only_namespace(uri: str) -> bool:
    """Return whether uri's namespace is FILE_ONLY (no VikingDB index).

    This is the single authoritative check for capabilities that depend on
    indexed content: semantic search, reindex, tags, abstract/overview.
    Filesystem-level operations (ls, stat, read_file_bytes, and grep/glob
    with force_fs fallback) are NOT restricted by this flag.
    """
    return namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY
