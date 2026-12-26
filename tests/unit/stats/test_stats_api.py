# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the stats API router."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openviking.server.auth import get_request_context
from openviking.server.routers.stats import router


@pytest.fixture
def mock_service():
    """Create a mock OpenVikingService."""
    service = MagicMock()
    service.vikingdb_manager = AsyncMock()
    service.vikingdb_manager.filter = AsyncMock(return_value=[])

    # Mock session access
    mock_session = MagicMock()
    mock_session.load = AsyncMock()
    mock_stats = MagicMock()
    mock_stats.total_turns = 5
    mock_stats.memories_extracted = 3
    mock_session.stats = mock_stats
    service.sessions.get = AsyncMock(return_value=mock_session)

    return service


@pytest.fixture
def mock_ctx():
    """Create a mock request context."""
    return MagicMock()


@pytest.fixture
def client(mock_service, mock_ctx):
    """Create a test client with mocked dependencies."""
    app = FastAPI()
    app.dependency_overrides[get_request_context] = lambda: mock_ctx
    app.include_router(router)

    with patch("openviking.server.routers.stats.get_service", return_value=mock_service):
        yield TestClient(app)


class TestGetSessionStats:
    def test_session_stats(self, client, mock_service, mock_ctx):
        """Session stats endpoint returns session data without loading messages."""
        response = client.get("/api/v1/stats/sessions/test-session-123")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "ok"
        result = data["result"]
        assert result["session_id"] == "test-session-123"
        assert result["total_turns"] == 5
        assert result["memories_extracted"] == 3
        mock_service.sessions.get.assert_awaited_once_with(
            "test-session-123", mock_ctx, auto_create=False, load_messages=False
        )

    def test_session_not_found(self, client, mock_service):
        """Missing session returns NOT_FOUND error."""
        mock_service.sessions.get.side_effect = KeyError("nonexistent")
        response = client.get("/api/v1/stats/sessions/nonexistent")
        assert response.status_code == 404
        data = response.json()
        assert data["status"] == "error"
        assert data["error"]["code"] == "NOT_FOUND"

    def test_session_internal_error(self, client, mock_service):
        """Unexpected exception returns INTERNAL_ERROR, not NOT_FOUND."""
        mock_service.sessions.get.side_effect = RuntimeError("db timeout")
        response = client.get("/api/v1/stats/sessions/some-session")
        assert response.status_code == 500
        data = response.json()
        assert data["status"] == "error"
        assert data["error"]["code"] == "INTERNAL_ERROR"
