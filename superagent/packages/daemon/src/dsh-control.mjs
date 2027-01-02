// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one client that changes DSH model settings without a running daemon.
//
// Configuration lives in DSH's own `llm-pi-ai` settings document, so only the
// DSH settings service may write it. This module starts a short-lived DSH host
// against the instance's own `DSH_HOME`, the same plugin and profile the daemon
// runs (dsh-host/manager.mjs), talks to it over the private pipe, and shuts it
// down again. It never asks the host to listen, so no session can open on it.
//
// A running daemon's host is not used for this: settings and credentials are
// the pipe's alone, and a change made through a live host would reach its
// running sessions mid-turn. The daemon sees the document change and moves its
// sessions to a new host when they are idle.

import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn, spawnDetached } from './platform/index.mjs';
import { terminateProcessTree } from './process-utils.mjs';
import { DSH_MAX_FRAME_BYTES } from './dsh-host/manager.mjs';
import { DSH_CONTROL_METHODS, DSH_HOST_PROTOCOL_VERSION, dshCommand, dshHostSupports, retryDshNotReady, sanitizeDshEnv } from './dsh-runtime.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';

// A source-tree DSH starts through tsx and takes seconds; the packaged one is
// faster. The hello bound is generous on purpose, the per-request bounds are
// not: a stuck process is killed rather than waited on.
export const CONTROL_HELLO_TIMEOUT_MS = 60_000;
export const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
export const CONTROL_SHUTDOWN_TIMEOUT_MS = 5_000;
// `superagent/llm/models` interrogates every route, each with its own 10s bound in
// the host, so the answer may legitimately take a multiple of that.
export const CONTROL_MODELS_TIMEOUT_MS = 90_000;

// stdout must stay protocol-only; the tail is enough to explain a crash.
const STDERR_TAIL = 8_000;
const EXIT_GRACE_MS = 2_000;

export class DshControlError extends Error {
  /**
   * @param {string} message - what went wrong, safe to show a user.
   * @param {object} [detail] - numeric `code` and structured `data` from a
   *   host error frame, plus the stderr tail.
   */
  constructor(message, { code = null, data = undefined, stderr = '' } = {}) {
    super(message);
    this.name = 'DshControlError';
    if (code !== null) this.code = code;
    // The host carries a stable string taxonomy here (SETTINGS_CONFLICT and
    // friends); the numeric JSON-RPC code alone cannot express it.
    if (data !== undefined) this.data = data;
    this.stderr = stderr;
  }
}

/**
 * A live DSH process used only for configuration reads and writes.
 *
 * Every call is retried through `retryDshNotReady`; any other failure is
 * reported once. A request that exceeds its bound kills the process tree, so a
 * wedged DSH can never outlive the command.
 */
