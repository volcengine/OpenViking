// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Status, settings and channels: what the instance is set to (its database's
// meta table and the manifest) next to what its daemon reports on /health.

import os from 'node:os';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mailboxesOf } from '../../../cli/src/email.mjs';
import path from 'node:path';
import { isRuntimeDefaultModel, RUNTIME_IDS } from '../../../daemon/src/runtime-catalog.mjs';
import { runtimeAvailability } from '../../../daemon/src/runtime-availability.mjs';
import { readOVConfig } from '../../../daemon/src/ov-connection.mjs';
import { clip, fetchHealth, parseJson, publicInstance, withDatabase } from './instance.mjs';

const WORKER_SLOTS = 3;
const RESERVED_SLOTS = 1;
const ENDED = new Set(['done', 'blocked', 'dropped', 'failed', 'stopped']);

export function routerSettings(reader, liveRouter = null) {
  const runtime = liveRouter?.runtime || reader.meta('active_runtime') || reader.meta('global_session_runtime') || null;
  const sameLive = Boolean(liveRouter && runtime && liveRouter.runtime === runtime);
  const savedModel = runtime ? reader.setting(`${runtime}_model`) : null;
  const rawModel = sameLive ? (liveRouter.model ?? null) : savedModel;
  const model = rawModel && !isRuntimeDefaultModel(runtime, rawModel) ? rawModel : null;
  const effort = sameLive ? (liveRouter.effort ?? null) : (runtime ? reader.setting(`${runtime}_effort`) : null);
  return {
    runtime,
    model,
    resolvedModel: sameLive ? (liveRouter.resolvedModel || null) : null,
    effort,
    defaultEffort: sameLive ? (liveRouter.defaultEffort || null) : null,
    epoch: Number(reader.meta('global_cognition_epoch')) || null,
  };
}

// The last completed router turn's input against its window: an estimate, and
// only where the runtime reports both (Codex does).
export function contextEstimate(reader) {
  if (!reader.has('activities')) return null;
  const row = reader.get(`SELECT detail_json, occurred_at_ms FROM activities
    WHERE kind = 'agent.turn_completed'
      AND id > COALESCE((SELECT MAX(id) FROM activities WHERE kind = 'agent.context_compacted'), 0)
    ORDER BY id DESC LIMIT 1`);
  if (!row) return null;
  const detail = parseJson(row.detail_json, {});
  const seq = Array.isArray(detail.inboundSeqs) ? detail.inboundSeqs.at(-1) : null;
  const epoch = seq != null && reader.has('cognition_journal')
    ? reader.get("SELECT epoch FROM cognition_journal WHERE kind = 'inbound' AND inbound_seq = ? LIMIT 1", seq)?.epoch ?? null
    : null;
  const inputTokens = Number(detail.inputTokens) || null;
  const contextWindow = Number(detail.contextWindow) || null;
  return {
    runtime: detail.runtime ?? null,
    inputTokens,
    cachedInputTokens: Number(detail.cachedInputTokens) || null,
    contextWindow,
    remaining: inputTokens && contextWindow ? Math.max(0, contextWindow - inputTokens) : null,
    epoch,
    at: row.occurred_at_ms,
  };
}

// The router session now running: the setting the daemon keeps, else the
// newest epoch its journal has.
export function currentEpochOf(reader, router) {
  if (router.epoch) return router.epoch;
  if (!reader.has('cognition_journal')) return null;
  return Number(reader.get('SELECT MAX(epoch) AS epoch FROM cognition_journal')?.epoch) || null;
}

function workerSettings(reader, router) {
  const configured = reader.setting('worker_runtime');
  const runtime = configured || router.runtime;
  const ownModel = runtime ? reader.setting(`worker_model:${runtime}`) : null;
  const ownEffort = runtime ? reader.setting(`worker_effort:${runtime}`) : null;
  const sameRuntime = Boolean(runtime && router.runtime === runtime);
  const routerModel = sameRuntime && router.model && router.model !== runtime ? router.model : null;
  const routerEffort = sameRuntime ? (router.effort || null) : null;
  const model = ownModel || routerModel || null;
  const effort = ownEffort || routerEffort || null;
  const modelSource = ownModel ? 'set' : routerModel ? 'router' : 'default';
  const effortSource = ownEffort ? 'set' : routerEffort ? 'router' : 'default';
  const sameModel = sameRuntime && (modelSource !== 'set' || model === router.model || model === router.resolvedModel);
  const unavailable = runtime ? parseJson(reader.setting(`worker_unavailable:${runtime}`) ?? '', null) : null;
  const int = (value, fallback) => {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    runtime,
    followsRouter: !configured,
    model,
    resolvedModel: sameRuntime && modelSource !== 'set' ? (router.resolvedModel || null) : null,
    modelSource,
    effort,
    defaultEffort: sameModel && effortSource !== 'set' ? (router.defaultEffort || null) : null,
    effortSource,
    slots: int(reader.setting('worker_slots'), WORKER_SLOTS),
    reservedSlots: int(reader.setting('worker_reserved_slots'), RESERVED_SLOTS),
    unavailable: unavailable && Number(unavailable.until) > Date.now()
      ? { until: Number(unavailable.until), reason: clip(unavailable.reason, 200) }
      : null,
  };
}

