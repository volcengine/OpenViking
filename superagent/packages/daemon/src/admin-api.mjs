// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The admin surface the OVSA control page in web-studio reads and writes:
// one aggregated status document, the settings the /runtime card edits
// (router and worker runtime, model, effort, worker slots), and an audit log.
//
// It changes nothing on its own: every write goes through the same commands
// the chat card runs (executeCommand for the router, applyWorkerSetting and
// WorkerSettings.setSlots for the workers), so the checks and the wording are
// the ones the owner already knows.
//
// Reachable only from this machine: the listener is loopback-only and every
// request must carry a loopback Host and, when it has one, a loopback Origin.
// A token (OV_SUPERAGENT_ADMIN_TOKEN) is optional and, when set, required.
// Origins listed in OV_SUPERAGENT_ADMIN_ORIGINS are allowed beside loopback
// ones; that is the hook a hosted page will use later.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { executeCommand } from './commands.mjs';
import { RUNTIME_IDS, getRuntimeDefinition, isRuntimeDefaultModel, staticModelEntries } from './runtime-catalog.mjs';
import { applyWorkerSetting } from './worker-settings-actions.mjs';
import { MAX_WORKER_SLOTS, isWorkerRuntime } from './worker-settings.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';

export const ADMIN_PREFIX = '/api/v1/admin';
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_AUDIT_LIMIT = 20;
const MAX_AUDIT_LIMIT = 100;
const FOLLOW = 'router';
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

function noop() {}

const NULL_LOGGER = Object.freeze({
  debug: noop, info: noop, warn: noop, error: noop, child() { return this; },
});

// --- transport helpers ---------------------------------------------------

function requestHostIsLoopback(request) {
  const host = request.headers.host;
  if (typeof host !== 'string' || !host || /[@/\\\s]/.test(host)) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function originOf(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return null;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}

// The CORS origin this request may use, or undefined when it may not.
function allowedOrigin(request, config) {
  const raw = request.headers.origin;
  if (raw === undefined) return undefined;
  const parsed = originOf(raw);
  if (!parsed) return null;
  const hostname = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(hostname)) return parsed.origin;
  return (config.adminOrigins ?? []).includes(parsed.origin) ? parsed.origin : null;
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, PUT, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-admin-actor',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function send(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  response.end(payload);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413, code: 'body_too_large' }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

function tokenMatches(presented, expected) {
  if (typeof presented !== 'string' || !presented || !expected) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

function bearerToken(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer (\S+)$/i.exec(header);
  return match ? match[1] : '';
}

// --- settings view -------------------------------------------------------

function routerModelOf(snapshot) {
  const model = snapshot.model ?? '';
  return isRuntimeDefaultModel(snapshot.runtime, model) ? '' : model;
}

function revisionOf(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

function currentSettings(snapshot, workers, tasks) {
  const router = { runtime: snapshot.runtime ?? '', model: routerModelOf(snapshot), effort: snapshot.effort ?? '' };
  if (!workers) {
    return { router, worker: null, revision: revisionOf({ router }) };
  }
  const configured = workers.configuredRuntime();
  const effective = workers.preferred();
  const own = isWorkerRuntime(effective) ? workers.own(effective) : { model: '', effort: '' };
  const limits = workers.limits({ slots: tasks?.slots, reservedSlots: tasks?.reservedSlots });
  const worker = {
    runtime: configured ?? FOLLOW,
    effectiveRuntime: effective,
    model: own.model || '',
    effort: own.effort || '',
    slots: Number.isInteger(limits.slots) ? limits.slots : null,
    reservedSlots: Number.isInteger(limits.reservedSlots) ? limits.reservedSlots : null,
  };
  return { router, worker, revision: revisionOf({ router, worker: { ...worker } }) };
}

function modelIdsFor(runtime, snapshot) {
  const ids = new Set();
  if (runtime === snapshot?.runtime) {
    for (const entry of snapshot.models ?? []) {
      if (entry.id) ids.add(entry.id);
      if (entry.resolvedModel) ids.add(entry.resolvedModel);
    }
    if (routerModelOf(snapshot)) ids.add(routerModelOf(snapshot));
  }
  for (const entry of staticModelEntries(runtime)) ids.add(entry.id);
  const definition = getRuntimeDefinition(runtime);
  if (definition?.canonicalDefault && definition.models?.includes(definition.canonicalDefault)) {
    ids.add(definition.canonicalDefault);
  }
  return [...ids];
}

function runtimeOptions(snapshot, availability) {
  return RUNTIME_IDS.map((id) => {
    const definition = getRuntimeDefinition(id);
    const available = availability?.[id]?.available !== false;
    return {
      id,
      available,
      worker: WORKER_RUNTIMES.includes(id),
      defaultModel: definition?.defaultModel ?? definition?.canonicalDefault ?? '',
      models: modelIdsFor(id, snapshot),
      efforts: [...(definition?.efforts ?? [])],
      ...(availability?.[id]?.reason ? { unavailableReason: availability[id].reason } : {}),
    };
  });
}

// --- status --------------------------------------------------------------

function taskSummary(task) {
  return {
    id: task.id,
    title: typeof task.title === 'string' ? task.title.slice(0, 200) : '',
    status: task.status,
    runtime: task.runtime || null,
    round: task.round ?? null,
    turns: task.turns ?? null,
    chatName: task.chatName || null,
    startedAt: Number.isFinite(task.turnStartedAt) ? new Date(task.turnStartedAt).toISOString() : null,
    createdAt: Number.isFinite(task.created_at_ms) ? new Date(task.created_at_ms).toISOString() : null,
    report: task.report ? { state: task.report.state, delivery: task.report.delivery } : null,
  };
}

function readVersion(projectDir) {
  if (!projectDir) return null;
  for (const name of ['release.json', 'package.json']) {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(projectDir, name), 'utf8'));
      if (typeof value?.version === 'string') return value.version;
    } catch { /* next */ }
  }
  return null;
}

