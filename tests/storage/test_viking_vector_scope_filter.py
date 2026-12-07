# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import (
    AclAction,
    AclManager,
    AclMode,
    acl_allows,
    acl_filter,
)
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.expr import And, Eq, In, Or, PathScope, RawDSL
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb_adapters.opengauss_adapter import OpenGaussCollectionAdapter
from openviking.storage.viking_vector_index_backend import (
    UpsertOptions,
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


def _ctx(*, role: Role = Role.USER, actor_peer_id: str | None = None) -> RequestContext:
    return RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=role,
        actor_peer_id=actor_peer_id,
    )


def _build(
    ctx: RequestContext,
    targets: list[str] | None,
    *,
    context_type: str | None = "resource",
    extra_filter=None,
    level: list[int] | None = None,
    acl_enabled: bool = False,
):
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    return backend._build_scope_filter(
        ctx=ctx,
        context_type=context_type,
        target_directories=targets,
        extra_filter=extra_filter,
        level=level,
        acl_enabled=acl_enabled,
    )


def _tenant_filter(ctx: RequestContext, *, acl_enabled: bool = False):
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    return backend._tenant_filter(ctx, acl_enabled=acl_enabled)


class _AclConfigReader:
    def __init__(self, enabled: bool):
        self.enabled = enabled

    async def get_account(self, account_id: str, field: str):
        del account_id, field
        return SimpleNamespace(enabled=self.enabled)


class _FailingAdapter:
    mode = "local"

    def search_by_random(self, **kwargs):
        raise RuntimeError("search_by_random failed")


class _RecordingAdapter:
    mode = "local"

    def __init__(self):
        self.filter = None

    def search_by_random(self, *, filter, **kwargs):
        self.filter = filter
        return []


@pytest.mark.asyncio
@pytest.mark.parametrize("acl_enabled", [False, True])
async def test_count_prunes_only_the_visible_root_for_a_required_uri_scope(acl_enabled):
    ctx = _ctx()
    adapter = SimpleNamespace(count=AsyncMock(return_value=4))
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = AclManager(backend, _AclConfigReader(acl_enabled))
    backend._get_backend_for_context = AsyncMock(return_value=adapter)
    scope = PathScope("uri", "viking://resources/docs", depth=1)
    request = And([scope, Eq("level", 2)])

    assert await backend.count(filter=request, ctx=ctx) == 4
    account_filter = Eq("account_id", "acct")
    expected = (
        And([account_filter, acl_filter(ctx, AclAction.READ)]) if acl_enabled else account_filter
    )
    adapter.count.assert_awaited_once_with(filter=And([request, expected]))

    for unproven in (Eq("level", 2), Or([scope, Eq("level", 2)])):
        await backend.count(filter=unproven, ctx=ctx)
        assert adapter.count.await_args.kwargs["filter"] == And(
            [unproven, _tenant_filter(ctx, acl_enabled=acl_enabled)]
        )


@pytest.mark.asyncio
async def test_scroll_and_count_hide_cross_user_records(vector_backend_factory, tmp_path):
    ctx = _ctx()
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local",
            name="context",
            dimension=4,
            path=str(tmp_path / "debug_vectors"),
        )
    )
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        await backend._upsert_many_raw(
            [
                {
                    "id": "alice-memory",
                    "uri": "viking://user/alice/memories/own.md",
                    "account_id": "acct",
                    "context_type": "memory",
                    "level": 2,
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                },
                {
                    "id": "bob-memory",
                    "uri": "viking://user/bob/memories/private.md",
                    "account_id": "acct",
                    "context_type": "memory",
                    "level": 2,
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                },
            ],
            ctx=RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN),
        )

        records, next_cursor = await backend.scroll(
            filter=Eq("context_type", "memory"),
            limit=10,
            ctx=ctx,
        )
        count = await backend.count(filter=Eq("context_type", "memory"), ctx=ctx)

        assert next_cursor is None
        assert [record["id"] for record in records] == ["alice-memory"]
        assert count == 1
        own_count = await backend.count(
            filter=And([PathScope("uri", "viking://user/alice/memories"), Eq("level", 2)]),
            ctx=ctx,
        )
        other_count = await backend.count(
            filter=PathScope("uri", "viking://user/bob/memories"), ctx=ctx
        )
        assert own_count == 1
        assert other_count == 0
    finally:
        await backend.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("mode", "allowed"), [("restricted", False), ("inherit", True)])
