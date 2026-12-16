# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Read-only TTL observer snapshot tests.

These cover ``DirectoryTTL.observe`` and the ``ObserverService`` wrapper without a
running server: fakeredis backs the CacheRuntime, while the published policy pair,
the account registry and user configuration are stubbed.
"""

import time
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any, Callable

from openviking.service.debug_service import ObserverService
from openviking.ttl import wiring
from openviking.ttl.runtime import OBSERVE_SCAN_LIMIT, DirectoryTTL
from openviking.ttl.tests.test_support import FakeredisCacheRuntime
from openviking_cli.utils.config.ttl_config import TTLConfig

DAY_MS = 86_400_000


class _RuntimeConfigManager:
    """Publish one fixed cluster/account TTL policy pair."""

    def __init__(self, cluster_ttl: TTLConfig | None, account_ttl: TTLConfig | None) -> None:
        self._view = SimpleNamespace(
            cluster=SimpleNamespace(ttl=cluster_ttl),
            account=SimpleNamespace(ttl=account_ttl),
        )

    async def resolve_account(self, account_id: str, select: Callable[[Any], Any]) -> Any:
        """Return the selected view fields for one account."""
        return select(self._view)


class _AccountManager:
    """Enumerate one account for observer account discovery."""

    async def list_accounts(self) -> list[dict[str, str]]:
        """Return the account summaries the observer may report."""
        return [{"account_id": "acme", "status": "active"}]


def _build_adapter(
    monkeypatch: Any,
    *,
    cluster_ttl: TTLConfig | None,
    account_ttl: TTLConfig | None = None,
    user_ttl: TTLConfig | None = None,
    batch_size: int | None = None,
) -> tuple[DirectoryTTL, FakeredisCacheRuntime]:
    """Return a writer DirectoryTTL bound to stubbed policy and user-config sources."""

    async def read_user_config(fs: Any, ctx: Any) -> SimpleNamespace:
        """Return one user's explicit TTL overrides."""
        return SimpleNamespace(ttl=user_ttl)

    # ttl.runtime imports read_user_config from this module on every policy read.
    monkeypatch.setattr("openviking.server.user_config.read_user_config", read_user_config)
    cache_runtime = FakeredisCacheRuntime()
    adapter = DirectoryTTL(
        resource_id="observer-test",
        cache_runtime=cache_runtime,
        timezone_name="UTC",
        **({"batch_size": batch_size} if batch_size is not None else {}),
    )
    adapter.bind_runtime(
        SimpleNamespace(
            viking_fs=SimpleNamespace(),
            runtime_config_manager=_RuntimeConfigManager(cluster_ttl, account_ttl),
        ),
        _AccountManager(),
    )
    return adapter, cache_runtime


def _utc_date_days_ago(now_ms: int, days: int) -> str:
    """Return an events date directory `days` before now, in the writer's UTC zone."""
    moment = datetime.fromtimestamp((now_ms - days * DAY_MS) / 1000, timezone.utc)
    return moment.strftime("%Y/%m/%d")


