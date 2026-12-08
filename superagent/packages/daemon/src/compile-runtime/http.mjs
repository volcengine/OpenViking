// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import crypto from 'node:crypto';
import http from 'node:http';
import { CompileFailure } from './run.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const HTTP_STATUS = {
  INVALID_ARGUMENT: 400, SKILL_INVALID: 400, UNAUTHENTICATED: 401, PERMISSION_DENIED: 403,
  NOT_FOUND: 404, RESOURCE_EXHAUSTED: 429, UNAVAILABLE: 503,
};

function send(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

function fail(response, code, message) {
  send(response, HTTP_STATUS[code] ?? 500, { detail: { code, message } });
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new CompileFailure('INVALID_ARGUMENT', 'request body too large');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* below */ }
  throw new CompileFailure('INVALID_ARGUMENT', 'body must be a JSON object');
}

function header(request, name) {
  const value = request.headers[name.toLowerCase()];
  return typeof value === 'string' ? value.trim() : '';
}

function sameSecret(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The four routes of the Agent Runtime API that OpenViking calls on the
// endpoint in compile_api.base_url. Every request carries the user's
// X-API-Key (and identity headers); with a gateway token configured, also
// X-Gateway-Token.
export function createCompileRuntimeServer({ service, gatewayToken = '', logger = null }) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      logger?.debug?.('compile_runtime_request', { method: request.method, path: url.pathname });
      if (request.method === 'GET' && url.pathname === '/health') return send(response, 200, { status: 'ok' });
      if (request.method !== 'POST' || !url.pathname.startsWith('/runtime/v1/tasks')) return fail(response, 'NOT_FOUND', 'no such route');
      if (gatewayToken && !sameSecret(header(request, 'X-Gateway-Token'), gatewayToken)) {
        return fail(response, 'UNAUTHENTICATED', 'gateway token required');
      }
      const identity = {
        apiKey: header(request, 'X-API-Key'),
        account: header(request, 'X-OpenViking-Account'),
        user: header(request, 'X-OpenViking-User'),
        actorPeer: header(request, 'X-OpenViking-Actor-Peer'),
      };
      if (!identity.apiKey) return fail(response, 'UNAUTHENTICATED', 'X-API-Key required');
      const body = await readJson(request);
      if (url.pathname === '/runtime/v1/tasks') {
        if (body.task_type !== 'compile') throw new CompileFailure('INVALID_ARGUMENT', 'task_type must be compile');
        return send(response, 202, service.create(body.payload, identity, header(request, 'Idempotency-Key')));
      }
      const sessionId = typeof body.session_id === 'string' ? body.session_id : '';
      if (!sessionId) throw new CompileFailure('INVALID_ARGUMENT', 'session_id is required');
      if (url.pathname === '/runtime/v1/tasks/archive') {
        return service.find(sessionId, identity) ? send(response, 200, {}) : fail(response, 'NOT_FOUND', 'Compile session not found');
      }
      const action = { '/runtime/v1/tasks/status': 'status', '/runtime/v1/tasks/cancel': 'cancel' }[url.pathname];
      if (!action) return fail(response, 'NOT_FOUND', 'no such route');
      const state = service[action](sessionId, identity);
      return state ? send(response, 200, state) : fail(response, 'NOT_FOUND', 'Compile session not found');
    } catch (error) {
      if (error instanceof CompileFailure) return fail(response, error.code, error.message);
      logger?.error?.('compile_runtime_request_failed', { error: error?.message });
      return fail(response, 'INTERNAL', 'internal error');
    }
  });
}
