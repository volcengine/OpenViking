// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's HTTP API: every route, in one table. What it reads is GET and
// read-only. What it changes is POST and needs the console to have an API
// key: /api/setup (setup.mjs), starting, stopping, restarting and upgrading an
// instance (service.mjs), and an instance's DSH configuration (dsh.mjs). A
// route answers JSON; an error is `{ error: <code> }` with 400 (a bad query or
// body), 403 (a change without an API key), 404 (no such route, instance, task,
// chat or setup), 409 (an answer to a question that is no longer open, a job
// while another runs, or a manifest that changed meanwhile) or 503 (the
// instance's database is not there, or the console cannot run jobs now).
// console/client.js is the client for it.

import { channelRevision, createChannelFlows, FlowError } from './channel-flow.mjs';
import { createInstanceCreator } from './instance-create.mjs';
import { readDshSettings, saveDshSettings } from './dsh.mjs';
import { qualityReader } from './quality.mjs';
import { requestRange } from '../../console/quality-range.js';
import { historyRoute, historyService } from './history-service.mjs';
import { readActivity } from './activity.mjs';
import { readChat, readChats } from './chats.mjs';
import { readConversation } from './conversation.mjs';
import { createArchiveReader, InstanceUnavailable, listInstances, publicInstance } from './instance.mjs';
import { createLarkReader } from './lark.mjs';
import { SERVICE_ACTIONS, ServiceError, createService, installedWorkerSkills, workerProfileSettings } from './service.mjs';
import { createSetupSessions } from './setup.mjs';
import { listMemoryArchive, readMemoryArchive, readMemorySoul, readOpenViking, readOpenVikingConnection, readInputMemoryDetail } from './openviking.mjs';
import { callGovernance, callWorker, callRouter, stopTask } from './router.mjs';
import { readReviewCase, readReviewFlow, readReviewInbox } from './review-cases.mjs';
import { probeRuntimeAvailability } from '../../../daemon/src/runtime-availability.mjs';
import { supportsBatchLookup } from '../../../daemon/src/platform/index.mjs';
import { readChannels, readRuntime, readStatus } from './status.mjs';
import { refreshRuntimePath } from '../../../daemon/src/runtime-env.mjs';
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

const CHAT_ID = /^[A-Za-z0-9_:.@+-]{1,160}$/;
const PARAMS = {
  ':task': '(t\\d{1,6})',
  ':chat': '([^/]{1,480})',
  ':archive': '(mail|meetings)',
};

