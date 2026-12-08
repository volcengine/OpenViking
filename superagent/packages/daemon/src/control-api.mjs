// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The instance's control socket: what the console asks a running instance to
// do, where reading its database is not enough. It stands beside the daemon:
// nothing in the daemon calls it or waits for it, an instance without it runs
// as before (the console then shows what is pending and cannot act on it), and
// every operation goes through the function the owner's own command or answer
// in chat already uses:
//
//   stop a task             /tasks stop <id>               TaskManager.stop
//   answer a waiting task   the reply the router routes    TaskManager.answer
//   send or drop a mail     the card's 发送 / 不发了         ActionService.settleApproval
//   draft                   发送 N / 不发 N / 修改 N        ActionService.answerApproval
//
// A local socket (mode 0600; on Windows a pipe named for the directory and the
// account) and, as a pipe's name proves nothing about its caller, a token the
// daemon writes into its private data directory at each start.
//
//   POST /v1/tasks/stop        { task_id }
//   POST /v1/tasks/answer      { task_id, text }
//   POST /v1/approvals/settle  { id, verb: 'send' | 'cancel', text? }
//     -> 200 { ok: true, result } | 4xx { ok: false, error: <code> }

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { cancelApproval, editApproval, getApproval } from './approvals.mjs';
import { BODY_FIELD, approvalNote } from './actions/approval.mjs';
import { isNamedPipe, localSocketPath } from './platform/index.mjs';
import { safeError } from './logger.mjs';
import { isoMinute, oneLine } from './runtime-input.mjs';
import { parseUniqueJson } from './unique-json.mjs';

const MAX_BODY_BYTES = 200_000;
export const CONTROL_TOKEN_HEADER = 'x-control-token';
// An answer typed into the console, like a task question (2 000) with room to spare.
export const ANSWER_CHARS = 4_000;
const TASK_ID = /^t\d{1,6}$/;
const CARD_ID = /^om_[A-Za-z0-9_-]{8,80}$/;
const DRAFT_ID = /^[1-9]\d{0,8}$/;

export function controlSocketPath(dataDir) {
  return localSocketPath(dataDir, 'control', { shared: true });
}

export function controlTokenPath(dataDir) {
  return path.join(dataDir, 'control.token');
}

export class ControlError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

// The line a waiting task reads as its answer. It has no inbound message
// behind it, so it names where it was written instead of a chat and an event.
export function consoleAnswerLine(text, now = Date.now()) {
  return `[source=console time=${isoMinute(now)} from=console] ${oneLine(text)}`;
}

function requireText(value, limit) {
  if (typeof value !== 'string' || !value.trim()) throw new ControlError(400, 'invalid_text');
  if (value.trim().length > limit) throw new ControlError(400, 'text_too_long');
  return value.trim();
}

