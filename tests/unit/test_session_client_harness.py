# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.server.client_harness import client_harness_from_user_agent
from openviking.session.session import SessionMeta


@pytest.mark.parametrize(
    ("user_agent", "expected"),
    [
        ("openviking-memory-opencode/1.0.0", "opencode"),
        ("openviking-memory-hermes/1.2.3", "hermes"),
        ("OpenViking-Memory-Example-Host/1.2.3-rc.1+build", "example_host"),
        ("", None),
        ("python-httpx/0.28.1", None),
        ("openviking-memory-example/1.2.3 extra", None),
        ("openviking-memory-examplé/1.2.3", None),
        ("openviking-memory-example/", None),
        (f"openviking-memory-{'a' * 33}/1", None),
        (f"openviking-memory-example/{'1' * 81}", None),
    ],
)
def test_client_harness_from_user_agent(user_agent: str, expected: str | None):
    assert client_harness_from_user_agent(user_agent) == expected


def test_session_harness_round_trips_and_is_optional_for_existing_sessions():
    existing = SessionMeta.from_dict({"session_id": "existing"})
    assert existing.harness is None
    assert "harness" not in existing.to_dict()
    written = SessionMeta(session_id="current", harness="hermes").to_dict()
    assert SessionMeta.from_dict(written).harness == "hermes"
