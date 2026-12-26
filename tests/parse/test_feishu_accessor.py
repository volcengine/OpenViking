# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for FeishuAccessor supported types, user token, and image handling."""

import asyncio
import json
import subprocess
import sys
from contextlib import nullcontext
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from lark_oapi.core.cache import ICache

from openviking.parse.accessors.feishu_accessor import (
    _MAX_MEDIA_DOWNLOAD_CONTEXTS,
    FeishuAccessor,
    _FeishuWikiTreeNode,
)
from openviking.parse.accessors.feishu_session import FeishuApiSession
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError
from openviking_cli.utils.config.parser_config import FeishuConfig


@pytest.mark.parametrize(
    "name,email,expected",
    [
        ("张三", "one@example.com", "@张三（one@example.com）"),
        ("张三", "", "@张三（ou_1）"),
        ("", "", "@ou_1"),
        ("", "one@example.com", "@ou_1（one@example.com）"),
        (
            " A  [B]_*\n<C>\\ ",
            " a_b@example.com ",
            r"@A  \[B\]\_\* &lt;C&gt;\\（a_b@example.com）",
        ),
    ],
)
def test_docx_mentions_display_rules(name, email, expected):
    assert FeishuAccessor._format_docx_mention("ou_1", name, email) == expected


def _docx_mention_block(block_id, user_ids, attr="text", block_type=2):
    from lark_oapi.api.docx.v1 import Block

    return Block(
        {
            "block_id": block_id,
            "block_type": block_type,
            attr: {"elements": [{"mention_user": {"user_id": user_id}} for user_id in user_ids]},
        }
    )


def _docx_mention_response(employees, abnormals=()):
    return _FakeMediaResponse(
        content=json.dumps(
            {
                "code": 0,
                "data": {
                    "employees": [{"base_info": employee} for employee in employees],
                    "abnormals": list(abnormals),
                },
            }
        ).encode()
    )


def test_docx_mentions_parse_with_import_identity(monkeypatch):
    from lark_oapi import AccessTokenType, HttpMethod
    from lark_oapi.api.docx.v1 import Block

    from openviking.parse.accessors import feishu_accessor
    from openviking.parse.accessors.feishu_retry import feishu_execution_scope

    feishu_accessor._MENTION_LABEL_CACHE.clear()
    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=FeishuConfig(app_id="test-app", app_secret="test-secret"),
    )
    monkeypatch.setattr(
        accessor._session, "tenant_token_cache_scope", lambda: nullcontext("app-token")
    )

    def employees(request, option):
        assert request.http_method == HttpMethod.POST
        assert request.uri == "/open-apis/directory/v1/employees/mget"
        assert request.token_types == {AccessTokenType.TENANT}
        assert dict(request.queries) == {"employee_id_type": "open_id"}
        assert set(request.body["required_fields"]) == {
            "base_info.employee_id",
            "base_info.name",
            "base_info.enterprise_email",
            "base_info.email",
        }
        return _docx_mention_response(
            [
                {
                    "employee_id": user_id,
                    "name": {"name": {"default_value": "张三"}},
                    "enterprise_email": f"{user_id}@corp.example" if user_id == "ou0" else "",
                    "email": "" if user_id == "ou3" else f"{user_id}@example.com",
                }
                for user_id in request.body["employee_ids"]
            ],
            [{"id": "ou2", "row_error": 1000}],
        )

    request = MagicMock(side_effect=employees)
    monkeypatch.setattr(accessor, "_get_client", lambda **kwargs: SimpleNamespace(request=request))
    board = Block({"block_id": "board", "block_type": 43, "board": {"token": "board"}})
    monkeypatch.setattr(
        accessor, "_read_whiteboard", lambda *args: SimpleNamespace(markdown="board text", preview=None)
    )
    blocks = [
        _docx_mention_block("page", ["ou0"], "page", 1),
        _docx_mention_block("body", ["ou0", "ou1", "ou2", "ou3"]),
        board,
    ]
    monkeypatch.setattr(accessor, "_fetch_all_blocks", lambda *a, **k: blocks)

    with feishu_execution_scope():
        default_markdown, default_title = accessor._parse_docx("doc", None)
        assert default_title == "@ou0"
        assert "@ou1" in default_markdown
        assert "board text" in default_markdown
        request.assert_not_called()
        markdown, title = accessor._parse_docx("doc", None, expand_mentions=True)
        accessor._parse_docx("doc", None, expand_mentions=True)

    assert title == "@张三（ou0@corp.example）"
    assert markdown.startswith(f"# {title}\n\n{title}")
    assert "@张三（ou1@example.com）" in markdown
    assert "@ou2" in markdown
    assert request.call_count == 2
    assert request.call_args_list[1].args[0].body["employee_ids"] == ["ou2", "ou3"]

    # A caller-supplied token has no trusted application cache identity.
    isolated_cache = MagicMock()
    monkeypatch.setattr(feishu_accessor, "_MENTION_LABEL_CACHE", isolated_cache)
    monkeypatch.setattr(accessor._session, "tenant_access_token", "explicit-tenant-token")
    with feishu_execution_scope():
        accessor._parse_docx("doc", None, expand_mentions=True)
    isolated_cache.get.assert_not_called()
    isolated_cache.put.assert_not_called()
    assert request.call_args.args[1].tenant_access_token == "explicit-tenant-token"


@pytest.mark.parametrize("failure", ["http", "oauth"])
def test_docx_mentions_failures_preserve_ids_and_import(monkeypatch, failure):
    from openviking.connector.auth import ExternalFeishuToken, check_feishu_auth, feishu_token_scope
    from openviking.parse.accessors.feishu_retry import feishu_execution_scope
    from openviking_cli.exceptions import InternalError

    provider = None
    if failure == "oauth":
        client = SimpleNamespace(
            get_oauth_access_token=MagicMock(side_effect=InternalError("expired"))
        )
        monkeypatch.setattr(
            "openviking.connector.auth.external_auth_url", lambda: "https://oauth.example"
        )
        monkeypatch.setattr("openviking.connector.auth.ConnectorClient", lambda *a, **k: client)
        provider = ExternalFeishuToken({"account_id": "test"}, "key")
    accessor = FeishuAccessor()._new_operation("https://example.feishu.cn/docx/doc")
    request = MagicMock(side_effect=[_FakeMediaResponse(status_code=403)])
    monkeypatch.setattr(accessor, "_get_client", lambda **kwargs: SimpleNamespace(request=request))
    monkeypatch.setattr(
        accessor, "_fetch_all_blocks", lambda *a, **k: [_docx_mention_block("body", ["ou0"])]
    )
    resource = SimpleNamespace(cleanup=MagicMock())

    with feishu_token_scope(provider), feishu_execution_scope():
        markdown, _ = accessor._parse_docx("doc", "user-token", expand_mentions=True)
        assert check_feishu_auth(resource) is resource

    assert markdown == "@ou0"
    if provider:
        assert provider._error is None
        request.assert_not_called()
    else:
        request.assert_called_once()
    resource.cleanup.assert_not_called()


class _SuccessResponse:
    def __init__(self, data):
        self.data = data
        self.code = 0
        self.msg = ""

    @staticmethod
    def success():
        return True


def test_server_and_feishu_session_setup_do_not_import_sdk():
    # Use a fresh interpreter because the cache tests load the real SDK interface.
    script = """
import sys
import openviking.server.bootstrap
from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.resource.feishu_watch_auth import FeishuOAuthClient
from openviking_cli.utils.config.parser_config import FeishuConfig

config = FeishuConfig(app_id="test", app_secret="test")
FeishuAccessor()._new_operation("https://example.feishu.cn/docx/doc", config=config)
FeishuOAuthClient.from_config(config)
assert "lark_oapi" not in sys.modules
"""
    subprocess.run([sys.executable, "-c", script], check=True)


def test_generated_doc_url_uses_account_feishu_domain():
    accessor = FeishuAccessor()._new_operation(
        "https://example.larksuite.com/docx/token",
        config=FeishuConfig(domain="https://open.larksuite.com"),
    )

    assert accessor._build_feishu_doc_url("doc", "token") == (
        "https://open.larksuite.com/docs/token"
    )


class _FakeRequestOption:
    def __init__(self):
        self.user_access_token = None
        self.tenant_access_token = None

    @staticmethod
    def builder():
        return _FakeRequestOptionBuilder()


class _FakeRequestOptionBuilder:
    def __init__(self):
        self._option = _FakeRequestOption()

    def user_access_token(self, token):
        self._option.user_access_token = token
        return self

    def tenant_access_token(self, token):
        self._option.tenant_access_token = token
        return self

    def build(self):
        return self._option


