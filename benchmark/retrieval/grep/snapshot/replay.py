"""Replay saved grep arguments at the RagFS binding; output timing and ordered hit hashes."""

import argparse
import asyncio
import hashlib
import json
import math
import time
from pathlib import Path

from openviking.pyagfs import get_binding_client


async def replay(args):
    client_type, _ = get_binding_client()
    client = client_type()
    mount = "/corpus"
    root = args.root.rstrip("/")
    client.mount("grep_snapshot", mount, {"file": str(args.snapshot.resolve()), "mode": args.mode})
    slots = asyncio.Semaphore(args.concurrency)

    async def one(call):
        arguments = call["args"]
        uri = arguments["uri"].rstrip("/")
        if uri != root and not uri.startswith(root + "/"):
            raise ValueError("request outside the mounted corpus")
        path = mount + uri[len(root) :]
        patterns = arguments["pattern"]
        if isinstance(patterns, str):
            patterns = [patterns]

        async def grep(pattern):
            response = await asyncio.to_thread(
                client.grep,
                path,
                pattern,
                recursive=True,
                case_insensitive=arguments.get("case_insensitive", False),
                node_limit=args.node_limit,
                level_limit=10,
            )
            hits = [(m["file"], m["line"], m["content"]) for m in response["matches"]]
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

    calls = json.loads(args.calls.read_text())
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
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--node-limit", type=int, default=10)
    parser.add_argument("--deadline", type=float, default=35.0, help="Per-call deadline in seconds")
    args = parser.parse_args()
    if args.concurrency < 1 or args.deadline <= 0 or args.node_limit < 1:
        parser.error("concurrency, deadline and node-limit must be positive")
    asyncio.run(replay(args))
