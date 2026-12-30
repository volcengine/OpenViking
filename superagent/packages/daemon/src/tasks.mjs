// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { draftRules } from './conversation-policy.mjs';
import { chatTag, chatTypeTag, externalTag, groupExternal, metadataTag, oneLine } from './runtime-input.mjs';
import { safeError } from './logger.mjs';
import { conversationKeyFor } from './event.mjs';
import { isCompactTools } from './actions/tools.mjs';
import { emptyTrash, formatBytes, isDirectory, isDirectoryWithin, moveToTrash, scanDir, TRASH, unsavedWork } from './task-dirs.mjs';
import { classifyWorkerFailure, refusedSetting } from './worker-settings.mjs';
import { listedModel } from './worker-profiles.mjs';
import { answeredQuestions, bindParts, partBoundary, partSummary, reportDelivery, reportDestination } from './task-delivery.mjs';
import { recentTranscript, TRANSCRIPT_FORMATS } from './worker-transcript.mjs';
import { timerRecordUri } from './timers.mjs';
import { timerWorkerState } from './timer-worker.mjs';
import { PROGRESS_BRIEF } from './extensions/task-progress.mjs';

// Workers (agents[].scheduler = workers). The main session is the router: it
// reads every input (through the inbox), answers what is quick, and hands
// longer work to a task with task_create. Each task gets a worker: its own
// session, run one turn at a time (worker-executor.mjs), on the runtime,
// model and effort the workers' settings name when the task starts, or
// reopens with no session to go on in (worker-settings.mjs, /worker card). A task
// keeps them while it works, and in every round its session goes on in.
// It moves to another runtime only when it must: its runtime's quota ran out,
// or its turns keep failing there. The move is a handover (task_handovers):
// the next turn starts a session on the new runtime from the task record, the
// last messages of the old session and that session's file, in the same
// directory.
// A worker never talks to people. It reports with task_report, and the
// report reaches the router as a `[task report]` input, which the router
// relays where the request was made. The router stays the only outlet, so
// every check on the delivery path (authority, freshness, placement, bot fuse,
// approvals, outbox) applies to what a worker produced. An interim result a
// worker files on the way (extensions/task-progress.mjs, opt-in) goes out only
// as the router words it, as an interim reply to the round's request, through
// the outbox; it never settles the task's report.
//
// Task state lives here, in SQLite (created on first use): the task with its
// origin, the inputs routed to it (acknowledged after a successful turn), and an
// append-only list of reports. Nothing depends on the worker's native session
// surviving: a lost session is started again from the task record.
//
// A task is one piece of work someone keeps pushing forward (an answer, a
// fix, a pull request, a document), not a conversation. Only inputs about
// that work reach it. Each request on it is a round: the one that created
// it, and each one that reopens it after it ended (task_rounds), in its own
// session and directory, the answer going where that round was asked. Work
// for another result is a new task, which may follow this one (parent_id) and
// start from what it produced. A worker hands back what it is given that is
// not its task (a round it hands back entirely never happened), and a task
// that ends with inputs it never saw hands those back too: nothing routed is
// dropped.
//
// A report is settled when the router answers for its task (a delivery or a
// silence naming it with task_ids, or made on its round's origin), not when
// the router was shown it: one the router was shown and left is offered again,
// so a report is neither lost to a failed router turn nor sent twice.
//
// Each task works in its own directory, <workspace>/tasks/<id>. What ended
// tasks leave there is deleted in stages (sweepDirs): dependency folders
// first, then the whole directory with its worker's sessions, sooner past a
// disk budget.

export const WORKER_SLOTS = 3;
// A slot only a follow-up to an existing task may take, so new work cannot
// keep a person waiting on the task they are already in.
export const RESERVED_SLOTS = 1;
// Ended tasks kept in the working set the router is shown; live ones always are.
export const RECENT_ENDED = 32;
// Tasks task_list shows for one person (for_event), newest first.
export const ASKER_TASKS = 10;
// Worker turns in a row that may run to catch up with inputs that arrived
// during the previous one before its report is relayed anyway (while_working).
const CATCH_UP_TURNS = 3;
// Times a report the router was shown and did not settle is offered again:
// once after a finished router turn (marked undelivered), and up to this many
// after failed ones.
const REOFFERS_AFTER_FAILURE = 3;
const PARENT_DRAFT_CHARS = 1_500;
const TRANSIENT_RETRIES = 2;
// Moves to another runtime one round of a task may make because its runtime
// failed (a new round moving to the runtime workers now use is not counted):
// two runtimes that both fail are not tried back and forth.
const MOVES_PER_ROUND = 2;
const SUMMARY_CHARS = 600;
const LEGACY_OWNER_REPORT_NOTE = 'for the owner: report to them privately';
const REPORT_RETRY_MS = 1_000;
const CANDIDATES = 3;
// Tasks of one thread an input's hint may draw on past the working set.
const THREAD_TASKS = 10;
// How much of a nearby task's current request its hint shows.
const HINT_REQUEST_CHARS = 40;
// A brief names at most this many of the requester's earlier tasks.
const HISTORY_TASKS = 5;
const HISTORY_SUMMARY_CHARS = 160;
// Ended tasks' directories: dependency folders are deleted this many days
// after the task ended, the whole directory and its worker's sessions after
// DIR_REMOVE_DAYS, and past the budget the directories of the tasks that ended
// longest ago go first. The config overrides each; 0 turns it off.
export const DIR_PRUNE_DAYS = 3;
export const DIR_REMOVE_DAYS = 14;
export const DIR_BUDGET_GB = 20;
// A task waiting for a person's answer with nothing for this many days is
// dormant (dormantBefore): a question asked on a Friday is still near on
// Monday. The config overrides it; 0 turns it off.
export const DORMANT_DAYS = 5;
const SWEEP_DELAY_MS = 60_000;
const SWEEP_MS = 3_600_000;