// The operations. `tasks` is null on an instance without the workers
// scheduler. `harness` may come later than the rest (a function returning it).
export function createControl({ store, tasks = null, actions, harness = () => null, config, logger, now = () => Date.now() }) {
  const db = store.db;

  function liveTask(taskId) {
    if (!TASK_ID.test(taskId ?? '')) throw new ControlError(400, 'invalid_task');
    if (!tasks) throw new ControlError(409, 'tasks_disabled');
    const task = tasks.get(taskId);
    if (!task) throw new ControlError(404, 'task_not_found');
    return task;
  }

  // What a draft settled from the console did, for the model, as a note on
  // the mail it answers: the line an answer in chat ends with. The mail is out
  // (or dropped) whether or not the note can be delivered.
  function tellModel(draft, note) {
    if (!note) return;
    try {
      const mail = store.eventByMessageId(draft.message_id, draft.connector);
      const event = mail ? store.inboundBySeq(mail.seq) : null;
      if (!event) return;
      void Promise.resolve(harness()?.deliverNote(event, `${note} (answered in the console)`))
        .catch((error) => logger.warn('control_note_failed', { error: safeError(error) }));
    } catch (error) {
      logger.warn('control_note_failed', { error: safeError(error) });
    }
  }

  function approvedBody(text) {
    if (text === undefined || text === null) return null;
    return requireText(text, config.maxReplyChars);
  }

  // A draft on a card (Lark): the card's question is answered once, by its
  // button or from here, whichever comes first.
  async function settleCard(messageId, verb, text) {
    const row = db.prepare('SELECT * FROM lark_cards WHERE message_id = ?').get(messageId);
    const question = row?.question_json ? JSON.parse(row.question_json) : null;
    if (question?.kind !== 'approval') throw new ControlError(404, 'approval_not_found');
    const answer = question.options.find((option) => option.key === verb);
    if (!answer) throw new ControlError(400, 'invalid_verb');
    const body = verb === 'send' ? approvedBody(text) : null;
    const eventId = `console:${randomBytes(12).toString('hex')}`;
    const claimed = db.prepare(`UPDATE lark_cards SET answer_event_id = ?, answer_json = ?
      WHERE message_id = ? AND expires_at_ms > ? AND answer_event_id IS NULL`)
      .run(eventId, JSON.stringify(answer), messageId, now()).changes > 0;
    if (!claimed) throw new ControlError(409, 'not_pending');
    const settled = await actions.settleApproval({
      question, answer, parentId: messageId,
      data: { interaction: body === null ? {} : { form: { [BODY_FIELD]: body } } },
    });
    tellModel(question.draft, approvalNote(question.draft, settled));
    return { state: settled.state, note: settled.note ?? null };
  }

  // A numbered draft (an IM without cards): the row in `approvals`.
  async function settleDraft(number, verb, text) {
    const approval = getApproval(db, number, now());
    if (!approval) throw new ControlError(404, 'approval_not_found');
    if (approval.state !== 'pending') throw new ControlError(409, 'not_pending');
    if (verb === 'cancel') {
      if (!cancelApproval(db, number, now())) throw new ControlError(409, 'not_pending');
      logger.info('approval_settled', { purpose: 'approval', connector: approval.draft.connector, choice: 'cancel', outcome: 'cancelled', via: 'console' });
      tellModel(approval.draft, approvalNote(approval.draft, { state: 'cancelled' }));
      return { state: 'cancelled', note: null };
    }
    const body = approvedBody(text);
    if (body !== null && body !== approval.draft.text && !editApproval(db, number, body, now())) throw new ControlError(409, 'not_pending');
    // No reply route: the answer is carried out and nobody is written to in chat.
    const note = await actions.answerApproval({ connectorInstance: approval.im, senderId: approval.ownerId }, { verb: 'send', number, body: '' });
    const after = getApproval(db, number, now());
    if (after.state === 'pending') throw new ControlError(409, 'not_pending');
    tellModel(after.draft, note);
    return { state: after.state, note: null };
  }

  return {
    stopTask({ task_id: taskId }) {
      const task = liveTask(taskId);
      if (!tasks.isLive(task)) throw new ControlError(409, 'task_ended');
      const stopped = tasks.stop(taskId, 'console');
      logger.info('control_task_stopped', { task: taskId });
      return { id: stopped.id, status: stopped.status };
    },

    answerTask({ task_id: taskId, text }) {
      const task = liveTask(taskId);
      if (task.status !== 'waiting') throw new ControlError(409, 'not_waiting');
      const answer = requireText(text, ANSWER_CHARS);
      let answered;
      try {
        answered = tasks.answer(taskId, consoleAnswerLine(answer, now()));
      } catch (error) {
        if (error.code === 'not_waiting') throw new ControlError(409, 'not_waiting');
        throw error;
      }
      logger.info('control_task_answered', { task: taskId });
      return { id: answered.id, status: answered.status };
    },

    async settleApproval({ id, verb, text }) {
      if (!['send', 'cancel'].includes(verb)) throw new ControlError(400, 'invalid_verb');
      if (CARD_ID.test(id ?? '')) return settleCard(id, verb, text);
      if (DRAFT_ID.test(id ?? '')) return settleDraft(Number(id), verb, text);
      throw new ControlError(400, 'invalid_approval');
    },
  };
}

const ROUTES = {
  '/v1/tasks/stop': 'stopTask',
  '/v1/tasks/answer': 'answerTask',
  '/v1/approvals/settle': 'settleApproval',
};

function send(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ControlError(400, 'body_too_large');
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = parseUniqueJson(Buffer.concat(chunks).toString('utf8')); } catch { throw new ControlError(400, 'invalid_body'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ControlError(400, 'invalid_body');
  return parsed;
}

function sameToken(presented, token) {
  if (typeof presented !== 'string' || presented.length !== token.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(token));
}

export async function startControlApi({ socketPath, tokenPath, control, logger }) {
  const token = randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
  if (!isNamedPipe(socketPath)) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    fs.rmSync(socketPath, { force: true });
  }
  const server = http.createServer(async (request, response) => {
    try {
      if (!sameToken(request.headers[CONTROL_TOKEN_HEADER], token)) throw new ControlError(401, 'unauthorized');
      const operation = request.method === 'POST' ? ROUTES[request.url] : null;
      if (!operation) throw new ControlError(404, 'not_found');
      const result = await control[operation](await readJson(request));
      send(response, 200, { ok: true, result });
    } catch (error) {
      if (!(error instanceof ControlError)) logger.error('control_request_failed', { route: request.url, error: safeError(error) });
      try {
        if (!response.headersSent) send(response, error instanceof ControlError ? error.status : 500, { ok: false, error: error instanceof ControlError ? error.code : 'internal_error' });
        else response.destroy();
      } catch {
        response.destroy();
      }
    }
  });
  // A connection that breaks is that caller's loss, never the daemon's.
  server.on('clientError', (error, socket) => { socket.destroy(); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!isNamedPipe(socketPath)) fs.chmodSync(socketPath, 0o600);
  server.tokenPath = tokenPath;
  return server;
}

export async function stopControlApi(server) {
  if (!server) return;
  const socketPath = server.address();
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  fs.rmSync(server.tokenPath, { force: true });
  if (typeof socketPath === 'string' && !isNamedPipe(socketPath)) fs.rmSync(socketPath, { force: true });
}

// For the console: one request to an instance's control socket. Resolves with
// { status, body }; rejects when nothing listens there.
export function requestControl({ socketPath, token }, route, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath, path: route, method: 'POST', timeout: 60_000,
      headers: { [CONTROL_TOKEN_HEADER]: token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      let output = '';
      response.setEncoding('utf8');
      response.once('error', reject);
      response.on('data', (chunk) => { output += chunk; });
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(output) }); } catch { reject(new Error('malformed control response')); }
      });
    });
    request.once('timeout', () => request.destroy(new Error('control request timed out')));
    request.once('error', reject);
    request.end(payload);
  });
}
