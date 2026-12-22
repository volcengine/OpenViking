// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { activityPayload } from '../activity.mjs';
import { safeError as safe } from '../logger.mjs';

const USAGE_COUNTS = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'contextWindow', 'costUsd'];

// The fields of a row that only some CLIs have: those that were given.
const named = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

// What a runtime tells the Activity page and `/status` about its turns: the
// activity rows, the work clock and the token counts. The engine says when a
// turn starts and how it ends; what happens inside one comes from the driver
// as normalized events (the engine's `host`), the same for every CLI.
//
// Everything between turnStarted and turnCompleted / turnAbandoned belongs to
// that turn; the engine passes no event on when no turn is live.
export class Telemetry {
  constructor({ runtime, store, logger, sessionId }) {
    this.runtime = runtime;
    this.store = store;
    this.logger = logger;
    // () => the native session id, read when a row is written.
    this.sessionId = sessionId;
    // Session ids survive a restart of the daemon; the row counter does not.
    this.instanceId = randomUUID();
    this.rows = 0;
    this.turn = null;
  }

  // ---- the work clock (`/status`) ---------------------------------------------

  // The model is sampling, not waiting inside a tool.
  get modelWorking() { return this.turn?.working ?? false; }

  get turnStartedAtMs() { return this.turn?.startedAtMs ?? null; }

  // ---- the engine: a turn's start and end ------------------------------------

  // `prompt` is the ledger's ({ body, input, seqs }); `model` and `effort` are
  // what the turn runs on, also for the steers that join it later.
  turnStarted(prompt, model, effort) {
    this.turn = {
      startedAtMs: Date.now(),
      working: true,
      model,
      effort,
      lastSeq: prompt.seqs.at(-1) ?? null,
      note: '',
      tools: new Map(),
      usage: {},
    };
    this._record('agent.turn_started', { inboundSeq: this.turn.lastSeq, metadata: this._promptMetadata(prompt) });
  }

  // The CLI was seen to take a steer. Written only then, so a steer the CLI
  // refuses never shows its inputs as part of this turn.
  steered(prompt) {
    this.turn.lastSeq = prompt.seqs.at(-1) ?? this.turn.lastSeq;
    this._record('agent.steered', {
      inboundSeq: prompt.seqs.at(-1) ?? null,
      summary: prompt.input,
      metadata: this._promptMetadata(prompt),
    });
  }

  _promptMetadata({ body, input, seqs, items = [] }) {
    // Reports have no inbound seq. Keep only their ledger IDs, separately
    // from message text (which can be clipped or quote a report header).
    const taskReportIds = items.map(item => /^task-report:([1-9]\d*)$/.exec(item.receiptId)?.[1])
      .filter(Boolean).map(Number).filter(Number.isSafeInteger);
    return {
      runtime: this.runtime,
      model: this.turn.model || undefined,
      effort: this.turn.effort || undefined,
      input,
      // What the prompt carried besides the input: the catch-up and the notice.
      historyChars: body.length - input.length,
      inboundSeqs: seqs,
      ...(taskReportIds.length || input.includes('[task report]') ? { taskReportIds } : {}),
    };
  }

  // The end of a live turn, whatever ended it. `truncated`: the answer hit the
  // CLI's output limit; the turn still succeeded, and the row says so.
  turnCompleted(seqs, error, { truncated = false } = {}) {
    this._flushNote();
    const { startedAtMs, usage } = this.turn;
    this.turn = null;
    this._record('agent.turn_completed', {
      inboundSeq: seqs.at(-1) ?? null,
      status: error ? 'failed' : 'completed',
      summary: error ? safe(error) : undefined,
      metadata: {
        runtime: this.runtime,
        inboundSeqs: seqs,
        durationMs: Date.now() - startedAtMs,
        ...(truncated && !error ? { truncated: true } : {}),
        // The viewer prints the context size next to the output: a turn with
        // no output count reports neither.
        ...(usage.outputTokens === undefined ? {} : usage),
      },
    });
  }

  // An interrupted turn is over for the engine while the CLI may still be
  // working on it: it gets no completion row.
  turnAbandoned() {
    this.turn = null;
  }

  // Inputs that never reached a turn.
  inputsFailed(seqs, error) {
    this._record('agent.turn_completed', {
      inboundSeq: seqs.at(-1) ?? null,
      status: 'failed',
      summary: safe(error),
      metadata: { runtime: this.runtime, inboundSeqs: seqs },
    });
  }

  // ---- the driver: what happens inside a turn --------------------------------

  working(on) {
    this.turn.working = on;
  }