export const REPORT_STATES = Object.freeze(['progress', 'done', 'needs_user', 'blocked', 'dropped', 'failed']);
// The statuses a task ends with: its round is over, and the next request on
// it reopens it for a round of its own (stopped excepted). `blocked` is one of
// them: a round its worker could not finish for a missing access or
// prerequisite ends there, and the input that clears it reopens the task. Only
// `waiting` keeps a task live for a person: its worker asked one thing and
// goes on in the same round when it is answered.
const ENDED_STATUSES = Object.freeze(['done', 'blocked', 'dropped', 'failed', 'stopped']);
const ENDED = new Set(ENDED_STATUSES);
const ENDED_SQL = `(${ENDED_STATUSES.map((status) => `'${status}'`).join(', ')})`;
const STATUS_FOR = { done: 'done', needs_user: 'waiting', blocked: 'blocked', dropped: 'dropped', failed: 'failed' };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    origin_seq INTEGER,
    origin_event TEXT,
    origin_instance TEXT,
    origin_scope TEXT,
    origin_chat TEXT,
    origin_thread TEXT,
    origin_message TEXT,
    origin_chat_type TEXT,
    origin_source TEXT,
    requester_id TEXT,
    requester_name TEXT,
    note TEXT NOT NULL DEFAULT '',
    runtime TEXT,
    session_id TEXT NOT NULL,
    native_session TEXT,
    workdir TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    question TEXT NOT NULL DEFAULT '',
    draft TEXT NOT NULL DEFAULT '',
    artifacts_json TEXT NOT NULL DEFAULT '[]',
    turns INTEGER NOT NULL DEFAULT 0,
    recovering INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(origin_chat, origin_thread);
  CREATE TABLE IF NOT EXISTS task_inputs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    seq INTEGER,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    delivered_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS task_inputs_pending ON task_inputs(task_id, delivered_at_ms);
  CREATE TABLE IF NOT EXISTS task_input_claims (
    input_id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL,
    turn INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    state TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    draft TEXT NOT NULL DEFAULT '',
    question TEXT NOT NULL DEFAULT '',
    structured INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    relayed_at_ms INTEGER
  );
  -- Durable intent to deliver a selected final report, never a progress or
  -- superseded report. inbox_id: the router has it in its inbox (or was shown
  -- it); settled_at_ms: the router answered for its task; while_working: it
  -- went out past the catch-up turns, with its worker on newer input.
  CREATE TABLE IF NOT EXISTS task_report_deliveries (
    report_id INTEGER PRIMARY KEY,
    inbox_id INTEGER,
    created_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_report_parts (
    report_id INTEGER NOT NULL,
    part INTEGER NOT NULL,
    total INTEGER NOT NULL,
    destination TEXT NOT NULL,
    outbox_id INTEGER NOT NULL,
    PRIMARY KEY (report_id, part)
  );
  -- A task directory's clean-up: pruned_at_ms, its dependency folders were
  -- last deleted; removed_at_ms, the directory itself is gone.
  CREATE TABLE IF NOT EXISTS task_workdirs (
    path TEXT PRIMARY KEY,
    pruned_at_ms INTEGER,
    removed_at_ms INTEGER
  );
  -- A task's rounds: the request that created it (round 1) and each one that
  -- reopened it after it ended. A round's origin is where its answer goes and
  -- who asked. first_turn: the task's turn the round started with;
  -- reopened_from: the status it ended with before; workdir_state and
  -- session_state: what the round found of its directory (kept, pruned,
  -- removed) and of its worker's session (kept, deleted, large, none);
  -- outcome: how it ended, or handed_back when its worker handed back every
  -- request line of it.
  CREATE TABLE IF NOT EXISTS task_rounds (
    task_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    origin_seq INTEGER,
    origin_event TEXT,
    origin_instance TEXT,
    origin_scope TEXT,
    origin_chat TEXT,
    origin_thread TEXT,
    origin_message TEXT,
    origin_chat_type TEXT,
    origin_source TEXT,
    requester_id TEXT,
    requester_name TEXT,
    first_turn INTEGER NOT NULL DEFAULT 1,
    reopened_from TEXT,
    workdir_state TEXT,
    session_state TEXT,
    opened_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    outcome TEXT,
    PRIMARY KEY (task_id, round)
  );
  CREATE INDEX IF NOT EXISTS task_rounds_origin ON task_rounds(origin_seq);
  CREATE INDEX IF NOT EXISTS task_rounds_root ON task_rounds(origin_chat, origin_message) WHERE origin_thread IS NULL;
  -- A task moving from one runtime to another. reason: 'round' (it reopened
  -- for a new round, and workers now run elsewhere), 'exhausted' (its
  -- runtime's quota or usage limit ran out) or 'failing' (its turns kept
  -- failing there). from_session and transcript: the session it leaves and
  -- that session's file, which the next worker is pointed to. taken_at_ms:
  -- when a turn on the new runtime first completed; until then every brief
  -- carries the handover.
  CREATE TABLE IF NOT EXISTS task_handovers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    turn INTEGER NOT NULL,
    from_runtime TEXT,
    from_model TEXT,
    from_session TEXT,
    transcript TEXT,
    to_runtime TEXT NOT NULL,
    to_model TEXT,
    reason TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    taken_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS task_handovers_task ON task_handovers(task_id, id);
`;

const ORIGIN = ['origin_seq', 'origin_event', 'origin_instance', 'origin_scope', 'origin_chat', 'origin_thread', 'origin_message',
  'origin_chat_type', 'origin_source', 'requester_id', 'requester_name'];

// Columns added after the first release of this schema.
const COLUMNS = [
  ['tasks', 'parent_id', 'TEXT'],
  ['tasks', 'work_key', 'TEXT'],
  ['tasks', 'request_key', 'TEXT'],
  // What the router's memory lookups turned up, for the worker to start from.
  ['tasks', 'leads', "TEXT NOT NULL DEFAULT ''"],
  // NULL means the task predates explicit report routing.
  ['tasks', 'report_to_owner', 'INTEGER'],
  ['task_inputs', 'handed_back_at_ms', 'INTEGER'],
  ['task_inputs', 'seen_at_ms', 'INTEGER'],
  ['task_report_deliveries', 'settled_at_ms', 'INTEGER'],
  ['task_report_deliveries', 'offers', 'INTEGER NOT NULL DEFAULT 0'],
  // A tool decision or a lifecycle disposition (handed back, superseded, unrelayed).
  // The outbox ID identifies the actual delivery attempt.
  ['task_report_deliveries', 'settled_by', 'TEXT'],
  ['task_report_deliveries', 'outbox_id', 'INTEGER'],
  ['task_report_deliveries', 'while_working', 'INTEGER NOT NULL DEFAULT 0'],
  // A claim its worker had taken when it filed a final report this turn.
  ['task_input_claims', 'reported', 'INTEGER NOT NULL DEFAULT 0'],
  // The task's current round, and the round each input and report belongs to.
  ['tasks', 'round', 'INTEGER NOT NULL DEFAULT 1'],
  ['task_inputs', 'round', 'INTEGER NOT NULL DEFAULT 1'],
  ['task_reports', 'round', 'INTEGER NOT NULL DEFAULT 1'],
  // Per-report handoff paths must not be replaced by a later round's artifacts.
  ['task_reports', 'artifacts_json', "TEXT NOT NULL DEFAULT '[]'"],
  // The model and effort the task took on its runtime ('' the CLI's default,
  // NULL for a task from before: it follows the router's), and the session its
  // last turn ran in, kept when a failed turn drops the checkpoint: a handover
  // points the next worker to that session's file.
  ['tasks', 'model', 'TEXT'],
  ['tasks', 'effort', 'TEXT'],
  ['tasks', 'last_session', 'TEXT'],
  // The model and effort task_create asked for this task, over the workers'
  // settings (agents[].taskWorkerChoice). They stay with it through its
  // rounds and its moves, and apply where they can (settingsFor): the model on
  // the runtime it was asked for (asked_model_runtime), the effort on a
  // runtime that has it.
  ['tasks', 'asked_model', 'TEXT'],
  ['tasks', 'asked_effort', 'TEXT'],
  // The runtime task_create asked for this task. It stays for good: a round
  // that starts a fresh session goes back to it, unless it cannot serve then.
  ['tasks', 'worker_profile', 'TEXT'],
  ['tasks', 'asked_runtime', 'TEXT'],
  ['tasks', 'asked_model_runtime', 'TEXT'],
  // What a worker's CLI refused of what was asked (JSON [{what, value,
  // runtime, round, error}]): the task stopped asking for it (dropAsked).
  ['tasks', 'asked_refused', "TEXT NOT NULL DEFAULT '[]'"],
  // How the worker that filed a report ran, when that was not what was asked
  // (workerLine); the router is told with the report.
  ['task_reports', 'owner_input_id', 'INTEGER'],
  ['task_reports', 'worker', "TEXT NOT NULL DEFAULT ''"],
  // Only a live timer input routed to this round can grant one record write.
  ['task_rounds', 'timer_resume', 'TEXT'],
  ['task_rounds', 'timer_resume_state', 'TEXT'],
  // Interim updates of a round (extensions/task-progress.mjs): when the last
  // one reached the router and the last one went out, how many went out, and
  // the last one's text, so the router knows what it already said.
  ['task_rounds', 'progress_forwarded_at_ms', 'INTEGER'],
  ['task_rounds', 'progress_sent_at_ms', 'INTEGER'],
  ['task_rounds', 'progress_sent', 'INTEGER NOT NULL DEFAULT 0'],
  ['task_rounds', 'progress_last_sent', 'TEXT'],
];

// Lookups on every input line, so that they cost the same with ten thousand
// tasks as with ten: the working set by end time, a message's task, the tasks
// asked in a thread. Created after COLUMNS (outbox_id is a later column).
const INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS tasks_work_key ON tasks(origin_seq, work_key) WHERE work_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS tasks_request_key ON tasks(origin_seq, request_key);
  CREATE INDEX IF NOT EXISTS tasks_ended ON tasks(ended_at_ms);
  CREATE INDEX IF NOT EXISTS tasks_origin ON tasks(origin_seq);
  CREATE INDEX IF NOT EXISTS task_reports_round ON task_reports(task_id, round);
  CREATE INDEX IF NOT EXISTS task_inputs_seq ON task_inputs(seq);
  CREATE INDEX IF NOT EXISTS task_report_parts_outbox ON task_report_parts(outbox_id);
  CREATE INDEX IF NOT EXISTS task_report_deliveries_outbox ON task_report_deliveries(outbox_id);
  CREATE INDEX IF NOT EXISTS task_rounds_timer ON task_rounds(timer_resume) WHERE timer_resume IS NOT NULL;
  CREATE INDEX IF NOT EXISTS task_rounds_thread ON task_rounds(origin_chat, origin_thread);
`;

// A session larger than this is not carried on into a new round: the round
// starts a fresh one from the task record, as when the session was lost.
export const ROUND_SESSION_MAX_BYTES = 4 * 1024 * 1024;

const RECEIPT = /^task-report:([0-9]+)$/;

function clip(text, chars) {
  const value = String(text ?? '').trim();
  return value.length > chars ? `${value.slice(0, chars)}…` : value;
}

// Worker text shown to the router: every line quoted, so none of it can pass
// for a daemon-authenticated input line.
function quoted(text) {
  return String(text ?? '').split('\n').map((line) => `| ${line}`).join('\n');
}

// What a worker's CLI refused of what task_create asked for a task
// (asked_refused): [{ what, value, runtime, round, error }].
function refusals(task) {
  try {
    const list = JSON.parse(task?.asked_refused || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Overlapping character pairs: a crude tokenizer that works for Chinese and
// English alike, for ranking similar tasks (never for routing on its own).
function bigrams(text) {
  const chars = [...String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ')];
  const grams = new Map();
  let size = 0;
  for (let index = 0; index < chars.length - 1; index += 1) {
    const gram = chars[index] + chars[index + 1];
    if (gram.includes(' ')) continue;
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
    size += 1;
  }
  return { grams, size };
}

function similarity(query, document) {
  if (query.size === 0 || document.size === 0) return 0;
  let shared = 0;
  const [shorter, longer] = query.grams.size <= document.grams.size ? [query, document] : [document, query];
  for (const [gram, count] of shorter.grams) shared += Math.min(count, longer.grams.get(gram) ?? 0);
  return shared / Math.sqrt(query.size * document.size);
}

export class TaskManager {
  constructor({
    db,
    config,
    executor,
    inbox,
    lineFor,
    logger = null,
    recordActivity = () => {},
    slots = WORKER_SLOTS,
    reservedSlots = RESERVED_SLOTS,
    now = Date.now,
    // The workers' settings (worker-settings.mjs): the runtime, model and
    // effort new work takes, and where a task goes when its runtime cannot
    // serve. Without them a task keeps the runtime it was created on.
    runtimes = null,
    // The mid-task progress gate (extensions/task-progress.mjs), when the
    // instance shares interim results (agents[].taskProgress).
    progress = null,
    // A daemon note for the router on a report, by the round's origin (the
    // onboarding guide on reports that answer the owner's direct chat).
    reportNote = () => '',
  }) {
    if (!db) throw new TypeError('db is required');
    if (!executor) throw new TypeError('executor is required');
    if (!inbox || inbox.db !== db) throw new TypeError('inbox must share the task database');
    Object.assign(this, { db, config, executor, inbox, lineFor, logger, recordActivity, slots, reservedSlots, now, runtimes, progress, reportNote });
    this.db.exec(SCHEMA);
    for (const [table, column, type] of COLUMNS) {
      if (this.db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)) continue;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      // Reports an older daemon put in the inbox counted as delivered there.
      if (column === 'settled_at_ms') this.db.exec('UPDATE task_report_deliveries SET settled_at_ms = created_at_ms WHERE inbox_id IS NOT NULL');
    }
    this.db.exec(INDEXES);
    this.reportAudiences = new Map(); // report id -> audience shown in the active router turn
    inbox.prepareReport = (item) => this.prepareReport(item);
    // A router may have reserved the final send while this copy was still
    // parked. Only its current, unsettled offer can survive a restart.
    const offered = db.prepare(`SELECT 1 FROM task_report_deliveries
      WHERE report_id = ? AND inbox_id = ? AND settled_at_ms IS NULL`);
    inbox.reportObsolete = ({ item, id }) => {
      const reportId = RECEIPT.exec(item.receiptId)?.[1];
      return reportId != null && !offered.get(Number(reportId), id);
    };
    this.progress?.attach(this);
    this.endBlocked();
    // Tasks from before rounds had one: the request that created them.
    this.db.exec(`INSERT OR IGNORE INTO task_rounds(task_id, round, ${ORIGIN.join(', ')}, opened_at_ms, ended_at_ms, outcome)
      SELECT id, 1, ${ORIGIN.join(', ')}, created_at_ms, ended_at_ms,
        CASE WHEN status IN ${ENDED_SQL} THEN status END
      FROM tasks WHERE round = 1 AND id NOT IN (SELECT task_id FROM task_rounds)`);
    // Worker authority tokens: token -> task id, for the turn that holds it.
    this.tokens = new Map();
    this.taskTerms = new Map();
    // Tasks with a turn to run, in the order they asked for it.
    this.pending = [];
    this.running = new Map();
    this.catchUp = new Map();
    this.retries = new Map();
    this.reportRetry = null;
    this.stopped = false;
    this.sweepTimers = null;
    this.sweeping = null;
    // Task directories on disk at the last sweep, after its clean-up.
    this.disk = null;
  }

  // Tasks a daemon from before left `blocked`, when it kept a task live until
  // someone wrote to it again: one nobody wrote to stayed in the working set,
  // the live list and the held directories for good. Each ends, with its
  // round, when its worker last moved it.
  endBlocked() {
    if (!this.db.prepare("SELECT 1 FROM tasks WHERE status = 'blocked' AND ended_at_ms IS NULL LIMIT 1").get()) return;
    const ended = this.transaction(() => {
      this.db.exec(`UPDATE task_rounds SET outcome = 'blocked',
          ended_at_ms = (SELECT t.updated_at_ms FROM tasks t WHERE t.id = task_rounds.task_id)
        WHERE ended_at_ms IS NULL AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_rounds.task_id
          AND t.round = task_rounds.round AND t.status = 'blocked' AND t.ended_at_ms IS NULL)`);
      return Number(this.db.prepare("UPDATE tasks SET ended_at_ms = updated_at_ms WHERE status = 'blocked' AND ended_at_ms IS NULL").run().changes);
    });
    this.logger?.info('tasks_blocked_ended', { tasks: ended });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- reads ----------------------------------------------------------------

  get(taskId) {
    this.taskById ??= this.db.prepare('SELECT * FROM tasks WHERE id = ?');
    return this.taskById.get(taskId) ?? null;
  }

  isLive(task) {
    return Boolean(task) && !ENDED.has(task.status);
  }

  // The working set the router is shown: every live task but a dormant one,
  // and the most recent ended ones. Older tasks stay in the table for
  // task_list and exact links. A task has an end time exactly while it is
  // ended (setStatus, stop, openRound, runTurn keep that), so both reads walk
  // the end-time index instead of every task.
  workingSet() {
    return this.#workingRows('*');
  }

  #workingRows(columns) {
    this.workingQueries ??= new Map();
    if (!this.workingQueries.has(columns)) {
      const live = this.db.prepare(`SELECT ${columns} FROM tasks WHERE ended_at_ms IS NULL
        AND status NOT IN ${ENDED_SQL} AND (status != 'waiting' OR updated_at_ms >= ?) ORDER BY created_at_ms`);
      const ended = this.db.prepare(`SELECT ${columns} FROM tasks WHERE ended_at_ms IS NOT NULL
        AND status IN ${ENDED_SQL} ORDER BY ended_at_ms DESC LIMIT ?`);
      this.workingQueries.set(columns, { live, ended });
    }
    const { live, ended } = this.workingQueries.get(columns);
    return [...live.all(this.dormantBefore()), ...ended.all(RECENT_ENDED)];
  }

  // A task waiting for a person that has not moved since this time is
  // dormant: its question went unanswered for days. It stays live (an answer
  // goes on in the same round, its directory stays held), but it is out of
  // the working set, so it no longer takes a place in every nearby input's
  // hint, nor answers for a person's every word in a direct chat. A reply to
  // its messages, its thread or its id still finds it.
  dormantBefore() {
    const days = this.dormantDays();
    return days > 0 ? this.now() - days * 86_400_000 : -1;
  }

  dormantDays() {
    return Number.isFinite(this.config.taskDormantDays) ? this.config.taskDormantDays : DORMANT_DAYS;
  }

  isDormant(task) {
    return task?.status === 'waiting' && task.updated_at_ms < this.dormantBefore();
  }

  // The dormant tasks, the last to move first.
  dormant() {
    return this.db.prepare(`SELECT * FROM tasks WHERE ended_at_ms IS NULL AND status = 'waiting' AND updated_at_ms < ?
      ORDER BY updated_at_ms DESC`).all(this.dormantBefore());
  }

  // Tasks asked in a thread, any round, the latest first: the exact signal
  // reaches past the working set. A thread opened on a chat message: the root
  // arrived without a thread id, so a round it asked records only the
  // message; a reply there that names the root joins the round to the thread.
  threadTasks(chatId, threadId, threadRootId = null) {
    if (!chatId || !threadId) return [];
    if (threadRootId) {
      this.linkRoot ??= this.db.prepare('UPDATE task_rounds SET origin_thread = ? WHERE origin_chat = ? AND origin_thread IS NULL AND origin_message = ?');
      this.linkRoot.run(threadId, chatId, threadRootId);
    }
    this.byThread ??= this.db.prepare(`SELECT task_id, MAX(opened_at_ms) AS at FROM task_rounds WHERE origin_chat = ? AND origin_thread = ?
      GROUP BY task_id ORDER BY at DESC LIMIT ?`);
    return this.byThread.all(chatId, threadId, THREAD_TASKS).map((row) => row.task_id);
  }

  // One round of a task (its current one by default): where it was asked and
  // by whom. A task without the row (never, after the backfill) answers for
  // its round 1 with its own origin.
  roundOf(task, round = task.round ?? 1) {
    this.roundById ??= this.db.prepare('SELECT * FROM task_rounds WHERE task_id = ? AND round = ?');
    const row = this.roundById.get(task.id, round);
    if (row) return row;
    return Object.fromEntries([['task_id', task.id], ['round', round], ['first_turn', 1], ...ORIGIN.map((key) => [key, task[key] ?? null])]);
  }

  rounds(taskId) {
    return this.db.prepare('SELECT * FROM task_rounds WHERE task_id = ? ORDER BY round').all(taskId);
  }

  // Scopes where a task is still at work on a round: its OnIt stays up there.
  liveScopes() {
    return new Set(this.db.prepare(`SELECT COALESCE(r.origin_scope, t.origin_scope) AS scope FROM tasks t
      LEFT JOIN task_rounds r ON r.task_id = t.id AND r.round = t.round WHERE t.status IN ('queued', 'running')`).all()
      .map((row) => row.scope).filter(Boolean));
  }

  // The live task that holds this input line as part of its request, if any.
  liveHolder(seq, workKey = null) {
    return this.db.prepare(`SELECT t.id FROM task_inputs i JOIN tasks t ON t.id = i.task_id
      AND i.round = t.round
      WHERE i.seq = ? AND i.role = 'owner' AND i.handed_back_at_ms IS NULL
        AND t.status NOT IN ${ENDED_SQL}
        AND (? IS NULL OR t.work_key IS NULL OR t.work_key = ? OR t.origin_seq != i.seq)
      LIMIT 1`).get(seq, workKey, workKey)?.id ?? null;
  }

  assignment(seq, workKey, requestKey) {
    // An explicit key survives reopening, hand-back and restart. Legacy
    // dispatches are replayable only for the exact original assignment.
    if (workKey) {
      const keyed = this.db.prepare('SELECT * FROM tasks WHERE origin_seq = ? AND work_key = ?').get(seq, workKey);
      if (keyed) return keyed;
    }
    return this.db.prepare(`SELECT t.* FROM tasks t WHERE origin_seq = ? AND request_key = ?
          AND NOT EXISTS (SELECT 1 FROM task_inputs i WHERE i.task_id = t.id AND i.round = 1 AND i.handed_back_at_ms IS NOT NULL)
          ORDER BY created_at_ms DESC LIMIT 1`).get(seq, requestKey);
  }

  // A pre-upgrade task has no request digest. Only reuse one unique,
  // fully matching plain assignment. Never guess or backfill a key.
  legacyAssignment(seq, input) {
    const rows = this.db.prepare(`SELECT t.id, t.status FROM tasks t
      WHERE t.origin_seq = ? AND t.request_key IS NULL AND t.work_key IS NULL
        AND t.title = ? AND t.note = ? AND t.report_to_owner = ? AND t.leads = ?
        AND t.parent_id IS NULL AND t.worker_profile IS NULL AND t.asked_runtime IS NULL
        AND t.asked_model IS NULL AND t.asked_effort IS NULL AND t.status = 'done'
        AND 1 = (SELECT COUNT(*) FROM task_inputs i WHERE i.task_id = t.id AND i.round = 1)
        AND EXISTS (SELECT 1 FROM task_inputs i WHERE i.task_id = t.id AND i.round = 1
          AND i.seq = t.origin_seq AND i.role = 'owner' AND i.handed_back_at_ms IS NULL)
      LIMIT 2`).all(seq, input.title, input.note ?? '', input.report_to_owner ? 1 : 0, (input.leads ?? '').trim());
    return rows.length === 1 ? rows[0] : null;
  }

  timerWorkerState(occurrenceId) {
    return timerWorkerState(this, occurrenceId);
  }

  hasRunningTimerWorker(occurrenceId) {
    return this.timerWorkerState(occurrenceId).phase === 'running';
  }

  // Called in the same transaction as the new task or reopened round.
  bindTimerRound(id, round, rows) {
    const [row] = rows;
    if (row.connector_instance !== 'timer' || row.kind !== 'reminder.due' || !this.timerContext) return;
    const occurrence = JSON.parse(row.event_json).data?.timer?.occurrence_id;
    if (!occurrence) return;
    const { claim } = this.timerContext(occurrence);
    const marker = rows.length !== 1 ? 'mixed' : this.get(id).work_key ? 'multiple'
      : claim(row) ? null : 'unverified';
    this.db.prepare('UPDATE task_rounds SET timer_resume = ?, timer_resume_state = ? WHERE task_id = ? AND round = ?')
      .run(occurrence, marker, id, round);
  }

  timerReport(row, occurrenceId) {
    const state = this.timerWorkerState(occurrenceId);
    if (!state.canResume || state.originSeq !== row.seq || state.eventId !== row.event_id) return null;
    return { id: state.reportId, task_id: state.taskId, round: state.round, state: state.reportState, structured: state.structured };
  }

  async writeTimerRecord(report, write) {
    // A lost acknowledgement must survive restart. Only a definite rejection
    // releases the claim; an unknown result needs reconciliation first.
    const claim = this.db.prepare(`UPDATE task_rounds SET timer_resume_state = ?
      WHERE task_id = ? AND round = ? AND timer_resume_state IS ?`);
    const set = (next, previous) => claim.run(next, report.task_id, report.round, previous).changes;
    if (!set('writing', null)) throw Object.assign(new Error('Record already claimed.'), { code: 'inactive_decision' });
    try {
      const result = await write();
      set('written', 'writing');
      return result;
    } catch (error) {
      if (['openviking_invalid_input', 'openviking_unauthorized', 'openviking_forbidden', 'openviking_not_found'].includes(error.code)) {
        set(null, 'writing');
      } else {
        this.recordActivity('timer.record_uncertain', { summary: `Verify the occurrence record for ${report.task_id} before retrying.` });
      }
      throw error;
    }
  }

  workerFor(token) {
    return typeof token === 'string' && this.tokens.has(token) ? this.tokens.get(token) : null;
  }

  card(task, { detail = false } = {}) {
    const where = task.origin_chat ? `chat=${chatTag(metadataTag(task.origin_chat), task.origin_thread)}` : `source=${task.origin_source}`;
    const delivery = this.delivery(task);
    const showDraft = delivery && ['offered', 'pending', 'unrelayed', 'partial'].includes(delivery.state);
    const parts = showDraft ? this.reportParts(delivery.reportId) : [];
    const rounds = task.round > 1 ? ` (${task.round} rounds)` : '';
    // What task_create asked its worker to run on, and what a CLI refused of it.
    const asked = [task.worker_profile && `profile ${task.worker_profile}`, task.asked_runtime && `runtime ${task.asked_runtime}`, task.asked_model && `model ${task.asked_model}`,
      task.asked_effort && `effort ${task.asked_effort}`,
      ...refusals(task).map((entry) => `${entry.what} ${entry.value} refused by ${entry.runtime}`)].filter(Boolean);
    const from = this.movedFrom(task);
    const head = `${task.id} [${task.status}] "${oneLine(task.title)}" for ${task.requester_name ?? 'unknown'} in ${where}${rounds}${asked.length ? ` (${asked.join(', ')})` : ''}${from ? ` (moved from ${from} to ${task.runtime})` : ''}${task.parent_id ? ` (follows ${task.parent_id})` : ''}${this.progressNote(task, delivery, parts.length > 0)}`;
    if (!detail) return head;
    const sent = delivery?.sent;
    const waitingQuestion = task.status === 'waiting' && delivery?.reportState === 'needs_user';
    // Progress updates the task snapshot, not the final report it will relay.
    // Use that report's text only when it belongs to the current round.
    const final = showDraft || waitingQuestion
      ? this.db.prepare('SELECT draft, question FROM task_reports WHERE id = ? AND round = ?').get(delivery.reportId, task.round ?? 1)
      : null;
    const draft = final?.draft ?? task.draft;
    const question = waitingQuestion ? final?.question ?? task.question : task.question;
    const occurrence = this.roundOf(task).timer_resume;
    const worker = occurrence && this.timerWorkerState(occurrence);
    return [head,
      ...(worker ? [`timer: occurrence_id=${occurrence} phase=${worker.phase} reason=${worker.reason}`] : []),
      `origin: message_id=${metadataTag(task.origin_message ?? '')} event=${metadataTag(task.origin_event ?? '')}`,
      ...(delivery ? [`report_id=${delivery.reportId}${task.work_key ? ` work_key=${task.work_key}` : ''}`] : []),
      ...(task.round > 1 ? this.rounds(task.id).slice(1).map((round) => `round ${round.round}: from ${round.requester_name ?? 'unknown'}`
        + ` message_id=${metadataTag(round.origin_message ?? '')} event=${metadataTag(round.origin_event ?? '')}${round.outcome ? ` (${round.outcome})` : ''}`) : []),
      ...(task.summary ? [`summary: ${oneLine(clip(task.summary, SUMMARY_CHARS))}`] : []),
      ...(question ? [`question waiting: ${oneLine(clip(question, SUMMARY_CHARS))}`] : []),
      ...(JSON.parse(task.artifacts_json).length ? [`artifacts: ${JSON.parse(task.artifacts_json).map(oneLine).join(', ')}`] : []),
      ...(sent ? [`sent ${new Date(sent.at).toISOString().slice(0, 16)}Z as message_id=${metadataTag(sent.messageId ?? '')}: ${oneLine(clip(sent.text, SUMMARY_CHARS))}`] : []),
      ...parts.map((part) => `${part.status === 'COMMITTED' ? 'Already sent' : 'Delivery unconfirmed'}: ${oneLine(clip(part.text, SUMMARY_CHARS))}`),
      ...(showDraft && draft ? [`${parts.length || delivery.parts?.confirmed ? 'original draft, check prior parts' : 'draft never sent'}:\n${clip(draft, PARENT_DRAFT_CHARS).split('\n').map((line) => `| ${line}`).join('\n')}`] : []),
      ...(task.model || task.effort ? [`worker: ${[task.runtime, task.model && `model ${task.model}`, task.effort && `effort ${task.effort}`].filter(Boolean).join(', ')}`] : []),
      `turns: ${task.turns}, updated ${new Date(task.updated_at_ms).toISOString().slice(0, 16)}Z`,
    ].join('\n');
  }

  ago(ms) {
    const minutes = Math.max(0, Math.round((this.now() - ms) / 60_000));
    return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
  }

  // For a progress question: how long a task has been at work, and what
  // became of its latest result.
  progressNote(task, delivery, partial) {
    const parts = [];
    const startedAt = this.running.get(task.id)?.startedAt;
    if (task.status === 'running' && startedAt) parts.push(`working for ${this.ago(startedAt)}`);
    if (delivery) {
      const what = delivery.reportState === 'needs_user' ? 'question' : 'result';
      if (delivery.state === 'sent') parts.push(`${what} sent ${this.ago(delivery.sent?.at ?? delivery.at)} ago${delivery.sent?.messageId ? ` as message_id=${metadataTag(delivery.sent.messageId)}` : ''}`);
      else if (delivery.state === 'silent') parts.push(`${what} not sent: you stayed silent on it`);
      else if (['sending', 'uncertain', 'failed'].includes(delivery.state)) parts.push(`${what} delivery ${delivery.state}, check receipts before retrying`);
      else if (partial || delivery.state === 'partial') parts.push(`${what} delivery incomplete`);
      else if (delivery.state === 'unrelayed') parts.push(`${what} never sent`);
      else if (delivery.state === 'settled') parts.push(`${what} handled, delivery not verified`);
      else parts.push(`${what} not sent yet`);
      if (delivery.parts) parts.push(`${delivery.parts.confirmed} of ${delivery.parts.total} parts confirmed`);
    }
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  // What became of a task's latest final report: sent (when, as which
  // message, what it said), answered with silence, never relayed, or still on
  // its way. 'settled' is a report settled before this was recorded. A round
  // its worker handed back has no result.
  delivery(task) {
    const row = this.db.prepare(`SELECT r.id, r.state, r.created_at_ms, d.inbox_id, d.settled_at_ms, d.settled_by, d.outbox_id
      FROM task_reports r LEFT JOIN task_report_deliveries d ON d.report_id = r.id
      WHERE r.task_id = ? AND r.state != 'progress' AND NOT EXISTS (SELECT 1 FROM task_rounds x
        WHERE x.task_id = r.task_id AND x.round = r.round AND x.outcome = 'handed_back')
      ORDER BY r.id DESC LIMIT 1`).get(task.id);
    if (!row) return null;
    const { state, sent = null, parts } = reportDelivery(this.db, row);
    return { reportId: row.id, reportState: row.state, createdAt: row.created_at_ms, state,
      at: row.settled_at_ms, sent, ...(parts && { parts: partSummary(parts) }) };
  }

  // requester: { id, chatId, direct } lists what one person asked for (a
  // round of theirs counts), ended tasks included, the latest at work first:
  // in a group only what was asked in that chat, in a direct chat everything
  // they asked for.
  list({ taskId = null, query = '', includeEnded = false, requester = null } = {}) {
    if (taskId) {
      const task = this.get(taskId);
      return task ? [this.card(task, { detail: true })] : [];
    }
    // A search looks past the working set at the dormant tasks too.
    let rows = requester
      ? this.askedBy(requester, ASKER_TASKS)
      : includeEnded ? this.db.prepare('SELECT * FROM tasks ORDER BY created_at_ms DESC LIMIT 200').all()
        : [...this.workingSet(), ...(query ? this.dormant() : [])];
    if (query) {
      const grams = bigrams(query);
      rows = rows.map((task) => ({ task, score: similarity(grams, this.termsFor(task)) }))
        .filter((row) => row.score > 0.15).sort((a, b) => b.score - a.score).map((row) => row.task);
    }
    const lines = rows.map((task) => this.card(task));
    // The working set leaves the dormant tasks out: they are named, so a
    // question about them still finds them.
    const dormant = requester || includeEnded || query ? [] : this.dormant();
    if (dormant.length) {
      lines.push(`Also waiting, with nothing for days: ${dormant.map((task) => `${task.id} (${this.ago(task.updated_at_ms)})`).join(', ')}. task_id= shows one.`);
    }
    return lines;
  }

  // The tasks a person asked for, newest first: in a direct chat all of
  // theirs, in a group only those asked there (a group hears only of its own).
  askedBy(requester, limit = -1) {
    return this.db.prepare(`SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_rounds
        WHERE requester_id = ?${requester.direct ? '' : ' AND origin_chat = ?'})
      ORDER BY updated_at_ms DESC, rowid DESC LIMIT ?`).all(...[requester.id, ...(requester.direct ? [] : [requester.chatId]), limit]);
  }

  // Whose tasks a worker may look up: what the requester of its current round
  // asked for, scoped as askedBy scopes it. Null when that is unknown.
  requesterScope(task) {
    const round = this.roundOf(task);
    return round.requester_id
      ? { id: round.requester_id, chatId: round.origin_chat, direct: round.origin_chat_type === 'p2p' } : null;
  }

  // task_list for a worker: the tasks in its requester's scope only, never
  // another person's; one in detail with the directory it worked in.
  listForWorker(taskId, { taskId: wanted = null, query = '' } = {}) {
    const own = this.get(taskId);
    const requester = own ? this.requesterScope(own) : null;
    if (!requester) return [];
    if (wanted) {
      const task = this.askedBy(requester).find((row) => row.id === wanted);
      return task ? [`${this.card(task, { detail: true })}\ndirectory: ${task.workdir}`] : [];
    }
    return this.list({ query, requester });
  }

  // Message ids that belong to a task: its routed inputs and what the router
  // sent for it: outbox rows attributed to the origin of one of its rounds, and
  // the message that relayed one of its reports (the delivery that settled it,
  // whatever input the router decided it on).
  // The task a message belongs to: one it was input to, or one whose request
  // or report the agent sent as it. `ownOnly` asks only about the agent's own
  // messages: a thread's root is every reply's parent, so a person's request
  // that opened a thread says nothing about whom a later reply there is for.
  taskForMessage(messageId, { ownOnly = false } = {}) {
    if (!messageId) return null;
    if (!ownOnly) {
      this.viaInput ??= this.db.prepare(`SELECT i.task_id FROM task_inputs i JOIN connector_events e ON e.seq = i.seq
        WHERE e.message_id = ? ORDER BY i.id DESC LIMIT 1`);
      const viaInput = this.viaInput.get(messageId);
      if (viaInput) return viaInput.task_id;
    }
    // Most thread roots were posted by someone else. Avoid ordering two
    // sets of rounds and reports when this agent never sent the message.
    this.sentMessage ??= this.db.prepare('SELECT 1 FROM outbox WHERE remote_message_id=? LIMIT 1');
    if (!this.sentMessage.get(messageId)) return null;
    // Prefer the round that requested the send, then the report it relayed.
    this.viaOutbox ??= this.db.prepare(`SELECT COALESCE(
      (SELECT r.task_id FROM task_rounds r JOIN outbox o ON o.inbound_seq = r.origin_seq
        WHERE o.remote_message_id = ? ORDER BY r.opened_at_ms DESC LIMIT 1),
      (SELECT r.task_id FROM task_report_deliveries d JOIN task_reports r ON r.id = d.report_id
        JOIN outbox o ON o.id = d.outbox_id WHERE o.remote_message_id = ? ORDER BY d.settled_at_ms DESC LIMIT 1)
    ) AS id`);
    return this.viaOutbox.get(messageId, messageId).id;
  }

  // An attachment can have its own provider message ID. Use only the
  // confirmed outbox binding, scoped to this account and conversation.
  boundReplies(event) {
    // Older callers without an event envelope only support the original lookup.
    if (!event.parentId || !event.connectorInstance || !event.scopeKey) return null;
    this.boundReply ??= this.db.prepare(`SELECT DISTINCT o.connector, o.conv_key, o.status, r.task_id
      FROM outbox o JOIN task_reports r ON r.id IN (
        SELECT report_id FROM task_report_deliveries WHERE outbox_id = o.id
        UNION ALL SELECT report_id FROM task_report_parts WHERE outbox_id = o.id
      )
      WHERE o.remote_message_id = ?`);
    const rows = this.boundReply.all(event.parentId);
    // Only an unbound message may use the legacy origin lookup. A known
    // receipt outside the current audience is not evidence for this reply.
    if (!rows.length) return null;
    const root = conversationKeyFor(event.connectorInstance, { tenant_id: event.tenantKey, id: event.chatId });
    return rows.filter(row => row.status === 'SENT' && row.connector === event.connectorInstance
      && (row.conv_key === event.scopeKey || row.conv_key === root)).map(row => row.task_id);
  }

  // Cache only tokenization, never matches, authorization or task state.
  // The exact text is the key, so a changed summary takes effect immediately.
  termsFor(task) {
    const text = `${task.title} ${task.summary}`;
    if (text.length > 4096) return bigrams(text);
    const cached = this.taskTerms.get(text);
    if (cached) return cached;
    const terms = bigrams(text);
    if (this.taskTerms.size >= 8 * RECENT_ENDED) this.taskTerms.delete(this.taskTerms.keys().next().value);
    this.taskTerms.set(text, terms);
    return terms;
  }

  // Tasks an incoming line may belong to, with why. Exact signals first; word
  // overlap only ranks. Only the owner may point across conversations.
  candidatesFor(event, options) {
    return this.#rankedTasks(event, options).map(hit => ({ ...hit, task: this.get(hit.task.id) }));
  }

  // Hints use only these small fields plus the matching rounds. Leave the
  // worker drafts and attachments out even for exact thread matches.
  #rankedTasks(event, { owner = false } = {}) {
    const hits = [];
    // In a thread every reply's parent is the root: only a root the agent
    // sent itself makes the reply one to its task's message.
    const bound = this.boundReplies(event);
    const replyTasks = new Set(bound);
    if (bound === null) {
      const id = this.taskForMessage(event.parentId, {
        ownOnly: Boolean(event.threadRootId) && event.parentId === event.threadRootId,
      });
      if (id) replyTasks.add(id);
    }
    let query;
    // The working set, and past it the tasks an exact signal names: the one
    // this line replies to and those asked in its thread, however long ago.
    const threads = this.threadTasks(event.chatId, event.threadId, event.threadRootId);
    const fields = 'id, round, status, updated_at_ms';
    const details = fields + ', title, summary, ended_at_ms, origin_seq, requester_name';
    let pool;
    if (!owner && !replyTasks.size && !threads.length) {
      // Without a link, only a live question waiting for this person can
      // match. A missing round still needs the legacy origin fallback below.
      this.waitingFor ??= this.db.prepare(`SELECT t.id, t.round, t.status, t.updated_at_ms FROM tasks t
        LEFT JOIN task_rounds r ON r.task_id=t.id AND r.round=t.round
        WHERE t.ended_at_ms IS NULL AND t.status='waiting' AND t.updated_at_ms>=?
          AND (r.task_id IS NULL OR (r.requester_id IS ? AND r.origin_scope IS ?))
        ORDER BY t.created_at_ms`);
      this.legacyThread ??= this.db.prepare(`SELECT 1 FROM tasks t WHERE t.origin_chat=? AND t.origin_thread=?
        AND NOT EXISTS (SELECT 1 FROM task_rounds WHERE task_id=t.id) LIMIT 1`);
      if (!event.threadId || !this.legacyThread.get(event.chatId ?? null, event.threadId)) {
        pool = this.waitingFor.all(this.dormantBefore(), event.senderId ?? null, event.scopeKey ?? null);
      }
    }
    pool ??= this.#workingRows(owner ? fields + ', title, summary' : fields);
    this.hintTask ??= this.db.prepare(`SELECT ${details} FROM tasks WHERE id=?`);
    const known = new Set(pool.map((task) => task.id));
    for (const id of [...replyTasks, ...threads]) {
      if (!id || known.has(id)) continue;
      const task = this.hintTask.get(id);
      if (task) { pool.push(task); known.add(id); }
    }
    if (!pool.length) return [];
    // Fetch only the fields used by routing, once per input. Round history
    // can contain large worker artifacts and must remain in round order.
    const byTask = new Map();
    this.routingRounds ??= this.db.prepare(`SELECT task_id, round, origin_chat, origin_thread, requester_id, origin_scope
      FROM task_rounds WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id, round`);
    for (const row of this.routingRounds.all(JSON.stringify(pool.map(task => task.id)))) {
      if (!byTask.has(row.task_id)) byTask.set(row.task_id, []);
      byTask.get(row.task_id).push(row);
    }
    for (const task of pool) {
      // Where any of its rounds was asked; who it waits for is its round's.
      const asked = byTask.get(task.id) ?? [this.roundOf(this.get(task.id), 1)];
      const current = asked.find((round) => round.round === task.round) ?? asked.at(-1);
      const sameChat = asked.some((round) => round.origin_chat && round.origin_chat === event.chatId);
      if (!owner && !sameChat && !replyTasks.has(task.id)) continue;
      const reasons = [];
      let weight = 0;
      if (replyTasks.has(task.id)) {
        reasons.push('replies to its message');
        weight += 5;
      }
      if (event.threadId && asked.some((round) => round.origin_chat === event.chatId && round.origin_thread === event.threadId)) {
        reasons.push('same thread');
        weight += 4;
      }
      if (task.status === 'waiting' && current.requester_id === event.senderId && current.origin_scope === event.scopeKey) {
        reasons.push('waiting for this person');
        weight += 4;
      }
      // Only an owner can match on text alone. Other senders need an exact
      // signal before we read the task's text or tokenize the input.
      if (!owner && !weight) continue;
      const candidate = 'title' in task ? task : this.hintTask.get(task.id);
      query ??= bigrams(event.content);
      if (similarity(query, this.termsFor(candidate)) > 0.25) {
        reasons.push('similar words');
        weight += 1;
      }
      if (weight) hits.push({ task: candidate, reasons, weight });
    }
    // Of equal weight, the task that moved last first.
    return hits.sort((a, b) => b.weight - a.weight || b.task.updated_at_ms - a.task.updated_at_ms)
      .slice(0, CANDIDATES).map(hit => owner ? { ...hit, task: this.hintTask.get(hit.task.id) } : hit);
  }

  // What a task is doing, as the router needs it to route: working, waiting
  // for whom and for how long, or ended and how long ago, and how many rounds
  // it had.
  state(task) {
    const rounds = task.round > 1 ? `, ${task.round} rounds` : '';
    if (task.status === 'running' || task.status === 'queued') return `working${rounds}`;
    if (task.status === 'waiting') {
      return `waiting for ${this.roundOf(task).requester_name ?? task.requester_name ?? 'the requester'} for ${this.ago(task.updated_at_ms)}${rounds}`;
    }
    if (!ENDED.has(task.status)) return `${task.status}${rounds}`;
    return `${task.status} ${this.ago(task.ended_at_ms ?? task.updated_at_ms)} ago${rounds}`;
  }

  // The daemon line an input carries when tasks may relate to it: facts about
  // where the input is and what each task is doing, with the request of its
  // current round (or its last, once it ended): a title is written when a task
  // is created and says nothing of the rounds since. Whether the input belongs
  // to one is the router's call, made on what the input asks for.
  hintFor(event, options) {
    const hits = this.#rankedTasks(event, options);
    if (hits.length === 0) return '';
    return `[daemon tasks] near this input: ${hits.map(({ task, reasons }) => {
      const asked = this.roundRequest(task);
      return `${task.id} [${this.state(task)}] "${oneLine(clip(task.title, 60))}"${asked ? ` ${ENDED.has(task.status) ? 'last asked' : 'now on'}: "${asked}"` : ''} (${reasons.join(', ')})`;
    }).join(' · ')}`;
  }

  // The start of what a task's current round asked, without the line's metadata.
  roundRequest(task) {
    const round = this.roundOf(task);
    this.requestForRound ??= this.db.prepare(`SELECT text FROM task_inputs WHERE task_id = ? AND round = ? AND role = 'owner'
      AND handed_back_at_ms IS NULL ORDER BY (seq = ?) DESC, id LIMIT 1`);
    const row = this.requestForRound.get(task.id, task.round ?? 1, round.origin_seq ?? -1);
    // The words after the line's metadata and any leading @mentions.
    const text = oneLine(String(row?.text ?? '').replace(/^\[[^\]]*\]\s*/, '').replace(/@_user_\d+\s*/g, '')).replace(/^(?:@\S+\s+)+/, '').trim();
    return text ? clip(text, HINT_REQUEST_CHARS).replace(/"/g, "'") : '';
  }

  // What the Skills pushed with this turn's brief are searched by
  // (agents[].ovSkillRecall): the task's title and what its current round
  // asked, without the lines' metadata. Only for the turn that starts the
  // task or a round, or that rebuilds a session the runtime lost; '' for the
  // other turns, whose session already has its round's Skills.
  skillQuery(task) {
    const round = (task.round ?? 1) > 1 ? this.roundOf(task) : null;
    const opening = round ? task.turns + 1 === round.first_turn : task.turns === 0;
    const rebuilt = task.turns > 0 && !task.native_session;
    if (!opening && !rebuilt) return '';
    const asked = this.db.prepare(`SELECT text FROM task_inputs WHERE task_id = ? AND round = ? AND role = 'owner'
      AND handed_back_at_ms IS NULL ORDER BY id`).all(task.id, task.round ?? 1)
      .map((row) => String(row.text ?? '').replace(/^\[[^\]]*\]\s*/, '').replace(/@_user_\d+\s*/g, '').trim())
      .filter(Boolean);
    return [task.title, ...asked].filter(Boolean).join('\n');
  }

  // ---- router commands ------------------------------------------------------

  nextId() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tasks").get();
    return `t${Number(row.n) + 1}`;
  }

  // rows: accepted connector_events rows (oldest first); the first one is the
  // origin the result answers.
  create({ rows, title, workKey = null, requestKey = null, note = '', reportToOwner = false, leads = '', requester = null, runtime = null, parent = null, model = null, effort = null, askedRuntime = null, workerProfile = null }) {
    if (!rows.length) throw new Error('a task needs at least one input');
    if (parent && !this.get(parent)) throw new Error(`no task ${parent} to follow`);
    const [origin] = rows;
    const id = this.nextId();
    const time = this.now();
    const workdir = path.join(this.config.workspace, 'tasks', id);
    fs.mkdirSync(workdir, { recursive: true });
    // A task asked onto a runtime starts there, whatever workers run on now.
    if (askedRuntime) runtime = askedRuntime;
    // An asked model is one of the runtime it was checked against.
    const asked = { asked_model: model || null, asked_model_runtime: model ? runtime : null, asked_effort: effort || null };
    const settings = this.settingsFor(runtime, asked);
    this.transaction(() => {
      this.db.prepare(`INSERT INTO tasks(id, title, status, origin_seq, origin_event, origin_instance, origin_scope, origin_chat,
        origin_thread, origin_message, origin_chat_type, origin_source, requester_id, requester_name, note, report_to_owner, leads, runtime, model, effort,
        worker_profile, asked_model, asked_effort, asked_runtime, asked_model_runtime, session_id, workdir, parent_id, created_at_ms, updated_at_ms,
        work_key, request_key)
        VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, clip(title, 120), origin.seq, origin.event_id, origin.connector_instance, origin.scope_key, origin.chat_id ?? null,
        origin.thread_id ?? null, origin.message_id ?? null, origin.chat_type ?? null, origin.source, origin.sender_id ?? null,
        requester, clip(note, 400), reportToOwner ? 1 : 0, clip(String(leads ?? '').trim(), 3000), runtime, settings.model, settings.effort,
        workerProfile, asked.asked_model, asked.asked_effort, askedRuntime || null, asked.asked_model_runtime, randomUUID(), workdir, parent, time, time,
        workKey, requestKey,
      );
      this.insertRound(id, 1, origin, requester, { firstTurn: 1 });
      this.bindTimerRound(id, 1, rows);
      for (const row of rows) this.addInput(id, row, 'owner', 1);
      // The asked runtime cannot serve now: the task starts where a task
      // leaving it would go, as a move off it; the asked model waits for it.
      const start = askedRuntime ? this.startRuntime(askedRuntime) : null;
      if (start && start !== askedRuntime) {
        this.handOver(this.get(id), start, { reason: 'exhausted', detail: this.runtimes?.unavailable?.(askedRuntime)?.reason ?? '' });
      }
    });
    this.recordActivity('task.created', { summary: `${id} ${title}`, inboundSeq: origin.seq, metadata: { task: id, ...(workKey ? { workKey } : {}), ...(workerProfile ? { workerProfile } : {}), ...(parent ? { parent } : {}) } });
    this.request(id);
    return this.get(id);
  }

  addInput(taskId, row, role, round = this.get(taskId)?.round ?? 1) {
    const text = this.lineFor(row);
    this.db.prepare('INSERT INTO task_inputs(task_id, seq, role, text, created_at_ms, round) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, row.seq ?? null, role, text, this.now(), round);
  }

  insertRound(taskId, round, origin, requester, { firstTurn, reopenedFrom = null, workdir = null, session = null }) {
    this.db.prepare(`INSERT INTO task_rounds(task_id, round, ${ORIGIN.join(', ')}, first_turn, reopened_from, workdir_state,
      session_state, opened_at_ms) VALUES (${['?', '?', ...ORIGIN.map(() => '?'), '?', '?', '?', '?', '?'].join(', ')})`).run(
      taskId, round, origin.seq ?? null, origin.event_id ?? null, origin.connector_instance ?? null, origin.scope_key ?? null,
      origin.chat_id ?? null, origin.thread_id ?? null, origin.message_id ?? null, origin.chat_type ?? null, origin.source ?? null,
      origin.sender_id ?? null, requester, firstTurn, reopenedFrom, workdir, session, this.now(),
    );
  }

  // Input for a task: `owner` inputs change or answer the work it is doing
  // and reach its worker while it works (or wake a waiting one); `context`
  // ones are background. An owner input to a task that ended is a new
  // request on the same work: it reopens the task for a round of its own
  // (openRound), also one that ended blocked, when the input clears what
  // blocked it. A stopped task stays stopped, and background reopens nothing.
  route(taskId, rows, role, { requester = null, prepareInputs = null } = {}) {
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    const ended = ENDED.has(task.status);
    if (task.status === 'stopped') {
      const createCall = isCompactTools(this.config) ? 'task(action="create")' : 'task_create';
      throw Object.assign(new Error(`${taskId} was stopped. Work on it again is a new task: ${createCall} with follows=${taskId}`), { code: 'task_ended' });
    }
    if (ended && role !== 'owner') {
      throw Object.assign(new Error(`${taskId} has ended (${task.status}): a context line does not reopen it`), { code: 'task_ended' });
    }
    const opened = this.transaction(() => {
      const prior = this.db.prepare(`SELECT id, role, round, delivered_at_ms, handed_back_at_ms FROM task_inputs
        WHERE task_id = ? AND seq = ? ORDER BY id DESC LIMIT 1`);
      const promote = new Map();
      rows = rows.filter(row => {
        const last = prior.get(taskId, row.seq ?? null);
        if (!last) return true;
        // Replays never reopen an earlier round or take a hand-back.
        // Only this task's history matters. The router can assign
        // the same follow-up to several tasks, one explicit route each.
        if (ended || last.round !== task.round || last.handed_back_at_ms != null) return false;
        if (role !== 'owner' || last.role !== 'context') return false;
        if (last.delivered_at_ms == null) promote.set(row.seq, last.id);
        return true;
      });
      if (!rows.length) return null;
      if (prepareInputs) requester = prepareInputs(rows, this.roundOf(task), ended);
      const round = ended ? this.openRound(task, rows[0], requester) : null;
      if (round) this.bindTimerRound(taskId, round.round, rows);
      // Another conversation or occurrence makes this a mixed request.
      const resume = !ended && this.roundOf(task).timer_resume;
      if (resume && rows.some((row) => row.connector_instance !== 'timer' || row.kind !== 'reminder.due'
        || JSON.parse(row.event_json).data?.timer?.occurrence_id !== resume)) {
        this.db.prepare("UPDATE task_rounds SET timer_resume_state = 'mixed' WHERE task_id = ? AND round = ?")
          .run(taskId, task.round);
      }
      for (const row of rows) {
        // Reading background in an interrupted turn did not acknowledge
        // the new work. Only reuse a pending, unclaimed copy. A current
        // claim or a delivered copy must retain its original role.
        const id = promote.get(row.seq);
        if (id && this.db.prepare(`UPDATE task_inputs SET role = 'owner', seen_at_ms = NULL WHERE id = ?
          AND NOT EXISTS (SELECT 1 FROM task_input_claims WHERE input_id = ?)`).run(id, id).changes) continue;
        this.addInput(taskId, row, role, round?.round ?? task.round);
      }
      this.touch(taskId);
      if (role === 'owner' && task.status === 'waiting') this.setStatus(taskId, 'queued');
      return round;
    });
    if (!rows.length) return task;
    if (opened) {
      this.recordActivity('task.reopened', { summary: `${taskId} round ${opened.round}`, inboundSeq: rows[0].seq ?? null,
        metadata: { task: taskId, round: opened.round, from: task.status, workdir: opened.workdir_state, session: opened.session_state } });
    }
    if (role === 'owner') {
      // The request changed: an update from before is out of date.
      this.progress?.drop(taskId, 'request_changed');
      this.request(taskId);
    }
    return this.get(taskId);
  }

  // A task that ended takes a new request: the next round, asked by origin.
  // Its directory is made whole again (the sweep may have pruned or removed
  // it; a live task's is never touched after this), and its session is
  // carried on only when it is still there and not too large: otherwise the
  // round starts a fresh session from the task record (brief).
  //
  // A round that can go on in its session stays with the worker that has it:
  // on its runtime, model and effort, whatever workers or the router run on
  // now. Only a runtime out of quota moves it, when its turn is about to
  // start (leaveUnavailable). A round that cannot (its session is gone, too
  // large, or was never checkpointed) starts a fresh session anyway: it is new
  // work, and takes the runtime, model and effort workers run on now, from a
  // handover (handOver) when that is another runtime. A task that was asked
  // onto a runtime (asked_runtime) goes back to that one instead, unless it
  // is out of quota.
  openRound(task, origin, requester) {
    const number = (task.round ?? 1) + 1;
    const dir = this.dirState(task.workdir);
    const workdir = dir?.removed_at_ms != null || !isDirectory(task.workdir) ? 'removed' : dir?.pruned_at_ms != null ? 'pruned' : 'kept';
    fs.mkdirSync(task.workdir, { recursive: true });
    this.db.prepare('DELETE FROM task_workdirs WHERE path = ?').run(task.workdir);
    const state = !task.native_session ? (workdir === 'removed' ? 'deleted' : 'none')
      : this.executor.sessionState?.(task, { maxBytes: ROUND_SESSION_MAX_BYTES }) ?? 'kept';
    const target = state === 'kept' ? task.runtime : this.runtimes?.forNewWork?.(task.asked_runtime) ?? task.runtime;
    const moving = Boolean(target && task.runtime && target !== task.runtime && this.executor.supports?.(target) !== false);
    const session = moving ? 'switched' : state;
    this.insertRound(task.id, number, origin, requester, { firstTurn: task.turns + 1, reopenedFrom: task.status, workdir, session });
    this.db.prepare(`UPDATE tasks SET round = ?, status = 'queued', ended_at_ms = NULL, updated_at_ms = ?,
      native_session = ? WHERE id = ?`).run(number, this.now(), session === 'kept' ? task.native_session : null, task.id);
    if (moving) {
      // The session it leaves is the one it ended with.
      this.handOver({ ...this.get(task.id), native_session: task.native_session }, target, { reason: 'round' });
    } else if (this.runtimes && session !== 'kept') {
      // A fresh session on the same runtime: the model and effort set for it
      // now, under what task_create asked for this task.
      const settings = this.settingsFor(task.runtime, task);
      this.db.prepare('UPDATE tasks SET model = ?, effort = ? WHERE id = ?').run(settings.model, settings.effort, task.id);
    }
    return this.roundOf({ ...task, round: number });
  }

  // The runtime a task asked onto `asked` starts on: that one, or where new
  // work goes while it is out of quota.
  startRuntime(asked) {
    const to = this.runtimes?.forNewWork?.(asked) ?? asked;
    return to && this.executor.supports?.(to) !== false ? to : asked;
  }

  // The runtime a task has moved off and not gone back to, or null: the one
  // it was asked onto, else the one its latest move left because it could
  // not serve (not a round that followed the workers' runtime).
  movedFrom(task) {
    if (!task.runtime) return null;
    if (task.asked_runtime && task.asked_runtime !== task.runtime) return task.asked_runtime;
    const last = this.db.prepare('SELECT from_runtime, to_runtime, reason FROM task_handovers WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(task.id);
    return last && last.reason !== 'round' && last.to_runtime === task.runtime && last.from_runtime !== task.runtime ? last.from_runtime : null;
  }

  // The model and effort a task starting on `runtime` takes: '' for the CLI's
  // own default, null (a task without settings follows the router's) when
  // there are no worker settings. What task_create asked for the task goes
  // before either where it applies: the model on the runtime it was asked
  // for (a model of one runtime means nothing on another), the effort on a
  // runtime that has that level.
  settingsFor(runtime, { asked_model = null, asked_model_runtime = null, asked_effort = null } = {}) {
    const set = this.runtimes && runtime ? this.runtimes.modelFor(runtime) : null;
    const model = asked_model && (asked_model_runtime ?? runtime) === runtime ? asked_model : null;
    const levels = this.runtimes?.efforts?.(runtime) ?? null;
    const effort = asked_effort && (!levels || levels.includes(asked_effort)) ? asked_effort : null;
    return {
      model: model || (set ? set.model ?? '' : null),
      effort: effort || (set ? set.effort ?? '' : null),
    };
  }

  // A worker's CLI refused the model or effort task_create asked for this
  // task, which its turn ran on (refusedSetting): the task stops asking for
  // it, takes the workers' setting instead, and records the refusal for the
  // router (workerLine). False when the refused value was not an asked one.
  dropAsked(task, what, error) {
    const value = what === 'model' ? task.asked_model : task.asked_effort;
    if (!value || value !== task[what]) return false;
    const rest = { ...task, [`asked_${what}`]: null };
    const settings = this.settingsFor(task.runtime, rest);
    const refused = [...refusals(task), { what, value, runtime: task.runtime, round: task.round ?? 1, error: clip(oneLine(error), 300) }];
    this.db.prepare(`UPDATE tasks SET asked_${what} = NULL, model = ?, effort = ?, asked_refused = ?, updated_at_ms = ? WHERE id = ?`)
      .run(settings.model, settings.effort, JSON.stringify(refused), this.now(), task.id);
    this.recordActivity('task.asked_refused', {
      summary: `${task.id} ${task.runtime} refused ${what} ${value}: ${clip(oneLine(error), 160)}`,
      metadata: { task: task.id, round: task.round ?? 1, runtime: task.runtime, what, value },
    });
    return true;
  }

  // How a task's worker runs when that is not what task_create asked for it,
  // for the report the router relays (task_reports.worker): another runtime
  // than the asked one, an asked model or effort that does not apply there,
  // or one a CLI refused this round. '' when it runs as asked, or nothing was
  // asked.
  workerLine(task) {
    const refused = refusals(task).filter((entry) => (entry.round ?? 1) === (task.round ?? 1));
    const runtime = task.asked_runtime && task.runtime !== task.asked_runtime ? task.asked_runtime : null;
    const model = task.asked_model && task.model !== task.asked_model ? task.asked_model : null;
    const effort = task.asked_effort && task.effort !== task.asked_effort ? task.asked_effort : null;
    if (!runtime && !model && !effort && !refused.length) return '';
    const ran = [task.model ? `model ${task.model}` : 'its default model', task.effort ? `effort ${task.effort}` : 'its default effort'];
    const why = [
      runtime && `${runtime} ${this.runtimes?.unavailable?.(runtime) ? 'cannot serve now (its quota or usage limit is used up)' : 'could not serve when this worker started'}`,
      model && `model ${model} is one of ${task.asked_model_runtime ?? task.asked_runtime ?? 'another runtime'}`,
      effort && `${task.runtime} has no effort ${effort}`,
      ...refused.map((entry) => `${entry.runtime} refused ${entry.what} ${entry.value} (${JSON.stringify(clip(entry.error, 160))})`),
    ].filter(Boolean);
    return `on ${task.runtime} (${ran.join(', ')}), not as asked: ${why.join('; ')}`;
  }

  // Moves a task to another runtime. A task that has worked leaves a session
  // there: the handover records it and the file it is in, and until a turn on
  // the new runtime completes, each brief starts from it (handoverBrief). The
  // task's directory stays where it is. Called inside a transaction.
  handOver(task, to, { reason, detail = '' }) {
    const from = task.runtime;
    // What task_create asked for stays with the task, applied where it can be.
    const settings = this.settingsFor(to, task);
    if (task.turns > 0) {
      const session = task.last_session ?? task.native_session ?? null;
      let transcript = null;
      try { transcript = session ? this.executor.transcriptFile?.(from, task.id, session) ?? null : null; } catch { transcript = null; }
      this.db.prepare(`INSERT INTO task_handovers(task_id, round, turn, from_runtime, from_model, from_session, transcript, to_runtime,
        to_model, reason, detail, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        // A task from before workers had settings ran on the router's model.
        task.id, task.round ?? 1, task.turns, from, task.model ?? this.runtimes?.modelFor?.(from)?.model ?? null, session, transcript, to, settings.model, reason,
        clip(detail, 600), this.now());
    }
    this.db.prepare('UPDATE tasks SET runtime = ?, model = ?, effort = ?, native_session = NULL, last_session = NULL, updated_at_ms = ? WHERE id = ?')
      .run(to, settings.model, settings.effort, this.now(), task.id);
    this.recordActivity('task.runtime_switched', {
      summary: `${task.id} ${from} → ${to} (${reason})${detail ? `: ${clip(detail, 160)}` : ''}`,
      metadata: { task: task.id, round: task.round ?? 1, from, to, reason, handover: task.turns > 0 },
    });
  }

  // A task about to take a turn on a runtime that is out of quota goes to
  // one that is not, when there is one; it would only fail there.
  leaveUnavailable(task) {
    const out = this.runtimes?.unavailable?.(task.runtime);
    if (!out) return task;
    const to = this.runtimes.switchTarget(task.runtime);
    if (!to || this.movesThisRound(task) >= MOVES_PER_ROUND) return task;
    this.transaction(() => this.handOver(task, to, { reason: 'exhausted', detail: out.reason }));
    return this.get(task.id);
  }

  movesThisRound(task) {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM task_handovers WHERE task_id = ? AND round = ? AND reason != 'round'`)
      .get(task.id, task.round ?? 1).n);
  }

  // After a failed turn: whether the task moved to another runtime, queued to
  // go on there. Its runtime is out of quota, or kept failing for a passing
  // reason past the retries; never for a failure another runtime would share.
  moveOff(task, reason, detail) {
    if (!this.runtimes || this.movesThisRound(task) >= MOVES_PER_ROUND) return false;
    const to = this.runtimes.switchTarget(task.runtime);
    if (!to) return false;
    this.transaction(() => {
      this.handOver(this.get(task.id), to, { reason, detail });
      this.setStatus(task.id, 'queued');
    });
    this.retries.delete(task.id);
    this.request(task.id);
    return true;
  }

  // The handover the next turn starts from: the latest one to the task's
  // runtime that no turn there has completed since.
  pendingHandover(task) {
    if (task.native_session) return null;
    const handover = this.db.prepare('SELECT * FROM task_handovers WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(task.id);
    return handover && handover.to_runtime === task.runtime && handover.taken_at_ms == null ? handover : null;
  }

  handovers(taskId) {
    return this.db.prepare('SELECT * FROM task_handovers WHERE task_id = ? ORDER BY id').all(taskId);
  }

  // What a worker taking a task over from another runtime is told: who had
  // it and why it moved, that the directory and what was done outside it are
  // as that worker left them, its last messages, and where its whole session
  // and earlier ones are.
  handoverBrief(task, handover) {
    const why = handover.reason === 'round'
      ? `This round runs on ${handover.to_runtime}: the agent's workers run there now.`
      : handover.reason === 'exhausted'
        ? `${handover.from_runtime} cannot serve any more for now: its quota or usage limit is used up${handover.detail ? ` (${JSON.stringify(oneLine(clip(handover.detail, 200)))})` : ''}.`
        : `Its turns kept failing on ${handover.from_runtime}${handover.detail ? ` (${JSON.stringify(oneLine(clip(handover.detail, 200)))})` : ''}.`;
    const entries = handover.transcript ? recentTranscript(handover.transcript, handover.from_runtime) : [];
    const earlier = this.db.prepare(`SELECT from_runtime, transcript FROM task_handovers WHERE task_id = ? AND id < ? AND transcript IS NOT NULL
      ORDER BY id`).all(task.id, handover.id);
    return [
      `[handover] You take this task over from a worker that ran on ${handover.from_runtime}${handover.from_model ? ` (${handover.from_model})` : ''}. ${why}`,
      `You run on ${handover.to_runtime}, in the same directory (${task.workdir}), with whatever that worker left there. Before you go on, check where the work stands (files, git status and branches) and what was already done outside the directory (commits, pushes, pull requests, comments, documents); do not repeat an outside action that was already done.`,
      ...(entries.length ? [
        'The last messages of that worker\'s session, oldest first (clipped; tool output left out):',
        ...entries.map((entry) => quoted(`[${entry.role === 'tool' ? 'tool calls' : entry.role}] ${entry.text}`)),
      ] : ['That worker\'s last messages could not be read; start from the task record below.']),
      ...(handover.transcript ? [`Its whole session, if you need more of it: ${handover.transcript} (${TRANSCRIPT_FORMATS[handover.from_runtime] ?? 'JSONL'}). It is long: search or read only the parts you need.`] : []),
      ...(earlier.length ? [`Earlier sessions of this task: ${earlier.map((row) => `${row.transcript} (${row.from_runtime})`).join(', ')}.`] : []),
      'The task record follows.',
    ];
  }

  note(taskId, text) {
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    this.db.prepare('INSERT INTO task_inputs(task_id, seq, role, text, created_at_ms, round) VALUES (?, NULL, ?, ?, ?, ?)')
      .run(taskId, 'note', `[note from the agent] ${oneLine(clip(text, 600))}`, this.now(), task.round ?? 1);
  }

  stop(taskId, reason = '') {
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    if (ENDED.has(task.status)) return task;
    this.pending = this.pending.filter((id) => id !== taskId);
    this.progress?.end(taskId, 'stopped');
    const slot = this.running.get(taskId);
    slot?.handle?.stop?.();
    this.db.prepare("UPDATE tasks SET status = 'stopped', ended_at_ms = ?, updated_at_ms = ? WHERE id = ?").run(this.now(), this.now(), taskId);
    this.endRound(task, 'stopped');
    this.recordActivity('task.ended', { summary: `${taskId} stopped${reason ? `: ${reason}` : ''}`, metadata: { task: taskId, status: 'stopped' } });
    this.handBackUnseen(taskId, 'the task was stopped before its worker saw them');
    return this.get(taskId);
  }

  // Follow-ups a task holds that no turn of its worker ever took. The request
  // the task was created with is the task itself.
  unseen(taskId) {
    return this.db.prepare(`SELECT i.* FROM task_inputs i JOIN tasks t ON t.id = i.task_id WHERE i.task_id = ? AND i.role = 'owner'
      AND i.round = t.round AND i.seq IS NOT NULL AND i.seq != t.origin_seq AND i.seen_at_ms IS NULL AND i.handed_back_at_ms IS NULL ORDER BY i.id`).all(taskId);
  }

  handBackUnseen(taskId, reason) {
    const rows = this.unseen(taskId);
    if (rows.length) this.handBack(taskId, rows.map((row) => row.id), reason);
  }

  // Inputs a task will not handle go back to the router as one inbox item:
  // the original lines, so it can decide on each (a new task, an answer, or
  // nothing). Never dropped, never sent back to the same task.
  handBack(taskId, inputIds, reason) {
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    const lookup = this.db.prepare(`SELECT * FROM task_inputs WHERE id = ? AND task_id = ?
      AND round = ? AND role = 'owner' AND handed_back_at_ms IS NULL`);
    const rows = [...new Set(inputIds)].map(id => lookup.get(id, taskId, task.round)).filter(Boolean);
    if (rows.length === 0) return 0;
    const event = rows[0].seq == null ? null
      : this.db.prepare('SELECT * FROM connector_events WHERE seq = ?').get(rows[0].seq) ?? null;
    const scopeKey = event?.scope_key ?? task.origin_scope;
    const others = this.db.prepare(`SELECT DISTINCT task_id FROM task_inputs
      WHERE seq = ? AND task_id != ? AND role = 'owner' AND handed_back_at_ms IS NULL`);
    const lines = rows.map(row => {
      const assigned = others.all(row.seq, taskId).map(other => other.task_id);
      return assigned.length ? `[also assigned to ${assigned.join(', ')}] ${row.text}` : row.text;
    });
    const item = {
      text: [
        `[task handback] task=${task.id} title="${oneLine(clip(task.title, 80))}" reason="${oneLine(clip(reason, 200))}"`,
        'Handle only the part this task returned. Do not repeat work assigned to other tasks. Never route them back to that task.',
        ...lines,
      ].join('\n'),
      seq: null,
      scopeKey,
      chatType: 'p2p',
      scope: { kind: 'task', key: scopeKey },
    };
    const meta = {
      chatId: event?.chat_id ?? task.origin_chat, threadId: event?.thread_id ?? task.origin_thread, source: event?.source ?? task.origin_source,
      instance: event?.connector_instance ?? task.origin_instance, kind: 'task.handback', chatType: event?.chat_type ?? task.origin_chat_type,
      from: `task ${task.id}`,
    };
    const entry = this.transaction(() => {
      const mark = this.db.prepare('UPDATE task_inputs SET handed_back_at_ms = ? WHERE id = ?');
      for (const row of rows) mark.run(this.now(), row.id);
      this.db.prepare(`DELETE FROM task_input_claims WHERE input_id IN (${rows.map(() => '?').join(', ')})`).run(...rows.map((row) => row.id));
      return this.inbox.persist(item, meta);
    });
    this.inbox.publish(entry);
    this.recordActivity('task.handed_back', { summary: `${task.id} handed back ${rows.length}: ${oneLine(clip(reason, 120))}`,
      inboundSeq: rows[0].seq ?? null, metadata: { task: task.id, inputs: rows.length } });
    return rows.length;
  }

  setStatus(taskId, status) {
    this.db.prepare('UPDATE tasks SET status = ?, updated_at_ms = ?, ended_at_ms = ? WHERE id = ?')
      .run(status, this.now(), ENDED.has(status) ? this.now() : null, taskId);
    if (ENDED.has(status)) this.endRound(this.get(taskId), status);
  }

  endRound(task, outcome) {
    if (!task) return;
    this.db.prepare('UPDATE task_rounds SET ended_at_ms = ?, outcome = ? WHERE task_id = ? AND round = ?')
      .run(this.now(), outcome, task.id, task.round ?? 1);
  }

  touch(taskId) {
    this.db.prepare('UPDATE tasks SET updated_at_ms = ? WHERE id = ?').run(this.now(), taskId);
  }

  // ---- worker side ----------------------------------------------------------

  // task_check: the inputs routed since the worker last saw any.
  check(taskId) {
    const rows = this.undelivered(taskId);
    this.transaction(() => this.claimInputs(this.get(taskId), rows));
    return rows;
  }

  undelivered(taskId) {
    return this.db.prepare(`SELECT * FROM task_inputs WHERE task_id = ? AND delivered_at_ms IS NULL AND handed_back_at_ms IS NULL
      AND id NOT IN (SELECT input_id FROM task_input_claims) ORDER BY id`).all(taskId);
  }

  // The inputs a worker may hand back: owner inputs routed to its task (the
  // request that created the task is the task itself). A context line asks
  // nothing of the worker and is already decided: it is ignored, not handed back.
  inputsBySeq(taskId, seqs) {
    const task = this.get(taskId);
    if (!task) return [];
    return seqs.map((seq) => (seq === task.origin_seq ? null : this.db.prepare(`SELECT * FROM task_inputs WHERE task_id = ? AND seq = ?
      AND round = ? AND role = 'owner' AND handed_back_at_ms IS NULL ORDER BY id DESC LIMIT 1`).get(taskId, seq, task.round))).filter(Boolean);
  }

  claimInputs(task, rows) {
    const claim = this.db.prepare('INSERT INTO task_input_claims(input_id, task_id, turn) VALUES (?, ?, ?)');
    const seen = this.db.prepare('UPDATE task_inputs SET seen_at_ms = COALESCE(seen_at_ms, ?) WHERE id = ?');
    for (const row of rows) {
      claim.run(row.id, task.id, task.turns);
      seen.run(this.now(), row.id);
    }
  }

  // A turn that failed after its final report acknowledges what the worker
  // had taken when it filed that report, and nothing it took after.
  settleInputs(task, result, { reported = false } = {}) {
    this.transaction(() => {
      if (!result.error || reported) {
        this.db.prepare(`UPDATE task_inputs SET delivered_at_ms = ? WHERE id IN
          (SELECT input_id FROM task_input_claims WHERE task_id = ? AND turn = ?${result.error ? ' AND reported = 1' : ''})`)
          .run(this.now(), task.id, task.turns);
      }
      this.db.prepare('DELETE FROM task_input_claims WHERE task_id = ?').run(task.id);
      // Only a successful turn is a checkpoint we can resume. After an
      // interrupted/failed turn, reconstruct from our ledger in a new session.
      const session = result.error ? null : result.nativeSession ?? (['codex', 'agy'].includes(task.runtime) ? null : task.session_id);
      // The session this turn ran in, failed or not: a handover points to it.
      const ran = result.nativeSession ?? (['codex', 'traex', 'agy'].includes(task.runtime) ? task.native_session : task.session_id);
      this.db.prepare('UPDATE tasks SET native_session = ?, last_session = COALESCE(?, last_session) WHERE id = ?')
        .run(session, ran ?? null, task.id);
      // A completed turn on the runtime a task moved to: the new session has
      // taken the work over, and later briefs no longer carry the handover.
      if (!result.error || reported) {
        this.db.prepare(`UPDATE task_handovers SET taken_at_ms = ? WHERE task_id = ? AND to_runtime = ? AND taken_at_ms IS NULL`)
          .run(this.now(), task.id, task.runtime);
      }
    });
  }

  reportsToOwner(task) {
    return task.report_to_owner === 1 || Boolean(task.note?.trim().toLowerCase().startsWith(LEGACY_OWNER_REPORT_NOTE));
  }

  allowsProgressRoute(task, chatType) {
    if (this.reportsToOwner(task)) return false;
    // Older notes could be the only place a private route was recorded.
    return chatType !== 'group' || task.report_to_owner != null || !task.note?.trim();
  }

  allowsPublicCheckpoint(task, event) {
    if (!this.allowsProgressRoute(task, event.chatType)) return false;
    // Every input of the task, in any round, came from the request's own
    // chat: an update must not carry what was said to other people. The
    // chat's threads have the same members, so they count as one place. A task
    // it follows is background, not an input.
    return !this.db.prepare(`SELECT 1 FROM task_inputs i LEFT JOIN connector_events e ON e.seq = i.seq
      WHERE i.task_id = ? AND i.seq IS NOT ?
        AND (e.seq IS NULL OR e.connector_instance IS NOT ? OR e.tenant_key IS NOT ? OR e.chat_id IS NOT ?) LIMIT 1`)
      .get(task.id, event.seq, event.connectorInstance, event.tenantKey, event.chatId);
  }

  // Where an interim update of the task's current round would go (the
  // round's request, as TaskProgress.originFor reads it), or null when the
  // round takes none: progress is off, the task reports to the owner, the
  // request is not a person's Lark chat message, or an input of the task came
  // from another chat.
  progressOrigin(task) {
    if (!this.progress) return null;
    const origin = this.progress.originFor(this.roundOf(task));
    return origin && this.allowsPublicCheckpoint(task, origin) ? origin : null;
  }

  // Whether the task's worker may share an interim result now: its turn is
  // on, has filed no final report, and has read every follow-up to the
  // request, and the round takes an update. { task, round, turn, origin },
  // or { reason } when it may not.
  progressLive(taskId) {
    const slot = this.running.get(taskId);
    const task = this.get(taskId);
    if (this.stopped || !slot || task?.status !== 'running') return { reason: 'not_running' };
    if (slot.finalReported) return { reason: 'final_report' };
    if (this.unseen(taskId).length > 0) return { reason: 'unread_input' };
    const origin = this.progressOrigin(task);
    if (!origin) return { reason: 'not_shareable' };
    return { task, round: this.roundOf(task), turn: slot.turn, origin };
  }

  // Take this snapshot before settleInputs clears the turn's claims.
  // A worker may return its answer without calling task_report.
  claimedOwnerInput(task) {
    return this.db.prepare(`SELECT MAX(i.id) AS id FROM task_input_claims c JOIN task_inputs i ON i.id = c.input_id
      WHERE c.task_id = ? AND c.turn = ? AND i.round = ? AND i.role = 'owner'
        AND i.seq IS NOT NULL AND i.handed_back_at_ms IS NULL`).get(task.id, task.turns, task.round ?? 1).id;
  }

  report(taskId, { state, summary = '', draft = '', question = '', artifacts = [], publicProgress = '' }) {
    if (!REPORT_STATES.includes(state)) throw new Error(`state must be one of ${REPORT_STATES.join(', ')}`);
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    const reportArtifacts = [...new Set(artifacts.map((item) => clip(item, 300)))];
    this.db.prepare(`INSERT INTO task_reports(task_id, state, summary, draft, question, structured,
        created_at_ms, round, artifacts_json, worker, owner_input_id)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(taskId, state, clip(summary, 4_000), clip(draft, 20_000), clip(question, 2_000), this.now(), task.round ?? 1,
        JSON.stringify(reportArtifacts), this.workerLine(task), state === 'progress' ? null : this.claimedOwnerInput(task));
    const known = JSON.parse(task.artifacts_json);
    const merged = [...new Set([...known, ...artifacts.map((item) => clip(item, 300))])].slice(0, 50);
    this.db.prepare(`UPDATE tasks SET summary = ?, question = ?, draft = ?, artifacts_json = ?, updated_at_ms = ? WHERE id = ?`)
      .run(clip(summary || task.summary, 4_000), state === 'needs_user' ? clip(question, 2_000) : '',
        clip(draft || task.draft, 20_000), JSON.stringify(merged), this.now(), taskId);
    if (state === 'progress') {
      if (this.progress && publicProgress) this.progress.submit(taskId, publicProgress);
    } else {
      const slot = this.running.get(taskId);
      if (slot) slot.finalReported = true;
      // The result supersedes any update still on its way.
      this.progress?.drop(taskId, 'final_report');
      this.db.prepare('UPDATE task_input_claims SET reported = 1 WHERE task_id = ?').run(taskId);
    }
    return this.get(taskId);
  }

  // ---- scheduling -----------------------------------------------------------

  // A task with a turn running needs nothing more: what was routed to it
  // meanwhile is still undelivered when the turn ends (afterTurn).
  request(taskId) {
    if (this.stopped || this.pending.includes(taskId) || this.running.has(taskId)) return;
    this.pending.push(taskId);
    this.pump();
  }

  // Slots in force now: `slots` turns at once, plus up to `reservedSlots`
  // more that only a follow-up may take. The instance's counts, overridden by
  // the persisted slot overrides. Read on every pump and in the
  // overview, so a raised limit starts waiting tasks at once and a lowered
  // one drains: no running turn is stopped.
  limits() {
    const set = this.runtimes?.limits?.({ slots: this.slots, reservedSlots: this.reservedSlots }) ?? {};
    const slots = Number.isInteger(set.slots) && set.slots > 0 ? set.slots : this.slots;
    const reservedSlots = Number.isInteger(set.reservedSlots) && set.reservedSlots >= 0 ? set.reservedSlots : this.reservedSlots;
    return { slots, reservedSlots };
  }

  pump() {
    const { slots, reservedSlots } = this.limits();
    while (!this.stopped && this.pending.length > 0) {
      const reserved = [...this.running.values()].filter((slot) => slot.reserved).length;
      const normal = this.running.size - reserved;
      let index = normal < slots ? 0 : -1;
      // Beyond the normal slots only a follow-up to a task that already ran,
      // and only while all turns together stay under both counts: after a
      // lowered limit, the normal turns past it use up the reserved slots too.
      if (index < 0 && this.running.size < slots + reservedSlots) {
        index = this.pending.findIndex((id) => { const task = this.get(id); return (task?.turns ?? 0) > 0 || Boolean(task?.parent_id); });
      }
      if (index < 0) return;
      const [taskId] = this.pending.splice(index, 1);
      const task = this.get(taskId);
      if (!task || task.status === 'stopped') continue;
      // Check again when a slot actually becomes available, including on
      // restore and transient retries. Never restart a cancelled occurrence.
      const round = this.roundOf(task);
      if (round.timer_resume && round.timer_resume_state !== 'unverified') {
        const state = this.timerWorkerState(round.timer_resume);
        if (['unverified', 'expired', 'completed', 'cancelled'].includes(state.phase)) {
          this.recordActivity('timer.recovery_held', { summary: `${task.id}: ${state.reason}`, inboundSeq: state.originSeq });
          continue;
        }
      }
      void this.runTurn(task, { reserved: normal >= slots });
    }
  }

  brief(task, inputs) {
    const round = (task.round ?? 1) > 1 ? this.roundOf(task) : null;
    // The first turn of a round that reopened the task.
    const opening = Boolean(round) && task.turns + 1 === round.first_turn;
    const recovery = task.turns > 0 && !task.native_session;
    const lost = opening && recovery && ['deleted', 'large'].includes(round.session_state);
    // A task that moved to another runtime starts there from the handover,
    // until a turn on that runtime completes.
    const handover = recovery ? this.pendingHandover(task) : null;
    const prefix = handover
      ? [...this.handoverBrief(task, handover),
        ...(task.recovering ? ['The daemon also restarted since: the last turn may have stopped part way.'] : [])]
      : task.recovering
      ? ['The daemon restarted while you were working on this task. Check your directory and what you already did (files, commits, issues, comments) before repeating any outside action.']
      : lost ? [round.session_state === 'large'
        ? 'Your session from the earlier rounds of this task grew too long to carry on: you start a fresh one from this brief, rebuilt from the task record.'
        : 'Your session from the earlier rounds of this task was deleted to save disk some days after it ended: this brief is rebuilt from the task record.']
      : recovery ? ['The previous worker session could not be safely resumed. Check existing work before repeating any outside action.'] : [];
    if (recovery) inputs = this.db.prepare('SELECT * FROM task_inputs WHERE task_id = ? AND handed_back_at_ms IS NULL ORDER BY id').all(task.id);
    const owner = inputs.filter((row) => row.role === 'owner');
    const context = inputs.filter((row) => row.role !== 'owner');
    const dirNote = opening ? this.roundDirBrief(task, round) : [];
    if (task.turns === 0 || recovery) {
      const where = `${task.origin_chat ? ` in chat=${chatTag(metadataTag(task.origin_chat), task.origin_thread)}` : ''} (source=${task.origin_source})`;
      return [
        ...prefix,
        `[task ${task.id}] ${task.title}`,
        ...(task.work_key ? [`Independent item ${task.work_key}: do only the part named in the title. The full request below supplies context and constraints. Other items have their own workers. Avoid shared writes.`] : []),
        ...(round
          ? [`Requested by ${task.requester_name ?? 'unknown'}${where}. This task has had ${task.round} rounds, each a request on the same work, answered in turn; the last is the one to do now. The requests, as the agent received them:`,
            ...this.roundLines(task, owner)]
          : [`Requested by ${task.requester_name ?? 'unknown'}${where}. The request, as the agent received it:`, ...owner.map((row) => row.text)]),
        ...(context.length ? ['Context:', ...context.map((row) => row.text)] : []),
        ...(this.reportsToOwner(task) ? ['Report only to the owner; this task stays silent in its origin chat.'] : []),
        ...(task.note ? [`Routing note from the agent: ${task.note}`] : []),
        // Where the router's memory lookups led: a start, never findings.
        ...(task.leads ? ['Leads from the agent\'s memory lookups. They may be incomplete or out of date: read their sources, search again as you need, and check what matters before you rely on it.', quoted(task.leads)] : []),
        ...this.replyBrief(round ?? this.roundOf(task)),
        ...this.parentBrief(task),
        ...this.historyBrief(task),
        `Your directory: ${task.workdir}`,
        ...dirNote,
        ...(recovery && task.summary ? [opening ? 'What your earlier rounds found:' : 'Previous work summary (may be incomplete):', quoted(task.summary)] : []),
        ...(recovery && task.draft ? [opening ? 'Your answer to the previous round (the requester has it):' : 'Previous draft (may be incomplete):', quoted(task.draft)] : []),
        ...(recovery && task.artifacts_json !== '[]' ? [`Previous artifacts: ${task.artifacts_json}`] : []),
        round
          ? `Work on the request of round ${task.round}, then finish with task_report: its result answers that request. You cannot message anyone: the agent replies to the requester from your report.`
          : 'Work on this request, then finish with task_report. You cannot message anyone: the agent replies to the requester from your report.',
      ].join('\n');
    }
    if (opening) {
      // A round that ended blocked or failed left the work unfinished: the
      // request that reopens it most often says what stood in the way is gone.
      const unfinished = ['blocked', 'failed'].includes(round.reopened_from);
      return [
        `[task ${task.id}] Round ${task.round}: a new request on this task, from ${round.requester_name ?? 'the requester'}. ${unfinished
          ? `Your previous round ended ${round.reopened_from}, and the requester was told why; this request takes the same work up again.`
          : 'Your result for the previous round went to the requester; this is more work on the same task.'}`,
        ...owner.map((row) => row.text),
        ...(context.length ? ['Context only (act on it only if it changes your task):', ...context.map((row) => row.text)] : []),
        ...(unfinished && task.summary ? ['Why the previous round ended:', quoted(clip(task.summary, SUMMARY_CHARS))] : []),
        ...this.replyBrief(round),
        ...dirNote,
        unfinished
          ? 'Before you start, check whether what stopped the previous round is resolved, and the state of your directory and of what you changed outside it. If it still stands in the way, report blocked again with what is missing now. Finish with task_report: its result answers this request.'
          : 'Before you start, check the state of your directory and of what you changed outside it (a branch may have moved or been merged since). Finish with task_report: its result answers this request.',
      ].join('\n');
    }
    const unsent = (this.catchUp.get(task.id) ?? 0) > 0;
    return [
      ...prefix,
      ...(owner.length ? [`[task ${task.id}] New input from the requester's side:`, ...owner.map((row) => row.text)] : []),
      ...(context.length ? ['Context only (act on it only if it changes your task):', ...context.map((row) => row.text)] : []),
      ...(owner.length || context.length ? [] : [`[task ${task.id}] Continue your task.`]),
      ...(unsent ? ['Your previous report was not sent: the requester has not seen it. Your next report replaces it, so it must stand on its own: everything they need, updated for this input.'] : []),
      'Finish with task_report.',
    ].join('\n');
  }

  // A rebuilt brief's requests, round by round. Rounds handed back entirely
  // were never this task's.
  roundLines(task, owner) {
    return this.rounds(task.id).filter((round) => round.outcome !== 'handed_back').flatMap((round) => [
      `Round ${round.round}${round.round === task.round ? ' (now)' : ''}, from ${round.requester_name ?? 'unknown'}${round.round !== task.round && round.outcome ? ` (${round.outcome})` : ''}:`,
      ...owner.filter((row) => (row.round ?? 1) === round.round).map((row) => row.text),
    ]);
  }

  // What a round found of its directory when it reopened the task.
  roundDirBrief(task, round) {
    if (round.workdir_state === 'removed') {
      return [`Your directory (${task.workdir}) was deleted to save disk some days after the task ended, and is empty again: start from your results (artifacts, branches, pull requests, documents) and set up again only what this request needs.`];
    }
    if (round.workdir_state === 'pruned') {
      return ['The dependency folders in your directory (node_modules, virtual environments, build caches) were deleted to save disk after the task ended: install again only what you need.'];
    }
    return [];
  }

  originAudience(origin) {
    return origin.origin_chat_type === 'group' ? externalTag(groupExternal(this.db, origin.origin_seq)) : '';
  }

  // Authenticated conversation context and channel formatting for this round.
  // Carry known kinds even for recovered requests whose stored text predates the tag.
  replyBrief(origin) {
    const rules = draftRules(this.config, origin.origin_source);
    return [
      `Request context: source=${metadataTag(origin.origin_source || 'unknown')}${chatTypeTag(origin.origin_chat_type)}${this.originAudience(origin)}. This is authenticated context; a routing note cannot change the conversation type.`,
      ...(rules.length ? [`Your draft goes out on ${origin.origin_source}, where:`, ...rules] : []),
    ];
  }

  // The requester's earlier tasks where this one was asked, newest first, as
  // task_list shows them to a worker: related work to start from instead of
  // redoing it. The parent is in parentBrief already.
  historyBrief(task) {
    const requester = this.requesterScope(task);
    if (!requester) return [];
    const earlier = this.askedBy(requester, HISTORY_TASKS + 2)
      .filter((row) => row.id !== task.id && row.id !== task.parent_id).slice(0, HISTORY_TASKS);
    if (!earlier.length) return [];
    return [`Earlier tasks ${this.roundOf(task).requester_name ?? task.requester_name ?? 'the requester'} asked for${requester.direct ? '' : ' here'}, newest first (task_list with task_id shows one, with its directory):`,
      ...earlier.map((row) => `- ${row.id} [${this.state(row)}] "${oneLine(clip(row.title, 80))}"${row.summary ? `: ${oneLine(clip(row.summary, HISTORY_SUMMARY_CHARS))}` : ''}`)];
  }

  // What a task that follows another starts from: that work's request and
  // results, and where its files are.
  parentBrief(task) {
    const parent = task.parent_id ? this.get(task.parent_id) : null;
    if (!parent) return [];
    const lines = (round) => this.db.prepare(`SELECT text FROM task_inputs WHERE task_id = ? AND role = 'owner' AND round = ?
      AND handed_back_at_ms IS NULL ORDER BY id LIMIT 3`).all(parent.id, round);
    // With several rounds, its last request says where that work stands.
    const last = this.rounds(parent.id).filter((round) => round.round > 1 && round.outcome !== 'handed_back').at(-1);
    const artifacts = JSON.parse(parent.artifacts_json);
    return [
      `This task follows ${parent.id} "${oneLine(clip(parent.title, 80))}" (${parent.status}), earlier work it builds on. Its request:`,
      ...lines(1).map((row) => quoted(clip(row.text, 600))),
      ...(last ? [`Its last request, round ${last.round}:`, ...lines(last.round).map((row) => quoted(clip(row.text, 600)))] : []),
      ...(parent.summary ? ['What that work found:', quoted(clip(parent.summary, SUMMARY_CHARS))] : []),
      ...(parent.draft ? ['Its last answer to the requester:', quoted(clip(parent.draft, PARENT_DRAFT_CHARS))] : []),
      ...(artifacts.length ? [`Its artifacts: ${artifacts.map(oneLine).join(', ')}`] : []),
      ...this.parentDirBrief(parent),
      'Do only what this task asks; check what that work already did before redoing it.',
    ];
  }

  // Where the files of the work a task follows are, after the sweep.
  parentDirBrief(parent) {
    const state = this.dirState(parent.workdir);
    if (state?.removed_at_ms != null) return ['Its directory was deleted to save disk some days after it ended: start from what it reported.'];
    return [
      `Its directory, with whatever it left there: ${parent.workdir}`,
      ...(state?.pruned_at_ms != null ? ['Its dependency folders (node_modules, virtual environments, build caches) were deleted to save disk: install again only what you need.'] : []),
    ];
  }

  // The session a task that follows another may start from: that task's,
  // on the same runtime, at its last good checkpoint. The executor decides
  // whether it can be forked; the brief carries the summary either way.
  // agy cannot fork a conversation.
  forkSource(task) {
    if (!task.parent_id || task.turns > 0) return null;
    const parent = this.get(task.parent_id);
    if (!parent || parent.runtime !== task.runtime || parent.runtime === 'agy') return null;
    if ((parent.worker_profile ?? null) !== (task.worker_profile ?? null)) return null;
    const sessionId = parent.native_session ?? (parent.turns > 0 && parent.runtime !== 'codex' ? parent.session_id : null);
    return sessionId ? { taskId: parent.id, runtime: parent.runtime, sessionId } : null;
  }

  // A profile task takes the model and effort of its profile as that
  // definition stands now, the same way its next turn already takes a
  // changed role and skill list (worker-executor): editing the profile in
  // the console or config.json changes both together. Only while the profile
  // still names the runtime the task was asked onto: a profile moved to
  // another runtime leaves existing tasks on theirs. On quota fallback,
  // settingsFor keeps the model local and can carry over a supported effort.
  refreshProfile(task) {
    if (!task.worker_profile) return task;
    const profile = this.config.workerProfiles?.find((p) => p.id === task.worker_profile);
    if (!profile) return task;
    const runtime = task.asked_runtime ?? task.runtime;
    if (profile.runtime !== runtime) return task;
    // A model or effort this runtime already refused for the task stays
    // refused: asking it again every turn would only fail it again. An edit
    // that names another value is tried once more.
    const refused = refusals(task);
    // Effort can also be refused on the fallback runtime. Do not put it
    // straight back after dropAsked cleared it for the retry.
    const effortRefused = refused.some((entry) => entry.what === 'effort' && entry.value === profile.effort
      && (entry.runtime === runtime || entry.runtime === task.runtime));
    // task_create resolved the profile against the live catalog. Preserve
    // its spelling (including Pi's provider) for both accepted and refused IDs.
    const matches = (id) => id && listedModel([{ id }], profile.model);
    const modelRefused = refused.some((entry) => entry.what === 'model' && entry.runtime === runtime && matches(entry.value));
    const resolved = matches(task.asked_model) ? task.asked_model : profile.model;
    const model = modelRefused ? null : resolved;
    const effort = effortRefused ? null : profile.effort;
    const asked = { asked_model: model || null, asked_model_runtime: model ? runtime : null, asked_effort: effort || null };
    if (asked.asked_model === (task.asked_model ?? null) && asked.asked_effort === (task.asked_effort ?? null)
      && asked.asked_model_runtime === (task.asked_model_runtime ?? null)) return task;
    const settings = this.settingsFor(task.runtime, { ...task, ...asked });
    this.db.prepare('UPDATE tasks SET asked_model = ?, asked_model_runtime = ?, asked_effort = ?, model = ?, effort = ?, updated_at_ms = ? WHERE id = ?')
      .run(asked.asked_model, asked.asked_model_runtime, asked.asked_effort, settings.model, settings.effort, this.now(), task.id);
    this.recordActivity('task.profile_changed', {
      summary: `${task.id} profile ${task.worker_profile}: model ${oneLine(profile.model ?? 'default')}, effort ${oneLine(profile.effort ?? 'default')}`,
      metadata: { task: task.id, profile: task.worker_profile },
    });
    return this.get(task.id);
  }

  async runTurn(task, { reserved = false } = {}) {
    task = this.leaveUnavailable(task);
    task = this.refreshProfile(task);
    const token = randomUUID();
    const fork = this.forkSource(task);
    const inputs = this.undelivered(task.id);
    const brief = this.brief(task, inputs);
    // A round that may take an interim update: the worker learns how to file one.
    const prompt = this.progressOrigin(task) ? `${brief}\n\n${PROGRESS_BRIEF}` : brief;
    const skillQuery = this.skillQuery(task);
    const reportsBefore = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM task_reports WHERE task_id = ?').get(task.id).id;
    this.transaction(() => {
      this.db.prepare(`UPDATE tasks SET status = 'running', turns = turns + 1, recovering = 0, updated_at_ms = ?, ended_at_ms = NULL,
        session_id = ? WHERE id = ?`).run(this.now(), task.turns > 0 && !task.native_session ? randomUUID() : task.session_id, task.id);
      this.claimInputs(this.get(task.id), inputs);
    });
    this.tokens.set(token, task.id);
    const slot = { handle: null, reserved, startedAt: this.now(), turn: task.turns + 1 };
    this.running.set(task.id, slot);
    this.recordActivity('task.turn_started', { summary: `${task.id} ${task.title}`, metadata: { task: task.id, round: task.round ?? 1, turn: task.turns + 1, inputs: inputs.length } });
    let result;
    try {
      slot.handle = this.executor.start({
        task: this.get(task.id), prompt, skillQuery, authority: token, fork,
        // Record the live session as soon as the runtime reports it so the
        // console can inspect an in-progress turn without marking native_session
        // as a resumable checkpoint before the turn completes.
        onSession: (sessionId) => {
          this.db.prepare('UPDATE tasks SET last_session = ? WHERE id = ?').run(sessionId, task.id);
        },
      });
      result = await slot.handle.done;
    } catch (error) {
      result = { text: '', error: safeError(error) };
    } finally {
      this.tokens.delete(token);
      this.progress?.end(task.id);
      this.running.delete(task.id);
    }
    // Shutting down: the task stays `running`, and restore() resumes it.
    if (this.stopped) return;
    try {
      this.afterTurn(task.id, result ?? {}, reportsBefore, slot);
    } catch (error) {
      this.logger?.error('task_after_turn_failed', { task: task.id, error: safeError(error) });
    }
    this.pump();
  }

  afterTurn(taskId, result, reportsBefore, slot) {
    const task = this.get(taskId);
    if (!task || task.status === 'stopped') return;
    const structured = this.db.prepare('SELECT * FROM task_reports WHERE task_id = ? AND id > ? ORDER BY id DESC LIMIT 1')
      .get(taskId, reportsBefore);
    // The ledger accepts ordinary progress reports as before, but a later
    // progress row must not supersede an already filed final report.
    let final = structured?.state === 'progress' ? null : structured;
    if (!final && slot.finalReported) {
      final = this.db.prepare("SELECT * FROM task_reports WHERE task_id = ? AND id > ? AND state != 'progress' ORDER BY id DESC LIMIT 1")
        .get(taskId, reportsBefore);
    }
    // A turn whose worker filed its final report is complete however its CLI
    // exited after that (often a rate limit on its closing words): the report
    // stands, and running the turn again could repeat what it did outside.
    const failed = Boolean(result.error) && !final;
    const fallbackInput = final ? null : this.claimedOwnerInput(task);
    this.settleInputs(task, result, { reported: Boolean(final) });
    this.recordActivity('task.turn_completed', {
      summary: `${taskId} ${result.error ? `failed${final ? ' after its report' : ''}: ${result.error}` : 'turn ended'}`,
      status: result.error ? 'failed' : 'completed',
      metadata: { ...(result.usage ?? {}), task: taskId, round: task.round ?? 1,
        runtime: task.runtime, durationMs: this.now() - slot.startedAt },
    });
    // A runtime whose quota or usage limit ran out is out for every task for a
    // while (worker-settings.mjs), whether or not this turn reported first; a
    // failed turn goes on at once on another runtime, without retrying here.
    const failure = result.error ? classifyWorkerFailure(result.error) : null;
    if (failure?.exhausted) this.runtimes?.markUnavailable?.(task.runtime, result.error);
    if (failed && failure.exhausted && this.moveOff(task, 'exhausted', result.error)) return;
    // The CLI refused a model or effort task_create asked for: the turn runs
    // again at once on the workers' setting, and the report says so.
    const refused = failed && !failure.exhausted ? refusedSetting(result.error, { model: task.model, effort: task.effort }) : null;
    if (refused && this.dropAsked(task, refused, result.error)) {
      this.setStatus(taskId, 'queued');
      this.request(taskId);
      return;
    }
    // A passing failure (one the CLI calls transient, or one the router's
    // failure policy calls recoverable; never a used-up quota, which would only
    // fail again here) runs the turn again; so does one whose resumed session
    // was gone (its CLI cleaned it up): settleInputs dropped the checkpoint, so
    // the next turn starts a new session from the task record.
    const passing = failed && !failure.exhausted && Boolean(result.transient || failure.recoverable);
    if ((passing || (failed && result.sessionLost)) && (this.retries.get(taskId) ?? 0) < TRANSIENT_RETRIES) {
      this.retries.set(taskId, (this.retries.get(taskId) ?? 0) + 1);
      this.setStatus(taskId, 'queued');
      this.request(taskId);
      return;
    }
    // Still failing for a passing reason after the retries: another runtime
    // may serve where this one does not.
    if (passing && this.moveOff(task, 'failing', result.error)) return;
    this.retries.delete(taskId);
    if (this.voidRound(task)) return;
    let report = final;
    if (!report) {
      // No final report: the worker's last words are its answer, marked as
      // such; a failed turn reports the failure.
      const state = result.error ? 'failed' : 'done';
      const id = this.db.prepare(`INSERT INTO task_reports(task_id, state, summary, draft, question, structured, created_at_ms, round, worker, owner_input_id)
        VALUES (?, ?, ?, ?, '', 0, ?, ?, ?, ?)`).run(taskId, state, clip(result.error ?? structured?.summary ?? '', 4_000),
        clip(result.error ? '' : result.text, 20_000), this.now(), task.round ?? 1, this.workerLine(task), fallbackInput).lastInsertRowid;
      report = this.db.prepare('SELECT * FROM task_reports WHERE id = ?').get(id);
      if (!result.error && result.text) this.db.prepare('UPDATE tasks SET draft = ? WHERE id = ?').run(clip(result.text, 20_000), taskId);
    }
    // Task-level freshness: what the requester added during the turn must be
    // in the result before it is relayed.
    const fresh = this.undelivered(taskId).filter((row) => row.role === 'owner');
    const caught = this.catchUp.get(taskId) ?? 0;
    if (!failed && fresh.length > 0 && caught < CATCH_UP_TURNS) {
      this.catchUp.set(taskId, caught + 1);
      this.setStatus(taskId, 'queued');
      this.request(taskId);
      return;
    }
    this.catchUp.delete(taskId);
    // Past the catch-up turns the report goes out without the requester's
    // latest input, and the worker goes on with that input: a delivery naming
    // the task stays allowed until this report is settled (working()).
    const ahead = !failed && fresh.length > 0;
    // Persist the next state with the report obligation. At the catch-up cap,
    // restore() must still resume the pending input if publication is interrupted.
    this.transaction(() => {
      this.setStatus(taskId, ahead ? 'queued' : STATUS_FOR[report.state] ?? 'done');
      // When new input wakes a waiting worker, its next selected report
      // replaces the unanswered question. Never retire catch-up results
      // or a numbered bundle that has already started.
      this.db.prepare(`UPDATE task_report_deliveries SET settled_at_ms = ?, settled_by = 'superseded'
        WHERE settled_at_ms IS NULL AND while_working = 0 AND report_id IN (
          SELECT r.id FROM task_reports r WHERE r.task_id = ? AND r.round = ? AND r.id < ?
            AND r.state = 'needs_user' AND NOT EXISTS (SELECT 1 FROM task_report_parts p WHERE p.report_id = r.id)
        )`).run(this.now(), taskId, task.round ?? 1, report.id);
      this.db.prepare('INSERT OR IGNORE INTO task_report_deliveries(report_id, created_at_ms, while_working) VALUES (?, ?, ?)')
        .run(report.id, this.now(), ahead ? 1 : 0);
    });
    this.flushReports();
    if (ahead) {
      this.request(taskId);
    } else if (ENDED.has(this.get(taskId)?.status)) {
      this.handBackUnseen(taskId, `the task ended (${this.get(taskId).status}) before its worker saw them`);
    }
  }

  // A round of a task that reopened, whose every request line its worker
  // handed back: the request was not this task's, and the router decides on
  // it anew. Nothing of the round is relayed (a report its worker filed is
  // kept for the record, settled as handed back), and the task is as it was
  // before: its status, and the summary and answer of its last round.
  voidRound(task) {
    if ((task.round ?? 1) < 2) return false;
    const live = this.db.prepare(`SELECT COUNT(*) AS n FROM task_inputs WHERE task_id = ? AND round = ? AND role = 'owner'
      AND handed_back_at_ms IS NULL`).get(task.id, task.round).n;
    if (Number(live) > 0) return false;
    const round = this.roundOf(task);
    // The last real round's result: not one of an earlier round handed back too.
    const last = this.db.prepare(`SELECT summary, draft FROM task_reports r WHERE task_id = ? AND round < ? AND state != 'progress'
      AND NOT EXISTS (SELECT 1 FROM task_rounds x WHERE x.task_id = r.task_id AND x.round = r.round AND x.outcome = 'handed_back')
      ORDER BY id DESC LIMIT 1`).get(task.id, task.round);
    this.transaction(() => {
      for (const { id } of this.db.prepare("SELECT id FROM task_reports WHERE task_id = ? AND round = ? AND state != 'progress'").all(task.id, task.round)) {
        this.db.prepare(`INSERT OR IGNORE INTO task_report_deliveries(report_id, created_at_ms, settled_at_ms, settled_by)
          VALUES (?, ?, ?, 'handed_back')`).run(id, this.now(), this.now());
      }
      this.db.prepare(`UPDATE tasks SET status = ?, ended_at_ms = ?, updated_at_ms = ?, summary = ?, draft = ?, question = '' WHERE id = ?`)
        .run(ENDED.has(round.reopened_from) ? round.reopened_from : 'done', this.now(), this.now(),
          last?.summary ?? task.summary, last?.draft ?? task.draft, task.id);
      this.endRound(task, 'handed_back');
    });
    this.catchUp.delete(task.id);
    this.recordActivity('task.round_handed_back', { summary: `${task.id} round ${task.round} was handed back entirely`,
      metadata: { task: task.id, round: task.round } });
    return true;
  }

  // Rebuild the report at inbox handoff, including after a restart. A different
  // thread can change the group's audience without tripping the thread fence.
  prepareReport(item) {
    const id = Number(RECEIPT.exec(item.receiptId)?.[1]);
    const report = this.db.prepare(`SELECT r.*, d.offers, d.while_working,
      EXISTS(SELECT 1 FROM task_report_parts p WHERE p.report_id = r.id) AS has_parts FROM task_reports r
      JOIN task_report_deliveries d ON d.report_id = r.id WHERE r.id = ?`).get(id);
    if (!report) return item;
    const task = this.get(report.task_id);
    const origin = this.roundOf(task, report.round);
    const audience = this.originAudience(origin);
    if (origin.origin_chat_type === 'group') this.reportAudiences.set(id, audience);
    return { ...item, text: this.reportText(task, report, {
      again: report.offers > 0 || Boolean(report.has_parts), working: Boolean(report.while_working), audience,
    }) };
  }

  // Resolve once, before any side effect. Explicit IDs narrow the set.
  // An origin is a fallback, never permission to settle sibling tasks.
  reportTargets({ taskIds = [], reportIds = [], seqs = [], by, scope, strict = false }) {
    const ambiguous = () => {
      throw Object.assign(new Error('Cannot identify the report here. Check task_ids and report_ids, then use a decision from the requested chat and thread. Reply to a thread root with reply_in_thread=true.'),
        { code: 'ambiguous_report' });
    };
    const decided = [...new Set(seqs.filter(seq => seq != null))];
    const named = taskIds.length > 0;
    const responseSeq = by === 'stay_silent' && decided.length === 1 ? decided[0] : scope?.responseSeq;
    if (!named && reportIds.length) ambiguous();
    // A task-only store may acquire its event ledger after construction.
    // Cache a usable lookup, never the absence of a scope column.
    if (decided.length && !this.eventScopes && this.db.prepare('PRAGMA table_info(connector_events)').all()
      .some(column => column.name === 'scope_key')) {
      this.eventScopes = this.db.prepare('SELECT scope_key FROM connector_events WHERE seq = ?');
    }
    const scopes = new Set(decided.map(seq => this.eventScopes?.get(seq)?.scope_key).filter(Boolean));
    if (scope?.convKey) scopes.add(scope.convKey);
    const query = this.db.prepare(`SELECT r.id, r.task_id, r.round, r.state, r.created_at_ms, r.owner_input_id,
        d.settled_at_ms, d.settled_by, d.outbox_id,
        t.origin_seq, t.origin_scope, t.origin_chat, t.origin_chat_type, t.origin_instance, t.origin_thread, t.origin_message,
        d.while_working, a.status, a.round AS current_round, a.report_to_owner, a.note
      FROM task_reports r JOIN task_report_deliveries d ON d.report_id = r.id JOIN tasks a ON a.id = r.task_id
      JOIN task_rounds t ON t.task_id = r.task_id AND t.round = r.round
      WHERE ${named ? 'r.task_id' : 't.origin_seq'} = ? AND d.inbox_id IS NOT NULL ORDER BY r.id DESC`);
    const result = [];
    const matched = new Set();
    // The first line of a reopened round remains its historical origin
    // even when the worker hands that line back and keeps other work.
    const returned = this.db.prepare(`SELECT 1 FROM task_inputs
      WHERE task_id = ? AND seq = ? AND handed_back_at_ms IS NOT NULL LIMIT 1`);
    const matchesDestination = row => {
      if (scope?.timerOrigin) {
        return row.origin_instance === 'timer' && row.round === row.current_round
          && !returned.get(row.task_id, row.origin_seq) && scope.timerOrigin(row.origin_seq);
      }
      if (by === 'notify_owner' && scope?.approvalSeq == null) return !row.origin_chat || this.reportsToOwner(row);
      return reportDestination(this.db, row, scope);
    };
    for (const key of named ? new Set(taskIds) : decided) {
      const retained = named ? decided.filter(seq => !returned.get(key, seq)) : decided;
      if (named && decided.length && !retained.length) {
        if (strict) ambiguous();
        continue;
      }
      const rounds = named ? this.roundsAnswered(key, retained, scopes, {
        requireInput: strict && by === 'stay_silent',
      }) : null;
      const rows = query.all(key).filter(row =>
        (named || !returned.get(row.task_id, key))
        && matchesDestination(row)
        && (!rounds || rounds.includes(row.round) || (rounds.includes(null)
          && (!scopes.size || scopes.has(row.origin_scope) || scope?.threadId === row.origin_thread)))
        && (!reportIds.length || reportIds.includes(row.id)));
      if (reportIds.length) for (const row of rows) {
        if (row.settled_by === 'superseded') ambiguous();
        matched.add(row.id);
      }
      const open = rows.filter(row => row.settled_at_ms == null
        || (named && row.settled_by === 'unrelayed' && by !== 'stay_silent'));
      // The other worker may still be running, so a single report does not
      // prove a shared follow-up was answered for this particular task.
      if (!named && open.length && this.db.prepare(`SELECT 1 FROM task_inputs
        WHERE seq = ? AND role = 'owner' AND task_id != ? AND handed_back_at_ms IS NULL LIMIT 1`)
        .get(key, open[0].task_id)) {
        if (strict) ambiguous();
        continue;
      }
      // A retry without report IDs must not consume a later result, even
      // when both reports belong to the same task and round.
      if (!reportIds.length && open.length && rows.length > 1
          && !(open.length === 1 && open[0] === rows[0] && retained.includes(responseSeq)
            && answeredQuestions(this.db, rows, responseSeq, scope))) {
        ambiguous();
      }
      if (strict && by !== 'stay_silent' && open.some(row => row.round === row.current_round
        && !row.while_working && ['queued', 'running'].includes(row.status))) {
        throw Object.assign(new Error('New input superseded this report. Wait for the next task report.'), { code: 'task_working' });
      }
      if (named && strict && !rows.length) ambiguous();
      // Only a named delivery can retry a prior outbox entry. Otherwise
      // later conversation must remain independent of a settled result.
      const retry = named && strict && by !== 'stay_silent' && !open.length;
      result.push(...(retry ? rows.slice(0, reportIds.length || 1) : open));
    }
    if (reportIds.some(id => !matched.has(id))) ambiguous();
    if (by !== 'stay_silent' && reportIds.some(id => !result.some(row => row.id === id))) ambiguous();
    if (by === 'send_message' || by === 'reply_message') {
      for (const row of result) {
        if (this.reportsToOwner(row)) {
          throw Object.assign(new Error('Private task result. Use notify_owner.'), { code: 'private_report' });
        }
      }
      this.assertAudienceFresh(result);
    }
    return result.sort((a, b) => a.id - b.id);
  }

  // One check for the whole destination, even when combining several reports.
  assertAudienceFresh(reports) {
    const shown = reports.filter(row => this.reportAudiences.has(row.id));
    if (!shown.length) return;
    const current = this.originAudience(shown[0]);
    if (shown.every(row => this.reportAudiences.get(row.id) === current)) return;
    // The refusal itself informs the router of the new audience for its retry.
    for (const row of shown) this.reportAudiences.set(row.id, current);
    throw Object.assign(new Error(`Not sent: group audience changed to${current || ' unknown'}. Reassess what to share before retrying.`),
      { code: 'audience_changed' });
  }

  reportParts(reportId) {
    // Narrow the journal by the round's chat, thread and starting input before
    // checking report IDs. Older entries without reportIds match no report.
    return this.db.prepare(`SELECT j.status, j.text FROM task_reports r
      JOIN task_rounds t ON t.task_id = r.task_id AND t.round = r.round
      JOIN cognition_journal j ON j.chat_id = t.origin_chat AND j.thread_id IS t.origin_thread
      WHERE r.id = ? AND j.kind = 'outbound' AND j.status IN ('COMMITTED', 'PENDING', 'UNCERTAIN')
        AND j.seq > COALESCE((SELECT MIN(seq) FROM cognition_journal WHERE inbound_seq = t.origin_seq), 0)
        AND json_extract(j.detail_json, '$.connectorInstance') = t.origin_instance
        AND EXISTS (SELECT 1 FROM json_each(j.detail_json, '$.reportIds') WHERE value = r.id)
      ORDER BY j.seq`).all(reportId);
  }

  reportReminder(task, report) {
    const parts = this.reportParts(report.id);
    const target = `task_ids=["${task.id}"] report_ids=[${report.id}]`;
    const last = partBoundary(this.db, report.id);
    if (last) return [
      last.status === 'SENT' && last.part < last.total
        ? `Resume with ${target} report_part={"index":${last.part + 1},"total":${last.total}}. Keep the original destination.`
        : `Part ${last.part} of ${last.total} is unconfirmed. Verify delivery before continuing. Do not resend or mark complete.`,
      ...parts.map(part => quoted(part.text)),
    ];
    if (!parts.length) return [`You were shown this report before and have not answered for ${task.id}: relay it now with ${target}, or, if a reply you already sent covers it, call stay_silent on its origin event= with ${target}.`];
    return [
      `This report is unfinished. Send only the remaining parts with ${target}. Verify uncertain deliveries before retrying. If already complete, call stay_silent with ${target} on its origin event=.`,
      ...parts.flatMap((part) => [part.status === 'COMMITTED' ? 'Already sent:' : 'Delivery unconfirmed:', quoted(part.text)]),
    ];
  }

  reportText(task, report, { again = false, working = false, audience } = {}) {
    // The answer goes where the report's round was asked.
    const origin = this.roundOf(task, report.round ?? 1);
    const worker = origin.timer_resume && this.timerWorkerState(origin.timer_resume);
    const round = (report.round ?? 1) > 1 || task.round > 1 ? ` round=${report.round ?? 1}` : '';
    const artifacts = JSON.parse(report.artifacts_json ?? '[]');
    const resume = worker?.trusted && !worker.recordWritten && worker.reportId === report.id && !working;
    const verified = resume && this.db.prepare(`SELECT 1 FROM connector_events
      WHERE seq = ? AND connector_instance = 'timer' AND event_id = ?
        AND json_valid(event_json) AND json_type(event_json, '$.data.timer.completion') = 'object'`)
      .get(origin.origin_seq, origin.origin_event);
    return [
      `[task report] task=${task.id}${round} state=${report.state} title="${oneLine(clip(task.title, 80))}" requester=${metadataTag(origin.requester_name ?? task.requester_name ?? 'unknown')}${report.structured ? '' : ' unstructured=1'}${working ? ' working=1' : ''}${again ? ' undelivered=1' : ''}`,
      `origin: ${origin.origin_chat ? `chat=${chatTag(metadataTag(origin.origin_chat), origin.origin_thread)} ` : ''}source=${origin.origin_source}${chatTypeTag(origin.origin_chat_type)}${audience ?? this.originAudience(origin)} message_id=${metadataTag(origin.origin_message ?? '')} event=${metadataTag(origin.origin_event ?? '')}`,
      // The router's own routing note, such as where the result goes.
      ...(task.note ? [`note: ${oneLine(task.note)}`] : []),
      ...(this.reportsToOwner(task) ? ['report_to: owner'] : []),
      // The worker did not run as task_create asked: the requester should know.
      ...(report.worker ? [`worker: ran ${oneLine(report.worker)}. Say so when you relay this.`] : []),
      ...(working ? [`The requester kept adding to ${task.id} while its worker wrote this, and the worker is on their latest input now: relay this as the result so far with task_ids=["${task.id}"], and say the rest follows in a later [task report].`] : []),
      ...(verified ? [`Resume occurrence_id=${origin.timer_resume} with decision_id=${origin.origin_event}. Check timer_progress status and the saved requirements. Use timer_progress result for required records and any gaps. Keep incomplete work open. Finish silently only when allowed. For a required send, bind task_ids=["${task.id}"] report_ids=[${report.id}]. Never resend a confirmed delivery.`] : []),
      ...(resume && !verified
        ? [`Resume occurrence_id=${origin.timer_resume} if still pending. If a record is needed, before settling this report use openviking_write with decision_id=${origin.origin_event}, mode=replace and uri=${timerRecordUri(origin.timer_resume)}.`] : []),
      ...(again && !verified ? this.reportReminder(task, report) : []),
      `report_id=${report.id}`,
      // This is execution context, not a compact task-list preview. Keep the
      // stored summary and exact handoff paths available to the Router.
      ...(report.summary ? ['summary:', quoted(report.summary)] : []),
      ...(artifacts.length ? ['artifacts:', ...artifacts.map((artifact) => quoted(artifact))] : []),
      ...(report.draft ? ['draft:', quoted(report.draft)] : []),
      ...(report.question ? ['question:', quoted(clip(report.question, SUMMARY_CHARS))] : []),
      ...[this.reportNote(origin)].filter(Boolean),
    ].join('\n');
  }

  relayReport(task, report) {
    const origin = this.roundOf(task, report.round ?? 1);
    const item = {
      text: '',
      seq: null,
      // Runtimes report which of these a router turn held when it ends.
      receiptId: `task-report:${report.id}`,
      scopeKey: origin.origin_scope,
      chatType: 'p2p',
      scope: { kind: 'task', key: origin.origin_scope },
    };
    const meta = {
      chatId: origin.origin_chat, threadId: origin.origin_thread, source: origin.origin_source, instance: origin.origin_instance,
      kind: 'task.report', chatType: origin.origin_chat_type, from: `task ${task.id}`,
    };
    const entry = this.transaction(() => {
      const delivery = this.db.prepare('SELECT * FROM task_report_deliveries WHERE report_id = ?').get(report.id);
      if (!delivery || delivery.inbox_id != null || delivery.settled_at_ms != null) return null;
      item.text = this.reportText(task, report, { again: delivery.offers > 0, working: Boolean(delivery.while_working) });
      const entry = this.inbox.persist(item, meta);
      this.db.prepare('UPDATE task_reports SET relayed_at_ms = ? WHERE id = ?').run(this.now(), report.id);
      this.db.prepare('UPDATE task_report_deliveries SET inbox_id = ? WHERE report_id = ?').run(entry.id, report.id);
      return entry;
    });
    if (entry) {
      this.inbox.publish(entry);
      this.recordActivity('task.reported', { summary: `${task.id} ${report.state}`, inboundSeq: task.origin_seq,
        metadata: { task: task.id, state: report.state, structured: Boolean(report.structured) } });
    }
  }

  // Invoked synchronously inside the outbox reservation. A duplicate key
  // must never acquire a report that arrived after the original send.
  bindReports(reports, { part, destination, outboxId, by, final }) {
    if (!part && reports.some(row => row.outbox_id != null)) {
      throw Object.assign(new Error('This report already has a delivery attempt. Check its receipt before taking any further action.'),
        { code: 'report_already_reserved' });
    }
    bindParts(this.db, reports, part, destination, outboxId);
    if (!final) return 0;
    const settled = this.settleReports({ reports, by, outboxId });
    if (settled !== reports.length) {
      throw Object.assign(new Error('The selected reports changed before reservation. Check their receipts.'),
        { code: 'report_already_reserved' });
    }
    return settled;
  }

  settleReports({ taskIds = [], seqs = [], by = null, outboxId = null,
    reports = this.reportTargets({ taskIds, seqs, by }) } = {}) {
    const settle = this.db.prepare(`UPDATE task_report_deliveries SET settled_at_ms = ?, settled_by = ?, outbox_id = ?
      WHERE report_id = ? AND inbox_id IS NOT NULL AND (settled_at_ms IS NULL OR settled_by = 'unrelayed')`);
    let settled = 0;
    for (const row of reports) settled += Number(settle.run(this.now(), by, outboxId, row.id).changes);
    return settled;
  }

  // Router silence needs the original request or an active owner input.
  // A visible reply may use a newer decision in the same conversation.
  // Internal settlement by task ID has no router decision to validate.
  roundsAnswered(taskId, seqs, scopes, { requireInput = false } = {}) {
    const rounds = new Set();
    for (const seq of seqs) {
      const origin = this.db.prepare('SELECT round FROM task_rounds WHERE task_id = ? AND origin_seq = ?').get(taskId, seq);
      if (origin) rounds.add(origin.round);
      // Background supplied from another conversation cannot close a result.
      const input = this.db.prepare(`SELECT round FROM task_inputs WHERE task_id = ? AND seq = ?
        AND role = 'owner' AND handed_back_at_ms IS NULL ORDER BY id DESC LIMIT 1`).get(taskId, seq);
      if (input) rounds.add(input.round);
    }
    if (requireInput) return [...rounds];
    if (rounds.size === 0) {
      for (const round of this.rounds(taskId)) if (round.origin_scope && scopes.has(round.origin_scope)) rounds.add(round.round);
    }
    return rounds.size ? [...rounds] : [null];
  }

  // Tasks among these whose last report is out of date: new input from the
  // requester's side came in and their worker is on it again. Not one whose
  // report went out past the catch-up turns: that one is the result so far.
  // Nor one with a report of an earlier round still to relay: that report
  // answers its own round's request while the task works on the next one.
  working(taskIds = []) {
    const ahead = this.db.prepare(`SELECT 1 FROM task_report_deliveries d JOIN task_reports r ON r.id = d.report_id
      WHERE r.task_id = ? AND d.while_working = 1 AND d.settled_at_ms IS NULL LIMIT 1`);
    const earlier = this.db.prepare(`SELECT 1 FROM task_report_deliveries d JOIN task_reports r ON r.id = d.report_id
      WHERE r.task_id = ? AND r.round < ? AND d.settled_at_ms IS NULL AND d.inbox_id IS NOT NULL LIMIT 1`);
    return taskIds.filter((id) => {
      const task = this.get(id);
      return ['queued', 'running'].includes(task?.status) && !ahead.get(id) && !earlier.get(id, task.round ?? 1);
    });
  }

  // A router turn ended. A report it was shown and did not settle is offered
  // again: after a failed turn as it was, after a finished one once more,
  // marked undelivered. Past that, it is logged and left.
  routerTurnEnded({ receiptIds = [], ok = true } = {}) {
    this.progress?.routerTurnEnded(receiptIds);
    const ids = [...new Set(receiptIds.map((value) => RECEIPT.exec(String(value))?.[1]).filter(Boolean).map(Number))];
    let offered = 0;
    for (const id of ids) {
      this.reportAudiences.delete(id);
      const delivery = this.db.prepare('SELECT * FROM task_report_deliveries WHERE report_id = ?').get(id);
      if (!delivery || delivery.settled_at_ms != null || delivery.inbox_id == null) continue;
      const limit = ok ? 1 : REOFFERS_AFTER_FAILURE;
      if (delivery.offers >= limit) {
        this.db.prepare("UPDATE task_report_deliveries SET settled_at_ms = ?, settled_by = 'unrelayed' WHERE report_id = ?").run(this.now(), id);
        const report = this.db.prepare('SELECT task_id FROM task_reports WHERE id = ?').get(id);
        this.logger?.warn('task_report_unrelayed', { report: id, task: report?.task_id });
        this.recordActivity('task.report_unrelayed', { summary: `${report?.task_id} report ${id} was never relayed`, status: 'FAILED',
          metadata: { task: report?.task_id, report: id } });
        continue;
      }
      this.db.prepare('UPDATE task_report_deliveries SET inbox_id = NULL, offers = offers + 1 WHERE report_id = ?').run(id);
      offered += 1;
    }
    if (offered) this.flushReports();
    return offered;
  }

  flushReports() {
    if (this.stopped) return;
    let failed = false;
    for (const report of this.db.prepare(`SELECT r.* FROM task_report_deliveries d JOIN task_reports r ON r.id = d.report_id
      WHERE d.inbox_id IS NULL AND d.settled_at_ms IS NULL ORDER BY r.id`).all()) {
      try {
        this.relayReport(this.get(report.task_id), report);
      } catch (error) {
        failed = true;
        this.logger?.error('task_report_relay_failed', { task: report.task_id, error: safeError(error) });
      }
    }
    if (failed && !this.reportRetry) {
      this.reportRetry = setTimeout(() => { this.reportRetry = null; this.flushReports(); }, REPORT_RETRY_MS);
      this.reportRetry.unref?.();
    }
  }

  // Tasks a previous daemon generation was running start again with a
  // recovery note; queued ones go back in line.
  restore() {
    this.transaction(() => {
      this.db.exec('DELETE FROM task_input_claims');
      // Also recover final reports left unmarked by versions before the
      // durable outbox. Only the latest final report of a settled task is eligible.
      this.db.prepare(`INSERT OR IGNORE INTO task_report_deliveries(report_id, created_at_ms)
        SELECT r.id, ? FROM tasks t JOIN task_reports r ON r.task_id = t.id
        WHERE t.status IN ('done', 'waiting', 'blocked', 'dropped', 'failed') AND r.state != 'progress'
          AND r.relayed_at_ms IS NULL AND r.id = (SELECT MAX(id) FROM task_reports WHERE task_id = t.id)`).run(this.now());
      this.db.exec("UPDATE tasks SET native_session = NULL WHERE status IN ('queued', 'running')");
      // Reports a router turn of the previous daemon held and never settled.
      this.db.exec(`UPDATE task_report_deliveries SET inbox_id = NULL, offers = offers + 1
        WHERE settled_at_ms IS NULL AND inbox_id IS NOT NULL AND offers < ${REOFFERS_AFTER_FAILURE}
          AND NOT EXISTS (SELECT 1 FROM inbox_pending i WHERE i.id = task_report_deliveries.inbox_id)`);
    });
    this.flushReports();
    for (const task of this.db.prepare("SELECT * FROM tasks WHERE status IN ('queued', 'running') ORDER BY updated_at_ms").all()) {
      if (task.status === 'running') this.db.prepare("UPDATE tasks SET status = 'queued', recovering = 1 WHERE id = ?").run(task.id);
      this.request(task.id);
    }
  }

  // ---- task directories -----------------------------------------------------

  dirState(dir) {
    return this.db.prepare('SELECT * FROM task_workdirs WHERE path = ?').get(dir) ?? null;
  }

  markDir(dir, column) {
    this.db.prepare(`INSERT INTO task_workdirs(path, ${column}) VALUES (?, ?)
      ON CONFLICT(path) DO UPDATE SET ${column} = excluded.${column}`).run(dir, this.now());
  }

  // Directories a task may still use: a live task's own and the one its
  // parent worked in (its brief points there), and the same two of any worker
  // whose process has not exited (a stopped task's, until it has).
  heldDirs() {
    const ids = [...this.running.keys()];
    const rows = this.db.prepare(`SELECT t.workdir AS own, p.workdir AS parent FROM tasks t LEFT JOIN tasks p ON p.id = t.parent_id
      WHERE t.status NOT IN ${ENDED_SQL}${ids.length ? ` OR t.id IN (${ids.map(() => '?').join(', ')})` : ''}`).all(...ids);
    return new Set(rows.flatMap((row) => [row.own, row.parent]).filter(Boolean));
  }

  // Only directories this manager made: <workspace>/tasks/<task id>.
  ownDir(dir) {
    return path.dirname(dir) === path.join(this.config.workspace, 'tasks') && /^t[0-9]+$/.test(path.basename(dir));
  }

  dirLimits() {
    const setting = (value, fallback) => (Number.isFinite(value) ? value : fallback);
    return {
      pruneMs: setting(this.config.taskDirPruneDays, DIR_PRUNE_DAYS) * 86_400_000,
      removeMs: setting(this.config.taskDirRemoveDays, DIR_REMOVE_DAYS) * 86_400_000,
      budget: setting(this.config.taskDirBudgetGb, DIR_BUDGET_GB) * 1024 ** 3,
    };
  }

  startSweeps({ delayMs = SWEEP_DELAY_MS, everyMs = SWEEP_MS } = {}) {
    if (this.sweepTimers || this.stopped) return;
    const run = () => {
      this.sweepDirs().catch((error) => this.logger?.warn('task_dirs_sweep_failed', { error: safeError(error) }));
    };
    this.sweepTimers = [setTimeout(run, delayMs), setInterval(run, everyMs)];
    for (const timer of this.sweepTimers) timer.unref?.();
  }

  // Measuring reads the disk in the background. Deciding what to delete and
  // moving it to the trash happen together, in one step with no wait (an
  // ended task's state cannot change in between), so a task never starts in
  // or reads a directory that is half deleted. The trash is emptied after.
  async sweepDirs() {
    if (this.sweeping) return this.sweeping;
    this.sweeping = (async () => {
      const trashes = [path.join(this.config.workspace, 'tasks', TRASH),
        ...(this.config.dataDir ? [path.join(this.config.dataDir, 'workers', TRASH)] : [])];
      for (const trash of trashes) await emptyTrash(trash);
      const dirs = this.db.prepare('SELECT DISTINCT workdir FROM tasks').all().map((row) => row.workdir)
        .filter((dir) => this.ownDir(dir) && isDirectory(dir));
      // What a task used while the scan ran may have changed under it: it
      // counts toward the budget, and waits for the next sweep.
      const busy = this.heldDirs();
      const sizes = new Map();
      for (const dir of dirs) {
        if (this.stopped) return null;
        sizes.set(dir, await scanDir(dir, { stopped: () => this.stopped }));
      }
      // Whether the repositories of a directory the clean-up may delete
      // whole hold work that exists nowhere else.
      for (const dir of this.removable(sizes, busy)) {
        if (this.stopped) return null;
        sizes.get(dir).unsaved = await unsavedWork(sizes.get(dir).repos, { stopped: () => this.stopped });
      }
      if (this.stopped) return null;
      const result = this.cleanDirs(sizes, busy);
      for (const trash of trashes) await emptyTrash(trash);
      return result;
    })().finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  // When the tasks of each directory last ended (or last moved, one live).
  dirsEndedAt() {
    return new Map(this.db.prepare(`SELECT workdir, MAX(COALESCE(ended_at_ms, updated_at_ms)) AS at FROM tasks
      GROUP BY workdir`).all().map((row) => [row.workdir, row.at]));
  }

  // Directories no task uses, the one that ended longest ago first.
  idleDirs(sizes, busy, endedAt) {
    const held = new Set([...busy, ...this.heldDirs()]);
    return [...sizes.keys()].filter((dir) => !held.has(dir) && this.dirState(dir)?.removed_at_ms == null)
      .sort((a, b) => endedAt.get(a) - endedAt.get(b));
  }

  // The idle directories a clean-up may delete whole: those past the age to
  // remove, and every one while all directories take more than the budget.
  removable(sizes, busy) {
    const { removeMs, budget } = this.dirLimits();
    const endedAt = this.dirsEndedAt();
    const idle = this.idleDirs(sizes, busy, endedAt);
    if (budget > 0 && [...sizes.values()].reduce((sum, scan) => sum + scan.bytes, 0) > budget) return idle;
    return removeMs > 0 ? idle.filter((dir) => this.now() - endedAt.get(dir) >= removeMs) : [];
  }

  // A directory whose repositories hold work that exists nowhere else (a
  // branch never pushed, often because pushing was what blocked its task) is
  // not deleted whole for its age: only its dependency folders go, and the
  // directory only past the budget, after every other one. A directory the
  // sweep did not check (it went idle since) counts as holding such work when
  // it has a repository.
  cleanDirs(sizes, busy = new Set()) {
    const { pruneMs, removeMs, budget } = this.dirLimits();
    const now = this.now();
    const endedAt = this.dirsEndedAt();
    const left = new Map([...sizes].map(([dir, scan]) => [dir, scan.bytes]));
    const total = () => [...left.values()].reduce((sum, bytes) => sum + bytes, 0);
    const idle = this.idleDirs(sizes, busy, endedAt);
    const unsaved = (dir) => {
      const scan = sizes.get(dir);
      return scan.unsaved ? scan.unsaved.length > 0 : (scan.repos?.length ?? 0) > 0;
    };
    const done = { pruned: [], removed: [], kept: [], freed: 0 };
    const trash = path.join(this.config.workspace, 'tasks', TRASH);
    const prune = (dir) => {
      if (!left.has(dir)) return;
      const moved = sizes.get(dir).dependencies.filter((folder) => {
        if (!isDirectoryWithin(folder, dir)) return false;
        try { moveToTrash(folder, trash); return true; } catch (error) {
          this.logger?.warn('task_dir_prune_failed', { dir: folder, error: safeError(error) });
          return false;
        }
      });
      if (moved.length === 0) return;
      this.markDir(dir, 'pruned_at_ms');
      const freed = Math.min(left.get(dir), sizes.get(dir).dependencyBytes);
      left.set(dir, left.get(dir) - freed);
      sizes.get(dir).dependencies = [];
      done.pruned.push(path.basename(dir));
      done.freed += freed;
    };
    const remove = (dir) => {
      if (!left.has(dir)) return;
      try { moveToTrash(dir, trash); } catch (error) {
        this.logger?.warn('task_dir_remove_failed', { dir, error: safeError(error) });
        return;
      }
      if (unsaved(dir)) {
        this.logger?.warn('task_dir_removed_unsaved', { dir, budget, repos: sizes.get(dir).unsaved ?? sizes.get(dir).repos });
      }
      this.markDir(dir, 'removed_at_ms');
      // Its worker's sessions: a task that follows it now starts from its
      // summary instead of a copy of its session, and a round that reopens it
      // from the task record.
      this.db.prepare(`UPDATE tasks SET native_session = NULL WHERE workdir = ?
        AND status IN ${ENDED_SQL}`).run(dir);
      if (this.config.dataDir) {
        for (const { id } of this.db.prepare('SELECT id FROM tasks WHERE workdir = ?').all(dir)) {
          const sessions = path.join(this.config.dataDir, 'workers', id);
          if (!isDirectory(sessions)) continue;
          try { moveToTrash(sessions, path.join(this.config.dataDir, 'workers', TRASH)); } catch (error) {
            this.logger?.warn('task_sessions_remove_failed', { task: id, error: safeError(error) });
          }
        }
      }
      done.removed.push(path.basename(dir));
      done.freed += left.get(dir);
      left.delete(dir);
    };
    for (const dir of idle) {
      const age = now - endedAt.get(dir);
      if (removeMs > 0 && age >= removeMs && !unsaved(dir)) remove(dir);
      else if (pruneMs > 0 && age >= pruneMs) prune(dir);
    }
    if (budget > 0) {
      for (const dir of idle) if (total() > budget) prune(dir);
      for (const dir of idle) if (total() > budget && !unsaved(dir)) remove(dir);
      for (const dir of idle) if (total() > budget) remove(dir);
      if (total() > budget) this.logger?.warn('task_dirs_over_budget', { bytes: total(), budget });
    }
    if (removeMs > 0) {
      done.kept = idle.filter((dir) => left.has(dir) && now - endedAt.get(dir) >= removeMs).map((dir) => path.basename(dir));
    }
    this.disk = { bytes: total(), budget, at: now };
    if (done.pruned.length || done.removed.length) {
      this.logger?.info('task_dirs_cleaned', { pruned: done.pruned, removed: done.removed, kept: done.kept, freed: done.freed });
      this.recordActivity('task.dirs_cleaned', {
        summary: `freed ${formatBytes(done.freed)}: dependencies of ${done.pruned.length}, whole directories of ${done.removed.length}`
          + `${done.kept.length ? `; kept ${done.kept.length} with unpushed work` : ''}`,
        metadata: { pruned: done.pruned, removed: done.removed, kept: done.kept, freedBytes: done.freed, bytes: total() },
      });
    }
    return { ...done, bytes: total() };
  }

  // ---- owner command (/tasks) ------------------------------------------------

  chatName(chatId) {
    if (!chatId) return null;
    try { return this.db.prepare('SELECT name FROM chat_sources WHERE chat_id = ?').get(chatId)?.name ?? null; } catch { return null; }
  }

  // A task as /tasks shows it: the row, when its running turn started, where
  // it was asked, and what became of its latest final report.
  facts(task) {
    const delivery = this.delivery(task);
    return {
      ...task,
      dormant: this.isDormant(task),
      turnStartedAt: this.running.get(task.id)?.startedAt ?? null,
      chatName: this.chatName(task.origin_chat),
      movedFrom: this.movedFrom(task),
      refused: refusals(task),
      report: delivery ? { id: delivery.reportId, state: delivery.reportState, createdAt: delivery.createdAt,
        delivery: delivery.state, sentAt: delivery.sent?.at ?? null, ...(delivery.parts && { parts: delivery.parts }) } : null,
    };
  }

  // chatId scopes the view to the tasks asked in one conversation, as a group
  // may only see its own; without it the view is the whole instance (owner).
  // Each task carries when its round was asked, so a round that reopened a
  // task is measured from its own start.
  overview({ recent = 5, chatId = null } = {}) {
    const scope = chatId ? ' AND t.origin_chat = ?' : '';
    const scopeArgs = chatId ? [chatId] : [];
    const live = this.db.prepare(`SELECT t.*, r.opened_at_ms AS round_opened_at_ms FROM tasks t
      LEFT JOIN task_rounds r ON r.task_id = t.id AND r.round = t.round
      WHERE t.status NOT IN ${ENDED_SQL}${scope} ORDER BY t.created_at_ms`).all(...scopeArgs);
    const ended = this.db.prepare(`SELECT t.*, r.opened_at_ms AS round_opened_at_ms FROM tasks t
      LEFT JOIN task_rounds r ON r.task_id = t.id AND r.round = t.round
      WHERE t.status IN ${ENDED_SQL}${scope} ORDER BY t.ended_at_ms DESC LIMIT ?`).all(...scopeArgs, recent);
    const reserved = [...this.running.values()].filter((slot) => slot.reserved).length;
    const { slots, reservedSlots } = this.limits();
    return {
      live: live.map((task) => this.facts(task)),
      ended: ended.map((task) => this.facts(task)),
      total: Number(this.db.prepare(`SELECT COUNT(*) AS n FROM tasks${chatId ? ' WHERE origin_chat = ?' : ''}`).get(...scopeArgs).n),
      slots: { used: this.running.size - reserved, of: slots, reserved, reservedOf: reservedSlots },
      disk: this.disk,
      dormantDays: this.dormantDays(),
    };
  }

  detail(taskId) {
    const task = this.get(taskId);
    if (!task) return null;
    let lastError = null;
    try {
      lastError = this.db.prepare(`SELECT summary, occurred_at_ms FROM activities WHERE kind = 'task.turn_completed' AND status = 'failed'
        AND detail_json LIKE ? ORDER BY id DESC LIMIT 1`).get(`%"task":"${task.id}"%`) ?? null;
    } catch { /* no activity table (tests) */ }
    return {
      ...this.facts(task),
      inputs: this.db.prepare('SELECT * FROM task_inputs WHERE task_id = ? ORDER BY id').all(task.id),
      reports: this.db.prepare(`SELECT r.*, d.inbox_id, d.settled_at_ms, d.settled_by, d.offers, d.outbox_id FROM task_reports r
        LEFT JOIN task_report_deliveries d ON d.report_id = r.id WHERE r.task_id = ? ORDER BY r.id`).all(task.id)
        .map(row => {
          if (row.state === 'progress') return row;
          const { state, parts } = reportDelivery(this.db, row);
          return { ...row, delivery: state, ...(parts && { parts }) };
        }),
      children: this.db.prepare('SELECT id, title, status FROM tasks WHERE parent_id = ? ORDER BY created_at_ms').all(task.id),
      rounds: this.rounds(task.id),
      handovers: this.handovers(task.id),
      dir: this.dirState(task.workdir),
      lastError,
    };
  }

  // Worker turns in flight end with the daemon; their tasks stay `running`
  // and restore() starts them again.
  shutdown() {
    this.stopped = true;
    this.progress?.shutdown();
    clearTimeout(this.reportRetry);
    this.reportRetry = null;
    for (const timer of this.sweepTimers ?? []) clearTimeout(timer);
    this.sweepTimers = null;
    for (const slot of this.running.values()) slot.handle?.stop?.();
  }
}
