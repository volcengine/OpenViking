# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Owner binding for bucket-image normalization into extraction messages."""

import pytest

from openviking.message import ImagePart, Message, TextPart
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.vision_message_normalizer import (
    _normalized_text_parts,
    _resolve_bucket_image_urls,
    build_vision_description_messages,
    replace_image_parts_with_descriptions,
)
from openviking_cli.session.user_id import UserIdentifier

ALICE_URI = "viking://buckets/user/alice/memory/2026/12/21/aaaaaaaaaaaaaaaa.png"
BOB_URI = "viking://buckets/user/bob/memory/2026/12/21/bbbbbbbbbbbbbbbb.png"


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier("account-a", user_id), role=Role.USER)


def test_normalized_text_parts_keeps_owner_uri_and_drops_cross_user_uri():
    message = Message(
        id="m1",
        role="user",
        parts=[
            TextPart("look at these"),
            ImagePart(url=ALICE_URI),
            ImagePart(url=BOB_URI),
        ],
    )

    parts = _normalized_text_parts(message, user_id="alice")

    texts = [part.text for part in parts]
    assert "look at these" in texts
    assert f"[Image]({ALICE_URI})" in texts
    assert not any(BOB_URI in text for text in texts)


def test_normalized_text_parts_without_user_keeps_shape_match():
    message = Message(id="m1", role="user", parts=[ImagePart(url=BOB_URI)])

    parts = _normalized_text_parts(message)

    assert [part.text for part in parts] == [f"[Image]({BOB_URI})"]


def test_build_vision_messages_omits_cross_user_bucket_uri():
    message = Message(
        id="m1",
        role="user",
        parts=[ImagePart(url=BOB_URI), ImagePart(url="https://example.com/cat.png")],
    )

    messages = build_vision_description_messages(message, user_id="alice")
    content = messages[0]["content"]

    image_urls = [item["image_url"]["url"] for item in content if item.get("type") == "image_url"]
    assert image_urls == ["https://example.com/cat.png"]
    assert BOB_URI not in image_urls
    assert not any(BOB_URI in str(item) for item in content)


def test_build_vision_messages_skips_owner_bucket_uri_without_override():
    message = Message(id="m1", role="user", parts=[ImagePart(url=ALICE_URI)])

    messages = build_vision_description_messages(message, user_id="alice")

    assert not any(item.get("type") == "image_url" for item in messages[0]["content"])


@pytest.mark.asyncio
async def test_resolve_bucket_urls_does_not_load_cross_user_uri():
    async def _loader(part):
        raise AssertionError("cross-user bucket image must not be loaded")

    message = Message(id="m1", role="user", parts=[ImagePart(url=BOB_URI)])

    overrides = await _resolve_bucket_image_urls(message, _loader, user_id="alice")

    assert overrides == {}


@pytest.mark.asyncio
async def test_replace_images_drops_cross_user_part_but_keeps_text():
    class FakeVLM:
        def __init__(self):
            self.called = False

        def is_available(self):
            return True

        async def get_vision_completion_async(self, **kwargs):
            self.called = True
            return "should not be needed"

    vlm = FakeVLM()
    message = Message(
        id="m1",
        role="user",
        parts=[TextPart("remember this"), ImagePart(url=BOB_URI)],
    )

    prepared = await replace_image_parts_with_descriptions(
        [message],
        get_vlm=lambda: vlm,
        ctx=_ctx("alice"),
    )

    assert len(prepared) == 1
    texts = [part.text for part in prepared[0].parts if isinstance(part, TextPart)]
    assert texts == ["remember this"]
    assert not any(isinstance(part, ImagePart) for part in prepared[0].parts)
    assert not vlm.called
