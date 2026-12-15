# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Skill vector metadata compatibility and package identity."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.core.context import Context, ContextLevel
from openviking.core.index_metadata import (
    FileInfo,
    IndexMetadata,
    deserialize_index_metadata,
    file_size_from_metadata,
    merge_index_metadata,
)
from openviking.privacy.sanitizer import PrivacySanitizer
from openviking.privacy.skill_restore import get_skill_name_from_uri
from openviking.pyagfs.exceptions import AGFSPermissionDeniedError
from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
from openviking.retrieve.skill_results import (
    SkillResultResolver,
    merge_skill_results,
    skill_root_uri,
)
from openviking.server.identity import RequestContext, Role
from openviking.server.routers.skills import (
    _entry_looks_like_skill,
    _list_skills_from_root,
    _require_skill,
    _skill_root_uri,
)
from openviking.service.compile_service import CompileInputs, CompileService
from openviking.service.fs_service import FSService
from openviking.service.reindex_executor import ReindexExecutor
from openviking.storage.index_action import FieldPatch, IndexAction
from openviking.storage.ovpack.vectors import _upsert_vector_snapshot_record
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.vector_migration import rewrite_vector_record
from openviking.storage.viking_fs._vector import _VectorMixin
from openviking.storage.viking_vector_index_backend import _PreparedVectorTransfer
from openviking.utils.embedding_utils import _apply_skill_ownership, vectorize_directory_meta
from openviking.utils.skill_ownership import (
    decode,
    encode,
    resolve_skill_root,
    root_from_record,
    validated_skill_root,
)
from openviking.utils.skill_processor import SkillProcessor
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
from openviking_cli.retrieve.types import ContextType, FindResult, MatchedContext
from openviking_cli.session.user_id import UserIdentifier

ROOT = "viking://user/alice/skills/team/backend/review"
CTX = RequestContext(UserIdentifier("acc", "alice"), Role.USER)


def _raw_read_service(uri: str, content: str, privacy, viking_fs) -> FSService:
    service = object.__new__(FSService)
    service._privacy_config_service = privacy
    service._resolve_uri = AsyncMock(return_value=uri)
    service._read_content = AsyncMock(return_value=(uri, content, None))
    service._ensure_initialized = lambda: viking_fs
    return service


def test_codec_preserves_legacy_and_rejects_unrelated_roots():
    encoded = encode("审查代码", ROOT)
    assert json.loads(encoded) == {"skill_info": {"description": "审查代码", "root_uri": ROOT}}
    assert decode(encoded) == ("审查代码", ROOT)
    assert decode(json.dumps({"description": "old", "skill_root_uri": ROOT})) == ("old", ROOT)
    for legacy in ("old description", "", '{"description":"legacy"}', "{bad", "[1]"):
        assert decode(legacy) == (legacy, None)
    assert validated_skill_root(ROOT + "/scripts/a.py", ROOT) == ROOT
    assert validated_skill_root(ROOT + "/.overview.md", ROOT) == ROOT
    for invalid in (ROOT + "/other", ROOT.replace("alice", "bob"), "viking://resources/x"):
        assert validated_skill_root(ROOT + "/scripts/a.py", invalid) is None


def test_skill_owner_coexists_with_baseline_index_metadata():
    metadata = merge_index_metadata(
        encode("审查代码", ROOT),
        '{"file_info":{"size":123},"other":{"version":1}}',
    )
    assert decode(metadata) == ("审查代码", ROOT)
    assert (
        root_from_record(
            {"uri": ROOT + "/scripts/a.py", "context_type": "skill", "description": metadata}
        )
        == ROOT
    )
    assert file_size_from_metadata(metadata) == 123


def test_nested_skill_metadata_has_priority_and_size_patch_keeps_owner():
    old_root = ROOT.replace("backend", "old")
    raw = json.dumps(
        {
            "skill_info": {"description": "new", "root_uri": ROOT},
            "description": "old",
            "skill_root_uri": old_root,
        }
    )
    assert decode(raw) == ("new", ROOT)
    size_patch = IndexMetadata(file_info=FileInfo(size=123)).model_dump_json(exclude_unset=True)
    assert "skill_info" not in json.loads(size_patch)
    assert decode(merge_index_metadata(raw, size_patch)) == ("new", ROOT)
    assert file_size_from_metadata(merge_index_metadata(raw, size_patch)) == 123
    assert set(deserialize_index_metadata(merge_index_metadata(raw, size_patch))) == {
        "skill_info",
        "file_info",
    }