function buildStatus({ snapshot, workers, tasks, service, version, instanceId, now }) {
  const overview = tasks?.overview ? tasks.overview({ recent: 5 }) : null;
  const limits = workers?.limits
    ? workers.limits({ slots: overview?.slots?.of, reservedSlots: overview?.slots?.reservedOf })
    : null;
  const current = currentSettings(snapshot, workers, {
    slots: limits?.slots, reservedSlots: limits?.reservedSlots,
  });
  return {
    generatedAt: new Date(now()).toISOString(),
    revision: current.revision,
    daemon: {
      version,
      instanceId: instanceId ?? null,
      pid: process.pid,
      uptimeSeconds: service?.body?.uptimeSeconds ?? null,
      status: service?.body?.status ?? 'unknown',
      ready: Boolean(service?.ready),
      subscriber: service?.body?.subscriber ?? 'unknown',
      connectors: service?.body?.connectors ?? {},
    },
    router: {
      runtime: snapshot.runtime ?? null,
      model: routerModelOf(snapshot) || null,
      resolvedModel: snapshot.resolvedModel || null,
      effort: snapshot.effort ?? null,
      phase: snapshot.phase ?? null,
      connected: Boolean(snapshot.session?.connected),
      queued: snapshot.queued ?? 0,
    },
    workers: current.worker
      ? {
          ...current.worker,
          slots: limits?.slots ?? current.worker.slots,
          reservedSlots: limits?.reservedSlots ?? current.worker.reservedSlots,
          inUse: overview?.slots?.used ?? 0,
          reservedInUse: overview?.slots?.reserved ?? 0,
        }
      : null,
    tasks: overview
      ? {
          total: overview.total,
          live: overview.live.map(taskSummary),
          recent: overview.ended.map(taskSummary),
        }
      : null,
  };
}

// --- writes --------------------------------------------------------------

