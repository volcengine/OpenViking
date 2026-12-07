// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The SuperAgent console page: a loopback web page the console process serves
// next to its upgrade socket. That process already runs once per installation and
// knows every instance, so the page reads each instance's SQLite file directly
// (read-only) instead of asking every daemon for its data. GET only.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InstanceUnavailable,
  findInstance,
  listInstances,
  readActivity,
  publicInstance,
  readChannels,
  readChat,
  readChats,
  readConversation,
  readOpenViking,
  readRuntime,
  readStatus,
  readTask,
  readTaskSession,
  readTasks,
  readTimers,
  searchOpenViking,
  validChatId,
} from './data.mjs';
import { createLarkReader } from './lark.mjs';

// Just below the instances, which count up from 3738.
export const DEFAULT_CONSOLE_PORT = 3737;
const PUBLIC_DIR = fileURLToPath(new URL('../../console/', import.meta.url));
const MAX_TARGET_BYTES = 2_048;

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
});

const STATIC = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/console.css': ['console.css', 'text/css; charset=utf-8'],
  '/console.js': ['console.js', 'text/javascript; charset=utf-8'],
});
const BRAND = /^\/brand\/([a-z0-9-]{1,32})\.svg$/;
const ROUTE = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/([a-z]+)(?:\/(t\d{1,6}|lark|avatar))?(?:\/(session))?$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,64}$/;

// A page elsewhere can point its own name at 127.0.0.1 (DNS rebinding) and
// read this one as same-origin: only loopback names on our port pass.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function sameOrigin(request, port) {
  let host;
  try { host = new URL(`http://${request.headers.host ?? ''}`); } catch { return false; }
  if (!LOOPBACK.has(host.hostname) || Number(host.port || 80) !== port) return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && parsed.host.toLowerCase() === host.host.toLowerCase();
  } catch {
    return false;
  }
}

function send(response, status, type, payload) {
  if (response.headersSent) return;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  response.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'content-length': body.length });
  response.end(body);
}

function sendJson(response, status, body) {
  send(response, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

async function handleApi(url, { env, fetchImpl, lark }) {
  if (url.pathname === '/api/instances') {
    return [200, { instances: listInstances(env).map(publicInstance) }];
  }
  const match = ROUTE.exec(url.pathname);
  if (!match) return [404, { error: 'not_found' }];
  const [, id, view, sub, session] = match;
  const agent = findInstance(id, env);
  if (!agent) return [404, { error: 'instance_not_found' }];
  const taskId = view === 'tasks' ? sub : undefined;
  if (sub && !taskId && !(view === 'channels' && !session)) return [404, { error: 'not_found' }];
  if (session && !taskId) return [404, { error: 'not_found' }];
  switch (view) {
    case 'status':
      return [200, await readStatus(agent, { fetchImpl })];
    case 'conversation': {
      const before = url.searchParams.get('before');
      if (before !== null && !/^[1-9]\d{0,15}$/.test(before)) return [400, { error: 'invalid_query' }];
      return [200, readConversation(agent, { before: before === null ? null : Number(before) })];
    }
    case 'tasks': {
      if (!taskId) return [200, readTasks(agent)];
      const result = session ? readTaskSession(agent, taskId) : readTask(agent, taskId);
      return result ? [200, result] : [404, { error: 'task_not_found' }];
    }
    case 'runtime':
      return [200, readRuntime(agent, { env })];
    case 'channels': {
      if (!sub) return [200, await readChannels(agent, { fetchImpl })];
      if (sub === 'lark') return [200, await lark.read(agent)];
      const chat = url.searchParams.get('chat');
      if (chat !== null && !CHAT_ID.test(chat)) return [400, { error: 'invalid_query' }];
      const image = await lark.avatar(agent, chat, fetchImpl);
      return image ? [200, image] : [404, { error: 'not_found' }];
    }
    case 'chats': {
      const chat = url.searchParams.get('chat');
      if (chat === null) return [200, readChats(agent)];
      const before = url.searchParams.get('before');
      if (!validChatId(chat) || (before !== null && !/^[1-9]\d{0,15}$/.test(before))) return [400, { error: 'invalid_query' }];
      const result = readChat(agent, chat, { before: before === null ? null : Number(before) });
      return result ? [200, result] : [404, { error: 'chat_not_found' }];
    }
    case 'openviking': {
      const query = url.searchParams.get('q');
      if (query === null) return [200, await readOpenViking(agent, { fetchImpl })];
      if (!query.trim() || query.length > 500) return [400, { error: 'invalid_query' }];
      return [200, await searchOpenViking(agent, query, { fetchImpl })];
    }
    case 'timers':
      return [200, await readTimers(agent, { fetchImpl })];
    case 'activity': {
      const params = {};
      for (const key of ['before', 'after', 'seq']) {
        const value = url.searchParams.get(key);
        if (value === null) continue;
        if (!/^[1-9]\d{0,15}$/.test(value)) return [400, { error: 'invalid_query' }];
        params[key] = Number(value);
      }
      if (Object.keys(params).length > 1) return [400, { error: 'invalid_query' }];
      return [200, readActivity(agent, params)];
    }
    default:
      return [404, { error: 'not_found' }];
  }
}

export async function createConsoleServer({
  port = Number(process.env.OV_SUPERAGENT_CONSOLE_PORT || DEFAULT_CONSOLE_PORT),
  host = '127.0.0.1',
  env = process.env,
  fetchImpl = globalThis.fetch,
  publicDir = PUBLIC_DIR,
  logger = null,
  larkReader = null,
} = {}) {
  const lark = larkReader ?? createLarkReader({ env });
  let boundPort = port;
  const server = http.createServer(async (request, response) => {
    try {
      if (!sameOrigin(request, boundPort)) return sendJson(response, 403, { error: 'forbidden' });
      if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { error: 'method_not_allowed' });
      if (!request.url || Buffer.byteLength(request.url) > MAX_TARGET_BYTES || !request.url.startsWith('/') || request.url.startsWith('//')) {
        return sendJson(response, 400, { error: 'invalid_request_target' });
      }
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/ready') return sendJson(response, 200, { status: 'ready' });
      if (url.pathname.startsWith('/api/')) {
        try {
          const [status, body] = await handleApi(url, { env, fetchImpl, lark });
          if (Buffer.isBuffer(body?.body)) return send(response, status, body.type, body.body);
          return sendJson(response, status, body);
        } catch (error) {
          if (error instanceof InstanceUnavailable) return sendJson(response, 503, { error: error.code });
          logger?.error?.('console_request_failed', { path: url.pathname, error: String(error?.message ?? error) });
          return sendJson(response, 500, { error: 'internal_error' });
        }
      }
      const brand = BRAND.exec(url.pathname);
      const file = brand ? [path.join('brand', `${brand[1]}.svg`), 'image/svg+xml'] : STATIC[url.pathname];
      if (!file) return sendJson(response, 404, { error: 'not_found' });
      let body;
      try { body = await fs.promises.readFile(path.join(publicDir, file[0])); } catch {
        return sendJson(response, 404, { error: 'not_found' });
      }
      return send(response, 200, file[1], body);
    } catch (error) {
      logger?.error?.('console_request_failed', { error: String(error?.message ?? error) });
      if (!response.headersSent) sendJson(response, 500, { error: 'internal_error' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = server.address().port;
  return {
    server,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
