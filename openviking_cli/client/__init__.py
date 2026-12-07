"""OpenViking HTTP client compatibility exports."""

from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.client.sync_http import SyncHTTPClient

__all__ = [
    "AsyncHTTPClient",
    "SyncHTTPClient",
]
