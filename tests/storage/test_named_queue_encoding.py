"""线程中的队列编码必须保持原始 JSON 线格式。"""

import json
from unittest.mock import AsyncMock

import pytest

from openviking.storage.queuefs.named_queue import NamedQueue, _encode_payload
from openviking.storage.queuefs.queue_middleware import EnqueueContext


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {"中文": "空格 \n 😀", "values": (1, None, True, 1.5), 7: "integer key"},
        {"value": float("nan"), "nested": {"a": [False, "é"]}},
        "opaque 中文\n",
    ],
)
async def test_enqueue_keeps_original_json_bytes(payload):
    queue = NamedQueue.__new__(NamedQueue)
    queue.path = "/queue/test"
    queue._async_agfs = AsyncMock()
    queue._async_agfs.write.return_value = "message-1"
    result = await queue._enqueue(EnqueueContext("test", payload))
    expected = json.dumps(payload) if isinstance(payload, dict) else payload
    assert result == "message-1"
    queue._async_agfs.write.assert_awaited_once_with(
        f"{queue.path}/enqueue", expected.encode("utf-8")
    )


def test_json_encoding_rejects_unsupported_values():
    with pytest.raises(TypeError):
        _encode_payload({"value": object()})