class _FakeClientBuilder:
    def __init__(self):
        self.domain_value = None
        self.timeout_value = None
        self.app_id_value = None
        self.app_secret_value = None
        self.enable_set_token_value = False
        self.cache_value = None

    def domain(self, value):
        self.domain_value = value
        return self

    def timeout(self, value):
        self.timeout_value = value
        return self

    def app_id(self, value):
        self.app_id_value = value
        return self

    def app_secret(self, value):
        self.app_secret_value = value
        return self

    def enable_set_token(self, value):
        self.enable_set_token_value = value
        return self

    def cache(self, value):
        self.cache_value = value
        return self

    def build(self):
        return SimpleNamespace(
            domain=self.domain_value,
            timeout=self.timeout_value,
            app_id=self.app_id_value,
            app_secret=self.app_secret_value,
            enable_set_token=self.enable_set_token_value,
            cache=self.cache_value,
        )


class _FakeClient:
    @staticmethod
    def builder():
        return _FakeClientBuilder()


class _FakeBaseResponse:
    def __init__(self):
        self.code = None
        self.msg = ""
        self.raw = None

    def success(self):
        return self.code == 0


class _FakeBaseRequest:
    @staticmethod
    def builder():
        return _FakeBaseRequestBuilder()


class _FakeBaseRequestBuilder:
    def __init__(self):
        self._request = SimpleNamespace(http_method=None, uri=None, token_types=None)
        self._request.queries = {}
        self._request.add_query = self._request.queries.__setitem__

    def http_method(self, method):
        self._request.http_method = method
        return self

    def uri(self, uri):
        self._request.uri = uri
        return self

    def token_types(self, token_types):
        self._request.token_types = token_types
        return self

    def build(self):
        return self._request


class _FakeRawResponse:
    def __init__(self, content=b"image-bytes", status_code=200, headers=None):
        self.content = content
        self.status_code = status_code
        self.headers = headers or {}


class _FakeMediaResponse:
    def __init__(
        self,
        content=b"image-bytes",
        success=True,
        code=0,
        msg="",
        headers=None,
        status_code=200,
    ):
        self.raw = _FakeRawResponse(content, status_code=status_code, headers=headers)
        self.code = code
        self.msg = msg
        self._success = success

    def success(self):
        return self._success


class _FakeTransport:
    response = None
    calls = []

    @classmethod
    def execute(cls, config, request, option):
        cls.calls.append((config, request, option))
        return cls.response


def _fake_verify(config, request, option):
    return None


class _FakeListDocumentBlockRequest:
    @staticmethod
    def builder():
        return _FakeListDocumentBlockRequestBuilder()


class _FakeListDocumentBlockRequestBuilder:
    def __init__(self):
        self._request = SimpleNamespace(document_id=None)

    def document_id(self, document_id):
        self._request.document_id = document_id
        return self

    def page_size(self, _page_size):
        return self

    def document_revision_id(self, _revision_id):
        return self

    def user_id_type(self, user_id_type):
        self._request.user_id_type = user_id_type
        return self

    def build(self):
        return self._request


class _FakeTypedRequest:
    @staticmethod
    def builder():
        return _FakeTypedRequestBuilder()


class _FakeTypedRequestBuilder:
    def __init__(self):
        self._request = SimpleNamespace()

    def __getattr__(self, name):
        def _set(value):
            setattr(self._request, name, value)
            return self

        return _set

    def build(self):
        return self._request


def _install_fake_lark_modules(monkeypatch):
    _FakeTransport.response = None
    _FakeTransport.calls = []
    lark = ModuleType("lark_oapi")
    lark.BaseRequest = _FakeBaseRequest
    lark.Client = _FakeClient
    lark.HttpMethod = SimpleNamespace(GET="GET")
    lark.AccessTokenType = SimpleNamespace(TENANT="tenant", USER="user")
    docx_v1 = ModuleType("lark_oapi.api.docx.v1")
    docx_v1.ListDocumentBlockRequest = _FakeListDocumentBlockRequest
    wiki_v2 = ModuleType("lark_oapi.api.wiki.v2")
    wiki_v2.GetNodeSpaceRequest = _FakeTypedRequest
    bitable_v1 = ModuleType("lark_oapi.api.bitable.v1")
    bitable_v1.ListAppTableRequest = _FakeTypedRequest
    bitable_v1.ListAppTableFieldRequest = _FakeTypedRequest
    bitable_v1.ListAppTableRecordRequest = _FakeTypedRequest
    core_model = ModuleType("lark_oapi.core.model")
    core_model.BaseResponse = _FakeBaseResponse
    core_model.RequestOption = _FakeRequestOption
    core_http = ModuleType("lark_oapi.core.http")
    core_http.Transport = _FakeTransport
    core_token = ModuleType("lark_oapi.core.token")
    core_token.verify = _fake_verify
    monkeypatch.setitem(sys.modules, "lark_oapi", lark)
    monkeypatch.setitem(sys.modules, "lark_oapi.api.docx.v1", docx_v1)
    monkeypatch.setitem(sys.modules, "lark_oapi.api.wiki.v2", wiki_v2)
    monkeypatch.setitem(sys.modules, "lark_oapi.api.bitable.v1", bitable_v1)
    monkeypatch.setitem(sys.modules, "lark_oapi.core.model", core_model)
    monkeypatch.setitem(sys.modules, "lark_oapi.core.http", core_http)
    monkeypatch.setitem(sys.modules, "lark_oapi.core.token", core_token)
    monkeypatch.setattr(
        FeishuAccessor,
        "_stream_download",
        staticmethod(
            lambda config, request, option, max_bytes: _FakeTransport.execute(
                config, request, option
            )
        ),
    )


def _use_fake_client(monkeypatch, accessor: FeishuAccessor, client):
    monkeypatch.setattr(accessor, "_get_client", lambda **_kwargs: client)
    accessor._session = SimpleNamespace(
        tenant_token_cache_scope=lambda: nullcontext("test-tenant-token"),
        tenant_access_token=None,
    )
    monkeypatch.setattr(
        FeishuApiSession,
        "tenant_token_cache_scope",
        lambda _self: nullcontext("test-tenant-token"),
    )
    monkeypatch.setattr(
        accessor,
        "_user_request_option",
        lambda token: _FakeRequestOption.builder().user_access_token(token).build()
        if token
        else None,
    )


def _feishu_config(**kwargs) -> FeishuConfig:
    return FeishuConfig(**kwargs)


def _operation(
    accessor: FeishuAccessor,
    *,
    config: FeishuConfig | None = None,
) -> FeishuAccessor:
    return accessor._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=config,
    )


