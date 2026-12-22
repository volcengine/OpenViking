# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Contract tests for the runtime configuration system.

Cluster and account are two independent config models. These tests exercise the
smallest meaningful public contracts across both:

- ``RuntimeField`` opt-in and path collection, cluster-vs-account scope by model.
- Three-state PATCH merge and structural validation (mutable / create-only /
  read-only).
- The manager's account loading, atomic multi-field publish, cluster/account
  publish isolation, consumer gating, and idle eviction.
- Account field lookup with automatic loading and cluster fallback.
- The file source's legacy-plaintext read / magic-write behaviour.
"""

from __future__ import annotations

import asyncio
from typing import Optional

import pytest
from pydantic import BaseModel, Field

from openviking.config import (
    AccountConfig,
    ConfigChangeReason,
    ConfigScope,
    RuntimeConfigManager,
    ScopeKind,
)
from openviking.config.merge import apply_three_state_patch
from openviking.config.source import FileConfigSource, MemoryConfigSource, create_config_source
from openviking.config.source.base import ConfigSourceContext
from openviking.config.validate import ConfigPatchError, validate_patch
from openviking_cli.utils.config.runtime_field import (
    RuntimeField,
    collect_frozen_paths,
    collect_runtime_field_paths,
    fallback_of,
    is_dynamic,
    is_runtime_field,
)

# -- test config models -------------------------------------------------------


class VLMSection(BaseModel):
    model: Optional[str] = RuntimeField(default=None)
    temperature: float = Field(default=0.0)  # plain Field -> immutable
    model_config = {"extra": "forbid"}


class MemorySection(BaseModel):
    extraction_enabled: bool = RuntimeField(default=True)
    model_config = {"extra": "forbid"}


class SwitchSection(BaseModel):
    enabled: bool = RuntimeField()
    model_config = {"extra": "forbid"}


class ClusterConfig(BaseModel):
    """Stand-in cluster model: one mutable section, one locked section."""

    vlm: VLMSection = RuntimeField(default_factory=VLMSection)
    memory: MemorySection = RuntimeField(default_factory=MemorySection)
    server: VLMSection = Field(default_factory=VLMSection)  # locked section
    model_config = {"extra": "forbid"}


class AccountModel(BaseModel):
    """Stand-in sparse account model used by the manager tests."""

    vlm: Optional[VLMSection] = RuntimeField(default=None, fallback="vlm")
    memory: Optional[MemorySection] = RuntimeField(default=None, fallback="memory")
    switch: Optional[SwitchSection] = RuntimeField(default=None)
    model_config = {"extra": "forbid"}


class NestedFrozenChild(BaseModel):
    frozen: str = RuntimeField(default="", dynamic=False)


class NestedFrozenRoot(BaseModel):
    child: NestedFrozenChild = RuntimeField(default_factory=NestedFrozenChild)


def _build_cluster(old: ClusterConfig, cluster_override: dict) -> ClusterConfig:
    """Rebuild the cluster config from its immutable base + sparse override."""
    return ClusterConfig(**apply_three_state_patch(old.model_dump(), cluster_override))


def _build_account(override: Optional[dict]) -> AccountModel:
    """Construct (and validate) the sparse account model from its override."""
    return AccountModel(**(override or {}))


def _make_manager(source) -> tuple[RuntimeConfigManager, dict]:
    holder = {"config": ClusterConfig()}
    manager = RuntimeConfigManager(
        source,
        base_config=holder["config"],
        get_config=lambda: holder["config"],
        set_config=lambda c: holder.__setitem__("config", c),
        build_config=_build_cluster,
        build_account=_build_account,
        validate_request=lambda patch, account, creating: validate_patch(
            AccountModel if account else ClusterConfig, patch, creating=creating
        ),
    )
    return manager, holder


# -- RuntimeField / path collection -------------------------------------------


def test_account_selector_captures_fallback_pair_and_rejects_async():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        await manager.initialize()
        await manager.patch_cluster({"vlm": {"model": "cluster"}})
        await manager.patch_account("a", {"memory": {"extraction_enabled": False}})
        selected = await manager.resolve_account(
            "a", lambda view: (view.get("vlm"), view.get("memory"), view.get("switch"))
        )
        await manager.patch_cluster({"vlm": {"model": "new"}})
        assert selected[0].model == "cluster"
        assert selected[1].extraction_enabled is False
        assert selected[2] is None
        assert (await manager.get_account("a", "vlm")).model == "new"

        async def invalid(view):
            return view.get("vlm")

        with pytest.raises(TypeError, match="synchronous"):
            await manager.resolve_account("a", invalid)

    asyncio.run(run())


def test_restore_retries_failed_consumer_on_identical_snapshot():
    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        await manager.initialize()
        calls = []

        async def consumer(event):
            calls.append(event)
            if len(calls) == 1:
                raise OSError("refresh failed")

        manager.add_update_consumer(scope=ScopeKind.ACCOUNT, sections={"vlm"}, consumer=consumer)
        snapshot = {"memory": {"extraction_enabled": False}}
        with pytest.raises(OSError, match="refresh failed"):
            await manager.restore_account_settings("a", snapshot)
        assert await manager.get_settings(ConfigScope.account("a")) == snapshot
        await manager.restore_account_settings("a", snapshot)
        assert len(calls) == 2
        assert "vlm" in calls[1].changed_sections
        assert calls[1].old_config == calls[1].new_config
        assert (await manager.get_account("a", "memory")).extraction_enabled is False

    asyncio.run(run())


def test_runtime_field_paths_scope_by_model():
    all_paths = collect_runtime_field_paths(ClusterConfig)
    assert ("vlm", "model") in all_paths
    assert ("memory", "extraction_enabled") in all_paths
    # plain Field leaf and plain Field section are never mutable
    assert ("vlm", "temperature") not in all_paths
    assert not any(p[0] == "server" for p in all_paths)

    assert is_dynamic(ClusterConfig.model_fields["vlm"])
    assert not is_runtime_field(ClusterConfig.model_fields["server"])


def test_real_openviking_config_exposes_no_mutable_path():
    """Existing OpenVikingConfig fields opted into the surface are dynamic RuntimeFields."""
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    # Agent Evolution is the current cluster runtime surface. Other existing
    # cluster fields remain startup-only and use plain Field.
    surface = collect_runtime_field_paths(OpenVikingConfig)
    assert ("agent_evolution",) in surface
    assert not any(p[0] == "feishu" for p in surface)
    assert ("vlm",) not in surface
    assert not any(p[0] == "rerank" for p in surface)
    assert is_dynamic(OpenVikingConfig.model_fields["agent_evolution"])
    assert not is_runtime_field(OpenVikingConfig.model_fields["feishu"])
    assert not is_runtime_field(OpenVikingConfig.model_fields["memory"])
    assert not is_runtime_field(OpenVikingConfig.model_fields["vlm"])
    assert not is_runtime_field(OpenVikingConfig.model_fields["rerank"])
    # Static cluster sections are rejected by the dynamic PATCH API.
    with pytest.raises(ConfigPatchError):
        validate_patch(OpenVikingConfig, {"vlm": {"model": "m"}})
    with pytest.raises(ConfigPatchError):
        validate_patch(OpenVikingConfig, {"rerank": {"enabled": True}})
    with pytest.raises(ConfigPatchError):
        validate_patch(OpenVikingConfig, {"enable_default_resources": False})


@pytest.mark.parametrize(
    "values",
    [
        {},
        {"enable_default_resources": False},
        {"enable_default_resources": False, "embedding": None, "storage": {"vectordb": None}},
    ],
)
def test_default_resources_survive_config_round_trip(values):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    config = OpenVikingConfig.from_dict(values)
    restored = OpenVikingConfig.from_dict(config.to_dict())
    assert restored.enable_default_resources == values.get("enable_default_resources", True)
    if not restored.enable_default_resources:
        assert restored.embedding.dense is None
        assert restored.embedding.sparse is None
        assert restored.embedding.hybrid is None
        assert restored.storage.vectordb is None
    else:
        assert restored.embedding.dense is not None
        assert restored.storage.vectordb is not None
        assert restored.embedding.dense.provider == "local"
        assert restored.storage.vectordb.backend == "local"


@pytest.mark.parametrize("missing", ["vlm", "embedding", "vectordb"])
async def test_account_creation_requires_effective_resources(missing):
    from openviking.config.binding import manager_over_source
    from openviking_cli.utils.config import set_openviking_config
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    values = {
        "enable_default_resources": False,
        "vlm": {"provider": "openai", "model": "vlm", "api_key": "key"},
        "embedding": {
            "dense": {"provider": "openai", "model": "embedding", "api_key": "key", "dimension": 4}
        },
        "storage": {"vectordb": {"backend": "local"}},
    }
    if missing == "vectordb":
        values.pop("storage")
    else:
        values.pop(missing)
    cluster = OpenVikingConfig.from_dict(values)
    set_openviking_config(cluster)
    source = MemoryConfigSource()
    manager = manager_over_source(source, base_config=cluster)
    try:
        await manager.initialize()
        with pytest.raises(ValueError, match=missing if missing != "vlm" else "VLM"):
            await manager.patch_account("new", {}, creating=True)
        assert await source.load(ConfigScope.account("new")) is None
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_cluster_rebuild_preserves_explicit_and_default_field_semantics():
    from openviking.config.binding import _build_cluster
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    base = OpenVikingConfig.from_dict(
        {
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "text-embedding-3-small",
                    "api_key": "test-key",
                }
            }
        }
    )
    assert "input" not in base.embedding.dense.model_fields_set

    rebuilt = _build_cluster(base, {"agent_evolution": {"enabled": True}})
    assert rebuilt.embedding.dense.input == "multimodal"
    assert "input" not in rebuilt.embedding.dense.model_fields_set

    explicit = OpenVikingConfig.from_dict(
        {
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "text-embedding-3-small",
                    "api_key": "test-key",
                    "input": "multimodal",
                }
            }
        }
    )
    rebuilt_explicit = _build_cluster(
        explicit,
        {"agent_evolution": {"enabled": True}},
    )
    assert "input" in rebuilt_explicit.embedding.dense.model_fields_set


def test_account_patch_keeps_sparse_explicit_field_semantics():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        await manager.patch_account("ov-a", {"vlm": {"model": "account-model"}})

        account = manager._accounts["ov-a"].config
        assert account.model_fields_set == {"vlm"}
        assert account.vlm.model_fields_set == {"model"}
        assert "temperature" not in account.vlm.model_fields_set

    asyncio.run(run())


def test_collect_frozen_paths_includes_nested_create_only_fields():
    assert collect_frozen_paths(NestedFrozenRoot) == {("child", "frozen")}
    with pytest.raises(ConfigPatchError, match="child.frozen"):
        validate_patch(NestedFrozenRoot, {"child": {"frozen": "changed"}})
    with pytest.raises(ConfigPatchError, match="child.frozen"):
        validate_patch(NestedFrozenRoot, {"child": None})
    validate_patch(NestedFrozenRoot, {"child": {"frozen": "initial"}}, creating=True)
    validate_patch(NestedFrozenRoot, {"child": None}, creating=True)


# -- PATCH request validation -------------------------------------------------


def test_validate_patch_accepts_mutable_paths_and_none_delete():
    validate_patch(ClusterConfig, {"vlm": {"model": "m"}})
    validate_patch(ClusterConfig, {"vlm": {"model": None}})
    validate_patch(ClusterConfig, {"memory": {"extraction_enabled": False}})
    validate_patch(ClusterConfig, {"memory": None})


def test_validate_patch_rejects_section_delete_with_locked_descendant():
    with pytest.raises(ConfigPatchError, match="vlm.temperature"):
        validate_patch(ClusterConfig, {"vlm": None})


def test_validate_patch_rejects_locked_field_and_section():
    with pytest.raises(ConfigPatchError):
        validate_patch(ClusterConfig, {"vlm": {"temperature": 1.0}})  # locked leaf
    with pytest.raises(ConfigPatchError):
        validate_patch(ClusterConfig, {"server": {"model": "x"}})  # locked section
    with pytest.raises(ConfigPatchError):
        validate_patch(ClusterConfig, {"unknown": {}})  # unknown top-level


def test_validate_patch_scope_confined_by_model():
    # AccountModel has no `server`; the same patch that is valid against a cluster
    # model with `memory` is rejected once fields aren't on the account model.
    validate_patch(AccountModel, {"vlm": {"model": "m"}})
    with pytest.raises(ConfigPatchError):
        validate_patch(AccountModel, {"server": {"model": "m"}})


# -- three-state merge --------------------------------------------------------


def test_three_state_patch_semantics():
    current = {"vlm": {"model": "old", "temperature": 1.0}, "memory": {"extraction_enabled": True}}
    patched = apply_three_state_patch(
        current,
        {"vlm": {"model": "new", "temperature": None}, "memory": None},
    )
    assert patched == {"vlm": {"model": "new"}}
    assert current["vlm"]["temperature"] == 1.0  # inputs untouched (pure function)


def test_nested_delete_preserves_parent_existence():
    delete_leaf = {"memory": {"extraction_enabled": None}}

    # Deleting a missing child must not create its missing parent.
    assert apply_three_state_patch({}, delete_leaf) == {}

    # Deleting the final child preserves an already explicit parent.
    assert apply_three_state_patch(
        {"memory": {"extraction_enabled": False}},
        delete_leaf,
    ) == {"memory": {}}

    # Siblings remain, and only a parent-level null removes the parent.
    assert apply_three_state_patch(
        {"memory": {"extraction_enabled": False, "output_language": "zh"}},
        delete_leaf,
    ) == {"memory": {"output_language": "zh"}}
    assert apply_three_state_patch({"memory": {}}, {"memory": None}) == {}

    # An explicitly empty object is different from a delete-only child patch.
    assert apply_three_state_patch({}, {"memory": {}}) == {"memory": {}}


# -- manager: cluster PATCH ---------------------------------------------------


def test_cluster_patch_publishes_and_notifies_consumer():
    async def run():
        manager, holder = _make_manager(MemoryConfigSource())
        seen = []

        async def consumer(event):
            seen.append((event.scope.key, event.changed_sections, event.new_config.vlm.model))

        manager.add_update_consumer(
            scope=ScopeKind.CLUSTER,
            sections={"vlm"},
            consumer=consumer,
        )
        event = await manager.patch_cluster({"vlm": {"model": "gpt-x"}})

        assert seen == [(None, frozenset({"vlm"}), "gpt-x")]
        assert event.reason is ConfigChangeReason.UPDATE
        assert "vlm" in event.changed_sections
        assert holder["config"].vlm.model == "gpt-x"

        # patching a locked field is rejected and publishes nothing
        before = holder["config"]
        with pytest.raises(ConfigPatchError):
            await manager.patch_cluster({"server": {"model": "nope"}})
        assert holder["config"] is before
        assert len(seen) == 1

    asyncio.run(run())


def test_cluster_patch_reset_rebuilds_from_startup_baseline():
    async def run():
        source = MemoryConfigSource()
        manager, holder = _make_manager(source)

        await manager.patch_cluster({"memory": {"extraction_enabled": False}})
        assert not holder["config"].memory.extraction_enabled

        await manager.patch_cluster({"memory": None})
        assert await source.load(ConfigScope.cluster()) == {}
        assert holder["config"].memory.extraction_enabled

    asyncio.run(run())


def test_multi_field_patch_publishes_atomically():
    async def run():
        manager, holder = _make_manager(MemoryConfigSource())
        seen = []

        async def consumer(event):
            cfg = event.new_config  # fully published by the time a consumer runs
            seen.append((cfg.memory.extraction_enabled, cfg.vlm.model))

        manager.add_update_consumer(
            scope=ScopeKind.CLUSTER,
            sections={"vlm", "memory"},
            consumer=consumer,
        )
        await manager.patch_cluster(
            {"vlm": {"model": "m2"}, "memory": {"extraction_enabled": False}}
        )
        assert seen == [(False, "m2")]

    asyncio.run(run())


def test_invalid_patch_does_not_persist_or_publish():
    async def run():
        source = MemoryConfigSource()
        manager, holder = _make_manager(source)
        before = holder["config"]
        with pytest.raises(ValueError):
            await manager.patch_cluster({"vlm": {"model": 123, "temperature": "bad"}})
        # temperature is locked -> ConfigPatchError before any persist
        assert holder["config"] is before
        assert await source.load(ConfigScope.cluster()) is None

    asyncio.run(run())


# -- manager: account loading + PATCH -----------------------------------------


def test_get_account_auto_loads_missing_override_and_resolves_fallback():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        vlm = await manager.get_account("ov-a", "vlm")
        assert "ov-a" in manager._accounts
        assert vlm.model is None

    asyncio.run(run())


def test_get_account_rejects_unknown_field():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        with pytest.raises(AttributeError):
            await manager.get_account("ov-a", "unknown")

    asyncio.run(run())


def test_account_patch_sets_override_and_publishes():
    source = MemoryConfigSource()
    manager, holder = _make_manager(source)
    asyncio.run(manager.initialize())

    async def run():
        await asyncio.gather(
            asyncio.to_thread(
                lambda: asyncio.run(manager.patch_account("ov-a", {"vlm": {"model": "account"}}))
            ),
            asyncio.to_thread(
                lambda: asyncio.run(
                    manager.patch_account("ov-a", {"memory": {"extraction_enabled": False}})
                )
            ),
        )
        assert await source.load(ConfigScope.account("ov-a")) == {
            "vlm": {"model": "account"},
            "memory": {"extraction_enabled": False},
        }
        assert (await manager.get_account("ov-a", "vlm")).model == "account"
        assert (await manager.get_account("ov-a", "memory")).extraction_enabled is False
        assert (await manager.get_account("ov-b", "vlm")).model is None
        assert holder["config"].vlm.model is None

    asyncio.run(run())


def test_account_storage_wait_does_not_block_unrelated_account_load():
    class BlockingSource(MemoryConfigSource):
        def __init__(self):
            super().__init__()
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def update(self, scope, mutate):
            if scope == ConfigScope.account("ov-a"):
                self.started.set()
                await self.release.wait()
            return await super().update(scope, mutate)

    async def run():
        source = BlockingSource()
        manager, _ = _make_manager(source)
        patch = asyncio.create_task(manager.patch_account("ov-a", {"vlm": {"model": "slow"}}))
        await source.started.wait()

        other = asyncio.create_task(manager.get_account("ov-b", "vlm"))
        assert (await asyncio.wait_for(other, timeout=1)).model is None

        source.release.set()
        await patch

    asyncio.run(run())


def test_refresh_picks_up_out_of_band_write():
    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        reasons = []

        async def consumer(event):
            reasons.append(event.reason)

        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"vlm"},
            consumer=consumer,
        )
        await manager.get_account("ov-a", "vlm")
        # A different writer mutates the same override file directly, bypassing
        # the manager; the periodic refresh re-reads and republishes.
        await source.update(ConfigScope.account("ov-a"), lambda _: {"vlm": {"model": "oob"}})
        await manager.refresh_once()
        assert reasons == [ConfigChangeReason.UPDATE]
        assert (await manager.get_account("ov-a", "vlm")).model == "oob"

    asyncio.run(run())


def test_refresh_does_not_resurrect_unloaded_account():
    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        await source.update(ConfigScope.account("ov-x"), lambda _: {"vlm": {"model": "x"}})
        # Never loaded: refresh must not create the cache entry (no implicit load).
        await manager.refresh_once()
        assert "ov-x" not in manager._accounts

    asyncio.run(run())


def test_patch_waits_for_matching_consumers_and_filters_registration():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        release = asyncio.Event()
        started = asyncio.Event()
        seen = []

        async def matching(event):
            seen.append(event.new_config.vlm.model)
            started.set()
            await release.wait()

        async def wrong_scope(event):
            seen.append("wrong-scope")

        async def wrong_section(event):
            seen.append("wrong-section")

        manager.add_update_consumer(
            scope=ScopeKind.CLUSTER,
            sections={"vlm"},
            consumer=matching,
        )
        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"vlm"},
            consumer=wrong_scope,
        )
        manager.add_update_consumer(
            scope=ScopeKind.CLUSTER,
            sections={"memory"},
            consumer=wrong_section,
        )
        patch_task = asyncio.create_task(manager.patch_cluster({"vlm": {"model": "first"}}))
        await started.wait()
        later = asyncio.create_task(manager.patch_cluster({"vlm": {"model": "second"}}))
        while (await manager.get_settings(ConfigScope.cluster())).get("vlm", {}).get(
            "model"
        ) != "second":
            await asyncio.sleep(0)
        assert not patch_task.done() and not later.done()
        assert seen == ["first"]
        release.set()
        await asyncio.gather(patch_task, later)
        assert seen == ["first", "second"]

    asyncio.run(run())


def test_idle_evict_notifies_all_account_consumers(monkeypatch):
    import time

    clock = [100.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        reasons = []
        lifecycle_reasons = []

        async def consumer(event):
            reasons.append(event.reason)

        async def lifecycle_consumer(event):
            lifecycle_reasons.append(event.reason)

        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"vlm"},
            consumer=consumer,
        )
        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"switch"},
            consumer=lifecycle_consumer,
        )
        await manager.get_account("ov-a", "vlm")
        await manager.patch_account("ov-a", {"vlm": {"model": "a"}})
        clock[0] += 24 * 60 * 60 + 1
        await manager.refresh_once()

        assert reasons == [
            ConfigChangeReason.UPDATE,
            ConfigChangeReason.EVICT,
        ]
        assert lifecycle_reasons == [ConfigChangeReason.EVICT]
        assert (await manager.get_account("ov-a", "vlm")).model == "a"
        assert await source.load(ConfigScope.account("ov-a")) == {"vlm": {"model": "a"}}

    asyncio.run(run())


def test_delete_account_clears_source_cache_and_notifies_consumers():
    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        reasons = []

        async def consumer(event):
            reasons.append(event.reason)

        manager.add_update_consumer(
            scope=ScopeKind.ACCOUNT,
            sections={"vlm"},
            consumer=consumer,
        )
        await manager.patch_account("ov-a", {"vlm": {"model": "old"}})
        assert (await manager.get_account("ov-a", "vlm")).model == "old"

        await manager.delete_account("ov-a")
        assert await source.load(ConfigScope.account("ov-a")) is None
        assert "ov-a" not in manager._accounts
        assert reasons == [ConfigChangeReason.UPDATE, ConfigChangeReason.EVICT]

        # Reusing the account ID starts from a clean scope.
        assert (await manager.get_account("ov-a", "vlm")).model is None

    asyncio.run(run())


def test_refresh_does_not_keep_idle_accounts_alive(monkeypatch):
    import time

    clock = [100.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        await manager.get_account("ov-a", "vlm")
        clock[0] += 24 * 60 * 60 + 1  # idle past the eviction TTL
        await manager.refresh_once()  # evicts the idle account
        assert "ov-a" not in manager._accounts
        assert (await manager.get_account("ov-a", "vlm")).model is None
        assert "ov-a" in manager._accounts

    asyncio.run(run())


def test_refresh_retries_failed_load_without_another_storage_change():
    class FlakySource(MemoryConfigSource):
        fail_scope = None

        async def load(self, scope):
            if self.fail_scope is not None and scope == self.fail_scope:
                self.fail_scope = None
                raise OSError("temporary read failure")
            return await super().load(scope)

    async def run():
        source = FlakySource()
        manager, _ = _make_manager(source)
        await manager.get_account("ov-a", "vlm")
        await source.update(ConfigScope.account("ov-a"), lambda _: {"vlm": {"model": "new"}})
        source.fail_scope = ConfigScope.account("ov-a")
        await manager.refresh_once()
        assert (await manager.get_account("ov-a", "vlm")).model is None
        await manager.refresh_once()
        assert (await manager.get_account("ov-a", "vlm")).model == "new"

    asyncio.run(run())


def test_refresh_does_not_resurrect_evicted_account():
    async def run():
        source = MemoryConfigSource()
        manager, _ = _make_manager(source)
        # never loaded; a stray storage change must not create the account
        await source.update(ConfigScope.account("ov-x"), lambda _: {"vlm": {"model": "x"}})
        await manager.refresh_once()
        assert "ov-x" not in manager._accounts

    asyncio.run(run())


# -- AccountConfig field attributes + manager fallback ------------------------


async def test_account_runtime_binding_and_updates_are_isolated():
    from openviking.config.binding import manager_over_source
    from openviking.config.generation import (
        get_memory_extraction_enabled,
        get_output_language_override,
    )
    from openviking.config.vector import AccountVectorConfigResolver
    from openviking.config.vlm import AccountVLMProvider
    from openviking_cli.utils.config import set_openviking_config
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    cluster = OpenVikingConfig.from_dict(
        {
            "enable_default_resources": False,
            "storage": {"vectordb": {"backend": "local"}},
            "output_language_override": "en",
            "memory": {"extraction_enabled": False},
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "cluster",
                    "dimension": 4,
                    "api_key": "cluster-secret",
                    "api_base": "https://cluster.invalid/v1",
                }
            },
            "vlm": {"provider": "openai", "model": "cluster-vlm", "api_key": "cluster-secret"},
        }
    )
    set_openviking_config(cluster)
    source = MemoryConfigSource()
    manager = manager_over_source(source, base_config=cluster)
    resolver = AccountVectorConfigResolver(manager)
    credential = {
        "provider": "openai",
        "api_key": "account-secret",
        "api_base": "https://account.invalid/v1",
        "cost_bearer": "ov",
    }
    settings = {
        "output_language_override": "",
        "memory": {},
        "embedding": {"dense": {"model": "account", "dimension": 8, "credentials": [credential]}},
        "vectordb": {
            "backend": "http",
            "url": "http://account-vectors.invalid",
            "name": "account",
            "index_name": "default",
            "dimension": 8,
        },
        "vlm": {"model": "account-vlm", "credentials": [credential]},
    }
    try:
        await manager.initialize()
        with pytest.raises(ValueError, match="dimension"):
            await manager.patch_account(
                "a",
                {**settings, "vectordb": {**settings["vectordb"], "dimension": 4}},
                creating=True,
            )
        assert await source.load(ConfigScope.account("a")) is None
        await manager.patch_account("a", settings, creating=True)
        assert await get_output_language_override(manager, "a") == ""
        assert await get_memory_extraction_enabled(manager, "a") is True
        assert await get_output_language_override(manager, "b") == "en"
        assert await get_memory_extraction_enabled(manager, "b") is False
        account = await resolver.resolve("a")
        assert account.dedicated_vectordb and account.vectordb.dimension == 8
        assert account.embedding.dense.credentials[0].api_key == "account-secret"
        assert account.embedding.dense.credentials[0].cost_bearer == "ov"
        assert account.embedding.dense.api_key is None
        default = await resolver.resolve("b")
        assert default.embedding.dense.api_key == "cluster-secret"
        assert default.vectordb.dimension == 4 and not default.dedicated_vectordb
        provider = AccountVLMProvider(manager)
        try:
            assert (await provider.effective_vlm_config("b")).model == "cluster-vlm"
        finally:
            await provider.close()
        vlm = (await manager.get_account("a", "vlm")).to_vlm_config(cluster.vlm)
        assert vlm.model == "account-vlm" and vlm.credentials[0].api_key == "account-secret"
        assert vlm.credentials[0].cost_bearer == "ov"
        assert vlm.api_key is None

        before = await source.load(ConfigScope.account("a"))
        with pytest.raises(ConfigPatchError, match="dimension is create-only"):
            await manager.prepare_account_restore(
                "a",
                {
                    **settings,
                    "embedding": {
                        **settings["embedding"],
                        "dense": {**settings["embedding"]["dense"], "dimension": 16},
                    },
                    "vectordb": {**settings["vectordb"], "dimension": 16},
                },
            )
        assert await source.load(ConfigScope.account("a")) == before
        with pytest.raises(ConfigPatchError, match="create-only"):
            await manager.patch_account(
                "a", {"embedding": {"max_retries": 9, "dense": {"dimension": 4}}}
            )
        with pytest.raises(ConfigPatchError, match="api_ky"):
            await manager.patch_account(
                "a", {"vlm": {"credentials": [{"provider": "openai", "api_ky": "typo"}]}}
            )
        assert await source.load(ConfigScope.account("a")) == before
        await manager.patch_account(
            "a", {"embedding": {"dense": {"credentials": [{**credential, "api_key": "rotated"}]}}}
        )
        assert (await resolver.resolve("a")).embedding.dense.credentials[0].api_key == "rotated"
        await manager.patch_account(
            "a", {"vlm": {"credentials": [{**credential, "cost_bearer": "customer"}]}}
        )
        assert (await manager.get_account("a", "vlm")).credentials[0].cost_bearer == "customer"
        assert (await resolver.resolve("a")).embedding.dense.credentials[0].cost_bearer == "ov"
        assert (await resolver.resolve("b")).embedding.dense.api_key == "cluster-secret"
        await manager.patch_account("a", {"output_language_override": None, "memory": None})
        assert await get_output_language_override(manager, "a") == "en"
        assert await get_memory_extraction_enabled(manager, "a") is False
        assert cluster.output_language_override == "en"
        assert cluster.memory.extraction_enabled is False
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_account_config_ignores_inactive_sections_during_known_patch():
    async def run():
        from openviking.config.binding import manager_over_source
        from openviking_cli.utils.config import set_openviking_config
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfig,
            OpenVikingConfigSingleton,
        )

        source = MemoryConfigSource()
        scope = ConfigScope.account("ov-a")
        inactive_section = {"extraction_enabled": False}
        await source.update(scope, lambda _: {"memory": inactive_section})

        base = OpenVikingConfig.from_dict({})
        set_openviking_config(base)
        manager = manager_over_source(source, base_config=base)
        await manager.initialize()
        try:
            assert await manager.get_account("ov-a", "acl") is None
            await manager.patch_account("ov-a", {"acl": {"enabled": True}})
            assert await source.load(scope) == {
                "memory": inactive_section,
                "acl": {"enabled": True},
            }
        finally:
            OpenVikingConfigSingleton.reset_instance()

    asyncio.run(run())


def test_account_patch_rejects_inactive_fields_and_allows_active_fields():
    validate_patch(AccountConfig, {"github": {"token": "t"}})
    validate_patch(AccountConfig, {"github": None})
    validate_patch(AccountConfig, {"agent_evolution": None})
    validate_patch(AccountConfig, {"acl": None})
    with pytest.raises(ConfigPatchError, match="github.tokne"):
        validate_patch(AccountConfig, {"github": {"tokne": "t"}})
    validate_patch(AccountConfig, {"feishu": {"app_id": "app"}})
    with pytest.raises(ConfigPatchError, match="app_secert"):
        validate_patch(AccountConfig, {"feishu": {"app_secert": "app"}})
    with pytest.raises(ConfigPatchError, match="domain"):
        validate_patch(AccountConfig, {"feishu": {"domain": "https://custom.example"}})
    validate_patch(AccountConfig, {"feishu": {"request_timeout": 60}})
    validate_patch(AccountConfig, {"feishu": None})
    validate_patch(AccountConfig, {"vlm": {"model": "m"}})
    validate_patch(AccountConfig, {"query_planner": {"timeout": 30}})
    with pytest.raises(ConfigPatchError, match="max_concurrent"):
        validate_patch(AccountConfig, {"vlm": {"max_concurrent": 2}})
    validate_patch(AccountConfig, {"embedding": {"dense": {"model": "m"}}}, creating=True)
    with pytest.raises(ConfigPatchError, match="create-only"):
        validate_patch(AccountConfig, {"embedding": {"dense": {"model": "m"}}})


def test_feishu_cluster_patch_rejects_unknown_fields():
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    with pytest.raises(ConfigPatchError, match="feishu"):
        validate_patch(OpenVikingConfig, {"feishu": {"app_secert": "app"}})
    with pytest.raises(ConfigPatchError, match="feishu"):
        validate_patch(OpenVikingConfig, {"feishu": {"domain": "https://custom.example"}})


def test_feishu_config_validates_constructor_values():
    from openviking_cli.utils.config.parser_config import FeishuConfig

    assert FeishuConfig().max_qps == {}
    with pytest.raises(ValueError, match="request_timeout"):
        FeishuConfig(request_timeout=0)
    with pytest.raises(ValueError, match="domain"):
        FeishuConfig(domain="   ")


def test_feishu_qps_is_cluster_owned_and_inherited_by_account():
    from types import SimpleNamespace

    from openviking.config.account_config import AccountFeishuConfig
    from openviking.config.feishu import resolve_feishu_config
    from openviking_cli.utils.config.parser_config import FeishuConfig

    quotas = {"docx.v1.document_block.list": 2.5}
    cluster = SimpleNamespace(feishu=FeishuConfig(max_qps=quotas))
    account = SimpleNamespace(feishu=AccountFeishuConfig(app_id="account-app"))
    config = resolve_feishu_config(SimpleNamespace(cluster=cluster, account=account))
    assert config.max_qps == quotas
    config.max_qps["docx.v1.document_block.list"] = 9
    assert cluster.feishu.max_qps == quotas
    with pytest.raises(ConfigPatchError):
        validate_patch(AccountConfig, {"feishu": {"max_qps": quotas}})
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    with pytest.raises(ConfigPatchError):
        validate_patch(OpenVikingConfig, {"feishu": {"max_qps": quotas}})


@pytest.mark.parametrize(
    "value,expected",
    [(" app-a ", "app-a"), ([" app-a ", "app-b", "app-a"], ["app-a", "app-b"]), ([], [])],
)
def test_feishu_app_id_string_or_list_is_normalized(value, expected):
    from openviking.config.account_config import AccountFeishuConfig
    from openviking_cli.utils.config.parser_config import FeishuConfig

    assert FeishuConfig(app_id=value).app_id == expected
    assert AccountFeishuConfig(app_id=value).app_id == expected
    validate_patch(AccountConfig, {"feishu": {"app_id": value}})


@pytest.mark.parametrize("value", [True, 123, {}, [""], [" "], ["app-a", 1], ["app-a", None]])
def test_feishu_app_id_rejects_invalid_list_entries(value):
    from openviking.config.account_config import AccountFeishuConfig
    from openviking_cli.utils.config.parser_config import FeishuConfig

    with pytest.raises(ValueError, match="app_id"):
        FeishuConfig(app_id=value)
    with pytest.raises(ValueError):
        AccountFeishuConfig(app_id=value)


async def test_feishu_application_lists_survive_cluster_and_account_resolution():
    from openviking.config.binding import manager_over_source
    from openviking.config.feishu import get_effective_feishu_config
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    previous = OpenVikingConfigSingleton._instance
    base = OpenVikingConfig.from_dict(
        {"feishu": {"app_id": ["app-a", "app-b"], "app_secret": "default-secret"}}
    )
    OpenVikingConfigSingleton.set_instance(base)
    manager = manager_over_source(MemoryConfigSource(), base_config=base)
    try:
        await manager.initialize()
        assert (await get_effective_feishu_config(manager, "account")).app_id == ["app-a", "app-b"]
        await manager.patch_account("account", {"feishu": {"app_id": ["account-a", "account-b"]}})
        assert (await get_effective_feishu_config(manager, "account")).app_id == [
            "account-a",
            "account-b",
        ]
        await manager.patch_account("account", {"feishu": None})
        assert (await get_effective_feishu_config(manager, "account")).app_id == ["app-a", "app-b"]
    finally:
        await manager.stop_refresh_loop()
        OpenVikingConfigSingleton._instance = previous


def test_manager_resolves_account_override_fallback_and_no_fallback():
    async def run():
        manager, holder = _make_manager(MemoryConfigSource())
        holder["config"] = ClusterConfig(vlm=VLMSection(model="cluster-vlm"))

        assert (await manager.get_account("ov-a", "vlm")).model == "cluster-vlm"
        assert await manager.get_account("ov-a", "switch") is None

        await manager.patch_account(
            "ov-a",
            {
                "vlm": {"model": "account-vlm"},
                "switch": {"enabled": True},
            },
        )
        assert (await manager.get_account("ov-a", "vlm")).model == "account-vlm"
        assert (await manager.get_account("ov-a", "switch")).enabled is True

    asyncio.run(run())


def test_account_config_acl_agent_evolution_are_dynamic_no_fallback():
    fields = AccountConfig.model_fields
    for name in ("acl", "github"):
        assert is_dynamic(fields[name])  # writable at create + PATCH
        assert fallback_of(fields[name]) is None  # no cluster fallback
    assert fallback_of(fields["agent_evolution"]) == "agent_evolution"
    # dynamic => not frozen; a normal PATCH may set them.
    validate_patch(AccountConfig, {"acl": {"enabled": True}})
    validate_patch(AccountConfig, {"agent_evolution": {"enabled": False}})


def test_runtime_cluster_ignores_future_top_level_override_and_preserves_it():
    async def run():
        from openviking.config.binding import manager_over_source
        from openviking_cli.utils.config import set_openviking_config
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfig,
            OpenVikingConfigSingleton,
        )

        source = MemoryConfigSource()
        future_section = {"enabled": True, "nested": {"version": 2}}
        await source.update(ConfigScope.cluster(), lambda _: {"future_section": future_section})
        base = OpenVikingConfig.from_dict({})
        set_openviking_config(base)
        manager = manager_over_source(source, base_config=base)
        await manager.initialize()
        try:
            await manager.patch_cluster({"agent_evolution": {"enabled": True}})
            assert (await source.load(ConfigScope.cluster())) == {
                "future_section": future_section,
                "agent_evolution": {"enabled": True},
            }
        finally:
            OpenVikingConfigSingleton.reset_instance()

    asyncio.run(run())


def test_persisted_known_sections_ignore_future_nested_fields():
    from openviking.config.binding import _build_account, _build_cluster
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    cluster = _build_cluster(
        OpenVikingConfig.from_dict({}),
        {"agent_evolution": {"enabled": True, "future_option": 1}},
    )
    assert cluster.agent_evolution.enabled is True

    account = _build_account(
        {
            "github": {"token": "t", "future_option": True},
            "acl": {"enabled": True, "retired_field": False},
        }
    )
    assert account.github.token == "t"
    assert account.acl.enabled is True


def test_openviking_config_ignores_unknown_top_level_field():
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    config = OpenVikingConfig.from_dict({"future_section": {"enabled": True}})

    assert "future_section" not in config.model_dump()


def test_manager_fallback_reads_latest_cluster_snapshot():
    async def run():
        manager, _ = _make_manager(MemoryConfigSource())
        await manager.patch_cluster({"vlm": {"model": "v1"}})
        assert (await manager.get_account("ov-a", "vlm")).model == "v1"
        await manager.patch_cluster({"vlm": {"model": "v2"}})
        assert (await manager.get_account("ov-a", "vlm")).model == "v2"

    asyncio.run(run())


def test_real_agent_evolution_precedence_and_fallback():
    async def run():
        from openviking.config.binding import manager_over_source
        from openviking_cli.utils.config import set_openviking_config
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfig,
            OpenVikingConfigSingleton,
        )

        base = OpenVikingConfig.from_dict({"agent_evolution": {"enabled": False}})
        set_openviking_config(base)
        manager = manager_over_source(MemoryConfigSource(), base_config=base)
        await manager.initialize()
        try:
            assert not (await manager.get_account("ov-a", "agent_evolution")).enabled

            await manager.patch_cluster({"agent_evolution": {"enabled": True}})
            assert (await manager.get_account("ov-a", "agent_evolution")).enabled

            await manager.patch_account("ov-a", {"agent_evolution": {"enabled": False}})
            assert not (await manager.get_account("ov-a", "agent_evolution")).enabled

            await manager.patch_account("ov-a", {"agent_evolution": None})
            assert (await manager.get_account("ov-a", "agent_evolution")).enabled
        finally:
            OpenVikingConfigSingleton.reset_instance()

    asyncio.run(run())


def test_real_feishu_account_override_and_cluster_fallback():
    async def run():
        from openviking.config.binding import manager_over_source
        from openviking.config.feishu import get_effective_feishu_config
        from openviking_cli.utils.config import set_openviking_config
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfig,
            OpenVikingConfigSingleton,
        )

        base = OpenVikingConfig.from_dict(
            {"feishu": {"app_id": "cluster-v1", "app_secret": "cluster-secret"}}
        )
        set_openviking_config(base)
        manager = manager_over_source(MemoryConfigSource(), base_config=base)
        await manager.initialize()
        try:
            assert (await get_effective_feishu_config(manager, "ov-a")).app_id == "cluster-v1"

            await manager.patch_account(
                "ov-a", {"feishu": {"app_id": "account-a", "app_secret": "a-secret"}}
            )
            effective_a = await get_effective_feishu_config(manager, "ov-a")
            assert effective_a.app_id == "account-a"
            assert effective_a.domain == base.feishu.domain
            assert (await get_effective_feishu_config(manager, "ov-b")).app_id == "cluster-v1"

            await manager.patch_account("ov-a", {"feishu": None})
            assert (await get_effective_feishu_config(manager, "ov-a")).app_id == "cluster-v1"
        finally:
            OpenVikingConfigSingleton.reset_instance()

    asyncio.run(run())


def test_real_feishu_account_section_only_inherits_cluster_domain():
    async def run():
        from openviking.config.binding import manager_over_source
        from openviking.config.feishu import get_effective_feishu_config
        from openviking_cli.utils.config import set_openviking_config
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfig,
            OpenVikingConfigSingleton,
        )
        from openviking_cli.utils.config.parser_config import FeishuConfig

        base = OpenVikingConfig.from_dict(
            {
                "feishu": {
                    "app_id": "cluster-app",
                    "app_secret": "cluster-secret",
                    "domain": "https://open.larksuite.com",
                    "max_rows_per_sheet": 17,
                    "max_records_per_table": 23,
                    "download_images": False,
                    "request_timeout": 45,
                }
            }
        )
        set_openviking_config(base)
        manager = manager_over_source(MemoryConfigSource(), base_config=base)
        await manager.initialize()
        try:
            await manager.patch_account(
                "ov-a",
                {"feishu": {"app_id": "account-app", "app_secret": "account-secret"}},
            )

            effective = await get_effective_feishu_config(manager, "ov-a")

            defaults = FeishuConfig()
            assert effective.app_id == "account-app"
            assert effective.app_secret == "account-secret"
            assert effective.domain == "https://open.larksuite.com"
            assert effective.max_rows_per_sheet == defaults.max_rows_per_sheet
            assert effective.max_records_per_table == defaults.max_records_per_table
            assert effective.download_images is defaults.download_images
            assert effective.request_timeout == defaults.request_timeout
        finally:
            OpenVikingConfigSingleton.reset_instance()

    asyncio.run(run())


# -- FileConfigSource plaintext read / magic write ----------------------------


class _FakeAGFS:
    """Minimal in-memory AGFS stand-in for FileConfigSource tests."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.acquired_paths: list[str] = []
        self.released_leases: list[object] = []
        self.write_contexts: dict[str, object] = {}

    async def read(self, path, *a, **k):
        from openviking.pyagfs import AGFSNotFoundError

        if path not in self.files:
            raise AGFSNotFoundError(path)
        return self.files[path]

    async def write(self, path, data, *a, **k):
        self.files[path] = data if isinstance(data, bytes) else bytes(data)
        self.write_contexts[path] = k.get("fs_ctx")
        return path

    async def ensure_parent_dirs(self, path, *a, **k):
        return {}

    async def mv(self, old_path, new_path, **kwargs):
        self.files[new_path] = self.files.pop(old_path)

    async def rm(self, path, *a, **k):
        self.files.pop(path, None)
        return {}

    async def stat(self, path, *a, **k):
        from openviking.pyagfs import AGFSNotFoundError

        if path not in self.files:
            raise AGFSNotFoundError(path)
        return {"size": len(self.files[path]), "modTime": 1}

    async def pathlock_acquire_exact(self, path, *a, **k):
        self.acquired_paths.append(path)
        return {"lease_ref": "lease-1"}

    async def pathlock_release(self, lease, *a, **k):
        self.released_leases.append(lease)
        return None


