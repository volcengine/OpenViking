# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Migration write conflicts and failures that never reach a queue worker."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.session.memory.dataclass import ResolvedOperation, ResolvedOperations
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_type_registry import get_default_registry
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import ConflictError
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


EDITOR = f"{SELF}/editor.md"


@pytest.fixture
def editor_writer(tmp_path, monkeypatch):
    client = _client(tmp_path)
    try:
        fs = VikingFS(agfs=client)
        writer = MemoryUpdater(get_default_registry())
        writer._viking_fs = fs
        monkeypatch.setattr(writer, "_submit_directory_changes", AsyncMock())
        yield writer, fs
    finally:
        client.close()


def _editor(text, old=None):
    return ResolvedOperation(
        uris=[EDITOR],
        memory_type="preferences",
        old_memory_file_content=old,
        memory_fields={"topic": "editor", "content": text},
    )


def _batch(*ops):
    return ResolvedOperations(upsert_operations=list(ops), delete_file_contents=[], errors=[])


async def _check_targets(fs, operations):
    provider = SessionExtractContextProvider(messages=[], ctx=CTX, viking_fs=fs)
    loop = ExtractLoop(SimpleNamespace(model="test"), fs, ctx=CTX, context_provider=provider)
    assert await loop._check_unread_existing_files(operations) == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [True, False], ids=["stale-edit", "stale-create"])
async def test_stale_full_replacement_cannot_erase_a_migrated_fact(editor_writer, existing):
    writer, fs = editor_writer
    seen = None
    original = ""
    if existing:
        original = "- Use dark mode.\n"
        assert not (await writer.apply_operations(_batch(_editor(original)), CTX)).errors
        seen = MemoryFileUtils.read(await fs.read_file(EDITOR, ctx=CTX), uri=EDITOR)

    pending = _batch(_editor(original + "- Show line numbers.", seen))
    if not existing:
        # Run the actual extraction probe before another worker creates the target.
        await _check_targets(fs, pending)

    migrated = original + "- Map jj to Escape in Vim."
    assert not (await writer.apply_operations(_batch(_editor(migrated, seen)), CTX)).errors
    stale = await writer.apply_operations(pending, CTX)
    assert stale.errors and isinstance(stale.errors[0][1], ConflictError)
    latest = MemoryFileUtils.read(await fs.read_file(EDITOR, ctx=CTX), uri=EDITOR)
    assert latest.plain_content() == migrated
    retry = _batch(_editor(migrated + "\n- Show line numbers.", latest))
    assert not (await writer.apply_operations(retry, CTX)).errors


@pytest.mark.asyncio
async def test_same_batch_and_unbound_upserts_are_not_concurrent_creates(editor_writer):
    writer, fs = editor_writer
    batch = _batch(_editor("Use Vim."), _editor("Use Vim with line numbers."))
    await _check_targets(fs, batch)
    assert not (await writer.apply_operations(batch, CTX)).errors
    assert "Use Vim with line numbers." in await fs.read_file(EDITOR, ctx=CTX)

    unbound = _batch(_editor("Use an external editor."))
    assert not (await writer.apply_operations(unbound, CTX)).errors
    assert "Use an external editor." in await fs.read_file(EDITOR, ctx=CTX)