def test_user_token_client_uses_configured_domain_without_app_credentials(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    accessor = _operation(
        FeishuAccessor(),
        config=_feishu_config(domain="https://open.larksuite.com"),
    )

    client = accessor._get_client(use_user_token=True)

    assert client.domain == "https://open.larksuite.com"
    assert client.app_id is None
    assert client.app_secret is None
    assert client.enable_set_token is True


def test_tenant_token_client_requires_credentials(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    monkeypatch.delenv("FEISHU_APP_ID", raising=False)
    monkeypatch.delenv("FEISHU_APP_SECRET", raising=False)
    accessor = _operation(FeishuAccessor())

    with pytest.raises(ValueError, match="credentials not configured"):
        accessor._get_client()


def test_tenant_token_client_uses_environment_credentials(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    monkeypatch.setenv("FEISHU_APP_ID", "env-app")
    monkeypatch.setenv("FEISHU_APP_SECRET", "env-secret")
    accessor = _operation(FeishuAccessor())

    client = accessor._get_client()

    assert client.app_id == "env-app"
    assert client.app_secret == "env-secret"


def test_tenant_clients_install_account_scoped_sdk_cache(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    accessor = _operation(
        FeishuAccessor(),
        config=_feishu_config(app_id="account-app", app_secret="account-secret"),
    )
    client = accessor._get_client(use_user_token=False)

    assert isinstance(client.cache, ICache)
    assert client.enable_set_token is True


def test_shared_accessor_keeps_concurrent_operation_contexts_isolated(monkeypatch):
    accessor = FeishuAccessor()

    async def return_domain(worker, _source, **_kwargs):
        await asyncio.sleep(0)
        return worker._get_config().domain

    monkeypatch.setattr(FeishuAccessor, "_access", return_domain)

    async def run_concurrently():
        return await asyncio.gather(
            accessor.access(
                "https://one.feishu.cn/docx/one",
                feishu_config=_feishu_config(domain="https://open.one.example"),
            ),
            accessor.access(
                "https://two.feishu.cn/docx/two",
                feishu_config=_feishu_config(domain="https://open.two.example"),
            ),
        )

    assert asyncio.run(run_concurrently()) == [
        "https://open.one.example",
        "https://open.two.example",
    ]
    assert accessor._session is None


def test_client_cache_is_scoped_to_one_operation(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    first = _operation(
        FeishuAccessor(),
        config=_feishu_config(app_id="first", app_secret="secret"),
    )
    second = _operation(
        FeishuAccessor(),
        config=_feishu_config(app_id="second", app_secret="secret"),
    )

    first_client = first._get_client()

    assert first._get_client() is first_client
    assert second._get_client() is not first_client
    assert first_client.app_id == "first"
    assert second._get_client().app_id == "second"


def test_feishu_api_lists_paginated_content_with_user_token(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    list_blocks = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(items=[], has_more=False, page_token=None),
        )
    )
    list_drive = MagicMock(
        side_effect=[
            _SuccessResponse(
                SimpleNamespace(
                    files=[SimpleNamespace(token="doc_token")],
                    has_more=True,
                    next_page_token="page-2",
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    files=[SimpleNamespace(token="file_token")],
                    has_more=False,
                    next_page_token=None,
                )
            ),
        ]
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(
        docx=SimpleNamespace(v1=SimpleNamespace(document_block=SimpleNamespace(list=list_blocks))),
        request=list_drive,
    ))

    blocks = accessor._fetch_all_blocks("doc_token", feishu_access_token="u-test")
    children = accessor._list_drive_folder_children(
        "folder_token",
        feishu_access_token="u-test",
    )

    assert blocks == []
    assert [child.token for child in children] == ["doc_token", "file_token"]
    request, option = list_blocks.call_args.args
    assert request.document_id == "doc_token"
    assert request.user_id_type == "open_id"
    assert option.user_access_token == "u-test"
    assert list_drive.call_args_list[1].args[0].queries["page_token"] == "page-2"
    assert all(call.args[1].user_access_token == "u-test" for call in list_drive.call_args_list)


def test_feishu_api_lists_paginated_wiki_children_with_user_token(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    list_wiki_children = MagicMock(
        side_effect=[
            _SuccessResponse(
                SimpleNamespace(
                    items=[
                        SimpleNamespace(
                            space_id="space",
                            node_token="child-doc",
                            title="Child Doc",
                            obj_type="docx",
                            obj_token="doc_token",
                        )
                    ],
                    has_more=True,
                    page_token="page-2",
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    items=[
                        SimpleNamespace(
                            space_id="space",
                            node_token="child-file",
                            title="Attachment.pdf",
                            obj_type="file",
                            obj_token="file_token",
                        )
                    ],
                    has_more=False,
                    page_token=None,
                )
            ),
        ]
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=list_wiki_children))

    children = accessor._list_wiki_node_children(
        "space",
        "parent",
        feishu_access_token="u-test",
    )

    assert [child.wiki_node_token for child in children] == ["child-doc", "child-file"]
    assert [child.obj_type for child in children] == ["docx", "file"]
    assert list_wiki_children.call_args_list[0].args[0].uri == (
        "/open-apis/wiki/v2/spaces/space/nodes"
    )
    assert list_wiki_children.call_args_list[0].args[0].queries["parent_node_token"] == "parent"
    assert list_wiki_children.call_args_list[1].args[0].queries["page_token"] == "page-2"
    assert all(
        call.args[1].user_access_token == "u-test"
        for call in list_wiki_children.call_args_list
    )


def test_resolve_image_refs_respects_download_images_disabled():
    accessor = _operation(
        FeishuAccessor(),
        config=_feishu_config(download_images=False),
    )
    markdown = "![screenshot](feishu://image/img_token_123)"

    updated, images = accessor._resolve_image_refs(markdown)

    assert updated == markdown
    assert images == {}


def test_resolve_image_refs_downloads_media_and_rewrites_markdown(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(return_value=_FakeMediaResponse(b"\x89PNG\r\n"))
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))

    updated, images = accessor._resolve_image_refs(
        "before ![screenshot](feishu://image/img_token_123) after",
    )

    assert updated == "before ![screenshot](images/img_token_123.png) after"
    assert images == {"images/img_token_123.png": b"\x89PNG\r\n"}
    request = request_media.call_args.args[0]
    assert request.http_method == "GET"
    assert request.uri == "/open-apis/drive/v1/medias/img_token_123/download"


def test_resolve_image_refs_uses_content_type_extension(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(
        return_value=_FakeMediaResponse(
            b"\xff\xd8\xff\xe0jpeg-bytes",
            headers={"Content-Type": "image/jpeg"},
        )
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))

    updated, images = accessor._resolve_image_refs("![j](feishu://image/img_token_jpeg)")

    assert updated == "![j](images/img_token_jpeg.jpg)"
    assert images == {"images/img_token_jpeg.jpg": b"\xff\xd8\xff\xe0jpeg-bytes"}


def test_resolve_image_refs_falls_back_to_byte_magic_extension(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    # No usable Content-Type header; extension must come from WebP byte magic.
    webp_bytes = b"RIFF\x00\x00\x00\x00WEBPfake"
    request_media = MagicMock(return_value=_FakeMediaResponse(webp_bytes, headers={}))
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))

    updated, images = accessor._resolve_image_refs("![w](feishu://image/img_token_webp)")

    assert updated == "![w](images/img_token_webp.webp)"
    assert images == {"images/img_token_webp.webp": webp_bytes}


def test_resolve_image_refs_tries_distinct_permission_contexts(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(
        side_effect=[
            _FakeMediaResponse(success=False, code=400, status_code=400),
            _FakeMediaResponse(b"\x89PNG\r\n"),
        ]
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))

    updated, images = accessor._resolve_image_refs(
        "![s](feishu://image/shared-token)",
        media_download_extras={"shared-token": ["context-one", "context-two", None]},
    )

    assert updated == "![s](images/shared-token.png)"
    assert images == {"images/shared-token.png": b"\x89PNG\r\n"}
    requests = [call.args[0] for call in request_media.call_args_list]
    assert [request.queries["extra"] for request in requests] == [
        "context-one",
        "context-two",
    ]


@pytest.mark.parametrize(
    ("feishu_access_token", "token_type"),
    [(None, "tenant"), ("u-test", "user")],
)
def test_resolve_image_refs_falls_back_to_token_only(
    monkeypatch,
    feishu_access_token,
    token_type,
):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(
        side_effect=[
            _FakeMediaResponse(success=False, code=400, status_code=400),
            _FakeMediaResponse(b"\x89PNG\r\n"),
        ]
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))

    updated, images = accessor._resolve_image_refs(
        "![s](feishu://image/shared-token)",
        feishu_access_token=feishu_access_token,
        media_download_extras={"shared-token": ["permission-context"]},
    )

    assert updated == "![s](images/shared-token.png)"
    assert images == {"images/shared-token.png": b"\x89PNG\r\n"}
    requests = [call.args[0] for call in request_media.call_args_list]
    assert [request.queries for request in requests] == [
        {"extra": "permission-context"},
        {},
    ]
    assert all(request.token_types == {token_type} for request in requests)
    if feishu_access_token:
        assert all(
            call.args[1].user_access_token == feishu_access_token
            for call in request_media.call_args_list
        )
    else:
        assert all(
            call.args[1].tenant_access_token == "test-tenant-token"
            for call in request_media.call_args_list
        )


def test_resolve_image_refs_bounds_permission_context_attempts(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(
        return_value=_FakeMediaResponse(success=False, code=400, status_code=400)
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))
    accessor = _operation(accessor, config=_feishu_config(download_images=True))
    contexts = [f"context-{index}" for index in range(_MAX_MEDIA_DOWNLOAD_CONTEXTS + 2)]

    updated, images = accessor._resolve_image_refs(
        "![s](feishu://image/shared-token)",
        media_download_extras={"shared-token": contexts},
    )

    assert updated == "![s](feishu://image/shared-token)"
    assert images == {}
    requests = [call.args[0] for call in request_media.call_args_list]
    assert [request.queries.get("extra") for request in requests] == [
        *contexts[:_MAX_MEDIA_DOWNLOAD_CONTEXTS],
        None,
    ]


def test_download_image_uses_tenant_token_without_user_token(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(return_value=_FakeMediaResponse(b"\x89PNG\r\n"))
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))

    accessor._download_image("img_token_123")

    request = request_media.call_args.args[0]
    assert request.token_types == {"tenant"}


def test_download_image_advertises_user_token_when_provided(monkeypatch):
    """With a user access token the media request must advertise USER, or
    lark-oapi never injects it and the download silently fails."""
    _install_fake_lark_modules(monkeypatch)
    request_media = MagicMock(return_value=_FakeMediaResponse(b"\x89PNG\r\n"))
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request_media))

    accessor._download_image(
        "img_token_123",
        feishu_access_token="u-test",
    )

    args = request_media.call_args.args
    request = args[0]
    assert request.token_types == {"user"}
    # The user access token option must also be forwarded on the call.
    assert len(args) == 2
    assert args[1].user_access_token == "u-test"


