# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Skill vector metadata compatibility and package identity."""

import json
from unittest.mock import AsyncMock

import pytest

from openviking.core.context import Context
from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
from openviking.retrieve.skill_results import SkillResultResolver, skill_root_uri
from openviking.server.identity import RequestContext, Role
from openviking_cli.retrieve.types import ContextType, FindResult
from openviking_cli.session.user_id import UserIdentifier

ROOT = "viking://user/alice/skills/team/backend/review"
CTX = RequestContext(UserIdentifier("acc", "alice"), Role.USER)


def test_codec_preserves_legacy_and_rejects_unrelated_roots():
    from openviking.core.skill_vector_metadata import decode, encode, validated_skill_root

    encoded = encode("审查代码", ROOT)
    assert json.loads(encoded) == {"description": "审查代码", "skill_root_uri": ROOT}
    assert decode(encoded) == ("审查代码", ROOT)
    for legacy in ("old description", "", '{"description":"legacy"}', "{bad", "[1]"):
        assert decode(legacy) == (legacy, None)
    assert validated_skill_root(ROOT + "/scripts/a.py", ROOT) == ROOT
    assert validated_skill_root(ROOT + "/.overview.md", ROOT) == ROOT
    for invalid in (ROOT + "/other", ROOT.replace("alice", "bob"), "viking://resources/x"):
        assert validated_skill_root(ROOT + "/scripts/a.py", invalid) is None


def test_context_writes_skill_envelope_only_when_root_is_known():
    data = Context(
        uri=ROOT, context_type="skill", meta={"description": "Review"}, skill_root_uri=ROOT
    ).to_dict()
    assert json.loads(data["description"]) == {"description": "Review", "skill_root_uri": ROOT}
    assert (
        "description"
        not in Context(uri=ROOT, context_type="skill", meta={"description": "Old"}).to_dict()
    )
    assert (
        "description" not in Context(uri="viking://resources/x", context_type="resource").to_dict()
    )


@pytest.mark.asyncio
async def test_nested_hits_keep_root_internally_without_public_field():
    retriever = HierarchicalRetriever(storage=None, embedder=None)
    candidate = {
        "uri": ROOT + "/scripts/a.py",
        "level": 2,
        "context_type": "skill",
        "_score": 0.9,
        "description": json.dumps({"description": "", "skill_root_uri": ROOT}),
    }
    matches = await retriever._convert_to_matched_contexts([candidate], ctx=CTX)
    assert skill_root_uri(matches[0].uri, matches[0]._skill_root_uri) == ROOT
    fs = AsyncMock()
    fs.stat.return_value = {"isDir": False}
    resolved = await SkillResultResolver(fs, CTX).resolve(matches)
    assert len(resolved) == 1
    fs.stat.assert_awaited_once_with(ROOT + "/SKILL.md", ctx=CTX)
    public = FindResult([], [], resolved).to_dict()["skills"][0]
    assert "skill_root_uri" not in public and "_skill_root_uri" not in public
    assert public["uri"] == candidate["uri"]


@pytest.mark.asyncio
async def test_different_groups_with_same_name_do_not_merge():
    from openviking.retrieve.skill_results import merge_skill_results
    from openviking_cli.retrieve.types import MatchedContext

    other = ROOT.replace("backend", "frontend")
    hits = [
        MatchedContext(
            uri=root + "/SKILL.md", context_type=ContextType.SKILL, score=0.8, _skill_root_uri=root
        )
        for root in (ROOT, other)
    ]
    assert len(merge_skill_results(hits)) == 2


def test_nested_target_keeps_group_path():
    from openviking.server.routers.skills import _skill_root_uri
    from openviking.utils.skill_processor import SkillProcessor

    parent = ROOT.rsplit("/", 1)[0]
    assert SkillProcessor._resolve_skill_root_uri(CTX, parent) == parent
    assert _skill_root_uri(CTX, "review", parent) == ROOT
    assert (
        SkillProcessor._resolve_skill_root_uri(CTX, "viking://agent/skills/team")
        == "viking://agent/skills/team"
    )


