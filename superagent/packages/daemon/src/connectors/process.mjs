// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawnDetached, processOptions } from '../platform/index.mjs';

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describeFailure, sanitizeNonArkChildEnv, sessionEndedExit, terminateProcessTree } from '../process-utils.mjs';
import { safeError } from '../logger.mjs';
import { connectorManifest, parseProtocolLine, requestMessage } from './protocol.mjs';
import { mentionTarget } from '../runtime-input.mjs';
import { LARK_VIDEO_PREP_MS, isLarkVideo } from '../lark-video.mjs';
import { LARK_AUDIO_PREP_MS, isLarkAudio, needsVoiceConversion } from '../lark-audio.mjs';

const defaultWorkerPath = fileURLToPath(new URL('./worker.mjs', import.meta.url));
// Backoff between restarts of one failed Connector; the last delay repeats.
// A restarted Connector counts as recovered once it has run this long, and its
// backoff starts over. An expired login starts fine and fails seconds later.
const RESTART_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
const STABLE_AFTER_MS = 30_000;
// A session-end exit code only means the session ended once the Core has run
// for a while. In its first seconds the same code is a broken environment (a
// DLL that will not initialize), and taking that for a session end would stop
// the Core and let the supervisor start it again, forever, without an error
// line: a restart loop that hides itself.
const SESSION_END_WINDOW_MS = 30_000;

function unavailable(id) {
  return Object.assign(new Error(`connector ${id} is temporarily unavailable`), { code: 'connector_unavailable' });
}

// Whether this exit carries a code the OS uses for a session ending, either for
// the worker itself or for the process it reported ended. Whether that is the
// session ending here is the ConnectorManager's call, which owns the uptime
// window.
function sessionEndExit(exit) {
  return Boolean(exit) && (sessionEndedExit(exit.code) || sessionEndedExit(exit.reported?.code));
}

// The owner as a Connector reported it at check: `id` is how the owner appears
// as an event actor there, `target` the message.send input that reaches them.
function ownerIdentity(value) {
  if (!value || typeof value !== 'object') return null;
  const { id, target } = value;
  if (typeof id !== 'string' || !id || !target || typeof target !== 'object' || Array.isArray(target)) return null;
  return Object.freeze({ id, target: Object.freeze({ ...target }) });
}

// The bot itself as a Connector reported it at check: `id` is how the bot
// appears in an inbound event's mentions there.
function selfIdentity(value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id) return null;
  return Object.freeze({ id: value.id });
}

function appendTail(current, chunk, limit = 8_000) {
  const next = current + chunk;
  return next.length <= limit ? next : next.slice(-limit);
}

// The Connector processes an instance runs: one per IM, and one per mailbox
// (an email instance is `email-<name>`). `type` picks the worker's client.
export function connectorInstances(config) {
  const external = new Map((config.externalConnectors ?? []).map((item) => [item.id, item]));
  return config.connectors.flatMap((type) => {
    if (type === 'email') {
      return (config.emailAccounts ?? []).map(({ id, configFile }) => ({ id, type, emailConfigFile: configFile }));
    }
    const custom = external.get(type);
    if (!custom) return [{ id: type, type }];
    return [{ id: type, type, command: custom.command, args: [...(custom.args ?? [])] }];
  });
}