def test_access_wiki_file_preserves_format_and_bounds_download(monkeypatch):
    response = MagicMock(status_code=200, headers={"content-type": "application/pdf"})
    response.__enter__.return_value = response
    response.iter_content.return_value = iter([b"%PDF", b"-1.7"])
    get = MagicMock(return_value=response)
    monkeypatch.setattr("requests.get", get)
    accessor = FeishuAccessor()
    monkeypatch.setattr(
        accessor, "_resolve_wiki_node", lambda *_args: ("file", "file_token", "产品方案 v1.2")
    )
    url = "https://bytedance.larkoffice.com/wiki/wiki_token"

    assert accessor.can_handle(url)
    resource = asyncio.run(accessor.access(url, feishu_access_token="u-test"))
    try:
        assert resource.path.read_bytes() == b"%PDF-1.7"
        assert resource.path.name == "产品方案 v1.2.pdf"
        assert resource.original_source == url
        assert resource.meta["feishu_content_kind"] == "file"
        assert resource.meta["feishu_doc_type"] == "file"
        assert resource.meta["feishu_token"] == "file_token"
        assert get.call_args.args[0].endswith("/open-apis/drive/v1/files/file_token/download")
        assert get.call_args.kwargs["headers"]["Authorization"] == "Bearer u-test"
        response.__exit__.assert_called_once()
    finally:
        resource.cleanup()

    chunks = iter([b"%PDF", b"-1.7", b"must-not-read"])
    response.iter_content.return_value = chunks
    response.__exit__.reset_mock()
    with pytest.raises(InvalidArgumentError, match="byte limit"):
        asyncio.run(accessor.access(url, feishu_access_token="u-test", feishu_max_download_bytes=6))
    assert next(chunks) == b"must-not-read"
    response.__exit__.assert_called_once()


class _StreamResponse:
    def __init__(self, status_code, headers, chunks, error=None):
        self.status_code = status_code
        self.headers = headers
        self._chunks = chunks
        self._error = error

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def iter_content(self, chunk_size=64 * 1024):
        yield from self._chunks
        if self._error is not None:
            raise self._error


def _stream_download_inputs():
    config = SimpleNamespace(domain="https://open.feishu.cn", timeout=30)
    request = SimpleNamespace(
        uri="/open-apis/drive/v1/files/token/download",
        paths={},
        queries={},
        headers={},
        token_types=set(),
    )
    option = SimpleNamespace(headers=None)
    return config, request, option


def test_stream_download_resumes_interrupted_body_with_range(monkeypatch):
    import requests

    config, request, option = _stream_download_inputs()
    responses = [
        _StreamResponse(
            200,
            {"Content-Length": "10"},
            [b"abcd"],
            requests.exceptions.ChunkedEncodingError("connection broken"),
        ),
        _StreamResponse(206, {"Content-Length": "6"}, [b"ef", b"ghij"]),
    ]
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return responses[len(calls) - 1]

    monkeypatch.setattr("requests.get", fake_get)
    monkeypatch.setattr("time.sleep", lambda _seconds: None)

    raw = FeishuAccessor._stream_download(config, request, option, max_bytes=1024)

    assert raw.status_code == 200
    assert raw.content == b"abcdefghij"
    assert len(calls) == 2
    assert "Range" not in calls[0][1]["headers"]
    assert calls[1][1]["headers"]["Range"] == "bytes=4-"


def test_stream_download_skips_prefix_when_resume_returns_full_body(monkeypatch):
    import requests

    config, request, option = _stream_download_inputs()
    responses = [
        _StreamResponse(
            200,
            {"Content-Length": "10"},
            [b"abcd"],
            requests.exceptions.ConnectionError("connection reset"),
        ),
        _StreamResponse(200, {"Content-Length": "10"}, [b"abcdefghij"]),
    ]
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return responses[len(calls) - 1]

    monkeypatch.setattr("requests.get", fake_get)
    monkeypatch.setattr("time.sleep", lambda _seconds: None)

    raw = FeishuAccessor._stream_download(config, request, option, max_bytes=1024)

    assert raw.content == b"abcdefghij"
    assert len(calls) == 2
    assert calls[1][1]["headers"]["Range"] == "bytes=4-"


def test_stream_download_retries_short_body_without_exception(monkeypatch):
    config, request, option = _stream_download_inputs()
    responses = [
        _StreamResponse(200, {"Content-Length": "10"}, [b"abcd"]),
        _StreamResponse(206, {"Content-Length": "6"}, [b"efghij"]),
    ]
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return responses[len(calls) - 1]

    monkeypatch.setattr("requests.get", fake_get)
    monkeypatch.setattr("time.sleep", lambda _seconds: None)

    raw = FeishuAccessor._stream_download(config, request, option, max_bytes=1024)

    assert raw.content == b"abcdefghij"
    assert len(calls) == 2
    assert calls[1][1]["headers"]["Range"] == "bytes=4-"


def test_stream_download_gives_up_after_retry_limit(monkeypatch):
    import requests

    config, request, option = _stream_download_inputs()
    calls = []

    def fake_get(url, **kwargs):
        calls.append(kwargs)
        status = 200 if len(calls) == 1 else 206
        return _StreamResponse(
            status,
            {"Content-Length": "100"},
            [b"ab"],
            requests.exceptions.ChunkedEncodingError("connection broken"),
        )

    monkeypatch.setattr("requests.get", fake_get)
    monkeypatch.setattr("time.sleep", lambda _seconds: None)

    with pytest.raises(requests.exceptions.ChunkedEncodingError):
        FeishuAccessor._stream_download(config, request, option, max_bytes=1024)

    assert len(calls) == 6
    assert calls[-1]["headers"]["Range"] == "bytes=10-"


def test_access_downloads_json_drive_file_as_raw_bytes(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    _FakeTransport.response = _FakeRawResponse(
        b'[{"question":"q","answer":"a"}]',
        headers={"content-type": "application/json"},
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(_config=SimpleNamespace()))

    resource = asyncio.run(
        accessor.access(
            "https://bytedance.larkoffice.com/file/json_file_token",
            feishu_access_token="u-test",
        )
    )
    try:
        assert resource.path.read_bytes() == b'[{"question":"q","answer":"a"}]'
        assert resource.path.name == "json_file_token.json"
        _, raw_request, option = _FakeTransport.calls[-1]
        assert raw_request.uri == "/open-apis/drive/v1/files/json_file_token/download"
        assert option.user_access_token == "u-test"
    finally:
        resource.cleanup()


@pytest.mark.parametrize(
    "disposition",
    ['attachment; filename="record.json"', 'inline; filename="record.json"', "attachment"],
)
def test_access_downloads_json_attachment_with_business_error_fields(monkeypatch, disposition):
    _install_fake_lark_modules(monkeypatch)
    payload = b'{"code":404,"message":"Example application record"}'
    _FakeTransport.response = _FakeRawResponse(
        payload,
        headers={"content-type": "application/json", "content-disposition": disposition},
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(_config=SimpleNamespace()))
    resource = asyncio.run(
        accessor.access("https://example.feishu.cn/file/json_file", feishu_access_token="u-test")
    )
    try:
        assert resource.path.read_bytes() == payload
    finally:
        resource.cleanup()


@pytest.mark.parametrize(
    "status_code,disposition",
    [(200, ""), (403, 'attachment; filename="error.json"')],
)
def test_access_rejects_raw_feishu_error_envelope(monkeypatch, status_code, disposition):
    _install_fake_lark_modules(monkeypatch)
    _FakeTransport.response = _FakeRawResponse(
        json.dumps(
            {
                "code": 131006,
                "msg": "permission denied",
                "data": {},
            }
        ).encode("utf-8"),
        status_code=status_code,
        headers={
            "content-type": "application/json; charset=utf-8",
            "content-disposition": disposition,
        },
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(_config=SimpleNamespace()))

    with pytest.raises(OpenVikingError) as exc_info:
        asyncio.run(
            accessor.access(
                "https://bytedance.larkoffice.com/file/json_error_token",
                feishu_access_token="u-test",
            )
        )

    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.details["feishu_code"] == 131006
    assert "permission denied" in str(exc_info.value)


def test_access_materializes_drive_folder_contract(monkeypatch):
    from openviking.parse.accessors.feishu_accessor import FeishuDocument

    accessor = FeishuAccessor()
    long_name = "文" * 100
    children = {
        "root_folder": [
            SimpleNamespace(token="doc_one", name=long_name, type="docx", url=""),
            SimpleNamespace(token="doc_legacy", name="Legacy", type="doc", url=""),
            SimpleNamespace(token="doc_two", name=long_name, type="docx", url=""),
            SimpleNamespace(token="nested", name="Nested", type="folder", url=""),
            SimpleNamespace(token="design", name="Design.pdf", type="file", url=""),
            SimpleNamespace(token="blocked", name="Blocked.pptx", type="file", url=""),
        ],
        "nested": [SimpleNamespace(token="sheet", name="Metrics", type="sheet", url="")],
    }

    async def fake_fetch_document(url, **_kwargs):
        doc_type, token = accessor._parse_feishu_url(url)
        if token == "doc_legacy":
            assert doc_type == "doc"
        return FeishuDocument(
            doc_type=doc_type,
            token=token,
            markdown_content=f"# {token}",
            title=token,
            meta={},
        )

    def fake_download(file_token, **_kwargs):
        if file_token == "blocked":
            raise RuntimeError("HTTP 403")
        return b"%PDF-1.7", "application/pdf", "Design.pdf"

    monkeypatch.setattr(
        accessor, "_get_drive_folder_name", lambda *_args, **_kwargs: "Product Docs"
    )
    monkeypatch.setattr(
        accessor,
        "_list_drive_folder_children",
        lambda folder_token, **_kwargs: children[folder_token],
    )
    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)
    monkeypatch.setattr(accessor, "_download_drive_file", fake_download)
    url = "https://bytedance.larkoffice.com/drive/folder/root_folder"

    assert accessor.can_handle(url)
    resource = asyncio.run(
        accessor.access(
            url,
            feishu_access_token="u-test",
            feishu_config=_feishu_config(download_images=False),
        )
    )
    try:
        markdown_files = sorted(resource.path.glob("*.md"))
        assert {path.read_text(encoding="utf-8") for path in markdown_files} == {
            "# doc_one",
            "# doc_legacy",
            "# doc_two",
        }
        assert all(len(path.name.encode("utf-8")) <= 240 for path in markdown_files)
        assert any(" (2).md" in path.name for path in markdown_files)
        assert (resource.path / "Nested" / "Metrics.md").read_text(encoding="utf-8") == "# sheet"
        assert (resource.path / "Design.pdf").read_bytes() == b"%PDF-1.7"
        assert resource.meta["original_filename"] == "Product Docs"
        assert resource.meta["feishu_doc_type"] == "folder"
        skipped = resource.meta["feishu_folder_skipped_items"]
        assert [(item["name"], item["token"], item["reason"]) for item in skipped] == [
            ("Blocked.pptx", "blocked", "HTTP 403")
        ]
    finally:
        resource.cleanup()


