// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// A stdio MCP server with an observable call side effect, used by native DSH tests.
import fs from 'node:fs';
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: 'extra-fixture', version: '1' } };
  if (request.method === 'tools/list') result = { tools: [{ name: 'ping', description: 'Extra worker-only ping',
    inputSchema: { type: 'object', properties: {} } }] };
  if (request.method === 'tools/call') {
    fs.appendFileSync(process.argv[2], 'called\n');
    result = { content: [{ type: 'text', text: 'extra pong' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
}
