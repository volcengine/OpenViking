# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import hashlib
from types import SimpleNamespace

import pytest

from openviking.session.archive_store import ArchiveStore
from openviking_cli.exceptions import NotFoundError

ARCHIVE_URI = "viking://user/alice/sessions/session/history/archive_001"


class _FS:
    def __init__(self) -> None:
        self.files: dict[str, str] = {}

    async def read_file(self, uri: str, **kwargs: object) -> str:
        if uri not in self.files:
            raise NotFoundError(uri, "file")
        return self.files[uri]


@pytest.mark.asyncio
async def test_context_reset_archive_has_no_messages() -> None:
    fs = _FS()
    fs.files[f"{ARCHIVE_URI}/.done"] = '{"context_reset": true, "enable_working_memory": false}'
    store = ArchiveStore(fs, SimpleNamespace(account_id="default"), ARCHIVE_URI.rsplit("/", 1)[0])

    assert await store.read_messages(ARCHIVE_URI) == []
    assert await store.messages_sha256(ARCHIVE_URI) == hashlib.sha256(b"").hexdigest()


@pytest.mark.asyncio
async def test_normal_archive_still_reads_messages() -> None:
    fs = _FS()
    fs.files[f"{ARCHIVE_URI}/.done"] = "{}"
    fs.files[f"{ARCHIVE_URI}/messages.jsonl"] = '{"id":"m1","role":"user","parts":[]}\n'
    store = ArchiveStore(fs, SimpleNamespace(account_id="default"), ARCHIVE_URI.rsplit("/", 1)[0])

    messages = await store.read_messages(ARCHIVE_URI)
    assert len(messages) == 1
    assert messages[0].id == "m1"