def test_access_wiki_recursive_materializes_mixed_tree(monkeypatch):
    from openviking.parse.accessors.feishu_accessor import FeishuDocument

    accessor = FeishuAccessor()
    nodes = {
        "wiki_root": _FeishuWikiTreeNode("wiki_root", "space", "飞书文档", "docx", "doc_root"),
        "wiki_pdf": _FeishuWikiTreeNode("wiki_pdf", "space", "非飞书文档.pdf", "file", "file_pdf"),
        "wiki_doc": _FeishuWikiTreeNode("wiki_doc", "space", "飞书文档", "docx", "doc_child"),
        "wiki_leaf_doc": _FeishuWikiTreeNode("wiki_leaf_doc", "space", "子文档1", "docx", "doc_leaf"),
        "wiki_bin": _FeishuWikiTreeNode("wiki_bin", "space", "非飞书文档.bin", "file", "file_bin"),
    }
    children = {
        "wiki_root": [nodes["wiki_leaf_doc"], nodes["wiki_pdf"]],
        "wiki_pdf": [nodes["wiki_doc"]],
        "wiki_doc": [nodes["wiki_bin"]],
        "wiki_leaf_doc": [],
        "wiki_bin": [],
    }

    async def fake_fetch_document(url, **_kwargs):
        doc_type, token = accessor._parse_feishu_url(url)
        return FeishuDocument(
            doc_type=doc_type,
            token=token,
            markdown_content=f"# {token}",
            title=token,
            meta={},
        )

    def fake_download(file_token, **_kwargs):
        if file_token == "file_pdf":
            return b"%PDF-1.7", "application/pdf", "非飞书文档.pdf"
        return b"binary", "application/octet-stream", "非飞书文档.bin"

    monkeypatch.setattr(
        accessor,
        "_resolve_wiki_tree_root",
        lambda *_args, **_kwargs: nodes["wiki_root"],
    )
    monkeypatch.setattr(
        accessor,
        "_list_wiki_node_children",
        lambda _space_id, node_token, **_kwargs: children[node_token],
    )
    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)
    monkeypatch.setattr(accessor, "_download_drive_file", fake_download)
    monkeypatch.setattr(
        accessor,
        "_resolve_image_refs",
        lambda markdown, **_kwargs: (markdown, {}),
    )

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/wiki/wiki_root",
            feishu_access_token="u-test",
            feishu_recursive=True,
        )
    )
    cleanup_path = Path(resource.meta["_cleanup_path"])
    try:
        assert resource.path.name == "飞书文档"
        assert (resource.path / "飞书文档.md").read_text(encoding="utf-8") == "# doc_root"
        assert (resource.path / "子文档1.md").read_text(encoding="utf-8") == "# doc_leaf"
        assert not (resource.path / "子文档1" / "子文档1.md").exists()
        assert (
            resource.path / "非飞书文档" / "非飞书文档.pdf"
        ).read_bytes() == b"%PDF-1.7"
        assert (
            resource.path / "非飞书文档" / "飞书文档" / "飞书文档.md"
        ).read_text(encoding="utf-8") == "# doc_child"
        assert (
            resource.path / "非飞书文档" / "飞书文档" / "非飞书文档.bin"
        ).read_bytes() == b"binary"
        assert resource.meta["original_filename"] == "飞书文档"
        assert not (resource.path / "飞书文档" / "飞书文档.md").exists()
        assert cleanup_path.exists()
        assert resource.meta["feishu_folder_skipped_items"] == []
    finally:
        resource.cleanup()
        assert not cleanup_path.exists()


def test_access_wiki_without_recursive_keeps_single_document_behavior(monkeypatch):
    from openviking.parse.accessors.feishu_accessor import FeishuDocument

    accessor = FeishuAccessor()
    monkeypatch.setattr(
        accessor, "_resolve_wiki_node", lambda *_args: ("docx", "doc_token", "Single Wiki")
    )
    recursive_root = MagicMock()
    seen = {}

    async def fake_fetch_document(*_args, **kwargs):
        seen.update(kwargs)
        return FeishuDocument(
            doc_type="docx",
            token="doc_token",
            markdown_content="# single",
            title="Single Wiki",
            meta={"wiki_resolved": True},
        )

    monkeypatch.setattr(accessor, "_resolve_wiki_tree_root", recursive_root)
    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)
    monkeypatch.setattr(
        accessor,
        "_resolve_image_refs",
        lambda markdown, **_kwargs: (markdown, {}),
    )

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/wiki/wiki_token", feishu_expand_mentions=True
        )
    )
    try:
        assert resource.path.is_file()
        assert resource.path.read_text(encoding="utf-8") == "# single"
        assert resource.meta["original_filename"] == "Single Wiki"
        assert seen["expand_mentions"] is True
        recursive_root.assert_not_called()
    finally:
        resource.cleanup()


def test_cancelled_folder_export_cleans_download_directory(monkeypatch, tmp_path):
    accessor = FeishuAccessor()
    work = tmp_path / "download"
    work.mkdir()
    monkeypatch.setattr(
        "openviking.parse.accessors.feishu_accessor.tempfile.mkdtemp", lambda **_kwargs: str(work)
    )
    monkeypatch.setattr(accessor, "_drive_folder_display_name", lambda *a, **k: "Folder")
    monkeypatch.setattr(
        accessor,
        "_list_drive_folder_children",
        lambda *a, **k: [SimpleNamespace(type="slides", token="slide", name="Deck")],
    )
    monkeypatch.setattr(accessor, "_export_slides", AsyncMock(side_effect=asyncio.CancelledError))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(accessor.access("https://example.feishu.cn/drive/folder/root"))
    assert not work.exists()


def test_access_offloads_synchronous_download_to_thread(monkeypatch):
    """access() must not run the synchronous _resolve_image_refs on the event loop."""
    import threading

    _install_fake_lark_modules(monkeypatch)
    accessor = FeishuAccessor()

    async def fake_fetch_document(*_args, **_kwargs):
        from openviking.parse.accessors.feishu_accessor import FeishuDocument

        return FeishuDocument(
            doc_type="docx",
            token="doc_token",
            markdown_content="![s](feishu://image/img_token_123)",
            title="Test Doc",
            meta={},
            media_download_extras={"img_token_123": ["permission-context"]},
        )

    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)

    main_thread = threading.get_ident()
    ran_on = {}

    def fake_resolve(markdown, **_):
        ran_on["thread"] = threading.get_ident()
        ran_on["extras"] = _["media_download_extras"]
        return (
            "![s](images/img_token_123.png)",
            {"images/img_token_123.png": b"\x89PNG\r\n"},
        )

    monkeypatch.setattr(accessor, "_resolve_image_refs", fake_resolve)

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/docx/doc_token",
            feishu_config=_feishu_config(download_images=True),
        )
    )
    try:
        assert "thread" in ran_on, "_resolve_image_refs was never called"
        assert ran_on["thread"] != main_thread, (
            "_resolve_image_refs ran on the event-loop thread; "
            "it must be offloaded via asyncio.to_thread"
        )
        assert ran_on["extras"] == {"img_token_123": ["permission-context"]}
        assert "permission-context" not in str(resource.meta)
    finally:
        resource.cleanup()