function isValidModel(value) {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' };
  const known = new Set(['revision', 'router', 'worker']);
  if (Object.keys(body).some((key) => !known.has(key))) return { error: 'unknown field' };
  const router = body.router ?? {};
  const worker = body.worker ?? {};
  if (typeof router !== 'object' || Array.isArray(router)) return { error: 'router must be an object' };
  if (typeof worker !== 'object' || Array.isArray(worker)) return { error: 'worker must be an object' };
  const routerKeys = new Set(['runtime', 'model', 'effort']);
  const workerKeys = new Set(['runtime', 'model', 'effort', 'slots', 'reservedSlots']);
  if (Object.keys(router).some((key) => !routerKeys.has(key))) return { error: 'unknown router field' };
  if (Object.keys(worker).some((key) => !workerKeys.has(key))) return { error: 'unknown worker field' };

  const result = { revision: typeof body.revision === 'string' ? body.revision : null, router: {}, worker: {} };
  if (router.runtime !== undefined && !RUNTIME_IDS.includes(router.runtime)) return { error: 'unknown router runtime' };
  if (router.model !== undefined && !isValidModel(router.model)) return { error: 'invalid router model' };
  if (router.effort !== undefined && (typeof router.effort !== 'string' || router.effort.length > 32)) {
    return { error: 'invalid router effort' };
  }
  if (worker.runtime !== undefined && worker.runtime !== FOLLOW && !WORKER_RUNTIMES.includes(worker.runtime)) {
    return { error: 'unknown worker runtime' };
  }
  if (worker.model !== undefined && !isValidModel(worker.model)) return { error: 'invalid worker model' };
  if (worker.effort !== undefined && (typeof worker.effort !== 'string' || worker.effort.length > 32)) {
    return { error: 'invalid worker effort' };
  }
  if (worker.slots !== undefined
    && (!Number.isInteger(worker.slots) || worker.slots < 1 || worker.slots > MAX_WORKER_SLOTS)) {
    return { error: 'invalid worker slots' };
  }
  if (worker.reservedSlots !== undefined
    && (!Number.isInteger(worker.reservedSlots) || worker.reservedSlots < 0 || worker.reservedSlots > MAX_WORKER_SLOTS)) {
    return { error: 'invalid worker reservedSlots' };
  }
  for (const key of routerKeys) if (router[key] !== undefined) result.router[key] = router[key];
  for (const key of workerKeys) if (worker[key] !== undefined) result.worker[key] = worker[key];
  return result;
}

function taskLimits(tasks) {
  const limits = tasks?.limits?.() ?? {};
  return { slots: limits.slots, reservedSlots: limits.reservedSlots };
}

