"""Compatibility shim for the legacy sync HTTP client import path."""

from openviking_cli.client._http_compat import SyncHTTPClient

__all__ = ["SyncHTTPClient"]
