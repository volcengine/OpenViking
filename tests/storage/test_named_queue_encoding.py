"""线程中的队列编码必须保持原始 JSON 线格式。"""

import json
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.storage.queuefs.named_queue import NamedQueue


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {"中文": "空格 \n 😀", "plan": {"values": (1, None, True, 1.5)}},
        "opaque 中文\n",
    ],
    ids=["semantic_dict", "raw_string"],
)
async def test_enqueue_keeps_original_json_bytes(monkeypatch, payload):
    client = AsyncMock(spec=AsyncAGFSClient)
    client.write.return_value = "message-1"
    monkeypatch.setattr("openviking.storage.queuefs.named_queue.AsyncAGFSClient", lambda _: client)
    queue = NamedQueue(object(), "/queue", "test")
    result = await queue.enqueue(payload)
    expected = json.dumps(payload) if isinstance(payload, dict) else payload
    assert result == "message-1"
    client.write.assert_awaited_once_with(
        f"{queue.path}/enqueue", expected.encode("utf-8")
    )