def test_file_source_reads_and_writes_plaintext_json():
    async def run():
        import json

        agfs = _FakeAGFS()
        account_path = "/local/ov-a/_system/setting.json"
        agfs.files[account_path] = json.dumps({"vlm": {"model": "legacy"}}).encode("utf-8")

        source = FileConfigSource(agfs)
        scope = ConfigScope.account("ov-a")
        assert await source.load(scope) == {"vlm": {"model": "legacy"}}

        await source.update(scope, lambda cur: {**(cur or {}), "vlm": {"model": "new"}})
        # Written as plaintext JSON; AGFS applies transparent encryption at rest,
        # so this layer never adds an application-level codec.
        assert json.loads(agfs.files[account_path].decode("utf-8")) == {"vlm": {"model": "new"}}
        assert agfs.files["/local/ov-a/_system/setting.backup.json"] == json.dumps(
            {"vlm": {"model": "legacy"}}
        ).encode("utf-8")
        assert agfs.write_contexts["/local/ov-a/_system/setting.backup.json"] is None
        assert await source.load(scope) == {"vlm": {"model": "new"}}

    asyncio.run(run())


def test_file_source_cluster_scope_path_and_load():
    async def run():
        agfs = _FakeAGFS()
        source = FileConfigSource(agfs)
        scope = ConfigScope.cluster()
        assert await source.load(scope) is None  # no override yet
        await source.update(scope, lambda cur: {"memory": {"extraction_enabled": False}})
        assert "/local/_system/runtime_config/cluster.json" in agfs.files
        assert await source.load(scope) == {"memory": {"extraction_enabled": False}}

    asyncio.run(run())


