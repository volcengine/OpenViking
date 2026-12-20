// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one surface the Core (AgentRuntime) uses on an agent runtime, and all of
// it is what the CLI behind the runtime can do: start and stop, take input,
// end a turn, name its models and run on one. What the Core decides for
// itself is not here: which input goes where after a switch, a new session
// (a second runtime started beside the first), daemon notices, waiting for
// idle, fetching the history a fresh session is owed.
//
// Every runtime the factory builds has all of it; no member is optional.
// Constructed as `new Runtime(config, store, logger, RuntimeOptions)`.

/**
 * @typedef {object} RuntimeOptions
 * @property {string} authorityToken   from store.getCognitionState()
 * @property {number} cognitionEpoch   from store.getCognitionState()
 * @property {boolean} [sessionPersistence=true]
 * @property {boolean} [allowResume=true]  with sessionPersistence, both false = staged: no resume,
 *   no publish, no reconnect until activate()
 * @property {number} [syncedThroughSeq=0]
 * @property {string} [model]
 * @property {string|null} [effort]
 * @property {string} [initialModel]
 * @property {boolean} [allowModelFallback=false]  may adopt a route the caller did not name
 * @property {(info: TurnInfo) => void} onTurnSucceeded
 * @property {(info: TurnInfo & {error: string, failure?: TurnFailure}) => void} onTurnFailed  also for
 *   inputs that never reached a turn
 * @property {(info: TurnInfo | UnstartedInfo) => void} onTurnAbandoned
 * @property {() => void} onAvailable  connected, no turn, empty queue
 *
 * @typedef {{text: string, seq: number|null, receiptId?: string}} DeliveryItem
 * @typedef {{inboundSeqs: number[], receiptIds?: string[], truncated?: true}} TurnInfo  the inputs of
 *   one turn. A turn whose process was lost reports the prompt and the steers the CLI had taken; a
 *   steer it never took is queued again for the next turn and is not in the report. A turn a stop
 *   ended reports the whole turn: a stop queues nothing for the next start, so nobody else would run
 *   what it never took. `truncated` (on a succeeded turn only) says the CLI hit its output limit:
 *   the answer is cut short, the inputs are still delivered.
 * @typedef {TurnInfo & {unstarted: true, items: DeliveryItem[]}} UnstartedInfo  inputs no turn had
 *   started, as they were submitted
 * @typedef {{status?: number, code?: string}} TurnFailure  what the CLI reported of the model request
 *   the turn died on: the provider's HTTP status and its error code (UPPER_SNAKE). The Core decides on
 *   these whether the failure is an outage worth a retry elsewhere; `error` is for people to read.
 * @typedef {{connected: boolean, activeTurn: 0|1, queued: number}} RuntimeState
 * @typedef {{runtime: string, sessionId: string|null, policyHash: string, epoch: number,
 *   syncedThroughSeq: number, sessionReady: boolean, nativeSessionId?: string}} SessionDescriptor
 * @typedef {{accepted: true, disposition: 'started'|'enqueued'} | {accepted: false, reason: string}} SubmitResult
 * @typedef {{id: string, displayName?: string, isDefault?: boolean, resolvedModel?: string,
 *   effortsKnown: boolean, efforts: string[]}} ModelEntry
 */

// Read-only properties and the type each always has (`|null` where null is a
// value of its own, never a stand-in for "not implemented").
export const RUNTIME_PROPERTIES = Object.freeze({
  runtime: 'string',             // catalog id
  capabilities: 'object',        // the catalog's declaration, narrowed by what this CLI version can do
  threadId: 'string|null',       // native session inputs go to now
  model: 'string',               // requested; '' = the CLI's default
  resolvedModel: 'string',       // in force; '' = unknown
  effort: 'string|null',         // requested; '' or null = no override
  state: 'object',               // RuntimeState; connected = a prompt can be written now, queued =
                                 // inputs accepted that no turn has started
  turnInProgress: 'boolean',     // a turn is live, or settings are being applied ahead of the next one
  modelWorking: 'boolean',       // the model is sampling, not inside a tool
  turnStartedAtMs: 'number|null', // when the root turn began
  sessionDescriptor: 'object',   // SessionDescriptor: what the store publishes. syncedThroughSeq is
                                 // how far the session has accepted the journal; 0 = nothing yet
});