async function applyChanges({ runtime, workers, tasks, body, actor, audit, recordActivity, logger }) {
  const steps = [];
  const step = (key, label, outcome) => {
    steps.push({ key, label, ok: outcome?.ok !== false, text: String(outcome?.text ?? '').split('\n')[0] });
  };
  const before = await runtime.snapshot({ catalog: 'cached' });
  const current = currentSettings(before, workers, taskLimits(tasks));
  if (body.revision && body.revision !== current.revision) {
    return { conflict: true, steps: [] };
  }

  const runRouter = (name, arg) => executeCommand({ name, arg }, runtime)
    .catch((error) => ({ ok: false, text: error.message }));
  const runWorkers = (name, value) => applyWorkerSetting(name, value, { settings: workers, tasks, router: runtime });

  if (body.router.runtime && body.router.runtime !== before.runtime) {
    step('router.runtime', 'router Runtime', await runRouter('runtime', body.router.runtime));
  }
  // What the router already has is no change; a model of '' means the
  // runtime's own default and is not an id to set.
  if (body.router.model && body.router.model !== current.router.model) {
    step('router.model', 'router 模型', await runRouter('model', body.router.model));
  }
  if (body.router.effort && body.router.effort !== current.router.effort) {
    step('router.effort', 'router 推理档位', await runRouter('effort', body.router.effort));
  }

  if (workers) {
    if (body.worker.runtime && body.worker.runtime !== (workers.configuredRuntime() ?? FOLLOW)) {
      step('worker.runtime', 'worker Runtime', await runWorkers('runtime', body.worker.runtime));
    }
    const effective = workers.preferred();
    if (isWorkerRuntime(effective)) {
      const own = workers.own(effective);
      if (body.worker.model && body.worker.model !== own.model) {
        step('worker.model', 'worker 模型', await runWorkers('model', body.worker.model));
      }
      if (body.worker.effort && body.worker.effort !== own.effort) {
        step('worker.effort', 'worker 推理档位', await runWorkers('effort', body.worker.effort));
      }
    }
    if (body.worker.slots !== undefined || body.worker.reservedSlots !== undefined) {
      const limits = workers.limits({ slots: tasks?.slots, reservedSlots: tasks?.reservedSlots });
      const slots = body.worker.slots ?? limits.slots;
      const reservedSlots = body.worker.reservedSlots ?? limits.reservedSlots;
      if (slots !== limits.slots || reservedSlots !== limits.reservedSlots) {
        const outcome = workers.setSlots(slots, reservedSlots);
        step('worker.slots', 'worker 槽位', {
          ...outcome,
          text: outcome.ok ? `槽位 ${slots}，跟进预留 ${reservedSlots}` : outcome.text,
        });
      }
    }
  }

  const appliedAt = new Date().toISOString();
  if (steps.length === 0) return { conflict: false, steps, appliedAt };
  const ok = steps.every((entry) => entry.ok);
  const entry = {
    id: randomUUID(),
    at: appliedAt,
    actor: actor || 'local',
    changes: body.router || body.worker ? { router: body.router, worker: body.worker } : {},
    steps: steps.map(({ key, ok: passed, text }) => ({ key, ok: passed, text })),
    ok,
  };
  audit.append(entry);
  recordActivity?.('admin.settings_changed', {
    summary: `控制台改设置：${steps.map((item) => `${item.ok ? '✓' : '✗'} ${item.label}`).join('、')}`,
    status: ok ? 'OK' : 'FAILED',
    metadata: { steps: steps.map(({ key, ok: passed }) => ({ key, ok: passed })) },
  });
  logger.info('admin_settings_applied', { steps: steps.length, ok });
  return { conflict: false, steps, appliedAt };
}

// --- audit ---------------------------------------------------------------

class AuditLog {
  constructor(file) {
    this.file = file;
  }

  append(entry) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(this.file, 0o600); } catch {}
    } catch { /* the audit log must never fail a request */ }
  }

  read(limit) {
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { return []; }
    const lines = text.split('\n').filter(Boolean).slice(-limit);
    const entries = [];
    for (const line of lines) {
      try { entries.push(JSON.parse(line)); } catch { /* skip a truncated line */ }
    }
    return entries.reverse();
  }
}

// --- handler -------------------------------------------------------------

