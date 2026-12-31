# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Tests for memory ExtractLoop orchestrator.
"""

import json
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from pydantic import BaseModel, Field

from openviking.message import Message, TextPart
from openviking.models.vlm.base import ToolCall, VLMResponse
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import (
    MemoryField,
    MemoryFile,
    MemoryOperationSkipCode,
    MemoryTypeSchema,
    ResolvedOperation,
    ResolvedOperations,
)
from openviking.session.memory.extract_loop import (
    ExtractLoop,
)
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.memory_type_registry import (
    MemoryTypeRegistry,
    builtin_memory_templates_dir,
)
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.merge_op import (
    FieldType,
    MergeOp,
    SearchReplaceBlock,
    StrPatch,
)
from openviking.session.memory.page_id_map import PageIdMap
from openviking.session.memory.schema_model_generator import SchemaModelGenerator
from openviking.session.memory.session_extract_context_provider import (
    SessionExtractContextProvider,
)
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier

_DM_ROOT = "viking://user/u1/memories/entities"
_DM_SOURCE = f"{_DM_ROOT}/legacy_tools"
_DM_TARGET = f"{_DM_ROOT}/tools"
_DM_UNRELATED = f"{_DM_ROOT}/travel"
_DM_SOURCE_CARD = f"{_DM_SOURCE}/probe.md"
_DM_TARGET_CARD = f"{_DM_TARGET}/probe.md"
_DM_ORDINARY_CARD = f"{_DM_ROOT}/products/flower.md"
_DM_CONVERSATION = "The Flower product was released in 2025."
_DM_PRELOADED = "The tool probe reads data."
_DM_COLLIDING = "The older probe records test samples."


class _DirectoryFS:
    def __init__(self):
        self.directories = {_DM_ROOT: {}, _DM_SOURCE: {}, _DM_TARGET: {}, _DM_UNRELATED: {}}
        self.directories[_DM_ROOT] = {
            uri.rsplit("/", 1)[-1]: True for uri in (_DM_SOURCE, _DM_TARGET, _DM_UNRELATED)
        }
        self.files = {}
        self.listed = []
        self.add_card(_DM_SOURCE_CARD, _DM_PRELOADED)

    def add_card(
        self, uri: str, content: str, *, memory_type: str = "entities", fields: dict | None = None
    ):
        parent, filename = uri.rsplit("/", 1)
        self.directories.setdefault(parent, {})[filename] = False
        self.files[uri] = MemoryFileUtils.write(
            MemoryFile(
                uri=uri,
                memory_type=memory_type,
                content=content,
                extra_fields=(
                    fields
                    if fields is not None
                    else {"category": parent.rsplit("/", 1)[-1], "name": filename[:-3]}
                ),
            )
        )

    async def ls(self, uri, **kwargs):
        del kwargs
        self.listed.append(uri)
        return [
            {"name": name, "uri": f"{uri}/{name}", "isDir": is_dir}
            for name, is_dir in self.directories[uri].items()
        ]

    async def stat_raw(self, uri, **kwargs):
        del kwargs
        if uri not in self.directories:
            raise NotFoundError(uri)
        return {"isDir": True}

    async def read_file(self, uri, **kwargs):
        del kwargs
        if uri not in self.files:
            raise NotFoundError(uri)
        return self.files[uri]

    def _get_vector_store(self):
        return None

    async def _ensure_access(self, *args, **kwargs):
        pass

    async def _ensure_file_changes_allowed(self, *args, **kwargs):
        pass


def _dm_plan(output_format: str, destination=None, *, ordinary: bool = True) -> str:
    if output_format == "python":
        calls = []
        if ordinary:
            calls.append(
                f'sdk.create_entities(category="products", name="flower", content="{_DM_CONVERSATION}")'
            )
        if destination:
            calls.append(f'sdk.merge_dirs(source_uri="{_DM_SOURCE}", target_uri="{destination}")')
        return "\n".join([*calls, "sdk.commit()"])
    plan = {}
    if ordinary:
        plan["entities"] = [
            {"page_id": 100, "category": "products", "name": "flower", "content": _DM_CONVERSATION}
        ]
    if destination:
        plan["directory_merges"] = [
            {"operation": "merge", "source_uri": _DM_SOURCE, "target_uri": destination}
        ]
    return json.dumps(plan)


def _dm_probe_plan(
    output_format: str, destination, content: str, *, ordinary=False, replace_source=False
) -> str:
    proposal = _dm_plan(output_format, destination, ordinary=ordinary)
    if output_format == "python":
        cmds = [proposal.removesuffix("sdk.commit()"), f"entities_2.content.update({content!r})"]
        if replace_source:
            cmds.append("entities_1.delete(replacement=entities_2)")
        return "\n".join([*cmds, "sdk.commit()"])
    payload = json.loads(proposal)
    payload.setdefault("entities", []).append(
        {"page_id": 2, "category": "tools", "name": "probe", "content": content}
    )
    if replace_source:
        payload["delete_ids"] = [{"delete_page_id": 1, "replacement_page_id": 2}]
    return json.dumps(payload)


def _dm_tool(name: str, *uris: str) -> VLMResponse:
    return VLMResponse(
        tool_calls=[ToolCall(f"{name}-{i}", name, {"uri": uri}) for i, uri in enumerate(uris)],
        finish_reason="tool_calls",
    )


def _dm_write_uris(operations: ResolvedOperations) -> set[str]:
    return {uri for op in operations.upsert_operations for uri in op.uris}


def _make_directory_extraction(
    monkeypatch,
    output_format="python",
    memory_types=("entities",),
    *,
    peer_id=None,
    user_id="u1",
    mock_search=True,
):
    config = SimpleNamespace(
        memory=SimpleNamespace(
            eager_prefetch=True,
            prefetch_search_topn=5,
            maintenance_review_tokens=2048,
            link_enabled=False,
            extraction_output_format=output_format,
        ),
        output_language_override=None,
    )
    for path in (
        "openviking.session.memory.extract_loop.get_openviking_config",
        "openviking.session.memory.session_extract_context_provider.get_openviking_config",
        "openviking_cli.utils.config.get_openviking_config",
    ):
        monkeypatch.setattr(path, lambda: config)
    fs = _DirectoryFS()

    async def physical_listing(_fs, uri, ctx):
        del _fs, ctx
        return fs.directories[uri]

    monkeypatch.setattr(
        "openviking.session.memory.extract_loop.memory_directory_entries", physical_listing
    )
    ctx = RequestContext(user=UserIdentifier("acc", user_id), role=Role.USER)
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_directory(str(builtin_memory_templates_dir()))
    provider = SessionExtractContextProvider(
        messages=[
            Message(
                id="m1",
                role="user",
                parts=[TextPart(_DM_CONVERSATION)],
                peer_id=peer_id,
                created_at="2026-03-01T04:05:06Z",
            )
        ],
        ctx=ctx,
        viking_fs=fs,
        memory_registry=registry,
        output_language_override="en",
    )
    handler = MemoryIsolationHandler(
        ctx,
        provider.get_extract_context(),
        allowed_memory_types=set(memory_types),
        allow_self=peer_id is None,
        allowed_peer_ids={peer_id} if peer_id else None,
    )
    provider._isolation_handler = handler
    if mock_search:
        provider.search_files = AsyncMock(return_value=[_DM_SOURCE_CARD])
    requests = []

    async def run(*responses, max_iterations=3):
        it = iter(responses)

        async def complete(*, messages, tools, **kwargs):
            del kwargs
            requests.append((list(messages), [tool["function"]["name"] for tool in tools]))
            return next(it)

        loop = ExtractLoop(
            vlm=SimpleNamespace(model="test-model", get_completion_async=complete),
            viking_fs=fs,
            context_provider=provider,
            ctx=ctx,
            isolation_handler=handler,
            max_iterations=max_iterations,
            max_output_tokens=2048,
        )
        return await loop.run()

    return SimpleNamespace(
        fs=fs,
        ctx=ctx,
        registry=registry,
        provider=provider,
        config=config,
        search_files=provider.search_files,
        requests=requests,
        run=run,
        plan=partial(_dm_plan, output_format),
        output_format=output_format,
    )


@pytest.mark.parametrize("fmt", ["python", "json"])
@pytest.mark.parametrize("peer_id", [None, "project"])
async def test_preferences_use_one_topic_file_in_the_active_scope(monkeypatch, fmt, peer_id):
    ex = _make_directory_extraction(
        monkeypatch, fmt, ("preferences",), peer_id=peer_id, mock_search=False
    )
    scope = "u1/peers/project" if peer_id else "u1"
    root = f"viking://user/{scope}/memories/preferences"
    legacy = []
    for owner in ("u1", "u2"):
        uri = f"{root}/{owner}/openviking_图表.md"
        legacy.append(uri)
        ex.fs.add_card(
            uri,
            f"Legacy facts about {owner}",
            memory_type="preferences",
            fields={"user": owner, "topic": "OpenViking 图表"},
        )
    hits = [{"uri": uri, "score": 1.0} for uri in legacy]
    search = AsyncMock(return_value=SimpleNamespace(to_dict=lambda: {"memories": hits}))
    monkeypatch.setattr("openviking.service.search.service.SearchService.search", search)
    schema = ex.registry.get("preferences")
    assert schema.identity_fields() == ("peer_id", "topic")
    if fmt == "python":
        plan = 'sdk.create_preferences(topic="OpenViking 图表", content="Use SVG")\nsdk.commit()'
    else:
        plan = json.dumps(
            {"preferences": [{"page_id": 100, "topic": "OpenViking 图表", "content": "Use SVG"}]}
        )
    operations, _ = await ex.run(plan)

    search.assert_awaited_once()
    [op] = operations.upsert_operations
    assert op.uris == [f"{root}/openviking_图表.md"]
    assert "user" not in op.memory_fields
    assert not operations.delete_file_contents
    assert not ex.provider.read_file_contents
    model_input = json.dumps(ex.requests[0][0], ensure_ascii=False)
    assert "Legacy facts" not in model_input
    assert all(uri not in model_input for uri in legacy)
    assert ex.fs.listed == []
    prompt = ex.requests[0][0][0]["content"]
    assert "Current user ID: u1" in prompt.splitlines()
    assert "### preferences directory rules" not in prompt
    assert "sdk.merge_dirs(" not in prompt


@pytest.mark.parametrize("fmt", ["python", "json"])
async def test_preference_user_id_is_request_scoped(monkeypatch, fmt):
    # Identical schemas share the prompt cache across users, even without any reads.
    for user_id in ("Alice", "Bob"):
        ex = _make_directory_extraction(monkeypatch, fmt, ("preferences",), user_id=user_id)
        ex.registry.get("preferences").description = "Account preferences."
        ex.search_files.return_value = []
        await ex.run("sdk.commit()" if fmt == "python" else "{}")
        prompt = ex.requests[0][0][0]["content"]
        assert "Omit other people's choices" in prompt
        assert [line for line in prompt.splitlines() if line.startswith("Current user ID:")] == [
            f"Current user ID: {user_id}"
        ]


@pytest.mark.parametrize("fmt", ["python", "json"])
async def test_session_read_cannot_bind_a_legacy_preference(monkeypatch, fmt):
    ex = _make_directory_extraction(monkeypatch, fmt, ("preferences",))
    ex.provider._eager_prefetch = False
    root = "viking://user/u1/memories/preferences"
    source = f"{root}/u2/editor.md"
    ex.fs.add_card(source, "Use Emacs", memory_type="preferences", fields={"user": "u2"})
    ex.search_files.return_value = [source]

    # An explicit tool call must not be able to bypass prefetch filtering.
    operations, _ = await ex.run(
        _dm_tool("read", "viking://~/memories/preferences/u2/editor.md"),
        "sdk.commit()" if fmt == "python" else "{}",
    )
    assert len(ex.requests) == 2
    assert "Use Emacs" not in json.dumps(ex.requests)
    assert source not in ex.provider.read_file_contents
    assert ex.provider.get_extract_context().page_id_map.resolve(1) is None
    assert not operations.delete_file_contents
    assert not operations.upsert_operations


@pytest.mark.parametrize("fmt", ["python", "json"])
async def test_session_cannot_create_over_a_manually_moved_owner_card(monkeypatch, fmt):
    ex = _make_directory_extraction(monkeypatch, fmt, ("preferences",))
    root = "viking://user/u1/memories/preferences"
    source, moved = f"{root}/tools.md", f"{root}/editor.md"
    ex.fs.add_card(source, "Use Vim", memory_type="preferences", fields={"topic": "tools"})
    ex.fs.add_card(
        moved, "Use Emacs", memory_type="preferences", fields={"user": "u2", "topic": "editor"}
    )
    ex.search_files.return_value = [source, moved]
    ex.config.memory.link_enabled = True
    if fmt == "python":
        plan = (
            'dest = sdk.create_preferences(topic="editor", content="Use Vim")\n'
            "preferences_1.link(dest)\n"
            "preferences_1.delete(replacement=dest)\nsdk.commit()"
        )
    else:
        plan = json.dumps(
            {
                "preferences": [{"page_id": 100, "topic": "editor", "content": "Use Vim"}],
                "delete_ids": [{"delete_page_id": 1, "replacement_page_id": 100}],
                "links": [{"f": 1, "t": 100, "link_type": "related_to"}],
            }
        )

    operations, _ = await ex.run(plan)
    assert "Use Emacs" not in json.dumps(ex.requests)
    assert moved not in ex.provider.read_file_contents
    assert not _dm_write_uris(operations)
    assert not operations.delete_file_contents
    assert not operations.delete_replacements
    assert not operations.resolved_links
    [op] = operations.upsert_operations
    assert op.resolution_skip.reason_code == MemoryOperationSkipCode.AMBIGUOUS_TARGET


@pytest.mark.parametrize("fmt", ["python", "json"])
@pytest.mark.parametrize("target", ["new", "existing", "write_failure"])
async def test_consolidation_can_merge_read_legacy_preference_into_topic(monkeypatch, fmt, target):
    ex = _make_directory_extraction(monkeypatch, fmt, ("preferences",))
    ex.provider.is_consolidation = True
    root = "viking://user/u1/memories/preferences"
    source, other, flat = f"{root}/u1/editor.md", f"{root}/u2/editor.md", f"{root}/editor.md"
    for uri, owner, body in [(source, "u1", "Use Vim"), (other, "u2", "Use Emacs")]:
        ex.fs.add_card(
            uri, body, memory_type="preferences", fields={"user": owner, "topic": "editor"}
        )
    ex.search_files.return_value = [source, other]

    # A missed destination triggers a second pass with the existing file bound.
    if target == "existing":
        ex.fs.add_card(flat, "Dark theme", memory_type="preferences", fields={"topic": "editor"})

    def plan(existing):
        content = "Use Vim with a dark theme" if existing else "Use Vim"
        if fmt == "python":
            update = (
                f'preferences_3.content.update("{content}")'
                if existing
                else f'canonical = sdk.create_preferences(topic="editor", content="{content}")'
            )
            replacement = "preferences_3" if existing else "canonical"
            return f"{update}\npreferences_1.delete(replacement={replacement})\nsdk.commit()"
        page_id = 3 if existing else 100
        return json.dumps(
            {
                "preferences": [{"page_id": page_id, "topic": "editor", "content": content}],
                "delete_ids": [{"delete_page_id": 1, "replacement_page_id": page_id}],
            }
        )

    operations, _ = await ex.run(plan(False), plan(True))
    assert len(ex.requests) == (2 if target == "existing" else 1)
    for messages, _ in ex.requests:
        assert "Current user ID: u1" in messages[0]["content"].splitlines()
    prompt = "\n".join(m.get("content") or "" for m in ex.requests[0][0])
    label = "legacy_owner" if fmt == "python" else "user"
    for owner in ("u1", "u2"):
        assert f'"{label}": "{owner}"' in prompt
    assert operations.delete_replacements == {source: flat}
    assert _dm_write_uris(operations) == {flat}

    updater = MemoryUpdater(registry=ex.registry)
    updater._viking_fs = ex.fs
    updater._vectorize_memories = AsyncMock()
    updater._sync_resource_refs_for_result = AsyncMock()
    updater._submit_directory_changes = AsyncMock()
    ex.fs.write_file = AsyncMock(
        side_effect=OSError("disk full") if target == "write_failure" else None
    )
    ex.fs.rm = AsyncMock()
    result = await updater.apply_operations(operations, ex.ctx)
    ex.fs.write_file.assert_awaited_once()
    if target == "write_failure":
        assert result.errors
        ex.fs.rm.assert_not_awaited()
        return
    assert not result.errors
    assert result.deleted_uris == [source]
    uri, raw = ex.fs.write_file.await_args.args
    assert uri == flat
    written = MemoryFileUtils.read(raw, uri=uri)
    assert written.plain_content().strip() == (
        "Use Vim with a dark theme" if target == "existing" else "Use Vim"
    )
    assert "user" not in written.extra_fields


class TestExtractLoopDirectoryMerge:
    """Contract tests for directory proposal, scoped inspection, and confirmation."""

    @pytest.mark.asyncio
    async def test_directory_merge_fast_path_and_scoped_inspection_confirmation(self, monkeypatch):
        # 1. Invalid/non-existent target stays on the single-call fast path with prefetched inventory.
        ex = _make_directory_extraction(monkeypatch, "python")
        ops, _ = await ex.run(ex.plan(f"{_DM_ROOT}/missing"))
        [(messages, tools)] = ex.requests
        prompt = json.dumps(messages)
        assert tools == [] and _dm_write_uris(ops) == {_DM_ORDINARY_CARD}
        assert _DM_CONVERSATION in prompt and _DM_PRELOADED in prompt
        assert "Prefetched Memory Directory Inventory" in prompt and "legacy_tools" in prompt
        assert ops.directory_merges == [] and ex.fs.listed == [_DM_ROOT]

        # 2. Python and JSON protocols both scope ls to candidate dirs, preserve first-pass
        # ordinary writes (merge-only confirmation & ignoring unrelated edits), and emit migration.
        for fmt in ("python", "json"):
            ex = _make_directory_extraction(monkeypatch, fmt)
            proposal = ex.plan(_DM_TARGET)
            confirmation = (
                ex.plan(_DM_TARGET, ordinary=False)
                if fmt == "python"
                else proposal.replace(_DM_CONVERSATION, "Discard this unrelated edit.")
            )
            ops, calls = await ex.run(
                proposal,
                _dm_tool("ls", _DM_SOURCE, _DM_TARGET, _DM_UNRELATED),
                confirmation,
                max_iterations=1,
            )
            assert [tools for _, tools in ex.requests] == [[], ["ls"], []]
            inspection = ex.requests[1][0]
            assert {"role": "assistant", "content": proposal} not in inspection
            assert any(
                "Selected Directory Operations" in m.get("content", "")
                and _DM_SOURCE in m["content"]
                for m in inspection
            )
            assert set(ex.fs.listed) == {_DM_ROOT, _DM_SOURCE, _DM_TARGET}
            assert (
                "error" in next(c for c in calls if c["params"]["uri"] == _DM_UNRELATED)["result"]
            )
            assert [(m.source_uri, m.target_uri) for m in ops.directory_merges] == [
                (_DM_SOURCE, _DM_TARGET)
            ]
            assert _dm_write_uris(ops) == {_DM_ORDINARY_CARD, _DM_TARGET_CARD}
            ordinary = next(op for op in ops.upsert_operations if _DM_ORDINARY_CARD in op.uris)
            assert ordinary.memory_fields["content"] == _DM_CONVERSATION
            migration = next(op for op in ops.upsert_operations if op.directory_migration)
            assert migration.old_memory_file_content.uri == _DM_SOURCE_CARD
            assert migration.memory_fields["category"] == "tools"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("fmt", ["python", "json"])
    async def test_custom_directory_policy_uses_declared_type_and_grouping_field(
        self, monkeypatch, tmp_path, fmt
    ):
        ex = _make_directory_extraction(monkeypatch, fmt, ("project_notes",))
        template = tmp_path / "project_notes.yaml"
        template.write_text(
            """memory_type: project_notes
