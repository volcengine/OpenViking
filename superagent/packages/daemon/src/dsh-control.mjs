// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one client that changes DSH model settings without a running daemon.
//
// Configuration lives in DSH's own `llm-pi-ai` settings document, so only the
// DSH settings service may write it. This starts a short-lived DSH against the
// instance's own home, talks to it over the v2 bridge, and shuts it down. The
// patch names neither MCP clients nor providers, which would make
// `settings.mutate` answer "overridden by a patch"; `initialize` is not sent,
// because a configuration command must not depend on a provider round trip.

import path from 'node:path';
import { writeFileAtomic } from './atomic-write.mjs';
import { DshBridgeFramer } from './dsh-bridge/framer.mjs';
import { spawn, spawnDetached } from './platform/index.mjs';
import { terminateProcessTree } from './process-utils.mjs';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_PATH,
  bridgeHelloSupports, buildDshPatch, dshCommand, prepareDshEnvironment,
  retryDshNotReady, sanitizeDshEnv,
} from './dsh-runtime.mjs';

// Kept beside the daemon's run patch, never on top of it.
export const CONTROL_PATCH_FILE = 'control-patch.yml';

// The hello bound is generous; the per-request bounds are not, because a stuck
// process is killed rather than waited on.
export const CONTROL_HELLO_TIMEOUT_MS = 60_000;
export const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
// `llm/models` asks every route, each with its own 10s bound in the bridge.
export const CONTROL_MODELS_TIMEOUT_MS = 90_000;
export const CONTROL_SHUTDOWN_TIMEOUT_MS = 5_000;

// stdout must stay protocol-only; the tail is enough to explain a crash.
const STDERR_TAIL = 8_000;
const EXIT_GRACE_MS = 2_000;

export class DshControlError extends Error {
  /** @param message - safe to show a user; `detail` carries code/data/stderr. */
  constructor(message, { code = null, data = undefined, stderr = '' } = {}) {
    super(message);
    this.name = 'DshControlError';
    if (code !== null) this.code = code;
    // A stable string taxonomy (SETTINGS_CONFLICT and friends) travels here.
    if (data !== undefined) this.data = data;
    this.stderr = stderr;
  }
}

// The path this client's own patch is written to.
export function controlPatchPath(dataDir) {
  return path.join(dataDir, 'dsh', 'run', CONTROL_PATCH_FILE);
}

// Write the private patch the control process starts with; JSON is YAML.
export function writeControlPatch({ dataDir, policy = '', bridgePath = DSH_BRIDGE_PATH, dshHomeMode = 'isolated', homeDir }) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir is required to write the DSH control patch');
  const { run } = prepareDshEnvironment(dataDir, { dshHomeMode, homeDir });
  const patch = buildDshPatch({ policy, bridgePath, mcp: null });
  const patchPath = path.join(run, CONTROL_PATCH_FILE);
  writeFileAtomic(patchPath, `${JSON.stringify(patch, null, 2)}\n`);
  return patchPath;
}

