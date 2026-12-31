// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { formatCognitionJournalLine } from './cognition.mjs';
import { safeError } from './logger.mjs';
import { OVConnection, OVUnavailableError, OV_HTTP_STATUS, readOVConfig } from './ov-connection.mjs';
import { leaveOwnerNotice } from './owner-notices.mjs';
import { estimateTokens } from './token-estimate.mjs';

// A commit keeps the newest complete turns, up to RETAINED_TOKENS, live as raw
// messages and runs once COMMIT_TOKENS more are pending, so the live session
// fits the context read whole.
const RETAINED_TOKENS = 24_000;
const COMMIT_TOKENS = 24_000;
const CONTEXT_TOKENS = RETAINED_TOKENS + COMMIT_TOKENS;

// The identity of a sync row from before rows were bound whose session this
// connection did not find as its own (bindIdentity).
const FOREIGN = 'foreign';
const TASK_OPERATIONS = { create_session: 'create_session', append: 'add_message', commit: 'session_commit' };
// How often a sync that runs long says how far it is.
const PROGRESS_MS = 30_000;

// What the owner answered `ovsa setup` when the instance moved to another
// OpenViking, left in the data directory until the daemon has acted on it:
// { identity, history: 'from-now' | 'all' } (switchAnswer).
export const OV_SWITCH_FILE = 'ov-switch.json';

export class OVSessionTaskError extends Error {
  constructor(code, { terminal = false, alreadyExists = false } = {}) {
    // Task bodies may contain credentials or private messages. Expose a stable
    // business error code, never the untrusted error message/body.
    super(`OpenViking session task ${code}`);
    this.name = 'OVSessionTaskError';
    this.code = code;
    this.terminal = terminal;
    this.alreadyExists = alreadyExists;
  }
}

const validateSession = (session, id) => {
  if (session?.session_id !== id || typeof session.uri !== 'string' || !session.uri.startsWith('viking://')) {
    throw new Error('OV returned an invalid session identity');
  }
  return session;
};

// No response and no timeout: OV was not reached, so any other request fails
// as well. One request that ran out of time says nothing about the others.
const unreachable = (error) => error instanceof OVUnavailableError && error.httpStatus === undefined && !error.timedOut;

// OV releases up to v0.4.23, the hosted service among them, still write
// Working Memory at every commit, and the daemon leaves OV's settings alone.
// It only ever grows, so none of it is passed on; history is raw messages.
// In /context it is `latest_archive_overview`, plus a `checkpoint` message
// after a turn whose earlier part was archived; in the archive directory it
// is `.overview.md` / `.abstract.md`, and checkpoints in `.meta.json`.
export function withoutWorkingMemory({ latest_archive_overview: _overview, pre_archive_abstracts: _abstracts, ...context }) {
  return { ...context, messages: context.messages?.filter(({ message_kind: kind }) => kind !== 'checkpoint') };
}

// How OV reads a journal line. Something someone sent is a user line, whoever
// sent it: the line's `from=` names the speaker. No peer is attached: the
// instance is the OV user, and every collaboration lands in its own events.
// The agent's deliveries and its own reminders (an event without a sender)
// are assistant lines: context, never anyone's words.
export function ovAttribution(item) {
  if (item.kind !== 'inbound') return { role: 'assistant' };
  const event = item.metadata?.event;
  if (event && !event.actor) return { role: 'assistant' };
  return { role: 'user' };
}

// The memory types extraction may write from the conversation. Left out:
// - preferences: extraction picks whose a preference is from names, so it
//   merges namesakes and edits one person's file with another's request. The
//   Core writes them instead, into the sender's own directory, when the agent
//   calls openviking_remember (ov-person.mjs); this also keeps a later commit
//   from extracting the same request a second time.
// - the agent's own soul and identity: a line that talks the agent into a new
//   name or a global rule would otherwise rewrite who it is (OpenViking SuperAgent's name
//   comes from its configuration, its soul is a file in OpenViking that it
//   rewrites only when the owner asks, and the owner's standing rules are the
//   owner's preferences).
// These exist in every OV release that has memory_policy, so a commit never
// fails on an unknown type.
export const OV_MEMORY_TYPES = Object.freeze(['profile', 'entities', 'events']);

// Daemon control lines (slash commands and their notices) steer the runtime;
// they are neither history worth recalling nor anyone's words.
const syncsToOV = (row) => row.kind !== 'control';