@pytest.mark.asyncio
async def test_nested_directory_vectorization_preserves_root_after_scalar_overrides(monkeypatch):
    from openviking.core.skill_vector_metadata import decode
    from openviking.utils.embedding_utils import vectorize_directory_meta

    monkeypatch.setattr(
        "openviking.utils.embedding_utils._resolve_context_timestamps",
        AsyncMock(return_value=(None, None)),
    )
    writer = AsyncMock(return_value=True)
    await vectorize_directory_meta(
        ROOT,
        "name: review",
        "body",
        context_type="skill",
        ctx=CTX,
        meta={"name": "review", "description": "Review"},
        skill_root_uri=ROOT,
        write_embedding=writer,
        scalar_overrides={0: {"description": "Old description"}},
    )
    messages = [call.args[0] for call in writer.await_args_list]
    assert len(messages) == 2
    assert decode(messages[0].context_data["description"]) == ("Old description", ROOT)
    assert decode(messages[1].context_data["description"]) == ("Review", ROOT)


def test_reindex_accepts_nested_skill_target():
    from openviking.service.reindex_executor import ReindexExecutor

    executor = ReindexExecutor()
    assert executor._infer_target_type(ROOT) == "skill"


@pytest.mark.asyncio
async def test_namespace_reindex_recurses_groups_but_stops_at_packages(monkeypatch):
    from types import SimpleNamespace

    from openviking.service.reindex_executor import ReindexExecutor

    executor = ReindexExecutor()
    namespace = "viking://user/alice/skills"
    group = namespace + "/team"
    package = group + "/review"
    fs = AsyncMock()

    async def stat(uri, **kwargs):
        from openviking_cli.exceptions import NotFoundError

        if uri == package + "/SKILL.md":
            return {"isDir": False}
        raise NotFoundError(uri)

    fs.stat.side_effect = stat
    monkeypatch.setattr(
        "openviking.service.reindex_executor.get_service", lambda: SimpleNamespace(viking_fs=fs)
    )
    executor._namespace_facts = AsyncMock(
        return_value=(True, True, [{"uri": package, "isDir": True}])
    )
    executor._reindex_rfv = AsyncMock()
    await executor._skill_scopes(
        uri=namespace,
        mode="vectors_only",
        run=SimpleNamespace(ctx=CTX),
        facts=(True, True, [{"uri": group, "isDir": True}]),
        inventory={},
    )
    calls = [call.kwargs for call in executor._reindex_rfv.await_args_list]
    assert any(call["uri"] == package and call.get("skill_root_uri") == package for call in calls)
    assert not any(call["uri"] == group and call.get("skill_root_uri") == group for call in calls)


@pytest.mark.asyncio
async def test_indexing_discovery_ignores_auxiliary_skill_definition():
    from openviking.core.skill_vector_metadata import resolve_skill_root
    from openviking_cli.exceptions import NotFoundError

    attachment = ROOT + "/references/helper"
    fs = AsyncMock()

    async def stat(uri, **kwargs):
        if uri in (ROOT + "/SKILL.md", attachment + "/SKILL.md"):
            return {"isDir": False}
        raise NotFoundError(uri)

    fs.stat.side_effect = stat
    assert await resolve_skill_root(fs, CTX, attachment) == ROOT


def test_nested_skill_definition_restores_privacy_by_name():
    from openviking.privacy.sanitizer import PrivacySanitizer
    from openviking.privacy.skill_restore import get_skill_name_from_uri

    assert get_skill_name_from_uri(ROOT + "/SKILL.md") == "review"
    assert PrivacySanitizer.scope_from_uri(ROOT + "/SKILL.md", CTX) == ("skill", "review")


