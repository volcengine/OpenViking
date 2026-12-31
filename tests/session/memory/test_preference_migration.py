# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the preference recipe with the real card serializer and writer."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.compile.memory_migrations import v0001_preferences as recipe
from openviking.session.memory.dataclass import MemoryFile, ResolvedOperations
from openviking.session.memory.memory_type_registry import (
    MemoryTypeRegistry,
    builtin_memory_templates_dir,
)
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.session.user_id import UserIdentifier

pytestmark = pytest.mark.asyncio


class _Cards(dict):
    def add(self, uri, body, *, owner=None, topic="editor", links=(), backlinks=()):
        fields = {"topic": topic}
        if owner:
            fields["user"] = owner
        self[uri] = MemoryFileUtils.write(
            MemoryFile(
                uri=uri,
                memory_type="preferences",
                extra_fields=fields,
                content=body,
                links=list(links),
                backlinks=list(backlinks),
            )
        )

    async def ls(self, uri, *, node_limit, offset, **kwargs):
        entries = {}
        for path in self:
            if path.startswith(uri + "/"):
                first, sep, _ = path.removeprefix(uri + "/").partition("/")
                entries[first] = {"uri": f"{uri}/{first}", "isDir": bool(sep)}
        return list(entries.values())[offset : offset + node_limit]

    async def read_file(self, uri, **kwargs):
        if uri not in self:
            raise FileNotFoundError(uri)
        return self[uri]

    async def write_file(self, uri, content, **kwargs):
        self[uri] = content

    async def rm(self, uri, **kwargs):
        del self[uri]


@pytest.fixture
def case():
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_directory(str(builtin_memory_templates_dir()))
    return SimpleNamespace(
        registry=registry,
        run=SimpleNamespace(
            before={},
            after={},
            review=[],
            operations=ResolvedOperations(upsert_operations=[], delete_file_contents=[], errors=[]),
        ),
        ctx=RequestContext(user=UserIdentifier("acc", "lin"), role=Role.USER),
        target="viking://user/lin/memories/preferences",
        schema=registry.get("preferences"),
        fs=_Cards(),
        vlm=SimpleNamespace(get_completion_async=AsyncMock()),
    )


async def _plan(case, *answers):
    case.vlm.get_completion_async.return_value = json.dumps(
        [
            {"id": i, "owner": owner, "subject": subject}
            for i, (owner, subject) in enumerate(answers)
        ]
    )
    await recipe.plan(
        case.run, fs=case.fs, target=case.target, ctx=case.ctx, schema=case.schema, vlm=case.vlm
    )


@pytest.mark.parametrize("existing", [True, False])
@pytest.mark.parametrize("peer", [True, False])
async def test_same_topic_uses_one_destination_and_inherits_only_own_links(case, peer, existing):
    if peer:
        case.target = "viking://user/lin/peers/project/memories/preferences"
    root, fs = case.target, case.fs
    mine, other = f"{root}/lin/editor.md", f"{root}/tao/editor.md"
    dest, ref = f"{root}/editor.md", f"{root}/workflow.md"
    links = [{"from_uri": uri, "to_uri": ref, "link_type": "related_to"} for uri in (mine, other)]
    fs.add(mine, "- Use Vim", owner="lin", links=links[:1])
    fs.add(other, "- Tao prefers Emacs", owner="tao", links=links[1:])
    fs.add(ref, "- Prefer reviews", topic="workflow", backlinks=links)
    if existing:
        fs.add(dest, "- Use Vim only for scripting")
    expected = "- Use Vim only for scripting\n- Use Vim" if existing else "- Use Vim"

    await _plan(case, ("current", ""), ("other", "Tao"))
    messages = case.vlm.get_completion_async.await_args.kwargs["messages"]
    payload = json.loads(messages[-1]["content"])
    assert payload["current_user_id"] == "lin"
    assert [card["owner"] for card in payload["cards"]] == ["lin", "tao"]
    assert case.run.before == {mine: fs[mine], other: fs[other], dest: fs.get(dest)}
    assert case.run.after == {mine: None, other: None, dest: expected}
    assert not case.run.review
    operations = case.run.operations
    assert operations.delete_replacements == {mine: dest}
    [write] = operations.upsert_operations
    assert write.uris == [dest]
    assert write.memory_fields == {"topic": "editor", "content": expected}

    updater = MemoryUpdater(registry=case.registry)
    updater._viking_fs = fs
    updater._vectorize_memories = AsyncMock()
    updater._sync_resource_refs_for_result = AsyncMock()
    updater._submit_directory_changes = AsyncMock()
    applied = await updater.apply_operations(operations, case.ctx)
    assert not applied.errors
    assert set(fs) == {dest, ref}
    result = MemoryFileUtils.read(fs[dest], uri=dest)
    assert result.plain_content().strip() == expected
    assert "user" not in result.extra_fields
    [link] = result.links
    assert link["from_uri"] == dest and link["to_uri"] == ref
    [backlink] = MemoryFileUtils.read(fs[ref], uri=ref).backlinks
    assert backlink["from_uri"] == dest and backlink["to_uri"] == ref


@pytest.mark.parametrize(
    ("owner", "text", "decision", "subject"),
    [
        ("lin", "- Bob prefers Emacs.", "uncertain", ""),
        ("lin", "- Bob prefers Emacs.", "other", "Bob"),
        ("tao", "- Tao prefers Emacs. lin uses Vim.", "other", "Tao"),
        ("guest", "- Prefers Sublime Text.", "other", "guest"),
        ("guest", "- Prefers Sublime Text.", "current", ""),
        ("tao", "- Bob prefers Emacs.", "other", "Bob"),
        ("bob", "- Bobby prefers Emacs.", "other", "Bob"),
        ("guest", "- Prefers to work online.", "current", ""),
    ],
)
async def test_inconsistent_or_unverified_attribution_is_left_for_review(
    case, owner, text, decision, subject
):
    old = f"{case.target}/{owner}/editor.md"
    case.fs.add(old, text, owner=owner)
    await _plan(case, (decision, subject))
    assert case.run.review == [old]
    assert not case.run.operations.upsert_operations
    assert not case.run.operations.delete_file_contents
    assert case.run.before == case.run.after == {}