@pytest.mark.parametrize("flat_incoming", [False, True])
def test_mixed_format_patches_keep_incoming_priority(flat_incoming):
    target = ROOT.replace("backend", "frontend")
    old = {"description": "old", "skill_root_uri": ROOT}
    new = {"description": "new", "skill_root_uri": target}
    existing = json.dumps(
        {
            **(
                old
                if not flat_incoming
                else {"skill_info": {"description": "old", "root_uri": ROOT}}
            ),
            "file_info": {"size": 123},
            "other": {"keep": 1},
        }
    )
    incoming = json.dumps(new) if flat_incoming else encode("new", target)
    written = FieldPatch({"description": incoming}).resolve({"description": existing})[
        "description"
    ]
    assert decode(written) == ("new", target)
    assert file_size_from_metadata(written) == 123
    assert deserialize_index_metadata(written)["other"] == {"keep": 1}
    assert "skill_root_uri" not in deserialize_index_metadata(written)


@pytest.mark.parametrize("skill_info", [42, [], {"root_uri": False}, None])
def test_file_size_is_independent_of_invalid_skill_metadata(skill_info):
    raw = json.dumps({"file_info": {"size": 123}, "skill_info": skill_info})
    assert file_size_from_metadata(raw) == 123


@pytest.mark.parametrize(
    "raw", ["legacy text", '{"arbitrary":"legacy JSON text"}', '{"description":"legacy"}']
)
def test_owner_upgrade_keeps_legacy_description(raw):
    msg = EmbeddingMsg.for_embed(
        message="body",
        context_data={"account_id": "acc", "description": raw},
        action=IndexAction.UPSERT,
    )
    _apply_skill_ownership(msg, ROOT)
    assert decode(msg.context_data["description"]) == (raw, ROOT)


def test_context_writes_skill_envelope_only_when_root_is_known():
    data = Context(
        uri=ROOT, context_type="skill", meta={"description": "Review"}, skill_root_uri=ROOT
    ).to_dict()
    assert json.loads(data["description"]) == {
        "skill_info": {"description": "Review", "root_uri": ROOT}
    }
    assert (
        "description"
        not in Context(uri=ROOT, context_type="skill", meta={"description": "Old"}).to_dict()
    )
    assert (
        "description" not in Context(uri="viking://resources/x", context_type="resource").to_dict()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [False, True])
async def test_nested_hits_keep_root_internally_without_public_field(nested):
    retriever = HierarchicalRetriever(storage=None, embedder=None)
    candidate = {
        "uri": ROOT + "/scripts/a.py",
        "level": 2,
        "context_type": "skill",
        "_score": 0.9,
        "description": json.dumps(
            {
                **(
                    {"skill_info": {"description": "", "root_uri": ROOT}}
                    if nested
                    else {"description": "", "skill_root_uri": ROOT}
                ),
                "file_info": {"size": 123},
            }
        ),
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
    assert public["size"] == 123


@pytest.mark.asyncio
async def test_different_groups_with_same_name_do_not_merge():
    other = ROOT.replace("backend", "frontend")
    hits = [
        MatchedContext(
            uri=root + "/SKILL.md", context_type=ContextType.SKILL, score=0.8, _skill_root_uri=root
        )
        for root in (ROOT, other)
    ]
    assert len(merge_skill_results(hits)) == 2


def test_nested_target_keeps_group_path():
    parent = ROOT.rsplit("/", 1)[0]
    assert SkillProcessor._resolve_skill_root_uri(CTX, parent) == parent
    assert _skill_root_uri(CTX, "review", parent) == ROOT
    assert (
        SkillProcessor._resolve_skill_root_uri(CTX, "viking://agent/skills/team")
        == "viking://agent/skills/team"
    )


@pytest.mark.asyncio
async def test_nested_directory_vectorization_preserves_root_after_scalar_overrides(monkeypatch):
    monkeypatch.setattr(
        "openviking.utils.embedding_utils._stat_source", AsyncMock(return_value={"size": 123})
    )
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
        scalar_overrides={
            0: {"description": "Old description"},
            1: {
                "description": merge_index_metadata(
                    encode("Review", ROOT),
                    '{"file_info":{"format":"md"},"other":{"version":2}}',
                )
            },
        },
        actions={0: IndexAction.MERGE, 1: IndexAction.UPSERT},
        field_patches={
            0: FieldPatch({"description": '{"file_info":{"format":"md"},"other":{"version":1}}'})
        },
    )
    messages = [call.args[0] for call in writer.await_args_list]
    assert len(messages) == 2
    merged = messages[0].field_patch.resolve({})["description"]
    assert decode(merged) == ("Old description", ROOT)
    assert decode(messages[1].context_data["description"]) == ("Review", ROOT)
    assert file_size_from_metadata(merged) == 123
    assert file_size_from_metadata(messages[1].context_data["description"]) == 123
    for version, description in enumerate(
        [merged, messages[1].context_data["description"]], start=1
    ):
        metadata = deserialize_index_metadata(description)
        assert metadata["file_info"] == {"format": "md", "size": 123}
        assert metadata["other"] == {"version": version}


