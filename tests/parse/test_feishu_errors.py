# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for Feishu OpenAPI error mapping."""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openviking.parse.accessors.feishu_accessor import FeishuAccessor, _raise_from_lark_response
from openviking_cli.exceptions import OpenVikingError


def _fake_response(
    *,
    code: int,
    msg: str,
    http_status: int = 400,
):
    return SimpleNamespace(
        code=code,
        msg=msg,
        raw=SimpleNamespace(status_code=http_status),
    )


def _raised_error(response, *, operation="resolve wiki node", resource=None):
    with pytest.raises(OpenVikingError) as exc_info:
        _raise_from_lark_response(response, operation=operation, resource=resource)
    return exc_info.value


@pytest.mark.parametrize("feishu_code", [1770032, 131006])
def test_maps_feishu_forbidden_to_permission_denied_and_keeps_details(feishu_code):
    response = _fake_response(
        code=feishu_code,
        msg="forBidden",
        http_status=400,
    )
    exc = _raised_error(
        response,
        operation="fetch document blocks",
        resource="doc_token",
    )

    assert exc.code == "PERMISSION_DENIED"
    assert f"code={feishu_code}, msg=forBidden" in exc.message
    assert exc.details["feishu_code"] == feishu_code
    assert exc.details["feishu_msg"] == "forBidden"
    assert exc.details["http_status"] == 400
    assert exc.details["resource"] == "doc_token"


def test_maps_missing_bitable_scope_without_parsing_message():
    response = _fake_response(
        code=99991672,
        msg="opaque provider message",
        http_status=400,
    )

    exc = _raised_error(response, operation="list bitable tables")

    assert exc.code == "FAILED_PRECONDITION"
    assert exc.message == (
        "Feishu application is missing required Bitable permissions: "
        "code=99991672, msg=opaque provider message"
    )


def test_image_403_logs_permission_hint_without_provider_message(monkeypatch):
    accessor = FeishuAccessor()
    response = _fake_response(code=99991672, msg="private details", http_status=403)
    response.success = lambda: False
    monkeypatch.setattr(accessor, "_get_client", Mock())
    monkeypatch.setattr(accessor, "_call_api", Mock(return_value=response))
    log = Mock()
    monkeypatch.setattr("openviking.parse.accessors.feishu_accessor.logger.info", log)

    assert accessor._download_image("image-token") is None
    assert "docs:document.media:download" in log.call_args.args[0]
    assert response.msg not in str(log.call_args)
    assert log.call_args.kwargs["extra"]["http_status_code"] == 403
    assert log.call_args.kwargs["extra"]["degraded"] is True


@pytest.mark.parametrize(
    ("http_status", "error_code"),
    [
        (401, "UNAUTHENTICATED"),
        (404, "NOT_FOUND"),
        (429, "RESOURCE_EXHAUSTED"),
        (500, "UNAVAILABLE"),
        (400, "INVALID_ARGUMENT"),
    ],
)
def test_maps_http_status_to_openviking_error(http_status, error_code):
    response = _fake_response(code=123, msg="failed", http_status=http_status)

    exc = _raised_error(response)

    assert exc.code == error_code
    assert exc.details["feishu_code"] == 123
    assert exc.details["http_status"] == http_status
    for code in (99991400, 1061045):
        assert _raised_error(_fake_response(code=code, msg="limit", http_status=400)).code == "RESOURCE_EXHAUSTED"
