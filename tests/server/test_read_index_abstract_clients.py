# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Read the same local index record through each shipped HTTP client."""

import asyncio
import json
import os
import shutil
from pathlib import Path

import pytest
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient

from openviking.server.identity import RequestContext, Role
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.integration
async def test_read_index_abstract_clients(running_server, tmp_path):
    cli = ROOT / "target/debug/ov"
    typescript = ROOT / "sdk/typescript/dist/index.js"
    if not cli.exists() or not typescript.exists():
        pytest.skip("Build ov_cli and the TypeScript SDK before running this test")
    if not shutil.which("go") or not shutil.which("node"):
        pytest.skip("Go and Node are required for the cross-client integration test")

    port, service, api_key = running_server
    url = f"http://127.0.0.1:{port}"
    ctx = RequestContext(user=UserIdentifier("sdk_test_account", "sdk_test_user"), role=Role.ADMIN)
    uri = "viking://resources/client-read/report.md"
    body = "Current file body"
    abstract = "索引摘要\nStored abstract"
    await service.viking_fs.write_file(uri, body, ctx=ctx)
    info = await service.viking_fs.stat_raw(uri, ctx=ctx, refresh=True)
    expected_meta = {"timestamp_version": info["timestamp_version"]}
    store = service.viking_fs._get_vector_store()
    backend = await store.get_account_backend(ctx.account_id)
    await store._upsert_many_raw(
        [
            {
                "id": vector_record_id(ctx.account_id, uri, 2),
                "uri": uri,
                "level": 2,
                "abstract": abstract,
                "vector": [0.1] * backend.vector_dim,
            }
        ],
        ctx=ctx,
    )

    client = AsyncHTTPClient(url=url, api_key=api_key)
    await client.initialize()
    try:
        assert await client.read(uri) == body
        assert await client.read(uri, field="abstract") == abstract
        assert await client.read_raw(uri, field="abstract") == abstract
        result = await client.read(uri, field="abstract", with_meta=True)
        assert result.content == abstract
        assert result.meta == expected_meta
    finally:
        await client.close()

    def check_sync():
        client = SyncHTTPClient(url=url, api_key=api_key)
        client.initialize()
        try:
            assert client.read(uri) == body
            assert client.read(uri, field="abstract") == abstract
            assert client.read_raw(uri, field="abstract") == abstract
            result = client.read(uri, field="abstract", with_meta=True)
            assert result.content == abstract
            assert result.meta == expected_meta
        finally:
            client.close()

    await asyncio.to_thread(check_sync)

    config = tmp_path / "ovcli.json"
    config.write_text(json.dumps({"url": url, "api_key": api_key}))
    env = {**os.environ, "OPENVIKING_CLI_CONFIG_FILE": str(config)}

    async def run(*args, cwd=ROOT):
        process = await asyncio.create_subprocess_exec(
            *map(str, args),
            cwd=cwd,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=90)
        assert process.returncode == 0, stderr.decode()
        return json.loads(stdout)

    assert (await run(cli, "read", uri, "-o", "json"))["result"] == body
    assert (await run(cli, "read", uri, "--field", "abstract", "-o", "json"))["result"] == abstract
    result = await run(cli, "read", uri, "--field", "abstract", "--with-meta", "-o", "json")
    result = result["result"]
    assert result["result"] == abstract
    assert result["meta"] == expected_meta

    go_probe = tmp_path / "read.go"
    go_probe.write_text("""
package main
import (
    "context"
    "encoding/json"
    "os"
    ov "github.com/volcengine/OpenViking/sdk/go"
)
func main() {
    c, err := ov.NewClient(ov.Config{BaseURL: os.Args[1], APIKey: os.Args[2]})
    if err != nil { panic(err) }
    defer c.CloseIdleConnections()
    ctx := context.Background()
    body, err := c.Read(ctx, os.Args[3], 0, -1)
    if err != nil { panic(err) }
    abstract, err := c.Read(ctx, os.Args[3], 0, -1, ov.ReadOptions{Field: "abstract"})
    if err != nil { panic(err) }
    meta, err := c.ReadMeta(ctx, os.Args[3], 0, -1, ov.ReadOptions{Field: "abstract"})
    if err != nil { panic(err) }
    if err := json.NewEncoder(os.Stdout).Encode(map[string]any{
        "body": body, "abstract": abstract, "result": meta,
    }); err != nil { panic(err) }
}
""")
    node_probe = tmp_path / "read.mjs"
    node_probe.write_text(f"""
import {{ OpenVikingClient }} from {json.dumps(typescript.as_uri())};
const [url, apiKey, uri] = process.argv.slice(2);
const client = new OpenVikingClient({{ baseUrl: url, apiKey }});
const body = await client.read(uri);
const abstract = await client.read(uri, 0, -1, {{ field: "abstract" }});
const result = await client.read(uri, 0, -1, {{ field: "abstract", withMeta: true }});
console.log(JSON.stringify({{ body, abstract, result }}));
""")
    for result, meta in (
        (
            await run("go", "run", go_probe, url, api_key, uri, cwd=ROOT / "sdk/go"),
            expected_meta,
        ),
        (
            await run("node", node_probe, url, api_key, uri),
            {"timestampVersion": expected_meta["timestamp_version"]},
        ),
    ):
        assert result["body"] == body
        assert result["abstract"] == abstract
        assert result["result"]["content"] == abstract
        assert result["result"]["meta"] == meta