directory: "viking://user/{{ user_space }}/memories/research_cards"
filename_template: "{{ collection|lower }}/{{ key|lower }}.md"
directory_maintenance:
  field: collection
  instructions: Merge equivalent project note collections.
fields:
  - {name: collection, type: string, merge_op: replace}
  - {name: key, type: string, merge_op: replace}
  - {name: content, type: string, merge_op: patch}
""",
            encoding="utf-8",
        )
        ex.registry.load_from_yaml(str(template))
        root = "viking://user/u1/memories/research_cards"
        source, target = f"{root}/manual", f"{root}/manuals"
        card = f"{source}/probe.md"
        ex.fs.directories.update({root: {"manual": True, "manuals": True}, target: {}})
        ex.fs.add_card(
            card,
            _DM_PRELOADED,
            memory_type="project_notes",
            fields={"collection": "manual", "key": "probe"},
        )
        ex.search_files.return_value = [card]
        if fmt == "python":
            proposal = f"sdk.merge_dirs(source_uri={source!r}, target_uri={target!r})\nsdk.commit()"
        else:
            proposal = json.dumps(
                {"directory_merges": [{"source_uri": source, "target_uri": target}]}
            )

        operations, _ = await ex.run(proposal, _dm_tool("ls", source, target), proposal)

        [merge] = operations.directory_merges
        assert merge.memory_type == "project_notes"
        [migration] = operations.upsert_operations
        assert migration.directory_migration
        assert migration.uris == [f"{target}/probe.md"]
        assert migration.memory_fields == {"collection": "manuals"}
        [(initial, _), (inspection, _), _] = ex.requests
        assert "Merge equivalent project note collections." in initial[0]["content"]
        assert "### entities directory rules" not in initial[0]["content"]
        assert "### preferences directory rules" not in initial[0]["content"]
        assert "Current user ID:" not in initial[0]["content"]
        inventory = next(
            message["content"].partition("\n")[2]
            for message in initial
            if message.get("content", "").startswith("## Prefetched Memory Directory Inventory")
        )
        assert json.loads(inventory)[root]["memory_type"] == "project_notes"
        assert any(
            "Selected Directory Operations" in message.get("content", "")
            and source in message["content"]
            for message in inspection
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("fmt", ["python", "json"])
    @pytest.mark.parametrize(
        ("operation", "destination", "allowed"),
        [("merge", "alice", True), ("merge", "alicia", False), ("rename", "renamed", False)],
    )
    async def test_custom_directory_uses_immutable_user(
        self, monkeypatch, tmp_path, fmt, operation, destination, allowed
    ):
        ex = _make_directory_extraction(monkeypatch, fmt, ("preferences",))
        template = tmp_path / "preferences.yaml"
        template.write_text(
            """memory_type: preferences