// OV owns archives and memory. SQLite retains the transport cursor/intent
// here; cognition_journal is the durable delivery ledger, the sync outbox and
// the recent history a fresh session opens with (cognition.mjs).
export class OVSessionClient extends OVConnection {
  constructor(configPath, options) {
    super(readOVConfig(configPath), options);
    this.namespace = null;
    this.taskTimeoutMs = options?.taskTimeoutMs ?? this.timeoutMs;
    this.taskPollMs = options?.taskPollMs ?? 200;
  }

  // Also settles which namespace this connection writes to (OVConnection
  // identity()).
  async check() {
    const { health, namespace } = await this.identity();
    this.namespace = namespace;
    return health;
  }

  async request(route, body) {
    const response = await this.json(`/api/v1${route}`, body);
    // A 202 write cannot silently become a successful synchronous append if a
    // buggy server omits accepted/task_id. Preserve it as unresolved acceptance.
    return response[OV_HTTP_STATUS] === 202 && body !== undefined
      ? { ...response.result, accepted: true } : response.result;
  }

  async create(sessionId, options = {}) {
    const result = await this.write('create_session', sessionId, '/sessions', { session_id: sessionId, auto_commit_policy: {
      pending_token_threshold: 0, message_count_threshold: 0, idle_timeout_seconds: 0,
    }, memory_policy: { memory_types: [...OV_MEMORY_TYPES] } }, options);
    return validateSession(result, sessionId);
  }
  append(sessionId, message, options) {
    return this.write('append', sessionId, `/sessions/${encodeURIComponent(sessionId)}/messages`, message, options);
  }

  // Responses, not URL/version switches, select the protocol. A pre-generated
  // URI in an acceptance still does not prove execution. Persist before polling.
  async write(operation, sessionId, route, body, { pending, onAccepted = () => {}, stopped = () => false } = {}) {
    const result = pending ?? await this.request(route, body);
    if (result?.accepted !== true) return result;
    // Even malformed acceptance is an ambiguous write: retain it rather than
    // submitting again on every idle checkpoint.
    if (!pending) onAccepted(result);
    if (typeof result.task_id !== 'string' || !result.task_id.trim()
      || (result.session_id != null && result.session_id !== sessionId)
      || (result.operation != null && result.operation !== TASK_OPERATIONS[operation])) {
      throw new OVSessionTaskError('PROTOCOL_ERROR');
    }
    const task = await this.waitForTask(result.task_id, sessionId, stopped, operation);
    if (operation === 'create_session') return this.request(`/sessions/${encodeURIComponent(sessionId)}`);
    return task.result;
  }