def test_file_source_reuses_outer_account_tree_lease():
    async def run():
        agfs = _FakeAGFS()
        manager, _ = _make_manager(FileConfigSource(agfs))
        lease = {"lease_ref": "account-tree"}

        await manager.patch_account(
            "ov-a",
            {"memory": {"extraction_enabled": False}},
            creating=True,
            lease_ref=lease,
        )

        path = "/local/ov-a/_system/setting.json"
        assert agfs.acquired_paths == []
        assert agfs.released_leases == []
        assert agfs.write_contexts[path]["lease_ref"] == "account-tree"

    asyncio.run(run())


def test_file_source_failed_publish_preserves_previous_file():
    class FailingAGFS(_FakeAGFS):
        fail_next_target_write = True

        async def write(self, path, data, *args, **kwargs):
            if path.endswith("/setting.json") and self.fail_next_target_write:
                self.fail_next_target_write = False
                raise OSError("publish failed")
            return await super().write(path, data, *args, **kwargs)

    async def run():
        agfs = FailingAGFS()
        path = "/local/ov-a/_system/setting.json"
        agfs.files[path] = b'{"github":{"token":"old"}}'
        source = FileConfigSource(agfs)
        with pytest.raises(OSError, match="publish failed"):
            await source.update(ConfigScope.account("ov-a"), lambda _: {"github": {"token": "new"}})
        assert await source.load(ConfigScope.account("ov-a")) == {"github": {"token": "old"}}

    asyncio.run(run())


