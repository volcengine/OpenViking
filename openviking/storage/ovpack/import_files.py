# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File metadata participation in OVPack imports."""

from abc import ABC, abstractmethod
from contextlib import AsyncExitStack, asynccontextmanager
from typing import AsyncContextManager, AsyncIterator

from openviking.storage.ovpack.backup_files import validate_metadata_path
from openviking_cli.exceptions import InvalidArgumentError


class FileImportHandler(ABC):
    """Own one metadata file and its state associated with imported files."""

    metadata_path: str

    @abstractmethod
    async def prepare(
        self,
        data: bytes | None,
        *,
        source_root: str,
        target_root: str,
        file_paths: set[str],
    ) -> None:
        """Validate metadata and map source paths before any mutation.

        data is None when this type is absent from the archive. file_paths
        contains every archived file path relative to source_root, across parts.
        Read existing destination metadata here rather than for every file.
        """

    @abstractmethod
    def writing(self, uri: str) -> AsyncContextManager[None]:
        """Update metadata and restore it on file write failure."""

    @abstractmethod
    async def finish(self, root_uri: str) -> None:
        """Remove metadata for files deleted by a completed import."""


class ImportFiles:
    """Coordinate registered metadata types throughout an import."""

    def __init__(self, handlers: list[FileImportHandler]) -> None:
        self.handlers: dict[str, FileImportHandler] = {}
        for handler in handlers:
            path = handler.metadata_path
            validate_metadata_path(path)
            if path in self.handlers:
                raise ValueError(f"Duplicate OVPack import handler: {path}")
            self.handlers[path] = handler

    async def prepare(
        self,
        files: dict[str, bytes],
        *,
        source_root: str,
        target_root: str,
        file_paths: set[str],
    ) -> None:
        unsupported = files.keys() - self.handlers.keys()
        if unsupported:
            raise InvalidArgumentError(
                f"Unsupported OVPack import metadata: {', '.join(sorted(unsupported))}"
            )
        for path, handler in self.handlers.items():
            await handler.prepare(
                files.get(path),
                source_root=source_root,
                target_root=target_root,
                file_paths=file_paths,
            )

    @asynccontextmanager
    async def writing(self, uri: str) -> AsyncIterator[None]:
        # Every handler participates, including absent types that may need to
        # remove old metadata. Later failures unwind earlier handlers as well.
        async with AsyncExitStack() as stack:
            for handler in self.handlers.values():
                await stack.enter_async_context(handler.writing(uri))
            yield

    async def finish(self, root_uri: str) -> None:
        for handler in self.handlers.values():
            await handler.finish(root_uri)
