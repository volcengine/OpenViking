"""Small, vendor-neutral adapters around committed business operations.

No document contents, prompts, API keys or Task auth fields enter these events.
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace

from openviking.observability.context import get_observability_context
from openviking.observability.events import build_event, get_event_bus, try_publish_event

from . import fact_context as _fact_context

# Preserve the existing import paths for these context helpers.
bind_embedding_purpose = _fact_context.bind_embedding_purpose
bind_memory_batch = _fact_context.bind_memory_batch
bind_memory_type = _fact_context.bind_memory_type
event_context = _fact_context.event_context

_deferred_file_changes: ContextVar[DeferredFileChanges | None] = ContextVar(
    "metric_deferred_file_changes", default=None
)
_copy_targets: ContextVar[set[str] | None] = ContextVar("metric_copy_targets", default=None)


def report_registry_change(event: str, account_id: str, user_id: str, change: str, **fields):
    """Report a committed space or membership change through the existing event bus."""
    from .runtime import is_reporting_enabled

    if is_reporting_enabled():
        try_publish_event(
            event,
            {"account_id": account_id, "user_id": user_id, "change_type": change, **fields},
        )


@dataclass
class DeferredFileChanges:
    events: list = field(default_factory=list)
    active: bool = True

    def publish(self, task):
        self.active = False
        for event in self.events:
            try:
                payload = dict(
                    event.payload,
                    task_id=task.task_id,
                    task_type=task.task_type,
                    mode=(getattr(task, "meta", None) or {}).get("mode"),
                )
                get_event_bus().publish(replace(event, payload=payload))
            except Exception:
                # Reporting must not change an already committed write.
                continue
        self.events.clear()


@contextmanager
def defer_file_changes():
    """Keep committed write facts until their existing root Task is created."""
    pending = DeferredFileChanges()
    token = _deferred_file_changes.set(pending)
    try:
        yield pending
    finally:
        pending.active = False
        pending.events.clear()
        _deferred_file_changes.reset(token)


@contextmanager
def observe_copy_targets():
    """Collect existing destinations from the copy's existing type checks."""
    from .runtime import is_reporting_enabled

    destinations = set() if is_reporting_enabled() else None
    token = _copy_targets.set(destinations)
    try:
        yield destinations
    finally:
        _copy_targets.reset(token)


def record_existing_copy_target(uri):
    destinations = _copy_targets.get()
    if destinations is not None:
        destinations.add(uri)


def report_copied_files(entries, destinations, ctx, *, copy_semantic_sidecars):
    if destinations is None:
        return
    from openviking.storage.abstract_overview import ABSTRACT_OVERVIEW_FILENAMES

    is_dir = bool(entries and entries[0].is_dir)
    for entry in entries:
        if entry.is_dir:
            continue
        leaf = entry.source_path.rsplit("/", 1)[-1]
        if is_dir and leaf in ABSTRACT_OVERVIEW_FILENAMES and entry.target_exists:
            continue
        if copy_semantic_sidecars or leaf not in ABSTRACT_OVERVIEW_FILENAMES:
            status = "modified" if entry.target_uri in destinations else "added"
            emit_file_change(entry.target_uri, ctx, status, operation="copy")


def report_indexed_descendant_moves(entries, root_uri, ctx):
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return
    for entry in entries:
        if entry.source_uri == root_uri:
            continue
        try:
            data = file_metadata(entry.target_uri, ctx, is_dir=entry.is_dir)
            if data is not None:
                try_publish_event(
                    "file_index_move", {**data, "old_uri": entry.source_uri, "operation": "move"}
                )
        except Exception:
            continue


def report_restored_files(written_paths, deleted_paths, to_uri, ctx, task=None):
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return
    for paths, status in ((written_paths, "modified"), (deleted_paths, "deleted")):
        for path in paths:
            try:
                uri = to_uri(path)
            except Exception:
                continue
            emit_file_change(uri, ctx, status, operation="snapshot_restore", task=task)


def report_initialized_directory_summary(message, ctx):
    """Report a preset summary after its existing vector write has succeeded."""
    try:
        source = message.dashboard_source_type
        if source not in {"create_collection", "workspace_init", "create_account", "register_user"}:
            return
        data = message.context_data
        suffix = {0: ".abstract.md", 1: ".overview.md"}.get(data.get("level"))
        uri = data.get("uri")
        if suffix and uri:
            uri = uri if uri.endswith("/" + suffix) else f"{uri.rstrip('/')}/{suffix}"
            emit_file_change(uri, ctx, "added", operation=source)
    except Exception:
        return


def begin_request_reporting():
    # A new HTTP root must not inherit a parent's mutable Task attribution map.
    get_observability_context().extra["metric_tasks"] = {}


def remember_request_task(task):
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return
    from openviking.service.task.work_index import get_task_context

    context = get_observability_context()
    if context.root is None or get_task_context() is not None:
        return
    tasks = context.extra.setdefault("metric_tasks", {})
    if len(tasks) < 100:
        tasks[task.task_id] = {
            "task_id": task.task_id,
            "task_type": task.task_type,
            "uri": getattr(task, "resource_id", None),
            "mode": task.meta.get("mode"),
            "created_at": int(task.created_at * 1000),
        }


