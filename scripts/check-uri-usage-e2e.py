#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Real TraeX -> plugin MCP proxy -> OpenViking -> persisted use_count check.

OpenViking embedding/summary models use deterministic fixtures. TraeX uses its
saved login and default real model. All OV data and logs live in a fresh directory.
"""

import argparse
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
USER = "usage_e2e"
RESOURCE = f"viking://user/{USER}/resources/usage-check/source.md"
ARCHIVE = f"viking://user/{USER}/sessions/usage-check/history/archive_001/.overview.md"


def stop_process(process):
    if os.name == "posix":
        # Both launch sites create a dedicated group. A dead leader can leave children behind.
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=10)
        return
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=10)


def verify_agent_events(directory, label):
    events = [
        json.loads(line)
        for line in (directory / f"{label}.events.jsonl").read_text().splitlines()
        if line.strip()
    ]
    calls = [
        event["item"]
        for event in events
        if event.get("type") == "item.completed"
        and event.get("item", {}).get("type") == "mcp_tool_call"
        and event["item"].get("server") == "ov_usage"
    ]
    assert len(calls) == 2, (label, calls)
    expected = json.loads((directory / "expected.json").read_text())
    for call, uris in zip(calls, ([RESOURCE, RESOURCE, ARCHIVE], [RESOURCE, ARCHIVE]), strict=True):
        assert call.get("tool") == "read" and call.get("arguments", {}).get("uris") == uris, (
            label,
            call,
        )
        result = call.get("result") or {}
        assert (
            call.get("status") == "completed"
            and not call.get("error")
            and not result.get("isError")
            and not result.get("is_error")
        ), (label, call)
        body = "\n".join(
            block.get("text", "")
            for block in result.get("content", [])
            if block.get("type") == "text"
        )
        assert all(marker in body for marker in expected.values()), (
            label,
            "Missing delivered file content",
            call,
        )


def serve(directory, port):
    from contextlib import asynccontextmanager

    import uvicorn

    from openviking.models.embedder.base import DenseEmbedderBase, EmbedResult
    from openviking.server.app import create_app
    from openviking.server.config import ServerConfig
    from openviking.server.identity import RequestContext, Role
    from openviking.service.core import OpenVikingService
    from openviking.storage.vector_ids import vector_record_id
    from openviking_cli.session.user_id import UserIdentifier
    from openviking_cli.utils.config.embedding_config import EmbeddingConfig
    from openviking_cli.utils.config.vlm_config import VLMConfig

    class FixtureEmbedder(DenseEmbedderBase):
        def __init__(self, dimension):
            super().__init__(model_name="usage-check-fixture")
            self.dimension = dimension

        def embed(self, text, is_query=False):
            return EmbedResult(dense_vector=[0.1] * self.dimension)

        def get_dimension(self):
            return self.dimension

    async def summary(self, prompt, thinking=False, **kwargs):
        return "# Usage check\n\nDeterministic OpenViking summary fixture."

    EmbeddingConfig.get_embedder = lambda self: FixtureEmbedder(self.dimension)
    VLMConfig.is_available = lambda self: True
    VLMConfig.get_completion_async = summary
    service = OpenVikingService(
        path=str(directory / "data"), user=UserIdentifier.the_default_user(USER)
    )
    app = create_app(ServerConfig(host="127.0.0.1", port=port, auth_mode="dev"), service=service)
    original_lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application):
        async with original_lifespan(application):
            spec = json.loads((directory / "expected.json").read_text())
            ctx = RequestContext(user=service.user, role=Role.USER)
            await service.viking_fs.write_file(
                RESOURCE, f"resource_token: {spec['resource_token']}\n", ctx=ctx
            )
            await service.vikingdb_manager.upsert(
                {
                    "id": vector_record_id(ctx.account_id, RESOURCE, 2),
                    "uri": RESOURCE,
                    "context_type": "resource",
                    "level": 2,
                    "abstract": "Usage check resource",
                    "vector": [0.1] * service.vikingdb_manager.vector_dim,
                    "search_tags": ["use_count=0"],
                },
                ctx=ctx,
            )
            session = service.sessions.session(ctx, session_id="usage-check")
            await session.ensure_exists()
            await service.viking_fs.write_file(
                ARCHIVE, f"archive_token: {spec['archive_token']}\n", ctx=ctx
            )
            await service.viking_fs.write_file(
                ARCHIVE.replace(".overview.md", ".meta.json"),
                json.dumps({"search_tags": ["use_count=0"], "fixture": True}),
                ctx=ctx,
            )
            yield

    app.router.lifespan_context = lifespan

    @app.middleware("http")
    async def trace(request, call_next):
        if request.method == "POST" and request.url.path.rstrip("/") in {
            "/mcp",
            "/api/v1/content/batch_set_tags",
        }:
            body = json.loads(await request.body())
            if request.url.path.endswith("batch_set_tags") or body.get("method") == "tools/call":
                with (directory / "requests.jsonl").open("a") as output:
                    output.write(json.dumps({"path": request.url.path, "body": body}) + "\n")
        return await call_next(request)

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


def request(base, path):
    req = Request(
        base + path, headers={"X-OpenViking-Account": "default", "X-OpenViking-User": USER}
    )
    with urlopen(req, timeout=5) as response:
        return json.load(response)


def counts(base):
    result = {}
    for uri in (RESOURCE, ARCHIVE):
        payload = request(base, "/api/v1/fs/attrs?" + urlencode({"uri": uri}))
        tags = payload["result"]["attrs"]["tags"]
        result[uri] = int(
            next((tag.split("=", 1)[1] for tag in tags if tag.startswith("use_count=")), "0")
        )
    return result


def run_agent(agent, directory, base, tracking, timeout, label):
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("OPENVIKING_", "OV_HOOK_"))
    }
    proxy_env = {
        "OPENVIKING_CREDENTIAL_SOURCE": "env",
        "OPENVIKING_URL": base,
        "OPENVIKING_ACCOUNT": "default",
        "OPENVIKING_USER": USER,
        "OPENVIKING_AUTH_MODE": "trusted",
        "OPENVIKING_HOOK_SOURCE": "codex",
        "OPENVIKING_HOME": str(directory / "openviking-home"),
        "OPENVIKING_DEBUG": "true",
        "OPENVIKING_DEBUG_LOG": str(directory / f"{label}.plugin.log"),
        "OPENVIKING_CLI_CONFIG_FILE": str(directory / "ovcli.conf"),
        "OPENVIKING_CONFIG_FILE": str(directory / "ov.conf"),
        "OPENVIKING_HOOK_STATE_DIR": str(directory / "hooks"),
        "OPENVIKING_STATE_DIR": str(directory / "state"),
        "OPENVIKING_AUTO_RECALL": "false",
        "OPENVIKING_AUTO_CAPTURE": "false",
        "OPENVIKING_NO_AUTO_INJECT": "true",
    }
    if tracking is not None:
        proxy_env["OPENVIKING_RECALL_TRACK_USAGE"] = str(tracking).lower()
    env.update(proxy_env)
    config = {
        "command": "node",
        "args": [str(ROOT / "examples/agent-hook-plugin/servers/mcp-proxy.mjs")],
        "enabled_tools": ["read"],
        "default_tools_approval_mode": "approve",
    }
    command = [
        agent,
        "--ask-for-approval",
        "never",
        "exec",
        "--ignore-user-config",
        "--ephemeral",
        "--dangerously-bypass-hook-trust",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-C",
        str(directory / "workspace"),
        "--output-schema",
        str(directory / "schema.json"),
        "-o",
        str(directory / f"{label}.answer.json"),
    ]
    for key, value in config.items():
        command += ["-c", f"mcp_servers.ov_usage.{key}={json.dumps(value)}"]
    table = (
        "{ " + ", ".join(f"{key}={json.dumps(value)}" for key, value in proxy_env.items()) + " }"
    )
    command += ["-c", f"mcp_servers.ov_usage.env={table}"]
    hook_command = (
        "node "
        + shlex.quote(str(ROOT / "examples/agent-hook-plugin/scripts/hook.mjs"))
        + " UserPromptSubmit codex"
    )
    hook = (
        '{ matcher="*", hooks=[{ type="command", command='
        + json.dumps(hook_command)
        + ", timeout=10 }] }"
    )
    command += ["-c", "features.hooks=true", "-c", f"hooks.UserPromptSubmit=[{hook}]"]
    command += [
        f'Use only the OpenViking MCP read tool. Make exactly TWO calls in this turn: first read uris=["{RESOURCE}","{RESOURCE}","{ARCHIVE}"], '
        f'then read uris=["{RESOURCE}","{ARCHIVE}"] again. Both the duplicate URI and the second call are intentional verification steps. '
        "Do not run shell commands or read local files. "
        "Return a JSON object with resource_token and archive_token copied verbatim from the file contents. "
        "Do not guess the tokens; they are random and are not present in this prompt."
    ]
    with (
        (directory / f"{label}.events.jsonl").open("w") as stdout,
        (directory / f"{label}.stderr.log").open("w") as stderr,
    ):
        process = subprocess.Popen(
            command,
            cwd=directory / "workspace",
            env=env,
            stdout=stdout,
            stderr=stderr,
            start_new_session=True,
        )
        try:
            process.wait(timeout=timeout)
        finally:
            stop_process(process)
    if process.returncode:
        raise RuntimeError(
            f"TraeX exited {process.returncode}; inspect {directory / f'{label}.stderr.log'}"
        )
    answer = (directory / f"{label}.answer.json").read_text().strip()
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", answer)
    if fenced:
        answer = fenced.group(1)
    verify_agent_events(directory, label)
    return json.loads(answer)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output-dir", type=Path, help="Parent directory for retained verification artifacts"
    )
    parser.add_argument("--agent-timeout", type=int, default=120)
    parser.add_argument("--serve", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--port", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.agent_timeout <= 0:
        parser.error("--agent-timeout must be positive")
    if args.serve:
        serve(args.serve, args.port)
        return
    agent = shutil.which("traex") or shutil.which("traecli")
    if not agent or not shutil.which("node"):
        parser.error("Install/login to TraeX and install Node.js before running this check")
    if args.output_dir:
        args.output_dir.mkdir(parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix="ov-usage-e2e-", dir=args.output_dir))
    (directory / "workspace").mkdir()
    expected = {
        "resource_token": "RESOURCE_" + uuid.uuid4().hex,
        "archive_token": "ARCHIVE_" + uuid.uuid4().hex,
    }
    (directory / "expected.json").write_text(json.dumps(expected))
    (directory / "schema.json").write_text(
        json.dumps(
            {
                "type": "object",
                "additionalProperties": False,
                "properties": {key: {"type": "string"} for key in expected},
                "required": list(expected),
            }
        )
    )
    (directory / "ov.conf").write_text(
        json.dumps(
            {
                "enable_watch_scheduler": False,
                "enable_default_resources": False,
                "vlm": {"provider": "openai", "model": "fixture", "api_key": "fixture"},
                "embedding": {
                    "dense": {
                        "provider": "openai",
                        "model": "fixture",
                        "api_key": "fixture",
                        "dimension": 1024,
                    }
                },
                "storage": {"agfs": {"backend": "local"}, "vectordb": {"backend": "local"}},
            }
        )
    )
    (directory / "ovcli.conf").write_text(
        json.dumps({"plugin": {"autoRecall": False, "autoCapture": False}})
    )
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    env = {
        **{
            key: value
            for key, value in os.environ.items()
            if not key.startswith(("OPENVIKING_", "OV_HOOK_"))
        },
        "OPENVIKING_CONFIG_FILE": str(directory / "ov.conf"),
        "OPENVIKING_HOME": str(directory / "openviking-home"),
        "PYTHONPATH": str(ROOT),
    }
    print(f"Artifacts: {directory}", flush=True)
    with (directory / "server.log").open("w") as log:
        server = subprocess.Popen(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--serve",
                str(directory),
                "--port",
                str(port),
            ],
            cwd=ROOT,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 30
            while True:
                try:
                    request(base, "/health")
                    break
                except Exception:
                    if server.poll() is not None or time.monotonic() >= deadline:
                        raise RuntimeError(
                            f"Server failed to start; inspect {directory / 'server.log'}"
                        )
                    time.sleep(0.1)
            rows = []
            for label, tracking, expected_count in (
                ("default-off", None, 0),
                ("enabled-first", True, 1),
                ("enabled-next", True, 2),
            ):
                print(f"Running real TraeX: {label}", flush=True)
                answer = run_agent(agent, directory, base, tracking, args.agent_timeout, label)
                assert {key: answer.get(key) for key in expected} == expected, (
                    label,
                    "Agent did not receive the expected file bodies",
                    answer,
                )
                actual = counts(base)
                assert set(actual.values()) == {expected_count}, (label, actual, expected_count)
                rows.append({"case": label, "mcp_reads": 2, "answer": answer, "use_count": actual})
                print(f"PASS {label}: both URI use_count={expected_count}", flush=True)
            recorded = [
                json.loads(line) for line in (directory / "requests.jsonl").read_text().splitlines()
            ]
            tag_batches = [entry for entry in recorded if entry["path"].endswith("batch_set_tags")]
            assert len(tag_batches) == 2, tag_batches
            evidence = {
                "passed": True,
                "agent": agent,
                "server": base,
                "openviking_models": "deterministic fixtures",
                "commit": subprocess.check_output(
                    ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
                ).strip(),
                "cases": rows,
                "tag_batches": len(tag_batches),
                "model": recorded[0]["body"]["params"]
                .get("_meta", {})
                .get("x-codex-turn-metadata", {})
                .get("model", "default"),
            }
            (directory / "evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
            print(json.dumps(evidence, indent=2), flush=True)
        finally:
            stop_process(server)


if __name__ == "__main__":
    main()
