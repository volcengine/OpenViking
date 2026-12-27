# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for network_guard SSRF protection utilities."""

from __future__ import annotations

import urllib.request
from email.message import Message
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch
from urllib.response import addinfourl

import httpx
import pytest

from openviking.parse.network import (
    ParserNetworkContext,
    ParserNetworkOperation,
    create_parser_httpx_client,
    open_parser_url,
    register_parser_network_adapter,
    reset_parser_network_adapter,
)
from openviking.utils.network_guard import (
    _get_allowed_code_hosting_domains,
    _normalize_host,
    _resolve_host_addresses,
    build_httpx_request_validation_hooks,
    ensure_public_remote_target,
    extract_remote_host,
)
from openviking_cli.exceptions import PermissionDeniedError

# ── extract_remote_host ──────────────────────────────────────────────────────


class TestExtractRemoteHost:
    """Verify host extraction from URLs and git SSH addresses."""

    @pytest.mark.parametrize(
        ("source", "expected"),
        [
            ("https://example.com/repo.git", "example.com"),
            ("http://example.com:8080/path", "example.com"),
            ("https://sub.domain.example.com/foo", "sub.domain.example.com"),
            ("ftp://files.example.org/data.zip", "files.example.org"),
        ],
    )
    def test_extracts_host_from_http_urls(self, source: str, expected: str) -> None:
        assert extract_remote_host(source) == expected

    @pytest.mark.parametrize(
        ("source", "expected"),
        [
            ("git@github.com:user/repo.git", "github.com"),
            ("git@gitlab.com:group/project.git", "gitlab.com"),
            ("git@[::1]:user/repo.git", "::1"),
        ],
    )
    def test_extracts_host_from_git_ssh(self, source: str, expected: str) -> None:
        assert extract_remote_host(source) == expected

    def test_git_ssh_missing_colon_returns_none(self) -> None:
        assert extract_remote_host("git@github.com") is None

    def test_url_without_hostname_returns_none(self) -> None:
        assert extract_remote_host("/just/a/path") is None

    def test_empty_string_returns_none(self) -> None:
        assert extract_remote_host("") is None

    def test_strips_brackets_from_ipv6_host(self) -> None:
        result = extract_remote_host("http://[::1]:8080/path")
        assert result == "::1"


# ── _normalize_host ──────────────────────────────────────────────────────────


class TestNormalizeHost:
    """Verify trailing-dot stripping and lowercasing."""

    def test_strips_trailing_dot(self) -> None:
        assert _normalize_host("example.com.") == "example.com"

    def test_lowercases_host(self) -> None:
        assert _normalize_host("EXAMPLE.COM") == "example.com"

    def test_strips_dot_and_lowercases(self) -> None:
        assert _normalize_host("Example.COM.") == "example.com"


# ── _resolve_host_addresses ──────────────────────────────────────────────────


class TestResolveHostAddresses:
    """Verify DNS resolution wrapper behavior."""

    def test_returns_empty_set_for_unresolvable_host(self) -> None:
        result = _resolve_host_addresses("this.host.definitely.does.not.exist.invalid")
        assert result == set()

    def test_returns_empty_set_for_unicode_error(self) -> None:
        # A hostname that triggers UnicodeError in getaddrinfo
        result = _resolve_host_addresses("\udcff.invalid")
        assert result == set()

    @patch("openviking.utils.network_guard.socket.getaddrinfo")
    def test_strips_ipv6_scope_id(self, mock_getaddrinfo) -> None:
        import socket

        mock_getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("fe80::1%eth0", 0, 0, 0)),
        ]
        result = _resolve_host_addresses("some-host")
        assert "fe80::1" in result
        assert "fe80::1%eth0" not in result

    @patch("openviking.utils.network_guard.socket.getaddrinfo")
    def test_skips_non_inet_families(self, mock_getaddrinfo) -> None:
        mock_getaddrinfo.return_value = [
            (999, 1, 0, "", ("1.2.3.4", 0)),  # unknown AF
        ]
        result = _resolve_host_addresses("some-host")
        assert result == set()


# ── ensure_public_remote_target ──────────────────────────────────────────────


