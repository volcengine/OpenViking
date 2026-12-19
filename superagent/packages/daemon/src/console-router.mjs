// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { executeCommand } from './commands.mjs';
import { redactSensitive, safeError } from './logger.mjs';
import { getRuntimeDefinition, modelIdPattern, resolveRouterModel, RUNTIME_IDS, supportedModelEfforts } from './runtime-catalog.mjs';
import { parseUniqueJson } from './unique-json.mjs';
import { MAX_WORKER_SLOTS } from './worker-settings.mjs';

export const CONSOLE_ROUTER_PATH = '/api/console/router';
export const CONSOLE_WORKER_SLOTS_PATH = '/api/console/workers/slots';
export const CONSOLE_TASK_STOP = /^\/api\/console\/tasks\/(t\d{1,6})\/stop$/;
export const CONSOLE_ROUTER_HEADER = 'x-superagent-router-token';
export const CONSOLE_ROUTER_TOKEN = 'console-router.token';
const COMMANDS = new Set(['runtime', 'model', 'effort']);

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

export function createConsoleRouter({ config, runtime, available, ready, record, logger, tasks = null, workers = null }) {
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
    if (pathname === CONSOLE_WORKER_SLOTS_PATH) {
      if (!workers) return { status: 409, body: { error: 'workers_disabled' } };
      const view = () => {
        const defaults = { slots: config.workerSlots, reservedSlots: config.workerReservedSlots };
        const limits = workers.limits(defaults);
        return {
          slots: limits.slots,
          reservedSlots: limits.reservedSlots,
          defaults,
          // Whether an instance-level override is in place, so the console can offer the way back.
          custom: Boolean(workers.read('slots') || workers.read('reserved_slots')),
        };
      };
      if (request.method === 'GET') return { status: 200, body: view() };
      if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
      const body = await readRequest(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { status: 400, body: { error: 'invalid_body' } };
      }
      if (body.default === true) {
        workers.clearSlots();
      } else if (!Number.isInteger(body.slots) || body.slots < 1 || body.slots > MAX_WORKER_SLOTS
        || !Number.isInteger(body.reservedSlots) || body.reservedSlots < 0 || body.reservedSlots > MAX_WORKER_SLOTS) {
        return { status: 400, body: { error: 'invalid_slots' } };
      } else {
        const set = workers.setSlots(body.slots, body.reservedSlots);
        if (!set.ok) return { status: 400, body: { error: 'invalid_slots' } };
      }
      // Queued work may take a slot that just opened; a lower count leaves running turns alone.
      tasks?.pump?.();
      record?.('workers slots', true);
      return { status: 200, body: { ok: true, ...view() } };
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
