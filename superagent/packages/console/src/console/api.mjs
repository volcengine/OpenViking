// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's HTTP API: read routes are in one table. They are GET and
// read-only except the explicit DSH configuration endpoint. A route answers JSON; an error is `{ error: <code> }` with 400
// (a bad query), 404 (no such route, instance, task or chat) or 503 (the
// instance's database is not there). console/client.js is the client for it.

import { readDshSettings, saveDshSettings } from './dsh.mjs';
import { readActivity } from './activity.mjs';
import { readChat, readChats } from './chats.mjs';
import { readConversation } from './conversation.mjs';
import { InstanceUnavailable, listInstances, publicInstance } from './instance.mjs';
import { createLarkReader } from './lark.mjs';
import { readOpenViking, searchOpenViking } from './openviking.mjs';
import { readChannels, readRuntime, readStatus } from './status.mjs';
import { readTask, readTaskSession, readTasks } from './tasks.mjs';
import { readTimers } from './timers.mjs';

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function found(value, code = 'not_found') {
  if (value == null) throw new ApiError(404, code);
  return value;
}

// A positive integer query parameter (an id or a millisecond time), or null.
function int(query, name) {
  const value = query.get(name);
  if (value === null) return null;
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new ApiError(400, 'invalid_query');
  return Number(value);
}

const PARAMS = {
  ':task': '(t\\d{1,6})',
  ':chat': '([A-Za-z0-9_:.@-]{1,160})',
};

// Paths are under /api/instances/:id. A handler gets
// { agent, params, query, env, fetchImpl, lark } and returns the JSON body, or
// { type, body } for an image.
const ROUTES = [
  ['status', ({ agent, fetchImpl }) => readStatus(agent, { fetchImpl })],
  ['runtime', ({ agent, env }) => readRuntime(agent, { env })],
  ['conversation', ({ agent, query }) => readConversation(agent, { before: int(query, 'before') })],
  // At most one of: before (older page), after (newer rows), seq (one message's turn).
  ['activity', ({ agent, query }) => {
    const page = { before: int(query, 'before'), after: int(query, 'after'), seq: int(query, 'seq') };
    if (Object.values(page).filter((value) => value !== null).length > 1) throw new ApiError(400, 'invalid_query');
    return readActivity(agent, page);
  }],
  ['tasks', ({ agent }) => readTasks(agent)],
  ['tasks/:task', ({ agent, params }) => found(readTask(agent, params[0]), 'task_not_found')],
  ['tasks/:task/session', ({ agent, params }) => found(readTaskSession(agent, params[0]), 'task_not_found')],
  ['channels', ({ agent, fetchImpl }) => readChannels(agent, { fetchImpl })],
  ['channels/lark', ({ agent, lark }) => lark.read(agent)],
  // The bot's avatar, or with ?chat= that group's.
  ['channels/lark/avatar', async ({ agent, query, lark, fetchImpl }) => found(await lark.avatar(agent, query.get('chat'), fetchImpl))],
  ['chats', ({ agent }) => readChats(agent)],
  ['chats/:chat', ({ agent, params, query }) => found(readChat(agent, params[0], { before: int(query, 'before') }), 'chat_not_found')],
  ['openviking', ({ agent, fetchImpl }) => readOpenViking(agent, { fetchImpl })],
  ['openviking/search', ({ agent, query, fetchImpl }) => {
    const text = query.get('q')?.trim();
    if (!text || text.length > 500) throw new ApiError(400, 'invalid_query');
    return searchOpenViking(agent, text, { fetchImpl });
  }],
  ['timers', ({ agent, fetchImpl }) => readTimers(agent, { fetchImpl })],
].map(([route, handler]) => [
  new RegExp(`^/api/instances/([a-z][a-z0-9-]{0,31})/${route.replace(/:[a-z]+/g, (param) => PARAMS[param])}$`),
  handler,
]);

// handle(url) answers { status, body } for JSON and { status, type, body } for
// an image. It needs no HTTP server: a frontend rendered on the server can
// call it in-process.
export function createConsoleApi({ env = process.env, fetchImpl = globalThis.fetch, lark = createLarkReader({ env }) } = {}) {
  async function route(url) {
    if (url.pathname === '/api/instances') return { instances: listInstances(env).map(publicInstance) };
    for (const [pattern, handler] of ROUTES) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      const agent = found(listInstances(env).find((item) => item.id === match[1]), 'instance_not_found');
      return handler({ agent, params: match.slice(2), query: url.searchParams, env, fetchImpl, lark });
    }
    throw new ApiError(404, 'not_found');
  }

  return {
    async handle(url, { method = 'GET', body: input } = {}) {
      try {
        const match = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/dsh$/.exec(url.pathname);
        if (method === 'POST' && !match) throw new ApiError(405, 'method_not_allowed');
        const body = match ? (method === 'POST' ? await saveDshSettings(match[1], input, { env }) : readDshSettings(match[1], env)) : await route(url);
        return Buffer.isBuffer(body.body) ? { status: 200, ...body } : { status: 200, body };
      } catch (error) {
        if (error.status && error.code) return { status: error.status, body: { error: error.code } };
        if (error instanceof ApiError) return { status: error.status, body: { error: error.code } };
        if (error instanceof InstanceUnavailable) return { status: 503, body: { error: error.code } };
        throw error;
      }
    },
  };
}