def test_file_source_recovers_from_backup_when_publish_and_rollback_are_interrupted():
    class InterruptedAGFS(_FakeAGFS):
        async def write(self, path, data, *args, **kwargs):
            if path.endswith("/setting.json"):
                self.files[path] = b'{"github":'
                raise OSError("interrupted publish")
            return await super().write(path, data, *args, **kwargs)

    async def run():
        agfs = InterruptedAGFS()
        path = "/local/ov-a/_system/setting.json"
        agfs.files[path] = b'{"github":{"token":"old"}}'
        source = FileConfigSource(agfs)

        with pytest.raises(OSError, match="interrupted publish"):
            await source.update(
                ConfigScope.account("ov-a"),
                lambda _: {"github": {"token": "new"}},
            )

        assert agfs.files[path] == b'{"github":'
        assert await source.load(ConfigScope.account("ov-a")) == {"github": {"token": "old"}}

    asyncio.run(run())


def test_file_source_rejects_invalid_config_without_backup():
    async def run():
        agfs = _FakeAGFS()
        path = "/local/ov-a/_system/setting.json"
        agfs.files[path] = b'{"github":'

        source = FileConfigSource(agfs)

        with pytest.raises(RuntimeError, match="no valid backup"):
            await source.load(ConfigScope.account("ov-a"))

    asyncio.run(run())