export function createAdminApi({
  config = {}, logger = NULL_LOGGER, runtime = null, workers = null, tasks = null,
  serviceSnapshot = () => ({ healthy: false, ready: false, body: {} }),
  availability = null, version = null, recordActivity = null, now = Date.now,
} = {}) {
  const audit = new AuditLog(path.join(config.dataDir ?? '.', 'admin-audit.jsonl'));
  const releaseVersion = version ?? readVersion(config.projectDir);
  const originAllowed = (request) => allowedOrigin(request, config);
  // One write at a time: two settings submissions must not interleave their
  // read-check-apply steps.
  let writes = Promise.resolve();

  const status = async () => {
    const snapshot = await runtime.snapshot({ catalog: 'cached' });
    return buildStatus({
      snapshot, workers, tasks, service: serviceSnapshot({ includeState: false }),
      version: releaseVersion, instanceId: config.instanceId ?? null, now,
    });
  };

  const settings = async () => {
    const snapshot = await runtime.snapshot({ catalog: 'cached' });
    const current = currentSettings(snapshot, workers, taskLimits(tasks));
    // The runtime probes are cached by the daemon for a moment; ask each time
    // so a runtime installed while the page is open shows up on the next load.
    const probe = typeof availability === 'function' ? availability() : availability;
    const runtimes = runtimeOptions(snapshot, probe);
    return {
      ...current,
      options: {
        runtimes,
        workerRuntimes: runtimes.filter((entry) => entry.worker),
        limits: {
          slots: { min: 1, max: MAX_WORKER_SLOTS },
          reservedSlots: { min: 0, max: MAX_WORKER_SLOTS },
        },
        follow: FOLLOW,
      },
      // Every setting above is read at the next decision, not only at start,
      // so nothing here needs a daemon restart. Said explicitly so the page
      // never asks for one.
      restartRequired: false,
    };
  };

  async function handle(request, response, url) {
    if (!requestHostIsLoopback(request)) {
      send(response, 403, { error: 'forbidden' });
      return;
    }
    const origin = originAllowed(request);
    if (origin === null) {
      send(response, 403, { error: 'origin_not_allowed' });
      return;
    }
    const cors = corsHeaders(origin);
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { ...SECURITY_HEADERS, ...cors });
      response.end();
      return;
    }
    if (config.adminToken && !tokenMatches(bearerToken(request), config.adminToken)) {
      send(response, 401, { error: 'unauthorized' }, cors);
      return;
    }
    if (!runtime) {
      send(response, 503, { error: 'admin_unavailable' }, cors);
      return;
    }

    const route = url.pathname.slice(ADMIN_PREFIX.length) || '/';
    try {
      if (route === '/status') {
        if (request.method !== 'GET') return send(response, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET' });
        return send(response, 200, await status(), cors);
      }
      if (route === '/settings') {
        if (request.method === 'GET') {
          return send(response, 200, await settings(), cors);
        }
        if (request.method !== 'PUT') return send(response, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET, PUT' });
        let raw;
        try {
          raw = await readBody(request);
        } catch (error) {
          if (error?.status === 413) return send(response, 413, { error: 'body_too_large' }, cors);
          throw error;
        }
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return send(response, 400, { error: 'invalid_json' }, cors); }
        const normalized = normalizeRequest(body);
        if (normalized.error) return send(response, 400, { error: 'invalid_argument', message: normalized.error }, cors);
        const actor = typeof request.headers['x-admin-actor'] === 'string'
          ? request.headers['x-admin-actor'].slice(0, 80) : 'local';
        const run = () => applyChanges({
          runtime, workers, tasks, body: normalized, actor, audit, recordActivity, logger,
        });
        const result = await (writes = writes.then(run, run));
        if (result.conflict) {
          return send(response, 409, { error: 'stale', settings: await settings() }, cors);
        }
        return send(response, 200, {
          ok: result.steps.every((entry) => entry.ok),
          appliedAt: result.appliedAt,
          steps: result.steps,
          settings: await settings(),
        }, cors);
      }
      if (route === '/audit') {
        if (request.method !== 'GET') return send(response, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET' });
        const raw = url.searchParams.get('limit');
        const limit = raw === null ? DEFAULT_AUDIT_LIMIT : Number(raw);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_LIMIT) {
          return send(response, 400, { error: 'invalid_query' }, cors);
        }
        return send(response, 200, { entries: audit.read(limit) }, cors);
      }
      return send(response, 404, { error: 'not_found' }, cors);
    } catch (error) {
      logger.error('admin_request_failed', { route, error: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) send(response, 500, { error: 'internal_error' }, cors);
      else response.destroy();
    }
  }

  return { handle, status, settings };
}

export function isAdminPath(pathname) {
  return pathname === ADMIN_PREFIX || pathname.startsWith(`${ADMIN_PREFIX}/`);
}