async def test_observe_classifies_indexes_without_mutating_state(monkeypatch: Any) -> None:
    """Classify indexed directories by effective policy and leave indexes untouched."""
    adapter, cache = _build_adapter(monkeypatch, cluster_ttl=TTLConfig(sessions=30, user_events=60))
    now_ms = time.time_ns() // 1_000_000
    prefix = adapter.prefix("acme")
    await cache.zadd(
        prefix + "sessions",
        [
            (float(now_ms - 40 * DAY_MS), "viking://user/alice/sessions/expired"),
            (float(now_ms - 1 * DAY_MS), "viking://user/alice/sessions/fresh"),
        ],
    )
    await cache.zadd(
        prefix + "user_events",
        [
            (
                float(now_ms - 20 * DAY_MS),
                f"viking://user/alice/memories/events/{_utc_date_days_ago(now_ms, 20)}",
            ),
            (float(now_ms - 20 * DAY_MS), "viking://user/alice/memories/preferences/theme"),
        ],
    )
    await cache.zadd(
        prefix + "peer_events",
        [
            (
                float(now_ms - 5 * DAY_MS),
                f"viking://user/alice/peers/p1/memories/events/{_utc_date_days_ago(now_ms, 5)}",
            )
        ],
    )
    kinds = ("user_events", "peer_events", "sessions")
    before = {kind: await cache.zcard(prefix + kind) for kind in kinds}

    snapshot = await adapter.observe("acme")

    assert snapshot["enabled"] is True
    assert snapshot["writer"] is True
    assert snapshot["scan_limit"] == OBSERVE_SCAN_LIMIT
    account = snapshot["accounts"][0]
    assert account["account_id"] == "acme"
    assert account["error"] is None
    assert account["policies"] == {
        "cluster": {"sessions": 30, "user_events": 60},
        "account": {},
    }
    assert account["initial"] == {
        "done": False,
        "pending": False,
        "discover": False,
        "checkpoint": False,
        "roots_count": 0,
        "reset_required_count": 0,
    }
    sessions = account["indexes"]["sessions"]
    assert (sessions["count"], sessions["scanned"], sessions["truncated"]) == (2, 2, False)
    assert (sessions["expired"], sessions["due_30d"], sessions["unclassified"]) == (1, 1, 0)
    assert sessions["oldest_base_ms"] == now_ms - 40 * DAY_MS
    assert sessions["newest_base_ms"] == now_ms - 1 * DAY_MS
    events = account["indexes"]["user_events"]
    # One date directory is classified; the non-events member stays unclassified.
    assert (events["count"], events["due_90d"], events["unclassified"]) == (2, 1, 1)
    # peer_events has no effective policy, so its member is counted, never due.
    assert account["indexes"]["peer_events"]["policy_disabled"] == 1
    # Observation is read-only.
    assert {kind: await cache.zcard(prefix + kind) for kind in kinds} == before


async def test_observe_without_account_reports_every_registered_account(monkeypatch: Any) -> None:
    """Enumerate accounts from the registry when no account is requested."""
    adapter, _ = _build_adapter(monkeypatch, cluster_ttl=TTLConfig(sessions=30))

    snapshot = await adapter.observe(None)

    assert [account["account_id"] for account in snapshot["accounts"]] == ["acme"]


async def test_observe_stops_at_the_scan_limit(monkeypatch: Any) -> None:
    """Read at most the bounded number of members and report the remainder."""
    monkeypatch.setattr("openviking.ttl.runtime.OBSERVE_SCAN_LIMIT", 3)
    adapter, cache = _build_adapter(
        monkeypatch, cluster_ttl=TTLConfig(sessions=30), batch_size=2
    )
    now_ms = time.time_ns() // 1_000_000
    prefix = adapter.prefix("acme")
    await cache.zadd(
        prefix + "sessions",
        [
            (float(now_ms - (5 - index) * DAY_MS), f"viking://user/alice/sessions/s{index}")
            for index in range(5)
        ],
    )

    summary = (await adapter.observe("acme"))["accounts"][0]["indexes"]["sessions"]

    # Two full pages plus one trimmed page: exactly the bound, never more.
    assert (summary["count"], summary["scanned"], summary["truncated"]) == (5, 3, True)


async def test_ttl_observer_reports_disabled_deployment(monkeypatch: Any) -> None:
    """Report the default-off deployment as healthy without an adapter."""
    monkeypatch.setattr(wiring, "_adapter", None)

    component = await ObserverService().get_ttl_status_async(format="json")

    assert component.name == "ttl"
    assert component.is_healthy is True
    assert component.has_errors is False
    assert component.status == {
        "enabled": False,
        "reason": "Directory TTL is not enabled in this deployment",
    }


async def test_ttl_observer_renders_adapter_snapshot(monkeypatch: Any) -> None:
    """Wrap one adapter snapshot as a healthy component in both formats."""
    adapter, _ = _build_adapter(monkeypatch, cluster_ttl=TTLConfig(sessions=30))
    monkeypatch.setattr(wiring, "_adapter", adapter)
    observer = ObserverService()

    table = await observer.get_ttl_status_async(format="table", account_id="acme")
    assert table.is_healthy is True
    assert table.has_errors is False
    assert "Enabled: yes (role=writer)" in table.status
    assert "Account: acme" in table.status

    structured = await observer.get_ttl_status_async(format="json", account_id="acme")
    assert structured.status["enabled"] is True
    assert structured.status["accounts"][0]["account_id"] == "acme"
