# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File metadata participation in OVPack imports."""

from abc import ABC, abstractmethod
from contextlib import asynccontextmanager, nullcontext
from typing import AsyncContextManager, AsyncIterator


class FileImportHandler(ABC):
    @abstractmethod
    async def prepare(self, uri: str, content: bytes) -> bool:
        """Prepare matching files or raise if they are invalid."""

    @abstractmethod
    async def has_metadata(self, uri: str) -> bool:
        """Identify existing metadata, including orphaned records."""

    @abstractmethod
    def writing(self, uri: str) -> AsyncContextManager[None]:
        """Update metadata and restore it on file write failure."""

    @abstractmethod
    async def finish(self, root_uri: str) -> None:
        """Remove metadata for files deleted by a completed import."""


class ImportFiles:
    """Route files to the first matching metadata handler."""

    def __init__(self, handlers: list[FileImportHandler]) -> None:
        self.handlers = handlers
        self.routes: dict[str, tuple[FileImportHandler | None, FileImportHandler | None]] = {}

    async def validate(self, uri: str, content: bytes) -> None:
        selected = None
        for handler in self.handlers:
            if await handler.prepare(uri, content):
                selected = handler
                break
        previous = None
        for handler in self.handlers:
            if handler is not selected and await handler.has_metadata(uri):
                previous = handler
                break
        self.routes[uri] = previous, selected

    @asynccontextmanager
    async def writing(self, uri: str) -> AsyncIterator[None]:
        previous, selected = self.routes[uri]
        async with (
            previous.writing(uri) if previous else nullcontext(),
            selected.writing(uri) if selected else nullcontext(),
        ):
            yield

    async def finish(self, root_uri: str) -> None:
        for handler in self.handlers:
            await handler.finish(root_uri)
