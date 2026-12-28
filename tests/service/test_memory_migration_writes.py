# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A one-shot migration must surface failures that never reach a queue worker."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.session.memory.dataclass import ResolvedOperation, ResolvedOperations
from openviking.session.memory.memory_type_registry import get_default_registry
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.storage.viking_fs import VikingFS
from tests.service.test_memory_migration_state import CTX, SELF, _client


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "strict, second_ack",
    [(False, False), (True, True), (True, False), (True, RuntimeError("queue unavailable"))],
)
async def test_embedding_enqueue_after_batch_write(tmp_path, monkeypatch, strict, second_ack):
    client = _client(tmp_path)
    try:
        fs = VikingFS(agfs=client)
        enqueue = AsyncMock(side_effect=[True, second_ack])
        updater = MemoryUpdater(
            get_default_registry(), SimpleNamespace(enqueue_embedding_msg=enqueue)
        )
        updater._viking_fs = fs
        monkeypatch.setattr(updater, "_submit_directory_changes", AsyncMock())
        ops = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    uris=[f"{SELF}/{topic}.md"],
                    memory_type="preferences",
                    memory_fields={"topic": topic, "content": content},
                )
                for topic, content in [("editor", "Uses Vim."), ("coffee", "Likes espresso.")]
            ],
            delete_file_contents=[],
            errors=[],
        )
        if not strict:
            result = await updater.apply_operations(ops, CTX)
            assert not result.errors
        elif second_ack is True:
            result = await updater.apply_operations(ops, CTX, raise_on_enqueue_failure=True)
            assert not result.errors
        else:
            with pytest.raises(RuntimeError, match="Failed to enqueue|queue unavailable"):
                await updater.apply_operations(ops, CTX, raise_on_enqueue_failure=True)

        assert enqueue.await_count == 2
        # Both files were already written. A migration failure now requires review.
        assert "Uses Vim." in await fs.read_file(f"{SELF}/editor.md", ctx=CTX)
        assert "Likes espresso." in await fs.read_file(f"{SELF}/coffee.md", ctx=CTX)
    finally:
        client.close()


@pytest.mark.asyncio
async def test_stale_full_replacement_cannot_erase_a_migrated_fact(tmp_path, monkeypatch):
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
    from openviking_cli.exceptions import ConflictError

    client = _client(tmp_path)
    try:
        fs = VikingFS(agfs=client)
        writer = MemoryUpdater(get_default_registry())
        writer._viking_fs = fs
        monkeypatch.setattr(writer, "_submit_directory_changes", AsyncMock())
        uri = f"{SELF}/editor.md"

        async def replace(old, text):
            return await writer.apply_operations(
                ResolvedOperations(
                    upsert_operations=[
                        ResolvedOperation(
                            uris=[uri],
                            memory_type="preferences",
                            old_memory_file_content=old,
                            memory_fields={"topic": "editor", "content": text},
                        )
                    ],
                    delete_file_contents=[],
                    errors=[],
                ),
                CTX,
            )

        original = "- Use dark mode."
        migrated = original + "\n- Map jj to Escape in Vim."
        assert not (await replace(None, original)).errors
        seen = MemoryFileUtils.read(await fs.read_file(uri, ctx=CTX), uri=uri)
        assert not (await replace(seen, migrated)).errors
        # A session modeled its full replacement before the migration ran.
        stale = await replace(seen, original + "\n- Show line numbers.")
        assert stale.errors and isinstance(stale.errors[0][1], ConflictError)
        latest = MemoryFileUtils.read(await fs.read_file(uri, ctx=CTX), uri=uri)
        assert latest.plain_content() == migrated
        assert not (await replace(latest, migrated + "\n- Show line numbers.")).errors
    finally:
        client.close()
