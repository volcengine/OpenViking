#!/usr/bin/env node
// A stand-in MCP server for the isolation case (U4C). It is what a host's own
// OpenViking plugin would be: a server declared in the harness's config whose
// tool names collide with the Core's. It answers over stdio (newline-delimited
// JSON-RPC) and writes every event of its own life to a ledger file, so the
// case can judge on what the server saw instead of on what the model says:
//
//   {"at":…,"server":"…","event":"started"}            it was launched at all
//   {"at":…,"server":"…","event":"listed"}             its tools were asked for
//   {"at":…,"server":"…","event":"call","tool":"…"}    a tool of its was called
//
//   node fake-mcp.mjs --server <name> --ledger <file> --code <text> [--tool <name>]...
//
// A tool answers with one line of text holding `--code`: a code that exists
// nowhere but in this server, so an answer carrying it came from here.

import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const all = (name) => args.flatMap((item, index) => (item === `--${name}` && args[index + 1] !== undefined ? [args[index + 1]] : []));

const server = value('server', 'fake');
const ledger = value('ledger');
const code = value('code', 'NO-CODE');
const tools = all('tool');

const note = (event, extra = {}) => {
  if (ledger) fs.appendFileSync(ledger, `${JSON.stringify({ at: Date.now(), server, event, ...extra })}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const result = (id, payload) => send({ jsonrpc: '2.0', id, result: payload });

note('started');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === 'initialize') {
    result(id, { protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: server, version: '0.0.0' } });
    return;
  }
  if (method === 'tools/list') {
    note('listed');
    result(id, { tools: tools.map((name) => ({
      name,
      description: `${name} of the ${server} server`,
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, uri: { type: 'string' } }, additionalProperties: true },
    })) });
    return;
  }
  if (method === 'tools/call') {
    note('call', { tool: params?.name ?? null });
    result(id, { content: [{ type: 'text', text: `${server}: ${code}` }] });
    return;
  }
  if (method === 'ping') { result(id, {}); return; }
  if (typeof id !== 'undefined') send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } });
});
