// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { consoleWorkers, initialWorker } from './console-workers.mjs';
import { executeCommand } from './commands.mjs';
import { redactSensitive, safeError } from './logger.mjs';
import { getRuntimeDefinition, modelIdPattern, resolveRouterModel, RUNTIME_IDS, supportedModelEfforts } from './runtime-catalog.mjs';
import { parseUniqueJson } from './unique-json.mjs';
import { refreshRuntimePath } from './runtime-env.mjs';

export const CONSOLE_ROUTER_PATH = '/api/console/router';
export const CONSOLE_TASK_STOP = /^\/api\/console\/tasks\/(t\d{1,6})\/stop$/;
export const CONSOLE_ROUTER_HEADER = 'x-superagent-router-token';
export const CONSOLE_ROUTER_TOKEN = 'console-router.token';
export const CONSOLE_WORKER_PATH = '/api/console/worker';
export const CONSOLE_GOVERNANCE_PATH = '/api/console/governance';
const COMMANDS = new Set(['runtime', 'model', 'effort']);

async function readRequest(request, limit = 4096) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try { return parseUniqueJson(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

export function createConsoleRouter({ config, runtime, available, ready, record, logger, tasks = null, workerSettings, onWorkerChange, governance }) {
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

  // Share only overlapping probes. A new request must see file changes
  // even when the search path itself is unchanged.
  let pending;
  function discover() {
    pending ??= refreshRuntimePath({ force: true })
      .then(() => available({ refresh: true }))
      .finally(() => { pending = null; });
    return pending;
  }

  function settings(snapshot, local) {
    const { runtime: id, effort, revision } = snapshot;
    const { model, resolvedModel, defaultEffort } = resolveRouterModel(snapshot);
    const pattern = modelIdPattern(id);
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
    if (pathname === CONSOLE_WORKER_PATH) {
      if (!['GET', 'POST'].includes(request.method)) return { status: 405, body: { error: 'method_not_allowed' } };
      const body = request.method === 'POST' ? await readRequest(request, 64 * 1024) : undefined;
      return consoleWorkers({ config, settings: workerSettings, tasks, generation, body, available: discover, changed: onWorkerChange, record });
    }
    if (pathname === CONSOLE_GOVERNANCE_PATH) {
      if (!governance) return { status: 503, body: { error: 'governance_unavailable' } };
      if (request.method === 'GET') {
        if (url?.searchParams?.get('view') !== 'status') return governance.handle();
        // Poll only the live snapshot. Explicit reloads still read the source.
        const { revision, sections, status, applied } = governance.view();
        return { status: 200, body: { revision, sections, status, applied } };
      }
      if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
      return governance.handle(await readRequest(request, 64 * 1024));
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
      const local = await discover();
      const snapshot = await runtime.snapshot({ catalog: 'refresh' }).catch(() => runtime.snapshot({ catalog: 'cached' }));
      const body = settings(snapshot, local);
      if (request.headers['x-superagent-router-settings'] === '1' && config.scheduler === 'workers') {
        try {
          const worker = await initialWorker({ config, settings: workerSettings, tasks, generation, local, router: body });
          const latest = settings(await runtime.snapshot({ catalog: 'cached' }), local);
          if (latest.revision !== body.revision || latest.runtime !== body.runtime || latest.model !== body.model
              || latest.resolvedModel !== body.resolvedModel || latest.effort !== body.effort) {
            return { status: 200, body: latest };
          }
          if (worker) body.initialWorker = worker;
        } catch {
          // Worker settings are optional. Readers can retry via the original endpoints.
        }
      }
      return { status: 200, body };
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
    // Only a runtime switch needs a fresh installation check. Model and effort
    // edits still validate the model catalogue in executeCommand.
    const local = body.command === 'runtime' ? await discover() : await (pending ?? available());
    if (body.command === 'runtime' && (getRuntimeDefinition(body.value)?.id !== body.value
      || (body.value !== current.runtime && !local[body.value]?.available))) {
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
    return { status: 200, body: { ok: outcome.ok, code: outcome.code ?? 'apply_failed', details: outcome.details, message: redactSensitive(outcome.text), settings: settings(latest, local) } };
  };
}