// Paths are under /api/instances/:id. A handler gets
// { agent, params, query, env, fetchImpl, lark } and returns the JSON body, or
// { type, body } for an image.
const ROUTES = [
  ['quality', async ({ agent, query, quality }) => {
    const range = requestRange(query);
    if (!range) throw new ApiError(400, 'invalid_query');
    return quality(agent, range);
  }],
  ['status', ({ agent, fetchImpl }) => readStatus(agent, { fetchImpl })],
  ['runtime', ({ agent, query, runtime }) => runtime(agent, query)],
  ['conversation', ({ agent, query }) => readConversation(agent, { before: int(query, 'before') })],
  // At most one of: before (older page), after (newer rows), seq (one message's turn).
  ['activity', ({ agent, query }) => {
    const page = { before: int(query, 'before'), after: int(query, 'after'), seq: int(query, 'seq') };
    if (Object.values(page).filter((value) => value !== null).length > 1) throw new ApiError(400, 'invalid_query');
    const input = int(query, 'input');
    if (input != null && (page.before != null || page.after != null)) throw new ApiError(400, 'invalid_query');
    return readActivity(agent, { ...page, input });
  }],
  ['tasks', ({ agent, writable }) => ({ ...readTasks(agent), writable })],
  ['tasks/:task', ({ agent, params, writable }) => ({ ...found(readTask(agent, params[0]), 'task_not_found'), writable })],
  ['tasks/:task/session', ({ agent, params, env, query }) => {
    const before = query.get('before');
    const page = found(readTaskSession(agent, params[0], { env: agent.sessionEnv ?? env, before }), 'task_not_found');
    if (before != null && page.state !== 'ok') throw new ApiError(409, 'session_changed');
    return page;
  }],
  ['review-inbox', ({ agent, query }) => {
    const { connector, chat, thread } = Object.fromEntries(query);
    if ((chat != null && connector == null) || (thread != null && chat == null)
      || [connector, chat, thread].some((value) => value != null && (!value || value.length > 240))) {
      throw new ApiError(400, 'invalid_query');
    }
    return readReviewInbox(agent, { connector, chat, thread, before: int(query, 'before') });
  }],
  ['review-flow', ({ agent, query }) => {
    const { connector, chat, thread, cursor, scope = 'all' } = Object.fromEntries(query);
    if (!connector || !chat || !['all', 'main', 'thread'].includes(scope)
      || (scope === 'thread') !== Boolean(thread) || [connector, chat, thread].some((value) => value?.length > 240)
      || (cursor != null && !/^[1-9]\d{0,15}:[01]:[1-9]\d{0,15}$/.test(cursor))) {
      throw new ApiError(400, 'invalid_query');
    }
    return readReviewFlow(agent, { connector, chat, thread, main: scope === 'main', cursor: cursor?.split(':').map(Number) });
  }],
  ['review-case', ({ agent, query }) => {
    const task = query.get('task');
    const seq = int(query, 'seq');
    const round = int(query, 'round');
    const offset = int(query, 'offset') ?? 0;
    const phase = query.get('phase') ?? 'before';
    if ((seq === null) === (task === null) || (task !== null && !/^t\d{1,6}$/.test(task))
      || (round !== null && task === null)
      || !['before', 'after'].includes(phase)) throw new ApiError(400, 'invalid_query');
    return found(readReviewCase(agent, { seq, task, round, offset, phase }), 'review_case_not_found');
  }],
  ['channels', async ({ agent, fetchImpl, writable }) => ({
    ...await readChannels(agent, { fetchImpl }), writable, revision: channelRevision(agent),
  })],
  ['channels/lark', ({ agent, lark }) => lark.read(agent)],
  // The bot's avatar, or with ?chat= that group's.
  ['channels/lark/avatar', async ({ agent, query, lark, fetchImpl }) => {
    const image = found(await lark.avatar(agent, query.get('chat'), fetchImpl));
    return {
      ...image,
      headers: { 'cache-control': 'private, max-age=300', vary: 'authorization' },
    };
  }],
  ['chats', ({ agent }) => readChats(agent)],
  ['chats/:chat', ({ agent, params, query }) => {
    let chatId;
    try { chatId = decodeURIComponent(params[0]); } catch { throw new ApiError(404, 'not_found'); }
    if (!CHAT_ID.test(chatId)) throw new ApiError(404, 'not_found');
    return found(readChat(agent, chatId, { before: int(query, 'before') }), 'chat_not_found');
  }],
  ['openviking', ({ agent, query, env, fetchImpl }) => query.get('view') === 'connection'
    ? readOpenVikingConnection(agent, fetchImpl)
    : readOpenViking(agent, { env, fetchImpl })],
  ['openviking/input-memory', ({ agent, query }) => {
    const id = int(query, 'activity');
    if (id === null) throw new ApiError(400, 'invalid_query');
    return found(readInputMemoryDetail(agent, id));
  }],
  ['openviking/soul', ({ agent, fetchImpl }) => readMemorySoul(agent, fetchImpl)],
  ['openviking/archives/:archive', ({ agent, params, query, fetchImpl }) => {
    const id = query.get('id');
    if (id === null) return listMemoryArchive(agent, params[0], fetchImpl);
    return readMemoryArchive(agent, params[0], id, fetchImpl).then((item) => found(item));
  }],
  ['timers', ({ agent, fetchImpl }) => readTimers(agent, { fetchImpl })],
  // The instance as a process: pm2's state, versions, and the job that last touched it.
  ['service', ({ agent, service, writable }) => service.read(agent, { writable })],
  // One of its two log files: ?stream=out|err, and ?after=<next> for what was written since.
  ['logs', ({ agent, query, service }) => {
    const stream = query.get('stream') ?? 'out';
    if (stream !== 'out' && stream !== 'err') throw new ApiError(400, 'invalid_query');
    const after = int(query, 'after');
    const before = int(query, 'before');
    if (after !== null && before !== null) throw new ApiError(400, 'invalid_query');
    return service.logs(agent, { stream, after, before });
  }],
].map(([route, handler]) => [
  new RegExp(`^/api/instances/([a-z][a-z0-9-]{0,31})/${route.replace(/:[a-z]+/g, (param) => PARAMS[param])}$`),
  handler,
]);