def test_refresh_keeps_last_value_after_corruption_and_retries():
    async def run():
        import json

        agfs = _FakeAGFS()
        path = "/local/ov-a/_system/setting.json"
        agfs.files[path] = json.dumps({"vlm": {"model": "old"}}).encode()
        manager, _ = _make_manager(FileConfigSource(agfs))
        await manager.initialize()
        assert (await manager.get_account("ov-a", "vlm")).model == "old"

        agfs.files[path] = b'{"vlm":'
        await manager.refresh_once()
        assert (await manager.get_account("ov-a", "vlm")).model == "old"

        agfs.files[path] = json.dumps({"vlm": {"model": "new"}}).encode()
        await manager.refresh_once()
        assert (await manager.get_account("ov-a", "vlm")).model == "new"

    asyncio.run(run())


def test_file_source_supports_repeated_update_and_idempotent_delete():
    async def run():
        agfs = _FakeAGFS()
        source = FileConfigSource(agfs)
        scope = ConfigScope.account("ov-a")

        await source.update(scope, lambda _: {"acl": {"enabled": True}})
        await source.update(scope, lambda _: {"acl": {"enabled": False}})
        assert await source.load(scope) == {"acl": {"enabled": False}}

        await source.delete(scope)
        await source.delete(scope)
        assert await source.load(scope) is None
        assert "/local/ov-a/_system/setting.backup.json" not in agfs.files

    asyncio.run(run())


