# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Skill vector metadata compatibility and package identity."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.core.context import Context
from openviking.core.index_metadata import (
    FileInfo,
    IndexMetadata,
    deserialize_index_metadata,
    file_size_from_metadata,
    merge_index_metadata,
)
from openviking.pyagfs.exceptions import AGFSPermissionDeniedError
from openviking.server.identity import RequestContext, Role
from openviking.server.routers.skills import (
    _entry_looks_like_skill,
    _list_skills_from_root,
)
from openviking.service.compile_service import CompileInputs, CompileService
from openviking.service.fs_service import FSService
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
    root_from_record,
    validated_skill_root,
)
from openviking.utils.skill_processor import SkillProcessor
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier

ROOT = "viking://user/alice/skills/team/backend/review"
CTX = RequestContext(UserIdentifier("acc", "alice"), Role.USER)
TRANSFER_METADATA = {"file_info": {"size": 123}, "other": {"version": 1}}


def _raw_read_service(uri: str, content: str, privacy, viking_fs) -> FSService:
    service = object.__new__(FSService)
    service._privacy_config_service = privacy
    service._resolve_uri = AsyncMock(return_value=uri)
    service._read_content = AsyncMock(return_value=(uri, content, None))
    service._ensure_initialized = lambda: viking_fs
    return service


def _ownership_fs(uri, stat, root=None):
    store = SimpleNamespace(
        fetch_by_uri=AsyncMock(
            return_value=(
                {"uri": uri, "context_type": "skill", "description": encode("", root)}
                if root
                else None
            )
        )
    )
    return SimpleNamespace(
        authorize_read=lambda ctx, uris: ctx,
        _get_vector_store=lambda: store,
        stat=AsyncMock(side_effect=stat),
    )


def _privacy_config(values, restore=True):
    return SimpleNamespace(
        get_settings=AsyncMock(return_value=SimpleNamespace(restore=restore)),
        get_current=AsyncMock(
            side_effect=lambda ctx, category, target: SimpleNamespace(values=values.get(target, {}))
        ),
    )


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


def test_nested_skill_metadata_has_priority_and_size_patch_keeps_owner():
    old_root = ROOT.replace("backend", "old")
    raw = json.dumps(
        {
            "skill_info": {"description": "new", "root_uri": ROOT},
            "description": "old",
            "skill_root_uri": old_root,
            "other": {"version": 1},
        }
    )
    assert decode(raw) == ("new", ROOT)
    size_patch = IndexMetadata(file_info=FileInfo(size=123)).model_dump_json(exclude_unset=True)
    assert "skill_info" not in json.loads(size_patch)
    merged = merge_index_metadata(raw, size_patch)
    assert decode(merged) == ("new", ROOT)
    assert file_size_from_metadata(merged) == 123
    assert deserialize_index_metadata(merged)["other"] == {"version": 1}
    assert set(deserialize_index_metadata(merged)) == {"skill_info", "file_info", "other"}
    assert (
        root_from_record(
            {"uri": ROOT + "/scripts/a.py", "context_type": "skill", "description": merged}
        )
        == ROOT
    )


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


def test_file_size_is_independent_of_invalid_skill_metadata():
    raw = json.dumps({"file_info": {"size": 123}, "skill_info": {"root_uri": False}})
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


def test_nested_skill_is_accepted_by_compile_uri_normalization():
    service = object.__new__(CompileService)
    inputs = CompileInputs(
        from_=["viking://resources/source"], to="viking://resources/out", skill=ROOT
    )
    assert service._normalize_request_uris(inputs, CTX).skill == ROOT