async def test_acl_resolution_preserves_revocation_and_inheritance(
    vector_backend_factory, tmp_path, mode, allowed
):
    reader = RequestContext(user=UserIdentifier("acct", "reader"), role=Role.USER)
    admin = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    parent = "viking://resources/parent"
    target = f"{parent}/target"
    leaf = f"{target}/rules.md"
    grants = ["1:user:reader"]
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local",
            name="context",
            dimension=4,
            path=str(tmp_path / "acl_vectors"),
        )
    )
    search = {
        "ctx": reader,
        "query_vector": [1.0, 0.0, 0.0, 0.0],
        "target_directories": [target],
    }
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        backend.acl_manager = AclManager(backend, _AclConfigReader(True))
        await backend._upsert_many_raw(
            [
                {
                    "id": record_id,
                    "uri": uri,
                    "account_id": "acct",
                    "context_type": "resource",
                    "level": 2,
                    "updated_at": "2026-01-01T00:00:00Z",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                    "acl_mode": record_mode,
                    "acl_direct_grants": direct,
                    "acl_inherited_grants": inherited,
                }
                for record_id, uri, record_mode, direct, inherited in (
                    ("parent", parent, "restricted", grants, []),
                    ("dir", target, mode, grants, grants),
                    ("file", leaf, "inherit", [], grants),
                )
            ],
            ctx=admin,
        )
        assert {row["id"] for row in await backend.search_in_tenant(**search)} == {"dir", "file"}

        await backend.acl_manager.set_acl(target, [], admin)
        saved = {row["id"]: row for row in await backend.get_strict(["dir", "file"], ctx=admin)}
        assert saved["dir"]["acl_mode"] == mode
        assert saved["dir"]["acl_direct_grants"] == ["none"]
        assert saved["dir"]["acl_inherited_grants"] == grants
        assert saved["file"]["acl_direct_grants"] == ["none"]
        assert saved["file"]["acl_inherited_grants"] == (grants if allowed else ["none"])
        visible = {"dir", "file"} if allowed else set()
        assert {row["id"] for row in await backend.search_in_tenant(**search)} == visible

        # Resolution must still see a restricted record hidden from this caller.
        acl = await backend.acl_manager.resolve(leaf, reader)
        assert acl_allows(acl, reader, AclAction.READ) is allowed

        # An ordinary update must not restore revoked access or discard inheritance.
        updated = {**saved["dir"], "abstract": "updated"}
        assert await backend.upsert(updated, ctx=admin) == "dir"
        assert (await backend.get_strict(["dir"], ctx=admin))[0] == updated
        assert {row["id"] for row in await backend.search_in_tenant(**search)} == visible
    finally:
        await backend.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("visible_levels", [(), (0,), (1,), (0, 1)])