def test_access_writes_downloaded_images_next_to_markdown(monkeypatch):
    accessor = FeishuAccessor()

    async def fake_fetch_document(*_args, **_kwargs):
        from openviking.parse.accessors.feishu_accessor import FeishuDocument

        return FeishuDocument(
            doc_type="docx",
            token="doc_token",
            markdown_content="![screenshot](feishu://image/img_token_123)",
            title="Test Doc",
            meta={},
        )

    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)
    monkeypatch.setattr(
        accessor,
        "_resolve_image_refs",
        lambda markdown, **_: (
            "![screenshot](images/img_token_123.png)",
            {"images/img_token_123.png": b"\x89PNG\r\n"},
        ),
    )

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/docx/doc_token",
            feishu_config=_feishu_config(download_images=True),
        )
    )

    try:
        assert resource.path.name == "document.md"
        assert resource.path.read_text(encoding="utf-8") == (
            "![screenshot](images/img_token_123.png)"
        )
        image_path = resource.path.parent / "images" / "img_token_123.png"
        assert image_path.read_bytes() == b"\x89PNG\r\n"
        assert resource.meta["original_filename"] == "Test Doc"
    finally:
        resource.cleanup()

    assert not resource.path.parent.exists()


@pytest.mark.parametrize("path_type", ["mindnote", "mindnotes"])
def test_mindnote_url_is_supported(path_type):
    accessor = FeishuAccessor()
    url = f"https://example.feishu.cn/{path_type}/mindnote_token"

    assert accessor.can_handle(url)
    assert accessor._parse_feishu_url(url) == ("mindnote", "mindnote_token")


def _mindnote_node(node_id, text, parent_id=None, **extra):
    node = {
        "node_id": node_id,
        "texts": [{"text": {"content": text}}],
        **extra,
    }
    if parent_id is not None:
        node["parent_id"] = parent_id
    return node


@pytest.mark.parametrize(
    ("nodes", "expected"),
    [
        (
            [
                _mindnote_node("root", "Root"),
                _mindnote_node("child", "Child", parent_id="root"),
                _mindnote_node("orphan", "Orphan", parent_id="missing"),
            ],
            "# Title\n\n- Root\n  - Child\n- Orphan",
        ),
        (
            [
                _mindnote_node("self", "Self", parent_id="self"),
                _mindnote_node("child", "Child", parent_id="self"),
            ],
            "# Title\n\n- Self\n  - Child",
        ),
        (
            [
                _mindnote_node("a", "A", parent_id="b"),
                _mindnote_node("b", "B", parent_id="a"),
            ],
            "# Title\n\n- A\n  - B",
        ),
        (
            [
                _mindnote_node("dup", "First"),
                _mindnote_node("dup", "Second"),
                _mindnote_node("child", "Child", parent_id="dup"),
            ],
            "# Title\n\n- First\n  - Child\n- Second",
        ),
    ],
)
def test_render_mindnote_handles_noncanonical_tree_shapes(nodes, expected):
    assert FeishuAccessor._render_mindnote(nodes, "Title") == expected


def test_mindnote_preflight_uses_tenant_token_without_user_token(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    nodes = {
        "data": {
            "nodes": [
                _mindnote_node("root", "Tenant Mindnote")
            ]
        }
    }
    request = MagicMock(return_value=_FakeMediaResponse(json.dumps(nodes).encode()))
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request))

    identity = asyncio.run(
        accessor.preflight_source("https://example.feishu.cn/mindnote/mindnote_token")
    )

    assert identity.source_name == "Tenant Mindnote"
    node_request = request.call_args.args[0]
    assert node_request.uri == "/open-apis/mindnote/v1/mindnotes/mindnote_token/nodes"
    assert node_request.token_types == {"tenant"}
    assert request.call_args.args[1].tenant_access_token == "test-tenant-token"


def test_access_mindnote_preserves_user_token_for_media(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    nodes = {
        "data": {
            "nodes": [
                _mindnote_node("root", "Launch Plan"),
                {
                    "node_id": "child",
                    "parent_id": "root",
                    "texts": [
                        {
                            "element_type": "link",
                            "link": {"content": "Spec", "url": "https://example.com/spec"},
                        }
                    ],
                    "highlight": "yellow",
                    "images": [{"token": "image_token"}],
                },
            ]
        }
    }
    request = MagicMock(
        side_effect=[
            _FakeMediaResponse(json.dumps(nodes).encode()),
            _FakeMediaResponse(b"\x89PNG\r\n\x1a\nimage"),
        ]
    )
    accessor = FeishuAccessor()
    accessor._config = SimpleNamespace(download_images=True)
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=request))

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/mindnote/mindnote_token",
            feishu_access_token="u-test",
        )
    )

    try:
        assert resource.path.read_text(encoding="utf-8") == (
            "# Launch Plan\n\n"
            "- Launch Plan\n"
            '  - <mark data-color="yellow">[Spec](<https://example.com/spec>)</mark>\n'
            "    ![mindnote image](images/image_token.png)"
        )
        assert (resource.path.parent / "images" / "image_token.png").read_bytes() == (
            b"\x89PNG\r\n\x1a\nimage"
        )
        node_request, media_request = [call.args[0] for call in request.call_args_list]
        assert node_request.uri == "/open-apis/mindnote/v1/mindnotes/mindnote_token/nodes"
        assert media_request.uri == "/open-apis/drive/v1/medias/image_token/download"
        assert node_request.token_types == media_request.token_types == {"user"}
        assert all(call.args[1].user_access_token == "u-test" for call in request.call_args_list)
    finally:
        resource.cleanup()


def test_wiki_mindnote_uses_resolved_object_token(monkeypatch):
    accessor = FeishuAccessor()
    monkeypatch.setattr(
        accessor,
        "_resolve_wiki_node",
        MagicMock(return_value=("mindnote", "mindnote_token", "Wiki Mindnote")),
    )
    parse = MagicMock(return_value=("# Mindnote\n\n- Root", "Root"))
    monkeypatch.setattr(accessor, "_parse_mindnote", parse)

    document = asyncio.run(
        accessor._fetch_document(
            "https://example.feishu.cn/wiki/wiki_token",
            feishu_access_token="u-test",
        )
    )

    parse.assert_called_once_with("mindnote_token", "u-test")
    assert document.doc_type == "mindnote"
    assert document.title == "Wiki Mindnote"


