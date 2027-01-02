"""Abstract interface for sandbox backends."""

import asyncio
import os
import posixpath
import re
import shutil
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import AsyncIterator
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any, BinaryIO

from openviking.service.task_tracker_concurrency import run_to_completion

from vikingbot.sandbox.winpath import extended_path


@dataclass(frozen=True)
class SandboxFileInfo:
    """A regular file in the sandbox workspace."""

    path: str
    size: int


class SandboxBackend(ABC):
    """Abstract base class for sandbox backends."""

    supports_working_dir: bool = False

    def __init__(self):
        pass

    @abstractmethod
    async def start(self) -> None:
        """Start the sandbox instance."""

    @abstractmethod
    async def execute(self, command: str, timeout: int = 60, **kwargs: Any) -> str:
        """Execute a command in the sandbox."""

    @abstractmethod
    async def stop(self) -> None:
        """Stop the sandbox instance and clean up resources."""

    @abstractmethod
    def is_running(self) -> bool:
        """Check if the sandbox is running."""

    @property
    @abstractmethod
    def workspace(self) -> Path:
        """Get the sandbox workspace directory on the host."""

    @property
    def sandbox_cwd(self) -> str:
        """Get the current working directory inside the sandbox.

        Returns:
            Path string (e.g., "/", "/workspace")
        """
        return "/"

    def _check_path_restriction(self, path: Path) -> None:
        """Check if path is within workspace (if restricted).

        Args:
            path: Path to check

        Raises:
            PermissionError: If path outside workspace and restriction is enabled
        """

        workspace = self.workspace.resolve()
        resolved = path.resolve()

        if resolved != workspace and workspace not in resolved.parents:
            raise PermissionError(f"Path outside workspace: {path}")

    def _resolve_path(self, path: str) -> Path:
        """Resolve path to sandbox workspace.

        Args:
            path: Input path (absolute or relative)

        Returns:
            Resolved Path object in sandbox workspace
        """
        input_path = Path(path)
        if input_path.is_absolute():
            if path == "/":
                return self.workspace
            return self.workspace / path.lstrip("/")
        return self.workspace / path

    @staticmethod
    def _normalize_workspace_path(path: str) -> str:
        """Normalize a workspace-relative path used by bounded file APIs."""
        value = str(path)
        if value in {"", ".", "./"}:
            return ""
        candidate = Path(value)
        if candidate.is_absolute() or ".." in candidate.parts:
            raise ValueError(f"Path must be relative to the sandbox workspace: {path}")
        return candidate.as_posix().removeprefix("./")

    @staticmethod
    def _join_workspace_path(directory: str, name: str) -> str:
        if not name or name in {".", ".."} or "/" in name:
            raise IOError(f"Invalid sandbox directory entry: {name!r}")
        return posixpath.join(directory, name) if directory else name

    @staticmethod
    def _validate_max_bytes(max_bytes: int | None) -> None:
        if max_bytes is not None and max_bytes < 0:
            raise ValueError("max_bytes must be non-negative")

    @staticmethod
    def _validate_max_entries(max_entries: int | None) -> None:
        if max_entries is not None and max_entries <= 0:
            raise ValueError("max_entries must be positive")

    @staticmethod
    def _read_local_bytes(path: Path, original_path: str, max_bytes: int | None) -> bytes:
        local = extended_path(path)
        if not os.path.exists(local):
            raise FileNotFoundError(f"File not found: {original_path}")
        if not os.path.isfile(local):
            raise IOError(f"Not a file: {original_path}")
        with open(local, "rb") as stream:
            data = stream.read() if max_bytes is None else stream.read(max_bytes + 1)
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError(f"File exceeds the {max_bytes}-byte read limit: {original_path}")
        return data

    @staticmethod
    def _copy_local_file(
        source: Path,
        destination: Path,
        original_path: str,
        max_bytes: int | None,
    ) -> int:
        """Copy one host file with bounded memory and remove partial output on failure."""
        local_source = extended_path(source)
        local_destination = extended_path(destination)
        if not os.path.exists(local_source):
            raise FileNotFoundError(f"File not found: {original_path}")
        if not os.path.isfile(local_source):
            raise IOError(f"Not a file: {original_path}")
        size = os.stat(local_source).st_size
        if max_bytes is not None and size > max_bytes:
            raise ValueError(f"File exceeds the {max_bytes}-byte export limit: {original_path}")
        if os.path.realpath(local_source) == os.path.realpath(local_destination):
            return size
        parent = os.path.dirname(local_destination)
        if parent:
            os.makedirs(parent, exist_ok=True)
        total = 0
        try:
            with (
                open(local_source, "rb") as input_stream,
                open(local_destination, "wb") as output_stream,
            ):
                while chunk := input_stream.read(1024 * 1024):
                    total += len(chunk)
                    if max_bytes is not None and total > max_bytes:
                        raise ValueError(
                            f"File exceeds the {max_bytes}-byte export limit: {original_path}"
                        )
                    output_stream.write(chunk)
        except Exception:
            try:
                os.unlink(local_destination)
            except FileNotFoundError:
                pass
            raise
        return total

    @staticmethod
    async def _collect_stream_bytes(
        stream: AsyncIterator[bytes],
        original_path: str,
        max_bytes: int | None,
    ) -> bytes:
        """Collect a byte stream while retaining at most ``max_bytes + 1`` bytes."""
        limit = None if max_bytes is None else max_bytes + 1
        data = bytearray()
        try:
            async for chunk in stream:
                if limit is None:
                    data.extend(chunk)
                    continue
                remaining = limit - len(data)
                if remaining <= 0:
                    break
                data.extend(chunk[:remaining])
                if len(data) >= limit:
                    break
        finally:
            close = getattr(stream, "aclose", None)
            if close is not None:
                await close()
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError(f"File exceeds the {max_bytes}-byte read limit: {original_path}")
        return bytes(data)

    @staticmethod
    async def _export_stream_to_local(
        stream: AsyncIterator[bytes],
        destination: Path,
        original_path: str,
        max_bytes: int | None,
    ) -> int:
        """Write a remote byte stream locally while retaining only one chunk in memory."""
        total = 0
        output_stream: BinaryIO | None = None

        def open_destination() -> BinaryIO:
            nonlocal output_stream
            destination.parent.mkdir(parents=True, exist_ok=True)
            # Retain the handle even when the caller is cancelled during open.
            output_stream = destination.open("wb")
            return output_stream

        def discard_partial() -> None:
            if output_stream is not None:
                try:
                    output_stream.close()
                finally:
                    destination.unlink(missing_ok=True)

        try:
            output = await run_to_completion(lambda: asyncio.to_thread(open_destination))
            async for chunk in stream:
                if not isinstance(chunk, (bytes, bytearray, memoryview)):
                    raise IOError(f"Sandbox returned invalid file bytes: {original_path}")
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    raise ValueError(
                        f"File exceeds the {max_bytes}-byte export limit: {original_path}"
                    )
                await run_to_completion(partial(asyncio.to_thread, output.write, chunk))
            await run_to_completion(lambda: asyncio.to_thread(output.close))
        except BaseException:
            await run_to_completion(lambda: asyncio.to_thread(discard_partial))
            raise
        finally:
            close = getattr(stream, "aclose", None)
            if close is not None:
                await run_to_completion(close)
        return total

    def local_file_path(self, path: str) -> Path | None:
        """Return a safe host path when this sandbox workspace is host-accessible."""
        sandbox_path = self._resolve_path(path)
        self._check_path_restriction(sandbox_path)
        local = extended_path(sandbox_path)
        if not os.path.exists(local):
            raise FileNotFoundError(f"File not found: {path}")
        if not os.path.isfile(local):
            raise IOError(f"Not a file: {path}")
        return sandbox_path

    async def export_file(
        self,
        path: str,
        destination: Path,
        *,
        max_bytes: int | None = None,
    ) -> int:
        """Export a sandbox file to the host without materializing it in Bot memory."""
        self._validate_max_bytes(max_bytes)
        source = self.local_file_path(path)
        if source is None:
            raise IOError("Sandbox does not expose a host file path or streaming exporter")
        return await asyncio.to_thread(
            self._copy_local_file,
            source,
            destination,
            path,
            max_bytes,
        )

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        """Read file bytes from sandbox (default implementation: host filesystem).

        Args:
            path: Path to file (absolute or relative to sandbox_cwd)
            max_bytes: Optional hard read limit. At most ``max_bytes + 1``
                bytes are read before an oversized file is rejected.

        Returns:
            File content as bytes

        Raises:
            FileNotFoundError: If file doesn't exist
            IOError: If read fails
            PermissionError: If path outside workspace and restriction is enabled
        """
        self._validate_max_bytes(max_bytes)
        sandbox_path = self.local_file_path(path)
        if sandbox_path is None:
            raise IOError("Sandbox file is not accessible from the host")
        return await asyncio.to_thread(self._read_local_bytes, sandbox_path, path, max_bytes)

    async def list_files(
        self,
        path: str = ".",
        *,
        max_entries: int | None,
    ) -> list[SandboxFileInfo]:
        """Recursively list regular files, with no inventory quota when ``max_entries`` is None.

        Returned paths are relative to the sandbox workspace, including ``path``
        when a subdirectory is requested. A supplied quota counts directories and
        files and raises ValueError on overflow. Symlinks are not followed.
        """
        self._validate_max_entries(max_entries)
        root = self._normalize_workspace_path(path)
        root_path = self._resolve_path(root)
        self._check_path_restriction(root_path)

        def inventory() -> list[SandboxFileInfo]:
            pending = deque([(root, root_path)])
            files: list[SandboxFileInfo] = []
            visited = 0
            while pending:
                directory, local_directory = pending.popleft()
                try:
                    stream = os.scandir(extended_path(local_directory))
                except FileNotFoundError:
                    continue
                with stream:
                    for entry in stream:
                        visited += 1
                        if max_entries is not None and visited > max_entries:
                            raise ValueError(
                                f"Sandbox workspace inventory exceeds {max_entries} entries"
                            )
                        relative = self._join_workspace_path(directory, entry.name)
                        try:
                            if entry.is_dir(follow_symlinks=False):
                                pending.append((relative, Path(entry.path)))
                            elif entry.is_file(follow_symlinks=False):
                                files.append(
                                    SandboxFileInfo(
                                        path=relative,
                                        size=entry.stat(follow_symlinks=False).st_size,
                                    )
                                )
                        except FileNotFoundError:
                            # The Agent may still be writing while salvage takes its snapshot.
                            continue
            return sorted(files, key=lambda item: item.path)

        return await asyncio.to_thread(inventory)

    async def read_file(self, path: str) -> str:
        """Read file from sandbox (default implementation: host filesystem).

        Args:
            path: Path to file (absolute or relative to sandbox_cwd)

        Returns:
            File content as string

        Raises:
            FileNotFoundError: If file doesn't exist
            IOError: If read fails
            PermissionError: If path outside workspace and restriction is enabled
        """
        data = await self.read_file_bytes(path)
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError:
            # Some benchmark/tool artifacts may contain Windows-1252 smart quotes
            # (e.g. byte 0x92) or other non-UTF-8 bytes.  read_file is a user-facing
            # text tool; preserve progress by decoding lossily instead of failing
            # the entire agent rollout.
            return data.decode("utf-8", errors="replace")

    async def write_file(self, path: str, content: str) -> None:
        """Write file to sandbox (default implementation: host filesystem).

        Args:
            path: Path to file (absolute or relative to sandbox_cwd)
            content: Content to write

        Raises:
            IOError: If write fails
            PermissionError: If path outside workspace and restriction is enabled
        """
        sandbox_path = self._resolve_path(path)
        self._check_path_restriction(sandbox_path)
        local = extended_path(sandbox_path)
        os.makedirs(os.path.dirname(local), exist_ok=True)
        with open(local, "w", encoding="utf-8") as stream:
            stream.write(content)

    async def write_file_bytes(self, path: str, content: bytes) -> None:
        """Write binary content inside the sandbox workspace."""
        sandbox_path = self._resolve_path(path)
        self._check_path_restriction(sandbox_path)
        local = extended_path(sandbox_path)
        os.makedirs(os.path.dirname(local), exist_ok=True)

        def write() -> None:
            with open(local, "wb") as stream:
                stream.write(content)

        await asyncio.to_thread(write)

    async def remove_tree(self, path: str) -> None:
        """Remove one sandbox-relative directory tree."""
        sandbox_path = self._resolve_path(path)
        self._check_path_restriction(sandbox_path)
        if sandbox_path.resolve() == self.workspace.resolve():
            raise PermissionError("Refusing to remove the sandbox workspace root")
        local = extended_path(sandbox_path)
        if os.path.isdir(local) and not os.path.islink(local):
            await asyncio.to_thread(shutil.rmtree, local)
        elif os.path.lexists(local):
            await asyncio.to_thread(os.unlink, local)

    @staticmethod
    def _ensure_command_succeeded(output: str, operation: str) -> None:
        """Raise when a backend's rendered command result contains a non-zero exit code."""
        exit_codes = [
            int(value) for value in re.findall(r"(?:^|\n)Exit code:\s*(-?\d+)(?:\n|$)", str(output))
        ]
        if any(code != 0 for code in exit_codes):
            raise SandboxExecutionError(f"{operation} failed: {output}")

    async def list_dir(self, path: str) -> list[tuple[str, bool]]:
        """List directory in sandbox (default implementation: host filesystem).

        Args:
            path: Path to directory (absolute or relative to sandbox_cwd)

        Returns:
            List of (name, is_dir) tuples

        Raises:
            FileNotFoundError: If directory doesn't exist
            IOError: If not a directory
            PermissionError: If path outside workspace and restriction is enabled
        """
        sandbox_path = self._resolve_path(path)
        self._check_path_restriction(sandbox_path)
        local = extended_path(sandbox_path)
        if not os.path.exists(local):
            raise FileNotFoundError(f"Directory not found: {path}")
        if not os.path.isdir(local):
            raise IOError(f"Not a directory: {path}")

        with os.scandir(local) as stream:
            entries = sorted(stream, key=lambda entry: entry.name)
        return [(entry.name, entry.is_dir()) for entry in entries]


class SandboxError(Exception):
    """Base exception for sandbox errors."""


class SandboxNotStartedError(SandboxError):
    """Raised when trying to execute commands in a non-started sandbox."""


class SandboxDisabledError(SandboxError):
    """Raised when sandbox functionality is disabled."""


class SandboxExecutionError(SandboxError):
    """Raised when sandbox command execution fails."""


class UnsupportedBackendError(SandboxError):
    """Raised when an unsupported sandbox backend is requested."""