// The seam between the engine and the thing a CLI runs in: the engine starts
// it, writes frames to it, lets it go, and hears from it, and nothing else. A
// CLI that owns one child process implements it over that process
// (`RuntimeProcessTransport`, engine.mjs); a CLI that runs every session as a
// lease on one shared native client (DSH) implements it over the lease. The
// engine never tells which it has.
//
// `onStdout` and `onExit` are assigned before `start`:
//   start(launch, handshake)  `launch(dir)` returns `{command, args, env}` and
//     may write the files the command line points at into `dir`; `handshake()`
//     is the owner's protocol start. Resolves once the handshake is done and
//     the transport is up; rejects with the CLI's own error.
//   write(text)               one encoded frame; throws when it cannot
//   stop()                    let go of it: nothing is reported afterwards
//   kill(error)               take it down because the owner cannot use what it
//     sends (an unreadable frame, a turn that will not let go): the exit report
//     carries `error`
//   running / starting        states
//   onStdout(chunk, frame?)   what it printed; a transport that already parsed
//     the JSON-RPC value (a shared client) hands it over as the optional second
//     argument, and the driver routes it instead of parsing the text again
//   onExit({code, signal, error})  it is gone, once, and never for `stop()`
//
// `kill` is the eighth member beside the seven of the v2 design (§5.3): the
// engine's fault path needs the process down and that reported as its exit.
//
// A driver may declare `structuredFrames: true`: its `receive(chunk, frame)`
// routes the parsed JSON-RPC value a transport already has (a shared client),
// and the engine tells the transport (`transport.structured = true`) that it
// need not encode the same frame to text for the seam. The same flag reaches
// `attach` as `io.structured`; a driver whose peer then writes frame values
// (`write(text, timeoutMs, frame)`) spares the encode in both directions. A
// text-only transport and every driver without the flag behave exactly as
// before.
/**
 * @typedef {object} RuntimeTransport
 * @property {(launch: (dir: string) => {command: string, args: string[], env: object},
 *   handshake: () => Promise<void>) => Promise<void>} start
 * @property {(text: string) => void} write
 * @property {() => Promise<void>} stop
 * @property {(error: Error) => void} kill
 * @property {boolean} running
 * @property {boolean} starting
 * @property {(chunk: string, frame?: object) => void} onStdout
 * @property {(exit: {code: number|null, signal: string|null, error: Error|null}) => void} onExit
 */
export const RUNTIME_TRANSPORT_MEMBERS = Object.freeze([
  'start', 'write', 'stop', 'kill', 'running', 'starting', 'onStdout', 'onExit',
]);

export const RUNTIME_METHODS = Object.freeze([
  // () -> Promise. The CLI is running with a session a prompt can be written to, under the
  // requested model and effort. Resumes the published session when it may. Rejects with the
  // CLI's own error.
  'start',
  // () -> Promise; idempotent. The CLI is gone and nothing is reported after it resolves. A live
  // turn's inputs end as failed.
  'stop',
  // ({catchUp}) -> void. A staged runtime becomes the published one: the store has just named its
  // session. `catchUp: false`: its first prompt carries no earlier history.
  'activate',
  // (items, {admission}) -> SubmitResult, synchronous. `accepted: true` hands the items over.
  // 'enqueue': into the live turn when there is one (steer), else they open the next turn; refused
  // only by a runtime that is stopping. 'claim-if-idle': only as a turn of their own, begun now.
  'submit',
  // () -> boolean. Asks the CLI to end the live turn in place; true when it was asked. The turn
  // then ends through a turn-end callback, in the same session, and input goes on after it.
  'cancelTurn',
  // () -> Promise. The runtime lets go of every input it holds, now, without waiting for the
  // turn: the live turn's inputs (what opened it and everything steered into it) end in
  // onTurnAbandoned, the inputs no turn had started end in onTurnAbandoned({unstarted, items}),
  // and its queue is empty. The session is kept and takes input again.
  'interruptTurn',
  // () -> Promise<ModelEntry[]>. What the CLI offers now; [] when it cannot say.
  'listModels',
  // ({model?, effort?}) -> void. Desired state: applied before the next turn starts, never to
  // the live one.
  'applySettings',
  // (seq) -> boolean, synchronous. The live turn has this inbound seq: what opened it, or a steer
  // the CLI was seen to take. False while the turn is being cancelled. The action service uses it
  // to accept a decision only for input the model is answering now.
  'hasTurnInput',
]);

// The constructor callbacks. Every input a submit() accepted ends in exactly
// one of them: onTurnSucceeded or onTurnFailed with the turn it was in (or
// onTurnFailed alone when it could not reach a turn), or onTurnAbandoned when
// an interrupt let go of it, with its turn or as unstarted. The one exception
// is stop(): an input no turn had started by then is owed a callback (failed)
// only when it carries a receipt; without one it may simply stay in the
// journal for the next start. A turn-end callback runs before the queue opens the next turn, so an
// input submitted inside it is in that turn.
//
// The unit tests that hold these invariants, and what moved to the Core, are named with the
// prefix `[contract]` and have no integration test beside them: test/runtime-engine.test.mjs
// (settling), test/agent-runtime.test.mjs (/new, loop reset, /runtime switch, notices, whenIdle),
// the interrupt tests of codex, claude, pi and dsh-turn. Find them with
// `node --test --test-name-pattern='\[contract\]' test/*.test.mjs`.
export const RUNTIME_EVENTS = Object.freeze(['onTurnSucceeded', 'onTurnFailed', 'onTurnAbandoned', 'onAvailable']);
