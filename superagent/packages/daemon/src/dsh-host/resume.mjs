// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How a resumed session's last turn ended, and what it was given.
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
 * What a worker is asked when its session already holds the instruction it was
 * given. It names the things that could have happened outside this machine,
 * because the turn that died may have done any of them.
 */
export const CONTINUATION_TEXT = 'Your previous turn was interrupted before it finished. '
  + 'What you had already done in this task is still there; check your directory and the outside actions you took '
  + '(files, commits, issues, comments) before repeating any of them, then finish the task and report with task_report.';

/**
 * Whether loading this session's log had to close a turn it found open, and if
 * so the messages that turn was given.
 *
 * The turn's own messages are read from the log rather than from the caller's
 * record of what it sent, because only the log says what the turn actually
 * read: an input the daemon answered but the log never took (a `task_check`
 * result lost with the process) is not there. The turn also carries what DSH
 * itself prepends, such as its time context, so the answer is a list and not
 * one message.
 * @param {{filterEvents: Function, readEvent: Function}|null|undefined} query - `ctx.sessionQuery`.
 * @param {string} sessionId - the resumed session.
 * @returns {Promise<{interrupted: boolean, prompts: string[]}>} the marker and the user messages
 *   the interrupted turn read, oldest first.
 */
export async function interruptedTurn(query, sessionId) {
  const none = { interrupted: false, prompts: [] };
  if (typeof query?.filterEvents !== 'function' || typeof query?.readEvent !== 'function') return none;
  const ends = await query.filterEvents(sessionId, [{ kind: 'type', values: ['turn/end'] }]);
  const end = ends?.at(-1);
  if (!end) return none;
  const read = await query.readEvent({ sessionId, seq: end.seq });
  if (read?.target?.data?.reason?.kind !== 'interrupted') return none;
  return { interrupted: true, prompts: await turnPrompts(query, sessionId, end.seq) };
}

/**
 * The text of every user message recorded inside the turn that ended at `seq`.
 * @param {{filterEvents: Function, readEvent: Function}} query - `ctx.sessionQuery`.
 * @param {string} sessionId - the resumed session.
 * @param {number} seq - the turn's `turn/end`.
 * @returns {Promise<string[]>} the texts, oldest first.
 */
async function turnPrompts(query, sessionId, seq) {
  const starts = await query.filterEvents(sessionId, [{ kind: 'type', values: ['turn/start'] }]);
  const start = (starts ?? []).filter((event) => event.seq < seq).at(-1)?.seq ?? 0;
  const messages = (await query.filterEvents(sessionId, [{ kind: 'type', values: ['user/message'] }]))
    .filter((event) => event.seq > start && event.seq < seq);
  const texts = [];
  for (const message of messages) {
    const read = await query.readEvent({ sessionId, seq: message.seq });
    const content = read?.target?.data?.content ?? [];
    texts.push(content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join(''));
  }
  return texts;
}

/**
 * What to send a session that loading it repaired.
 *
 * When that turn was already given exactly this run's prompt, the model has the
 * instruction and the run that gave it is gone: it is asked to finish the work
 * instead of being handed the same text a second time. Any other prompt is
 * input that turn never read, or input that came after it, and is sent as what
 * it is.
 * @param {{prompt: string, interruptedPrompts: string[]}} options - this run's prompt and the
 *   messages the repaired turn read.
 * @returns {string} the text to send.
 */
export function resumedSteer({ prompt, interruptedPrompts }) {
  return (interruptedPrompts ?? []).includes(prompt) ? CONTINUATION_TEXT : prompt;
}