  // The model's text arrives in token-sized pieces; one row per message.
  text(delta) {
    this.turn.note += delta;
  }

  // A whole message, from a CLI that reports each one when it is finished.
  note(text) {
    this._flushNote();
    this.turn.note = text;
    this._flushNote();
  }

  // Deliberately exclude the compacted summary and the original transcript.
  contextCompacted() {
    this._record('agent.context_compacted', {
      inboundSeq: this.turn.lastSeq,
      metadata: { runtime: this.runtime },
    });
  }

  // A finished block of the model's reasoning, for a CLI that shows it. The
  // row is kept without the text too: it says the model was thinking.
  thinking(text) {
    this._flushNote();
    this._record('agent.thinking', {
      inboundSeq: this.turn.lastSeq,
      metadata: { runtime: this.runtime, thinking: text || undefined },
    });
  }

  // `label` is how the viewer names the call when the tool's own name is not
  // enough (a shell command's program), `server` the MCP server it belongs to.
  toolCalled({ id, name, title = name, label, server, input }) {
    this._flushNote();
    this.turn.tools.set(id, { name, label, server, calledAtMs: Date.now() });
    this._record('agent.tool_called', {
      inboundSeq: this.turn.lastSeq,
      summary: String(title),
      status: 'RUNNING',
      metadata: {
        runtime: this.runtime, toolId: id, toolName: name, ...named({ toolLabel: label, toolServer: server }),
        input: activityPayload(input),
      },
    });
  }

  toolEnded({ id, failed, output, exitCode }) {
    const tool = this.turn.tools.get(id);
    // A call an earlier, interrupted turn made is not this turn's.
    if (!tool) return;
    this.turn.tools.delete(id);
    this._record('agent.tool_completed', {
      inboundSeq: this.turn.lastSeq,
      status: failed ? 'FAILED' : 'COMPLETED',
      summary: tool.name,
      metadata: {
        runtime: this.runtime,
        toolId: id,
        toolName: tool.name,
        ...named({ toolLabel: tool.label, toolServer: tool.server, exitCode }),
        durationMs: Date.now() - tool.calledAtMs,
        [failed ? 'error' : 'output']: activityPayload(output),
      },
    });
    // With the tool's result the model samples again.
    this.turn.working = true;
  }

  // The turn's counts so far; a later value of a count replaces an earlier one.
  usage(counts) {
    // Input and cache reads describe one snapshot. Output-only updates
    // (Droid) leave it alone, but a new call cannot inherit old cache reads.
    if ('inputTokens' in counts) {
      const usage = this.turn.usage;
      delete usage.inputTokens;
      delete usage.cachedInputTokens;
      if (counts.inputScope === 'turn' || counts.inputScope === 'lastCall') {
        usage.inputScope = counts.inputScope;
      } else {
        delete usage.inputScope;
      }
    }
    for (const name of USAGE_COUNTS) {
      if (Number.isFinite(counts[name])) this.turn.usage[name] = counts[name];
    }
  }

  // The driver declined a request for a person's decision; nobody is there.
  interactionDeclined(method) {
    this.logger.warn(`${this.runtime}_interaction_declined`, { reason: 'unattended' });
    this._record('agent.interaction_declined', { summary: method, metadata: { runtime: this.runtime, method } });
  }

  // The CLI loaded OpenViking's own plugin or server although its launch
  // keeps them out (ov-isolation.mjs): said loudly, with or without a turn.
  openVikingLoaded(names) {
    this.logger.error('ov_plugin_loaded', { runtime: this.runtime, names });
    this._record('agent.ov_plugin_loaded', { summary: names.join(', '), metadata: { runtime: this.runtime } });
  }

  // ---- rows ------------------------------------------------------------------

  // Telemetry only: the model reaches a person through a delivery tool.
  _flushNote() {
    const text = this.turn.note;
    this.turn.note = '';
    if (!text.trim()) return;
    this._record('agent.note', {
      inboundSeq: this.turn.lastSeq,
      summary: text,
      metadata: { runtime: this.runtime, delivery: 'telemetry_only' },
    });
  }

  // A row that cannot be written is not worth a turn.
  _record(kind, { summary, status, inboundSeq, metadata }) {
    this.rows += 1;
    try {
      this.store.recordActivity({
        eventKey: `${this.runtime}:${this.sessionId() ?? 'na'}:${this.instanceId}:${kind}:${this.rows}`,
        kind,
        summary,
        status,
        inboundSeq,
        metadata,
      });
    } catch (error) {
      this.logger.warn('activity_persist_failed', { kind, error: safe(error) });
    }
  }
}