def test_fetch_document_dispatches_all_supported_types(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    accessor = FeishuAccessor()
    handlers = {
        "_parse_docx": MagicMock(return_value=("docx body", "Doc")),
        "_parse_sheets": MagicMock(return_value=("sheet body", "Sheet")),
        "_parse_bitable": MagicMock(return_value=("base body", "Base")),
        "_parse_mindnote": MagicMock(return_value=("mindnote body", "Mindnote")),
    }
    for name, handler in handlers.items():
        monkeypatch.setattr(accessor, name, handler)

    def raw_doc_response(data):
        return _FakeMediaResponse(content=json.dumps({"data": data}))

    legacy_responses = {
        "/open-apis/doc/v2/meta/doccn_token": raw_doc_response({"title": "Legacy Doc"}),
        "/open-apis/doc/v2/doccn_token/raw_content": raw_doc_response({"content": "doc body"}),
    }
    raw_request = MagicMock(side_effect=lambda request, _option: legacy_responses[request.uri])
    get_wiki_node = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(
                node=SimpleNamespace(
                    obj_type="doc",
                    obj_token="doccn_from_wiki",
                    title="Wiki Legacy",
                )
            )
        )
    )
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(
        request=raw_request,
        wiki=SimpleNamespace(v2=SimpleNamespace(space=SimpleNamespace(get_node=get_wiki_node))),
    ))

    assert accessor._resolve_wiki_node("wiki_token", "u-test") == (
        "doc",
        "doccn_from_wiki",
        "Wiki Legacy",
    )

    assert accessor.can_handle("https://example.feishu.cn/doc/doccn_token")
    assert accessor.can_handle("https://example.feishu.cn/docs/doccn_token")
    assert accessor._parse_feishu_url("https://example.feishu.cn/docs/doccn_token") == (
        "doc",
        "doccn_token",
    )

    legacy_doc = asyncio.run(
        accessor._fetch_document(
            "https://example.feishu.cn/docs/doccn_token",
            feishu_access_token="u-test",
        )
    )
    docx = asyncio.run(
        accessor._fetch_document(
            "https://example.feishu.cn/docx/doc_token",
            feishu_access_token="u-test",
            expand_mentions=True,
        )
    )
    sheets = asyncio.run(accessor._fetch_document("https://example.feishu.cn/sheets/sht_token"))
    base = asyncio.run(accessor._fetch_document("https://example.feishu.cn/base/app_token"))
    mindnote = asyncio.run(
        accessor._fetch_document(
            "https://example.feishu.cn/mindnote/mindnote_token",
            feishu_access_token="u-test",
        )
    )
    monkeypatch.setattr(
        accessor,
        "_resolve_wiki_node",
        MagicMock(return_value=("base", "wiki_app_token", "Wiki Base")),
    )
    wiki = asyncio.run(accessor._fetch_document("https://example.feishu.cn/wiki/wiki_token"))

    assert (
        legacy_doc.doc_type,
        docx.doc_type,
        sheets.doc_type,
        base.doc_type,
        mindnote.doc_type,
        wiki.doc_type,
    ) == (
        "doc",
        "docx",
        "sheets",
        "base",
        "mindnote",
        "base",
    )
    assert legacy_doc.title == "Legacy Doc"
    assert legacy_doc.markdown_content == "# Legacy Doc\n\ndoc body"
    assert wiki.title == "Wiki Base"
    assert handlers["_parse_docx"].call_args.args == ("doc_token", "u-test")
    assert handlers["_parse_docx"].call_args.kwargs["expand_mentions"] is True
    assert handlers["_parse_sheets"].call_args.args == ("sht_token", None)
    assert handlers["_parse_sheets"].call_args.kwargs["media_download_extras"] is (
        sheets.media_download_extras
    )
    handlers["_parse_mindnote"].assert_called_once_with("mindnote_token", "u-test")
    assert handlers["_parse_bitable"].call_args_list[-1].args == ("wiki_app_token", None)

    monkeypatch.setattr(accessor, "_probe_docx_document", MagicMock())
    monkeypatch.setattr(
        accessor,
        "_fetch_legacy_doc_metadata",
        MagicMock(return_value={"title": "Legacy/Title"}),
    )
    monkeypatch.setattr(
        accessor,
        "_fetch_spreadsheet_metadata",
        MagicMock(return_value={"properties": {"title": "Sheet/Title"}, "sheets": []}),
    )
    monkeypatch.setattr(
        accessor,
        "_list_bitable_tables",
        MagicMock(
            return_value=[
                SimpleNamespace(table_id="tbl_one", name="One"),
                SimpleNamespace(table_id="tbl_two", name="Two"),
            ]
        ),
    )
    monkeypatch.setattr(accessor, "_probe_bitable_table", MagicMock())
    monkeypatch.setattr(accessor, "_get_drive_folder_name", MagicMock(return_value="Docs/Root"))
    monkeypatch.setattr(accessor, "_probe_drive_folder_children", MagicMock())
    monkeypatch.setattr(
        accessor,
        "_resolve_wiki_node",
        MagicMock(return_value=("base", "wiki_app_token", "Wiki Base")),
    )

    legacy_identity = asyncio.run(accessor.preflight_source("https://example.feishu.cn/doc/doccn"))
    docx_identity = asyncio.run(accessor.preflight_source("https://example.feishu.cn/docx/doc"))
    sheets_identity = asyncio.run(accessor.preflight_source("https://example.feishu.cn/sheets/sht"))
    base_identity = asyncio.run(accessor.preflight_source("https://example.feishu.cn/base/app"))
    table_identity = asyncio.run(
        accessor.preflight_source("https://example.feishu.cn/base/app?table=tbl_one")
    )
    folder_identity = asyncio.run(
        accessor.preflight_source("https://example.feishu.cn/drive/folder/fld")
    )
    wiki_identity = asyncio.run(accessor.preflight_source("https://example.feishu.cn/wiki/wiki"))

    assert legacy_identity.doc_type == "doc"
    assert legacy_identity.source_name == "Legacy_Title"
    assert docx_identity.source_name is None
    assert sheets_identity.source_name == "Sheet_Title"
    assert base_identity.source_name == "Bitable (2 tables)"
    assert table_identity.source_name == "tbl_one"
    assert folder_identity.source_name == "Docs_Root"
    assert wiki_identity.source_name == "Wiki Base"


def test_fetch_document_honors_bitable_table_and_view(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    list_tables = MagicMock()
    list_fields = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(
                items=[SimpleNamespace(field_name="Status")],
                has_more=False,
                page_token=None,
            )
        )
    )
    list_records = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(
                items=[SimpleNamespace(fields={"Status": "Published"})],
                has_more=False,
                page_token=None,
            )
        )
    )
    accessor = FeishuAccessor()
    _use_fake_client(
        monkeypatch,
        accessor,
        SimpleNamespace(
            bitable=SimpleNamespace(
                v1=SimpleNamespace(
                    app_table=SimpleNamespace(list=list_tables),
                    app_table_field=SimpleNamespace(list=list_fields),
                    app_table_record=SimpleNamespace(list=list_records),
                )
            )
        ),
    )
    accessor = _operation(accessor, config=_feishu_config(max_records_per_table=10))

    document = asyncio.run(
        accessor._fetch_document(
            "https://example.feishu.cn/base/app_token?table=tblSales&view=vewPublic",
        )
    )

    list_tables.assert_not_called()
    request = list_records.call_args.args[0]
    assert (request.table_id, request.view_id) == ("tblSales", "vewPublic")
    assert document.title == "tblSales (vewPublic)"
    assert document.meta["feishu_table_id"] == "tblSales"
    assert document.meta["feishu_view_id"] == "vewPublic"

    list_fields.reset_mock()
    list_records.reset_mock()
    identity = asyncio.run(
        accessor.preflight_source(
            "https://example.feishu.cn/base/app_token?table=tblSales&view=vewPublic",
            feishu_config=_feishu_config(max_records_per_table=10),
        )
    )

    assert identity.source_name == "tblSales (vewPublic)"
    assert list_tables.call_count == 0
    assert list_fields.call_count == 1
    assert list_records.call_count == 1
    request = list_records.call_args.args[0]
    assert (request.table_id, request.view_id) == ("tblSales", "vewPublic")


def test_fetch_document_rejects_bitable_view_without_table():
    accessor = FeishuAccessor()

    with pytest.raises(ValueError, match="'view'.*'table'"):
        asyncio.run(
            accessor._fetch_document("https://example.feishu.cn/base/app_token?view=vewPublic")
        )


def test_parse_sheets_handles_grid_and_embedded_bitable(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    request = MagicMock(
        side_effect=[
            _FakeMediaResponse(
                b'{"data":{"properties":{"title":"Budget"},"sheets":['
                b'{"sheetId":"sheet-1","title":"Q1","rowCount":3,"columnCount":28},'
                b'{"sheetId":"block-1","title":"Content Calendar","rowCount":0,'
                b'"columnCount":0,"blockInfo":{"blockType":"BITABLE_BLOCK",'
                b'"blockToken":"app-token_table-1"}}]}}'
            ),
            _FakeMediaResponse(
                b'{"data":{"valueRange":{"values":[["name","","amount"],["Rent | Fees\\nQ1","",1]]}}}'
            ),
            _FakeMediaResponse(b"\x89PNG\r\n"),
        ]
    )
    list_tables = MagicMock()
    list_fields = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(
                items=[
                    SimpleNamespace(field_name="Topic", field_id="fld-topic"),
                    SimpleNamespace(field_name="Cover", field_id="fld-cover"),
                    SimpleNamespace(field_name="Brief", field_id="fld-brief"),
                ],
                has_more=False,
                page_token=None,
            )
        )
    )
    list_records = MagicMock(
        return_value=_SuccessResponse(
            SimpleNamespace(
                items=[
                    SimpleNamespace(
                        record_id="rec-1",
                        fields={
                            "Topic": "Welcome",
                            "Cover": [
                                {
                                    "file_token": "cover-token",
                                    "name": "cover.png",
                                    "type": "image/png",
                                }
                            ],
                            "Brief": [
                                {
                                    "file_token": "brief-token",
                                    "name": "brief.pdf",
                                    "type": "application/pdf",
                                }
                            ],
                        },
                    )
                ],
                has_more=False,
                page_token=None,
            )
        )
    )
    accessor = FeishuAccessor()
    feishu_config = _feishu_config(
        max_rows_per_sheet=2,
        max_records_per_table=10,
        download_images=True,
    )
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(
        request=request,
        bitable=SimpleNamespace(
            v1=SimpleNamespace(
                app_table=SimpleNamespace(list=list_tables),
                app_table_field=SimpleNamespace(list=list_fields),
                app_table_record=SimpleNamespace(list=list_records),
            ))
        ),
    )
    accessor = _operation(accessor, config=feishu_config)

    media_download_extras = {}
    markdown, title = accessor._parse_sheets(
        "sht_token",
        "u-test",
        media_download_extras=media_download_extras,
    )

    assert title == "Budget"
    assert (
        "| name               |     | amount |\n"
        "| ------------------ | --- | ------ |\n"
        "| Rent \\| Fees<br>Q1 |     | 1      |"
    ) in markdown
    assert "1 more rows truncated" in markdown
    assert "2 columns after Z omitted" in markdown
    assert "### Content Calendar" in markdown
    assert "Welcome" in markdown
    assert "![cover.png](feishu://image/cover-token)" in markdown
    assert "brief.pdf" in markdown
    assert "feishu://image/brief-token" not in markdown
    assert "Empty sheet" not in markdown
    assert media_download_extras == {
        "cover-token": [
            json.dumps(
                {
                    "bitablePerm": {
                        "tableId": "table-1",
                        "attachments": {"fld-cover": {"rec-1": ["cover-token"]}},
                    }
                },
                separators=(",", ":"),
            )
        ]
    }
    assert list_tables.call_count == 0
    assert list_fields.call_args.args[0].table_id == "table-1"

    resolved, images = accessor._resolve_image_refs(
        markdown,
        feishu_access_token="u-test",
        media_download_extras=media_download_extras,
    )

    assert "![cover.png](images/cover-token.png)" in resolved
    assert images == {"images/cover-token.png": b"\x89PNG\r\n"}
    assert request.call_args_list[-1].args[0].uri == (
        "/open-apis/drive/v1/medias/cover-token/download"
    )
    assert json.loads(request.call_args_list[-1].args[0].queries["extra"]) == {
        "bitablePerm": {
            "tableId": "table-1",
            "attachments": {"fld-cover": {"rec-1": ["cover-token"]}},
        }
    }
    assert all(call.args[0].token_types == {"user"} for call in request.call_args_list)
    assert all(call.args[1].user_access_token == "u-test" for call in request.call_args_list)


