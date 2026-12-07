// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What the console shows, read straight from each instance's own SQLite file
// (read-only) and, for what only the running daemon knows, its loopback
// /health. Nothing here writes to an instance: the daemon owns its database,
// and every query is a SELECT on a connection opened read-only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { RUNTIME_IDS } from '../../../daemon/src/runtime-catalog.mjs';
import { runtimeAvailability } from '../../../daemon/src/runtime-availability.mjs';
import { recentTranscript } from '../../../daemon/src/worker-transcript.mjs';
import { sessionFile } from '../../../daemon/src/worker-executor.mjs';
import { OVConnection, readOVConfig } from '../../../daemon/src/ov-connection.mjs';

const require = createRequire(import.meta.url);
const { loadDeploymentManifest } = require('../../../../deployment-config.cjs');

const WORKER_SLOTS = 3;
const RESERVED_SLOTS = 1;
const ENDED = new Set(['done', 'blocked', 'dropped', 'failed', 'stopped']);
const HEALTH_TIMEOUT_MS = 2_000;
const TEXT_CHARS = 4_000;

export const RUNTIME_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  traex: 'TraeX',
  pi: 'Pi',
  durable: 'Durable',
  agy: 'Antigravity',
  dsh: 'DSH',
  volc: 'Ark',
});

function clip(text, chars = TEXT_CHARS) {
  const value = String(text ?? '');
  return value.length > chars ? `${value.slice(0, chars)}…` : value;
}

function parseJson(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}

// The instances in the deployment manifest, in its order. Read on every call:
// setup can add or remove one while the updater runs.
export function listInstances(env = process.env) {
  const deployment = loadDeploymentManifest(env);
  return deployment.agents.map((agent) => ({
    id: agent.id,
    displayName: agent.displayName,
    port: agent.port,
    channel: agent.channel,
    connectors: [...agent.connectors],
    scheduler: agent.scheduler,
    model: agent.model,
    dataDir: agent.dataDir,
    ovConfig: agent.ovConfig,
    profile: agent.profile ?? null,
    workspace: agent.workspace,
    soulUri: agent.soulUri ?? null,
    isDefault: agent.id === deployment.defaultInstance,
    timerStorage: env.OV_SUPERAGENT_TIMER_STORAGE ?? deployment.env.OV_SUPERAGENT_TIMER_STORAGE ?? 'ov',
    // Where the runtimes keep worker sessions, as the daemon sees it.
    sessionEnv: Object.fromEntries(['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME']
      .map((key) => [key, env[key] ?? deployment.env[key]]).filter(([, value]) => typeof value === 'string')),
  }));
}

export function findInstance(id, env = process.env) {
  return listInstances(env).find((agent) => agent.id === id) ?? null;
}

export function databasePath(agent) {
  return path.join(agent.dataDir, 'superagent.sqlite3');
}

export class InstanceUnavailable extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// One read-only connection for the length of one request. The daemon keeps the
// file in WAL mode, so a reader sees the last committed state and never blocks
// its writer.
export function withDatabase(agent, read) {
  const file = databasePath(agent);
  if (!fs.existsSync(file)) throw new InstanceUnavailable('database_missing', 'this instance has no database yet');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
  } catch {
    throw new InstanceUnavailable('database_unreadable', 'the instance database cannot be opened');
  }
  try {
    return read(new Reader(db));
  } finally {
    db.close();
  }
}

class Reader {
  constructor(db) {
    this.db = db;
    this.tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  }

