"""在 HTTP 边界验证真实 TOS SDK 不会改变已有 CORS 规则字段。"""

import base64
import hashlib
import io
import json
import runpy
from pathlib import Path

import pytest

tos = pytest.importorskip("tos", reason="Requires the workflow dependency: tos==2.9.3")
requests = pytest.importorskip("requests")
SCRIPT = Path(__file__).resolve().parents[2] / ".github/scripts/configure-docs-tos-cors.py"


@pytest.fixture
def cors_http(monkeypatch):
    for key, value in {
        "TOS_ACCESS_KEY": "test-ak",
        "TOS_SECRET_KEY": "test-sk",
        "TOS_REGION": "cn-beijing",
        "TOS_BUCKET": "docs-test",
        "TOS_ENDPOINT": "https://tos-s3-cn-beijing.volces.com",
    }.items():
        monkeypatch.setenv(key, value)
    state = {"rules": [], "error": None, "writes": []}

    def request(_session, method, url, **kwargs):
        assert url == "https://docs-test.tos-cn-beijing.volces.com"
        assert kwargs["params"] == {"cors": ""}
        assert kwargs["headers"]["Authorization"].startswith("TOS4-HMAC-SHA256")
        response = requests.Response()
        if method == "GET":
            response.status_code = 403 if state["error"] == "AccessDenied" else 404
            payload = {"Code": state["error"], "Message": "test error"}
            if not state["error"]:
                response.status_code = 200
                payload = {"CORSRules": state["rules"]}
        else:
            assert method == "PUT"
            data = kwargs["data"]
            assert (
                kwargs["headers"]["Content-MD5"]
                == base64.b64encode(hashlib.md5(data).digest()).decode()
            )
            payload = {}
            response.status_code = 200
            state["rules"] = json.loads(data)["CORSRules"]
            state["writes"].append(state["rules"])
        body = json.dumps(payload).encode()
        response.headers = {
            "Content-Length": str(len(body)),
            "x-tos-request-id": "test-request",
        }
        response.raw = io.BytesIO(body)
        return response

    monkeypatch.setattr(requests.Session, "request", request)
    return state


def run_script():
    runpy.run_path(str(SCRIPT), run_name="__main__")


@pytest.mark.parametrize("max_age", [0, 120, 3600])
def test_existing_rules_round_trip_and_repeat(cors_http, max_age):
    existing = {
        "AllowedOrigins": ["https://existing.example"],
        "AllowedMethods": ["PUT"],
        "AllowedHeaders": [],
        "ExposeHeaders": ["ETag"],
        "MaxAgeSeconds": max_age,
        "ResponseVary": False,
        "FutureField": {"enabled": False},
    }
    cors_http["rules"] = [existing]
    run_script()
    assert cors_http["rules"][1] == existing
    assert cors_http["rules"][0] == {
        "AllowedOrigins": ["*"],
        "AllowedMethods": ["GET", "HEAD"],
        "AllowedHeaders": ["*"],
        "MaxAgeSeconds": 3600,
    }
    # 模拟服务端返回显式默认值，重复部署仍复用整条规则。
    cors_http["rules"][0]["ResponseVary"] = False
    cors_http["rules"][0]["ExposeHeaders"] = []
    run_script()
    assert len(cors_http["rules"]) == 2
    assert cors_http["rules"][0]["ResponseVary"] is False
    assert cors_http["rules"][0]["ExposeHeaders"] == []
    assert cors_http["rules"][1] == existing


def test_missing_configuration_creates_rule(cors_http):
    cors_http["error"] = "NoSuchCORSConfiguration"
    run_script()
    assert len(cors_http["writes"]) == 1
    assert cors_http["rules"][0]["AllowedOrigins"] == ["*"]


def test_permission_error_does_not_overwrite_rules(cors_http):
    cors_http["error"] = "AccessDenied"
    with pytest.raises(tos.exceptions.TosServerError):
        run_script()
    assert cors_http["writes"] == []
