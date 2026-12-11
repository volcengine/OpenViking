# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Transport checks must preserve the specific receipt, never renew ownership."""

import json
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.storage.queuefs.named_queue import NamedQueue
from openviking.storage.queuefs.process_result import ProcessResult


def queue(handler=None):
    client = Mock()
    client.write = AsyncMock(return_value=0)
    item = NamedQueue(Mock(), "/queue", "jobs", dequeue_handler=handler)
    item._async_agfs = client
    return item, client


@pytest.mark.asyncio
async def test_ack_and_retry_use_receipt_from_original_delivery():
    item, client = queue()
    message = {"id": "stable", "data": "{}", "delivery_token": "original"}
    await item.ack("stable", message)
    await item.retry("stable", message)
    assert [call.args[0] for call in client.write.await_args_list] == [
        item.path + "/ack",
        item.path + "/retry",
    ]
    for call in client.write.await_args_list:
        assert json.loads(call.args[1]) == {"id": "stable", "delivery_token": "original"}


@pytest.mark.asyncio
async def test_local_id_receipts_remain_supported():
    item, client = queue()
    await item.retry("stable")
    assert client.write.await_args.args == (item.path + "/retry", b"stable")


@pytest.mark.asyncio
async def test_lost_receipt_prevents_handler_start():
    handler = Mock()
    handler.on_dequeue = AsyncMock(return_value=ProcessResult.success())
    item, client = queue(handler)
    client.write.side_effect = RuntimeError("receipt no longer current")
    with pytest.raises(RuntimeError, match="no longer current"):
        await item.process_dequeued({"id": "stable", "delivery_token": "old"})
    handler.on_dequeue.assert_not_awaited()