async def test_directory_acl_with_lagging_index(
    vector_backend_factory, tmp_path, monkeypatch, visible_levels
):
    admin = _ctx(role=Role.ADMIN)
    parent = "viking://resources/team"

    def store(name):
        return vector_backend_factory(
            config=VectorDBBackendConfig(
                backend="local", name="context", dimension=4, path=str(tmp_path / name)
            )
        )

    def record(uri, level):
        return {
            "id": vector_record_id(admin.account_id, uri, level),
            "uri": uri,
            "account_id": admin.account_id,
            "context_type": "resource",
            "level": level,
            "updated_at": "2026-01-01T00:00:00Z",
            "vector": [1.0, 0.0, 0.0, 0.0],
        }

    primary, index = store("primary"), store("index")
    try:
        for backend in (primary, index):
            assert await backend.create_collection(
                "context", CollectionSchemas.context_collection("context", 4)
            )
        acl = primary.acl_manager = AclManager(primary, _AclConfigReader(True))
        levels = [record(parent, level) for level in (0, 1)]
        ids = [row["id"] for row in levels]
        await primary.upsert_many(levels, ctx=admin)
        # Keep search on an older snapshot while collection reads and writes proceed.
        if visible_levels:
            await index._upsert_many_raw(
                [{**levels[level], "acl_mode": "inherit"} for level in visible_levels], ctx=admin
            )
        monkeypatch.setattr(primary, "scroll", index.scroll)

        child_ids = []
        for entries, grants, name in [
            ([{"principal": "user:reader", "level": "read"}], ["1:user:reader"], "first"),
            ([], ["none"], "second"),
        ]:
            await acl.set_acl(parent, entries, admin, acl_mode=AclMode.RESTRICTED)
            saved = await primary.get_strict(ids, ctx=admin)
            assert {row["id"]: row["acl_direct_grants"] for row in saved} == dict.fromkeys(
                ids, grants
            )
            for row in levels:
                await primary.upsert({**row, "abstract": name}, ctx=admin)
            refreshed = await primary.get_strict(ids, ctx=admin)
            assert len(refreshed) == 2
            for row in refreshed:
                assert row["abstract"] == name
                assert row["acl_mode"] == "restricted"
                assert row["acl_direct_grants"] == grants

            effective = await acl.resolve(parent, admin)
            assert effective.mode == AclMode.RESTRICTED
            assert acl.to_report(parent, effective)["direct_entries"] == entries

            child = record(f"{parent}/{name}.md", 2)
            await primary.upsert(child, ctx=admin)
            child_ids.append(child["id"])
            children = await primary.get_strict(child_ids, ctx=admin)
            assert {row["id"]: row["acl_inherited_grants"] for row in children} == dict.fromkeys(
                child_ids, grants
            )
            await index._upsert_many_raw([child], ctx=admin)

        # A newly generated overview must pick up the existing abstract's permissions.
        await primary.strict_delete([ids[1]], ctx=admin)
        await primary.refresh_directory_record(levels[1], ctx=admin, options=UpsertOptions())
        (overview,) = await primary.get_strict([ids[1]], ctx=admin)
        assert overview["acl_mode"] == "restricted"
        assert overview["acl_direct_grants"] == ["none"]

        # A successful write acknowledgement alone cannot confirm the new mode.
        monkeypatch.setattr(primary, "_upsert_many_raw", AsyncMock(return_value=ids + child_ids))
        with pytest.raises(RuntimeError, match="confirm the saved ACL"):
            await acl.set_acl(parent, [], admin, acl_mode=AclMode.INHERIT)
    finally:
        await index.close()
        await primary.close()


def test_descendant_target_elides_only_visible_root_path_filter():
    ctx = _ctx()
    target = "viking://resources/wiki/physics"

    result = _build(
        ctx,
        [target],
        extra_filter=Eq("status", "ready"),
        level=[2],
    )

    assert result == And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", target, depth=-1)]),
            Eq("status", "ready"),
            In("level", [2]),
        ]
    )

    for scoped_ctx, targets in (
        (ctx, ["viking://resources"]),
        (
            ctx,
            [
                "viking://resources/wiki/physics",
                "viking://user/alice/resources/notes",
                "viking://agent/tools",
            ],
        ),
        (
            _ctx(actor_peer_id="visitor-a"),
            ["viking://user/alice/peers/visitor-a/resources/cases"],
        ),
    ):
        assert _build(scoped_ctx, targets) == And(
            [
                Eq("context_type", "resource"),
                Eq("account_id", "acct"),
                Or([PathScope("uri", uri, depth=-1) for uri in targets]),
            ]
        )


def test_mixed_visible_and_outside_targets_keep_original_tenant_filter():
    ctx = _ctx()
    for targets in (
        ["viking://resources/wiki", "viking://upload/staged"],
        ["viking://resources-other/wiki"],
        ["viking://user"],
        None,
    ):
        expected = [Eq("context_type", "resource"), _tenant_filter(ctx)]
        if targets:
            expected.append(Or([PathScope("uri", uri, depth=-1) for uri in targets]))
        assert _build(ctx, targets) == And(expected)


