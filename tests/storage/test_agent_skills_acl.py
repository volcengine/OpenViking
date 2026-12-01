# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.server.skill_history import read_skill_history, record_skill_change
from openviking.storage.acl import (
    AclAction,
    AclEntry,
    AclLevel,
    AclManager,
    AclMode,
    acl_ancestors,
    acl_filter,
    has_implicit_manage,
    is_acl_uri,
    may_contain_acl_uris,
)
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.expr import And, Eq, PathScope
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
from openviking.utils.skill_processor import SkillProcessingPreparation, SkillProcessor
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


def _ctx(
    role: Role,
    *,
    user_id: str = "alice",
    account_id: str = "acct",
    group_ids: tuple[str, ...] = (),
    bypass_acl: bool = False,
) -> RequestContext:
    return RequestContext(
        user=UserIdentifier(account_id, user_id),
        role=role,
        group_ids=group_ids,
        bypass_acl=bypass_acl,
    )


class _AclConfigReader:
    def __init__(self, enabled: bool):
        self.enabled = enabled

    async def get_account(self, account_id: str, field: str):
        del account_id, field
        return SimpleNamespace(enabled=self.enabled)


class _StubAGFS:
    def __init__(self, existing_dirs: set[str]):
        self._existing_dirs = set(existing_dirs)
        self.files: dict[str, bytes] = {}
        self.lock_calls: list[str] = []

    async def stat(self, path: str):
        if path in self._existing_dirs:
            return {"isDir": True}
        if path in self.files:
            return {"isDir": False}
        raise FileNotFoundError(path)

    async def pathlock_acquire_tree(self, path: str, **_kwargs):
        self.lock_calls.append(path)
        return {"lease_ref": f"tree:{path}"}

    async def pathlock_acquire_exact(self, path: str, **_kwargs):
        self.lock_calls.append(path)
        return {"lease_ref": f"exact:{path}"}

    async def pathlock_release(self, _lease):
        return None


def _fs(acl_manager=None, agfs=None) -> VikingFS:
    fs = VikingFS(agfs=SimpleNamespace(), acl_manager=acl_manager)
    if agfs is not None:
        fs._async_agfs = agfs  # type: ignore[assignment]
    return fs


def test_agent_skills_acl_uri_helpers():
    assert is_acl_uri("viking://agent/skills")
    assert is_acl_uri("viking://agent/skills/demo")
    assert is_acl_uri("viking://agent/skills/demo/SKILL.md")
    assert not is_acl_uri("viking://agent")
    assert not is_acl_uri("viking://agent/tools")
    assert not is_acl_uri("viking://user/alice/skills")

    assert may_contain_acl_uris("viking://agent")
    assert may_contain_acl_uris("viking://agent/skills")
    assert may_contain_acl_uris("viking://agent/skills/demo")
    assert not may_contain_acl_uris("viking://user/alice/skills")

    assert acl_ancestors("viking://agent/skills") == ["viking://agent/skills"]
    assert acl_ancestors("viking://agent/skills/demo") == [
        "viking://agent/skills",
        "viking://agent/skills/demo",
    ]

    assert has_implicit_manage(_ctx(Role.ADMIN), "viking://agent/skills")
    assert has_implicit_manage(_ctx(Role.ROOT), "viking://agent/skills")
    assert not has_implicit_manage(_ctx(Role.USER), "viking://agent/skills")

    with pytest.raises(InvalidArgumentError, match="ACL is only supported"):
        acl_ancestors("viking://user/alice/skills")


@pytest.mark.asyncio
@pytest.mark.parametrize("acl_enabled", [False, True])
async def test_shared_skills_fail_closed_on_write_for_ordinary_users(
    vector_backend_factory, tmp_path, acl_enabled
):
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local",
            name="context",
            dimension=4,
            path=str(tmp_path / f"vec_{acl_enabled}"),
        )
    )
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        acl_manager = AclManager(backend, _AclConfigReader(acl_enabled))
        fs = _fs(acl_manager=acl_manager)

        user_ctx = _ctx(Role.USER, user_id="alice")
        admin_ctx = _ctx(Role.ADMIN, user_id="admin")
        root_ctx = _ctx(Role.ROOT, user_id="root")

        for uri in ("viking://agent/skills", "viking://agent/skills/demo"):
            await fs._ensure_access(uri, user_ctx, action=AclAction.READ)
            with pytest.raises(PermissionDeniedError, match="write permission required"):
                await fs._ensure_access(uri, user_ctx, action=AclAction.WRITE)
            with pytest.raises(PermissionDeniedError, match="manage permission required"):
                await fs._ensure_access(uri, user_ctx, action=AclAction.MANAGE)

            for privileged in (admin_ctx, root_ctx):
                await fs._ensure_access(uri, privileged, action=AclAction.READ)
                await fs._ensure_access(uri, privileged, action=AclAction.WRITE)
                await fs._ensure_access(uri, privileged, action=AclAction.MANAGE)

        # Personal skills remain writable and manageable by their owner.
        personal_uri = "viking://user/alice/skills/demo"
        await fs._ensure_access(personal_uri, user_ctx, action=AclAction.READ)
        await fs._ensure_access(personal_uri, user_ctx, action=AclAction.WRITE)
        await fs._ensure_access(personal_uri, user_ctx, action=AclAction.MANAGE)
    finally:
        await backend.close()