def test_nested_skill_is_accepted_by_compile_uri_normalization():
    from openviking.service.compile_service import CompileInputs, CompileService

    service = object.__new__(CompileService)
    inputs = CompileInputs(
        from_=["viking://resources/source"], to="viking://resources/out", skill=ROOT
    )
    assert service._normalize_request_uris(inputs, CTX).skill == ROOT


def test_vector_transfer_remaps_skill_owner():
    from openviking.core.skill_vector_metadata import decode, encode
    from openviking.storage.vector_migration import rewrite_vector_record

    target = ROOT.replace("alice", "bob").replace("backend", "frontend")
    record = {
        "uri": ROOT + "/scripts/a.py",
        "level": 2,
        "context_type": "skill",
        "description": encode("", ROOT),
    }
    result = rewrite_vector_record(
        record,
        source_uri=ROOT,
        target_uri=target,
        ctx=CTX,
        mode="copy",
        timestamp="2026-12-14T00:00:00Z",
    )
    assert decode(result["description"]) == ("", target)


@pytest.mark.asyncio
async def test_skill_crud_never_accepts_grouping_directory():
    from types import SimpleNamespace

    from openviking.server.routers.skills import _require_skill
    from openviking_cli.exceptions import NotFoundError

    fs = AsyncMock()

    async def stat(uri, **kwargs):
        if uri.endswith("/team"):
            return {"isDir": True}
        raise NotFoundError(uri)

    fs.stat.side_effect = stat
    with pytest.raises(NotFoundError):
        await _require_skill(SimpleNamespace(fs=fs), CTX, "team", "viking://user/alice/skills")


@pytest.mark.asyncio
async def test_ovpack_snapshot_rewrites_owner_at_import():
    from openviking.core.skill_vector_metadata import decode, encode
    from openviking.storage.ovpack.vectors import _upsert_vector_snapshot_record

    destination = ROOT.replace("backend", "frontend")
    store = AsyncMock()
    record = {"level": 2, "scalars": {"description": encode("", ROOT)}}
    await _upsert_vector_snapshot_record(
        store,
        destination + "/a.md",
        record,
        [1.0],
        CTX,
        source_root_uri=ROOT,
        target_root_uri=destination,
    )
    assert decode(store.upsert.await_args.args[0]["description"]) == ("", destination)


@pytest.mark.asyncio
async def test_directory_marker_rebuild_preserves_package_description(monkeypatch):
    from types import SimpleNamespace

    from openviking.core.context import ContextLevel
    from openviking.core.skill_vector_metadata import decode
    from openviking.service.reindex_executor import ReindexExecutor
    from openviking_cli.exceptions import NotFoundError

    fs = AsyncMock()

    async def stat(uri, **kwargs):
        if uri == ROOT + "/SKILL.md":
            return {"isDir": False}
        raise NotFoundError(uri)

    fs.stat.side_effect = stat
    fs.read_file.return_value = "---\nname: review\ndescription: Review code\n---\n# Review"
    db = AsyncMock()
    db.enqueue_embedding_msg.return_value = True
    monkeypatch.setattr(
        "openviking.service.reindex_executor.get_service",
        lambda: SimpleNamespace(viking_fs=fs, vikingdb_manager=db),
    )
    monkeypatch.setattr("openviking.service.reindex_executor.get_viking_fs", lambda: fs)
    fs._uri_to_path = lambda uri, **kwargs: uri
    fs._async_agfs.pathlock_acquire_exact.return_value = {"lease_ref": "marker"}
    executor = ReindexExecutor()
    executor._read_directory_abstract = AsyncMock(return_value="summary")
    await executor.reindex_directory_marker(dir_uri=ROOT, level=ContextLevel.ABSTRACT, ctx=CTX)
    data = db.enqueue_embedding_msg.await_args.args[0].context_data
    assert decode(data["description"]) == ("Review code", ROOT)
    assert data["name"] == "review"