@pytest.mark.asyncio
@pytest.mark.parametrize("acl_enabled", [False, True])
async def test_keywords_tenant_search_keeps_scope_with_candidate_floor(acl_enabled):
    ctx = _ctx()
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    backend._acl_enabled = AsyncMock(return_value=acl_enabled)
    tenant_backend = SimpleNamespace(search_by_keywords=AsyncMock(return_value=[]))
    backend._get_backend_for_context = AsyncMock(return_value=tenant_backend)

    await backend.search_by_keywords_in_tenant(
        ctx=ctx,
        query="OAuth token",
        context_type="resource",
        target_directories=["viking://resources/docs"],
        extra_filter=Eq("status", "ready"),
        level=[2],
        limit=5,
        keywords_args={"post_process_input_limit": 3},
    )

    kwargs = tenant_backend.search_by_keywords.await_args.kwargs
    assert kwargs["query"] == "OAuth token"
    assert kwargs["mode"] == "bm25"
    assert kwargs["fields"] == ["content"]
    assert kwargs["advance"] == {"post_process_input_limit": 5}
    assert kwargs["filter"] == _build(
        ctx,
        ["viking://resources/docs"],
        extra_filter=Eq("status", "ready"),
        level=[2],
        acl_enabled=acl_enabled,
    )


