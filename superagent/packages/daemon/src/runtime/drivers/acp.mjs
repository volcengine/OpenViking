// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

// JSON-RPC parse/request/method/params errors, and ACP's auth-required and
// resource-not-found: answered without running the prompt. -32603 is not here:
// OpenCode 1.19.5 answers it for a provider failure, after the user message
// is already in the transcript.
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32000, -32002]);
// Updates that prove the CLI is working on a prompt. Others
// (available_commands_update, config_option_update) arrive on their own after
// session/new.
const TURN_UPDATE_KINDS = new Set([
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update',
]);

/**
 * One ACP CLI: where it differs from the next, as data and pure functions.
 *
 * @typedef {object} AcpDialect
 * @property {string} id  catalog id
 * @property {string} policyVersion  part of the policy hash: a new one retires stored sessions
 * @property {'fold'|'handover'|'queue'} steer  what the CLI does with a session/prompt sent
 *   while a turn runs, which ACP leaves open. `fold`: the message joins the running turn, and every
 *   prompt answers when the run is over. `handover`: the newer prompt takes the turn over, and the
 *   older one answers at once. `queue`: it runs as a turn of its own afterwards, so none is sent
 * @property {(launch: {config: object, logger: object, dir: string, authorityToken: string,
 *   systemPrompt: string}) => {command: string, args: string[], env: object}} launch
 * @property {(initialized: object) => {version: string, steer: boolean}} checkAgent  reads the
 *   answer to `initialize`; throws when it is not this CLI. `steer: false`: this version does not
 *   do what `steer` above says
 * @property {(session: {config: object, authorityToken: string, systemPrompt: string}) => object} sessionParams
 *   what session/new and session/load carry besides the workspace
 * @property {(result: object) => {model: string, models: object[]}} readModels  the model in
 *   force and the catalogue (contract.mjs ModelEntry), from a session/new or session/load result
 * @property {(model: string) => {method: string, params: object}} setModel  the call that gives
 *   the session a model; the session id is added to `params`
 * @property {'reported'|'none'} usage  `reported`: the CLI's counts add up to a turn's usage. A
 *   usage_update carries the context size of the last model call (`used`) and the window (`size`),
 *   and a prompt's result counts the model calls that prompt covered
 * @property {(error: Error) => Error} [normalizeError]  an error of any call, as the engine
 *   should read it (`kind: 'auth'`)
 * @property {(closingText: string) => Error|null} [turnEndError]  a failure the CLI reports
 *   under a normal end_turn, read from the text the model closed the turn with
 */

const hasToolInput = (rawInput) => rawInput != null
  && (typeof rawInput !== 'object' || Object.keys(rawInput).length > 0);

const toolOutput = (update) => (Array.isArray(update.content) && update.content.length > 0
  ? update.content
  : update.rawOutput ?? update.content);

// An error without a numeric code never came back from the CLI: the prompt
// could not be written, or the dialect has already read it (not signed in).
const promptRefused = (error) => !Number.isInteger(error.code) || PROMPT_REFUSED_CODES.has(error.code);

