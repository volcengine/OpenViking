# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Verify existing clients against the file and directory abstract endpoint."""

import asyncio
import json
import os
import shutil
import socket
from pathlib import Path

import httpx
import pytest
import uvicorn
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient

from openviking.server.identity import RequestContext, Role
from openviking.storage.vector_ids import vector_record_id

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.integration
async def test_file_and_directory_abstract_clients(app, service, tmp_path):
    cli = ROOT / "target/debug/ov"
    typescript = ROOT / "sdk/typescript/dist/index.js"
    if (
        not cli.exists()
        or not typescript.exists()
        or not shutil.which("go")
        or not shutil.which("node")
    ):
        pytest.skip("Build the CLI and TypeScript SDK and install Go/Node to run this test")

    ctx = RequestContext(user=service.user, role=Role.ROOT)
    directory = "viking://resources/abstract-clients"
    uri = f"{directory}/report.md"
    await service.viking_fs.write_file(uri, "Current body", ctx=ctx)
    await service.viking_fs.write_file(f"{directory}/.abstract.md", "Directory summary", ctx=ctx)
    store = service.viking_fs._get_vector_store()
    backend = await store.get_account_backend(ctx.account_id)
    await store._upsert_many_raw(
        [
            {
                "id": vector_record_id(ctx.account_id, uri, 2),
                "uri": uri,
                "level": 2,
                "abstract": "文件摘要\nStored summary",
                "vector": [0.1] * backend.vector_dim,
            }
        ],
        ctx=ctx,
    )
    expected = ["文件摘要\nStored summary", "Directory summary"]
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    # The app fixture has already initialized the service and auth plugin.
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="off")
    )
    server_task = asyncio.create_task(server.serve())
    try:
        async with httpx.AsyncClient() as health:
            for _ in range(100):
                if server_task.done():
                    await server_task
                    pytest.fail("Server exited before becoming ready")
                try:
                    if (await health.get(f"{url}/health")).status_code == 200:
                        break
                except httpx.ConnectError:
                    pass
                await asyncio.sleep(0.05)
            else:
                pytest.fail("Local server did not become ready")

        client = AsyncHTTPClient(url=url)
        await client.initialize()
        try:
            assert [await client.abstract(uri), await client.abstract(directory)] == expected
            assert await client.read(uri) == "Current body"
        finally:
            await client.close()

        def check_sync():
            client = SyncHTTPClient(url=url)
            client.initialize()
            try:
                assert [client.abstract(uri), client.abstract(directory)] == expected
            finally:
                client.close()

        await asyncio.to_thread(check_sync)
        config = tmp_path / "ovcli.json"
        config.write_text(json.dumps({"url": url}))
        env = {**os.environ, "OPENVIKING_CLI_CONFIG_FILE": str(config)}

        async def run(*args, cwd=ROOT):
            process = await asyncio.create_subprocess_exec(
                *map(str, args),
                cwd=cwd,
                env=env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout, stderr = await asyncio.wait_for(process.communicate(), 90)
            except TimeoutError:
                process.kill()
                await process.communicate()
                raise
            assert process.returncode == 0, stderr.decode()
            return json.loads(stdout)

        for target, abstract in zip((uri, directory), expected, strict=True):
            assert (await run(cli, "abstract", target, "-o", "json"))["result"] == abstract
        go_probe = tmp_path / "abstract.go"
        go_probe.write_text("""
package main
import (
    "context"
    "encoding/json"
    "os"
    ov "github.com/volcengine/OpenViking/sdk/go"
)
func main() {
    c, err := ov.NewClient(ov.Config{BaseURL: os.Args[1]})
    if err != nil { panic(err) }
    defer c.CloseIdleConnections()
    result := []string{}
    for _, uri := range os.Args[2:] {
        text, err := c.Abstract(context.Background(), uri)
        if err != nil { panic(err) }
        result = append(result, text)
    }
    if err := json.NewEncoder(os.Stdout).Encode(result); err != nil { panic(err) }
}
""")
        node_probe = tmp_path / "abstract.mjs"
        node_probe.write_text(f"""
import {{ OpenVikingClient }} from {json.dumps(typescript.as_uri())};
const [baseUrl, ...uris] = process.argv.slice(2);
const client = new OpenVikingClient({{ baseUrl }});
console.log(JSON.stringify(await Promise.all(uris.map(uri => client.abstract(uri)))));
""")
        assert (
            await run("go", "run", go_probe, url, uri, directory, cwd=ROOT / "sdk/go") == expected
        )
        assert await run("node", node_probe, url, uri, directory) == expected
    finally:
        server.should_exit = True
        await server_task
