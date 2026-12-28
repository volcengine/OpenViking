# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import subprocess
import sys
from pathlib import Path
from textwrap import dedent

import pytest


@pytest.mark.parametrize("client_class", ["OpenAI", "AsyncOpenAI"])
def test_model_workers_can_first_access_chat_and_embedding_resources(client_class):
    # A fresh interpreter is necessary: other model tests may import the
    # resources before this regression runs.
    code = dedent("""
        import asyncio
        import sys
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        from openviking import models  # noqa: F401
        import openai

        barrier = Barrier(2)

        def worker(resource):
            client = getattr(openai, sys.argv[1])(
                api_key="synthetic",
                base_url="http://127.0.0.1:1/v1",
            )
            try:
                barrier.wait(timeout=10)
                if resource == "chat":
                    return callable(client.chat.completions.create)
                return callable(client.embeddings.create)
            finally:
                if sys.argv[1] == "AsyncOpenAI":
                    asyncio.run(client.close())
                else:
                    client.close()

        with ThreadPoolExecutor(max_workers=2) as executor:
            assert all(executor.map(worker, ("chat", "embedding")))
    """)
    result = subprocess.run(
        [sys.executable, "-c", code, client_class],
        cwd=Path(__file__).resolve().parents[2],
        timeout=30,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