  async waitForTask(taskId, sessionId, stopped, operation) {
    const deadline = Date.now() + this.taskTimeoutMs;
    while (true) {
      if (stopped()) throw new Error('OV sync stopped');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new OVSessionTaskError('RESULT_UNKNOWN');
      let task;
      try {
        task = (await this.json(`/api/v1/tasks/${encodeURIComponent(taskId)}`, undefined,
          { timeoutMs: Math.min(this.timeoutMs, remaining) })).result;
      } catch (error) {
        if (error.httpStatus === 404) throw new OVSessionTaskError('TASK_NOT_FOUND');
        throw error;
      }
      if (stopped()) throw new Error('OV sync stopped');
      if (task?.task_id !== taskId || typeof task.status !== 'string'
        || (task.resource_id != null && task.resource_id !== sessionId
          && !String(task.resource_id).endsWith(`/sessions/${sessionId}`))) {
        throw new OVSessionTaskError('PROTOCOL_ERROR');
      }
      if (task.task_type != null && task.task_type !== TASK_OPERATIONS[operation]) {
        throw new OVSessionTaskError('PROTOCOL_ERROR');
      }
      // Commit archiving and memory extraction are distinct stages. The Core
      // archived:true result means the archive is durable even if its extraction
      // Task is still consuming. Access acceptance alone never carries this proof.
      if (task.status === 'completed' || (operation === 'commit' && task.result?.archived === true)) return task;
      if (['failed', 'cancelled'].includes(task.status)) {
        const detail = task.error;
        const alreadyExists = detail?.code === 'ALREADY_EXISTS'
          || /(?:resource|session).*already exists/i.test(typeof detail === 'string' ? detail : detail?.message ?? '');
        const code = alreadyExists ? 'ALREADY_EXISTS'
          : (typeof detail?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(detail.code) ? detail.code : 'FAILED');
        throw new OVSessionTaskError(code, { terminal: true, alreadyExists });
      }
      if (!['submitted', 'pending', 'consuming', 'running'].includes(task.status)) {
        throw new OVSessionTaskError('PROTOCOL_ERROR');
      }
      await delay(Math.min(this.taskPollMs, Math.max(1, deadline - Date.now())));
    }
  }
  context(sessionId) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/context?token_budget=${CONTEXT_TOKENS}`);
  }
  // The turn count is OV's maximum, so only the token budget binds.
  commit(sessionId, { final = false, ...options } = {}) {
    return this.write('commit', sessionId, `/sessions/${encodeURIComponent(sessionId)}/commit`, final ? { keep_recent_count: 0 } : {
      retention_mode: 'turn_budget', keep_recent_turn_count: 10_000, retained_message_token_budget: RETAINED_TOKENS,
    }, options);
  }
  // An archive's original messages, read from storage. OV's archive API adds
  // the Working Memory where a release still writes one, and up to v0.4.23
  // answers 404 for an archive without it; it also skips archives still
  // being processed.
  async archive(sessionUri, archiveId) {
    const content = await this.read(`${sessionUri}/history/${encodeURIComponent(archiveId)}/messages.jsonl`, 0, -1);
    let messages;
    try {
      messages = String(content).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      // A parse error would quote the stored content.
      throw new Error('OV archive messages are malformed');
    }
    return { archive_id: archiveId, messages };
  }
  // Archive directories, without the Working Memory abstract OV lists them with.
  async archives(sessionUri) {
    const entries = await this.request(`/fs/ls?uri=${encodeURIComponent(`${sessionUri}/history`)}`);
    return (entries ?? []).map(({ abstract: _abstract, ...entry }) => entry);
  }
  // Search live and archived message files together. Never return summaries or tool results.
  async grep(sessionUri, pattern) {
    const limit = 256;
    const result = await this.request('/search/grep', {
      uri: sessionUri, pattern, case_insensitive: true, node_limit: limit, before_context: 2, after_context: 2,
    });
    if (!Array.isArray(result?.matches)) throw new Error('Invalid OpenViking search response');
    const isMessage = line => !/"message_kind"\s*:\s*"checkpoint"/.test(line.content ?? line);
    const matches = result.matches.filter(match => {
      const { uri } = match;
      if (typeof uri !== 'string' || !uri.startsWith(`${sessionUri}/`)) return false;
      const path = uri.slice(sessionUri.length + 1);
      if (!/^(?:history\/archive_[^/]+\/)?messages\.jsonl$/.test(path)) return false;
      return isMessage(match);
    }).map(({ uri, line, content, before_context, after_context }) => {
      const hit = { uri, line, content };
      if (Array.isArray(before_context)) hit.before_context = before_context.filter(isMessage);
      if (Array.isArray(after_context)) hit.after_context = after_context.filter(isMessage);
      return hit;
    });
    return { matches, truncated: result.truncated === true || result.matches.length >= limit };
  }
  read(uri, offset = 0, limit = 100) {
    return this.request(`/content/read?uri=${encodeURIComponent(uri)}&offset=${offset}&limit=${limit}&raw=true`);
  }
}

export class OVSessionContext {
  // `dataDir`: where `ovsa setup` leaves the owner's answer for a switch of
  // OpenViking (OV_SWITCH_FILE), and where notices for the owner go.
  constructor(store, client, logger, { dataDir = null } = {}) {
    this.store = store;
    this.client = client;
    this.logger = logger;
    this.dataDir = dataDir;
    this.barrier = Promise.resolve();
    // Retired epochs are finalized in a queue of their own (checkpoint).
    this.retiredBarrier = Promise.resolve();
    this.stopped = false;
    this.checked = new Map();
    // Per epoch, OV's pending tokens when last read plus those appended
    // since (commitAlong).
    this.unasked = new Map();
    // The namespace sync rows are bound to (bindIdentity), and the first epoch
    // seen under it: older epochs without a row are not this connection's.
    // `switchedAt`: the journal head when it replaced another identity.
    this.identity = null;
    this.switchedAt = null;
    this.firstEpoch = store.getCognitionState().epoch;
    store.db.exec(`CREATE TABLE IF NOT EXISTS ov_session_sync (
      epoch INTEGER PRIMARY KEY, session_id TEXT NOT NULL, uri TEXT,
      synced_seq INTEGER NOT NULL DEFAULT 0, pending_seq INTEGER
    )`);
    const columns = new Set(store.db.prepare('PRAGMA table_info(ov_session_sync)').all().map(({ name }) => name));
    if (!columns.has('identity')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN identity TEXT');
    if (!columns.has('finalized_seq')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN finalized_seq INTEGER NOT NULL DEFAULT -1');
    if (!columns.has('pending_task')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN pending_task TEXT');
    // How far OV has archived this session and when it last did (the console shows it).
    if (!columns.has('archived_seq')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN archived_seq INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('archived_at_ms')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN archived_at_ms INTEGER');
    // The journal head when a switch of OpenViking started this session:
    // rows through it were never sent here (the console counts from it).
    if (!columns.has('skipped_seq')) store.db.exec('ALTER TABLE ov_session_sync ADD COLUMN skipped_seq INTEGER NOT NULL DEFAULT 0');
    // Only sessions this daemon already bound to the active OV identity.
    store.ovSessionsThrough = (epoch) => this.identity
      ? store.db.prepare(`SELECT epoch, session_id, uri FROM ov_session_sync
          WHERE identity=? AND epoch<=? AND uri IS NOT NULL AND uri<>'' ORDER BY epoch DESC`).all(this.identity, epoch)
      : [];
    // The epoch's session in the namespace this connection writes to, once
    // it exists there; null before binding and for another connection's.
    // Recall and the archive tool use nothing else, so neither reaches into
    // another namespace nor creates a session there.
    store.ovSessionFor = (epoch) => {
      if (!this.identity) return null;
      const state = store.db.prepare('SELECT session_id, uri FROM ov_session_sync WHERE epoch=? AND identity=?')
        .get(epoch, this.identity);
      return state?.uri ? state : null;
    };
  }

  run(fn) {
    const work = this.barrier.then(() => {
      if (this.stopped) throw new Error('OpenViking context transport is stopping');
      return fn();
    });
    this.barrier = work.catch(() => {});
    return work;
  }

  // The epoch's sync row in this connection's namespace, created as needed.
  // Another namespace's session stays where it is: the current epoch moves to
  // a fresh session here (switchAnswer decides from where), an older one is
  // not ours.
  async session(epoch) {
    await this.bindIdentity();
    let state = this.store.db.prepare('SELECT * FROM ov_session_sync WHERE epoch=?').get(epoch);
    let switched = null;
    if (state && state.identity !== this.identity) {
      if (epoch < this.store.getCognitionState().epoch) throw new Error('This epoch belongs to another OpenViking connection');
      switched = this.switchAnswer();
      this.store.db.prepare('DELETE FROM ov_session_sync WHERE epoch=?').run(epoch);
      state = null;
      this.checked.delete(epoch);
      this.unasked.delete(epoch);
    }
    if (!state && epoch < this.firstEpoch) throw new Error('This epoch belongs to another OpenViking connection');
    if (!state) {
      const from = switched?.history === 'from-now' ? this.switchedAt ?? this.store.cognitionJournalHead(epoch) : 0;
      this.store.db.prepare('INSERT INTO ov_session_sync(epoch,session_id,identity,synced_seq,skipped_seq) VALUES (?,?,?,?,?)')
        .run(epoch, `lark-${randomUUID()}`, this.identity, from, from);
      state = this.store.db.prepare('SELECT * FROM ov_session_sync WHERE epoch=?').get(epoch);
      if (switched) this.switchedTo(epoch, switched, from);
    }
    if (!state.uri) {
      let remote;
      if (!state.pending_task) {
        try {
          remote = validateSession(await this.client.request(`/sessions/${encodeURIComponent(state.session_id)}`), state.session_id);
        } catch (error) {
          if (error.httpStatus !== 404) throw error;
        }
      }
      if (!remote) {
        try { remote = await this.write(state, 'create', 0, (options) => this.client.create(state.session_id, options)); }
        catch (error) {
          if (!error.alreadyExists && error.httpStatus !== 409 && error.code !== 'TASK_NOT_FOUND') throw error;
          remote = validateSession(await this.client.request(`/sessions/${encodeURIComponent(state.session_id)}`), state.session_id);
        }
      }
      if (this.stopped) throw new Error('OV sync stopped');
      validateSession(remote, state.session_id);
      this.store.db.prepare('UPDATE ov_session_sync SET uri=?,pending_task=NULL WHERE epoch=? AND identity=?')
        .run(remote.uri, epoch, this.identity);
      state.uri = remote.uri;
      state.pending_task = null;
    }
    // Finish a previously accepted commit before any later append/context. The
    // final watermark uses the original target, not a newer journal head.
    if (state.pending_task) {
      const pending = JSON.parse(state.pending_task);
      if (['commit', 'finalize'].includes(pending.operation)) await this.commit(state, pending.operation === 'finalize', pending.seq);
    }
    return state;
  }

  // How much of the current epoch a switch of OpenViking (another server,
  // account or user) takes along. 'all' sends its whole journal to the new
  // session, when the owner chose it in `ovsa setup` for this identity
  // (cli/src/ov-switch.mjs); 'from-now' starts the new session at the switch,
  // also when it was made anywhere else (a hand edit, the console). Either way
  // the agent picks up from the journal, and nothing waits for OV.
  switchAnswer() {
    if (this.dataDir) {
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this.dataDir, OV_SWITCH_FILE), 'utf8'));
        if (saved?.identity === this.identity && ['all', 'from-now'].includes(saved.history)) {
          return { history: saved.history, answered: true };
        }
      } catch {}
    }
    return { history: 'from-now', answered: false };
  }

  // The answer has been acted on and goes. A switch nobody was asked about is
  // told to the owner, who may not know the conversation stayed behind.
  switchedTo(epoch, { history, answered }, from) {
    const skipped = from > 0 ? this.syncRows(epoch, 0, from) : 0;
    this.logger.info('ov_identity_switched', { epoch, history, answered, skipped });
    if (!this.dataDir) return;
    try { fs.rmSync(path.join(this.dataDir, OV_SWITCH_FILE), { force: true }); } catch {}
    if (answered || skipped === 0) return;
    try {
      leaveOwnerNotice(this.dataDir, {
        id: `ov-switch-${epoch}-${Date.now()}`, kind: 'ov-switch',
        text: `OpenViking 换了库（服务器、账号或用户变了），新库只从现在开始同步：之前的 ${skipped} 条对话没有写进去。`
          + '实例照常可用，接着聊用的是本机最近的对话，不受影响。'
          + '以后换库用 ovsa setup 修改 OpenViking，会先问要不要把旧对话也补进新库。',
      });
    } catch (error) {
      this.logger.warn('ov_switch_notice_failed', { error: safeError(error) });
    }
  }

  // Rows of the epoch in (afterSeq, throughSeq] that go to OV.
  syncRows(epoch, afterSeq, throughSeq) {
    return this.store.db.prepare(`SELECT COUNT(*) AS n FROM cognition_journal
      WHERE epoch=? AND seq>? AND seq<=? AND kind != 'control'
        AND status IN ('PENDING', 'COMMITTED', 'UNCERTAIN')`).get(epoch, afterSeq, throughSeq).n;
  }

  // Intent lives beside the namespace-bound cursor; neither timeout nor restart
  // discards it. Clear only after the caller atomically acknowledges the write.
  async write(state, operation, seq, submit) {
    const saved = state.pending_task ? JSON.parse(state.pending_task) : null;
    if (saved && (saved.operation !== operation || saved.seq !== seq)) {
      throw new OVSessionTaskError('PENDING_OPERATION_CONFLICT');
    }
    try {
      return await submit({ pending: saved?.acceptance, stopped: () => this.stopped,
        onAccepted: (acceptance) => {
          // Cancellation can restore a previously checked journal head; an
          // accepted write still requires another checkpoint in that case.
          this.checked.delete(state.epoch);
          state.pending_task = JSON.stringify({ operation, seq, acceptance: {
            accepted: true, task_id: acceptance.task_id, session_id: acceptance.session_id, operation: acceptance.operation,
          } });
          this.store.db.prepare('UPDATE ov_session_sync SET pending_task=? WHERE epoch=? AND identity=?')
            .run(state.pending_task, state.epoch, this.identity);
        } });
    } catch (error) {
      if (error.terminal) this.clearTask(state);
      throw error;
    }
  }

  clearTask(state) {
    this.store.db.prepare('UPDATE ov_session_sync SET pending_task=NULL WHERE epoch=? AND identity=?')
      .run(state.epoch, this.identity);
    state.pending_task = null;
  }

  // Binds sync rows to the namespace this connection writes to, once per
  // process. A row from before rows were bound is this namespace's only if
  // its session is found here under the same URI; otherwise it is left to its
  // own connection, said once here, and never retried.
  async bindIdentity() {
    if (this.identity) return;
    if (!this.client.namespace) await this.client.check();
    const identity = this.client.namespace;
    const legacy = this.store.db.prepare('SELECT epoch, session_id, uri FROM ov_session_sync WHERE identity IS NULL').all();
    const foreign = [];
    for (const row of legacy) {
      let ours = false;
      try {
        const remote = await this.client.request(`/sessions/${encodeURIComponent(row.session_id)}`);
        ours = remote?.session_id === row.session_id && typeof remote.uri === 'string'
          && remote.uri.startsWith('viking://') && (!row.uri || remote.uri === row.uri);
      } catch (error) {
        // Absent or out of reach here: another namespace's session.
        if (error.httpStatus !== 404 && error.httpStatus !== 403) throw error;
      }
      this.store.db.prepare('UPDATE ov_session_sync SET identity=? WHERE epoch=?').run(ours ? identity : FOREIGN, row.epoch);
      if (!ours) foreign.push(row.epoch);
    }
    if (foreign.length) this.logger.warn('ov_epochs_left_behind', { epochs: foreign });
    const saved = this.store.db.prepare("SELECT value FROM meta WHERE key='ov_session_identity'").get();
    const previous = saved ? JSON.parse(saved.value) : null;
    // A switch of OpenViking dates from the first binding to the new identity
    // (at startup), not from when a sync gets to it: what arrives in between
    // already counts as after the switch. Kept, so a restart before the
    // switch is acted on keeps that point.
    let switchedAt = null;
    if (previous?.identity === identity) {
      this.firstEpoch = previous.firstEpoch;
      switchedAt = previous.switchedAt ?? null;
    } else if (previous?.identity) {
      switchedAt = this.store.cognitionJournalHead(this.store.getCognitionState().epoch);
    }
    this.store.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('ov_session_identity',?)")
      .run(JSON.stringify({ identity, firstEpoch: this.firstEpoch, ...(switchedAt === null ? {} : { switchedAt }) }));
    this.switchedAt = switchedAt;
    this.identity = identity;
  }

  // A write timeout is ambiguous. Commits run only after a complete sync, so
  // the uncertain write remains in live messages until it is reconciled.
  // Do not retry an append based only on a timeout: first look for its source ID.
  async hasSource(state, sourceId) {
    for (let offset = 0; ; offset += 100) {
      if (this.stopped) throw new Error('OV sync stopped');
      let content;
      try { content = await this.client.read(`${state.uri}/messages.jsonl`, offset, 100); }
      catch (error) {
        // Confirmed absence is different from a read timeout/permission error.
        if (error.httpStatus === 404 && offset === 0) return false;
        throw error;
      }
      if (typeof content !== 'string') throw new Error('OV live message read returned invalid data');
      const lines = content.split('\n').filter(Boolean);
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.source_message_ids?.includes(sourceId)) return true;
      }
      if (lines.length < 100) return false;
    }
  }

  // Returns false when an unsettled local delivery stops the cursor; a later
  // checkpoint continues from it once it settles.
  async sync(state, epoch, throughSeq) {
    // The journal is mutable: clearing a temporary reaction cancels its row,
    // and can even move head behind the accepted append. Its durable receipt
    // still owns the write. Resolve it before selecting/skipping journal rows;
    // resuming needs no body and must never submit the cancelled source again.
    if (state.pending_task) {
      const pending = JSON.parse(state.pending_task);
      if (pending.operation !== 'append' || pending.acceptance?.accepted !== true
        || !Number.isSafeInteger(pending.seq) || pending.seq <= 0) {
        throw new OVSessionTaskError('PROTOCOL_ERROR');
      }
      await this.write(state, 'append', pending.seq,
        (options) => this.client.append(state.session_id, undefined, options));
      if (this.stopped) throw new Error('OV sync stopped');
      this.acknowledgeAppend(state, Math.max(state.synced_seq, pending.seq));
    }
    // Bounded DB reads; no epoch-sized array of bodies is materialized.
    const progress = { at: Date.now(), told: false };
    while (state.synced_seq < throughSeq) {
      if (this.stopped) throw new Error('OV sync stopped');
      const row = this.store.db.prepare(`SELECT seq,status,kind FROM cognition_journal
        WHERE epoch=? AND seq>? AND seq<=?
          AND status IN ('PENDING', 'COMMITTED', 'UNCERTAIN')
        ORDER BY seq LIMIT 1`).get(epoch, state.synced_seq, throughSeq);
      if (!row) break;
      if (row.status === 'PENDING') return false;
      if (!syncsToOV(row)) {
        this.store.db.prepare('UPDATE ov_session_sync SET synced_seq=?,pending_seq=NULL WHERE epoch=?').run(row.seq, epoch);
        state.synced_seq = row.seq;
        state.pending_seq = null;
        continue;
      }
      const sourceId = `lark:${epoch}:${row.seq}`;
      let tokens = 0;
      if (!(state.pending_seq === row.seq && await this.hasSource(state, sourceId))) {
        const item = this.store.cognitionJournal(epoch, row.seq, row.seq - 1)[0];
        if (!item) throw new Error('OV sync source record is unavailable');
        this.store.db.prepare('UPDATE ov_session_sync SET pending_seq=? WHERE epoch=?').run(row.seq, epoch);
        state.pending_seq = row.seq;
        const content = formatCognitionJournalLine(item);
        tokens = estimateTokens(content);
        await this.write(state, 'append', row.seq, (options) => this.client.append(state.session_id, {
          ...ovAttribution(item),
          content,
          created_at: new Date(item.atMs).toISOString(),
          source_message_ids: [sourceId],
        }, options));
      }
      if (this.stopped) throw new Error('OV sync stopped');
      this.acknowledgeAppend(state, row.seq);
      await this.commitAlong(state, tokens);
      if (Date.now() - progress.at >= PROGRESS_MS) {
        progress.at = Date.now();
        progress.told = true;
        this.logger.info('ov_sync_progress', { epoch, syncedSeq: state.synced_seq, throughSeq,
          remaining: this.syncRows(epoch, state.synced_seq, throughSeq) });
      }
    }
    if (progress.told) this.logger.info('ov_sync_caught_up', { epoch, syncedSeq: state.synced_seq });
    return true;
  }

  // A long backlog (a switch that takes the journal along, or the rows kept
  // while OV was out of reach) is archived as it goes, about one archive per
  // COMMIT_TOKENS, instead of in one commit at the end, which would hand OV's
  // extraction the whole backlog at once: the daemon turns OV's own batching
  // off (create). The local count only says when to ask; OV's pending tokens
  // decide, as at every checkpoint. Every append before it is acknowledged,
  // so no uncertain write can be archived.
  async commitAlong(state, tokens) {
    const unasked = (this.unasked.get(state.epoch) ?? 0) + tokens;
    this.unasked.set(state.epoch, unasked < COMMIT_TOKENS ? unasked : await this.maybeCommit(state));
  }

  acknowledgeAppend(state, seq) {
    this.store.db.prepare('UPDATE ov_session_sync SET synced_seq=?,pending_seq=NULL,pending_task=NULL WHERE epoch=? AND identity=?')
      .run(seq, state.epoch, this.identity);
    state.synced_seq = seq;
    state.pending_seq = null;
    state.pending_task = null;
  }

  // Run only after the local runtime and ingress buffers are idle. It syncs
  // through the journal head of that moment, so every commit, those along a
  // long backlog included, lands on a turn boundary, while the agent goes on
  // with later turns: nothing the agent does waits for it.
  checkpoint(epoch) {
    const throughSeq = this.store.cognitionJournalHead(epoch);
    const current = this.run(async () => {
      await this.bindIdentity();
      if (this.checked.get(epoch) === throughSeq) return;
      const state = await this.session(epoch);
      if (!await this.sync(state, epoch, throughSeq)) return;
      this.unasked.set(epoch, await this.maybeCommit(state));
      this.checked.set(epoch, throughSeq);
    });
    // Retired epochs are finalized in a queue of their own. A full commit is
    // answered only once OV has archived the session, so in the shared queue
    // the history a fresh session needs after /new would wait for all of
    // them. They start once every job already in the shared queue is done
    // (`current` is the last), so an epoch that just retired is never synced
    // by both queues at once; only the current epoch is queued there later.
    const retired = this.runRetired(async () => {
      const failure = await current.then(() => null, (error) => error);
      // Not bound to OV yet, or OV not reached at all: every session would
      // fail alike, so the retired epochs wait for the next check.
      if (this.stopped || !this.identity || unreachable(failure)) return;
      await this.finalizeRetired();
    });
    // Settles once both are done; the current epoch's failure is reported.
    return Promise.allSettled([current, retired]).then(([outcome]) => {
      if (outcome.status === 'rejected') throw outcome.reason;
    });
  }

  runRetired(fn) {
    const work = this.retiredBarrier.then(fn);
    this.retiredBarrier = work.catch(() => {});
    return work;
  }

  // The epoch counter and journal survive /new and crashes, so a retired
  // epoch of this namespace is a durable finalization job even if it was
  // never synced. Retry even if the current head is unchanged, and don't let
  // one failed old session stop another session from making progress.
  async finalizeRetired() {
    // Seek to the next distinct epoch in (epoch, seq), then read its last
    // eligible row. GROUP BY over every retired message blocked the event loop
    // even when all sessions were already archived. A durable pending task
    // still has to be resumed if its last source was cancelled.
    const current = this.store.getCognitionEpoch();
    this.retiredHeads ??= this.store.db.prepare(`
      WITH RECURSIVE epochs(epoch) AS (
        SELECT MIN(epoch) FROM cognition_journal WHERE epoch < ?
        UNION ALL
        SELECT (SELECT MIN(epoch) FROM cognition_journal WHERE epoch > e.epoch AND epoch < ?)
        FROM epochs e WHERE e.epoch IS NOT NULL
      ), candidates AS (
        SELECT e.epoch FROM epochs e LEFT JOIN ov_session_sync s ON s.epoch=e.epoch
        WHERE s.identity=? OR (s.epoch IS NULL AND e.epoch>=?)
        UNION
        SELECT epoch FROM ov_session_sync WHERE epoch<? AND identity=? AND pending_task IS NOT NULL
      ), heads AS MATERIALIZED (
        SELECT c.epoch, (SELECT MAX(seq) FROM cognition_journal WHERE epoch=c.epoch
          AND status IN ('PENDING','COMMITTED','UNCERTAIN')) AS head FROM candidates c
      )
      SELECT h.epoch, COALESCE(h.head,0) AS head FROM heads h LEFT JOIN ov_session_sync s ON s.epoch=h.epoch
      WHERE h.head>COALESCE(s.finalized_seq,-1) OR s.pending_task IS NOT NULL
      ORDER BY h.epoch`);
    const retired = this.retiredHeads.all(current, current, this.identity, this.firstEpoch, current, this.identity);
    for (const row of retired) {
      if (this.stopped) throw new Error('OV sync stopped');
      try {
        const state = await this.session(row.epoch);
        if (!state.pending_task && state.finalized_seq >= row.head) continue;
        if (!await this.sync(state, row.epoch, row.head)) continue;
        // No retained tail: this session will receive no more user turns.
        await this.commit(state, true, row.head);
      } catch (error) {
        if (this.stopped) throw error;
        this.logger.warn('ov_epoch_finalize_failed', { epoch: row.epoch, error: safeError(error) });
        // A refused connection fails the rest too. A slow or failing session
        // does not: the next one still gets its turn.
        if (unreachable(error)) return;
      }
    }
  }

  async commit(state, final, seq) {
    await this.write(state, final ? 'finalize' : 'commit', seq,
      (options) => this.client.commit(state.session_id, { final, ...options }));
    if (this.stopped) throw new Error('OV sync stopped');
    this.store.db.prepare(`UPDATE ov_session_sync SET pending_task=NULL,archived_seq=MAX(archived_seq,?),archived_at_ms=?${final ? ',finalized_seq=?' : ''}
      WHERE epoch=? AND identity=?`).run(seq, Date.now(), ...(final ? [seq] : []), state.epoch, this.identity);
    state.pending_task = null;
    if (final) state.finalized_seq = seq;
  }

  // Accepted commits remain durable until archiving completes. A synchronous
  // lost response retains the existing no-op-on-empty retry behavior. Resolves
  // with the tokens still pending.
  async maybeCommit(state) {
    const meta = await this.client.request(`/sessions/${encodeURIComponent(state.session_id)}`);
    if (this.stopped) throw new Error('OV sync stopped');
    const pending = meta.pending_tokens ?? 0;
    if (pending < COMMIT_TOKENS) return pending;
    await this.commit(state, false, state.synced_seq);
    return 0;
  }

  stop() { this.stopped = true; }
}
