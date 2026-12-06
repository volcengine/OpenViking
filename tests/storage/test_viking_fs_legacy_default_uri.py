# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for legacy ``viking://user/default/...`` memory links.

Older releases wrote ``default`` as the user-space fallback. Those URIs are
stored in memory link metadata and must keep resolving to the caller's own
space so link migration can read and rewrite the endpoints.
"""

import pytest

from openviking.core.namespace import resolve_request_uri
from openviking.server.identity import RequestContext, Role
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier

ALICE_FILE = "/local/acme/user/alice/memories/events/legacy.md"
LEGACY_URI = "viking://user/default/memories/events/legacy.md"


class _LegacyDefaultAGFS:
    def __init__(self):
        self.files = {ALICE_FILE: b"legacy body"}
        self.writes = []

    async def stat(self, path):
        if path not in self.files:
            raise FileNotFoundError(path)
        return {
            "name": path.rsplit("/", 1)[-1],
            "isDir": False,
            "size": len(self.files[path]),
        }

    async def read(self, path, *args, **kwargs):
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path]

    async def write(self, path, data, **kwargs):
        self.files[path] = data
        self.writes.append(path)
        return len(data)

    async def ensure_parent_dirs(self, path, **kwargs):
        return None


def _alice_ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)


@pytest.mark.asyncio
async def test_legacy_default_memory_uri_reads_and_writes_caller_space():
    agfs = _LegacyDefaultAGFS()
    fs = VikingFS(agfs=agfs)
    fs._async_agfs = agfs

    assert await fs.read_file(LEGACY_URI, ctx=_alice_ctx()) == "legacy body"

    await fs.write_file(LEGACY_URI, "migrated body", ctx=_alice_ctx())

    assert agfs.writes == [ALICE_FILE]
    assert agfs.files[ALICE_FILE] == b"migrated body"
    assert "/local/acme/user/default/memories/events/legacy.md" not in agfs.files


def test_request_boundary_resolves_legacy_default_to_caller_space():
    assert (
        resolve_request_uri(LEGACY_URI, _alice_ctx())
        == "viking://user/alice/memories/events/legacy.md"
    )


def test_legacy_default_alias_keeps_literal_default_user_unchanged():
    ctx = RequestContext(user=UserIdentifier("acme", "default"), role=Role.USER)
    assert resolve_request_uri(LEGACY_URI, ctx) == LEGACY_URI
