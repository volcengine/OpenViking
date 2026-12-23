// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { executeCommand } from './commands.mjs';
import { redactSensitive, safeError } from './logger.mjs';
import { getRuntimeDefinition, modelIdPattern, resolveRouterModel, RUNTIME_IDS, supportedModelEfforts } from './runtime-catalog.mjs';
import { parseUniqueJson } from './unique-json.mjs';

export const CONSOLE_ROUTER_PATH = '/api/console/router';
export const CONSOLE_TASK_STOP = /^\/api\/console\/tasks\/(t\d{1,6})\/stop$/;
export const CONSOLE_OV_WATCHES = '/api/console/ov/watches';
export const CONSOLE_OV_WATCH_ITEM = /^\/api\/console\/ov\/watches\/([^/]+)$/;
export const CONSOLE_OV_WATCH_TRIGGER = /^\/api\/console\/ov\/watches\/([^/]+)\/trigger$/;
export const CONSOLE_OV_TASKS = '/api/console/ov/tasks';
export const CONSOLE_OV_TASK_CANCEL = /^\/api\/console\/ov\/tasks\/([^/]+)\/cancel$/;
export const CONSOLE_ROUTER_HEADER = 'x-superagent-router-token';
export const CONSOLE_ROUTER_TOKEN = 'console-router.token';
const COMMANDS = new Set(['runtime', 'model', 'effort']);

export function isConsoleRouterPath(pathname) {
  return pathname === CONSOLE_ROUTER_PATH
    || CONSOLE_TASK_STOP.test(pathname)
    || pathname === CONSOLE_OV_WATCHES
    || CONSOLE_OV_WATCH_ITEM.test(pathname)
    || CONSOLE_OV_WATCH_TRIGGER.test(pathname)
    || pathname === CONSOLE_OV_TASKS
    || CONSOLE_OV_TASK_CANCEL.test(pathname);
}

async function readRequest(request) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) return null;
    chunks.push(chunk);
  }
  try { return parseUniqueJson(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

function decodeRouteParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid percent-encoded path parameter'), { code: 'invalid_input' });
  }
}