def emit_terminal(task):
    if task is None or not task.is_terminal():
        return
    try_publish_event(
        "task_terminal",
        {
            "task_id": task.task_id,
            "task_type": task.task_type,
            "status": task.status.value,
            "account_id": task.account_id,
            "user_id": task.user_id,
            "mode": task.meta.get("mode"),
            "created_at": int(task.created_at * 1000),
            "updated_at": int(task.updated_at * 1000),
        },
    )


async def file_exists_before(fs, path):
    """An unknown pre-state is retained as unknown, never assumed to be a create."""
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return None
    from openviking.server.error_mapping import is_not_found_error

    try:
        await fs._async_agfs.stat(path)
        return True
    except Exception as error:
        return False if is_not_found_error(error) else None


def file_metadata(uri, ctx=None, *, is_dir=False):
    from openviking.core.namespace import classify_uri, resolve_uri
    from openviking.storage.internal_names import is_storage_internal_name

    classification = classify_uri(uri)
    parts = classification.parts
    if classification.scope not in {"user", "agent", "resources"}:
        return None
    leaf = parts[-1] if parts else ""
    sidecar = leaf in {".abstract.md", ".overview.md"}
    internal = (is_storage_internal_name(leaf) or leaf == ".relations.json") and not sidecar
    resolved = resolve_uri(uri)
    data = {
        "uri": resolved.uri,
        "is_dir": bool(is_dir),
        "scope": classification.scope,
        "owner_user_id": resolved.owner_user_id,
        "context_type": classification.context_type,
        "level": 0 if leaf == ".abstract.md" else 1 if leaf == ".overview.md" else 2,
        "output_role": "internal_metadata"
        if internal
        else "semantic_sidecar"
        if sidecar
        else "business_file",
    }
    if ctx is not None:
        data.update(account_id=ctx.account_id, user_id=ctx.user.user_id)
    if classification.context_type == "memory":
        data["memory_type"] = _fact_context.get_memory_type()
        if data["memory_type"] is None and not sidecar and not internal:
            # Manual ContentWrite reuses the registered memory schema, including
            # static single-file templates such as profile.md and identity.md.
            from openviking.session.memory.memory_type_registry import get_default_registry

            registry = get_default_registry()
            if "memories" in parts:
                index = parts.index("memories") + 1
                candidate = parts[index] if len(parts) > index else None
                schemas = registry.list_all()
                data["memory_type"] = next(
                    (
                        schema.memory_type
                        for schema in schemas
                        if candidate == schema.memory_type or candidate == schema.filename_template
                    ),
                    None,
                )
    if "peers" in parts:
        index = parts.index("peers") + 1
        data["peer_id"] = parts[index] if len(parts) > index else None
    if classification.context_type == "skill" and "skills" in parts:
        index = parts.index("skills") + 2
        if len(parts) >= index:
            data["skill_uri"] = "viking://" + "/".join(parts[:index])
    return data


def emit_file_change(
    uri, ctx, change_type, *, old_uri=None, is_dir=False, operation=None, task=None
):
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return
    try:
        data = file_metadata(uri, ctx, is_dir=is_dir)
        if data is None:
            return
        data.update(
            old_uri=old_uri,
            change_type=change_type,
            operation=operation,
            is_new_file=change_type == "added" if change_type else None,
        )
        if change_type == "added" and not is_dir and data["scope"] in {"resources", "agent"}:
            data["first_contributor_user_id"] = data.get("user_id")
        if task is not None:
            data.update(task_id=task.task_id, task_type=task.task_type)
        from openviking.service.task.work_index import get_task_context

        pending = _deferred_file_changes.get()

        def publish(name):
            if pending is not None and pending.active and get_task_context() is None:
                pending.events.append(build_event(name, data))
            else:
                try_publish_event(name, data)

        publish("file_mutation")
        if data.get("skill_uri") and (
            uri.endswith("/SKILL.md") or (is_dir and uri.rstrip("/") == data["skill_uri"])
        ):
            publish("skill_mutation")
    except Exception:
        # Observability must not change a committed storage operation's outcome.
        return


def emit_compile_outputs(task, changes, *, snapshot_id, committed_at):
    """Attribute committed snapshot differences, including writes by external Agents.

    Ordinary HTTP writes cannot inherit the remote Compile Task context. The
    existing Compile snapshot diff is authoritative; no file content is read.
    Stable IDs and commit time make finalization retries the same observation.
    """
    from .runtime import is_reporting_enabled

    if not is_reporting_enabled():
        return
    try:
        import hashlib
        import json

        if (
            task.task_type != "compile"
            or not snapshot_id
            or not committed_at
            or not task.task_id
            or not task.account_id
            or not task.user_id
        ):
            return
        target = task.meta["request"]["to"].rstrip("/") + "/"
        for change in changes:
            uri, kind = change["uri"], change["change_type"]
            if not uri.startswith(target) or kind not in {"added", "modified", "deleted"}:
                continue
            data = file_metadata(uri)
            if data is None or data["output_role"] != "business_file":
                continue
            identity = json.dumps(
                [task.account_id, task.user_id, task.task_id, snapshot_id, uri, kind],
                separators=(",", ":"),
            )
            data.update(
                event_id="evt_" + hashlib.sha256(identity.encode()).hexdigest(),
                account_id=task.account_id,
                user_id=task.user_id,
                task_id=task.task_id,
                task_type="compile",
                change_type=kind,
                operation="compile_commit",
                is_new_file=kind == "added",
                updated_at=int(committed_at),
            )
            try_publish_event("file_mutation", data)
    except Exception:
        # Reporting is optional and cannot interrupt output publication.
        return