@pytest.mark.asyncio
async def test_tenant_search_enforces_visible_roots_and_shared_acl(
    vector_backend_factory, tmp_path
):
    ctx = _ctx()
    own_uri = "viking://user/alice/resources/notes"
    cross_user_uri = "viking://user/bob/resources/notes"
    legacy_modes: dict[str, dict[str, str | None]] = {
        "absent": {},
        "null": {"acl_mode": None},
        "none": {"acl_mode": "none"},
    }
    legacy_ids = {f"legacy-{name}" for name in legacy_modes}
    records: list[dict[str, Any]] = [
        {
            "id": "own",
            "uri": own_uri,
            "account_id": "acct",
            "context_type": "resource",
            "search_tags": ["memory_type=events"],
        },
        {
            "id": "cross-user",
            "uri": cross_user_uri,
            "account_id": "acct",
            "context_type": "resource",
            "search_tags": ["memory_type=events"],
        },
        {
            "id": "legacy-shared",
            "uri": "viking://agent/workflows/daily.md",
            "account_id": "acct",
            "context_type": "resource",
        },
        *[
            {
                **mode,
                "id": f"legacy-{name}",
                "uri": f"viking://resources/legacy-{name}.md",
                "account_id": "acct",
                "context_type": "resource",
            }
            for name, mode in legacy_modes.items()
        ],
        {
            "id": "direct-shared",
            "uri": "viking://resources/direct.md",
            "account_id": "acct",
            "context_type": "resource",
            "acl_mode": "inherit",
            "search_tags": ["memory_type=events"],
            "acl_direct_grants": ["1:user:alice"],
        },
        {
            "id": "inherited-shared",
            "uri": "viking://resources/inherited.md",
            "account_id": "acct",
            "context_type": "resource",
            "acl_mode": "inherit",
            "acl_inherited_grants": ["7:user:*"],
        },
        {
            "id": "restricted-inherited-shared",
            "uri": "viking://resources/restricted-inherited.md",
            "account_id": "acct",
            "context_type": "resource",
            "acl_mode": "restricted",
            "acl_inherited_grants": ["7:user:*"],
        },
        {
            "id": "restricted-direct-shared",
            "uri": "viking://resources/restricted-direct.md",
            "account_id": "acct",
            "context_type": "resource",
            "acl_mode": "restricted",
            "search_tags": ["memory_type=events"],
            "acl_direct_grants": ["1:user:alice"],
            "acl_inherited_grants": ["7:user:bob"],
        },
        {
            "id": "denied-shared",
            "uri": "viking://resources/finance/denied.md",
            "account_id": "acct",
            "context_type": "resource",
            "acl_mode": "inherit",
            "search_tags": ["memory_type=events"],
            "acl_direct_grants": [],
            "acl_inherited_grants": ["3:group:finance"],
        },
        {
            "id": "foreign-account",
            "uri": "viking://resources/foreign.md",
            "account_id": "other",
            "context_type": "resource",
            "acl_mode": "restricted",
            "acl_direct_grants": [],
        },
    ]

    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local", name="context", dimension=4, path=str(tmp_path / "vectors")
        )
    )
    try:
        schema = CollectionSchemas.context_collection("context", 4)
        # Exercise genuinely absent/null fields without a schema default filling them in.
        next(field for field in schema["Fields"] if field["FieldName"] == "acl_mode").pop(
            "DefaultValue"
        )
        assert await backend.create_collection("context", schema)
        acl_config = _AclConfigReader(True)
        backend.acl_manager = AclManager(backend, acl_config)
        for record in records:
            record_ctx = RequestContext(
                user=UserIdentifier(record["account_id"], ctx.user.user_id), role=Role.ADMIN
            )
            await backend._upsert_many_raw(
                [
                    {
                        **record,
                        "level": 2,
                        "updated_at": "2026-01-01T00:00:00Z",
                        "vector": [1.0, 0.0, 0.0, 0.0],
                    }
                ],
                ctx=record_ctx,
            )

        resource_scope = And([PathScope("uri", "viking://resources"), Eq("level", 2)])
        assert await backend.count(filter=resource_scope, ctx=ctx) == len(legacy_ids) + 3

        # The same ACL predicate supports existence checks for read, write and manage.
        finance_ctx = RequestContext(user=ctx.user, role=ctx.role, group_ids=("finance",))
        account_backend = await backend.get_account_backend(ctx.account_id)
        restricted = {"restricted-inherited-shared"}
        read_only = {"direct-shared", "restricted-direct-shared"}
        for action, expected in (
            (AclAction.READ, restricted),
            (AclAction.WRITE, restricted | read_only),
            (AclAction.MANAGE, restricted | read_only | {"denied-shared"}),
        ):
            denied = await account_backend.strict_query(
                filter=And(
                    [
                        Eq("account_id", ctx.account_id),
                        PathScope("uri", "viking://resources", depth=-1),
                        acl_filter(finance_ctx, action, denied=True),
                    ]
                ),
                limit=100,
                output_fields=["id"],
            )
            assert {record["id"] for record in denied} == expected

        decay = {
            "limit": 100,
            "events_time_decay_protection": "0",
            "request_now": datetime(2026, 1, 8, tzinfo=timezone.utc),
        }
        visible = await backend.search_in_tenant(
            ctx=ctx,
            query_vector=[1.0, 0.0, 0.0, 0.0],
            context_type="resource",
            **decay,
        )
        cross_user_only = await backend.search_in_tenant(
            ctx=ctx,
            query_vector=[1.0, 0.0, 0.0, 0.0],
            context_type="resource",
            **decay,
            target_directories=[cross_user_uri],
        )
        internal = await backend.search_in_tenant(
            ctx=RequestContext(
                user=ctx.user,
                role=ctx.role,
                bypass_acl=True,
            ),
            query_vector=[1.0, 0.0, 0.0, 0.0],
            context_type="resource",
            **decay,
        )
        finance = await backend.search_in_tenant(
            ctx=RequestContext(user=ctx.user, role=ctx.role, group_ids=("finance",)),
            query_vector=[1.0, 0.0, 0.0, 0.0],
            context_type="resource",
            **decay,
            target_directories=["viking://resources/finance"],
        )
        assert [record["id"] for record in finance] == ["denied-shared"]

        allowed_ids = legacy_ids | {
            "own",
            "legacy-shared",
            "direct-shared",
            "inherited-shared",
            "restricted-direct-shared",
        }
        assert {record["id"] for record in visible} == allowed_ids
        assert {
            record["id"] for record in await backend.search_by_random(ctx=ctx, limit=100)
        } == allowed_ids
        by_id = {record["id"]: record for record in visible}
        assert by_id["own"]["_score"] == pytest.approx(0.5)
        assert by_id["own"]["_origin_score"] == pytest.approx(1.0)
        assert by_id["legacy-shared"]["_score"] == pytest.approx(1.0)
        assert "_time_score" not in by_id["legacy-shared"]
        assert cross_user_only == []
        unrestricted_ids = allowed_ids | {"restricted-inherited-shared", "denied-shared"}
        assert {record["id"] for record in internal} == unrestricted_ids | {"cross-user"}

        acl_config.enabled = False
        assert await backend.count(filter=resource_scope, ctx=ctx) == len(legacy_ids) + 5
        shared = await backend.search_in_tenant(
            ctx=ctx,
            query_vector=[1.0, 0.0, 0.0, 0.0],
            context_type="resource",
            **decay,
        )
        assert {record["id"] for record in shared} == unrestricted_ids
        assert {
            record["id"] for record in await backend.search_by_random(ctx=ctx, limit=100)
        } == unrestricted_ids

    finally:
        await backend.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("distributed", [False, True], ids=["standalone", "distributed"])