def test_bitable_media_context_falls_back_without_sdk_ids():
    extras = {}

    FeishuAccessor._collect_bitable_media_extras(
        {"file_token": "cover-token", "name": "cover.png", "type": "image/png"},
        table_id="table-1",
        field_id=None,
        record_id="rec-1",
        media_download_extras=extras,
    )

    assert extras == {"cover-token": [None]}


def test_bitable_media_context_collection_is_bounded():
    extras = {}

    for index in range(_MAX_MEDIA_DOWNLOAD_CONTEXTS + 2):
        FeishuAccessor._collect_bitable_media_extras(
            {"file_token": "cover-token", "name": "cover.png", "type": "image/png"},
            table_id="table-1",
            field_id="field-1",
            record_id=f"record-{index}",
            media_download_extras=extras,
        )

    assert len(extras["cover-token"]) == _MAX_MEDIA_DOWNLOAD_CONTEXTS


def test_parse_bitable_uses_user_token_and_formats_records(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    list_tables = MagicMock(
        side_effect=[
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(table_id="table-1", name="Leads")],
                    has_more=True,
                    page_token="tables-2",
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(table_id="table-2", name="Companies")],
                    has_more=False,
                    page_token=None,
                )
            ),
        ]
    )
    list_fields = MagicMock(
        side_effect=[
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(field_name="Owner")],
                    has_more=True,
                    page_token="fields-2",
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(field_name="Status")],
                    has_more=False,
                    page_token=None,
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(field_name="Name")],
                    has_more=False,
                    page_token=None,
                )
            ),
        ]
    )
    list_records = MagicMock(
        side_effect=[
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(fields={"Owner": [{"name": "Alice"}], "Status": "New"})],
                    has_more=False,
                    page_token=None,
                )
            ),
            _SuccessResponse(
                SimpleNamespace(
                    items=[SimpleNamespace(fields={"Name": "Acme"})],
                    has_more=False,
                    page_token=None,
                )
            ),
        ]
    )
    accessor = FeishuAccessor()
    _use_fake_client(
        monkeypatch,
        accessor,
        SimpleNamespace(
            bitable=SimpleNamespace(
                v1=SimpleNamespace(
                    app_table=SimpleNamespace(list=list_tables),
                    app_table_field=SimpleNamespace(list=list_fields),
                    app_table_record=SimpleNamespace(list=list_records),
                )
            )
        ),
    )
    accessor = _operation(accessor, config=_feishu_config(max_records_per_table=10))

    markdown, title = accessor._parse_bitable("app_token", "u-test")

    assert title == "Bitable (2 tables)"
    assert "## Leads" in markdown
    assert "## Companies" in markdown
    assert "Alice" in markdown
    assert "Acme" in markdown
    assert "records truncated" not in markdown
    assert list_tables.call_args_list[1].args[0].page_token == "tables-2"
    assert list_fields.call_args_list[1].args[0].page_token == "fields-2"
    assert all(call.args[1].user_access_token == "u-test" for call in list_records.call_args_list)


def test_embedded_sheet_uses_same_user_token(monkeypatch):
    _install_fake_lark_modules(monkeypatch)
    inspect_block = MagicMock(
        return_value=_FakeMediaResponse(
            b'{"data":{"block":{"sheet":{"token":"spreadsheet-1_sheet-1"}}}}'
        )
    )
    accessor = FeishuAccessor()
    _use_fake_client(monkeypatch, accessor, SimpleNamespace(request=inspect_block))
    read_range = MagicMock(return_value=[["name", "amount"], ["A", "1"]])
    monkeypatch.setattr(accessor, "_read_sheet_range", read_range)
    block = SimpleNamespace(
        block_id="block-1",
        block_type=30,
        parent_id="doc-1",
        sheet=SimpleNamespace(),
    )

    markdown = accessor._block_to_markdown(
        block,
        {},
        {},
        document_id="doc-1",
        feishu_access_token="u-test",
    )

    assert "| name | amount |" in markdown
    assert inspect_block.call_args.args[0].token_types == {"user"}
    assert inspect_block.call_args.args[1].user_access_token == "u-test"
    assert read_range.call_args.kwargs["feishu_access_token"] == "u-test"


def test_access_keeps_raw_title_but_exposes_safe_original_filename(monkeypatch):
    accessor = FeishuAccessor()

    async def fake_fetch_document(*_args, **_kwargs):
        from openviking.parse.accessors.feishu_accessor import FeishuDocument

        return FeishuDocument(
            doc_type="docx",
            token="doc_token",
            markdown_content="# API Docs/Overview",
            title="API Docs/Overview",
            meta={},
        )

    monkeypatch.setattr(accessor, "_fetch_document", fake_fetch_document)

    resource = asyncio.run(
        accessor.access(
            "https://example.feishu.cn/docx/doc_token",
            feishu_config=_feishu_config(download_images=False),
        )
    )
    try:
        assert resource.meta["feishu_title"] == "API Docs/Overview"
        assert resource.meta["original_filename"] == "API Docs_Overview"
    finally:
        resource.cleanup()


async def test_feishu_retry_and_fifo_window_contracts(monkeypatch):
    from collections import OrderedDict

    from openviking.parse.accessors import feishu_retry
    from openviking_cli.exceptions import ResourceExhaustedError

    waits = []
    monkeypatch.setattr(feishu_retry.asyncio, "sleep", AsyncMock(side_effect=waits.append))
    monkeypatch.setattr(feishu_retry, "_sleep", lambda d, _: waits.append(d))
    monkeypatch.setattr(feishu_retry.random, "uniform", lambda *_: 0)
    req = SimpleNamespace(http_method="GET", uri="/open-apis/docx/v1/documents/doc/blocks")
    for queued, method, status, expected in (
        (False, "GET", 429, 1),
        (True, "POST", 429, 1),
        (True, "GET", 403, 1),
        (True, "GET", 503, 4),
    ):
        calls, waits[:] = [], []
        r = SimpleNamespace(http_method=method, uri=req.uri)
        reply = _FakeMediaResponse(success=False, status_code=status)
        with feishu_retry.feishu_execution_scope() if queued else nullcontext():
            assert feishu_retry.call_feishu(lambda c=calls, rp=reply: (c.append(1), rp)[1], r) is reply
        assert len(calls) == expected and waits == ([1, 2, 4] if expected == 4 else [])

    now = [100.0]
    monkeypatch.setattr(feishu_retry.time, "monotonic", lambda: now[0])
    win = feishu_retry._ConcurrencyWindow(4)
    ep1, ep2 = win.acquire(110.0), win.acquire(110.0)
    win.release(ep1, limited=True)
    now[0] = 100.5
    win.release(ep2, limited=True, retry_after=4.0)
    assert (win.limit, win.epoch, win.blocked_until) == (2, 1, 104.5)
    now[0] = 104.5
    a, b = win.acquire(110.0), win.acquire(110.0)
    win.release(a, success=True)
    win.release(b, success=True)
    assert win.limit == 3

    monkeypatch.setattr(feishu_retry, "_registry", OrderedDict())
    monkeypatch.setattr(
        feishu_retry._ConcurrencyWindow, "acquire", MagicMock(side_effect=TimeoutError)
    )
    invoke = AsyncMock()
    with feishu_retry.feishu_execution_scope(), pytest.raises(ResourceExhaustedError):
        await feishu_retry.call_feishu_async(
            invoke, req, key=("app", "https://open.feishu.cn", "a")
        )
    invoke.assert_not_awaited()

    monkeypatch.undo()
    key = ("app", "https://open.feishu.cn", "cancel-test")
    w = feishu_retry._get_window(key, 1)
    held = w.acquire(feishu_retry.time.monotonic() + 5.0)
    with feishu_retry.feishu_execution_scope():
        t = asyncio.create_task(
            feishu_retry.call_feishu_async(AsyncMock(), req, key=key, max_concurrent=1)
        )
        await asyncio.sleep(0.02)
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(t, 1.0)
    w.release(held)
    assert w.active == 0 and not w._waiters