// A live DSH process used only for configuration reads and writes. Every call
// retries the bridge's NOT_READY window; a request past its bound kills the tree.
export class DshControlClient {
  /** @param child - the spawned DSH; `timeouts` bounds each phase. */
  constructor(child, {
    helloTimeoutMs = CONTROL_HELLO_TIMEOUT_MS,
    requestTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    modelsTimeoutMs = CONTROL_MODELS_TIMEOUT_MS,
    shutdownTimeoutMs = CONTROL_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    this.child = child;
    this.timeouts = { helloTimeoutMs, requestTimeoutMs, modelsTimeoutMs, shutdownTimeoutMs };
    this.pending = new Map();
    this.nextId = 0;
    this.stderr = '';
    this.exited = null;
    this.closed = false;
    this.closePromise = null;
    this.failure = null;

    this.framer = new DshBridgeFramer({
      onFrame: ({ text }) => this._handleFrame(text),
      onOversized: (prefix) => {
        this.stderr = `${this.stderr}\n[control] dropped an oversized reply frame: ${prefix}`.slice(-STDERR_TAIL);
      },
    });
    child.stdout.on('data', (chunk) => this.framer.push(chunk));
    child.stdout.once('end', () => this.framer.end());
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-STDERR_TAIL);
    });
    child.stdin.on('error', (error) => {
      this._fail(new DshControlError(`the DSH control process stopped reading requests: ${error.message}`, {
        stderr: this.stderr,
      }));
    });
    // A spawn failure emits `error` then `close`; a running process emits `exit`.
    // Both end this client, so `close()` never waits on one that cannot answer.
    const endOfProcess = (detail) => {
      if (this.exited) return;
      this.exited = { code: null, signal: null };
      this.framer.end();
      this._fail(new DshControlError(`the DSH control process ${detail} before answering`, { stderr: this.stderr }));
    };
    child.once('exit', (code, signal) => endOfProcess(`exited (${signal ? `signal ${signal}` : `code ${code}`})`));
    child.once('close', () => endOfProcess('closed'));
    child.once('error', (error) => {
      if (this.exited) return;
      this.exited = { code: null, signal: null };
      this.framer.end();
      this._fail(new DshControlError(`cannot run the DSH command: ${error.message}`, { stderr: this.stderr }));
    });
  }

  // Start a control process on one instance's DSH home, bridge verified.
  static async open({
    // Platform spawn, like the DSH session runtime: npm installs `dsh` as a
    // .cmd shim on Windows, and a raw child_process.spawn of that shim throws
    // EINVAL (CreateProcess cannot run a batch file).
    dataDir, bin = 'dsh', env = process.env, spawnImpl = spawn, policy = '',
    dshHomeMode = 'isolated', homeDir,
    bridgePath = DSH_BRIDGE_PATH,
    helloTimeoutMs = CONTROL_HELLO_TIMEOUT_MS,
    requestTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    modelsTimeoutMs = CONTROL_MODELS_TIMEOUT_MS,
    shutdownTimeoutMs = CONTROL_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
      throw new DshControlError('the instance data directory must be an absolute path');
    }
    const patchPath = writeControlPatch({ dataDir, policy, bridgePath, dshHomeMode, homeDir });
    const command = dshCommand({ bin, patchPath });
    let child;
    try {
      child = spawnImpl(command.command, command.args, {
        cwd: dataDir,
        // No provider credentials: the document names its own references.
        env: sanitizeDshEnv(env, { dataDir, dshHomeMode, homeDir }),
        shell: false,
        detached: spawnDetached,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new DshControlError(`cannot run the DSH command: ${error.message}`);
    }
    const client = new DshControlClient(child, {
      helloTimeoutMs, requestTimeoutMs, modelsTimeoutMs, shutdownTimeoutMs,
    });
    try {
      await client.hello();
    } catch (error) {
      await client.close();
      throw error;
    }
    return client;
  }

  // Verify the process runs the bridge surface this release edits through.
  async hello() {
    const hello = await this._bridge('superagent/hello', {}, { timeoutMs: this.timeouts.helloTimeoutMs });
    if (!bridgeHelloSupports(hello, DSH_BRIDGE_CLI_METHODS)) {
      throw new DshControlError(
        `this DSH does not expose the superagent bridge v2 configuration methods (${DSH_BRIDGE_CLI_METHODS.join(', ')}); `
        + 'upgrade DSH or check that the bridge module loads',
        { stderr: this.stderr },
      );
    }
    return hello;
  }

  // Read the `llm-pi-ai` settings document as the bridge sees it.
  async describeSettings() {
    return this._bridge('superagent/settings/describe', { ns: 'llm-pi-ai' });
  }

  // Apply path operations to the `llm-pi-ai` document.
  async mutateSettings(ops, expectedRevision) {
    if (!Array.isArray(ops) || ops.length === 0) throw new DshControlError('no settings operations were generated');
    return this._bridge('superagent/settings/mutate', {
      ns: 'llm-pi-ai',
      ops,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
  }

  // Store one credential literal under its reference; the value is never echoed.
  async setCredential(ref, value) {
    return this._bridge('superagent/credentials/set', { ref, value });
  }

  // Remove one credential reference; idempotent in the bridge.
  async unsetCredential(ref) {
    return this._bridge('superagent/credentials/unset', { ref });
  }

  // Ask the process for its current provider and model catalogue.
  async listModels() {
    return this._bridge('superagent/llm/models', {}, { timeoutMs: this.timeouts.modelsTimeoutMs });
  }

  // Shut the process down and make sure its tree is gone. Idempotent.
  async close({ timeoutMs = this.timeouts.shutdownTimeoutMs } = {}) {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this._shutdown(timeoutMs);
    return this.closePromise;
  }

  async _shutdown(timeoutMs) {
    if (!this.exited) {
      try {
        // Sent before `closed` is set; the tree kill covers a process that ignores it.
        await this._send('shutdown', {}, timeoutMs);
      } catch {
        // A process that cannot answer falls through to the tree kill.
      }
      if (!await this._waitExit(timeoutMs + EXIT_GRACE_MS)) {
        terminateProcessTree(this.child, 'SIGTERM');
        if (!await this._waitExit(EXIT_GRACE_MS)) {
          terminateProcessTree(this.child, 'SIGKILL');
          await this._waitExit(EXIT_GRACE_MS);
        }
      }
    }
    // The group may outlive its leader, so signal it even after the exit.
    terminateProcessTree(this.child, 'SIGTERM');
    try { this.child.stdin.end(); } catch {}
    this.closed = true;
    const error = new DshControlError('the DSH control process was closed');
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  _bridge(method, params, options = {}) {
    return retryDshNotReady(() => this._send(method, params, options.timeoutMs ?? this.timeouts.requestTimeoutMs));
  }

  _send(method, params = {}, timeoutMs = this.timeouts.requestTimeoutMs) {
    if (this.closed) return Promise.reject(new DshControlError('the DSH control process was closed'));
    if (this.failure) return Promise.reject(this.failure);
    if (this.exited) {
      return Promise.reject(new DshControlError(
        `the DSH control process exited before ${method} was sent`, { stderr: this.stderr },
      ));
    }
    const id = `superagent-control-${this.nextId += 1}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DshControlError(`DSH did not answer ${method} within ${timeoutMs}ms`, { stderr: this.stderr }));
        // A process that cannot answer must not keep running.
        terminateProcessTree(this.child, 'SIGKILL');
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new DshControlError(`cannot send ${method} to DSH: ${error.message}`, { stderr: this.stderr }));
      }
    });
  }

  _handleFrame(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || message.id === undefined) return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new DshControlError(
        `${entry.method}: ${message.error.message ?? 'the bridge refused the request'}`,
        {
          code: Number.isSafeInteger(message.error.code) ? message.error.code : null,
          data: message.error.data,
          stderr: this.stderr,
        },
      ));
      return;
    }
    entry.resolve(message.result);
  }

  _waitExit(ms) {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.removeListener('exit', onExit);
        resolve(false);
      }, ms);
      timer.unref?.();
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.child.once('exit', onExit);
    });
  }

  // One failure settles every pending call: a stopped process answers nothing.
  _fail(error) {
    this.failure ??= error;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

// Open a control process, run one callback against it, and always shut it down.
export async function withDshControl(options, run) {
  const client = await DshControlClient.open(options);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}