# -- registry / scope / startup assembly --------------------------------------


def test_registry_create_known_and_unknown():
    src = create_config_source("memory", ConfigSourceContext())
    assert isinstance(src, MemoryConfigSource)
    with pytest.raises(ValueError):
        create_config_source("does-not-exist", ConfigSourceContext())


def test_scope_rejects_bad_account_and_cluster_key():
    with pytest.raises(ValueError):
        ConfigScope(ScopeKind.ACCOUNT, "../etc")
    with pytest.raises(ValueError):
        ConfigScope(ScopeKind.CLUSTER, "unexpected-key")


def test_build_config_source_rejects_kernel_owned_file_source():
    from openviking.config import build_config_source

    # ``file`` is kernel-owned because it is the only source allowed to see AGFS.
    with pytest.raises(ValueError, match="kernel-owned"):
        build_config_source(None)


def test_plugin_source_receives_params_without_kernel_dependencies():
    from openviking.config import build_config_source, register_config_source

    captured = {}

    @register_config_source("params-only-test")
    def _build_plugin_source(ctx):
        captured["ctx"] = ctx
        return MemoryConfigSource(ctx)

    src = build_config_source({"source": "params-only-test", "params": {"namespace": "ns-1"}})
    assert isinstance(src, MemoryConfigSource)
    assert captured["ctx"].params == {"namespace": "ns-1"}
    assert not hasattr(captured["ctx"], "extras")


