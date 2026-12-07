"""Compatibility shim for the legacy HTTP client import path."""

import httpx

from openviking_cli.client._http_compat import ERROR_CODE_TO_EXCEPTION, AsyncHTTPClient

__all__ = ["AsyncHTTPClient", "ERROR_CODE_TO_EXCEPTION", "httpx"]