export function childConfig(config, instance) {
  const shared = {
    channel: instance.type,
    instance: instance.id,
    projectDir: config.projectDir,
    dataDir: config.dataDir,
    tempDir: config.tempDir,
    retentionMs: config.retentionMs,
    maxEventBytes: config.maxEventBytes,
    sendTimeoutMs: config.sendTimeoutMs,
    dryRun: config.dryRun,
    logLevel: config.logLevel,
  };
  // The external program owns its own credentials. Built-in fields such as the
  // Lark profile never cross into its config.
  if (instance.command) return shared;
  return {
    ...shared,
    profile: config.profile,
    larkCliBin: config.larkCliBin,
    slackCliBin: config.slackCliBin,
    ...(instance.type === 'dingtalk' ? {
      dwsCliBin: config.dwsCliBin, dwsConfigDir: config.dwsConfigDir, dwsAuthMode: config.dwsAuthMode,
    } : {}),
    weixinLongPollTimeoutMs: config.weixinLongPollTimeoutMs,
    // Slack shows a mention of the bot as this name, the one the prompt knows.
    agentName: instance.type === 'slack' ? config.agentName ?? null : null,
    emailConfigFile: instance.emailConfigFile ?? null,
    // The Lark Connector of the instance that stores meeting notes.
    meetingNotes: instance.type === 'lark' && Boolean(config.meetingNotes),
    // A bot-only Lark bot has no user login to tell its owner by.
    larkOwnerOpenId: instance.type === 'lark' ? config.larkOwnerOpenId ?? null : null,
    // How a voice message gets its length, and what to do when the audio cannot
    // become one (see agent/lark-message-formats.md).
    larkVoiceExactDuration: instance.type === 'lark' ? Boolean(config.larkVoiceExactDuration) : false,
    larkVoiceFileFallback: instance.type === 'lark' ? Boolean(config.larkVoiceFileFallback) : false,
    // A mailbox stores each mail in OV before reporting it; so does the Lark
    // Connector each meeting note.
    openVikingConfigPath: instance.type === 'email' || (instance.type === 'lark' && config.meetingNotes)
      ? config.openVikingConfigPath || null : null,
  };
}

export class ConnectorProcess {
  constructor(instance, config, registry, logger) {
    this.instance = typeof instance === 'string' ? { id: instance, type: instance } : instance;
    this.id = this.instance.id;
    this.type = this.instance.type;
    this.config = config;
    this.registry = registry;
    this.logger = logger;
    this.child = null;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.stderrBuffer = '';
    this.pending = new Map();
    this.manifest = null;
    this.profile = this.type === 'lark' ? config.profile : null;
    // Kept across restarts: the last owner and bot identity this Connector reported.
    this.owner = null;
    this.self = null;
    this.checked = false;
    this.started = false;
    this.stopping = false;
    this.onEvent = null;
    this.onUnexpectedExit = null;
    // The last exit the worker reported with STATUS failed, and the last exit
    // this process observed, both { code, signal } plus the reported detail.
    this.reportedExit = null;
    this.lastExit = null;
    // Set by the ConnectorManager: whether an exit means the session ended
    // rather than the Connector failing.
    this.sessionEnd = null;
    // Supervision state, kept by ConnectorManager.
    this.failures = 0;
    this.lastError = null;
    this.retryAt = null;
    this.retryTimer = null;
    this.stableTimer = null;
    this.runningSince = null;
  }

