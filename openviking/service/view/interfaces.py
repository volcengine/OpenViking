# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Declare which directories every interface uses. A selected view rejects undeclared ones."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from openviking.core.namespace import resolve_request_uri
from openviking_cli.exceptions import PermissionDeniedError

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext


@dataclass(frozen=True)
class Use:
    """Directories an interface always uses, whatever the request names."""

    roots: tuple[str, ...] = ()
    write: bool = False
    # The request names no other directory, so it can run without the view once checked.
    fixed: bool = False


# No directory is read or written.
NOTHING = Use()
# The operation checks the directories named by the request or by the stored record.
REQUESTED = Use()
MEMORIES = Use(("viking://~/memories",), fixed=True)
READ_PRIVACY = Use(("viking://~/privacy",), fixed=True)
WRITE_PRIVACY = Use(("viking://~/privacy",), write=True, fixed=True)
# A scan also reads the directory in the request, and writes it with fix.
SCAN_PRIVACY = Use(("viking://~/privacy",))
READ_SETTINGS = Use(("viking://~/settings",), fixed=True)
WRITE_SETTINGS = Use(("viking://~/settings",), write=True, fixed=True)
# Compile only needs every top-level directory in place. It then runs without the view.
READ_WORKSPACE = Use(("viking://",), fixed=True)
WRITE_WORKSPACE = Use(("viking://",), write=True, fixed=True)
# Sessions use sessions, memories, peers and skills together, then run without the view.
PERSONAL = Use(("viking://~",), write=True, fixed=True)
# A message can also name an image, which is checked on its own.
MESSAGES = Use(("viking://~",), write=True)
# Whole-account or whole-instance operations never run in a view.
NO_VIEW = None

_HTTP: tuple[tuple[Use | None, dict[str, str]], ...] = (
    (
        NOTHING,
        {
            "views": "create list_views get delete",
            "system": "system_status wait_processed",
            "observer": "observer_queue observer_vikingdb observer_models observer_lock"
            " observer_retrieval observer_filesystem observer_system",
            "openviking_assets": "resolve_assets preflight_asset",
            "openviking.server.oauth.router": "oauth_verify",
            "compile": "compile_capabilities",
            "skills": "validate_skill",
            "mcps": "validate_mcp",
            "resources": "temp_upload",
        },
    ),
    (
        REQUESTED,
        {
            "system": "check_consistency",
            "acl": "get_acl set_acl delete_acl grant_acl revoke_acl",
            "filesystem": "ls tree stat attrs attrs_set_tags mkdir rm cp mv",
            "content": "read abstract overview download write batch_write set_tags"
            " batch_set_tags reindex",
            "search": "find search grep glob",
            "resources": "copy_resource move_resource delete_resource add_resource add_skill",
            "skills": "list_skills find_skills get_skill_audit get_skill update_skill delete_skill",
            "mcps": "add_mcp mount_mcp_tool batch_mount_mcp_tools unmount_mcp_tool"
            " batch_unmount_mcp_tools list_mcp_mounts remove_mcp list_mcps find_mcp_tools"
            " invoke_mcp_tool mcp_status show_mcp sync_mcp",
            "watches": "list_or_get_watch get_watch patch_watch_by_id patch_watch_by_uri"
            " delete_watch_by_id delete_watch_by_uri trigger_watch_by_id trigger_watch_by_uri",
            "snapshot": "commit log versions restore show diff diff_paths",
            "pack": "export_ovpack import_ovpack download_ovpack download_ovpack_manifest"
            " download_ovpack_part",
            "tasks": "emit_task get_task cancel_task list_tasks",
            "webdav": "propfind get_or_head put delete mkcol move",
            # Each tool is checked by name when it is called.
            "openviking.server.mcp_endpoint": "_IdentityASGIMiddleware",
        },
    ),
    (
        MEMORIES,
        {
            "rules": "search_rules",
            "agent_evolution": "list_experience_trajectories get_experience_outcome_distribution",
        },
    ),
    (
        READ_PRIVACY,
        {
            "privacy_configs": "list_privacy_categories resolve_privacy_reference"
            " list_privacy_tree list_privacy_targets get_privacy_current list_privacy_fields"
            " get_privacy_field list_privacy_versions get_privacy_version",
        },
    ),
    (
        WRITE_PRIVACY,
        {
            "privacy_configs": "seal_privacy_texts delete_privacy_selector delete_privacy_field"
            " upsert_privacy_config patch_privacy_config delete_privacy_config"
            " activate_privacy_version",
        },
    ),
    (SCAN_PRIVACY, {"privacy_configs": "scan_privacy_configs"}),
    (READ_SETTINGS, {"user_settings": "get_add_locations"}),
    (WRITE_SETTINGS, {"user_settings": "patch_add_locations delete_add_locations"}),
    (
        READ_WORKSPACE,
        {
            "compile": "get_compile_config list_compile_configs list_compile_runs"
            " get_compile_run run_outputs get_submission",
        },
    ),
    (
        WRITE_WORKSPACE,
        {
            "compile": "create_compile_task create_compile update_compile_config"
            " compile_embeddings",
        },
    ),
    (
        PERSONAL,
        {
            "sessions": "create_session list_sessions session_history get_session"
            " update_session_config list_tool_results read_tool_result search_tool_result"
            " get_session_context get_session_archive delete_session retry_session_archive"
            " commit_session",
            "stats": "get_session_stats",
        },
    ),
    (MESSAGES, {"sessions": "add_message batch_add_messages"}),
    (
        NO_VIEW,
        {
            # A star is only allowed here, where a new endpoint stays rejected.
            "admin": "*",
            "bot_studio": "*",
            "console": "*",
            "debug": "*",
            "bot": "*",
            "pack": "backup_ovpack restore_ovpack backup_full_dump upload_full_restore"
            " restore_full_dump",
            "snapshot": "get_ignore set_ignore delete_ignore",
        },
    ),
)

_MCP: dict[Use | None, str] = {
    REQUESTED: "find_mcp_tools invoke_mcp_tool find search read download list tree write edit"
    " add_resource add_skill grep glob rm mv",
    PERSONAL: "remember session_history",
}

INTERFACES: dict[str, Use | None] = {
    f"{module}.{name}": use
    for use, modules in _HTTP
    for module, names in modules.items()
    for name in names.split()
} | {f"mcp.{name}": use for use, names in _MCP.items() for name in names.split()}


def endpoint_name(endpoint) -> str:
    module = getattr(endpoint, "__module__", "").removeprefix("openviking.server.routers.")
    return f"{module}.{getattr(endpoint, '__name__', type(endpoint).__name__)}"


def check_interface(ctx: RequestContext, name: str) -> None:
    """Reject an interface the selected view cannot serve, before it reads or writes."""
    if ctx.view is None:
        return
    use = INTERFACES.get(name, INTERFACES.get(name.rpartition(".")[0] + ".*", ...))
    if use is NO_VIEW:
        ctx.require_no_view()
    if use is ...:
        raise PermissionDeniedError(
            "This operation does not support views. Use a client without a selected view"
        )
    check = ctx.view.require_native if use.write else ctx.view.require_visible
    check(*(resolve_request_uri(root, ctx) for root in use.roots))
    if use.fixed:
        ctx.view = None
