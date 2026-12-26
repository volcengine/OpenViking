# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session statistics endpoints for OpenViking HTTP Server."""

from fastapi import APIRouter, Depends, Path

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.server.responses import error_response
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils import get_logger

router = APIRouter(prefix="/api/v1/stats", tags=["stats"])
logger = get_logger(__name__)


@router.get("/sessions/{session_id}")
async def get_session_stats(
    session_id: str = Path(..., description="Session ID"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Get extraction statistics for a specific session."""
    service = get_service()
    try:
        session = await service.sessions.get(
            session_id, _ctx, auto_create=False, load_messages=False
        )
        result = {
            "session_id": session_id,
            "total_turns": session.stats.total_turns,
            "memories_extracted": session.meta.memories_extracted.get("total", 0),
        }
        return Response(status="ok", result=result)
    except (KeyError, NotFoundError):
        return error_response(code="NOT_FOUND", message=f"Session not found: {session_id}")
    except Exception as e:
        logger.error("Failed to get session stats for %s: %s", session_id, e)
        return error_response(
            code="INTERNAL_ERROR",
            message=f"Failed to retrieve session stats: {type(e).__name__}",
        )