  spawn() {
    if (this.child) return;
    if (this.stopping) throw new Error(`connector ${this.id} is stopping`);
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.stderrBuffer = '';
    this.reportedExit = null;
    this.lastExit = null;
    const externalCommand = this.instance.command;
    if (externalCommand !== undefined && !path.isAbsolute(externalCommand)) {
      throw new Error(`connector ${this.id} command must be an absolute path`);
    }
    const command = externalCommand || process.execPath;
    const args = externalCommand
      ? [...(this.instance.args ?? [])]
      : [this.config.connectorWorkerPath || defaultWorkerPath, this.type];
    const env = sanitizeNonArkChildEnv(process.env);
    env.PERSONAL_AGENT_CONNECTOR_CONFIG = JSON.stringify(childConfig(this.config, this.instance));
    const child = this.registry.register(spawn(command, args, {
      cwd: this.config.projectDir,
      env,
      shell: false,
      detached: spawnDetached,
      ...processOptions,
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
    this.child = child;
    child.stdin?.on('error', () => {});
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this.handleStdout(chunk));
    child.stderr?.on('data', (chunk) => {
      this.stderrTail = appendTail(this.stderrTail, chunk);
      this.forwardLogs(chunk);
    });
    child.once('error', (error) => this.failPending(error));
    child.once('exit', (code, signal) => {
      // Already discarded: a failed attempt that is not reported as an exit.
      if (this.child !== child) return;
      const wasStopping = this.stopping;
      const onUnexpectedExit = this.onUnexpectedExit;
      this.child = null;
      this.checked = false;
      this.started = false;
      this.onUnexpectedExit = null;
      const reported = this.reportedExit;
      this.reportedExit = null;
      const stderr = this.stderrTail.trim().slice(-2_000);
      this.lastExit = { code, signal, reported };
      // The worker's own failure report says what it saw end and why (an
      // expired login, say). Only a crash that reported nothing is explained by
      // the stderr tail: on its own it is the last routine log line, which is no
      // reason at all.
      const reason = reported
        ? describeFailure(reported.code, reported.signal, reported.error)
        : describeFailure(code, signal, stderr);
      const error = new Error(`connector ${this.id} exited${reason || ' unexpectedly'}`);
      this.failPending(error);
      if (!wasStopping) {
        terminateProcessTree(child, 'SIGKILL');
        onUnexpectedExit?.({ code, signal, reported, error: safeError(error), stderr });
      }
    });
  }

  // The worker's own log records (JSON lines on stderr) go on in the daemon
  // log, through its redaction; anything else is only kept for a crash report.
  forwardLogs(chunk) {
    this.stderrBuffer += chunk;
    let newline;
    while ((newline = this.stderrBuffer.indexOf('\n')) >= 0) {
      const line = this.stderrBuffer.slice(0, newline);
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      let record = null;
      try { record = JSON.parse(line); } catch {}
      const { time: _time, level, message, ...fields } = record && typeof record === 'object' ? record : {};
      if (typeof message === 'string' && ['debug', 'info', 'warn', 'error'].includes(level)) {
        this.logger[level]?.(message, { ...fields, connector: this.id });
      }
    }
    if (this.stderrBuffer.length > 64_000) this.stderrBuffer = '';
  }

  handleStdout(chunk) {
    this.stdoutBuffer += chunk;
    while (true) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.handleLine(line);
    }
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > this.config.maxEventBytes) {
      this.logger.error('connector_protocol_line_oversize', { connector: this.id });
      terminateProcessTree(this.child, 'SIGKILL');
    }
  }

