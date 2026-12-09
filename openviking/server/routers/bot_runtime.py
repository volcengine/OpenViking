# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Expose managed Bot Runtime through the authenticated stable API."""

from typing import Literal

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext
from openviking.server.routers import bot

router = APIRouter(prefix="/runtime/v1/tasks", tags=["bot"])


async def _forward(request: Request, ctx: RequestContext, body: dict, action: str = "") -> Response:
    headers = {"X-Gateway-Token": bot.BOT_API_KEY}
    api_key = bot._extract_forward_api_key(request)
    if api_key:
        headers["X-API-Key"] = api_key
    for value, header in (
        (ctx.account_id, "X-OpenViking-Account"),
        (ctx.user.user_id, "X-OpenViking-User"),
        (ctx.actor_peer_id, "X-OpenViking-Actor-Peer"),
    ):
        if value:
            headers[header] = value
    for header in ("Idempotency-Key", "X-Tt-Logid"):
        if value := request.headers.get(header):
            headers[header] = value
    if not action and isinstance(body.get("payload"), dict):
        # 执行连接由当前鉴权结果重建，忽略客户端声称的身份。
        body = {
            **body,
            "payload": bot._attach_openviking_connection(
                body["payload"], request, ctx, include_legacy_user_id=False
            ),
        }
    path = "/runtime/v1/tasks" + ("/" + action if action else "")
    try:
        async with bot._create_bot_proxy_client() as client:
            response = await client.post(
                bot.get_bot_url() + path, json=body, headers=headers, timeout=10
            )
    except httpx.RequestError as error:
        raise HTTPException(503, "Bot Runtime unavailable") from error
    return Response(
        content=response.content,
        status_code=response.status_code,
        media_type="application/json",
    )


@router.post("")
async def create(
    request: Request,
    body: dict = Body(...),
    ctx: RequestContext = Depends(get_request_context),
) -> Response:
    return await _forward(request, ctx, body)


@router.post("/{action}")
async def update(
    action: Literal["status", "cancel", "archive"],
    request: Request,
    body: dict = Body(...),
    ctx: RequestContext = Depends(get_request_context),
) -> Response:
    return await _forward(request, ctx, body, action)