@pytest.mark.asyncio
async def test_agent_skills_acl_grant_restrict_and_reset(vector_backend_factory, tmp_path):
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local",
            name="context",
            dimension=4,
            path=str(tmp_path / "vec_acl_flow"),
        )
    )
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        acl_manager = AclManager(backend, _AclConfigReader(True))
        backend.acl_manager = acl_manager
        admin_ctx = _ctx(Role.ADMIN, user_id="admin")
        editor_ctx = _ctx(Role.USER, user_id="ed", group_ids=("skill-editors",))
        manager_ctx = _ctx(Role.USER, user_id="mgr", group_ids=("skill-admins",))
        reader_ctx = _ctx(Role.USER, user_id="bob", group_ids=("engineering",))
        outsider_ctx = _ctx(Role.USER, user_id="eve")

        await backend._upsert_many_raw(
            [
                {
                    "id": "skills-root",
                    "uri": "viking://agent/skills",
                    "account_id": "acct",
                    "context_type": "skill",
                    "level": 0,
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                },
                {
                    "id": "demo-skill",
                    "uri": "viking://agent/skills/demo",
                    "account_id": "acct",
                    "context_type": "skill",
                    "level": 0,
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [0.0, 1.0, 0.0, 0.0],
                },
            ],
            ctx=admin_ctx,
        )

        agfs = _StubAGFS(
            {
                "/local/acct/agent/skills",
                "/local/acct/agent/skills/demo",
            }
        )
        fs = _fs(acl_manager=acl_manager, agfs=agfs)

        # Ordinary user cannot manage ACL on viking://agent/skills.
        with pytest.raises(PermissionDeniedError, match="manage permission required"):
            await fs.set_acl(
                "viking://agent/skills",
                [AclEntry("user:*", AclLevel.MANAGE)],
                ctx=outsider_ctx,
            )

        # Admin delegates write to group:skill-editors; default user:* read stays inherited.
        report = await fs.grant_acl(
            "viking://agent/skills", "group:skill-editors", "write", ctx=admin_ctx
        )
        assert report["acl_mode"] == "inherit"
        assert {"principal": "group:skill-editors", "level": "write"} in report["effective_entries"]
        assert {"principal": "user:*", "level": "read"} in report["effective_entries"]

        await fs._ensure_access("viking://agent/skills/demo", editor_ctx, action=AclAction.WRITE)
        with pytest.raises(PermissionDeniedError, match="manage permission required"):
            await fs._ensure_access(
                "viking://agent/skills/demo", editor_ctx, action=AclAction.MANAGE
            )
        await fs._ensure_access("viking://agent/skills/demo", outsider_ctx, action=AclAction.READ)
        with pytest.raises(PermissionDeniedError, match="write permission required"):
            await fs._ensure_access(
                "viking://agent/skills/demo", outsider_ctx, action=AclAction.WRITE
            )

        # Admin restricts viking://agent/skills to explicit groups, cutting off user:* read.
        restricted = await fs.set_acl(
            "viking://agent/skills",
            [
                AclEntry("group:skill-admins", AclLevel.MANAGE),
                AclEntry("group:engineering", AclLevel.READ),
            ],
            acl_mode=AclMode.RESTRICTED,
            ctx=admin_ctx,
        )
        assert restricted["acl_mode"] == "restricted"
        await fs._ensure_access("viking://agent/skills/demo", manager_ctx, action=AclAction.MANAGE)
        await fs._ensure_access("viking://agent/skills/demo", reader_ctx, action=AclAction.READ)
        with pytest.raises(PermissionDeniedError, match="read permission required"):
            await fs._ensure_access(
                "viking://agent/skills/demo", outsider_ctx, action=AclAction.READ
            )

        # Delegated skill-admin can manage child skill ACLs.
        await fs.grant_acl("viking://agent/skills/demo", "user:eve", "read", ctx=manager_ctx)
        await fs._ensure_access("viking://agent/skills/demo", outsider_ctx, action=AclAction.READ)

        # Resetting ACL on viking://agent/skills restores fail-closed user:*:read default.
        reset = await fs.delete_acl("viking://agent/skills", ctx=admin_ctx)
        assert reset["acl_mode"] == "inherit"
        assert reset["direct_entries"] == []
        assert reset["effective_entries"] == [{"principal": "user:*", "level": "read"}]
        await fs._ensure_access("viking://agent/skills", outsider_ctx, action=AclAction.READ)
        with pytest.raises(PermissionDeniedError, match="write permission required"):
            await fs._ensure_access("viking://agent/skills", editor_ctx, action=AclAction.WRITE)
    finally:
        await backend.close()


