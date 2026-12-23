# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Owner binding for bucket-image normalization into extraction messages."""

import pytest

from openviking.message import ImagePart, Message, TextPart
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.vision_message_normalizer import (
    _normalized_text_parts,
    replace_image_parts_with_descriptions,
)
from openviking_cli.session.user_id import UserIdentifier

ALICE_URI = "viking://buckets/user/alice/memory/2026/12/21/aaaaaaaaaaaaaaaa.png"
BOB_URI = "viking://buckets/user/bob/memory/2026/12/21/bbbbbbbbbbbbbbbb.png"


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier("account-a", user_id), role=Role.USER)


@pytest.mark.asyncio
async def test_owner_binding_skips_cross_user_bucket_images():
    message = Message(
        id="m1",
        role="user",
        parts=[TextPart("look at these"), ImagePart(url=ALICE_URI), ImagePart(url=BOB_URI)],
    )
    texts = [part.text for part in _normalized_text_parts(message, user_id="alice")]
    assert "look at these" in texts
    assert f"[Image]({ALICE_URI})" in texts
    assert not any(BOB_URI in text for text in texts)

    class FakeVLM:
        def __init__(self):
            self.called = False

        def is_available(self):
            return True

        async def get_vision_completion_async(self, **kwargs):
            self.called = True
            return "should not be needed"

    vlm = FakeVLM()
    bob_only = Message(
        id="m3",
        role="user",
        parts=[TextPart("remember this"), ImagePart(url=BOB_URI)],
    )
    prepared = await replace_image_parts_with_descriptions(
        [bob_only], get_vlm=lambda: vlm, ctx=_ctx("alice")
    )
    texts = [part.text for part in prepared[0].parts if isinstance(part, TextPart)]
    assert texts == ["remember this"]
    assert not any(isinstance(part, ImagePart) for part in prepared[0].parts)
    assert not vlm.called

    class CountingVFS:
        reads = 0

        async def read_file_bytes(self, uri, **kwargs):
            self.reads += 1
            return b"\x89PNG\r\n\x1a\n" + b"tiny"

    vfs = CountingVFS()
    duplicates = [
        Message(id="d1", role="user", parts=[ImagePart(url=ALICE_URI)]),
        Message(id="d2", role="user", parts=[ImagePart(url=ALICE_URI)]),
    ]
    await replace_image_parts_with_descriptions(
        duplicates, get_vlm=lambda: vlm, viking_fs=vfs, ctx=_ctx("alice")
    )
    assert vfs.reads == 1