// The Agent Client Protocol (nd-JSON JSON-RPC over stdio) as an engine driver
// (engine.mjs, the driver contract): initialize, session/new and session/load,
// session/prompt, session/cancel, and session/update turned into the engine's
// turn events.
//
// A session/prompt answers when its turn is over, and ACP has no call for
// input into a live turn: a steer is another session/prompt, and what the CLI
// does with it is the dialect's `steer`. One accounting covers the three
// kinds. A turn is the prompts written for it, in order:
// - The newest prompt the CLI did not drop decides how the turn ended.
// - A prompt that answers OK while the one after it is still open has handed
//   the turn over: that steer was taken. A steer that answers OK itself was
//   taken too.
// - A steer that answers with an error while the prompt before it is still
//   open was not taken: it is dropped, and that prompt decides again (agy
//   1.5.21 refuses a prompt with -32603 while a cancel settles).
// - The turn ends when no prompt is open, and only then does the CLI take a
//   new one, so that is also when cancel() resolves.
export function createAcpDriver(dialect, { config, logger, host, timeouts }) {
  const { id, normalizeError = (error) => error, turnEndError = () => null } = dialect;
  const reportUsage = dialect.usage === 'reported' ? host.usage : () => {};
  // What lives and dies with one process: its peer, the session it serves, the
  // transcript replay in progress, the turn the CLI is working on (see
  // `prompt` below), and who waits for that turn to be over.
  let link = null;

  const request = (method, params, timeoutMs = timeouts.controlTimeoutMs) => link.peer
    .request(method, params, timeoutMs)
    .catch((error) => { throw normalizeError(error); });

  const sessionParams = ({ authorityToken, systemPrompt }) => ({
    cwd: config.workspace,
    ...dialect.sessionParams({ config, authorityToken, systemPrompt }),
  });

  // ---- the turn's prompts ----------------------------------------------------

  // `steer` is the engine's handle for a prompt written into a live turn, null
  // for the one that opened it.
  function writePrompt(body, steer) {
    const written = link;
    const { turn } = written;
    const prompt = { steer, open: true, result: null, error: null };
    turn.prompts.push(prompt);
    // No deadline: the answer comes when the turn is over. A prompt that
    // cannot be written is answered by that error.
    request('session/prompt', { sessionId: written.sessionId, prompt: [{ type: 'text', text: body }] }, Infinity)
      .then((result) => ({ result }), (error) => ({ error }))
      .then((answer) => {
        // detach() answered it: the process is gone and its turn with it.
        if (link === written) promptAnswered(turn, prompt, answer);
      });
  }

  function promptAnswered(turn, prompt, { result = null, error = null }) {
    Object.assign(prompt, { open: false, result, error });
    const position = turn.prompts.indexOf(prompt);
    if (error) {
      // Turned away while the prompt before it still runs: not taken.
      if (turn.prompts[position - 1]?.open) {
        turn.prompts.splice(position, 1);
        prompt.steer.dropped(error);
      }
    } else {
      countOutput(turn, result?.usage);
      // taken() may write the next steer; the engine ignores a second one.
      prompt.steer?.taken();
      const successor = turn.prompts[position + 1];
      if (successor?.open) successor.steer.taken();
    }
    if (!turn.prompts.some((each) => each.open)) endTurn(turn);
  }

  function endTurn(turn) {
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    for (const { resolve } of link.waiting.splice(0)) resolve();
    const { result, error } = turn.prompts.at(-1);
    if (error) {
      turn.handle.ended({ error, refused: promptRefused(error) });
      return;
    }
    // ACP stop reasons: end_turn, max_tokens, max_turn_requests, refusal,
    // cancelled. Only end_turn is a normal finish.
    const stopReason = result?.stopReason;
    turn.handle.ended({
      error: stopReason && stopReason !== 'end_turn'
        ? new Error(`${id} turn ended: ${stopReason}`)
        : turnEndError(turn.closingText),
    });
  }

  // A steered turn's output is the sum over its prompts; a superseded prompt
  // may carry no count.
  function countOutput({ output }, usage) {
    if (!Number.isFinite(usage?.outputTokens)) return;
    output.outputTokens = (output.outputTokens ?? 0) + usage.outputTokens;
    if (Number.isFinite(usage.thoughtTokens)) {
      output.reasoningTokens = (output.reasoningTokens ?? 0) + usage.thoughtTokens;
    }
    reportUsage({ ...output });
  }

  // ---- what the CLI sends ----------------------------------------------------

  function onMessage({ id: requestId, method, params }) {
    if (requestId !== undefined) {
      decline(requestId, method, params);
      return;
    }
    if (method !== 'session/update') return;
    // A CLI may report other sessions of its own on the same pipe.
    if (params.sessionId && link.sessionId && params.sessionId !== link.sessionId) return;
    const { update } = params;
    if (link.replay) {
      // session/load streams the transcript before it answers: history, not a turn.
      if (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk') {
        link.replay.messages += 1;
      }
    } else if (update.sessionUpdate === 'compaction_update') {
      // Completion patches can outlive a prompt. Ignore replay and repeated IDs.
      const { compactionId, status } = update;
      if (!link.compactions || status !== 'completed' || !compactionId || link.compactions.has(compactionId)) return;
      link.compactions.add(compactionId);
      host.contextCompacted();
    } else if (link.turn) {
      onTurnUpdate(link.turn, update);
    }
  }

  // Nobody is there to decide: a permission request gets the reject option
  // when the CLI offers one, anything else is not supported.
  function decline(requestId, method, params) {
    if (method !== 'session/request_permission') {
      link.peer.respond(requestId, {
        error: { code: -32601, message: 'This unattended daemon does not support this request.' },
      });
      return;
    }
    // Every request is answered, whatever its options look like (a dialog's
    // choices may name no kind): one left unanswered holds the CLI's turn,
    // and with it every later input, for ever.
    const options = Array.isArray(params?.options) ? params.options : [];
    const reject = options.find((option) => String(option?.kind).includes('reject'));
    link.peer.respond(requestId, {
      result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } },
    });
    host.interactionDeclined(method);
  }

  function onTurnUpdate(turn, update) {
    const kind = update.sessionUpdate;
    if (TURN_UPDATE_KINDS.has(kind)) turn.handle.acknowledged();
    if (kind === 'agent_thought_chunk') {
      host.modelWorking(true);
    } else if (kind === 'agent_message_chunk') {
      host.modelWorking(true);
      // A message chunk may be a picture.
      const { text } = update.content;
      if (text) {
        turn.closingText += text;
        host.text(text);
      }
    } else if (kind === 'tool_call') {
      host.modelWorking(false);
      turn.closingText = '';
      // A CLI that sends `name` means the tool's id by it; the title then
      // only summarises this one call.
      const tool = { name: String(update.name ?? update.title ?? 'unknown tool'), called: false };
      turn.tools.set(update.toolCallId, tool);
      // OpenCode announces a call as pending with partial rawInput (bash: only
      // its cwd) and sends the arguments in in_progress: reported once, with them.
      if (update.status !== 'pending' && hasToolInput(update.rawInput)) toolCalled(tool, update);
    } else if (kind === 'tool_call_update') {
      const tool = turn.tools.get(update.toolCallId);
      if (!tool) return;
      if (!tool.called && update.status !== 'pending') toolCalled(tool, update);
      const failed = update.status === 'failed' || update.status === 'error' || Boolean(update.error);
      if (!failed && update.status !== 'completed') return;
      turn.tools.delete(update.toolCallId);
      host.toolEnded({
        id: update.toolCallId,
        failed,
        output: failed ? update.error ?? toolOutput(update) : toolOutput(update),
      });
    } else if (kind === 'usage_update') {
      reportUsage({ inputTokens: update.used, contextWindow: update.size });
    }
  }

  function toolCalled(tool, update) {
    tool.called = true;
    host.toolCalled({ id: update.toolCallId, name: tool.name, title: update.title ?? tool.name, input: update.rawInput });
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id,
    policyVersion: dialect.policyVersion,

    launch: (launch) => dialect.launch({ config, logger, ...launch }),

    attach(io) {
      link = {
        peer: new JsonRpcPeer({
          ...io,
          label: id,
          logger,
          defaultTimeoutMs: timeouts.controlTimeoutMs,
          onMessage,
          onOverflow: host.fatal,
        }),
        sessionId: null,
        replay: null,
        turn: null,
        waiting: [],
      };
    },

    receive(chunk) {
      link.peer.read(chunk);
    },

    detach(error) {
      const { peer, waiting } = link;
      link = null;
      peer.close(error);
      for (const { reject } of waiting) reject(error);
    },

    async connect() {
      const initialized = await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
        clientInfo: { name: 'ov-superagent', version: '1' },
      }, timeouts.startTimeoutMs);
      return dialect.checkAgent(initialized);
    },

    async open(params) {
      const attached = link;
      const created = await request('session/new', sessionParams(params));
      if (!created?.sessionId) throw new Error(`${id} session/new returned no session id`);
      attached.sessionId = created.sessionId;
      return { sessionId: created.sessionId, ...dialect.readModels(created) };
    },

    async resume(sessionId, params) {
      const attached = link;
      const replay = { messages: 0 };
      attached.replay = replay;
      try {
        const loaded = await request('session/load', { sessionId, ...sessionParams(params) });
        attached.sessionId = sessionId;
        return { sessionId, ...dialect.readModels(loaded), empty: replay.messages === 0 };
      } finally {
        attached.replay = null;
      }
    },

    // ACP runtimes have no effort control (the catalog's `effortControl`):
    // the engine only ever asks for a model.
    async applySettings({ model }) {
      const { method, params } = dialect.setModel(model);
      await request(method, { sessionId: link.sessionId, ...params });
      return { model, effort: '' };
    },

    // ACP has no call for it: the catalogue is the session result's.
    listModels: async () => null,

    prompt(body, handle) {
      link.compactions = new Set();
      link.turn = { handle, prompts: [], tools: new Map(), closingText: '', output: {} };
      writePrompt(body, null);
    },

    canSteer() {
      if (dialect.steer !== 'handover') return dialect.steer === 'fold';
      // One unconfirmed steer at a time: the CLI must have let go of every
      // prompt but the newest, so that a steer it refuses can only hand the
      // turn back to that one.
      const { prompts } = link.turn;
      return prompts.at(-1).open && !prompts.at(-2)?.open;
    },

    steer(body, handle) {
      writePrompt(body, handle);
      // The message joins the session when the CLI reads the frame, and no
      // frame says so.
      if (dialect.steer === 'fold') handle.taken();
    },

    cancel() {
      link.peer.notify('session/cancel', { sessionId: link.sessionId });
      const { waiting } = link;
      return new Promise((resolve, reject) => { waiting.push({ resolve, reject }); });
    },
  };
}
