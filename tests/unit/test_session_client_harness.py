from openviking.server.auth import client_harness_from_user_agent
from openviking.session.session import SessionMeta


def test_only_recognized_native_user_agents_supply_a_client_harness():
    assert client_harness_from_user_agent("openviking-memory-opencode/1.0.0") == "opencode"
    assert client_harness_from_user_agent("openviking-memory-hermes/1.2.3") == "hermes"
    assert client_harness_from_user_agent("openviking-memory-unknown/1.0.0") is None
    assert client_harness_from_user_agent("openviking-memory-hermes/1.2.3 appended") is None


def test_session_harness_round_trips_and_is_optional_for_existing_sessions():
    assert SessionMeta.from_dict({"session_id": "existing"}).harness is None
    written = SessionMeta(session_id="current", harness="hermes").to_dict()
    assert SessionMeta.from_dict(written).harness == "hermes"