directory: "viking://user/{{ user_space }}/memories/preferences"
filename_template: "{{ user|lower }}/{{ topic|lower }}.md"
directory_maintenance:
  field: user
  instructions: Merge only case variants of the same user.
fields:
  - {name: user, type: string, merge_op: immutable}
  - {name: topic, type: string, merge_op: immutable}
  - {name: content, type: string, merge_op: patch}
""",
            encoding="utf-8",
        )
        ex.registry.load_from_yaml(str(template), replace=True)
        root = "viking://user/u1/memories/preferences"
        source, target = f"{root}/Alice", f"{root}/{destination}"
        card = f"{source}/food.md"
        ex.fs.directories.update(
            {
                root: {"Alice": True, "alice": True, "alicia": True},
                f"{root}/alice": {},
                f"{root}/alicia": {},
            }
        )
        ex.fs.add_card(
            card,
            _DM_PRELOADED,
            memory_type="preferences",
            fields={"user": "Alice", "topic": "food"},
        )
        ex.search_files.return_value = [card]
        if fmt == "python":
            method = "merge_dirs" if operation == "merge" else "rename_dir"
            proposal = f"sdk.{method}(source_uri={source!r}, target_uri={target!r})\nsdk.commit()"
        else:
            proposal = json.dumps(
                {
                    "directory_merges": [
                        {"operation": operation, "source_uri": source, "target_uri": target}
                    ]
                }
            )

        responses = (proposal, _dm_tool("ls", source, target), proposal) if allowed else (proposal,)
        operations, _ = await ex.run(*responses)

        prompt = ex.requests[0][0][0]["content"]
        if fmt == "python":
            assert "sdk.merge_dirs(" in prompt and "sdk.rename_dir(" not in prompt
        else:
            assert "Use `merge` as the operation." in prompt
        if allowed:
            [merge] = operations.directory_merges
            [migration] = operations.upsert_operations
            assert (merge.source_uri, merge.target_uri) == (source, target)
            assert migration.uris == [f"{target}/food.md"]
            assert migration.old_memory_file_content.extra_fields["user"] == "Alice"
            assert "user" not in migration.memory_fields
        else:
            assert len(ex.requests) == 1
            assert operations.directory_merges == [] and operations.upsert_operations == []

    @pytest.mark.asyncio
    async def test_directory_merge_collision_read_budget_revisions_and_case_only_guards(
        self, monkeypatch
    ):
        # 1. Separate ls turns still reserve a scoped read turn for unread collisions (max_iterations=1).
        ex = _make_directory_extraction(monkeypatch, "python")
        ex.fs.add_card(_DM_TARGET_CARD, _DM_COLLIDING)
        confirm = _dm_probe_plan(
            "python", _DM_TARGET, f"{_DM_COLLIDING}\n{_DM_PRELOADED}", replace_source=True
        )
        ops, calls = await ex.run(
            ex.plan(_DM_TARGET),
            _dm_tool("ls", _DM_SOURCE),
            _dm_tool("ls", _DM_TARGET),
            _dm_tool("read", _DM_TARGET_CARD, f"{_DM_UNRELATED}/route.md"),
            confirm,
            max_iterations=1,
        )
        assert [tools for _, tools in ex.requests] == [[], ["ls"], ["ls"], ["read"], []]
        reads = {c["params"]["uri"]: c["result"] for c in calls if c["tool_name"] == "read"}
        assert _DM_COLLIDING in reads[_DM_TARGET_CARD]["content"]
        assert "error" in reads[f"{_DM_UNRELATED}/route.md"]
        assert ops.delete_replacements == {_DM_SOURCE_CARD: _DM_TARGET_CARD}
        assert _dm_write_uris(ops) == {_DM_ORDINARY_CARD, _DM_TARGET_CARD}

        # 2. Collision confirmation revises or withdraws a first-pass edit on the target card.
        first_content = f"{_DM_COLLIDING}\nIt now also exports logs."
        merged_content = f"{first_content}\n{_DM_PRELOADED}"
        for confirmed in (True, False):
            ex = _make_directory_extraction(monkeypatch, "json")
            ex.fs.add_card(_DM_TARGET_CARD, _DM_COLLIDING)
            ex.search_files.return_value = [_DM_SOURCE_CARD, _DM_TARGET_CARD]
            proposal = _dm_probe_plan("json", _DM_TARGET, first_content, ordinary=True)
            final = _dm_probe_plan(
                "json", _DM_TARGET if confirmed else None, merged_content, replace_source=True
            )
            ops, _ = await ex.run(proposal, _dm_tool("ls", _DM_SOURCE, _DM_TARGET), final)
            inspection = ex.requests[-1][0]
            assert {"role": "assistant", "content": proposal} not in inspection
            assert "It now also exports logs." in json.dumps(inspection)
            [target_op] = [op for op in ops.upsert_operations if _DM_TARGET_CARD in op.uris]
            assert target_op.memory_fields["content"] == (
                merged_content if confirmed else first_content
            )
            assert ops.delete_replacements == (
                {_DM_SOURCE_CARD: _DM_TARGET_CARD} if confirmed else {}
            )
            assert bool(ops.directory_merges) is confirmed

        # 3. Confirmation replacement preserves a first-pass move of the source card.
        ex = _make_directory_extraction(monkeypatch, "python")
        ex.fs.add_card(_DM_TARGET_CARD, _DM_COLLIDING)
        ex.search_files.return_value = [_DM_SOURCE_CARD, _DM_TARGET_CARD]
        move_proposal = ex.plan(_DM_TARGET).replace(
            "sdk.commit()", "entities_1.update(category='products')\nsdk.commit()"
        )
        ops, _ = await ex.run(move_proposal, _dm_tool("ls", _DM_SOURCE, _DM_TARGET), confirm)
        assert _dm_write_uris(ops) == {_DM_ORDINARY_CARD, f"{_DM_ROOT}/products/probe.md"}
        assert ops.delete_replacements == {} and ops.delete_file_contents == []

        # 4. Case-only replacement carries observed target snapshot (excluded from model_dump),
        # and defers chained merge when first-pass extraction already deletes a source card.
        source_dir, source_card = f"{_DM_ROOT}/Tools", f"{_DM_ROOT}/Tools/probe.md"
        ex = _make_directory_extraction(monkeypatch, "json")
        ex.fs.directories[_DM_ROOT]["Tools"] = True
        ex.fs.add_card(source_card, _DM_PRELOADED)
        ex.fs.add_card(_DM_TARGET_CARD, f"{_DM_PRELOADED}\nIt also exports logs.")
        ex.search_files.return_value = [source_card, _DM_TARGET_CARD]
        proposal = {"directory_merges": [{"source_uri": source_dir, "target_uri": _DM_TARGET}]}
        final = {**proposal, "delete_ids": [{"delete_page_id": 1, "replacement_page_id": 2}]}
        ops, _ = await ex.run(
            json.dumps(proposal), _dm_tool("ls", source_dir, _DM_TARGET), json.dumps(final)
        )
        assert ops.upsert_operations == [] and ops.delete_replacements == {
            source_card: _DM_TARGET_CARD
        }
        [merge] = ops.directory_merges
        assert (
            merge._replacement_targets[source_card].content
            == f"{_DM_PRELOADED}\nIt also exports logs."
        )
        assert "_replacement_targets" not in merge.model_dump()

        chained_plan = {
            "directory_merges": [
                {"source_uri": source_dir, "target_uri": _DM_TARGET},
                {
                    "source_uri": _DM_TARGET,
                    "target_uri": f"{_DM_ROOT}/renamed_tools",
                    "operation": "rename",
                },
            ]
        }
        draft = {**chained_plan, "delete_ids": [{"delete_page_id": 1, "replacement_page_id": None}]}
        ops, _ = await ex.run(
            json.dumps(draft), _dm_tool("ls", source_dir, _DM_TARGET), json.dumps(chained_plan)
        )
        assert [f.uri for f in ops.delete_file_contents] == [source_card]
        assert ops.delete_replacements == {} and ops.directory_merges == []

    @pytest.mark.asyncio
    async def test_directory_merge_fallbacks_event_repair_and_refetch_candidate_stability(
        self, monkeypatch
    ):
        # 1. Incomplete listing and length truncation both fall back to first-pass writes.
        for listings, final in (
            (_dm_tool("ls", _DM_SOURCE), _dm_plan("python", _DM_TARGET)),
            (
                _dm_tool("ls", _DM_SOURCE, _DM_TARGET),
                VLMResponse(content="truncated", finish_reason="length"),
            ),
        ):
            ex = _make_directory_extraction(monkeypatch, "python")
            ops, _ = await ex.run(ex.plan(_DM_TARGET), listings, final)
            assert len(ex.requests) == 3 and ops.directory_merges == []
            assert _dm_write_uris(ops) == {_DM_ORDINARY_CARD}

        # 2. Completed event range repair proceeds to directory inspection and confirmation.
        ex = _make_directory_extraction(monkeypatch, "json", ("entities", "events"))
        draft = json.loads(ex.plan(_DM_TARGET))
        event = {
            "page_id": 101,
            "event_name": "release_confirmed",
            "goal": "release",
            "summary": _DM_CONVERSATION,
            "ranges": "0",
        }
        ops, _ = await ex.run(
            json.dumps({**draft, "events": [{**event, "ranges": "99"}]}),
            json.dumps({"events": [event]}),
            _dm_tool("ls", _DM_SOURCE, _DM_TARGET),
            json.dumps({**draft, "events": [event]}),
        )
        assert [tools for _, tools in ex.requests] == [[], [], ["ls"], []]
        assert "viking://user/u1/memories/events/2026/03/01/release_confirmed.md" in _dm_write_uris(
            ops
        )
        assert [(m.source_uri, m.target_uri) for m in ops.directory_merges] == [
            (_DM_SOURCE, _DM_TARGET)
        ]

        # 3. Ordinary refetch retains first-pass candidates and ignores late-introduced proposals.
        previous = "Previously saved product facts."
        revised_content = f"{previous} {_DM_CONVERSATION}"
        for initial_candidate in (False, True):
            ex = _make_directory_extraction(monkeypatch, "python")
            ex.fs.add_card(_DM_ORDINARY_CARD, previous)
            initial = ex.plan(_DM_TARGET if initial_candidate else None)
            revised = ex.plan(None if initial_candidate else _DM_TARGET).replace(
                _DM_CONVERSATION, revised_content
            )
            responses = [initial, revised]
            if initial_candidate:
                responses.extend(
                    [_dm_tool("ls", _DM_SOURCE, _DM_TARGET), ex.plan(_DM_TARGET, ordinary=False)]
                )
            ops, _ = await ex.run(*responses)
            ordinary = next(op for op in ops.upsert_operations if _DM_ORDINARY_CARD in op.uris)
            assert ordinary.memory_fields["content"] == revised_content
            refetch = ex.requests[1][0]
            assert (
                previous in json.dumps(refetch)
                and {"role": "assistant", "content": initial} not in refetch
            )
            assert not any(
                "## Selected Directory Operations" in m.get("content", "") for m in refetch
            )
            assert [tools for _, tools in ex.requests] == (
                [[], [], ["ls"], []] if initial_candidate else [[], []]
            )
            assert bool(ops.directory_merges) is initial_candidate
            assert ex.fs.listed == (
                [_DM_ROOT, _DM_SOURCE, _DM_TARGET] if initial_candidate else [_DM_ROOT]
            )


class TestExtractLoopFinalJsonRetry:
    @staticmethod
    def _invalid_peer_resolution_loop(target_uri=None):
        schema = MemoryTypeSchema(
            memory_type="preferences",
            description="Preferences",
            directory="viking://user/{{ user_space }}/memories",
            filename_template="preferences.md",
            fields=[],
        )
        context_provider = MagicMock()
        context_provider.get_memory_schemas.return_value = [schema]
        context_provider.read_file_contents = {}

        ctx = MagicMock()
        ctx.user.user_id = "user_a"
        extract_context = MagicMock()
        extract_context.messages = []
        extract_context.page_id_map.resolve.return_value = target_uri

        extract_loop = object.__new__(ExtractLoop)
        extract_loop.ctx = ctx
        extract_loop.context_provider = context_provider
        extract_loop._extract_context = extract_context
        extract_loop._isolation_handler = MemoryIsolationHandler(ctx, extract_context)
        return extract_loop

    @pytest.mark.asyncio
    async def test_unrenderable_uri_skips_only_bad_item_and_reports_it(self):
        class EventItem(BaseModel):
            event_name: str | None = None

        class Operations(BaseModel):
            events: list[EventItem]

        schema = MemoryTypeSchema(
            memory_type="events",
            operation_mode="add_only",
            directory="viking://user/{{ user_space }}/memories/events",
            filename_template="{{ event_name }}.md",
            fields=[],
        )
        loop = self._invalid_peer_resolution_loop()
        loop.context_provider.get_memory_schemas.return_value = [schema]
        loop._extract_context.page_id_map = PageIdMap()
        resolved, _ = await loop.resolve_operations(
            Operations(events=[EventItem(), EventItem(event_name="kickoff")])
        )

        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        result = await updater.apply_operations(operations=resolved, ctx=loop.ctx)

        assert result.written_uris == ["viking://user/user_a/memories/events/kickoff.md"]
        assert result.errors == []
        assert len(result.skipped_operations) == 1
        assert result.skipped_operations[0].reason_code == (
            MemoryOperationSkipCode.INVALID_URI_TEMPLATE_VARS
        )
        assert "event_name" in result.skipped_operations[0].reason

    @pytest.mark.asyncio
    async def test_existing_page_id_keeps_write_target_without_invalid_peer_metadata(self):
        class PreferenceItem(BaseModel):
            page_id: int
            peer_id: str

        class Operations(BaseModel):
            preferences: list[PreferenceItem]
            delete_ids: list = Field(default_factory=list)

        target_uri = "viking://user/user_a/memories/preferences.md"
        extract_loop = self._invalid_peer_resolution_loop(target_uri)

        resolved, _ = await extract_loop.resolve_operations(
            Operations(
                preferences=[
                    PreferenceItem(page_id=7, peer_id="web/visitor/alice"),
                ]
            )
        )

        operation = resolved.upsert_operations[0]
        assert operation.uris == [target_uri]
        assert operation.resolution_skip is None
        assert operation.memory_fields == {
            "memory_type": "preferences",
            "user_id": "user_a",
        }

    @pytest.mark.asyncio
    async def test_existing_page_id_recomputes_uri_for_mutable_identity_fields(self):
        class EntityItem(BaseModel):
            page_id: int
            category: str
            name: str

        class Operations(BaseModel):
            entities: list[EntityItem]
            delete_ids: list = Field(default_factory=list)

        source_uri = "viking://user/user_a/memories/entities/person/阿珍.md"
        target_uri = "viking://user/user_a/memories/entities/person/陈静娴.md"
        schema = MemoryTypeSchema(
            memory_type="entities",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ category|lower }}/{{ name|lower }}.md",
            fields=[
                MemoryField(
                    name="category",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="name",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
            ],
        )
        old_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="大学室友",
            extra_fields={"category": "person", "name": "阿珍"},
        )
        context_provider = MagicMock()
        context_provider.get_memory_schemas.return_value = [schema]
        context_provider.read_file_contents = {source_uri: old_file}
        ctx = MagicMock()
        ctx.user.user_id = "user_a"
        extract_context = MagicMock()
        extract_context.messages = []
        extract_context.page_id_map = PageIdMap()
        page_id = extract_context.page_id_map.get_page_id(source_uri)
        loop = object.__new__(ExtractLoop)
        loop.ctx = ctx
        loop.context_provider = context_provider
        loop._extract_context = extract_context
        loop._isolation_handler = MemoryIsolationHandler(ctx, extract_context)

        resolved, _ = await loop.resolve_operations(
            Operations(entities=[EntityItem(page_id=page_id, category="person", name="陈静娴")])
        )

        operation = resolved.upsert_operations[0]
        assert operation.uris == [target_uri]
        assert operation.old_memory_file_content is old_file

    @pytest.mark.asyncio
    async def test_existing_update_preserves_omitted_mutable_identity_fields(self):
        class EntityItem(BaseModel):
            page_id: int
            category: str | None = None
            name: str | None = None
            content: str | None = None

        class Operations(BaseModel):
            entities: list[EntityItem]
            delete_ids: list = Field(default_factory=list)

        source_uri = "viking://user/user_a/memories/entities/person/阿珍.md"
        schema = MemoryTypeSchema(
            memory_type="entities",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ category|lower }}/{{ name|lower }}.md",
            fields=[
                MemoryField(
                    name="category",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="name",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="content",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
            ],
        )
        old_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="大学室友",
            extra_fields={"category": "person", "name": "阿珍"},
        )
        context_provider = MagicMock()
        context_provider.get_memory_schemas.return_value = [schema]
        context_provider.read_file_contents = {source_uri: old_file}
        ctx = MagicMock()
        ctx.user.user_id = "user_a"
        extract_context = MagicMock()
        extract_context.messages = []
        extract_context.page_id_map = PageIdMap()
        page_id = extract_context.page_id_map.get_page_id(source_uri)
        loop = object.__new__(ExtractLoop)
        loop.ctx = ctx
        loop.context_provider = context_provider
        loop._extract_context = extract_context
        loop._isolation_handler = MemoryIsolationHandler(ctx, extract_context)

        resolved, _ = await loop.resolve_operations(
            Operations(entities=[EntityItem(page_id=page_id, content="精简后的正文")])
        )

        operation = resolved.upsert_operations[0]
        assert operation.uris == [source_uri]
        assert operation.memory_fields["category"] == "person"
        assert operation.memory_fields["name"] == "阿珍"

    @pytest.mark.asyncio
    async def test_existing_update_keeps_legacy_case_uri_when_only_content_changes(self):
        class PreferenceItem(BaseModel):
            page_id: int
            user: str | None = None
            topic: str | None = None
            content: str | None = None

        class Operations(BaseModel):
            preferences: list[PreferenceItem]
            delete_ids: list = Field(default_factory=list)

        source_uri = "viking://user/user_a/memories/preferences/Alice/food.md"
        schema = MemoryTypeSchema(
            memory_type="preferences",
            directory="viking://user/{{ user_space }}/memories/preferences",
            filename_template="{{ user|lower }}/{{ topic|lower }}.md",
            fields=[
                MemoryField(
                    name="user",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.IMMUTABLE,
                ),
                MemoryField(
                    name="topic",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.IMMUTABLE,
                ),
                MemoryField(
                    name="content",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
            ],
        )
        old_file = MemoryFile(
            uri=source_uri,
            memory_type="preferences",
            content="- 喜欢辣的",
            extra_fields={"user": "Alice", "topic": "food"},
        )
        context_provider = MagicMock()
        context_provider.get_memory_schemas.return_value = [schema]
        context_provider.read_file_contents = {source_uri: old_file}
        ctx = MagicMock()
        ctx.user.user_id = "user_a"
        extract_context = MagicMock()
        extract_context.messages = []
        extract_context.page_id_map = PageIdMap()
        page_id = extract_context.page_id_map.get_page_id(source_uri)
        loop = object.__new__(ExtractLoop)
        loop.ctx = ctx
        loop.context_provider = context_provider
        loop._extract_context = extract_context
        loop._isolation_handler = MemoryIsolationHandler(ctx, extract_context)

        resolved, _ = await loop.resolve_operations(
            Operations(preferences=[PreferenceItem(page_id=page_id, content="- 微辣")])
        )

        operation = resolved.upsert_operations[0]
        assert operation.uris == [source_uri]
        assert operation.old_memory_file_content is old_file
        assert not MemoryUpdater._is_uri_migration(operation)

    @pytest.mark.asyncio
    async def test_rename_conflict_refetches_target_then_requires_explicit_merge(self):
        source_uri = "viking://user/user_a/memories/entities/person/阿珍.md"
        target_uri = "viking://user/user_a/memories/entities/person/陈静娴.md"
        source_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="大学室友",
            extra_fields={"category": "person", "name": "阿珍"},
        )
        target_file = MemoryFile(
            uri=target_uri,
            memory_type="entities",
            content="上海 UI 设计师",
            extra_fields={"category": "person", "name": "陈静娴"},
        )
        schema = MemoryTypeSchema(
            memory_type="entities",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ category|lower }}/{{ name|lower }}.md",
            fields=[
                MemoryField(
                    name="category",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="name",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="content",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.PATCH,
                ),
            ],
        )
        extract_context = SimpleNamespace(messages=[], page_id_map=PageIdMap())

        class FakeContextProvider:
            def __init__(self):
                self.read_file_contents = {source_uri: source_file}
                self.read_uris = []

            def get_memory_schemas(self, ctx):
                del ctx
                return [schema]

            def get_tools(self):
                return []

            def get_extract_context(self):
                return extract_context

            def get_output_language(self):
                return "zh-CN"

            def instruction(self):
                return "Merge aliases without losing facts."

            async def prefetch(self):
                return []

            async def execute_tool(self, tool_call):
                uri = tool_call.arguments["uri"]
                self.read_uris.append(uri)
                assert uri == target_uri
                self.read_file_contents[uri] = target_file
                return {
                    **target_file.to_metadata(),
                    "page_id": extract_context.page_id_map.get_page_id(uri),
                }

        class FakeVLM:
            model = "test-model"

            def __init__(self):
                self.responses = iter(
                    [
                        "entities_1.update(name='陈静娴')\nsdk.commit()",
                        (
                            "entities_2.content.update('大学室友；上海 UI 设计师')\n"
                            "entities_1.delete(replacement=entities_2)\n"
                            "sdk.commit()"
                        ),
                    ]
                )

            async def get_completion_async(self, **kwargs):
                del kwargs
                return next(self.responses)

        provider = FakeContextProvider()
        ctx = MagicMock()
        ctx.user.user_id = "user_a"
        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="python"),
            vlm=SimpleNamespace(max_tokens=None),
        )
        loop = ExtractLoop(
            vlm=FakeVLM(),
            viking_fs=MagicMock(),
            ctx=ctx,
            context_provider=provider,
            isolation_handler=MemoryIsolationHandler(ctx, extract_context),
            max_iterations=2,
        )

        with (
            patch(
                "openviking.session.memory.extract_loop.get_openviking_config",
                return_value=config,
            ),
            patch(
                "openviking_cli.utils.config.get_openviking_config",
                return_value=config,
            ),
        ):
            operations, _ = await loop.run()

        assert provider.read_uris == [target_uri]
        assert [operation.uris for operation in operations.upsert_operations] == [[target_uri]]
        assert [file.uri for file in operations.delete_file_contents] == [source_uri]
        assert operations.delete_replacements == {source_uri: target_uri}

    @pytest.mark.asyncio
    async def test_invalid_peer_hint_preserves_legacy_self_write_fallback(self):
        class PreferenceItem(BaseModel):
            page_id: int
            peer_id: str

        class Operations(BaseModel):
            preferences: list[PreferenceItem]
            delete_ids: list = Field(default_factory=list)

        extract_loop = self._invalid_peer_resolution_loop()

        resolved, _ = await extract_loop.resolve_operations(
            Operations(
                preferences=[
                    PreferenceItem(page_id=101, peer_id="web/visitor/alice"),
                ]
            )
        )

        operation = resolved.upsert_operations[0]
        assert operation.uris == ["viking://user/user_a/memories/preferences.md"]
        assert operation.resolution_skip is None
        assert operation.memory_fields == {
            "memory_type": "preferences",
            "user_id": "user_a",
        }

    @pytest.fixture
    def preferences_context(self):
        """Provide a fresh preferences schema and empty file context for JSON extraction."""

        class FakeContextProvider:
            read_file_contents = {}

            def get_memory_schemas(self, ctx):
                return [
                    MemoryTypeSchema(
                        memory_type="preferences",
                        description="Preferences",
                        directory="viking://user/{user_space}/memories/preferences",
                        filename_template="{topic}.md",
                        fields=[],
                    )
                ]

            def get_tools(self):
                return []

            def get_extract_context(self):
                return MagicMock()

            def get_output_language(self):
                return "en"

            def instruction(self):
                return "Extract memory operations."

            async def prefetch(self):
                return []

        return FakeContextProvider()

    @pytest.mark.asyncio
    async def test_structured_parser_preserves_delete_ids(self, preferences_context):
        vlm = MagicMock()
        vlm.model = "test-model"
        vlm.get_completion_async = AsyncMock(
            return_value='{"delete_ids": [{"delete_page_id": 7, "replacement_page_id": 11}]}'
        )
        # decision_reasoning response retained for when the schema field is re-enabled:
        # return_value=(
        #     '{"delete_ids": [{"delete_page_id": 7, "replacement_page_id": 11}], '
        #     '"decision_reasoning": [{"page_id": 7, "remove": [], '
        #     '"has_unaffected_facts": false, "action": "DELETE"}]}'
        # )
        extract_loop = ExtractLoop(
            vlm=vlm,
            viking_fs=MagicMock(),
            context_provider=preferences_context,
            max_iterations=1,
        )
        resolved = ResolvedOperations(
            upsert_operations=[],
            delete_file_contents=[],
            errors=[],
        )
        extract_loop.resolve_operations = AsyncMock(return_value=(resolved, []))
        extract_loop._check_unread_existing_files = AsyncMock(return_value={})
        extract_loop._validate_patch_operations = AsyncMock(return_value=[])
        extract_loop.finalize_operations = AsyncMock()
        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="json")
        )

        with patch(
            "openviking.session.memory.extract_loop.get_openviking_config",
            return_value=config,
        ):
            await extract_loop.run()

        parsed_operations = extract_loop.resolve_operations.await_args.args[0]
        assert len(parsed_operations.delete_ids) == 1
        assert parsed_operations.delete_ids[0].delete_page_id == 7
        assert parsed_operations.delete_ids[0].replacement_page_id == 11
        # assert parsed_operations.decision_reasoning[0].action == "DELETE"
        # assert parsed_operations.decision_reasoning[0].remove == []

    def test_add_only_contract_does_not_allow_delete_ids(self):
        schema = MemoryTypeSchema(
            memory_type="trajectories",
            description="Trajectories",
            directory="viking://agent/{agent_space}/memories/trajectories",
            filename_template="{task}.md",
            fields=[],
            operation_mode="add_only",
        )
        generator = SchemaModelGenerator([schema], template_context={"language": "en"})

        operations_model = generator.create_structured_operations_model()
        fields = operations_model.model_fields
        assert "decision_reasoning" not in fields
        assert "delete_ids" not in fields

        # decision_reasoning schema tests retained for when the field is re-enabled:
        # assert next(iter(fields)) == "decision_reasoning"
        # description = fields["decision_reasoning"].description
        # assert "one decision for every related read page" in description
        # decisions = operations_model.model_validate(
        #     {
        #         "decision_reasoning": [
        #             {
        #                 "page_id": 7,
        #                 "remove": ["- affected fact"],
        #                 "has_unaffected_facts": True,
        #                 "action": "UPDATE",
        #             }
        #         ]
        #     }
        # ).decision_reasoning
        # assert decisions[0].has_unaffected_facts is True
        # assert operations_model.model_validate({}).decision_reasoning == []
        # with pytest.raises(ValueError):
        #     operations_model.model_validate(
        #         {
        #             "decision_reasoning": [
        #                 {
        #                     "page_id": 7,
        #                     "remove": [],
        #                     "has_unaffected_facts": True,
        #                     "action": "REMOVE",
        #                 }
        #             ]
        #         }
        #     )
        # merge_fields = (
        #     SchemaModelGenerator([schema], include_decision_reasoning=False)
        #     .create_structured_operations_model()
        #     .model_fields
        # )
        # assert "decision_reasoning" not in merge_fields

    @pytest.mark.asyncio
    async def test_patch_validation_uses_plain_and_sequential_content(self):
        target_uri = "viking://user/default/memories/profile.md"
        old_file = MemoryFile(
            uri=target_uri,
            content="# A\n- [Shared](./shared.md)\n\n# B\n- Shared",
        )
        operation = ResolvedOperation(
            old_memory_file_content=old_file,
            memory_type="profile",
            uris=[target_uri],
            memory_fields={
                "content": StrPatch(
                    blocks=[
                        SearchReplaceBlock(
                            search="# A\n- Shared",
                            replace="# A\n- A-only",
                        ),
                        SearchReplaceBlock(search="- Shared", replace="- B-only"),
                        SearchReplaceBlock(search="- Missing", replace="- Added"),
                    ]
                )
            },
        )
        extract_loop = object.__new__(ExtractLoop)
        extract_loop.context_provider = MagicMock(read_file_contents={target_uri: old_file})

        errors = await extract_loop._validate_patch_operations(
            ResolvedOperations(
                upsert_operations=[operation],
                delete_file_contents=[],
                errors=[],
            )
        )

        assert errors == [
            {
                "uri": target_uri,
                "page_id": None,
                "field": "content",
                "block_index": 3,
                "search": "- Missing",
                "reason": "not_found",
                "match_count": 0,
                "found_in_other_uris": [],
            }
        ]

    @pytest.mark.asyncio
    async def test_final_unparseable_response_skips_extraction(self, preferences_context):
        class FakeVLM:
            model = "test-model"

            def __init__(self):
                self.seen_messages = []

            async def get_completion_async(self, **kwargs):
                self.seen_messages.append(list(kwargs["messages"]))
                return "this is not json"

        vlm = FakeVLM()
        extract_loop = ExtractLoop(
            vlm=vlm,
            viking_fs=MagicMock(),
            context_provider=preferences_context,
            max_iterations=1,
        )
        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="json")
        )

        with patch(
            "openviking.session.memory.extract_loop.get_openviking_config",
            return_value=config,
        ):
            operations, _ = await extract_loop.run()
        assert operations is None and len(vlm.seen_messages) == 2

        final_prompts = [
            message["content"]
            for messages in vlm.seen_messages
            for message in messages
            if message.get("role") == "user"
            and "maximum number of tool call iterations" in message.get("content", "")
        ]
        assert final_prompts
        assert '"delete_ids": []' in final_prompts[-1]
        assert '"preferences": []' in final_prompts[-1]

        system_prompts = [
            message["content"]
            for messages in vlm.seen_messages
            for message in messages
            if message.get("role") == "system"
        ]
        assert system_prompts
        initial_system_prompt = system_prompts[0]
        assert "Current user ID:" not in initial_system_prompt
        assert "`delete_ids` deletes the whole item" in initial_system_prompt
        assert "only if every substantive fact is in scope" in initial_system_prompt
        assert "rewrite the complete affected field" in initial_system_prompt
        assert "DELETE blocks" not in initial_system_prompt
        assert "never infer scope from the file name/topic" in initial_system_prompt

    @pytest.mark.asyncio
    async def test_python_protocol_retries_then_raises_on_empty_response(self):
        class FakeVLM:
            model = "test-model"

            def __init__(self):
                self.seen_messages = []

            async def get_completion_async(self, **kwargs):
                self.seen_messages.append(list(kwargs["messages"]))
                return ""

        class FakeContextProvider:
            read_file_contents = {}

            def get_memory_schemas(self, ctx):
                return [
                    MemoryTypeSchema(
                        memory_type="preferences",
                        description="Preferences",
                        directory="viking://user/{user_space}/memories/preferences",
                        filename_template="{topic}.md",
                        fields=[],
                    )
                ]

            def get_tools(self):
                return []

            def get_extract_context(self):
                return SimpleNamespace(page_id_map=PageIdMap())

            def get_output_language(self):
                return "en"

            def instruction(self):
                return "Extract memory operations and output ONLY a JSON object (no extra text before or after)."

            async def prefetch(self):
                return []

        vlm = FakeVLM()
        extract_loop = ExtractLoop(
            vlm=vlm,
            viking_fs=MagicMock(),
            context_provider=FakeContextProvider(),
            max_iterations=1,
        )
        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="python")
        )

        with (
            patch(
                "openviking.session.memory.extract_loop.get_openviking_config",
                return_value=config,
            ),
            patch(
                "openviking_cli.utils.config.get_openviking_config",
                return_value=config,
            ),
            patch("openviking.session.memory.extract_loop.tracer.error"),
            patch("openviking.session.memory.extract_loop.logger.warning") as logger_warning,
        ):
            extract_loop._check_unread_existing_files = AsyncMock(return_value={})
            extract_loop._validate_patch_operations = AsyncMock(return_value=[])
            extract_loop.finalize_operations = AsyncMock()

            with pytest.raises(RuntimeError, match="failure_kind=empty_response"):
                await extract_loop.run()

        extract_loop.finalize_operations.assert_not_awaited()

        assert len(vlm.seen_messages) == 2
        system_prompt = vlm.seen_messages[0][0]["content"]
        assert "restricted Python memory SDK" in system_prompt
        assert "output ONLY a JSON object" not in system_prompt
        assert any(
            "not a valid restricted Python memory SDK program" in message.get("content", "")
            for message in vlm.seen_messages[-1]
        )
        assert logger_warning.call_count == 0

    @pytest.mark.asyncio
    async def test_python_protocol_parse_retry_success_does_not_log_error(self):
        class FakeVLM:
            model = "test-model"

            def __init__(self):
                self.responses = iter(
                    ["sdk.create_profile(content='Engineer')\nsdk.commit()", "sdk.commit()"]
                )

            async def get_completion_async(self, **kwargs):
                del kwargs
                return next(self.responses)

        class FakeContextProvider:
            read_file_contents = {}

            def get_memory_schemas(self, ctx):
                del ctx
                return [
                    MemoryTypeSchema(
                        memory_type="profile",
                        description="Profile",
                        directory="viking://user/{user_space}/memories",
                        filename_template="profile.md",
                        fields=[],
                    )
                ]

            def get_tools(self):
                return []

            def get_extract_context(self):
                return SimpleNamespace(page_id_map=PageIdMap())

            def get_output_language(self):
                return "en"

            def instruction(self):
                return "Extract memory operations."

            async def prefetch(self):
                return []

        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="python")
        )
        extract_loop = ExtractLoop(
            vlm=FakeVLM(),
            viking_fs=MagicMock(),
            context_provider=FakeContextProvider(),
            max_iterations=1,
        )
        empty_operations = ResolvedOperations(
            upsert_operations=[], delete_file_contents=[], errors=[]
        )
        extract_loop.resolve_operations = AsyncMock(return_value=(empty_operations, []))
        extract_loop._check_unread_existing_files = AsyncMock(return_value={})

        with (
            patch(
                "openviking.session.memory.extract_loop.get_openviking_config",
                return_value=config,
            ),
            patch(
                "openviking_cli.utils.config.get_openviking_config",
                return_value=config,
            ),
            patch("openviking.session.memory.extract_loop.tracer.error") as tracer_error,
            patch("openviking.session.memory.extract_loop.logger.warning") as logger_warning,
        ):
            operations, _ = await extract_loop.run()

        assert operations is empty_operations
        assert tracer_error.call_count == 0
        assert logger_warning.call_count == 0

    @pytest.mark.asyncio
    async def test_python_protocol_resets_format_retry_after_refetch(self):
        class FakeVLM:
            model = "test-model"

            def __init__(self):
                self.responses = iter(
                    [
                        "sdk.create_profile(content='invalid')\nsdk.commit()",
                        "sdk.commit()",
                        "# Caroline\n- Transgender woman (as of 2023-06-09)",
                        "sdk.commit()",
                    ]
                )
                self.call_count = 0

            async def get_completion_async(self, **kwargs):
                del kwargs
                self.call_count += 1
                return next(self.responses)

        class FakeContextProvider:
            read_file_contents = {}

            def get_memory_schemas(self, ctx):
                del ctx
                return [
                    MemoryTypeSchema(
                        memory_type="profile",
                        description="Profile",
                        directory="viking://user/{user_space}/memories",
                        filename_template="profile.md",
                        fields=[],
                    )
                ]

            def get_tools(self):
                return []

            def get_extract_context(self):
                return SimpleNamespace(page_id_map=PageIdMap())

            def get_output_language(self):
                return "en"

            def instruction(self):
                return "Extract memory operations."

            async def prefetch(self):
                return []

        config = SimpleNamespace(
            memory=SimpleNamespace(link_enabled=False, extraction_output_format="python")
        )
        vlm = FakeVLM()
        extract_loop = ExtractLoop(
            vlm=vlm,
            viking_fs=MagicMock(),
            context_provider=FakeContextProvider(),
            max_iterations=2,
        )
        empty_operations = ResolvedOperations(
            upsert_operations=[], delete_file_contents=[], errors=[]
        )
        extract_loop.resolve_operations = AsyncMock(return_value=(empty_operations, []))
        extract_loop._check_unread_existing_files = AsyncMock(
            side_effect=[{"viking://user/default/memories/profile.md": {}}, {}]
        )
        extract_loop._add_refetch_results_to_messages = AsyncMock()

        with (
            patch(
                "openviking.session.memory.extract_loop.get_openviking_config",
                return_value=config,
            ),
            patch(
                "openviking_cli.utils.config.get_openviking_config",
                return_value=config,
            ),
            patch("openviking.session.memory.extract_loop.tracer.error") as tracer_error,
            patch("openviking.session.memory.extract_loop.logger.warning") as logger_warning,
        ):
            operations, _ = await extract_loop.run()

        assert operations is empty_operations
        assert vlm.call_count == 4
        assert extract_loop._add_refetch_results_to_messages.await_count == 1
        assert tracer_error.call_count == 0
        assert logger_warning.call_count == 0