// POST /api/instances/:id/service/start|stop|restart|upgrade starts the job and
// answers { job }; upgrade with { all: true } upgrades every instance.
const WORKER = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/worker(?:\/(skills|models))?$/;
const GOVERNANCE = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/governance$/;
const PROFILES = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/worker-profiles$/;
const ROUTER = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/router(?:\/(scheduler))?$/;
const TASK_STOP = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/tasks\/(t\d{1,6})\/stop$/;
const SERVICE_ACTION = new RegExp(`^/api/instances/([a-z][a-z0-9-]{0,31})/service/(${SERVICE_ACTIONS.join('|')})$`);
const CHANNEL_WRITE = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/channels(?:\/(catalog|flows|name)(?:\/([0-9a-f]{16})(?:\/(input|cancel))?)?)?$/;
const NEW_INSTANCE = /^\/api\/setup\/new-instance\/(preflight|check-ov|check-dsh|flows)(?:\/([0-9a-f]{16})(?:\/(input|cancel))?)?$/;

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

async function newInstanceRoute(url, { method, body, instanceCreator, writable }) {
  const match = NEW_INSTANCE.exec(url.pathname);
  if (!match) throw new ApiError(404, 'not_found');
  const [, section, flowId, action] = match;
  if (section === 'preflight' && !flowId && method === 'GET') {
    if (!writable) return { writable: false };
    return instanceCreator.preflight({ writable, refresh: url.searchParams.get('refresh') === '1' });
  }
  if (!writable) throw new ApiError(403, 'api_key_required');
  if (section === 'check-ov' && !flowId && method === 'POST') return instanceCreator.checkOv(body);
  if (section === 'check-dsh' && !flowId && method === 'POST') return instanceCreator.checkDsh(body);
  if (section === 'flows') {
    if (!flowId && method === 'POST') return instanceCreator.startCreateFlow(body);
    if (flowId && !action && method === 'GET') {
      return found(instanceCreator.readFlow(flowId, { version: int(url.searchParams, 'version') }), 'flow_not_found');
    }
    if (flowId && action === 'input' && method === 'POST') {
      return found(instanceCreator.submitFlowInput(flowId, body), 'flow_not_found');
    }
    if (flowId && action === 'cancel' && method === 'POST') {
      return found(instanceCreator.cancelFlow(flowId), 'flow_not_found');
    }
  }
  throw new ApiError(404, 'not_found');
}

