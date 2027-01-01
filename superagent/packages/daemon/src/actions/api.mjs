// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { isNamedPipe } from '../platform/index.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { redactSensitive, safeError } from '../logger.mjs';
import { parseUniqueJson } from '../unique-json.mjs';
import { agentCliCommands } from '../agent-clis.mjs';
import { isCompactTools } from './tools.mjs';

const MAX_BODY_BYTES = 300_000;
// A runtime's own tool result, whole (seal-hook.mjs).
const MAX_SECRETS_BODY_BYTES = 32_000_000;
export const AUTHORITY_HEADER = 'x-agent-authority';
export const CLIENT_HEADER = 'x-agent-client';

function send(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

async function readJson(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const parsed = parseUniqueJson(body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request body must be an object');
  return parsed;
}

// The agent tool endpoint on a mode-0600 Unix socket. The MCP adapter only
// relays to it; the ActionService decides and executes.
//   GET  /v1/tools -> { tools }
//   POST /v1/call  { tool, input } -> { ok, result: { text, data, media? } } | { ok: false, error }
//   POST /v1/secrets { op: seal | unseal, tool, value }, with sealing on
//
// `sealer` (secret-sealing.mjs) replaces secrets in what a tool answers.
export async function startActionApi({ socketPath, service, logger, sealer = null }) {
  if (!isNamedPipe(socketPath)) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    fs.rmSync(socketPath, { force: true });
  }
  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/v1/tools') {
      send(response, 200, { tools: service.tools({ authority: request.headers[AUTHORITY_HEADER] }) });
      return;
    }
    if (request.method !== 'POST' || !['/v1/call', '/v1/router-tool-check', ...(sealer ? ['/v1/secrets'] : [])].includes(request.url)) {
      send(response, 404, { ok: false, error: 'not found' });
      return;
    }
    let body;
    try { body = await readJson(request, request.url === '/v1/secrets' ? MAX_SECRETS_BODY_BYTES : undefined); } catch (error) {
      send(response, 400, { ok: false, error: safeError(error) });
      return;
    }
    try {
      if (request.url === '/v1/router-tool-check') {
        const result = service.checkRouterTool(body, { authority: request.headers[AUTHORITY_HEADER] });
        send(response, 200, { ok: true, result });
        return;
      }
      if (request.url === '/v1/secrets') {
        service.assertAuthority(request.headers[AUTHORITY_HEADER]);
        const result = body.op === 'unseal' ? await sealer.unsealInput(body.tool, body.value) : await sealer.sealResult(body.value);
        send(response, 200, { ok: true, result });
        return;
      }
      let result = await service.call(body.tool, body.input ?? {}, {
        authority: request.headers[AUTHORITY_HEADER],
        via: request.headers[CLIENT_HEADER] === 'mcp' ? 'mcp' : 'unknown',
      });
      if (sealer) {
        const sealed = await sealer.sealResult({ text: result.text, data: result.data });
        result = { ...result, ...(sealed.withheld ? { text: sealed.withheld, data: {}, media: undefined } : sealed.value) };
      }
      send(response, 200, { ok: true, result });
    } catch (error) {
      // ActionService.call already logged the refusal with its code. Its detail
      // (an input it quotes) is for the model only.
      const text = error instanceof Error ? [error.message, error.detail].filter(Boolean).join('\n') : String(error);
      const message = redactSensitive(text).slice(0, 2_000);
      send(response, 200, { ok: false, error: message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!isNamedPipe(socketPath)) fs.chmodSync(socketPath, 0o600);
  return server;
}

export async function stopActionApi(server) {
  if (!server) return;
  const socketPath = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (typeof socketPath === 'string' && !isNamedPipe(socketPath)) fs.rmSync(socketPath, { force: true });
}

// How an MCP-capable runtime launches the adapter for this daemon's tools.
//
// No `--readonly` here: every runtime gets the full surface, and so does a DSH
// subagent, which shares its parent's mount. The adapter's read-only mode exists
// (`actions/mcp.mjs`) but is unreachable until a runtime can mount a second,
// narrower server for a subagent -- DSH cannot, so adding the flag for the whole
// process would only take `send_message` away from the parent as well.
export function agentToolServer(config, authority) {
  return {
    command: process.execPath,
    args: [config.actionMcpPath, '--socket', config.actionSocketPath, '--authority', authority],
  };
}

// How long one call to these tools may run before the runtime is told to give
// up: the connector budget plus a margin for the answer to travel, and never
// under 10 s.
//
// The budget belongs to the tool surface, not to a runtime: `service.tools()`
// stamps it on every tool it publishes (`timeoutMs`), so a host that can enforce
// a per-tool deadline relays that field instead of keeping a number of its own
// (dsh-host/plugin.mjs). A runtime whose CLI takes one number for the whole
// server converts this one (runtime/drivers/app-server.mjs, pi.mjs,
// opencode.mjs), so every runtime is asking the same source.
//
// It is a per-call bound, not a per-turn one: a model that makes ten slow calls
// still holds the turn for ten budgets. What it reaches is a call that never
// settles.
export function toolCallTimeoutMs(sendTimeoutMs) {
  return Math.max(10_000, (sendTimeoutMs ?? 30_000) + 5_000);
}

export function agentToolEnv(config, authority) {
  const dwsEnabled = agentCliCommands(config).some(({ name }) => name === 'dws');
  return {
    socketPath: config.actionSocketPath, authority,
    compactTools: isCompactTools(config),
    // The native CLI uses the same instance as the agent's tool endpoint.
    ...(dwsEnabled ? { dws: {
      configDir: config.dwsAuthMode === 'shared' ? undefined : config.dwsConfigDir,
      auditDir: config.dwsConfigDir && path.join(config.dwsConfigDir, 'audit'),
    } } : {}),
  };
}
