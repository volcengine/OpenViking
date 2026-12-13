# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.reindex_executor import ReindexExecutor
from openviking.service.resource_service import ResourceService
from openviking.service.session_service import SessionService
from openviking.storage.content_write import ContentWriteCoordinator
from openviking.storage.index_action import FieldPatch
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.utils.embedding_utils import _apply_file_size
from openviking.utils.tags import file_size_from_tags, validate_user_tags
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.retrieve.types import ContextType, FindResult, MatchedContext
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.parametrize("tag", ["__file_size=1", " __FILE_SIZE+=2 ", "__future=ok", "__bad"])
def test_reserved_tags_rejected_even_with_clear(tag):
    with pytest.raises(InvalidArgumentError, match="reserved"):
        validate_user_tags([tag])
    with pytest.raises(InvalidArgumentError, match="reserved"):
        ReindexExecutor._resolve_ingest_options(mode="vectors_only", tags=[tag], tag_mode="clear")


@pytest.mark.asyncio
async def test_public_write_boundaries_reject_internal_tags():
    tags = ["__file_size=1"]
    ctx = RequestContext(user=UserIdentifier("test", "alice"), role=Role.ADMIN)
    coordinator = ContentWriteCoordinator(viking_fs=AsyncMock())
    with pytest.raises(InvalidArgumentError, match="reserved"):
        await coordinator.write(uri="viking://resources/a.md", content="", ctx=ctx, tags=tags)
    with pytest.raises(InvalidArgumentError, match="reserved"):
        await coordinator._apply_set_tags(
            [("viking://resources/a.md", None)],
            tags=tags,
            mode="clear",
            recursive=False,
            ctx=ctx,
            strict=True,
        )
    resources = ResourceService.__new__(ResourceService)
    resources._ensure_initialized = lambda: None
    with pytest.raises(InvalidArgumentError, match="reserved"):
        await resources._submit_resource_ingestion("a.md", ctx, tags=tags)
    sessions = SessionService.__new__(SessionService)
    with pytest.raises(InvalidArgumentError, match="reserved"):
        await sessions.create(ctx=ctx, event_tags=tags)


@pytest.mark.parametrize(
    "tags,size",
    [
        ([], None),
        (["__file_size=0"], 0),
        (["__file_size=123"], 123),
        (["__file_size=-1"], None),
        (["__file_size=1.5"], None),
        (["__file_size=１２"], None),
        (["__file_size=bad"], None),
    ],
)
def test_find_size_is_nullable_stored_bytes(tags, size):
    match = MatchedContext("viking://resources/a.md", ContextType.RESOURCE, search_tags=tags)
    assert file_size_from_tags(tags) == size
    assert match.size == size
    assert (
        FindResult(resources=[match], memories=[], skills=[]).to_dict()["resources"][0]["size"]
        == size
    )
    match.item_uuid = "item"
    assert match.size is None


@pytest.mark.parametrize("incoming", [[], ["team=new"], ["__file_size=9"]])
def test_field_patch_replace_keeps_reserved_tags_and_allows_internal_update(incoming):
    existing = {"search_tags": ["team=old", "__file_size=3", "__future=yes"]}
    tags = FieldPatch({"search_tags": incoming}).resolve(existing)["search_tags"]
    assert "__future=yes" in tags
    assert f"__file_size={9 if incoming == ['__file_size=9'] else 3}" in tags
    assert "team=old" not in tags


@pytest.mark.parametrize("mode", ["replace", "append"])
def test_size_augments_planned_tags_without_changing_mode(mode):
    msg = EmbeddingMsg.for_embed(
        message="preview",
        context_data={"account_id": "test"},
        action="merge",
        field_patch=FieldPatch({"search_tags": ["team=new"]}, {"search_tags": mode}),
    )
    _apply_file_size(msg, 99)
    assert msg.field_patch.modes == {"search_tags": mode}
    resolved = msg.field_patch.resolve({"search_tags": ["team=old", "__file_size=1"]})
    assert set(resolved["search_tags"]) == {"__file_size=99", "team=new"}
