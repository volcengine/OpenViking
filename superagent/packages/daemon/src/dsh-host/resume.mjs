// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How a resumed session's last turn ended.
//
// A session whose log stops inside a turn is repaired as it is loaded: the
// tool calls it never answered get synthetic results saying the outcome is
// unknown, and the turn ends with reason 'interrupted' (dsh-session
// repair.ts). That marker is the only evidence that something ended the
// session in the middle of work; every other reason ('completed', 'error',
// 'blocked', 'aborted' with its own cause) was decided by a process that was
// alive to record it.
//
// Read through the session-query service. The synchronous Session event
// readers (`eventAt`, `snapshotEvents`, `ownEvents`) are deprecated for
// production code (dsh-session README): they materialize the whole log and
// bypass the live-preferred observation the query service gives.

/**
 * What a task channel is asked to do when its session was left inside a turn.
 * It names the things that could have happened outside this machine, because
 * the turn that died may have done any of them.
 */
export const CONTINUATION_TEXT = 'Your previous turn was interrupted before it finished. '
  + 'What you had already done in this task is still there; check your directory and the outside actions you took '
  + '(files, commits, issues, comments) before repeating any of them, then finish the task and report with task_report.';

/**
 * Whether loading this session's log had to close a turn it found open.
 * @param {{filterEvents: Function, readEvent: Function}|null|undefined} query - `ctx.sessionQuery`.
 * @param {string} sessionId - the resumed session.
 * @returns {Promise<boolean>} true when the last turn/end reads 'interrupted'.
 */
export async function repairedOpenTurn(query, sessionId) {
  if (typeof query?.filterEvents !== 'function' || typeof query?.readEvent !== 'function') return false;
  const ends = await query.filterEvents(sessionId, [{ kind: 'type', values: ['turn/end'] }]);
  const last = ends?.at(-1);
  if (!last) return false;
  const read = await query.readEvent({ sessionId, seq: last.seq });
  return read?.target?.data?.reason?.kind === 'interrupted';
}