@pytest.mark.parametrize(
    "raw,known_target",
    [
        (None, True),
        ("legacy text", True),
        (json.dumps(TRANSFER_METADATA), True),
        (json.dumps({**TRANSFER_METADATA, "description": "", "skill_root_uri": ROOT}), False),
        (
            json.dumps(
                {
                    **TRANSFER_METADATA,
                    "skill_info": {"description": "", "root_uri": ROOT, "future": {"version": 1}},
                }
            ),
            False,
        ),
    ],
    ids=["missing", "plain", "file-info", "flat", "nested"],
)
def test_vector_copy_updates_skill_metadata(raw, known_target):
    target = ROOT.replace("alice", "bob").replace("backend", "frontend")
    record = {"uri": ROOT + "/scripts/a.py", "level": 2, "context_type": "skill"}
    if raw is not None:
        record["description"] = raw
    result = rewrite_vector_record(
        record,
        source_uri=ROOT,
        target_uri=target,
        ctx=CTX,
        mode="copy",
        timestamp=1,
        skill_root_uri=target if known_target else None,
    )
    assert decode(result["description"]) == (raw if raw == "legacy text" else "", target)
    metadata = deserialize_index_metadata(result["description"])
    assert "skill_root_uri" not in metadata
    original = json.loads(raw) if raw and raw.startswith("{") else {}
    for field in ("file_info", "other"):
        if field in original:
            assert metadata[field] == original[field]
    if "skill_info" in original:
        assert metadata["skill_info"]["future"] == {"version": 1}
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


def test_deep_legacy_description_remains_plain_text():
    legacy = "[" * 1024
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
@pytest.mark.parametrize(
    "indexed", [False, True, "error"], ids=["filesystem-fallback", "vector-root", "index-failure"]
)
async def test_skill_read_uses_package_privacy_without_attachment_config_notice(indexed):
    uri = ROOT + "/references/notes/SKILL.md"
    content = "# Review\nUse {{ov_privacy:skill:review:token}}."

    privacy = _privacy_config(
        {
            "review": {"token": "REVIEW-SECRET", "unused": "REVIEW-UNUSED"},
            "notes": {"api_key": "NOTES-SECRET"},
        }
    )

    async def stat(path, **kwargs):
        if indexed is True:
            pytest.fail("indexed attachment ownership must not walk filesystem ancestors")
        if path == ROOT + "/SKILL.md":
            return {"isDir": False}
        raise NotFoundError(path)

    vfs = _ownership_fs(uri, stat, ROOT if indexed is True else None)
    vector_store = vfs._get_vector_store()
    if indexed == "error":
        vector_store.fetch_by_uri.side_effect = RuntimeError("index unavailable")
    service = _raw_read_service(uri, content, privacy, vfs)
    result = await service.read(uri, CTX)
    assert "REVIEW-SECRET" in result
    assert "NOTES-SECRET" not in result
    assert "[Privacy Config Notice]" not in result
    assert "REVIEW-UNUSED" not in result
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

    vfs = _ownership_fs(uri, stat, attachment_root)
    privacy = _privacy_config(
        {"review": {"token": "REVIEW-SECRET"}, "notes": {"api_key": "NOTES-SECRET"}}
    )
    content = "# Ordinary attachment\nUse {{ov_privacy:skill:review:token}}."
    service = _raw_read_service(uri, content, privacy, vfs)
    assert await service.read(uri, CTX) == "# Ordinary attachment\nUse REVIEW-SECRET."
    assert {call.args[2] for call in privacy.get_current.await_args_list} == {"review"}


@pytest.mark.asyncio
@pytest.mark.parametrize("restore", [False, True], ids=["restoration-disabled", "flat-definition"])
async def test_disabled_or_flat_privacy_read_does_not_query_ownership(restore):
    uri = (
        "viking://user/alice/skills/review/SKILL.md"
        if restore
        else ROOT + "/references/notes/SKILL.md"
    )
    content = "Use {{ov_privacy:skill:review:token}}."
    privacy = _privacy_config({"review": {"token": "REVIEW-TOKEN"}}, restore)
    service = _raw_read_service(
        uri, content, privacy, SimpleNamespace(authorize_read=lambda ctx, uris: ctx)
    )
    result = await service.read(uri, CTX)
    assert result == ("Use REVIEW-TOKEN." if restore else content)
    if not restore:
        privacy.get_current.assert_not_awaited()