def test_reindex_accepts_nested_skill_target():
    executor = ReindexExecutor()
    assert executor._infer_target_type(ROOT) == "skill"


@pytest.mark.asyncio
async def test_namespace_reindex_recurses_groups_but_stops_at_packages(monkeypatch):
    executor = ReindexExecutor()
    namespace = "viking://user/alice/skills"
    group = namespace + "/team"
    package = group + "/review"
    fs = AsyncMock()

    async def stat(uri, **kwargs):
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
    attachment = ROOT + "/references/helper"
    fs = AsyncMock()

    async def stat(uri, **kwargs):
        if uri in (ROOT + "/SKILL.md", attachment + "/SKILL.md"):
            return {"isDir": False}
        raise NotFoundError(uri)

    fs.stat.side_effect = stat
    assert await resolve_skill_root(fs, CTX, attachment) == ROOT


def test_nested_skill_definition_restores_privacy_by_name():
    assert get_skill_name_from_uri(ROOT + "/SKILL.md") == "review"
    assert PrivacySanitizer.scope_from_uri(ROOT + "/SKILL.md", CTX) == ("skill", "review")


def test_nested_skill_is_accepted_by_compile_uri_normalization():
    service = object.__new__(CompileService)
    inputs = CompileInputs(
        from_=["viking://resources/source"], to="viking://resources/out", skill=ROOT
    )
    assert service._normalize_request_uris(inputs, CTX).skill == ROOT


@pytest.mark.parametrize("mode", ["copy", "move"])
@pytest.mark.parametrize("nested", [False, True])
def test_vector_transfer_remaps_skill_owner(mode, nested):
    target = ROOT.replace("alice", "bob").replace("backend", "frontend")
    record = {
        "uri": ROOT + "/scripts/a.py",
        "level": 2,
        "context_type": "skill",
        "description": merge_index_metadata(
            encode("", ROOT) if nested else json.dumps({"description": "", "skill_root_uri": ROOT}),
            json.dumps(
                {
                    "file_info": {"size": 123},
                    "other": {"version": 1},
                    **({"skill_info": {"future": {"version": 1}}} if nested else {}),
                }
            ),
        ),
    }
    result = rewrite_vector_record(
        record,
        source_uri=ROOT,
        target_uri=target,
        ctx=CTX,
        mode=mode,
        timestamp="2026-12-14T00:00:00Z",
    )
    assert decode(result["description"]) == ("", target)
    assert file_size_from_metadata(result["description"]) == 123
    assert deserialize_index_metadata(result["description"])["other"] == {"version": 1}
    assert "skill_root_uri" not in deserialize_index_metadata(result["description"])
    if nested:
        assert deserialize_index_metadata(result["description"])["skill_info"]["future"] == {
            "version": 1
        }


@pytest.mark.parametrize("mode", ["copy", "move"])
@pytest.mark.parametrize("raw", [None, "legacy text", '{"file_info":{"size":123}}'])
def test_transfer_upgrades_legacy_records_with_known_target_package(mode, raw):
    target = ROOT.replace("backend", "frontend")
    record = {"uri": ROOT + "/a.md", "level": 2, "context_type": "skill"}
    if raw is not None:
        record["description"] = raw
    result = rewrite_vector_record(
        record,
        source_uri=ROOT,
        target_uri=target,
        skill_root_uri=target,
        ctx=CTX,
        mode=mode,
        timestamp=1,
    )
    assert decode(result["description"]) == ("legacy text" if raw == "legacy text" else "", target)
    assert "skill_root_uri" not in deserialize_index_metadata(result["description"])
    if raw and raw.startswith("{"):
        assert file_size_from_metadata(result["description"]) == 123
    assert record.get("description") == raw