def test_build_config_source_loads_configured_plugin_module(monkeypatch):
    from openviking.config import assembly, build_config_source, register_config_source

    loaded = []

    def load_module(module_path):
        loaded.append(module_path)

        @register_config_source("module-loaded-test")
        def _build_module_source(ctx):
            return MemoryConfigSource(ctx)

    monkeypatch.setattr(assembly, "load_config_source_module", load_module)
    source = build_config_source(
        {
            "source": "module-loaded-test",
            "module": "company.openviking.config_source",
            "params": {"namespace": "module"},
        }
    )

    assert isinstance(source, MemoryConfigSource)
    assert loaded == ["company.openviking.config_source"]


def test_runtime_manager_constructs_file_source_inside_kernel():
    from openviking.config.binding import build_runtime_config_manager
    from openviking_cli.utils.config import set_openviking_config
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    agfs = _FakeAGFS()
    base = OpenVikingConfig.from_dict({})
    set_openviking_config(base)
    try:
        manager = build_runtime_config_manager(
            agfs,
            settings={"source": "file"},
            base_config=base,
        )
        assert isinstance(manager._source, FileConfigSource)
        assert manager._source._client is agfs
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_runtime_config_settings_ignores_unknown_field():
    from openviking.config import RuntimeConfigSettings

    settings = RuntimeConfigSettings(bogus=1)

    assert settings == RuntimeConfigSettings()