async def test_conflicting_subject_blocks_current_user_merge_even_when_model_is_confident(case):
    mine, other = (f"{case.target}/{owner}/editor.md" for owner in ("lin", "bob"))
    dest = f"{case.target}/editor.md"
    case.fs.add(mine, "- Bob prefers Emacs and a light theme.", owner="lin")
    case.fs.add(other, "- Bob prefers Emacs.", owner="bob")
    case.fs.add(dest, "- Choose Dracula.")

    await _plan(case, ("current", ""), ("other", "Bob"))

    assert mine in case.run.review
    assert mine not in case.run.after and dest not in case.run.after
    assert not case.run.operations.upsert_operations
    assert not case.run.operations.delete_replacements


async def test_colliding_portable_topics_stay_separate(case):
    sources = [f"{case.target}/{owner}/editor_theme.md" for owner in ("lin", "nick")]
    case.fs.add(sources[0], "- lin uses Dracula.", owner="lin", topic="editor theme")
    case.fs.add(sources[1], "- lin uses Solarized.", owner="nick", topic="editor_theme")
    await _plan(case, ("current", ""), ("current", ""))
    assert set(case.run.review) == set(sources)
    assert not case.run.operations.upsert_operations
    assert not case.run.operations.delete_file_contents


async def test_verified_alias_combines_into_single_topic_without_duplicate_body(case):
    root = case.target
    for owner in ("lin", "nick"):
        case.fs.add(f"{root}/{owner}/editor.md", "- lin uses Vim.", owner=owner)
    await _plan(case, ("current", ""), ("current", ""))
    [write] = case.run.operations.upsert_operations
    assert write.memory_fields["content"] == "- lin uses Vim."
    assert case.run.operations.delete_replacements == {
        f"{root}/{owner}/editor.md": f"{root}/editor.md" for owner in ("lin", "nick")
    }


@pytest.mark.parametrize(
    "response", ["[]", '[{"id":2,"owner":"current","subject":""}]', "not JSON"]
)
async def test_incomplete_response_cannot_schedule_removal(case, response):
    case.fs.add(f"{case.target}/lin/editor.md", "- Use Vim.", owner="lin")
    case.vlm.get_completion_async.return_value = response
    with pytest.raises(ValueError):
        await recipe.plan(
            case.run, fs=case.fs, target=case.target, ctx=case.ctx, schema=case.schema, vlm=case.vlm
        )
    assert not case.run.operations.delete_file_contents
    assert case.run.before == case.run.after == {}


async def test_classifier_failure_cannot_schedule_writes(case):
    case.fs.add(f"{case.target}/lin/editor.md", "- Use Vim.", owner="lin")
    case.vlm.get_completion_async.side_effect = TimeoutError("model unavailable")
    with pytest.raises(TimeoutError):
        await _plan(case)
    assert not case.run.operations.upsert_operations
    assert not case.run.operations.delete_file_contents


async def test_flat_directory_needs_no_model_call(case):
    case.fs.add(f"{case.target}/editor.md", "- Use Vim.")
    await _plan(case)
    case.vlm.get_completion_async.assert_not_awaited()
    assert case.run.before == case.run.after == {}


@pytest.mark.parametrize(
    "override", [{"enabled": False}, {"filename_template": "{{ user|lower }}/{{ topic|lower }}.md"}]
)
async def test_disabled_and_custom_layouts_are_untouched(case, override):
    case.schema = case.schema.model_copy(update=override)
    case.fs.add(f"{case.target}/lin/editor.md", "- Use Vim.", owner="lin")
    await _plan(case)
    case.vlm.get_completion_async.assert_not_awaited()
    assert not case.run.after


@pytest.mark.parametrize("fields", [{"owner": "tao"}, {"topic": "other"}])
async def test_conflicting_destination_cannot_replace_source(case, fields):
    source = f"{case.target}/lin/editor.md"
    case.fs.add(source, "- Use Vim.", owner="lin")
    case.fs.add(f"{case.target}/editor.md", "- Keep me.", **fields)
    await _plan(case, ("current", ""))
    expected = {source}
    if "owner" in fields:
        expected.add(f"{case.target}/editor.md")
    assert set(case.run.review) == expected
    assert case.run.before == case.run.after == {}
    assert not case.run.operations.delete_file_contents


async def test_moved_owner_card_in_topic_directory_is_flagged(case):
    uri = f"{case.target}/editor.md"
    case.fs.add(uri, "- Bob prefers Emacs.", owner="bob")
    await _plan(case)
    assert case.run.review == [uri]
    case.vlm.get_completion_async.assert_not_awaited()
    assert not case.run.after


async def test_newer_root_preference_is_visible_when_deciding_whether_to_merge(case):
    source = f"{case.target}/lin/editor.md"
    case.fs.add(source, "- Use Vim.", owner="lin")
    case.fs.add(f"{case.target}/editor.md", "- Switched from Vim to VS Code.")
    await _plan(case, ("uncertain", ""))
    prompt = json.loads(case.vlm.get_completion_async.await_args.kwargs["messages"][-1]["content"])
    assert prompt["cards"][0]["existing_topic"] == "- Switched from Vim to VS Code."
    assert case.run.review == [source]
    assert not case.run.after