async function setupRoute(url, { method, body, setup, writable, channelFlows, instanceCreator }) {
  if (url.pathname.startsWith('/api/setup/new-instance/')) {
    return newInstanceRoute(url, { method, body, instanceCreator, writable });
  }
  if (url.pathname === '/api/setup' && method === 'GET') return { writable, session: writable ? setup.latest() : null };
  if (!writable) throw new ApiError(403, 'api_key_required');
  if (url.pathname === '/api/setup/sessions' && method === 'POST') {
    if (channelFlows?.isBusy?.()) throw new ApiError(409, 'busy');
    const language = body?.language;
    if (language !== undefined && language !== 'en' && language !== 'zh') throw new ApiError(400, 'invalid_language');
    const target = body?.target ?? null;
    if (target && (Object.keys(target).length !== 1 || typeof (target.change ?? target.remove) !== 'string')) throw new ApiError(400, 'invalid_target');
    return setup.start(language, target);
  }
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

// `writable`: whether the web setup wizard may run; it requires an API key.
// DSH settings retain the server's local-origin/Bearer protection.
export function createConsoleApi({
  archiveWindow = null, archive = null, qualityAnalysis = null,
  env = process.env, fetchImpl = globalThis.fetch, lark = createLarkReader({ env }),
  writable = false, setup = createSetupSessions({ env }), jobs = null, service = createService({ env, jobs }),
  channelFlows = createChannelFlows({ env, fetchImpl, jobs, setup }),
  instanceCreator = createInstanceCreator({ env, fetchImpl, jobs, channelFlows }),
} = {}) {
  // Return settings immediately when the client can fill in the flags later.
  // Share overlapping checks only. A new request always sees a fresh PATH scan.
  const pending = new Map();
  async function runtime(agent, query) {
    const flagsOnly = query.get('flags') === '1';
    if (!supportsBatchLookup && !flagsOnly) return readRuntime(agent, { env });
    if (!flagsOnly && query.get('defer') === '1') {
      const view = readRuntime(agent, { env, availability: {} });
      for (const item of view.runtimes) item.available = null;
      return { ...view, availabilityPending: true };
    }
    const key = JSON.stringify([agent.id, agent.runtimeConfig, env.PATH ?? env.Path, env.PATHEXT]);
    if (!pending.has(key)) {
      const check = refreshRuntimePath({ force: true })
        .then(() => probeRuntimeAvailability(agent.runtimeConfig, { env }));
      pending.set(key, check.finally(() => pending.delete(key)));
    }
    const availability = await pending.get(key);
    // A deferred view already owns its settings. Only send the fresh flags
    // and never read the instance database a second time to populate them.
    if (flagsOnly) {
      return { runtimes: Object.entries(availability).map(([id, item]) => ({ id, available: Boolean(item?.available) })) };
    }
    return readRuntime(agent, { env, availability });
  }

  const quality = qualityReader(archiveWindow);
  const history = qualityAnalysis && historyService({...qualityAnalysis,archive:archiveWindow});
  const archived = archive && listInstances(env, archive.manifest);
  const archiveReader = archive?.db && createArchiveReader(archive.db);
  const instances = () => archived ?? listInstances(env);
  const instance = id => found(instances().find(item => item.id === id), 'instance_not_found');
  async function route(url, { method, body }) {
    const task = historyRoute.exec(url.pathname);
    if (task) {
      if (!history || method !== 'POST') throw new ApiError(404,'not_found');
      const agent = instance(task[1]);
      return history.handle(agent,body);
    }
    if (url.pathname === '/api/setup' || url.pathname.startsWith('/api/setup/')) {
      return setupRoute(url, { method, body, setup, writable, channelFlows, instanceCreator });
    }
    const chMatch = CHANNEL_WRITE.exec(url.pathname);
    if (chMatch && (chMatch[2] || method === 'POST')) {
      const [, instanceId, section, flowId, action] = chMatch;
      const agent = instance(instanceId);
      if (section === 'catalog' && !flowId && method === 'GET') {
        return channelFlows.readCatalog(agent, { writable });
      }
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (section === 'name' && !flowId && method === 'POST') return channelFlows.renameChannel(agent, body);
      if (!section && method === 'POST') return channelFlows.addSyncChannel(agent, body);
      if (section === 'flows') {
        if (!flowId && method === 'POST') return channelFlows.startAddChannelFlow(agent, body);
        if (flowId && !action && method === 'GET') {
          return found(channelFlows.readFlow(flowId, { mode: 'add-channel', instanceId, version: int(url.searchParams, 'version') }), 'flow_not_found');
        }
        if (flowId && action === 'input' && method === 'POST') {
          return found(channelFlows.submitFlowInput(flowId, body, { mode: 'add-channel', instanceId }), 'flow_not_found');
        }
        if (flowId && action === 'cancel' && method === 'POST') {
          return found(channelFlows.cancelFlow(flowId, { mode: 'add-channel', instanceId }), 'flow_not_found');
        }
      }
      throw new ApiError(404, 'not_found');
    }
    const governanceId = GOVERNANCE.exec(url.pathname)?.[1];
    if (governanceId) {
      if (!writable) throw new ApiError(403, 'api_key_required');
      const agent = found(listInstances(env).find(item => item.id === governanceId), 'instance_not_found');
      if (method === 'GET') return callGovernance(agent, fetchImpl, undefined, url.searchParams.get('view') === 'status');
      if (method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
      if (jobs?.busy?.()) throw new ApiError(409, 'busy');
      return callGovernance(agent, fetchImpl, body);
    }
    const [, workerId, resource] = WORKER.exec(url.pathname) ?? [];
    if (workerId) {
      const agent = instance(workerId);
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (method === 'GET' && resource === 'skills') return { skills: installedWorkerSkills() };
      if (method === 'GET' && resource === 'models') return callWorker(agent, fetchImpl, { action: 'models', runtime: url.searchParams.get('runtime') });
      if (resource) throw new ApiError(404, 'not_found');
      if (method === 'GET') return callWorker(agent, fetchImpl);
      if (method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
      if (jobs?.busy?.()) throw new ApiError(409, 'busy');
      return callWorker(agent, fetchImpl, { ...body, action: 'defaults' });
    }
    const profileId = PROFILES.exec(url.pathname)?.[1];
    if (profileId) {
      const agent = instance(profileId);
      if (method === 'GET') return workerProfileSettings(agent, writable);
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (method !== 'POST' || !Array.isArray(body?.profiles)) throw new ApiError(400, 'invalid_body');
      if (jobs?.busy?.()) throw new ApiError(409, 'busy');
      return callWorker(agent, fetchImpl, { action: 'profiles', profiles: body.profiles, expected: body.expected });
    }
    const [, routerId, scheduler] = ROUTER.exec(url.pathname) ?? [];
    if (routerId) {
      const agent = instance(routerId);
      if (method === 'GET' && !scheduler) {
        const settings = url.searchParams.get('settings') === '1';
        const live = writable ? await callRouter(agent, fetchImpl, undefined, { settings }).catch(() => null) : null;
        return { writable, restartAvailable: Boolean(jobs), configuredScheduler: agent.scheduler, live };
      }
      if (method !== 'POST') throw new ApiError(404, 'not_found');
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
      if (scheduler) return service.changeScheduler(agent, body);
      if (jobs?.busy?.()) throw new ApiError(409, 'busy');
      return callRouter(agent, fetchImpl, body);
    }
    const [, taskTarget, taskId] = (method === 'POST' && TASK_STOP.exec(url.pathname)) || [];
    if (taskId) {
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
      const agent = instance(taskTarget);
      return stopTask(agent, fetchImpl, taskId, body);
    }
    const [, target, action] = (method === 'POST' && SERVICE_ACTION.exec(url.pathname)) || [];
    if (action) {
      if (!writable) throw new ApiError(403, 'api_key_required');
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_body');
      const agent = instance(target);
      return service.act(agent, action, { all: body.all === true });
    }
    const dsh = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/dsh$/.exec(url.pathname);
    if (dsh) return method === 'POST' ? saveDshSettings(dsh[1], body, { env }) : readDshSettings(dsh[1], env, archive?.manifest);
    if (method !== 'GET') throw new ApiError(404, 'not_found');
    if (url.pathname === '/api/instances') return { instances: instances().map(publicInstance) };
    for (const [pattern, handler] of ROUTES) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      const selected = instance(match[1]);
      const agent = archiveReader ? { ...selected, archiveReader } : selected;
      return handler({ agent, quality, runtime, params: match.slice(2), query: url.searchParams, env, fetchImpl, lark, service, writable });
    }
    throw new ApiError(404, 'not_found');
  }

  return {
    close: () => history?.close(),
    async handle(url, { method = 'GET', body: sent = null } = {}) {
      try {
        const body = await route(url, { method, body: sent });
        return Buffer.isBuffer(body.body) ? { status: 200, ...body } : { status: 200, body };
      } catch (error) {
        if (error instanceof FlowError) {
          return { status: error.status, body: { error: error.code, ...(error.details ?? {}) } };
        }
        if (error instanceof ApiError || error instanceof ServiceError) return { status: error.status, body: { error: error.code } };
        if (error instanceof InstanceUnavailable) return { status: 503, body: { error: error.code } };
        // The DSH settings writer throws plain errors that carry the same pair.
        if (error.status && error.code) return { status: error.status, body: { error: error.code } };
        throw error;
      }
    },
  };
}
