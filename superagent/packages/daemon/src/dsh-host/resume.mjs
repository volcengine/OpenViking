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
 * The text of input that was waiting in a lost session's inbox.
 *
 * A steer is written into the durable inbox before the harness reads it, so a
 * session that was killed in that window holds input the transcript never saw.
 * Clearing the inbox without carrying this text loses it: the run it belonged to
 * is over, and for a task channel nothing else would ever ask again.
 * @param {readonly {content?: readonly {type?: string, text?: string}[]}[]} messages - `inbox.nextStep`
 *   and `inbox.nextTurn`, in that order.
 * @returns {string} the text blocks joined, '' when there is nothing waiting.
 */
export function pendingInputText(messages) {
  return (messages ?? [])
    .flatMap((message) => (message?.content ?? []).filter((block) => block?.type === 'text'))
    .map((block) => block.text ?? '')
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
}

/**
 * What a repaired session is asked next, or null when it is asked nothing.
 *
 * A task channel carries on with its own work, unless the daemon says this run
 * brings input the lost turn never had: that input is the prompt the channel
 * sends, and a continuation as well would hand the model two instructions. A
 * conversation channel says nothing at all, because its turn was already
 * reported to the daemon as failed and the person it was answering has not
 * asked anything since.
 * @param {{kind?: string, pending?: string, continues?: boolean}} options - the channel's kind,
 *   the text that was still waiting in the inbox, and whether this run is the lost turn's
 *   continuation rather than a new one.
 * @returns {string|null} the message to send, or null for none.
 */
export function continuationText({ kind, pending = '', continues = true }) {
  if (kind !== 'task' || !continues) return null;
  if (!pending) return CONTINUATION_TEXT;
  return `${CONTINUATION_TEXT}\n\nWhat was waiting in this session and never read:\n\n${pending}`;
}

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
