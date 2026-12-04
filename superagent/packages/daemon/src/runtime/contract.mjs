// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one surface the Core (AgentRuntime) uses on an agent runtime. Every
// runtime the factory builds has all of it; no member is optional. Constructed
// as `new Runtime(config, store, logger, RuntimeOptions)`.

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
 * @property {(info: TurnInfo & {error: string}) => void} onTurnFailed  also for inputs that never reached a turn
 * @property {(info: TurnInfo) => void} onTurnAbandoned
 * @property {(() => void)|null} onAvailable  connected, no turn, empty queue. Null: nobody is told
 *   (the coordinator stages a switch target so, and announces the switch itself)
 *
 * @typedef {{inboundSeqs: Array<number|null>, receiptIds?: string[]}} TurnInfo
 * @typedef {{connected: boolean, activeTurn: 0|1, queued: number}} RuntimeState
 * @typedef {{runtime: string, sessionId: string|null, policyHash: string, epoch: number,
 *   syncedThroughSeq: number, sessionReady: boolean, nativeSessionId?: string}} SessionDescriptor
 * @typedef {{id: string, sessionReady: boolean, nativeSessionId?: string}} PreparedSession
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
  state: 'object',               // RuntimeState; connected = a prompt can be written now
  turnInProgress: 'boolean',     // a turn is live, or settings are being applied ahead of the next one
  modelWorking: 'boolean',       // the model is sampling, not inside a tool
  turnStartedAtMs: 'number|null', // when the root turn began
  sessionDescriptor: 'object',   // SessionDescriptor: what the store publishes
});

// Section 2 of the runtime design gives each one's full semantics.
export const RUNTIME_METHODS = Object.freeze([
  'start',               // () -> Promise; rejects with the CLI's own error
  'stop',                // () -> Promise; idempotent
  'activate',            // ({catchUp}) -> void; a staged runtime becomes the published one
  'submit',              // (items, {admission: 'enqueue'|'claim-if-idle'}) -> SubmitResult, synchronous
  'prepareInputContext', // () -> Promise; the next prompt's OpenViking catch-up is cached
  'takeQueued',          // () -> items held for a later turn, removed
  'setTurnNotice',       // (text|null) -> void; one daemon line in front of the next prompt
  'whenIdle',            // () -> Promise
  'cancelTurn',          // () -> boolean; end the live turn in place
  'interruptTurn',       // () -> Promise; abandon the live turn now
  'prepareSession',      // () -> Promise<PreparedSession>; publishes and drains nothing
  'commitSession',       // (prepared, {cognition, catchUp}) -> threadId, synchronous
  'cancelSession',       // () -> Promise; reopen the previous session
  'listModels',          // () -> Promise<ModelEntry[]>
  'applySettings',       // ({model?, effort?}) -> void; desired state, applied before the next turn
]);

// The constructor callbacks. Every accepted input ends in exactly one of the
// first three, is returned by takeQueued(), or is still queued without a
// receipt at stop(). A turn-end callback runs before the queue drains into the
// next turn, so a notice set inside it lands on that turn's prompt.
export const RUNTIME_EVENTS = Object.freeze(['onTurnSucceeded', 'onTurnFailed', 'onTurnAbandoned', 'onAvailable']);