function taskCounts(reader) {
  if (!reader.has('tasks')) return {};
  return Object.fromEntries(reader.all('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status')
    .map((row) => [row.status, row.n]));
}

function latestWaitingTask(reader) {
  if (!reader.has('tasks')) return null;
  const row = reader.get("SELECT id, title, updated_at_ms FROM tasks WHERE status = 'waiting' ORDER BY updated_at_ms DESC LIMIT 1");
  return row ? { id: row.id, title: row.title, updatedAt: row.updated_at_ms } : null;
}

function routerState(health) {
  if (!health.reachable) return 'offline';
  if (health.failure) return 'unknown';
  const body = health.body ?? {};
  if (body.status === 'starting') return 'starting';
  if (Number(body.activeTurns) > 0) return 'working';
  return 'idle';
}

// Read only display fields. Never open a connector client (it can take over
// the running session), return credentials or use the owner's contact ID.
const ACCOUNT_FIELDS = new Map([
  ['telegram', 'bot_id AS account'],
  ['slack', 'bot_user_id AS account'],
  ['qq', 'app_id AS account'],
  ['onebot', 'self_id AS account'],
]);

function savedIdentity(agent, id, account, nickname) {
  let db;
  try {
    if (id === 'dingtalk' && !account) {
      const app = JSON.parse(fs.readFileSync(path.join(agent.dataDir, 'dingtalk.json'), 'utf8'));
      return { account: app.robotCode || app.clientId };
    }
    // Only OneBot stores a nickname. Other profiles can fill an account ID only.
    const fields = [
      !account && ACCOUNT_FIELDS.get(id),
      id === 'onebot' && !nickname && 'self_name AS nickname',
    ].filter(Boolean);
    if (!fields.length) return;
    db = new DatabaseSync(path.join(agent.dataDir, id, 'state.sqlite3'), { readOnly: true });
    // Disable SQLite busy retries for optional fields. The next poll can try again.
    db.exec('PRAGMA busy_timeout = 0');
    return db.prepare(`SELECT ${fields.join(', ')} FROM account WHERE singleton = 1`).get();
  } catch {
    // Old, offline or not yet bound. A missing profile must not hide the card.
    return;
  } finally {
    db?.close();
  }
}

function displayField(value, length = 120) {
  return typeof value === 'string' && value.trim() ? clip(value.trim(), length) : null;
}

function channelIdentities(agent, live) {
  const mail = new Map(mailboxesOf(agent).map(({ id, address }) => [id, displayField(address, 320)]));
  const ids = agent.connectors.flatMap((type) => type === 'email' && mail.size ? [...mail.keys()] : [type]);
  return ids.map((id) => {
    const primary = id === agent.channel;
    const state = live[id];
    const account = mail.get(id) || displayField(state?.account);
    const liveName = displayField(state?.nickname);
    const saved = primary || mail.has(id) ? null : savedIdentity(agent, id, account, liveName);
    const nickname = liveName || displayField(saved?.nickname);
    const channelName = !primary && agent.channelNames?.[id];
    return {
      id, primary,
      ...(channelName ? { channelName } : {}),
      ...(nickname ? { nickname } : {}),
      account: account || displayField(saved?.account),
    };
  });
}

function connectorStates(agent, health) {
  const live = health.body?.connectors ?? {};
  return channelIdentities(agent, live).map((identity) => {
    const state = live[identity.id];
    const error = state?.error ?? state?.lastError;
    return {
      ...identity,
      state: state ? (state.running ? 'connected' : state.state || 'stopped') : (health.reachable ? 'unknown' : 'offline'),
      retryAt: state?.retryAt ?? null,
      error: error ? clip(error, 200) : null,
    };
  });
}