export class DshControlClient {
  /**
   * @param {import('node:child_process').ChildProcess} child - the spawned DSH.
   * @param {object} [timeouts] - per-request bounds in milliseconds.
   */
  constructor(child, {
    helloTimeoutMs = CONTROL_HELLO_TIMEOUT_MS,
    requestTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    modelsTimeoutMs = CONTROL_MODELS_TIMEOUT_MS,
    shutdownTimeoutMs = CONTROL_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    this.child = child;
    this.timeouts = { helloTimeoutMs, requestTimeoutMs, modelsTimeoutMs, shutdownTimeoutMs };
    this.stderr = '';
    this.exited = null;
    this.closed = false;
    this.closePromise = null;
    this.failure = null;

    // A reply past the bound cannot be matched to its request any more, and
    // what follows it may be a later part of it: this process is of no use.
    this.peer = new JsonRpcPeer({
      label: 'dsh-control', idPrefix: 'superagent-control', maxFrameBytes: DSH_MAX_FRAME_BYTES,
      write: (text) => child.stdin.write(text),
      onOverflow: () => {
        this._fail(new DshControlError('the DSH control process sent an oversized reply', { stderr: this.stderr }));
        terminateProcessTree(child, 'SIGKILL');
      },
    });
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk) => this.peer.read(decoder.write(chunk)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-STDERR_TAIL);
    });
    child.stdin.on('error', (error) => {
      this._fail(new DshControlError(`the DSH control process stopped reading requests: ${error.message}`, {
        stderr: this.stderr,
      }));
    });
    // A spawn failure emits `error` then `close`, never `exit`; a process that
    // ran emits `exit`. Both end this client, so `close()` never waits on a
    // process that cannot answer.
    const endOfProcess = (detail) => {
      if (this.exited) return;
      this.exited = { code: null, signal: null };
      this._fail(new DshControlError(`the DSH control process ${detail} before answering`, { stderr: this.stderr }));
    };
    child.once('exit', (code, signal) => endOfProcess(`exited (${signal ? `signal ${signal}` : `code ${code}`})`));
    child.once('close', () => endOfProcess('closed'));
    child.once('error', (error) => {
      if (this.exited) return;
      this.exited = { code: null, signal: null };
      this._fail(new DshControlError(`cannot run the DSH command: ${error.message}`, { stderr: this.stderr }));
    });
  }

  /**
   * Start a control process on one instance's DSH home.
   * @param {object} options
   * @param {string} options.dataDir - absolute instance data directory.
   * @param {string} [options.bin] - the dsh executable.
   * @param {object} [options.env] - environment to sanitize and pass on.
   * @param {Function} [options.spawnImpl] - injectable spawn for tests.
   * @param {number} [options.helloTimeoutMs] - startup bound.
   * @returns {Promise<DshControlClient>} a client whose protocol is verified.
   */
  static async open({
    // Platform spawn, like the DSH session runtime: npm installs `dsh` as a
    // .cmd shim on Windows, and a raw child_process.spawn of that shim throws
    // EINVAL (CreateProcess cannot run a batch file).
    dataDir, bin = 'dsh', env = process.env, spawnImpl = spawn,
    dshHomeMode = 'isolated', homeDir,
    helloTimeoutMs = CONTROL_HELLO_TIMEOUT_MS,
    requestTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    modelsTimeoutMs = CONTROL_MODELS_TIMEOUT_MS,
    shutdownTimeoutMs = CONTROL_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
      throw new DshControlError('the instance data directory must be an absolute path');
    }
    const command = dshCommand({ bin });
    let child;
    try {
      child = spawnImpl(command.command, command.args, {
        cwd: dataDir,
        // No provider credentials are injected: the document being edited
        // names its own credential references and DSH resolves them from its
        // own credentials file.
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

  /**
   * Verify the process runs the host plugin this release edits through.
   * @returns {Promise<object>} the `superagent/hello` result.
   */
  async hello() {
    const hello = await this._request('superagent/hello', {}, { timeoutMs: this.timeouts.helloTimeoutMs });
    if (!dshHostSupports(hello, DSH_CONTROL_METHODS)) {
      throw new DshControlError(
        `this DSH does not expose the superagent host v${DSH_HOST_PROTOCOL_VERSION} configuration methods (${DSH_CONTROL_METHODS.join(', ')}); `
        + 'upgrade DSH or check that the host plugin loads',
        { stderr: this.stderr },
      );
    }
    return hello;
  }

  /**
   * Read the `llm-pi-ai` settings document as DSH sees it.
   * @returns {Promise<{ns: string, descriptor: object|null}>} namespace and view.
   */
  async describeSettings() {
    return this._request('superagent/settings/describe', { ns: 'llm-pi-ai' });
  }

  /**
   * Apply path operations to the `llm-pi-ai` document.
   * @param {Array<object>} ops - `{op:'set'|'unset', path, value}` operations.
   * @param {number} [expectedRevision] - fence against a concurrent writer.
   */
  async mutateSettings(ops, expectedRevision) {
    if (!Array.isArray(ops) || ops.length === 0) throw new DshControlError('no settings operations were generated');
    return this._request('superagent/settings/mutate', {
      ns: 'llm-pi-ai',
      ops,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
  }

  /**
   * Store one credential literal under its reference.
   * @param {string} ref - credential reference name.
   * @param {string} value - the literal; never echoed.
   */
  async setCredential(ref, value) {
    return this._request('superagent/credentials/set', { ref, value });
  }

  /**
   * Remove one credential reference. Idempotent.
   * @param {string} ref - credential reference name.
   */
  async unsetCredential(ref) {
    return this._request('superagent/credentials/unset', { ref });
  }

  /**
   * Ask the process for its current provider and model catalogue.
   * @returns {Promise<{providers: Array<object>}>} the catalogue.
   */
  async listModels() {
    return this._request('superagent/llm/models', {}, { timeoutMs: this.timeouts.modelsTimeoutMs });
  }

  /**
   * Shut the process down and make sure its process tree is gone. Idempotent.
   * @param {number} [timeoutMs] - how long to wait for a graceful exit.
   */
  async close({ timeoutMs = this.timeouts.shutdownTimeoutMs } = {}) {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this._shutdown(timeoutMs);
    return this.closePromise;
  }

  async _shutdown(timeoutMs) {
    if (!this.exited) {
      try {
        // Sent before `closed` is set: the graceful exit is the fast path, and
        // the tree kill below is what covers a process that ignores it.
        await this._send('shutdown', {}, timeoutMs);
      } catch {
        // A process that cannot answer is handled by the tree kill below.
      }
      if (!await this._waitExit(timeoutMs + EXIT_GRACE_MS)) {
        terminateProcessTree(this.child, 'SIGTERM');
        if (!await this._waitExit(EXIT_GRACE_MS)) {
          terminateProcessTree(this.child, 'SIGKILL');
          await this._waitExit(EXIT_GRACE_MS);
        }
      }
    }
    // The process group may outlive its leader (children), so signal it even
    // after the leader exited: that is what terminateProcessTree guarantees.
    terminateProcessTree(this.child, 'SIGTERM');
    try { this.child.stdin.end(); } catch {}
    this.closed = true;
    this.peer.close(new DshControlError('the DSH control process was closed'));
  }

  _request(method, params, options = {}) {
    return retryDshNotReady(() => this._send(method, params, options.timeoutMs ?? this.timeouts.requestTimeoutMs));
  }

  async _send(method, params = {}, timeoutMs = this.timeouts.requestTimeoutMs) {
    if (this.closed) throw new DshControlError('the DSH control process was closed');
    if (this.failure) throw this.failure;
    let timer;
    const expired = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new DshControlError(`DSH did not answer ${method} within ${timeoutMs}ms`, { stderr: this.stderr }));
        // A process that cannot answer the CLI must not keep running: the
        // caller gets its error and the instance is left unchanged.
        terminateProcessTree(this.child, 'SIGKILL');
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.peer.request(method, params, Infinity), expired]);
    } catch (error) {
      if (error instanceof DshControlError) throw error;
      throw new DshControlError(`${method}: ${error.message}`, {
        code: Number.isSafeInteger(error.code) ? error.code : null, data: error.data, stderr: this.stderr,
      });
    } finally {
      clearTimeout(timer);
    }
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
    this.peer.close(this.failure);
  }
}

/**
 * Open a control process, run one callback against it, and always shut it down.
 * @param {object} options - {@link DshControlClient.open} arguments.
 * @param {(client: DshControlClient) => Promise<any>} run - the work.
 * @returns {Promise<any>} what `run` returned.
 */
export async function withDshControl(options, run) {
  const client = await DshControlClient.open(options);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}