async def test_tenant_search_preserves_raw_scope_across_decay_routes(distributed):
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    adapter = object.__new__(OpenGaussCollectionAdapter)
    adapter._distributed = distributed
    account = SimpleNamespace(_adapter=adapter, query=AsyncMock())
    backend._get_backend_for_context = AsyncMock(return_value=account)
    ctx = _ctx()
    raw_filter = {"op": "must", "field": "search_tags", "conds": ["team=search"]}
    options = {
        "ctx": ctx,
        "query_vector": [1.0],
        "context_type": "resource",
        "level": [0, 1],
        "target_directories": ["viking://resources/wiki"],
        "extra_filter": raw_filter,
        "limit": 1,
        "offset": 1,
    }
    scope = And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", "viking://resources/wiki", depth=-1)]),
            RawDSL(raw_filter),
            In("level", [0, 1]),
        ]
    )
    ordinary = [{"id": "ordinary", "_score": 0.7}]
    account.query.return_value = ordinary
    unmodified = await backend.search_in_tenant(**options)
    call = account.query.await_args.kwargs
    assert account.query.await_count == 1
    assert call["filter"] == scope
    assert (call["limit"], call["offset"]) == (1, 1)
    assert "advance" not in call

    account.query.reset_mock()
    event = {"id": "event", "_score": 0.4, "_origin_score": 0.8, "_time_score": 0.5}

    async def recall(**kwargs):
        return [event] if kwargs.get("advance") else ordinary

    account.query.side_effect = recall
    result = await backend.search_in_tenant(**options, events_time_decay_protection="30d")
    if distributed:
        account.query.assert_awaited_once_with(**call)
        assert result == unmodified
        return

    calls = [call.kwargs for call in account.query.await_args_list]
    assert len(calls) == 2
    other = next(call for call in calls if "advance" not in call)
    events = next(call for call in calls if "advance" in call)
    assert other["filter"] == And(
        [scope, RawDSL({"op": "must_not", "field": "search_tags", "conds": ["memory_type=events"]})]
    )
    assert events["filter"] == And([scope, Eq("search_tags", "memory_type=events")])
    assert (other["limit"], events["limit"], other["offset"], events["offset"]) == (2, 2, 0, 0)
    assert result == [event]


def test_root_role_keeps_existing_target_only_behavior():
    ctx = _ctx(role=Role.ROOT)
    target = "viking://resources/wiki"

    assert _build(ctx, [target]) == And(
        [
            Eq("context_type", "resource"),
            Or([PathScope("uri", target, depth=-1)]),
        ]
    )


@pytest.mark.asyncio
async def test_search_by_random_propagates_adapter_errors():
    backend = _SingleAccountBackend(VectorDBBackendConfig(), None, _FailingAdapter())

    with pytest.raises(RuntimeError, match="search_by_random failed"):
        await backend.search_by_random(filter=Eq("uri", "viking://resources/a.md"))


@pytest.mark.asyncio
async def test_search_by_random_reuses_account_filter_for_raw_dsl():
    adapter = _RecordingAdapter()
    backend = _SingleAccountBackend(VectorDBBackendConfig(), "acct", adapter)
    raw_filter = {"op": "must", "field": "uri", "conds": ["viking://resources"]}

    await backend.search_by_random(filter=raw_filter)

    assert adapter.filter == And([Eq("account_id", "acct"), RawDSL(raw_filter)])
