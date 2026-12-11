from openviking.observability.usage_audit.projection import context_write_operation_for_http

SESSION_MESSAGE_ROUTES = (
    "/api/v1/sessions/{session_id}/messages",
    "/api/v1/sessions/{session_id}/messages/batch",
)


def test_session_message_write_routes_count_as_session_add_message():
    for route in SESSION_MESSAGE_ROUTES:
        assert context_write_operation_for_http("POST", route, 200) == "session.add_message"
        assert context_write_operation_for_http("POST", route, 201) == "session.add_message"


def test_failed_session_message_writes_are_not_counted():
    for route in SESSION_MESSAGE_ROUTES:
        assert context_write_operation_for_http("POST", route, 500) is None
        assert context_write_operation_for_http("GET", route, 200) is None
