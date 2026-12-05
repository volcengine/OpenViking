# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression test: a proxy-configured Telegram channel must build its app."""

import pytest

from vikingbot.channels.telegram import _build_telegram_application


@pytest.mark.parametrize("proxy", ["http://127.0.0.1:7893", "socks5://127.0.0.1:1080", None, ""])
def test_build_telegram_application_accepts_proxy(proxy: str | None) -> None:
    # python-telegram-bot rejects Application.Builder.proxy() once a request
    # instance is set, which used to crash the channel on startup whenever the
    # config carried a proxy. The proxy belongs on the request instead.
    app = _build_telegram_application("123:abc", proxy)
    assert app is not None
