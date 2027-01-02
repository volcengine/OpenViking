import asyncio
import shutil
import threading
import uuid
from pathlib import Path
from unittest.mock import MagicMock

from openviking.pyagfs import AGFSNotFoundError


class MockLocalAGFS:
    """
    A mock implementation of the AGFS binding client that operates on a local
    directory. Useful for tests where running the real RAGFS binding is not
    feasible or desired.
    """

    def __init__(self, config=None, root_path=None):
        self.config = config
        self.root = Path(root_path) if root_path else Path("/tmp/viking_data")
        self.root.mkdir(parents=True, exist_ok=True)
        self._pathlocks_guard = threading.Lock()
        self._pathlocks = {}
        self._pathlock_leases = {}

    def _resolve(self, path):
        if str(path).startswith("viking://"):
            path = str(path).replace("viking://", "")
        if str(path).startswith("/"):
            path = str(path)[1:]
        return self.root / path

    def exists(self, path, ctx=None):
        return self._resolve(path).exists()

    def mkdir(self, path, ctx=None, parents=True, exist_ok=True):
        self._resolve(path).mkdir(parents=parents, exist_ok=exist_ok)

    async def mkdir_async(self, path, mode="755", ctx=None):
        del mode
        await asyncio.to_thread(self.mkdir, path, ctx=ctx)
        return {"message": "created"}

    def ensure_parent_dirs(self, path, ctx=None):
        self._resolve(path).parent.mkdir(parents=True, exist_ok=True)

    async def ensure_parent_dirs_async(self, path, mode="755", ctx=None):
        del mode
        await asyncio.to_thread(self.ensure_parent_dirs, path, ctx=ctx)
        return {"message": "parent directories ensured"}

    def ls(self, path, ctx=None, **kwargs):
        """List test entries with the same sorting and pagination contract as RagFS."""
        p = self._resolve(path)
        if not p.exists():
            return []
        res = []
        for item in p.iterdir():
            res.append(
                {
                    "name": item.name,
                    "isDir": item.is_dir(),  # Note: JS style camelCase for some APIs
                    "type": "directory" if item.is_dir() else "file",
                    "size": item.stat().st_size if item.is_file() else 0,
                    "mtime": item.stat().st_mtime,
                    "uri": f"viking://{path}/{item.name}".replace("//", "/"),
                }
            )
        sort_by = kwargs.get("sort_by")
        reverse = kwargs.get("sort_order", "asc") == "desc"
        if sort_by:
            key = (
                (lambda entry: (str(entry["name"]).lower(), str(entry["name"])))
                if sort_by == "name"
                else (
                    lambda entry: (
                        entry["mtime"],
                        str(entry["name"]).lower(),
                        str(entry["name"]),
                    )
                )
            )
            directories = sorted(
                (entry for entry in res if entry["isDir"]), key=key, reverse=reverse
            )
            files = sorted((entry for entry in res if not entry["isDir"]), key=key, reverse=reverse)
            res = directories + files
        offset = kwargs.get("offset", 0)
        limit = kwargs.get("limit")
        return res[offset:] if limit is None else res[offset : offset + limit]

    async def ls_async(
        self,
        path="/",
        ctx=None,
        *,
        offset=0,
        limit=None,
        sort_by=None,
        sort_order="asc",
    ):
        return await asyncio.to_thread(
            self.ls,
            path,
            ctx=ctx,
            offset=offset,
            limit=limit,
            sort_by=sort_by,
            sort_order=sort_order,
        )

    def glob_directory(
        self,
        path,
        pattern,
        show_hidden=False,
        page_size=None,
        level_limit=None,
        continuation_token=None,
        ctx=None,
    ):
        del ctx
        root = self._resolve(path)
        matches = []
        for item in sorted(root.glob(pattern)):
            relative = item.relative_to(root)
            if not show_hidden and any(part.startswith(".") for part in relative.parts):
                continue
            if level_limit is not None and len(relative.parts) > level_limit:
                continue
            matches.append(
                {
                    "path": f"{str(path).rstrip('/')}/{relative.as_posix()}",
                    "rel_path": relative.as_posix(),
                    "name": item.name,
                    "is_dir": item.is_dir(),
                }
            )

        start = int(continuation_token or 0)
        end = len(matches) if not page_size else start + page_size
        return {
            "entries": matches[start:end],
            "next_token": str(end) if end < len(matches) else None,
        }

    def writeto(self, path, content, ctx=None, **kwargs):
        p = self._resolve(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, str):
            p.write_text(content, encoding="utf-8")
        else:
            p.write_bytes(content)
        return str(p)

    def write(self, path, content, ctx=None, **kwargs):
        return self.writeto(path, content, ctx, **kwargs)

    async def write_async(self, path, data, max_retries=3, ctx=None):
        del max_retries
        return await asyncio.to_thread(self.write, path, data, ctx=ctx)

    def appendto(self, path, content, ctx=None, **kwargs):
        del ctx, kwargs
        p = self._resolve(path)
        if not p.exists():
            raise AGFSNotFoundError(path)
        data = content if isinstance(content, bytes) else content.encode("utf-8")
        with p.open("ab") as handle:
            handle.write(data)
        return str(p)

    async def append_async(self, path, data, ctx=None):
        return await asyncio.to_thread(self.appendto, path, data, ctx=ctx)

    def write_file(self, path, content, ctx=None, **kwargs):
        return self.writeto(path, content, ctx, **kwargs)

    def read_file(self, path, ctx=None, **kwargs):
        p = self._resolve(path)
        if not p.exists():
            raise AGFSNotFoundError(path)
        return p.read_bytes()

    def read(self, path, ctx=None, **kwargs):
        return self.read_file(path, ctx, **kwargs)

    async def read_async(self, path, offset=0, size=-1, stream=False, ctx=None):
        del offset, size, stream
        return await asyncio.to_thread(self.read, path, ctx=ctx)

    def cat(self, path, ctx=None, **kwargs):
        return self.read_file(path, ctx, **kwargs)

    async def cat_async(self, path, offset=0, size=-1, stream=False, ctx=None):
        del offset, size, stream
        return await asyncio.to_thread(self.cat, path, ctx=ctx)

    async def glob_directory_async(
        self,
        path,
        pattern,
        show_hidden=False,
        page_size=None,
        level_limit=None,
        continuation_token=None,
        ctx=None,
    ):
        return await asyncio.to_thread(
            self.glob_directory,
            path,
            pattern,
            show_hidden=show_hidden,
            page_size=page_size,
            level_limit=level_limit,
            continuation_token=continuation_token,
            ctx=ctx,
        )

    def rm(self, path, recursive=False, ctx=None):
        p = self._resolve(path)
        if p.exists():
            if p.is_dir():
                if recursive:
                    shutil.rmtree(p)
                else:
                    p.rmdir()
            else:
                p.unlink()

    async def rm_async(self, path, recursive=False, force=True, *, ctx=None):
        del force
        await asyncio.to_thread(self.rm, path, recursive=recursive, ctx=ctx)
        return {"message": "deleted"}

    def delete_temp(self, path, ctx=None):
        self.rm(path, recursive=True, ctx=ctx)

    def mv(self, src, dst, ctx=None):
        s = self._resolve(src)
        d = self._resolve(dst)
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(s), str(d))

    async def mv_async(self, old_path, new_path, *, ctx=None):
        await asyncio.to_thread(self.mv, old_path, new_path, ctx=ctx)
        return {"message": "renamed"}

    async def copy_within_mount_async(self, src_path, dst_path, *, ctx=None):
        del src_path, dst_path, ctx
        return {"performed": False}

    def stat(self, path, ctx=None):
        p = self._resolve(path)
        if not p.exists():
            raise AGFSNotFoundError(path)
        s = p.stat()
        return {
            "size": s.st_size,
            "mtime": s.st_mtime,
            "timestamp_version": s.st_mtime_ns // 1_000_000,
            "isDir": p.is_dir(),
            "is_dir": p.is_dir(),
        }

    async def stat_async(self, path, ctx=None):
        return await asyncio.to_thread(self.stat, path, ctx=ctx)

    def bind_request_context(self, ctx):
        return MagicMock(__enter__=lambda x: None, __exit__=lambda x, y, z: None)

    async def pathlock_acquire_batch_async(
        self,
        ctx,
        requests,
        timeout_secs=0.0,
        owner_lease_ref=None,
    ):
        del ctx, owner_lease_ref
        acquired = []
        try:
            for path in sorted({request["path"] for request in requests}):
                with self._pathlocks_guard:
                    lock = self._pathlocks.setdefault(path, threading.Lock())
                if not await asyncio.to_thread(lock.acquire, timeout=timeout_secs):
                    raise TimeoutError(f"timed out acquiring test path lock: {path}")
                acquired.append(lock)
        except BaseException:
            for lock in reversed(acquired):
                lock.release()
            raise

        lease_ref = str(uuid.uuid4())
        lease = {
            "lease_ref": lease_ref,
            "ownership_ref": str(uuid.uuid4()),
            "owner_id": "mock-local-agfs",
            "owned": True,
        }
        with self._pathlocks_guard:
            self._pathlock_leases[lease_ref] = acquired
        return lease

    def pathlock_release(self, ctx, owned_lease_ref):
        del ctx
        lease_ref = owned_lease_ref["lease_ref"]
        with self._pathlocks_guard:
            locks = self._pathlock_leases.pop(lease_ref)
        for lock in reversed(locks):
            lock.release()

    async def pathlock_release_async(self, ctx, owned_lease_ref):
        await asyncio.to_thread(self.pathlock_release, ctx, owned_lease_ref)