export function createConsoleRouter({ config, runtime, available, ready, record, logger, tasks = null, ovTools = null }) {
  const token = randomBytes(32);
  const generation = randomUUID();
  const file = path.join(config.dataDir, CONSOLE_ROUTER_TOKEN);
  const temporary = `${file}.${generation}.tmp`;
  try {
    fs.writeFileSync(temporary, token.toString('hex'), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  function settings(snapshot) {
    const { runtime: id, effort, revision } = snapshot;
    const { model, resolvedModel, defaultEffort } = resolveRouterModel(snapshot);
    const pattern = modelIdPattern(id);
    const local = available();
    return {
      runtime: id, model, resolvedModel, effort, defaultEffort, revision, generation, scheduler: config.scheduler,
      runtimes: RUNTIME_IDS.filter((key) => key === id || local[key]?.available),
      models: [...new Set(snapshot.models.flatMap((entry) => [entry.id, entry.resolvedModel]).filter((item) => item && pattern.test(item)))],
      efforts: supportedModelEfforts(snapshot),
    };
  }

  return async function handle(request, url = null) {
    const header = request.headers[CONSOLE_ROUTER_HEADER];
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)
      || typeof header !== 'string' || !/^[0-9a-f]{64}$/.test(header)
      || !timingSafeEqual(token, Buffer.from(header, 'hex'))) {
      return { status: 403, body: { error: 'forbidden' } };
    }
    if (!ready()) return { status: 503, body: { error: 'router_unavailable' } };
    const pathname = url?.pathname ?? CONSOLE_ROUTER_PATH;
    // OpenViking Watch & Background Task management routes
    if (pathname === CONSOLE_OV_WATCHES || CONSOLE_OV_WATCH_ITEM.test(pathname) || CONSOLE_OV_WATCH_TRIGGER.test(pathname)
      || pathname === CONSOLE_OV_TASKS || CONSOLE_OV_TASK_CANCEL.test(pathname)) {
      const ov = typeof ovTools === 'function' ? ovTools() : ovTools;
      if (!ov) return { status: 409, body: { error: 'openviking_disabled' } };
      try {
        if (pathname === CONSOLE_OV_WATCHES) {
          if (request.method !== 'GET') return { status: 405, body: { error: 'method_not_allowed' } };
          const activeOnly = url?.searchParams?.get('active_only') === 'true';
          const res = await ov.listWatches({ active_only: activeOnly });
          return { status: 200, body: { ok: true, ...res.data } };
        }
        const triggerId = CONSOLE_OV_WATCH_TRIGGER.exec(pathname)?.[1];
        if (triggerId) {
          if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
          const decoded = decodeRouteParam(triggerId);
          const res = await ov.triggerWatch({ task_id: decoded });
          record?.(`ov watch trigger ${decoded}`, true);
          return { status: 200, body: { ok: true, watch: res.data } };
        }
        const watchId = CONSOLE_OV_WATCH_ITEM.exec(pathname)?.[1];
        if (watchId) {
          const decoded = decodeRouteParam(watchId);
          if (request.method === 'PATCH') {
            const body = await readRequest(request);
            if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'invalid_body' } };
            const res = await ov.updateWatch({
              task_id: decoded,
              ...(body.watch_interval !== undefined ? { watch_interval: body.watch_interval } : {}),
              ...(body.is_active !== undefined ? { is_active: body.is_active } : {}),
            });
            record?.(`ov watch update ${decoded}`, true);
            return { status: 200, body: { ok: true, watch: res.data } };
          }
          if (request.method === 'DELETE') {
            const res = await ov.deleteWatch({ task_id: decoded });
            record?.(`ov watch delete ${decoded}`, true);
            return { status: 200, body: { ok: true, ...res.data } };
          }
          return { status: 405, body: { error: 'method_not_allowed' } };
        }
        if (pathname === CONSOLE_OV_TASKS) {
          if (request.method !== 'GET') return { status: 405, body: { error: 'method_not_allowed' } };
          const statusFilter = url?.searchParams?.get('status') || undefined;
          const taskType = url?.searchParams?.get('task_type') || undefined;
          const limit = Number(url?.searchParams?.get('limit') || 20);
          const res = await ov.listTasks({ status: statusFilter, task_type: taskType, limit });
          return { status: 200, body: { ok: true, ...res.data } };
        }
        const cancelId = CONSOLE_OV_TASK_CANCEL.exec(pathname)?.[1];
        if (cancelId) {
          if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
          const decoded = decodeRouteParam(cancelId);
          const res = await ov.cancelTask({ task_id: decoded });
          record?.(`ov tasks cancel ${decoded}`, true);
          return { status: 200, body: { ok: true, ...res.data } };
        }
      } catch (error) {
        logger?.warn?.('console_ov_control_failed', { pathname, error: safeError(error) });
        const status = error?.code === 'invalid_input' || error instanceof URIError ? 400
          : error?.code === 'openviking_not_found' ? 404
          : error?.code === 'openviking_conflict' ? 409
          : 502;
        return { status, body: { ok: false, error: error instanceof URIError ? 'invalid_input' : (error?.code || 'openviking_failed'), message: safeError(error) } };
      }
    }
    const stopTaskId = CONSOLE_TASK_STOP.exec(pathname)?.[1] ?? null;
    if (stopTaskId) {
      if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
      if (!tasks) return { status: 409, body: { error: 'tasks_disabled' } };
      const body = await readRequest(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { status: 400, body: { error: 'invalid_body' } };
      }
      const rawReason = body.reason ?? '';
      if (typeof rawReason !== 'string' || rawReason.length > 200 || /[\r\n\u0000]/.test(rawReason)) {
        return { status: 400, body: { error: 'invalid_body' } };
      }
      const task = tasks.get(stopTaskId);
      if (!task) return { status: 404, body: { error: 'task_not_found' } };
      if (!tasks.isLive(task)) return { status: 409, body: { error: 'task_already_ended', status: task.status } };
      const reason = rawReason.trim();
      const stopped = tasks.stop(stopTaskId, reason ? `console: ${reason}` : 'console');
      record?.(`tasks stop ${stopTaskId}`, true);
      return { status: 200, body: { ok: true, id: stopped.id, status: stopped.status, endedAt: stopped.ended_at_ms } };
    }
    if (request.method === 'GET') {
      return { status: 200, body: settings(await runtime.snapshot({ catalog: 'refresh' }).catch(() => runtime.snapshot({ catalog: 'cached' }))) };
    }
    if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
    const body = await readRequest(request);
    if (!body || !COMMANDS.has(body.command) || typeof body.value !== 'string' || body.value.length > 400
      || !body.value.trim() || /[\r\n\u0000]/.test(body.value) || !Number.isSafeInteger(body.revision)) {
      return { status: 400, body: { error: 'invalid_body' } };
    }
    const current = await runtime.snapshot({ catalog: 'cached' });
    if (body.generation !== generation || body.revision !== current.revision) {
      return { status: 409, body: { error: 'router_settings_changed' } };
    }
    if (body.command === 'runtime' && (getRuntimeDefinition(body.value)?.id !== body.value
      || (body.value !== current.runtime && !available()[body.value]?.available))) {
      return { status: 400, body: { error: 'runtime_unavailable' } };
    }
    let outcome;
    try {
      outcome = await executeCommand({ name: body.command, arg: body.value.trim() }, runtime, { expectedRevision: body.revision });
    } catch (error) {
      logger.warn('console_router_command_failed', { command: body.command, error: safeError(error) });
      // The reason goes back too: a runtime that could not start says why.
      const reason = safeError(error).replace(/\s+/g, ' ').trim().slice(0, 300);
      outcome = { ok: false, text: '未能应用设置。请查看运行日志，确认实例状态后重试。', ...(reason ? { details: { reason } } : {}) };
    }
    record(body.command, outcome.ok);
    const latest = await runtime.snapshot({ catalog: 'cached' });
    return { status: 200, body: { ok: outcome.ok, code: outcome.code ?? 'apply_failed', details: outcome.details, message: redactSensitive(outcome.text), settings: settings(latest) } };
  };
}