def test_git_gc_config_defaults_and_minimum():
    from pydantic import ValidationError

    from openviking_cli.utils.config.git_config import GitSnapshotConfig, GitSnapshotGcConfig

    assert GitSnapshotConfig().gc.enabled
    assert GitSnapshotConfig().gc.grace_seconds == 3600
    with pytest.raises(ValidationError):
        GitSnapshotGcConfig(grace_seconds=599)


@pytest.mark.parametrize(
    "rate", [0, -1, True, "4", None, float("inf"), float("nan"), 5e-324, 10**400]
)
def test_qps_config_rejects_invalid_rates(rate):
    from openviking_cli.utils.config.parser_config import FeishuConfig

    with pytest.raises(ValueError, match="max_qps"):
        FeishuConfig(max_qps={"docx.v1.document_block.list": rate})


@pytest.mark.parametrize("quotas", [None, [], {"default": 1}, {"docx.blocks": 4}])
def test_qps_config_rejects_unknown_keys_and_non_objects(quotas):
    from openviking_cli.utils.config.parser_config import FeishuConfig

    with pytest.raises(ValueError, match="max_qps"):
        FeishuConfig(max_qps=quotas)


@pytest.mark.parametrize("rate", [True, "4"])
def test_qps_validation_is_preserved_when_loading_ov_conf(rate):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    with pytest.raises(ValueError, match="max_qps"):
        OpenVikingConfig.from_dict({"feishu": {"max_qps": {"docx.v1.document_block.list": rate}}})