class TestEnsurePublicRemoteTarget:
    """End-to-end SSRF protection tests."""

    # -- Rejection: no valid host --

    def test_rejects_empty_source(self) -> None:
        with pytest.raises(PermissionDeniedError, match="valid destination host"):
            ensure_public_remote_target("")

    def test_rejects_bare_path(self) -> None:
        with pytest.raises(PermissionDeniedError, match="valid destination host"):
            ensure_public_remote_target("/etc/passwd")

    def test_rejects_git_ssh_without_colon(self) -> None:
        with pytest.raises(PermissionDeniedError, match="valid destination host"):
            ensure_public_remote_target("git@github.com")

    def test_generic_code_hosting_domains_are_allowlisted(self) -> None:
        domains = [
            "gitcode.example.com",
            "gitee.example.com",
            "bitbucket.example.com",
            "codeberg.example.com",
            "gitea.example.com",
            "atomgit.example.com",
            "sourcehut.example.com",
        ]
        code_config = SimpleNamespace(code_hosting_domains=domains)
        config = SimpleNamespace(code=code_config)

        with patch(
            "openviking.utils.network_guard.get_openviking_config",
            return_value=config,
        ):
            assert _get_allowed_code_hosting_domains() == set(domains)

    # -- Rejection: localhost variants --

    @pytest.mark.parametrize(
        "source",
        [
            "http://localhost/path",
            "http://localhost.localdomain/path",
            "http://LOCALHOST/path",
            "http://sub.localhost/path",
            "http://anything.localhost/path",
        ],
    )
    def test_rejects_localhost_variants(self, source: str) -> None:
        with pytest.raises(PermissionDeniedError, match="non-public"):
            ensure_public_remote_target(source)

    def test_rejects_localhost_with_trailing_dot(self) -> None:
        with pytest.raises(PermissionDeniedError, match="non-public"):
            ensure_public_remote_target("http://localhost./path")

    @pytest.mark.parametrize(
        ("host", "address", "allow_private"),
        [
            ("git.example.com", "127.0.0.1", False),
            ("git.example.com", "169.254.169.254", False),
            ("other.example.com", "169.254.169.254", True),
            ("git.example.com", "100.100.100.200", False),
            ("other.example.com", "fd00:ec2::254", True),
            ("other.example.com", "10.0.0.1", False),
        ],
    )
    def test_rejects_non_public_resolved_addresses(self, monkeypatch, host, address, allow_private):
        monkeypatch.setattr(
            "openviking.utils.network_guard._resolve_host_addresses", lambda _host: {address}
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._get_allowed_code_hosting_domains",
            lambda: {"git.example.com"},
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._is_allow_private_networks", lambda: allow_private
        )
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target(f"https://{host}/repo")

    # -- Rejection: DNS rebinding with mixed results --

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_rejects_when_any_resolved_address_is_non_public(self, mock_resolve) -> None:
        """DNS rebinding: even if some IPs are public, one private IP is enough to reject."""
        mock_resolve.return_value = {"8.8.8.8", "127.0.0.1"}
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target("http://rebinding.attacker.com/path")

    # -- Pass-through: valid public targets --

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_public_http_url(self, mock_resolve) -> None:
        mock_resolve.return_value = {"151.101.1.67"}
        ensure_public_remote_target("https://github.com/repo.git")  # should not raise

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_public_ipv4_embedded_in_dns64_well_known_prefix(self, mock_resolve) -> None:
        mock_resolve.return_value = {"64:ff9b::8bb1:f8e2"}
        ensure_public_remote_target("https://bytedance.larkoffice.com/wiki/token")

    @pytest.mark.parametrize(
        ("address", "allow_private"),
        [
            ("64:ff9b::7f00:1", True),
            ("64:ff9b::a00:1", False),
            ("64:ff9b::a9fe:a9fe", True),
        ],
    )
    def test_rejects_unsafe_ipv4_embedded_in_dns64_well_known_prefix(
        self, monkeypatch, address, allow_private
    ) -> None:
        monkeypatch.setattr(
            "openviking.utils.network_guard._resolve_host_addresses", lambda _host: {address}
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._is_allow_private_networks", lambda: allow_private
        )

        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target("https://bytedance.larkoffice.com/wiki/token")

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_public_git_ssh(self, mock_resolve) -> None:
        mock_resolve.return_value = {"140.82.121.4"}
        ensure_public_remote_target("git@github.com:user/repo.git")  # should not raise

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_azure_devops_domain_from_platform_specific_config(self, mock_resolve) -> None:
        mock_resolve.return_value = {"10.0.0.1"}
        ensure_public_remote_target("git@ssh.dev.azure.com:v3/org/project/repo")  # should not raise

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_rejects_when_dns_returns_empty(self, mock_resolve) -> None:
        """Unresolvable host cannot be verified as public."""
        mock_resolve.return_value = set()
        with pytest.raises(PermissionDeniedError, match="could not be resolved"):
            ensure_public_remote_target("https://github.com/org/repo")

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_private_network_opt_in(self, mock_resolve) -> None:
        mock_resolve.return_value = {"8.8.8.8", "10.0.0.1"}
        with patch("openviking.utils.network_guard._is_allow_private_networks", return_value=True):
            ensure_public_remote_target("http://internal.example.com/path")


# ── build_httpx_request_validation_hooks ─────────────────────────────────────


class TestBuildHttpxRequestValidationHooks:
    """Verify optional validation and enforcement during parser downloads."""

    def test_returns_none_when_no_validator(self) -> None:
        assert build_httpx_request_validation_hooks(None) is None

    @pytest.mark.asyncio
    async def test_parser_adapter_preserves_redirect_validation(self) -> None:
        source = "https://example.com/document.txt"
        private_target = "http://127.0.0.1/admin"
        downloaded = []

        def validate(url):
            if url == private_target:
                raise PermissionDeniedError("blocked")

        async def download(request):
            downloaded.append(str(request.url))
            return httpx.Response(302, headers={"Location": private_target})

        class ArchiveResponse(urllib.request.HTTPSHandler):
            def https_open(self, request):
                downloaded.append(request.full_url)
                headers = Message()
                headers["Location"] = private_target
                response = addinfourl(BytesIO(), headers, request.full_url, 302)
                response.msg = "Found"
                return response

        register_parser_network_adapter(
            SimpleNamespace(
                supports=lambda context: True,
                create_httpx_transport=lambda context: httpx.MockTransport(download),
                create_urllib_opener=lambda context: urllib.request.build_opener(ArchiveResponse()),
            )
        )
        try:
            async with create_parser_httpx_client(
                ParserNetworkContext(ParserNetworkOperation.HTTP_RESOURCE, source),
                follow_redirects=True,
                event_hooks=build_httpx_request_validation_hooks(validate),
            ) as client:
                with pytest.raises(PermissionDeniedError, match="blocked"):
                    await client.get(source)
            with pytest.raises(PermissionDeniedError, match="blocked"):
                open_parser_url(
                    ParserNetworkContext(ParserNetworkOperation.GIT_ARCHIVE, source),
                    source,
                    request_validator=validate,
                )
        finally:
            reset_parser_network_adapter()

        assert downloaded == [source, source]
