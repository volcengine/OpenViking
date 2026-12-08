# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import time
from typing import Optional

from openviking_cli.utils.logger import get_logger

from .embedding_msg import EmbeddingMsg
from .named_queue import NamedQueue

logger = get_logger(__name__)


class EmbeddingQueue(NamedQueue):
    """EmbeddingQueue: Named queue specifically for processing EmbeddingMsg.

    Supports direct enqueue and dequeue of EmbeddingMsg objects.
    """

    async def enqueue(self, msg: Optional[EmbeddingMsg], *, delivery_id=None, retry_of=None) -> str:
        """Serialize EmbeddingMsg object and store in queue."""
        if msg is None:
            logger.info("Embedding message is None, skipping enqueuing")
            return ""
        msg.queue_enqueued_at = time.time()
        logger.debug(
            "Enqueued embedding message: uri=%s", type(msg.context_data.get("uri", "")).__name__
        )
        payload = msg.to_dict()
        serial_key = msg._model_retry_serial_key or msg.id
        payload["_model_retry_serial"] = serial_key
        return await super().enqueue(
            payload, serial_key=serial_key, message_id=delivery_id, retry_of=retry_of
        )

    async def dequeue(self) -> Optional[EmbeddingMsg]:
        """Get message from queue and deserialize to EmbeddingMsg object."""
        data_dict = await super().dequeue()
        if not data_dict:
            return None
        if "data" in data_dict:
            if isinstance(data_dict["data"], str):
                try:
                    return EmbeddingMsg.from_json(data_dict["data"])
                except Exception as e:
                    logger.debug("Failed to parse message data: %s", type(e).__name__)
                    return None
            elif isinstance(data_dict["data"], dict):
                try:
                    return EmbeddingMsg.from_dict(data_dict["data"])
                except Exception as e:
                    logger.debug(
                        "Failed to create EmbeddingMsg from data dict: %s", type(e).__name__
                    )
                    return None

        # Otherwise try to convert directly from dict
        try:
            return EmbeddingMsg.from_dict(data_dict)
        except Exception:
            return None

    async def peek(self) -> Optional[EmbeddingMsg]:
        """Peek at head message in queue."""
        data_dict = await super().peek()
        if not data_dict:
            return None

        if "data" in data_dict:
            if isinstance(data_dict["data"], str):
                try:
                    return EmbeddingMsg.from_json(data_dict["data"])
                except Exception:
                    return None
            elif isinstance(data_dict["data"], dict):
                try:
                    return EmbeddingMsg.from_dict(data_dict["data"])
                except Exception:
                    return None

        try:
            return EmbeddingMsg.from_dict(data_dict)
        except Exception:
            return None
