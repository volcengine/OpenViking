# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.server.identity import RequestContext, Role
from openviking.storage.queuefs.semantic_executor import DirNode, SemanticTreeExecutor
from openviking_cli.session.user_id import UserIdentifier

DIR_URI = "viking://resources/docs"


@pytest.fixture(autouse=True)
def _environment(monkeypatch):
    class _FakeVikingFS:
        def __init__(self):
            self.writes = []
            self._async_agfs = self

        async def ls(self, uri, node_limit=None, ctx=None):
            return []

        async def write_file(self, path, content, ctx=None, lease_ref=None):
            self.writes.append((path, content))

        def _uri_to_path(self, uri, ctx=None):
            return uri.replace("viking://", "/local/account/")

    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs",
        lambda: _FakeVikingFS(),
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_openviking_config",
        lambda: SimpleNamespace(semantic=SimpleNamespace(overview_sample_limit=32)),
    )


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)


def _executor(processor) -> SemanticTreeExecutor:
    return SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=1,
        ctx=_ctx(),
    )


def _empty_dir_node(executor: SemanticTreeExecutor) -> None:
    executor._nodes[DIR_URI] = DirNode(
        uri=DIR_URI,
        children_dirs=[],
        file_paths=["a.md"],
        file_index={},
        child_index={},
        file_summaries=[None],
        children_abstracts=[],
        pending=0,
    )


class _FailingProcessor:
    def __init__(self, error: Exception) -> None:
        self.error = error

    async def _generate_directory_semantics(
        self, dir_uri, file_summaries, children_abstracts, *, ctx, total_entries
    ):
        raise self.error


@pytest.mark.asyncio
async def test_retryable_generation_failure_fails_the_message_without_writing_sidecars():
    error = TimeoutError("directory summary timed out")
    executor = _executor(_FailingProcessor(error))
    _empty_dir_node(executor)
    executor._write_directory_semantics = AsyncMock(
        side_effect=AssertionError("no sidecar may be written for a failed generation")
    )

    await executor._overview_task(DIR_URI)

    # The message must not report success: run() raises this failure to the
    # message-level error classification and the account circuit breaker.
    assert executor._failure is error


@pytest.mark.asyncio
async def test_permanent_generation_failure_keeps_the_rest_of_the_tree_running():
    error = ModelError(ModelErrorKind.INPUT_TOO_LARGE, "prompt exceeds the model window")
    executor = _executor(_FailingProcessor(error))
    _empty_dir_node(executor)
    executor._write_directory_semantics = AsyncMock(
        side_effect=AssertionError("no sidecar may be written for a failed generation")
    )

    await executor._overview_task(DIR_URI)

    # A permanent, content-specific failure is not retried and must not abort
    # sibling directories; only the fake placeholder is removed.
    assert executor._failure is None