  has(table) {
    return this.tables.has(table);
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  get(sql, ...params) {
    return this.db.prepare(sql).get(...params) ?? null;
  }

  meta(key) {
    if (!this.has('meta')) return null;
    return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  }

  setting(key) {
    const value = this.meta(`setting:${key}`);
    return value === '' ? null : value;
  }
}

// failure says why /health could not be read: the process did not answer
// (network), refused the caller (unauthorized), or answered with something
// that is not a health body (malformed). A 503 with a valid body is not a
// failure: the body says what is wrong.
async function fetchHealth(agent, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${agent.port}/health`, { signal: controller.signal });
    if (response.status === 401 || response.status === 403) {
      return { reachable: true, httpStatus: response.status, body: null, failure: 'unauthorized' };
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.status !== 'string') {
      return { reachable: true, httpStatus: response.status, body: null, failure: 'malformed' };
    }
    return { reachable: true, httpStatus: response.status, body, failure: null };
  } catch {
    return { reachable: false, httpStatus: null, body: null, failure: 'network' };
  } finally {
    clearTimeout(timer);
  }
}

function routerSettings(reader) {
  const runtime = reader.meta('active_runtime') || reader.meta('global_session_runtime') || null;
  return {
    runtime,
    model: runtime ? reader.setting(`${runtime}_model`) : null,
    effort: runtime ? reader.setting(`${runtime}_effort`) : null,
    epoch: Number(reader.meta('global_cognition_epoch')) || null,
  };
}

function workerSettings(reader, router) {
  const configured = reader.setting('worker_runtime');
  const runtime = configured || router.runtime;
  const unavailable = runtime ? parseJson(reader.setting(`worker_unavailable:${runtime}`) ?? '', null) : null;
  const int = (value, fallback) => {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    runtime,
    followsRouter: !configured,
    model: runtime ? reader.setting(`worker_model:${runtime}`) : null,
    effort: runtime ? reader.setting(`worker_effort:${runtime}`) : null,
    slots: int(reader.setting('worker_slots'), WORKER_SLOTS),
    reservedSlots: int(reader.setting('worker_reserved_slots'), RESERVED_SLOTS),
    unavailable: unavailable && Number(unavailable.until) > Date.now()
      ? { until: Number(unavailable.until), reason: clip(unavailable.reason, 200) }
      : null,
  };
}

function taskCounts(reader) {
  if (!reader.has('tasks')) return null;
  const counts = Object.fromEntries(reader.all('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status')
    .map((row) => [row.status, Number(row.n)]));
  return counts;
}

function routerState(health) {
  if (!health.reachable) return 'offline';
  if (health.failure) return 'unknown';
  const body = health.body ?? {};
  if (body.status === 'starting') return 'starting';
  if (Number(body.activeTurns) > 0) return 'working';
  return 'idle';
}

function connectorStates(agent, health) {
  const live = health.body?.connectors ?? {};
  return agent.connectors.map((id) => {
    const state = live[id];
    return {
      id,
      primary: id === agent.channel,
      state: state ? (state.running ? 'connected' : state.state || 'stopped') : (health.reachable ? 'unknown' : 'offline'),
      retryAt: state?.retryAt ?? null,
      error: state?.lastError ? clip(state.lastError, 200) : null,
    };
  });
}

// Status: what /status says in chat, plus the instance's health.
export async function readStatus(agent, { fetchImpl = globalThis.fetch } = {}) {
  const health = await fetchHealth(agent, fetchImpl);
  const data = withDatabase(agent, (reader) => {
    const router = routerSettings(reader);
    const counts = taskCounts(reader) ?? {};
    const worker = agent.scheduler === 'workers' ? workerSettings(reader, router) : null;
    const running = counts.running ?? 0;
    return {
      router,
      worker,
      tasks: agent.scheduler === 'workers' ? {
        running,
        waiting: counts.waiting ?? 0,
        ended: Object.entries(counts).filter(([status]) => ENDED.has(status)).reduce((sum, [, n]) => sum + n, 0),
        slots: worker ? {
          used: Math.min(running, worker.slots),
          of: worker.slots,
          reserved: Math.max(0, running - worker.slots),
          reservedOf: worker.reservedSlots,
        } : null,
      } : null,
      queued: reader.has('inbox_pending') ? Number(reader.get('SELECT COUNT(*) AS n FROM inbox_pending')?.n ?? 0) : 0,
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
    ...data,
  };
}

export function publicInstance(agent) {
  return {
    id: agent.id,
    displayName: agent.displayName,
    channel: agent.channel,
    connectors: agent.connectors,
    scheduler: agent.scheduler,
    isDefault: agent.isDefault,
  };
}

function sourceLabel(row) {
  const source = row.source === 'lark' ? '飞书' : row.source === 'weixin' ? '微信' : row.source || '';
  if (row.source_type === 'p2p') return `${source}私聊`;
  if (row.source_name) return `${source} · ${row.source_name}`;
  if (row.source_type === 'group') return `${source}群聊`;
  if (row.source_type === 'timer') return '定时任务';
  return source || row.source_type || '';
}

function outboxText(payload) {
  const content = payload?.content;
  if (typeof content === 'string') return content;
  if (content?.text) return content.text;
  if (payload?.text) return payload.text;
  if (content?.type === 'file') return `[文件] ${path.basename(String(content.name ?? content.path ?? ''))}`.trim();
  if (content?.type === 'image') return '[图片]';
  if (content?.type === 'sticker') return '[表情]';
  if (content?.type === 'card') return `[卡片] ${content.title ?? content.card?.header?.title?.content ?? ''}`.trim();
  return '';
}

const DELIVERY_STATES = {
  'delivery.sent': 'sent',
  'delivery.queued': 'queued',
  'delivery.uncertain': 'uncertain',
  'delivery.blocked': 'blocked',
  'delivery.failed': 'failed',
  'delivery.silent': 'silent',
};

const TURN_KINDS = new Set(['agent.turn_started', 'agent.steered', 'agent.turn_completed', 'inbox.delivered']);
// How far past the page's last message a turn that took it up can be keyed:
// a turn row carries the batch's last seq.
const BATCH_SEQ_SLACK = 200;

// The seqs an activity row is about. A turn that took up a batch is keyed by
// the batch's last seq and names all of them in inboundSeqs.
function rowSeqs(row, detail) {
  if (TURN_KINDS.has(row.kind) && Array.isArray(detail.inboundSeqs) && detail.inboundSeqs.length) {
    return detail.inboundSeqs.map(Number).filter(Number.isFinite);
  }
  return row.inbound_seq == null ? [] : [row.inbound_seq];
}

function columnSet(reader, table) {
  if (!reader.has(table)) return new Set();
  return new Set(reader.all(`PRAGMA table_info(${table})`).map((row) => row.name));
}

// Router conversation: one entry per inbound message the router took up, newest
// last, with what it answered and how the turn went. `before` pages back by
// the activity id of the oldest message on the page.
export function readConversation(agent, { before = null, limit = 30 } = {}) {
  return withDatabase(agent, (reader) => {
    const router = routerSettings(reader);
    if (!reader.has('activities')) return { rounds: [], nextBefore: null, context: null, router };
    const chatColumn = columnSet(reader, 'connector_events').has('chat_id') ? 'e.chat_id' : 'NULL AS chat_id';
    const messages = reader.all(`
      SELECT a.id, a.inbound_seq, a.occurred_at_ms, a.source_type, a.source_name, a.summary,
             a.source_ref, ${chatColumn}, e.content, e.source, e.message_type, e.sender_type, e.sender_id, e.message_id, e.mentions_json
      FROM activities a LEFT JOIN connector_events e ON e.seq = a.inbound_seq
      WHERE a.kind = 'message.received' ${before ? 'AND a.id < ?' : ''}
      ORDER BY a.id DESC LIMIT ?`, ...(before ? [before, limit + 1] : [limit + 1]));
    const more = messages.length > limit;
    const page = messages.slice(0, limit).reverse();
    const seqs = page.map((row) => row.inbound_seq).filter((seq) => seq != null);
    const wanted = new Set(seqs);
    const minSeq = seqs.length ? Math.min(...seqs) : 0;
    const maxSeq = seqs.length ? Math.max(...seqs) : 0;
    const related = seqs.length ? reader.all(`
      SELECT id, kind, title, summary, status, outbox_id, detail_json, occurred_at_ms, inbound_seq
      FROM activities WHERE inbound_seq BETWEEN ? AND ? AND kind != 'message.received'
      ORDER BY id`, minSeq, maxSeq + BATCH_SEQ_SLACK) : [];
    const outboxIds = related.map((row) => row.outbox_id).filter((id) => id != null);
    const outbox = new Map(outboxIds.length && reader.has('outbox')
      ? reader.all(`SELECT id, action, payload_json, status FROM outbox WHERE id IN (${outboxIds.map(() => '?').join(',')})`, ...outboxIds)
        .map((row) => [row.id, row]) : []);
    const senders = senderNames(reader, page);
    const details = new Map(related.map((row) => [row.id, parseJson(row.detail_json, {})]));
    const taskIds = [...new Set(related.filter((row) => row.kind === 'task.created' || row.kind === 'task.reopened')
      .map((row) => details.get(row.id).task).filter((id) => typeof id === 'string'))];
    const tasks = new Map(taskIds.length && reader.has('tasks')
      ? reader.all(`SELECT id, title, status, runtime FROM tasks WHERE id IN (${taskIds.map(() => '?').join(',')})`, ...taskIds)
        .map((row) => [row.id, row]) : []);
    // Every row under each seq it is about; the first turn that took a seq up
    // names the batch it came in with.
    const bySeq = new Map();
    const batchOf = new Map();
    for (const row of related) {
      const covered = rowSeqs(row, details.get(row.id)).filter((seq) => wanted.has(seq));
      for (const seq of covered) {
        if (!bySeq.has(seq)) bySeq.set(seq, []);
        bySeq.get(seq).push(row);
        if (TURN_KINDS.has(row.kind) && row.kind !== 'agent.turn_completed' && !batchOf.has(seq)) {
          const batch = rowSeqs(row, details.get(row.id));
          if (batch.length > 1) batchOf.set(seq, `seq:${Math.max(...batch)}`);
        }
      }
    }
    // The decision each message ended with, and the one that settled it when a
    // decision on a newer message covered it.
    const decisionColumns = columnSet(reader, 'decisions');
    const decisions = new Map(seqs.length && decisionColumns.has('outcome') ? reader.all(`
      SELECT d.seq, d.outcome, d.decided_at_ms ${decisionColumns.has('covered_by') ? ', c.seq AS covered_by_seq' : ''}
      FROM decisions d ${decisionColumns.has('covered_by') ? 'LEFT JOIN connector_events c ON c.event_id = d.covered_by' : ''}
      WHERE d.seq IN (${seqs.map(() => '?').join(',')})`, ...seqs).map((row) => [row.seq, row]) : []);
    const queued = new Set(seqs.length && columnSet(reader, 'inbox_pending').has('seq')
      ? reader.all(`SELECT seq FROM inbox_pending WHERE seq IN (${seqs.map(() => '?').join(',')})`, ...seqs).map((row) => row.seq) : []);
    const epochs = new Map(seqs.length && columnSet(reader, 'cognition_journal').has('inbound_seq') ? reader.all(`
      SELECT inbound_seq, MIN(epoch) AS epoch FROM cognition_journal
      WHERE kind = 'inbound' AND inbound_seq IN (${seqs.map(() => '?').join(',')}) GROUP BY inbound_seq`, ...seqs)
      .map((row) => [row.inbound_seq, row.epoch]) : []);

    let lastEpoch = null;
    const rounds = page.map((message) => {
      const rows = bySeq.get(message.inbound_seq) ?? [];
      const replies = [];
      const steps = [];
      let durationMs = 0;
      let tools = 0;
      let runtime = null;
      let started = false;
      let completed = false;
      const handed = [];
      for (const row of rows) {
        const detail = details.get(row.id);
        if (DELIVERY_STATES[row.kind]) {
          const box = row.outbox_id != null ? outbox.get(row.outbox_id) : null;
          if (row.kind === 'delivery.queued' && replies.some((reply) => reply.outboxId === row.outbox_id)) continue;
          const existing = row.outbox_id != null ? replies.find((reply) => reply.outboxId === row.outbox_id) : null;
          const action = box?.action ?? detail.action ?? null;
          const payload = parseJson(box?.payload_json ?? '', {});
          const entry = {
            outboxId: row.outbox_id,
            state: DELIVERY_STATES[row.kind],
            action,
            text: action === 'message.react' ? '' : clip(outboxText(payload) || (row.kind === 'delivery.silent' ? '' : row.summary)),
            reaction: action === 'message.react' ? String(payload?.emoji_type ?? row.summary ?? '').replace(/^\[reaction |\]$/g, '') : null,
            reason: row.kind === 'delivery.silent' ? row.summary : null,
            at: row.occurred_at_ms,
          };
          if (existing) Object.assign(existing, entry);
          else replies.push(entry);
        } else if (row.kind === 'agent.tool_called') {
          tools += 1;
          steps.push({ kind: 'tool', label: String(detail.toolName || row.summary || '').replace(/^mcp__.+?__/, ''), at: row.occurred_at_ms });
        } else if (row.kind === 'agent.turn_completed') {
          durationMs += Number(detail.durationMs) || 0;
          runtime = detail.runtime ?? runtime;
          completed = true;
        } else if (TURN_KINDS.has(row.kind)) {
          runtime = detail.runtime ?? runtime;
          started = true;
        } else if (row.kind.startsWith('task.')) {
          if ((row.kind === 'task.created' || row.kind === 'task.reopened') && tasks.has(detail.task)
            && !handed.some((task) => task.id === detail.task)) {
            const task = tasks.get(detail.task);
            handed.push({ id: task.id, title: task.title, status: task.status, runtime: task.runtime, reopened: row.kind === 'task.reopened' });
          }
          steps.push({ kind: 'task', label: `${row.title} ${row.summary}`.trim(), at: row.occurred_at_ms });
        }
      }
      const decided = decisions.get(message.inbound_seq) ?? null;
      const said = replies.filter((reply) => !reply.reaction && reply.state !== 'silent');
      const missing = decided?.outcome === 'missing'
        || (replies.length === 0 && rows.some((row) => row.kind === 'agent.decision_missing'));
      const isQueued = queued.has(message.inbound_seq) && !decided && !replies.length;
      const decision = handed.length ? 'task'
        : said.length ? 'reply'
          : replies.some((reply) => reply.state === 'silent') || decided?.outcome === 'silent' ? 'silent'
            : missing ? 'missing'
              : replies.length ? 'reaction'
                : decided?.outcome === 'delivered' ? 'covered'
                  : isQueued ? 'queued'
                    : completed ? 'unrecorded'
                      : 'processing';
      const epoch = epochs.get(message.inbound_seq) ?? lastEpoch;
      lastEpoch = epoch;
      const coveredBy = decided?.covered_by_seq ?? null;
      return {
        id: message.id,
        seq: message.inbound_seq,
        at: message.occurred_at_ms,
        chat: message.source_ref ?? message.source_type ?? '',
        chatId: message.chat_id ?? null,
        source: message.source ?? null,
        from: sourceLabel(message),
        sender: senders.get(message.message_id) ?? (message.sender_type === 'app' ? 'Bot' : null),
        decision,
        outcome: decided?.outcome ?? null,
        decidedAt: decided?.decided_at_ms ?? null,
        // Messages one decision settled share a group: the decision that
        // covered them, else the turn that took them up together.
        group: coveredBy != null ? `seq:${coveredBy}` : batchOf.get(message.inbound_seq) ?? null,
        epoch,
        tasks: handed,
        started,
        text: clip(withMentions(message.content || message.summary, message.mentions_json)),
        messageType: message.message_type,
        replies,
        steps: steps.slice(0, 40),
        tools,
        durationMs: durationMs || null,
        runtime,
        missing,
      };
    });
    // A covering decision names the newer message: the rows it covered join
    // that message's group.
    const covering = new Set(rounds.map((round) => round.group).filter((group) => group?.startsWith('seq:')));
    for (const round of rounds) {
      if (covering.has(`seq:${round.seq}`) && !round.group) round.group = `seq:${round.seq}`;
      // An earlier message of a batch without its own record was answered by
      // the decision on the batch's last one.
      if (round.decision === 'unrecorded' && round.group && round.group !== `seq:${round.seq}`) round.decision = 'covered';
    }
    const context = contextEstimate(reader);
    const currentEpoch = currentEpochOf(reader, router);
    return {
      rounds,
      nextBefore: more && page.length ? page[0].id : null,
      router,
      currentEpoch,
      context: context && (context.epoch == null || currentEpoch == null || context.epoch === currentEpoch) ? context : null,
    };
  });
}

// The router session now running: the setting the daemon keeps, else the
// newest epoch its journal has.
function currentEpochOf(reader, router) {
  if (router.epoch) return router.epoch;
  if (!reader.has('cognition_journal')) return null;
  return Number(reader.get('SELECT MAX(epoch) AS epoch FROM cognition_journal')?.epoch) || null;
}

// Lark writes a mention as @_user_N in the text and its name beside it.
function withMentions(text, mentionsJson) {
  const mentions = parseJson(mentionsJson ?? '[]', []);
  if (!Array.isArray(mentions) || !mentions.length) return text;
  return String(text ?? '').replace(/@_user_\d+/g, (key) => {
    const found = mentions.find((mention) => mention?.key === key);
    return found?.name ? `@${found.name}` : key;
  });
}

// Who sent each message, as the router was told: its input lines carry
// `msg=<id> … from=<name>` metadata. Read from the turns around the page.
function senderNames(reader, page) {
  const names = new Map();
  const wanted = new Set(page.map((row) => row.message_id).filter(Boolean));
  if (!wanted.size) return names;
  const rows = reader.all(`SELECT detail_json FROM activities
    WHERE kind IN ('agent.turn_started', 'agent.steered') AND id >= ? AND id <= ? ORDER BY id`,
  page[0].id, page.at(-1).id + 2_000);
  for (const row of rows) {
    const input = parseJson(row.detail_json, {}).input;
    if (typeof input !== 'string') continue;
    for (const match of input.matchAll(/\[[^\]\n]*\bmsg=(\S+)[^\]\n]*\bfrom=([^\]\s]+)[^\]\n]*\]/g)) {
      if (wanted.has(match[1]) && !names.has(match[1])) names.set(match[1], match[2].slice(0, 64));
    }
    if (names.size === wanted.size) break;
  }
  return names;
}

// The last completed router turn's input against its window: an estimate, and
// only where the runtime reports both (Codex does).
function contextEstimate(reader) {
  const row = reader.get(`SELECT detail_json, occurred_at_ms FROM activities
    WHERE kind = 'agent.turn_completed' ORDER BY id DESC LIMIT 1`);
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

function taskSummary(row) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    runtime: row.runtime,
    // '' or NULL: the runtime CLI's own default.
    model: row.model || null,
    effort: row.effort || null,
    requester: row.requester_name,
    turns: row.turns,
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
    endedAt: row.ended_at_ms,
  };
}

// Tasks: every live task and the most recent ended ones.
export function readTasks(agent, { limit = 60 } = {}) {
  return withDatabase(agent, (reader) => {
    if (!reader.has('tasks')) return { enabled: agent.scheduler === 'workers', tasks: [] };
    const rows = reader.all(`
      SELECT * FROM tasks WHERE status NOT IN ('done','blocked','dropped','failed','stopped')
      UNION ALL
      SELECT * FROM (SELECT * FROM tasks WHERE status IN ('done','blocked','dropped','failed','stopped')
        ORDER BY updated_at_ms DESC LIMIT ?)
      ORDER BY updated_at_ms DESC`, limit);
    return { enabled: agent.scheduler === 'workers', tasks: rows.map(taskSummary) };
  });
}

const TASK_ID = /^t\d{1,6}$/;

export function readTask(agent, taskId) {
  if (!TASK_ID.test(taskId)) return null;
  return withDatabase(agent, (reader) => {
    if (!reader.has('tasks')) return null;
    const task = reader.get('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!task) return null;
    const rounds = reader.has('task_rounds')
      ? reader.all('SELECT round, requester_name, opened_at_ms, ended_at_ms, outcome, reopened_from FROM task_rounds WHERE task_id = ? ORDER BY round', taskId)
      : [];
    const inputs = reader.all('SELECT id, role, text, created_at_ms, delivered_at_ms FROM task_inputs WHERE task_id = ? ORDER BY id', taskId);
    const reports = reader.all('SELECT r.id, r.state, r.summary, r.draft, r.question, r.created_at_ms, r.relayed_at_ms, d.settled_at_ms, d.settled_by '
      + 'FROM task_reports r LEFT JOIN task_report_deliveries d ON d.report_id = r.id WHERE r.task_id = ? ORDER BY r.id', taskId);
    const activity = reader.has('activities') ? reader.all(`
      SELECT kind, title, summary, occurred_at_ms FROM activities
      WHERE kind IN (${Object.keys(TIMELINE_LABELS).map(() => '?').join(',')})
        AND (detail_json LIKE ? OR summary LIKE ?) ORDER BY id`, ...Object.keys(TIMELINE_LABELS),
    `%"task":"${taskId}"%`, `${taskId} %`) : [];
    const timeline = activity.map((row) => ({
      kind: row.kind,
      label: TIMELINE_LABELS[row.kind] ?? row.title,
      detail: row.kind === 'task.reported' ? row.summary.replace(`${taskId} `, '') : '',
      at: row.occurred_at_ms,
    }));
    for (const report of reports) {
      if (report.settled_at_ms && report.state !== 'progress') {
        timeline.push({ kind: 'task.delivered', label: report.settled_by === 'unrelayed' ? 'Router 未转发结果' : '结果已送达', detail: '', at: report.settled_at_ms });
      }
    }
    timeline.sort((a, b) => a.at - b.at);
    const finalReport = [...reports].reverse().find((report) => report.state !== 'progress') ?? null;
    const request = inputs.find((input) => input.role !== 'context') ?? null;
    return {
      ...taskSummary(task),
      note: clip(task.note, 2_000),
      request: request ? clip(request.text, 6_000) : '',
      summary: clip(task.summary, 4_000),
      draft: clip(task.draft, 6_000),
      question: clip(task.question, 2_000),
      artifacts: parseJson(task.artifacts_json, []).filter((item) => typeof item === 'string').slice(0, 20),
      rounds: rounds.map((round) => ({
        round: round.round,
        requester: round.requester_name,
        openedAt: round.opened_at_ms,
        endedAt: round.ended_at_ms,
        outcome: round.outcome,
      })),
      inputs: inputs.map((input) => ({ role: input.role, text: clip(input.text, 2_000), at: input.created_at_ms, deliveredAt: input.delivered_at_ms })),
      reports: reports.map((report) => ({
        state: report.state,
        summary: clip(report.summary, 2_000),
        at: report.created_at_ms,
        settledAt: report.settled_at_ms ?? null,
      })),
      finalReport: finalReport ? { state: finalReport.state, draft: clip(finalReport.draft, 6_000), at: finalReport.created_at_ms } : null,
      timeline,
      hasSession: Boolean(task.native_session),
    };
  });
}

const TIMELINE_LABELS = {
  'task.created': '创建任务',
  'task.turn_started': 'Worker 开始执行',
  'task.turn_completed': 'Worker 完成一轮',
  'task.reported': 'Worker 提交结果',
  'task.reopened': '任务重新打开',
  'task.ended': '任务结束',
  'task.runtime_switched': '切换 Worker Runtime',
};

// A task's worker session, as far as its runtime's session file still holds it.
export function readTaskSession(agent, taskId, { env = agent.sessionEnv ?? process.env } = {}) {
  if (!TASK_ID.test(taskId)) return null;
  const task = withDatabase(agent, (reader) => (reader.has('tasks')
    ? reader.get('SELECT id, runtime, native_session FROM tasks WHERE id = ?', taskId) : null));
  if (!task) return null;
  if (!task.native_session) return { runtime: task.runtime, state: 'none', entries: [] };
  const file = sessionFile({ dataDir: agent.dataDir }, env, task.runtime, task.id, task.native_session);
  if (!file) return { runtime: task.runtime, state: 'missing', entries: [] };
  const entries = recentTranscript(file, task.runtime, {
    entries: 40, entryChars: 2_000, toolChars: 160, inputChars: 2_000, chars: 40_000,
  });
  return {
    runtime: task.runtime,
    state: entries.length ? 'ok' : 'unsupported',
    entries,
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
      label: RUNTIME_LABELS[id] ?? id,
      current: id === router.runtime,
      available: Boolean(availability[id]?.available),
      model: reader.setting(`${id}_model`),
      effort: reader.setting(`${id}_effort`),
    }));
    return {
      basics: basics(agent, env),
      router: { ...router, label: router.runtime ? RUNTIME_LABELS[router.runtime] ?? router.runtime : null },
      worker: worker ? { ...worker, label: worker.runtime ? RUNTIME_LABELS[worker.runtime] ?? worker.runtime : null } : null,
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

// ---------------------------------------------------------------- Chats
// What each chat looks like from this instance: the messages its connectors
// delivered (connector_events) and what the bot sent there (outbox). Only what
// the bot received or sent is here, not the chat's full history.

const CHAT_PARAM = /^[A-Za-z0-9_:.@-]{1,160}$/;
const WEEK_MS = 7 * 86_400_000;
const SENT_STATES = ['SENT', 'UNCERTAIN'];
const SAY_ACTIONS = ['message.send', 'message.reply'];

export function validChatId(value) {
  return typeof value === 'string' && CHAT_PARAM.test(value);
}

function eventTime(columns) {
  const parts = ['create_time_ms', 'received_at_ms'].filter((name) => columns.has(name));
  return parts.length ? `COALESCE(${parts.join(', ')})` : 'NULL';
}

// A message as people would read it: mentions by name, media as a label.
const MEDIA_LABELS = {
  image: '[图片]', file: '[文件]', sticker: '[表情]', media: '[视频]', audio: '[语音]',
  merge_forward: '[合并转发]', share_chat: '[群名片]', share_user: '[个人名片]', video_chat: '[视频会议]',
  general_calendar: '[日程]', share_calendar_event: '[日程]', vote: '[投票]',
};
// A card arrives as its JSON: keep the words people see on it.
function cardText(content) {
  const card = parseJson(content, null);
  if (!card || typeof card !== 'object') return null;
  const words = [];
  const walk = (node, depth) => {
    if (depth > 12 || words.length > 60) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'content' || key === 'text') && typeof value === 'string') words.push(value);
      else if (typeof value === 'object') walk(value, depth + 1);
    }
  };
  walk(card, 0);
  return words.join('\n').replace(/\[image image_key=[^\]]*\]/g, '[图片]').trim();
}

function messageText(row) {
  if (row.message_type === 'interactive') {
    const content = String(row.content ?? '');
    const start = content.indexOf('{');
    const words = start >= 0 ? cardText(content.slice(start)) : null;
    if (words !== null) {
      const title = content.slice(0, start).replace(/\[图片\]|请升级至最新版本客户端，以查看内容/g, '').trim();
      return clip((['[卡片]', title].filter(Boolean).join(' ') + (words ? `\n${words}` : '')).replace(/\[image image_key=[^\]]*\]/g, '[图片]'), 2_000);
    }
  }
  const text = withMentions(row.content ?? '', row.mentions_json)
    .replace(/\[image image_key=[^\]]*\]/g, '[图片]')
    .replace(/\[(file|media|audio|sticker) [a-z_]+_key=[^\]]*\]/g, (_, kind) => MEDIA_LABELS[kind] ?? '[附件]');
  return clip(text.trim() || MEDIA_LABELS[row.message_type] || '', 2_000);
}

// Names come from the router's input lines ([… msg=om_x … from=Ada …]); the
// database keeps only sender ids.
function namesFromTurns(reader, chatId, { since = null, until = null, limit = 400 } = {}) {
  const byMessage = new Map();
  if (!reader.has('activities')) return byMessage;
  const range = [since != null ? 'AND occurred_at_ms >= ?' : '', until != null ? 'AND occurred_at_ms <= ?' : ''].join(' ');
  const rows = reader.all(`SELECT detail_json FROM activities
    WHERE kind IN ('agent.turn_started', 'agent.steered') AND detail_json LIKE ? ${range}
    ORDER BY id DESC LIMIT ?`, `%chat=${chatId}%`, ...[since, until].filter((value) => value != null), limit);
  const line = new RegExp(`\\[chat=${chatId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[^\\]\\n]*\\]`, 'g');
  for (const row of rows) {
    const input = parseJson(row.detail_json, {}).input;
    if (typeof input !== 'string') continue;
    for (const [meta] of input.matchAll(line)) {
      const msg = /\bmsg=(\S+)/.exec(meta)?.[1];
      const from = /\bfrom=([^\]\s]+)/.exec(meta)?.[1];
      if (msg && from && !byMessage.has(msg)) byMessage.set(msg, from.slice(0, 64));
    }
  }
  return byMessage;
}

// Every chat this instance has heard from or spoken in, newest first.
export function readChats(agent, { now = Date.now() } = {}) {
  return withDatabase(agent, (reader) => {
    const columns = columnSet(reader, 'connector_events');
    if (!columns.has('chat_id')) return { chats: [], sources: {} };
    const at = eventTime(columns);
    const created = columns.has('kind') ? "AND kind = 'message.created'" : '';
    const inbound = reader.all(`
      SELECT chat_id, MAX(chat_type) AS chat_type, MAX(source) AS source, COUNT(*) AS n,
             SUM(CASE WHEN ${at} >= ? THEN 1 ELSE 0 END) AS week, MAX(seq) AS last_seq, MAX(${at}) AS last_at
      FROM connector_events WHERE chat_id IS NOT NULL ${created} GROUP BY chat_id`, now - WEEK_MS);
    const outColumns = columnSet(reader, 'outbox');
    const sentAt = outColumns.has('sent_at_ms') ? 'COALESCE(sent_at_ms, created_at_ms)' : 'created_at_ms';
    const outbound = outColumns.has('chat_id') && outColumns.has('created_at_ms') ? reader.all(`
      SELECT chat_id, MAX(connector) AS source, COUNT(*) AS n, SUM(CASE WHEN ${sentAt} >= ? THEN 1 ELSE 0 END) AS week,
             MAX(${sentAt}) AS last_at, MAX(id) AS last_id
      FROM outbox WHERE chat_id IS NOT NULL AND action IN ('message.send', 'message.reply') AND status IN ('SENT', 'UNCERTAIN')
      GROUP BY chat_id`, now - WEEK_MS) : [];
    const lastIn = new Map(inbound.length ? reader.all(`
      SELECT seq, content, message_type, mentions_json FROM connector_events
      WHERE seq IN (${inbound.map(() => '?').join(',')})`, ...inbound.map((row) => row.last_seq)).map((row) => [row.seq, row]) : []);
    const lastOut = new Map(outbound.length ? reader.all(`SELECT id, payload_json FROM outbox WHERE id IN (${outbound.map(() => '?').join(',')})`,
      ...outbound.map((row) => row.last_id)).map((row) => [row.id, row]) : []);
    const names = new Map(reader.has('chat_sources')
      ? reader.all('SELECT chat_id, chat_type, name FROM chat_sources').map((row) => [row.chat_id, row]) : []);
    const chats = new Map();
    for (const row of inbound) {
      const last = lastIn.get(row.last_seq);
      chats.set(row.chat_id, {
        id: row.chat_id,
        source: row.source ?? null,
        type: row.chat_type ?? names.get(row.chat_id)?.chat_type ?? null,
        name: names.get(row.chat_id)?.name ?? null,
        received: row.n,
        sent: 0,
        week: row.week ?? 0,
        lastAt: row.last_at,
        preview: last ? clip(messageText(last).replace(/\s+/g, ' '), 120) : '',
        previewFromBot: false,
      });
    }
    for (const row of outbound) {
      const chat = chats.get(row.chat_id) ?? {
        id: row.chat_id, source: row.source ?? null, type: names.get(row.chat_id)?.chat_type ?? null,
        name: names.get(row.chat_id)?.name ?? null, received: 0, sent: 0, week: 0, lastAt: null, preview: '', previewFromBot: false,
      };
      chat.sent = row.n;
      chat.week += row.week ?? 0;
      if (row.last_at != null && (chat.lastAt == null || row.last_at > chat.lastAt)) {
        chat.lastAt = row.last_at;
        chat.preview = clip(outboxText(parseJson(lastOut.get(row.last_id)?.payload_json ?? '', {})).replace(/\s+/g, ' '), 120);
        chat.previewFromBot = true;
      }
      chats.set(row.chat_id, chat);
    }
    // A private chat has no name of its own: it is the person on the other side.
    for (const chat of chats.values()) {
      if (chat.type === 'p2p' && !chat.name) chat.peer = [...namesFromTurns(reader, chat.id, { limit: 40 }).values()][0] ?? null;
    }
    const list = [...chats.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
    const sources = {};
    for (const chat of list) {
      const key = chat.source ?? 'unknown';
      const entry = sources[key] ??= { groups: 0, direct: 0, documents: 0, week: 0, lastAt: null };
      if (chat.type === 'p2p') entry.direct += 1;
      else if (chat.type === 'doc_comment') entry.documents += 1;
      else entry.groups += 1;
      entry.week += chat.week;
      if (chat.lastAt != null && (entry.lastAt == null || chat.lastAt > entry.lastAt)) entry.lastAt = chat.lastAt;
    }
    return { chats: list, sources };
  });
}

// One chat's messages, newest page last. `before` pages back by time.
export function readChat(agent, chatId, { before = null, limit = 50 } = {}) {
  if (!validChatId(chatId)) return null;
  return withDatabase(agent, (reader) => {
    const columns = columnSet(reader, 'connector_events');
    if (!columns.has('chat_id')) return null;
    const at = eventTime(columns);
    const has = (name) => columns.has(name);
    const inbound = reader.all(`
      SELECT seq, message_id, sender_id, sender_type, content, message_type, mentions_json,
             ${has('thread_id') ? 'thread_id' : 'NULL AS thread_id'}, ${has('chat_type') ? 'chat_type' : 'NULL AS chat_type'},
             ${has('source') ? 'source' : 'NULL AS source'}, ${at} AS at
      FROM connector_events WHERE chat_id = ? ${has('kind') ? "AND kind = 'message.created'" : ''}
        ${before != null ? `AND ${at} < ?` : ''}
      ORDER BY seq DESC LIMIT ?`, chatId, ...(before != null ? [before] : []), limit + 1);
    const outColumns = columnSet(reader, 'outbox');
    const canOut = outColumns.has('chat_id') && outColumns.has('created_at_ms');
    const sentAt = outColumns.has('sent_at_ms') ? 'COALESCE(sent_at_ms, created_at_ms)' : 'created_at_ms';
    const outbound = canOut ? reader.all(`
      SELECT id, action, payload_json, status, ${outColumns.has('remote_message_id') ? 'remote_message_id' : 'NULL AS remote_message_id'},
             ${sentAt} AS at
      FROM outbox WHERE chat_id = ? AND action IN (${SAY_ACTIONS.map(() => '?').join(',')})
        AND status IN (${SENT_STATES.map(() => '?').join(',')}) ${before != null ? `AND ${sentAt} < ?` : ''}
      ORDER BY id DESC LIMIT ?`, chatId, ...SAY_ACTIONS, ...SENT_STATES, ...(before != null ? [before] : []), limit + 1) : [];
    const known = reader.has('chat_sources') ? reader.get('SELECT chat_type, name FROM chat_sources WHERE chat_id = ?', chatId) : null;
    if (!inbound.length && !outbound.length && before == null && !known) return null;

    const merged = [
      ...inbound.map((row) => ({ kind: 'in', at: row.at ?? 0, order: row.seq, row })),
      ...outbound.map((row) => ({ kind: 'out', at: row.at ?? 0, order: row.id, row })),
    ].sort((a, b) => b.at - a.at || b.order - a.order);
    const more = merged.length > limit;
    const page = merged.slice(0, limit).reverse();

    // What the bot did to the messages on this page: reactions and recalls.
    const ids = page.filter((item) => item.kind === 'in' && item.row.message_id).map((item) => item.row.message_id);
    const remote = page.filter((item) => item.kind === 'out' && item.row.remote_message_id).map((item) => item.row.remote_message_id);
    const reactions = new Map();
    const recalled = new Set();
    if (canOut && (ids.length || remote.length)) {
      for (const row of reader.all(`SELECT action, payload_json FROM outbox
        WHERE chat_id = ? AND action IN ('message.react', 'message.retract') AND status = 'SENT'`, chatId)) {
        const payload = parseJson(row.payload_json, {});
        if (row.action === 'message.retract' && payload.message_id) recalled.add(payload.message_id);
        if (row.action === 'message.react' && payload.message_id && payload.emoji_type) {
          if (!reactions.has(payload.message_id)) reactions.set(payload.message_id, []);
          reactions.get(payload.message_id).push(String(payload.emoji_type).slice(0, 32));
        }
      }
    }
    const times = page.map((item) => item.at).filter(Boolean);
    const byMessage = page.length ? namesFromTurns(reader, chatId, {
      since: Math.min(...times) - 60_000, until: Math.max(...times) + 30 * 60_000, limit: 1_000 }) : new Map();
    const bySender = new Map();
    for (const item of page) {
      if (item.kind !== 'in') continue;
      const name = byMessage.get(item.row.message_id);
      if (name && item.row.sender_id && !bySender.has(item.row.sender_id)) bySender.set(item.row.sender_id, name);
    }
    const type = known?.chat_type ?? inbound.find((row) => row.chat_type)?.chat_type ?? null;
    const messages = page.map((item) => {
      const row = item.row;
      if (item.kind === 'out') {
        return {
          id: `out:${row.id}`,
          from: 'bot',
          at: item.at,
          text: clip(outboxText(parseJson(row.payload_json, {})), 4_000),
          reply: row.action === 'message.reply',
          uncertain: row.status === 'UNCERTAIN',
          recalled: Boolean(row.remote_message_id && recalled.has(row.remote_message_id)),
        };
      }
      return {
        id: `in:${row.seq}`,
        from: row.sender_type === 'app' || row.sender_type === 'bot' ? 'other-bot' : 'person',
        sender: byMessage.get(row.message_id) ?? bySender.get(row.sender_id) ?? null,
        senderId: row.sender_id ? String(row.sender_id).slice(-6) : null,
        at: item.at,
        text: messageText(row),
        messageType: row.message_type,
        thread: Boolean(row.thread_id),
        reactions: reactions.get(row.message_id) ?? [],
      };
    });
    const totals = reader.get(`SELECT COUNT(*) AS n FROM connector_events WHERE chat_id = ? ${has('kind') ? "AND kind = 'message.created'" : ''}`, chatId);
    return {
      id: chatId,
      source: inbound.find((row) => row.source)?.source ?? null,
      type,
      name: known?.name ?? null,
      peer: type === 'p2p' ? [...bySender.values()][0] ?? null : null,
      received: totals?.n ?? 0,
      botName: agent.displayName,
      messages,
      nextBefore: more && page.length ? page[0].at : null,
    };
  });
}

function ovConnection(agent, fetchImpl) {
  let config;
  try { config = readOVConfig(agent.ovConfig); } catch { return null; }
  try { return new OVConnection(config, { fetch: fetchImpl, timeoutMs: 5_000 }); } catch { return null; }
}

// OpenViking: is the server there and does it accept this instance's identity,
// and how far the router's session has been synced to it.
export async function readOpenViking(agent, { fetchImpl = globalThis.fetch } = {}) {
  const sync = withDatabase(agent, (reader) => {
    if (!reader.has('ov_session_sync')) return null;
    const row = reader.get('SELECT epoch, session_id, uri, synced_seq, pending_seq, finalized_seq FROM ov_session_sync ORDER BY epoch DESC LIMIT 1');
    const latest = reader.has('cognition_journal') ? Number(reader.get('SELECT MAX(seq) AS seq FROM cognition_journal')?.seq ?? 0) : null;
    return row ? {
      epoch: row.epoch,
      uri: row.uri,
      syncedSeq: row.synced_seq,
      pendingSeq: row.pending_seq,
      latestSeq: latest,
      behind: latest != null ? Math.max(0, latest - row.synced_seq) : null,
    } : null;
  });
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', sync };
  let reachable = false;
  try {
    await client.json('/health');
    reachable = true;
    await client.json('/api/v1/system/status');
    return { state: 'ok', sync };
  } catch (error) {
    const status = Number(error?.httpStatus ?? 0);
    if (reachable && status >= 400 && status < 500) return { state: 'unauthorized', sync };
    return { state: reachable ? 'error' : 'unreachable', sync };
  }
}

export async function searchOpenViking(agent, query, { fetchImpl = globalThis.fetch } = {}) {
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', hits: [] };
  try {
    const { result } = await client.json('/api/v1/search/find', { query: String(query).slice(0, 500), limit: 20 });
    const hits = [];
    for (const [type, category] of [['memory', 'memories'], ['resource', 'resources'], ['skill', 'skills']]) {
      for (const entry of result?.[category] ?? []) {
        if (!entry?.uri) continue;
        hits.push({ type, uri: String(entry.uri), score: Number(entry.score ?? 0), abstract: clip(entry.abstract || entry.overview || '', 600) });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return { state: 'ok', hits };
  } catch {
    return { state: 'error', hits: [] };
  }
}

// A timer as SQLite stores it (snake_case columns) or as the OpenViking state
// file does (camelCase fields).
function timerView(row) {
  const pick = (snake, camel) => row[snake] ?? row[camel] ?? null;
  const schedule = typeof row.schedule_json === 'string' ? parseJson(row.schedule_json, {}) : (row.schedule ?? {});
  const delivery = typeof row.delivery_json === 'string' ? parseJson(row.delivery_json, {}) : (row.delivery ?? {});
  return {
    id: pick('timer_id', 'timerId'),
    title: row.title,
    text: clip(row.text, 4_000),
    timezone: row.timezone,
    nextRunAt: pick('next_run_at_ms', 'nextRunAtMs'),
    schedule,
    maxRuns: pick('max_runs', 'maxRuns'),
    runCount: pick('run_count', 'runCount') ?? 0,
    lastRunAt: pick('last_run_at_ms', 'lastRunAtMs'),
    createdAt: pick('created_at_ms', 'createdAtMs'),
    delivery: delivery?.mode === 'chat'
      ? { mode: 'chat', source: delivery.source ?? null, chatId: delivery.chat_id ?? null }
      : { mode: 'owner' },
  };
}

// Timers: kept in the instance's database (timerStorage sqlite) or, by
// default, in its OpenViking resources.
// A timer that posts to a chat names the chat, where this instance knows it.
function withChatNames(agent, result) {
  const ids = [...new Set(result.timers.map((timer) => timer.delivery.chatId).filter(Boolean))];
  if (!ids.length) return result;
  let names = new Map();
  try {
    names = withDatabase(agent, (reader) => new Map(reader.has('chat_sources')
      ? reader.all(`SELECT chat_id, chat_type, name FROM chat_sources WHERE chat_id IN (${ids.map(() => '?').join(',')})`, ...ids)
        .map((row) => [row.chat_id, row]) : []));
  } catch {}
  for (const timer of result.timers) {
    const known = timer.delivery.chatId ? names.get(timer.delivery.chatId) : null;
    if (known) Object.assign(timer.delivery, { chatName: known.name ?? null, chatType: known.chat_type ?? null });
  }
  return result;
}

export async function readTimers(agent, options = {}) {
  return withChatNames(agent, await readTimerList(agent, options));
}

async function readTimerList(agent, { fetchImpl = globalThis.fetch } = {}) {
  const local = withDatabase(agent, (reader) => (reader.has('timers')
    ? reader.all('SELECT * FROM timers ORDER BY next_run_at_ms') : null));
  if (agent.timerStorage === 'sqlite' || (local && local.length)) {
    if (!local) return { storage: 'sqlite', state: 'ok', timers: [] };
    return { storage: 'sqlite', state: 'ok', timers: local.map(timerView) };
  }
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { storage: 'ov', state: 'not_configured', timers: [] };
  const uri = `viking://~/resources/superagent/${agent.id}/timers-state.json`;
  try {
    const { result } = await client.json(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true`);
    const state = parseJson(result, null);
    if (!state || !Array.isArray(state.timers)) return { storage: 'ov', state: 'error', timers: [] };
    return {
      storage: 'ov',
      state: 'ok',
      timers: state.timers.map(timerView).sort((a, b) => a.nextRunAt - b.nextRunAt),
    };
  } catch (error) {
    if (Number(error?.httpStatus) === 404) return { storage: 'ov', state: 'ok', timers: [] };
    return { storage: 'ov', state: 'error', timers: [] };
  }
}

// Activity trace: the daemon's activities journal, row by row, for the page
// that shows what the router did in each turn (thinking, tool calls, notes,
// deliveries). The page groups rows into turns; this only reads and trims.
const ACTIVITY_PAGE = 200;
const ACTIVITY_FOCUS_MAX = 800;
const ACTIVITY_TEXT_CHARS = 6_000;
const ACTIVITY_HIDDEN = ['message.duplicate', 'agent.tool_waiting', 'agent.ov_plugin_loaded'];

function trimDetail(value, depth = 0) {
  if (typeof value === 'string') return clip(value, ACTIVITY_TEXT_CHARS);
  if (Array.isArray(value)) return depth > 3 ? [] : value.slice(0, 50).map((item) => trimDetail(item, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 3) return {};
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, trimDetail(item, depth + 1)]));
  }
  return value;
}

function chatOfConversation(convKey) {
  const key = parseJson(convKey ?? '', null);
  return Array.isArray(key) && typeof key[3] === 'string' ? { source: key[0], chatId: key[3] } : null;
}

function activityView(row, chats, names) {
  const detail = parseJson(row.detail_json, {}) ?? {};
  const chat = chatOfConversation(row.conv_key) ?? chats.get(row.inbound_seq) ?? null;
  const known = chat ? names.get(chat.chatId) : null;
  return {
    id: row.id,
    kind: row.kind,
    category: row.category,
    severity: row.severity,
    title: row.title,
    summary: clip(row.summary, ACTIVITY_TEXT_CHARS),
    status: row.status,
    inboundSeq: row.inbound_seq,
    outboxId: row.outbox_id,
    sourceType: row.source_type,
    sourceName: known?.name ?? row.source_name ?? null,
    chatId: chat?.chatId ?? null,
    source: chat?.source ?? null,
    at: row.occurred_at_ms,
    detail: trimDetail(detail),
  };
}

// The id window of the turn that took `seq` up: from its message to the turn
// that finished with it in its batch (or the newest row while it still runs).
function focusWindow(reader, seq) {
  const first = reader.get(`SELECT MIN(id) AS id FROM activities WHERE inbound_seq = ?`, seq)?.id;
  if (first == null) return null;
  const ends = reader.all(`
    SELECT id, inbound_seq, detail_json FROM activities
    WHERE kind = 'agent.turn_completed' AND id > ? ORDER BY id LIMIT 40`, first);
  const end = ends.find((row) => row.inbound_seq === seq
    || (parseJson(row.detail_json, {})?.inboundSeqs ?? []).map(Number).includes(seq));
  // The turn that ended it may have started on an earlier message (a steer):
  // start from that turn.
  const start = end ? reader.get(`
    SELECT MAX(id) AS id FROM activities WHERE kind = 'agent.turn_started' AND id < ?`, end.id)?.id : null;
  const from = Math.min(first, start ?? first);
  return { from, to: end?.id ?? null };
}

export function readActivity(agent, { before = null, after = null, seq = null, limit = ACTIVITY_PAGE } = {}) {
  return withDatabase(agent, (reader) => {
    if (!reader.has('activities')) return { activities: [], nextBefore: null, focus: null };
    const hidden = `kind NOT IN (${ACTIVITY_HIDDEN.map(() => '?').join(',')})`;
    let rows;
    let focus = null;
    let nextBefore = null;
    if (seq != null) {
      focus = focusWindow(reader, seq);
      if (!focus) return { activities: [], nextBefore: null, focus: { seq, missing: true } };
      rows = reader.all(`
        SELECT * FROM activities WHERE id >= ? AND (? IS NULL OR id <= ?) AND ${hidden}
        ORDER BY id LIMIT ?`, focus.from, focus.to, focus.to, ...ACTIVITY_HIDDEN, ACTIVITY_FOCUS_MAX);
      focus = { seq, ...focus, truncated: rows.length >= ACTIVITY_FOCUS_MAX };
    } else if (after != null) {
      rows = reader.all(`SELECT * FROM activities WHERE id > ? AND ${hidden} ORDER BY id LIMIT ?`,
        after, ...ACTIVITY_HIDDEN, limit);
    } else {
      const page = reader.all(`
        SELECT * FROM activities WHERE (? IS NULL OR id < ?) AND ${hidden}
        ORDER BY id DESC LIMIT ?`, before, before, ...ACTIVITY_HIDDEN, limit + 1);
      if (page.length > limit) nextBefore = page[limit - 1].id;
      rows = page.slice(0, limit).reverse();
    }
    const seqs = [...new Set(rows.map((row) => row.inbound_seq).filter((value) => value != null))];
    const eventColumns = columnSet(reader, 'connector_events');
    const chats = new Map(seqs.length && eventColumns.has('chat_id') ? reader.all(`
      SELECT seq, chat_id, source FROM connector_events WHERE seq IN (${seqs.map(() => '?').join(',')})`, ...seqs)
      .filter((row) => row.chat_id).map((row) => [row.seq, { chatId: row.chat_id, source: row.source }]) : []);
    const names = new Map(reader.has('chat_sources')
      ? reader.all('SELECT chat_id, chat_type, name FROM chat_sources WHERE name IS NOT NULL').map((row) => [row.chat_id, row]) : []);
    return {
      activities: rows.map((row) => activityView(row, chats, names)),
      nextBefore,
      focus,
    };
  });
}