async function fetchAgentInformation(agent, fetchImpl) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${agent.port}/api/usage`, {
      redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.usage) ? data : null;
  } catch {
    return null;
  }
}

// Status: what /status says in chat, plus the instance's health.
export async function readStatus(agent, { fetchImpl = globalThis.fetch } = {}) {
  const [health, agentInformation] = await Promise.all([
    fetchHealth(agent, fetchImpl),
    fetchAgentInformation(agent, fetchImpl),
  ]);
  const liveRouter = health.body?.router ?? null;
  const data = withDatabase(agent, (reader) => {
    const router = routerSettings(reader, liveRouter);
    const usageModel = agentInformation?.runtime === router.runtime ? agentInformation?.model : null;
    // Older health responses omit Router settings. Usage can still identify a default model.
    if (!liveRouter && !router.model && usageModel && !isRuntimeDefaultModel(router.runtime, usageModel)) {
      router.resolvedModel = usageModel;
    }
    const counts = taskCounts(reader);
    const worker = agent.scheduler === 'workers' ? workerSettings(reader, router) : null;
    const running = counts.running ?? 0;
    const currentEpoch = currentEpochOf(reader, router);
    const rawContext = contextEstimate(reader);
    const context = rawContext && (rawContext.epoch == null || currentEpoch == null || rawContext.epoch === currentEpoch) ? rawContext : null;
    return {
      router: currentEpoch && !router.epoch ? { ...router, epoch: currentEpoch } : router,
      worker,
      context,
      tasks: agent.scheduler === 'workers' ? {
        running,
        waiting: counts.waiting ?? 0,
        ended: Object.entries(counts).filter(([status]) => ENDED.has(status)).reduce((sum, [, n]) => sum + n, 0),
        waitingPreview: latestWaitingTask(reader),
        slots: worker ? {
          used: Math.min(running, worker.slots),
          of: worker.slots,
          reserved: Math.max(0, running - worker.slots),
          reservedOf: worker.reservedSlots,
        } : null,
      } : null,
      queued: reader.has('inbox_pending') ? reader.get('SELECT COUNT(*) AS n FROM inbox_pending').n : 0,
    };
  });
  return {
    instance: publicInstance(agent),
    generatedAt: Date.now(),
    service: {
      reachable: health.reachable,
      failure: health.failure,
      httpStatus: health.httpStatus,
      status: health.body?.status ?? null,
      uptimeSeconds: health.body?.uptimeSeconds ?? null,
      activeTurns: health.body?.activeTurns ?? null,
    },
    routerState: routerState(health),
    connectors: connectorStates(agent, health),
    agentInformation,
    ...data,
  };
}

// Instance settings: what this instance is (name, workspace, where its soul
// lives), the router's runtime, what else can start on this machine, and
// what workers and scheduling use.
export function readRuntime(agent, { env = process.env, availability = runtimeAvailability({}, { env }) } = {}) {
  return withDatabase(agent, (reader) => {
    const router = routerSettings(reader);
    const worker = agent.scheduler === 'workers' ? workerSettings(reader, router) : null;
    const runtimes = RUNTIME_IDS.map((id) => ({
      id,
      current: id === router.runtime,
      available: Boolean(availability[id]?.available),
      model: reader.setting(`${id}_model`),
      effort: reader.setting(`${id}_effort`),
      workerModel: reader.setting(`worker_model:${id}`),
      workerEffort: reader.setting(`worker_effort:${id}`),
    }));
    return {
      basics: basics(agent, env),
      router,
      worker,
      scheduler: agent.scheduler,
      channel: agent.channel,
      connectors: agent.connectors,
      runtimes,
    };
  });
}

// The home directory shortened to ~, as setup shows it.
function shortenHome(file, env) {
  const home = env.HOME || os.homedir();
  return home && (file === home || file.startsWith(`${home}${path.sep}`)) ? `~${file.slice(home.length)}` : file;
}

function basics(agent, env) {
  const home = env.HOME || os.homedir();
  const soul = agent.soulUri;
  return {
    id: agent.id,
    displayName: agent.displayName,
    workspace: agent.workspace ? shortenHome(agent.workspace, env) : null,
    defaultWorkspace: Boolean(home && agent.workspace === path.join(home, 'superagent-workspace', agent.id)),
    // Setup's role presets only seed the soul; the soul is what the role is.
    soul: soul ? (soul.startsWith('viking://') ? { kind: 'openviking', uri: soul } : { kind: 'file', uri: shortenHome(soul, env) })
      : { kind: 'default', uri: null },
    ov: ovSource(agent),
  };
}

// Whether the instance talks to an OpenViking on this machine or elsewhere;
// never the address itself.
function ovSource(agent) {
  try {
    const { hostname } = new URL(readOVConfig(agent.ovConfig).url);
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname) ? 'local' : 'remote';
  } catch {
    return null;
  }
}

// Channels: each Connector's live state. The Lark bot and its groups come
// from the platform (lark.mjs), not from this database.
export async function readChannels(agent, { fetchImpl = globalThis.fetch } = {}) {
  const health = await fetchHealth(agent, fetchImpl);
  return {
    reachable: health.reachable,
    failure: health.failure,
    displayName: agent.displayName,
    connectors: connectorStates(agent, health),
  };
}
