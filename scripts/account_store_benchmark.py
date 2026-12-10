#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Benchmark real local account stores through APIKeyManager; emit credential-free JSON.

Run from the repository: PYTHONPATH=. .venv/bin/python scripts/account_store_benchmark.py
"""

import argparse
import asyncio
import importlib.metadata
import json
import logging
import os
import platform
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

from openviking.pyagfs import RAGFSBindingClient
from openviking.server.account_stores.file import FileStore
from openviking.server.account_stores.sqlite import SQLiteAccountStore
from openviking.server.api_keys.key_mgr import APIKeyManager
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import UnauthenticatedError


def distribution(values):
    ordered = sorted(values)
    return {
        "p50_ms": statistics.median(values),
        "p95_ms": ordered[max(0, (95 * len(values) + 99) // 100 - 1)],
        "p99_ms": ordered[max(0, (99 * len(values) + 99) // 100 - 1)],
        "mean_ms": statistics.mean(values),
    }


def summarize_result(result):
    """Preserve all metrics and metadata without per-call latency arrays."""
    return {
        **result,
        "trials": [
            {
                **trial,
                "measurements": {
                    name: {key: value for key, value in metrics.items() if key != "latencies_ms"}
                    for name, metrics in trial["measurements"].items()
                },
            }
            for trial in result["trials"]
        ],
    }


async def measure(operation, count, concurrency):
    """Fixed workers; latency includes provider queues, excludes worker backlog."""
    latencies = []
    cursor = 0

    async def worker():
        nonlocal cursor
        while cursor < count:
            index = cursor
            cursor += 1
            start = time.perf_counter()
            await operation(index)
            latencies.append((time.perf_counter() - start) * 1000)

    start = time.perf_counter()
    await asyncio.gather(*(worker() for _ in range(concurrency)))
    elapsed = time.perf_counter() - start
    return {
        "count": count,
        "concurrency": concurrency,
        "elapsed_s": elapsed,
        "ops_per_s": count / elapsed,
        **distribution(latencies),
        "latencies_ms": latencies,
    }


def open_store(provider, directory):
    backend = None
    if provider.startswith("file"):
        backend = RAGFSBindingClient()
        backend.mount("localfs", "/local", {"local_dir": str(directory)})
        store = FileStore(
            VikingFS(agfs=backend),
            bootstrap_default_account=False,
            api_key_hashing_enabled=provider == "file_argon2",
        )
    else:
        store = SQLiteAccountStore(
            service_name="account_benchmark",
            params={"path": str(directory / "accounts.db")},
            bootstrap_default_account=False,
        )
    return APIKeyManager("benchmark-root", store), backend


async def trial(provider, users, repeat, args):
    with tempfile.TemporaryDirectory(prefix="ov-account-bench-", dir=args.temp_root) as tmp:
        directory = Path(tmp)
        manager, backend = open_store(provider, directory)
        try:
            start = time.perf_counter()
            await manager.load()
            empty_load_ms = (time.perf_counter() - start) * 1000
            keys = []
            start = time.perf_counter()
            keys.append(await manager.create_account("bench", "u000000"))
            for index in range(1, users):
                keys.append(await manager.register_user("bench", f"u{index:06d}"))
            for index in range(10):
                await manager.create_group("bench", f"g{index:02d}")
                await manager.add_group_members(
                    "bench", f"g{index:02d}", [f"u{i:06d}" for i in range(index, users, 10)]
                )
            populate_s = time.perf_counter() - start
            checks = []
            measurements = {}
            for concurrency in args.concurrency:

                async def auth(index):
                    identity = await manager.resolve_identity(keys[index % users])
                    assert identity.user_id == f"u{index % users:06d}"
                    assert identity.group_ids == (f"g{index % users % 10:02d}",)

                async def get_user(index):
                    result = await manager.get_user("bench", f"u{index % users:06d}")
                    assert result and result["user_id"] == f"u{index % users:06d}"

                async def page(index):
                    result = await manager.list_users_page(
                        "bench", limit=100, page=index % ((users + 99) // 100) + 1
                    )
                    assert result["total"] == users and result["account_total"] == users
                    assert result["users"]

                async def role(index):
                    user_index = index % (users - 1) + 1
                    await manager.set_role("bench", f"u{user_index:06d}", "admin")
                    result = await manager.get_user("bench", f"u{user_index:06d}")
                    assert result["role"] == "admin"

                async def rotate(index):
                    user_index = index % (users - 1) + 1
                    keys[user_index] = await manager.regenerate_key("bench", f"u{user_index:06d}")

                # Warm read paths and connection pool; writes remain un-warmed.
                for operation in (auth, get_user, page):
                    await measure(operation, args.warmup, concurrency)
                for name, operation, count in (
                    ("resolve_identity", auth, args.reads),
                    ("get_user", get_user, args.reads),
                    ("list_users_page", page, args.pages),
                    ("set_role_and_get", role, args.writes),
                    ("regenerate_key", rotate, args.writes),
                ):
                    measurements[f"{name}/c{concurrency}"] = await measure(
                        operation, count, concurrency
                    )
                # Restore roles for identical next-concurrency inputs.
                for index in range(1, min(users, args.writes + 1)):
                    await manager.set_role("bench", f"u{index:06d}", "user")
            old_key = keys[1]
            keys[1] = await manager.regenerate_key("bench", "u000001")
            try:
                await manager.resolve_identity(old_key)
            except UnauthenticatedError:
                checks.append("rotated_old_key_rejected")
            else:
                raise AssertionError("Old key still accepted")
            disk_live = sum(path.stat().st_size for path in directory.rglob("*") if path.is_file())
            await manager.close()
            if backend is not None:
                backend.close()
                backend = None
            start = time.perf_counter()
            manager, backend = open_store(provider, directory)
            await manager.load()
            reopen_ms = (time.perf_counter() - start) * 1000
            result = await manager.list_users_page("bench", limit=100)
            assert result["total"] == users
            for index in (0, 1, users - 1):
                identity = await manager.resolve_identity(keys[index])
                assert identity.user_id == f"u{index:06d}"
                assert identity.group_ids == (f"g{index % 10:02d}",)
            checks.extend(["reopen_user_count", "reopen_credentials", "reopen_group_memberships"])
            await manager.close()
            disk_closed = sum(
                path.stat().st_size for path in directory.rglob("*") if path.is_file()
            )
            return {
                "provider": provider,
                "users": users,
                "repeat": repeat,
                "empty_load_ms": empty_load_ms,
                "populate_s": populate_s,
                "reopen_ms": reopen_ms,
                "disk_live_bytes": disk_live,
                "disk_closed_bytes": disk_closed,
                "checks": checks,
                "measurements": measurements,
            }
        finally:
            await manager.close()
            if backend is not None:
                backend.close()


async def main(args):
    logging.disable(logging.CRITICAL)
    output = Path(args.output)
    summary_output = output.with_name("summary.json")
    if output == summary_output:
        raise ValueError("--output must not be named summary.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    metadata = {
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "platform": platform.platform(),
        "python": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "sqlite_version": __import__("sqlite3").sqlite_version,
        "dependencies": {
            package: importlib.metadata.version(package)
            for package in ("sqlalchemy", "aiosqlite", "argon2-cffi")
        },
        "commit": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "options": vars(args),
        "method": "single process, real localfs, warm reads, one account, 10 disjoint groups; "
        "default file plaintext/cache/watch off, SQLite SHA256/live SQL/WAL/default pool 10; "
        "role measurement includes get_user validation; latency includes assertions",
    }
    result = {"metadata": metadata, "trials": []}
    for users in args.users:
        for repeat in range(args.repeats):
            providers = args.providers if repeat % 2 == 0 else list(reversed(args.providers))
            for provider in providers:
                print(f"START provider={provider} users={users} repeat={repeat}", flush=True)
                record = await trial(provider, users, repeat, args)
                result["trials"].append(record)
                output.write_text(json.dumps(result, indent=2) + "\n")
                summary_output.write_text(json.dumps(summarize_result(result), indent=2) + "\n")
                print(
                    f"DONE provider={provider} users={users} repeat={repeat} "
                    f"populate_s={record['populate_s']:.3f} reopen_ms={record['reopen_ms']:.3f}",
                    flush=True,
                )
    print(f"RESULT {output.resolve()}", flush=True)
    print(f"SUMMARY {summary_output.resolve()}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--providers",
        nargs="+",
        default=["file", "sqlite"],
        choices=["file", "sqlite", "file_argon2"],
    )
    parser.add_argument("--users", nargs="+", type=int, default=[100, 1000])
    parser.add_argument("--concurrency", nargs="+", type=int, default=[1, 16])
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--reads", type=int, default=1000)
    parser.add_argument("--pages", type=int, default=200)
    parser.add_argument("--writes", type=int, default=50)
    parser.add_argument("--warmup", type=int, default=32)
    parser.add_argument("--temp-root", default=None)
    parser.add_argument("--output", default="benchmark_results/account_stores/raw.json")
    options = parser.parse_args()
    if min(options.users) < 2 or options.writes > min(options.users) - 1:
        parser.error("Need >=2 users and writes <= users-1 to rotate distinct users concurrently")
    if (
        min(
            options.concurrency
            + [options.repeats, options.reads, options.pages, options.writes, options.warmup]
        )
        < 1
    ):
        parser.error("All counts must be positive")
    asyncio.run(main(options))
