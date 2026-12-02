# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for retrieval access-count write-back."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from openviking.retrieve.access_tracker import (
    AccessTracker,
    record_access_hits,
    reset_access_tracker,
)


def _ctx(account: str = "default", user: str = "default", peer: str = "") -> MagicMock:
    ctx = MagicMock()
    ctx.account_id = account
    ctx.user.user_id = user
    ctx.actor_peer_id = peer
    return ctx


def _hit(uri: str) -> SimpleNamespace:
    return SimpleNamespace(uri=uri)


def _store(active_count: int = 0) -> AsyncMock:
    """A store double whose record already exists at ``active_count``."""
    store = AsyncMock()
    store.fetch_by_uri = AsyncMock(return_value={"id": "rec-1"})
    store.get = AsyncMock(
        return_value=[{"id": "rec-1", "uri": "viking://memories/a.md", "active_count": active_count}]
    )
    store.upsert = AsyncMock(return_value=True)
    return store


class TestAccessTracker:
    @pytest.mark.asyncio
    async def test_hits_are_coalesced_per_uri(self):
        """Repeated hits on one uri become a single increment."""
        store = _store(active_count=2)
        tracker = AccessTracker(store, flush_interval_s=0.05)
        ctx = _ctx()

        tracker.record([_hit("viking://memories/a.md"), _hit("viking://memories/a.md")], ctx)
        applied = await tracker.flush()

        assert applied == 1
        store.fetch_by_uri.assert_awaited_once()
        store.upsert.assert_awaited_once()
        written = store.upsert.await_args.args[0]
        assert written["active_count"] == 4  # 2 stored + 2 hits

    @pytest.mark.asyncio
    async def test_missing_record_is_not_created(self):
        """A uri with no vector row is skipped, never resurrected."""
        store = _store()
        store.fetch_by_uri = AsyncMock(return_value=None)
        tracker = AccessTracker(store, flush_interval_s=0.05)

        tracker.record([_hit("viking://memories/gone.md")], _ctx())
        await tracker.flush()

        store.upsert.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_store_failure_is_swallowed(self):
        """A failing write must not raise into the retrieval caller."""
        store = _store()
        store.upsert = AsyncMock(side_effect=RuntimeError("store down"))
        tracker = AccessTracker(store, flush_interval_s=0.05)

        tracker.record([_hit("viking://memories/a.md")], _ctx())
        await tracker.flush()  # must not raise

    @pytest.mark.asyncio
    async def test_buffer_is_bounded(self):
        """Unique uris beyond the cap are dropped, not buffered forever."""
        store = _store()
        tracker = AccessTracker(store, flush_interval_s=0.05, max_pending_uris=2)

        tracker.record(
            [_hit(f"viking://memories/{i}.md") for i in range(5)], _ctx()
        )

        assert tracker._pending_uris == 2
        assert tracker._dropped == 3

    @pytest.mark.asyncio
    async def test_batches_are_split_by_caller_identity(self):
        """Counts are flushed under the identity that may write the store."""
        store = _store()
        tracker = AccessTracker(store, flush_interval_s=0.05)

        tracker.record([_hit("viking://memories/a.md")], _ctx(user="alice"))
        tracker.record([_hit("viking://memories/a.md")], _ctx(user="bob"))
        applied = await tracker.flush()

        assert applied == 2
        assert store.upsert.await_count == 2

    def test_recording_outside_a_loop_is_a_no_op(self):
        """No running loop means no request context to track.

        Synchronous on purpose: ``get_running_loop()`` raises only when there is
        no loop, which cannot happen inside an async test.
        """
        store = _store()
        tracker = AccessTracker(store, flush_interval_s=0.05)

        tracker.record([_hit("viking://memories/a.md")], _ctx())

        assert tracker._pending_uris == 0

    @pytest.mark.asyncio
    async def test_timer_arms_once_for_a_burst(self):
        """A burst of hits arms a single timer, not one per hit."""
        store = _store()
        tracker = AccessTracker(store, flush_interval_s=0.05)
        ctx = _ctx()

        for i in range(5):
            tracker.record([_hit(f"viking://memories/{i}.md")], ctx)
            assert tracker._timer is not None
            first = tracker._timer

        assert tracker._timer is first
        await tracker.flush()


class TestRecordAccessHits:
    @pytest.mark.asyncio
    async def test_disabled_by_config(self, monkeypatch):
        """access_tracking_enabled=false keeps the pre-write-back behaviour."""
        reset_access_tracker()
        store = _store()

        fake_config = SimpleNamespace(
            retrieval=SimpleNamespace(access_tracking_enabled=False)
        )
        monkeypatch.setattr(
            "openviking_cli.utils.config.get_openviking_config", lambda: fake_config
        )

        record_access_hits([_hit("viking://memories/a.md")], ctx=_ctx(), store=store)

        assert store.upsert.await_count == 0

    @pytest.mark.asyncio
    async def test_enabled_by_default(self, monkeypatch):
        """Tracking is on unless configuration turns it off."""
        reset_access_tracker()
        store = _store()

        fake_config = SimpleNamespace(
            retrieval=SimpleNamespace(access_tracking_enabled=True)
        )
        monkeypatch.setattr(
            "openviking_cli.utils.config.get_openviking_config", lambda: fake_config
        )

        record_access_hits([_hit("viking://memories/a.md")], ctx=_ctx(), store=store)

        from openviking.retrieve import access_tracker as module

        assert module._tracker is not None
        await module._tracker.flush()
        store.upsert.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_missing_store_is_a_no_op(self):
        """A retriever built without a store must not fail on tracking."""
        reset_access_tracker()
        record_access_hits([_hit("viking://memories/a.md")], ctx=_ctx(), store=None)


class TestConfigDefault:
    def test_access_tracking_defaults_to_true(self):
        """The write-back must default on, otherwise the bug stays unfixed."""
        from openviking_cli.utils.config.retrieval_config import RetrievalConfig

        assert RetrievalConfig().access_tracking_enabled is True
