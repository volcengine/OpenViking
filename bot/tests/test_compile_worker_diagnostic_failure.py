import asyncio
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile import pipeline as pipeline_module

from bot.tests.test_compile_markdown import pipeline as pipeline


@pytest.mark.parametrize("error", [ValueError("Model failure"), asyncio.CancelledError()])
async def test_worker_error_record_failure_preserves_original_error(pipeline, monkeypatch, error):
    async def record(*args, kind, **kwargs):
        if kind == "worker_error":
            raise OSError("Diagnostic write failed")

    monkeypatch.setattr(pipeline.loop, "record", record)
    monkeypatch.setattr(pipeline_module, "write_drafts", AsyncMock(side_effect=error))
    with pytest.raises(type(error)) as caught:
        await pipeline.generate("worker", "Synthetic test", {}, [], stage="map")
    assert caught.value is error