  handleLine(line) {
    let message;
    try { message = parseProtocolLine(line); } catch (error) {
      this.logger.warn('connector_protocol_invalid', { connector: this.id, error: safeError(error) });
      return;
    }
    if (message.type === 'RESULT') {
      const pending = this.pending.get(message.request_id);
      if (!pending) return;
      this.pending.delete(message.request_id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else {
        const error = new Error(message.error || `connector ${this.id} request failed`);
        if (this.type === 'lark' && message.code === 'message_recalled') error.code = message.code;
        pending.reject(error);
      }
      return;
    }
    if (message.type === 'EVENT') {
      if (message.connector !== this.type || message.instance !== this.id) {
        this.logger.warn('connector_event_invalid', { connector: this.id });
        return;
      }
      this.onEvent?.(message);
      return;
    }
    if (message.type === 'STATUS' && message.status === 'failed' && !this.stopping) {
      const detail = message.detail ?? {};
      const error = typeof detail.error === 'string' ? detail.error.slice(-2_000) : '';
      // The sort of exit a Connector reports, not the one this process makes:
      // a worker reports the subscriber that died, then exits 1 itself.
      this.reportedExit = {
        code: Number.isInteger(detail.code) ? detail.code : null,
        signal: typeof detail.signal === 'string' ? detail.signal : null,
        error,
      };
      // A subscriber the OS terminated at logoff is not a failure to report in
      // red; the Connector says so here a moment before this process exits.
      const ending = this.sessionEnd?.(this.reportedExit) === true;
      this.logger[ending ? 'info' : 'error'](ending ? 'connector_reported_session_end' : 'connector_reported_failure', {
        connector: this.id,
        code: this.reportedExit.code,
        signal: this.reportedExit.signal,
        error,
      });
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  // Only preflight starts a worker. Any other request to a worker that is gone
  // fails here instead of starting one that never passed check.
  request(operation, payload = {}, timeoutMs = 30_000) {
    const message = requestMessage(operation, payload);
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(unavailable(this.id));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(message.id);
        reject(new Error(`connector ${this.id} ${operation} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(message.id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(message.id);
        reject(error);
      }
    });
  }

  async preflight() {
    this.spawn();
    const spec = await this.request('spec', {}, 10_000);
    this.manifest = connectorManifest(spec?.manifest);
    if (this.manifest.name !== this.type) throw new Error(`connector spec name mismatch: ${this.id}`);
    const checked = await this.request('check', {}, 30_000);
    this.checked = true;
    this.profile = checked?.profile || this.profile;
    this.owner = ownerIdentity(checked?.owner) ?? this.owner;
    this.self = selfIdentity(checked?.self) ?? this.self;
    return {
      profile: this.profile,
      version: checked?.version || this.manifest.version,
      manifest: this.manifest,
    };
  }

  async startSubscription(onEvent, onUnexpectedExit) {
    if (!this.checked) throw new Error(`connector ${this.id} has not passed preflight`);
    this.onEvent = onEvent;
    this.onUnexpectedExit = onUnexpectedExit;
    await this.request('start', {}, 10_000);
    this.started = true;
  }

  get subscriptionRunning() {
    return Boolean(this.started && this.child && this.child.exitCode === null);
  }

  get available() {
    return Boolean(this.child && this.checked && !this.stopping);
  }

  invoke(name, input, timeoutMs = this.config.sendTimeoutMs ?? 30_000) {
    if (!this.available) return Promise.reject(unavailable(this.id));
    const budget = this.manifest?.operation_timeouts_ms?.[name];
    if (Number.isInteger(budget)) {
      // The provider declares its minimum work budget. Leave time for its
      // subprocess cleanup and the response to cross the worker boundary.
      timeoutMs = Math.max(timeoutMs, this.config.sendTimeoutMs ?? 30_000, budget) + 2_000;
    }
    if (this.type === 'lark' && input.content?.card_images?.length) {
      // One CLI timeout per unique image, plus the send and optional thread
      // lookup. Core must not remove snapshots while this worker uses them.
      const count = new Set(input.content.card_images.map((image) => image.digest)).size;
      timeoutMs = (Math.min(count, 32) + 2) * timeoutMs + 1000;
    } else if (this.type === 'lark' && (input.content?.header_icon || input.header_icon)) {
      // A first header icon upload runs before the send.
      timeoutMs = 2 * timeoutMs + 1000;
    } else if (this.type === 'lark' && input.content?.type === 'file' && isLarkVideo(input.content.path)) {
      // Cover extraction runs before the CLI send.
      timeoutMs += LARK_VIDEO_PREP_MS + 1000;
    } else if (this.type === 'lark' && input.content?.type === 'file' && isLarkAudio(input.content.path)) {
      const convert = needsVoiceConversion(input.content.path);
      if (convert) {
        // Re-encoding to the Ogg Opus a voice message needs runs before the CLI send.
        timeoutMs += LARK_AUDIO_PREP_MS + 1000;
      }
      // Either choice can end in two CLI calls: the exact length uploads before
      // it sends, and the file fallback can still upload and attach after a
      // conversion that fails. One delivery does at most one of the two, so the
      // budget grows by one CLI timeout, not two.
      if (this.config.larkVoiceExactDuration || (convert && this.config.larkVoiceFileFallback)) {
        timeoutMs += (this.config.sendTimeoutMs ?? 30_000) + 1000;
      }
    }
    return this.request('action', { name, input }, timeoutMs);
  }

  // Kills the worker without reporting an exit, so a failed start or restart
  // attempt can begin again from a fresh process.
  discard() {
    const child = this.child;
    this.child = null;
    this.checked = false;
    this.started = false;
    this.onUnexpectedExit = null;
    if (!child) return;
    this.failPending(new Error(`connector ${this.id} worker was discarded`));
    terminateProcessTree(child, 'SIGKILL');
  }

  async pauseSubscription() {
    if (!this.started || !this.child) return;
    await this.request('pause', {}, 5_000);
    this.started = false;
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    try { await this.request('stop', {}, 5_000); } catch {}
    if (child.exitCode === null) {
      terminateProcessTree(child, 'SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
    terminateProcessTree(child, 'SIGKILL');
  }
}

// Supervises the Connector workers. Each one fails and recovers on its own: a
// worker that exits, or fails check or start, is restarted with backoff while
// the others keep running. Startup fails only if no Connector comes up.
export class ConnectorManager {
  constructor(config, registry, logger) {
    this.config = config;
    this.logger = logger;
    this.startedAt = Date.now();
    this.connectors = new Map(connectorInstances(config).map((instance) => [
      instance.id,
      new ConnectorProcess(instance, config, registry, logger.child({ connector: instance.id })),
    ]));
    for (const connector of this.connectors.values()) {
      connector.sessionEnd = (exit) => this.endedWithSession(exit);
    }
    this.profile = config.profile || null;
    this.restartDelaysMs = config.connectorRestartDelaysMs ?? RESTART_DELAYS_MS;
    this.stableAfterMs = config.connectorStableAfterMs ?? STABLE_AFTER_MS;
    this.sessionEndWindowMs = config.connectorSessionEndWindowMs ?? SESSION_END_WINDOW_MS;
    this.onEvent = null;
    this.onStatus = null;
    // Subscriptions were started and not yet paused: inbound may arrive.
    this.subscribed = false;
    this.closed = false;
  }

  connector(id) {
    const connector = this.connectors.get(id);
    if (!connector) throw new Error(`connector is not configured: ${id}`);
    return connector;
  }

  // A Connector that fails check is left for startSubscription to retry.
  async preflight() {
    const entries = await Promise.all([...this.connectors.values()].map(async (connector) => {
      try {
        return [connector.id, await connector.preflight()];
      } catch (error) {
        connector.discard();
        connector.lastError = safeError(error);
        return [connector.id, null];
      }
    }));
    const passed = entries.filter(([, info]) => info);
    if (passed.length === 0) throw new Error(this.failureSummary());
    const checked = Object.fromEntries(passed);
    this.profile = checked.lark?.profile || this.profile || checked.weixin?.profile;
    return {
      profile: this.profile,
      version: passed.map(([id, info]) => `${id}:${info.version}`).join(', '),
      connectors: Object.fromEntries(passed.map(([id, info]) => [id, info.manifest])),
      failed: Object.fromEntries(entries.filter(([, info]) => !info).map(([id]) => [id, this.connector(id).lastError])),
    };
  }

  // onStatus({ status: 'failed' | 'recovered', connector, ... }) reports each
  // Connector going down (with the retry delay) and coming back.
  async startSubscription(onEvent, onStatus) {
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.subscribed = true;
    await Promise.all([...this.connectors.values()].filter((connector) => connector.checked).map(async (connector) => {
      try { await this.subscribe(connector); } catch (error) {
        connector.discard();
        connector.lastError = safeError(error);
      }
    }));
    if (!this.anySubscriptionRunning) throw new Error(this.failureSummary());
    for (const connector of this.connectors.values()) {
      if (!connector.subscriptionRunning) this.fail(connector, connector.lastError);
    }
  }

  async subscribe(connector) {
    await connector.startSubscription(this.onEvent, (exit) => this.exited(connector, exit));
    connector.runningSince = Date.now();
    if (connector.failures > 0) {
      connector.stableTimer = setTimeout(() => this.recovered(connector), this.stableAfterMs);
      connector.stableTimer.unref?.();
    }
  }

  recovered(connector) {
    connector.stableTimer = null;
    if (this.closed || !connector.subscriptionRunning) return;
    const failures = connector.failures;
    connector.failures = 0;
    connector.lastError = null;
    this.onStatus?.({ status: 'recovered', connector: connector.id, failures });
  }

  exited(connector, exit) {
    if (connector.runningSince === null) return;
    clearTimeout(connector.stableTimer);
    connector.stableTimer = null;
    connector.runningSince = null;
    // Windows terminates a session's processes; that says nothing about the
    // Connector, and nothing can be restarted while the session logs off.
    if (this.endedWithSession(exit)) {
      this.sessionEnded(connector, exit);
      return;
    }
    this.fail(connector, exit.error, { code: exit.code, signal: exit.signal, stderr: exit.stderr });
  }

  // The session is ending: no Connector is down, so none is reported as failed
  // and none is restarted. Supervision stops; the Core stops with it, and the
  // supervisor starts both again at the next login.
  //
  // The uptime window is what keeps a restart loop out of this path: a Core the
  // supervisor just started cannot call the same exit a session end again, so a
  // broken environment stays an error the operator can see.
  endedWithSession(exit) {
    return sessionEndExit(exit) && Date.now() - this.startedAt >= this.sessionEndWindowMs;
  }

  sessionEnded(connector, exit) {
    if (this.closed) return;
    this.close();
    this.onStatus?.({
      status: 'session_end',
      connector: connector.id,
      code: exit?.code ?? null,
      signal: exit?.signal ?? null,
      reportedCode: exit?.reported?.code ?? null,
      reportedSignal: exit?.reported?.signal ?? null,
    });
  }

  fail(connector, error, exit = {}) {
    if (this.closed) return;
    // An exit during the session ending is not a failure wherever it is
    // noticed: the worker may be gone before its subscription counts as up.
    if (this.endedWithSession(exit) || this.endedWithSession(connector.lastExit)) {
      this.sessionEnded(connector, this.endedWithSession(exit) ? exit : connector.lastExit);
      return;
    }
    const retryInMs = this.restartDelaysMs[Math.min(connector.failures, this.restartDelaysMs.length - 1)];
    connector.failures += 1;
    connector.lastError = error || `connector ${connector.id} failed`;
    connector.retryAt = Date.now() + retryInMs;
    clearTimeout(connector.retryTimer);
    connector.retryTimer = setTimeout(() => void this.restart(connector), retryInMs);
    connector.retryTimer.unref?.();
    this.onStatus?.({ status: 'failed', connector: connector.id, error: connector.lastError,
      failures: connector.failures, retryInMs, code: exit.code ?? null, signal: exit.signal ?? null,
      ...(exit.stderr ? { stderr: exit.stderr } : {}) });
  }

  // A fresh worker through the whole check and start again. A Weixin login
  // renewed by the QR command is picked up here, without restarting the daemon.
  async restart(connector) {
    connector.retryTimer = null;
    connector.retryAt = null;
    if (this.closed) return;
    try {
      connector.discard();
      await connector.preflight();
      if (this.closed) throw new Error('connectors are stopping');
      await this.subscribe(connector);
    } catch (error) {
      const lastExit = connector.lastExit;
      connector.discard();
      // A session that ends between the retry and the new worker shows up here
      // too: the replacement cannot start, and that is still not a failure.
      if (this.endedWithSession(lastExit)) {
        this.sessionEnded(connector, lastExit);
        return;
      }
      this.fail(connector, safeError(error));
      return;
    }
    if (this.closed) await connector.pauseSubscription().catch(() => {});
  }

  failureSummary() {
    return [...this.connectors.values()]
      .map((connector) => `${connector.id}: ${connector.lastError ?? 'not started'}`).join('; ');
  }

  available(id) {
    return Boolean(this.connectors.get(id)?.available);
  }

  owner(id) {
    return this.connectors.get(id)?.owner ?? null;
  }

  // Whether an event's sender is the owner its Connector reported at check.
  isOwner(event) {
    const owner = this.owner(event?.connectorInstance ?? event?.source);
    return Boolean(owner && event.senderId && owner.id === event.senderId);
  }

  // The bot identity a Connector reported at check; without it the Core
  // cannot tell an @mention of the bot.
  self(id) {
    return this.connectors.get(id)?.self ?? null;
  }

  // Whom an event's @mentions call, against the bot identity its Connector
  // reported at check (see mentionTarget).
  mentionTarget(event) {
    return mentionTarget(event?.mentions, this.self(event?.connectorInstance ?? event?.source)?.id);
  }

  // Whether an event @mentions the owner its Connector reported at check.
  mentionsOwner(event) {
    const owner = this.owner(event?.connectorInstance ?? event?.source);
    return Boolean(owner && event.mentions?.some((mention) => mention?.id === owner.id));
  }

  get subscriptionRunning() {
    return this.connectors.size > 0
      && [...this.connectors.values()].every((connector) => connector.subscriptionRunning);
  }

  get anySubscriptionRunning() {
    return [...this.connectors.values()].some((connector) => connector.subscriptionRunning);
  }

  state(connector) {
    if (connector.subscriptionRunning) return 'running';
    if (this.closed) return 'stopped';
    return this.subscribed ? 'restarting' : 'starting';
  }

  snapshot() {
    return Object.fromEntries([...this.connectors.entries()].map(([id, connector]) => {
      const state = this.state(connector);
      return [id, {
        state,
        running: state === 'running',
        capabilities: connector.manifest?.capabilities ?? [],
        version: connector.manifest?.version ?? null,
        // Which bot account this Connector runs as, so the console can tell them apart.
        account: connector.self?.id ?? null,
        ...(state === 'restarting' ? {
          failures: connector.failures,
          error: connector.lastError,
          retryAt: connector.retryAt ? new Date(connector.retryAt).toISOString() : null,
        } : {}),
      }];
    }));
  }

  invoke(connector, action, input, timeoutMs) {
    return this.connector(connector).invoke(action, input, timeoutMs);
  }

  // Manifests come from each Connector's spec response during preflight.
  manifests() {
    return [...this.connectors.values()].filter((connector) => connector.manifest)
      .map((connector) => [connector.id, connector.manifest]);
  }

  listChatMembers(chatId) {
    if (!this.connectors.has('lark')) return Promise.resolve([]);
    return this.invoke('lark', 'chat.members.list', { chat_id: chatId }, 15_000);
  }

  getChatName(chatId) {
    if (!this.connectors.has('lark')) return Promise.resolve(null);
    return this.invoke('lark', 'chat.get', { chat_id: chatId }, 15_000);
  }

  updateCard(messageId, card, headerIcon = null) {
    return this.invoke('lark', 'card.update', { message_id: messageId, card, ...(headerIcon ? { header_icon: headerIcon } : {}) });
  }

  joinMeeting(input) { return this.invoke('lark', 'meeting.join', input); }
  leaveMeeting(meetingId) {
    return this.invoke('lark', 'meeting.leave', { meeting_id: meetingId });
  }
  listMeetingEvents(input) { return this.invoke('lark', 'meeting.events.list', input); }

  // No restart is scheduled or completed once shutdown begins.
  close() {
    this.closed = true;
    this.subscribed = false;
    for (const connector of this.connectors.values()) {
      clearTimeout(connector.retryTimer);
      clearTimeout(connector.stableTimer);
      connector.retryTimer = null;
      connector.stableTimer = null;
      connector.retryAt = null;
    }
  }

  async pauseSubscriptions() {
    this.close();
    const results = await Promise.allSettled(
      [...this.connectors.values()].map((connector) => connector.pauseSubscription()),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async stop() {
    this.close();
    await Promise.allSettled([...this.connectors.values()].map((connector) => connector.stop()));
  }
}
