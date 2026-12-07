"""Replay saved grep arguments against a frozen corpus; output timing and ordered hit hashes."""

import argparse
import asyncio
import hashlib
import json
import math
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from openviking.pyagfs import get_binding_client


async def replay(args):
    calls = json.loads(args.calls.read_text())
    root = args.root.rstrip("/")
    if args.entrypoint != "binding":
        from openviking.server.identity import RequestContext, Role
        from openviking.storage.viking_fs import VikingFS
        from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
        from openviking_cli.session.user_id import UserIdentifier
        from openviking_cli.utils.config.agfs_config import AGFSConfig, GrepSnapshotConfig

        parent = "viking://resources"
        resource = root.removeprefix(parent + "/")
        snapshot = GrepSnapshotConfig(
            account="default", resource=resource, file=str(args.snapshot.resolve()), mode=args.mode
        )
        with TemporaryDirectory() as workspace:
            agfs = AGFSConfig(path=workspace, backend="local", grep_snapshot=snapshot)
            client = create_agfs_client(RagfsBindingConfig(agfs=agfs))
            fs = VikingFS(agfs=client, grep_snapshot=snapshot)
            ctx = RequestContext(user=UserIdentifier("default", "reader"), role=Role(Role.ROOT))

            async def vikingfs_grep(uri, pattern, insensitive):
                scope = parent if args.entrypoint == "parent" else uri
                reply = await fs.grep(
                    scope,
                    pattern,
                    ctx=ctx,
                    case_insensitive=insensitive,
                    node_limit=args.node_limit,
                    level_limit=10,
                    force_fs=True,
                )
                return [(m["uri"], m["line"], m["content"]) for m in reply["matches"]]

            root_calls = [c for c in calls if c["args"]["uri"].rstrip("/") == root]
            await run_calls(args, root_calls, vikingfs_grep)
        return

    client_type, _ = get_binding_client()
    client = client_type()
    client.mount(
        "grep_snapshot", "/corpus", {"file": str(args.snapshot.resolve()), "mode": args.mode}
    )

    async def binding_grep(uri, pattern, insensitive):
        if uri != root and not uri.startswith(root + "/"):
            raise ValueError("request outside the mounted corpus")
        reply = await asyncio.to_thread(
            client.grep,
            "/corpus" + uri[len(root) :],
            pattern,
            recursive=True,
            case_insensitive=insensitive,
            node_limit=args.node_limit,
            level_limit=10,
        )
        return [(m["file"], m["line"], m["content"]) for m in reply["matches"]]

    await run_calls(args, calls, binding_grep)


async def run_calls(args, calls, search):
    if not calls:
        raise ValueError("no calls match this replay scope")
    slots = asyncio.Semaphore(args.concurrency)

    async def one(call):
        arguments = call["args"]
        uri = arguments["uri"].rstrip("/")
        patterns = arguments["pattern"]
        if isinstance(patterns, str):
            patterns = [patterns]

        async def grep(pattern):
            hits = await search(uri, pattern, arguments.get("case_insensitive", False))
            return hashlib.sha256(json.dumps(hits).encode()).hexdigest()

        async with slots:
            start = time.monotonic()
            job = asyncio.gather(*(grep(p) for p in patterns), return_exceptions=True)
            timed_out = False
            try:
                results = await asyncio.wait_for(asyncio.shield(job), args.deadline)
            except asyncio.TimeoutError:
                timed_out = True
                # Drain the call to compare its complete output and keep the same load bound.
                results = await job
            return {
                "id": call["id"],
                "seconds": time.monotonic() - start,
                "timed_out": timed_out,
                "results": [type(r).__name__ if isinstance(r, Exception) else r for r in results],
                "ok": all(isinstance(r, str) for r in results),
            }

    rows = await asyncio.gather(*(one(call) for call in calls))
    args.output.write_text(json.dumps(rows))
    durations = sorted(row["seconds"] for row in rows)
    print(
        f"{len(rows)} calls; P95 {durations[math.ceil(0.95 * len(rows)) - 1]:.3f}s; "
        f"{sum(r['timed_out'] for r in rows)} exceeded {args.deadline:g}s; "
        f"{sum(not r['ok'] for r in rows)} calls with errors"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("calls", type=Path, help="JSON array of {id, args} objects")
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--root", required=True, help="Viking URI corresponding to the snapshot root"
    )
    parser.add_argument("--mode", required=True, choices=["scan", "pace"])
    parser.add_argument(
        "--entrypoint", choices=["binding", "resource", "parent"], default="binding"
    )
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--node-limit", type=int, default=10)
    parser.add_argument("--deadline", type=float, default=35.0, help="Per-call deadline in seconds")
    args = parser.parse_args()
    if args.concurrency < 1 or args.deadline <= 0 or args.node_limit < 1:
        parser.error("concurrency, deadline and node-limit must be positive")
    asyncio.run(replay(args))
