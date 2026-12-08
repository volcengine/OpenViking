# Opt-in stat metadata refresh

The default `stat` keeps its existing behavior and cost. Callers that need to
revalidate metadata can opt in:

```python
info = await agfs.stat("/local/account/data/file", refresh_metadata=True)
```

The synchronous Python binding accepts the same request through its context:

```python
info = client.stat(
    "/local/account/data/file",
    ctx={"account_id": "account", "refresh_metadata": "true"},
)
```

Rust callers scope the operation with
`FsContextInner::new(account).with_refresh_metadata(true)` through `FS_CTX`.
No filesystem trait signature changes are required.

`refresh_metadata` implies `bypass_cache`, including the RAGFS query cache and
S3FS stat cache. The bypassed result is not inserted into the query cache and
does not invalidate an existing entry; subsequent ordinary stat calls retain
their normal cache behavior. `bypass_cache` alone skips application caches
without asking LocalFS to open the path.

LocalFS first checks the path type, then opens regular files and directories
read-only and returns metadata from that handle (`fstat` on Unix). It follows
symlinks as ordinary stat does. The preliminary type check avoids opening known
special files and its attributes are never returned. A failed preliminary
lookup still proceeds to open, so a cached negative lookup cannot prevent
open-time revalidation. Unix opens are nonblocking to avoid waiting if a path
is concurrently replaced by a FIFO. Special files
are unsupported for refresh. Windows directory opens use backup semantics.
The handle closes automatically on success and failure.

An open requires read permission, even when ordinary stat succeeds. Missing
paths, permission errors and other I/O failures are returned without falling
back to path metadata. Open/close adds overhead, especially on NFS/EFS; use
refresh for explicit revalidation rather than every stat in a hot path.

On NFS/EFS this uses the mount's open-time metadata revalidation behavior.
Freshness still depends on the client, mount options and server semantics.
This is not a linearizability guarantee. Concurrent replacement may mean the
opened handle identifies a different inode from the current path, and stat
does not form an atomic metadata/content snapshot with a separate read.

On S3FS the flag requests uncached backend metadata. Other backends retain
their existing stat semantics after the query cache is bypassed; this flag
does not introduce a universal backend consistency guarantee.