@pytest.mark.asyncio
async def test_vector_search_enforces_acl_on_agent_skills(vector_backend_factory, tmp_path):
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local",
            name="context",
            dimension=4,
            path=str(tmp_path / "vec_agent_skills_filter"),
        )
    )
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        acl_manager = AclManager(backend, _AclConfigReader(True))
        backend.acl_manager = acl_manager
        admin_ctx = _ctx(Role.ADMIN, user_id="admin")
        allowed_ctx = _ctx(Role.USER, user_id="alice", group_ids=("engineering",))
        denied_ctx = _ctx(Role.USER, user_id="bob")

        await backend._upsert_many_raw(
            [
                {
                    "id": "public-skill",
                    "uri": "viking://agent/skills/public",
                    "account_id": "acct",
                    "context_type": "skill",
                    "level": 0,
                    "acl_mode": "inherit",
                    "acl_direct_grants": ["none"],
                    "acl_inherited_grants": ["1:user:*"],
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                },
                {
                    "id": "secret-skill",
                    "uri": "viking://agent/skills/secret",
                    "account_id": "acct",
                    "context_type": "skill",
                    "level": 0,
                    "acl_mode": "restricted",
                    "acl_direct_grants": ["1:group:engineering"],
                    "acl_inherited_grants": ["1:user:*"],
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [0.0, 1.0, 0.0, 0.0],
                },
            ],
            ctx=admin_ctx,
        )

        # Unscoped scroll must hide secret-skill from bob while showing it to alice and admin.
        bob_records, _ = await backend.scroll(filter=Eq("context_type", "skill"), ctx=denied_ctx)
        alice_records, _ = await backend.scroll(filter=Eq("context_type", "skill"), ctx=allowed_ctx)
        admin_records, _ = await backend.scroll(filter=Eq("context_type", "skill"), ctx=admin_ctx)
        assert [r["id"] for r in bob_records] == ["public-skill"]
        assert {r["id"] for r in alice_records} == {"public-skill", "secret-skill"}
        assert {r["id"] for r in admin_records} == {"public-skill", "secret-skill"}

        # Scoped query on parent viking://agent must also enforce ACL filter.
        scope_filter = backend._tenant_filter(
            denied_ctx,
            acl_enabled=True,
            request_filter=PathScope("uri", "viking://agent", depth=-1),
        )
        assert scope_filter == And([Eq("account_id", "acct"), acl_filter(denied_ctx, AclAction.READ)])
    finally:
        await backend.close()


@pytest.mark.asyncio
async def test_skill_processor_rejects_unauthorized_shared_skill_before_locking():
    agfs = _StubAGFS(set())
    fs = _fs(acl_manager=SimpleNamespace(is_enabled=AsyncMock(return_value=False)), agfs=agfs)
    processor = SkillProcessor(vikingdb=SimpleNamespace())
    preparation = SkillProcessingPreparation(
        skill_dict={"name": "shared-demo", "description": "demo", "content": "# demo"},
        auxiliary_files=[],
        base_path=None,
        cleanup_path=None,
        privacy=None,
    )

    with pytest.raises(PermissionDeniedError, match="write permission required"):
        await processor.process_prepared_skill(
            preparation,
            viking_fs=fs,
            ctx=_ctx(Role.USER, user_id="alice"),
            target_uri="viking://agent/skills",
        )
    assert agfs.lock_calls == []


@pytest.mark.asyncio
async def test_skill_history_respects_per_skill_acl():
    stored: dict[str, str] = {}

    class _HistoryFS:
        def __init__(self, readable_users: set[str]):
            self._readable_users = readable_users

        async def _can_access_many(self, uris, ctx, *, action):
            assert action is AclAction.READ
            return {uri: ctx.user.user_id in self._readable_users for uri in uris}

        async def read(self, uri, *, ctx):
            assert ctx.bypass_acl is True
            if uri not in stored:
                from openviking_cli.exceptions import NotFoundError

                raise NotFoundError(uri, "file")
            return stored[uri]

        async def write_file(self, uri, content, *, ctx, **_kwargs):
            assert ctx.bypass_acl is True
            stored[uri] = content

    fs = _HistoryFS(readable_users={"alice"})
    alice = _ctx(Role.USER, user_id="alice")
    bob = _ctx(Role.USER, user_id="bob")

    recorded = await record_skill_change(
        fs,
        alice,
        "viking://agent/skills/demo",
        operation="create",
        request_id="req-1",
        before_hash=None,
        after_hash="hash-1",
    )
    assert recorded["created_by"] == "alice"
    assert await read_skill_history(fs, alice, "viking://agent/skills/demo") is not None
    assert await read_skill_history(fs, bob, "viking://agent/skills/demo") is None
