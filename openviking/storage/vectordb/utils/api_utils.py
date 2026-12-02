# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from typing import Any, Dict, Optional

from requests import Response

from openviking.storage.errors import ConnectionError


def raise_if_rate_limited(response: Response, action: str) -> None:
    """Preserve an upstream 429 before a read treats a failed response as a miss."""
    if response.status_code == 429:
        raise ConnectionError(
            f"Request to {action} failed: 429 {response.text}",
            status_code=429,
            retryable=True,
            action=action,
        )


def form_error(err: Any, code: int = 400, data: Optional[Dict] = None) -> tuple:
    if data is None:
        data = {}
    return {"code": code, "message": str(err), "data": data}, 400


def form_res(data: Any = None, code: int = 200, message: str = "success") -> tuple:
    if data is None:
        data = {}
    return {"code": code, "message": str(message), "data": data}, 200