@pytest.mark.asyncio
@pytest.mark.parametrize("existing_package", [False, True])
async def test_transfer_manifest_resolves_outer_package_once(existing_package):
    source = "viking://agent/skills/group"
    target = (
        "viking://agent/skills/outer/group" if existing_package else "viking://agent/skills/new"
    )
    source_package = source + "/review"
    expected = "viking://agent/skills/outer" if existing_package else target + "/review"
    source_records = tuple(
        {"uri": source_package + f"/references/helper/a{i}.md", "description": "legacy"}
        for i in range(16)
    )
    prepared = _PreparedVectorTransfer(CTX.account_id, source, target, True, source_records, 1)

    async def stat(uri, **kwargs):
        if existing_package and uri == expected + "/SKILL.md":
            return {"isDir": False}
        raise NotFoundError(uri)

    fs = _VectorMixin()
    fs.vector_store = SimpleNamespace(_prepare_uri_transfer=AsyncMock(return_value=prepared))
    fs._ctx_or_default = lambda ctx: ctx
    fs.exists = AsyncMock(return_value=False)
    fs.stat = AsyncMock(side_effect=stat)
    definitions = [source_package + "/SKILL.md", source_package + "/references/helper/SKILL.md"]
    result = await fs._prepare_vector_store_uris(
        source,
        target,
        recursive=True,
        ctx=CTX,
        source_uris=definitions,
        source_expected_levels={uri: {2} for uri in definitions},
    )
    assert result.skill_root_uris == {record["uri"]: expected for record in source_records}
    assert fs.stat.await_count == 1
    assert result.source_records == prepared.source_records


@pytest.mark.asyncio
async def test_skill_crud_never_accepts_grouping_directory():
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
    destination = ROOT.replace("backend", "frontend")
    store = AsyncMock()
    record = {
        "level": 2,
        "scalars": {
            "description": merge_index_metadata(
                encode("", ROOT), '{"file_info":{"size":123},"other":{"version":1}}'
            )
        },
    }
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
    metadata = deserialize_index_metadata(store.upsert.await_args.args[0]["description"])
    assert metadata["file_info"] == {"size": 123}
    assert metadata["other"] == {"version": 1}


@pytest.mark.asyncio
async def test_directory_marker_rebuild_preserves_package_description(monkeypatch):
    fs = AsyncMock()
    fs.stat_raw.return_value = {}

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


@pytest.mark.parametrize("legacy", ["[" * 1000, "[" * 1024], ids=["depth-1000", "depth-1024"])
def test_deep_legacy_description_remains_plain_text(legacy):
    assert decode(legacy) == (legacy, None)
    assert (
        root_from_record({"uri": ROOT + "/a.md", "context_type": "skill", "description": legacy})
        is None
    )


@pytest.mark.parametrize(
    "parent", ["viking://agent/skills/.team/backend", "viking://~/skills/team/.backend"]
)
def test_hidden_group_is_rejected_before_install(parent):
    with pytest.raises(InvalidArgumentError, match="hidden"):
        SkillProcessor._resolve_skill_root_uri(CTX, parent)


@pytest.mark.asyncio
@pytest.mark.parametrize("native_error", [False, True], ids=["acl", "filesystem"])
async def test_skill_list_skips_unreadable_definition_and_keeps_readable_package(native_error):
    permission_error = AGFSPermissionDeniedError if native_error else PermissionDeniedError
    root = "viking://agent/skills"

    async def stat(uri, **kwargs):
        if uri == root + "/a/SKILL.md":
            raise permission_error("definition denied")
        return {"isDir": False}

    fs = SimpleNamespace(
        stat=AsyncMock(side_effect=stat),
        ls=AsyncMock(
            return_value=SimpleNamespace(
                entries=[
                    {"uri": root + "/a", "name": "a", "isDir": True, "abstract": ""},
                    {
                        "uri": root + "/b",
                        "name": "b",
                        "isDir": True,
                        "abstract": "name: b\ndescription: B",
                    },
                ]
            )
        ),
        read=AsyncMock(side_effect=NotFoundError("history")),
    )
    result = await _list_skills_from_root(SimpleNamespace(fs=fs), CTX, root)
    assert [item["name"] for item in result] == ["b"]


@pytest.mark.asyncio
async def test_skill_list_does_not_hide_storage_failure():
    fs = SimpleNamespace(stat=AsyncMock(side_effect=RuntimeError("storage unavailable")))
    with pytest.raises(RuntimeError, match="storage unavailable"):
        await _entry_looks_like_skill(SimpleNamespace(fs=fs), CTX, {"uri": ROOT})


