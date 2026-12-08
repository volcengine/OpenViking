// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's HTTP API: every route, in one table. What it reads is GET and
// read-only. What it changes is POST and needs the console to have an API
// key: /api/setup (setup.mjs), and the few things it asks a running instance
// to do through that instance's control socket (control.mjs). A route answers
// JSON; an error is `{ error: <code> }` with 400 (a bad query or body), 403 (a
// change without an API key), 404 (no such route, instance, task, chat, draft
// or setup), 409 (an answer to a question that is no longer open, a task that
// has ended or no longer waits, a draft that is no longer pending) or 503 (the
// instance's database is not there, or the instance cannot be asked: it does
// not run). console/client.js is the client for it.

import { readActivity } from './activity.mjs';
import { readChat, readChats } from './chats.mjs';
import { readConversation } from './conversation.mjs';
import { InstanceUnavailable, listInstances, publicInstance } from './instance.mjs';
import { ControlUnavailable, answerTask, settleApproval, stopTask } from './control.mjs';
import { createLarkReader } from './lark.mjs';
import { readPending } from './pending.mjs';
import { createSetupSessions } from './setup.mjs';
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
  // A mail draft: the message id of its card, or its number.
  ':approval': '(om_[A-Za-z0-9_-]{8,80}|[1-9]\\d{0,8})',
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
  // What waits for a person: mail drafts to approve, tasks to answer.
  ['pending', ({ agent }) => readPending(agent)],
].map(compile);

function compile([route, handler]) {
  return [
    new RegExp(`^/api/instances/([a-z][a-z0-9-]{0,31})/${route.replace(/:[a-z]+/g, (param) => PARAMS[param])}$`),
    handler,
  ];
}

function text(body) {
  if (typeof body?.text !== 'string' || !body.text.trim()) throw new ApiError(400, 'invalid_body');
  return body.text;
}

// What the console asks the running instance to do (POST, with an API key).
// The instance carries each out as it does the owner's own command or answer
// in chat, and refuses what no longer applies (409).
const ACTIONS = [
  ['tasks/:task/stop', ({ agent, params, control }) => stopTask(agent, params[0], control)],
  ['tasks/:task/answer', ({ agent, params, body, control }) => answerTask(agent, params[0], text(body), control)],
  // Sends the draft; with `text`, that text in its place.
  ['approvals/:approval/send', ({ agent, params, body, control }) => {
    if (body.text !== undefined && (typeof body.text !== 'string' || !body.text.trim())) throw new ApiError(400, 'invalid_body');
    return settleApproval(agent, params[0], 'send', body.text, control);
  }],
  ['approvals/:approval/cancel', ({ agent, params, control }) => settleApproval(agent, params[0], 'cancel', undefined, control)],
].map(compile);

async function act(handler, context) {
  try {
    return await handler(context);
  } catch (error) {
    if (error instanceof ControlUnavailable) throw new ApiError(503, 'control_unavailable');
    if ([400, 404, 409].includes(error?.status) && typeof error.code === 'string') throw new ApiError(error.status, error.code);
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'control_failed');
  }
}

// handle(url) answers { status, body } for JSON and { status, type, body } for
// an image. It needs no HTTP server: a frontend rendered on the server can
// call it in-process.
// `ovsa setup` from the page: one setup at a time, asked and answered here.
// GET  /api/setup                      { writable, session }: whether setup can run, and the running or last one
// POST /api/setup/sessions             starts a setup, or returns the one that runs
// GET  /api/setup/sessions/:id         its state; with ?version=<n>, `unchanged` while it still is that
// POST /api/setup/sessions/:id/answer  { question, value } | { question, back } | { key } | { back }
// POST /api/setup/sessions/:id/cancel
const SETUP_SESSION = /^\/api\/setup\/sessions\/([0-9a-f]{16})(\/answer|\/cancel)?$/;

async function setupRoute(url, { method, body, setup, writable }) {
  if (url.pathname === '/api/setup' && method === 'GET') return { writable, session: writable ? setup.latest() : null };
  if (!writable) throw new ApiError(403, 'api_key_required');
  if (url.pathname === '/api/setup/sessions' && method === 'POST') return setup.start();
  const [, id, action] = SETUP_SESSION.exec(url.pathname) ?? [];
  if (!id || (method === 'POST') !== Boolean(action)) throw new ApiError(404, 'not_found');
  if (!action) return found(setup.read(id, int(url.searchParams, 'version')), 'setup_not_found');
  if (action === '/cancel') return found(setup.cancel(id), 'setup_not_found');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
  if (!found(setup.answer(id, body), 'setup_not_found')) throw new ApiError(409, 'not_open');
  // Setup goes on from the answer; what it asks next without waiting on anything is in the reply.
  await new Promise((resolve) => { setImmediate(resolve); });
  return setup.read(id);
}

// `writable`: whether this console may change anything, which it may with an
// API key only (server.mjs).
export function createConsoleApi({
  env = process.env, fetchImpl = globalThis.fetch, lark = createLarkReader({ env }),
  writable = false, setup = createSetupSessions({ env }), control = undefined,
} = {}) {
  async function route(url, { method, body }) {
    if (url.pathname === '/api/setup' || url.pathname.startsWith('/api/setup/')) return setupRoute(url, { method, body, setup, writable });
    if (method === 'POST') {
      for (const [pattern, handler] of ACTIONS) {
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        if (!writable) throw new ApiError(403, 'api_key_required');
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
        const agent = found(listInstances(env).find((item) => item.id === match[1]), 'instance_not_found');
        return act(handler, { agent, params: match.slice(2), body, control });
      }
    }
    if (method !== 'GET') throw new ApiError(404, 'not_found');
    // `writable`: whether this console may change anything (it has an API key).
    if (url.pathname === '/api/instances') return { writable, instances: listInstances(env).map(publicInstance) };
    for (const [pattern, handler] of ROUTES) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      const agent = found(listInstances(env).find((item) => item.id === match[1]), 'instance_not_found');
      return handler({ agent, params: match.slice(2), query: url.searchParams, env, fetchImpl, lark });
    }
    throw new ApiError(404, 'not_found');
  }

  return {
    async handle(url, { method = 'GET', body: sent = null } = {}) {
      try {
        const body = await route(url, { method, body: sent });
        return Buffer.isBuffer(body.body) ? { status: 200, ...body } : { status: 200, body };
      } catch (error) {
        if (error instanceof ApiError) return { status: error.status, body: { error: error.code } };
        if (error instanceof InstanceUnavailable) return { status: 503, body: { error: error.code } };
        throw error;
      }
    },
  };
}