@pytest.mark.asyncio
@pytest.mark.parametrize("definition", [False, True], ids=["attachment", "main-definition"])
@pytest.mark.parametrize(
    "indexed", [False, True, "error"], ids=["filesystem-fallback", "vector-root", "index-failure"]
)
async def test_skill_read_uses_package_privacy_without_attachment_config_notice(
    definition, indexed
):
    uri = ROOT + ("/SKILL.md" if definition else "/references/notes/SKILL.md")
    content = "# Review\nUse {{ov_privacy:skill:review:token}}."

    async def current(_ctx, category, target):
        values = (
            {"token": "REVIEW-SECRET", "unused": "REVIEW-UNUSED"}
            if target == "review"
            else {"api_key": "NOTES-SECRET"}
        )
        return SimpleNamespace(values=values)

    privacy = SimpleNamespace(
        get_settings=AsyncMock(return_value=SimpleNamespace(restore=True)),
        get_current=AsyncMock(side_effect=current),
    )

    async def stat(path, **kwargs):
        if indexed is True and not definition:
            pytest.fail("indexed attachment ownership must not walk filesystem ancestors")
        if path == ROOT + "/SKILL.md":
            return {"isDir": False}
        raise NotFoundError(path)

    vector_store = SimpleNamespace(
        fetch_by_uri=AsyncMock(
            return_value={
                "uri": uri,
                "context_type": "skill",
                "description": encode("", ROOT),
            }
            if indexed is True
            else None
        )
    )
    if indexed == "error":
        vector_store.fetch_by_uri.side_effect = RuntimeError("index unavailable")
    vfs = SimpleNamespace(
        authorize_read=lambda ctx, uris: ctx,
        _get_vector_store=lambda: vector_store,
        stat=AsyncMock(side_effect=stat),
    )
    service = _raw_read_service(uri, content, privacy, vfs)
    result = await service.read(uri, CTX)
    assert "REVIEW-SECRET" in result
    assert "NOTES-SECRET" not in result
    assert ("[Privacy Config Notice]" in result) is definition
    assert ("REVIEW-UNUSED" in result) is definition
    assert {call.args[2] for call in privacy.get_current.await_args_list} == {"review"}
    vector_store.fetch_by_uri.assert_awaited_once_with(uri, ctx=CTX)


@pytest.mark.asyncio
async def test_imported_self_root_hint_cannot_turn_attachment_into_privacy_definition():
    attachment_root = ROOT + "/references/notes"
    uri = attachment_root + "/SKILL.md"

    async def stat(path, **kwargs):
        if path in (ROOT + "/SKILL.md", uri):
            return {"isDir": False}
        raise NotFoundError(path)

    store = SimpleNamespace(
        fetch_by_uri=AsyncMock(
            return_value={
                "uri": uri,
                "context_type": "skill",
                "description": encode("", attachment_root),
            }
        )
    )
    vfs = SimpleNamespace(
        authorize_read=lambda ctx, uris: ctx,
        _get_vector_store=lambda: store,
        stat=AsyncMock(side_effect=stat),
    )
    privacy = SimpleNamespace(
        get_settings=AsyncMock(return_value=SimpleNamespace(restore=True)),
        get_current=AsyncMock(return_value=SimpleNamespace(values={"api_key": "NOTES-SECRET"})),
    )
    service = _raw_read_service(uri, "# Ordinary attachment", privacy, vfs)
    assert await service.read(uri, CTX) == "# Ordinary attachment"
    privacy.get_current.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("restore", [False, True], ids=["restoration-disabled", "flat-definition"])
async def test_disabled_or_flat_privacy_read_does_not_query_ownership(restore):
    uri = (
        "viking://user/alice/skills/review/SKILL.md"
        if restore
        else ROOT + "/references/notes/SKILL.md"
    )
    content = "Use {{ov_privacy:skill:review:token}}."
    privacy = SimpleNamespace(
        get_settings=AsyncMock(return_value=SimpleNamespace(restore=restore)),
        get_current=AsyncMock(return_value=SimpleNamespace(values={"token": "REVIEW-TOKEN"})),
    )
    service = _raw_read_service(
        uri, content, privacy, SimpleNamespace(authorize_read=lambda ctx, uris: ctx)
    )
    result = await service.read(uri, CTX)
    assert result == ("Use REVIEW-TOKEN." if restore else content)
    if not restore:
        privacy.get_current.assert_not_awaited()
