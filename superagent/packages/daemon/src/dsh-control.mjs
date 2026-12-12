// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one client that changes DSH model settings without a running daemon: a
// short-lived DSH on the instance's own home over the bridge. The patch
// names neither MCP clients nor providers (that would make `settings.mutate`
// answer "overridden by a patch"), and `initialize` is never sent.

import path from 'node:path';
import { DshSessionClient } from './dsh-client.mjs';
import { DSH_ERROR_CODES, dshErrorCode, dshExitCode } from './dsh-contract.mjs';
import { spawn } from './platform/index.mjs';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_PATH,
  dshCommand, sanitizeDshEnv, writeDshPatch,
} from './dsh-runtime.mjs';
import { DshSettingsFailure, DshSettingsSession, dshSettingsRequest } from './dsh-settings.mjs';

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
// Which bound an operation takes; every other one is a plain request.
const OPERATION_TIMEOUT = Object.freeze({ hello: 'helloTimeoutMs', models: 'modelsTimeoutMs' });

/** A failed settings operation, with the bridge's numeric code and data taxonomy. */
export class DshControlError extends DshSettingsFailure {}

// The path this client's own patch is written to.
export function controlPatchPath(dataDir) {
  return path.join(dataDir, 'dsh', 'run', CONTROL_PATCH_FILE);
}

// Write the private patch the control process starts with; JSON is YAML.
export function writeControlPatch({ dataDir, policy = '', bridgePath = DSH_BRIDGE_PATH, dshHomeMode = 'isolated', homeDir }) {
  return writeDshPatch({ dataDir, policy, bridgePath, mcp: null, dshHomeMode, homeDir, fileName: CONTROL_PATCH_FILE });
}

// The daemon's own session client with `initialize` off, so process, framing,
// retries and teardown have one implementation.
export class DshControlClient extends DshSettingsSession {
  constructor(client, {
    helloTimeoutMs = CONTROL_HELLO_TIMEOUT_MS,
    requestTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    modelsTimeoutMs = CONTROL_MODELS_TIMEOUT_MS,
    shutdownTimeoutMs = CONTROL_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    super();
    this.client = client;
    this.timeouts = { helloTimeoutMs, requestTimeoutMs, modelsTimeoutMs, shutdownTimeoutMs };
    this.stderr = '';
    this.closePromise = null;
  }

  /** True once the process is gone (its own exit, or close()). */
  get exited() { return this.client.stateName === 'stopped'; }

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
    const client = new DshSessionClient({
      launch: {
        bin: command.command, args: command.args, cwd: dataDir,
        // No provider credentials: the document names its own references.
        env: sanitizeDshEnv(env, { dataDir, dshHomeMode, homeDir }),
      },
      initialize: false,
      helloMethods: DSH_BRIDGE_CLI_METHODS,
      helloMismatch: `this DSH does not expose the superagent bridge configuration methods (${DSH_BRIDGE_CLI_METHODS.join(', ')}); `
        + 'upgrade DSH or check that the bridge module loads',
      spawnChild: spawnImpl,
      killOnTimeout: true,
      timeouts: { startTimeoutMs: helloTimeoutMs, controlTimeoutMs: requestTimeoutMs, recycleGraceMs: shutdownTimeoutMs },
    });
    const control = new DshControlClient(client, {
      helloTimeoutMs, requestTimeoutMs, modelsTimeoutMs, shutdownTimeoutMs,
    });
    client.onSpawn = child => control._tail(child);
    try {
      await client.start();
    } catch (error) {
      await client.stop().catch(() => {});
      throw control._startError(error);
    }
    return control;
  }

  // Verify the process runs the bridge surface this release edits through.
  async hello() {
    return this.client.serverInfo;
  }

  // Shut the process down and make sure its tree is gone. Idempotent.
  async close({ timeoutMs = this.timeouts.shutdownTimeoutMs } = {}) {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.client.stop({ graceMs: timeoutMs });
    return this.closePromise;
  }

  _tail(child) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-STDERR_TAIL);
    });
  }

  _settings(name, args) {
    return this._bridge(name, args);
  }

  _settingsError(message) {
    return new DshControlError(message);
  }

  _bridge(name, args) {
    const { method, params } = dshSettingsRequest(name, args);
    const timeoutMs = this.timeouts[OPERATION_TIMEOUT[name] ?? 'requestTimeoutMs'];
    return this.client.request(method, params, timeoutMs)
      .catch((error) => { throw this._refusal(error, method, timeoutMs); });
  }

  // A start failure: a spawn error, a timed-out handshake, or a bridge refusal.
  _startError(error) {
    if (/ENOENT|EINVAL/.test(String(error?.message ?? ''))) {
      return new DshControlError(`cannot run the DSH command: ${error.message}`, { stderr: this.stderr });
    }
    return this._refusal(error, error?.method, error?.timeoutMs);
  }

  // A refusal keeps the bridge's numeric code and `data` taxonomy, under the
  // method that produced it; anything else stays a plain control failure.
  _refusal(error, method, timeoutMs) {
    if (error instanceof DshControlError) return error;
    if (error?.rpcTimeout) {
      return new DshControlError(`DSH did not answer ${method} within ${timeoutMs}ms`, { stderr: this.stderr });
    }
    const code = dshErrorCode(error);
    const exitCode = code === DSH_ERROR_CODES.connectionLost ? dshExitCode(error) : null;
    if (exitCode !== null) {
      return new DshControlError(`the DSH control process exited (code ${exitCode}) before answering`, { stderr: this.stderr });
    }
    if (code === DSH_ERROR_CODES.connectionLost) return new DshControlError(error.message, { stderr: this.stderr });
    if (code === DSH_ERROR_CODES.clientNotRunning) return new DshControlError('the DSH control process was closed', { stderr: this.stderr });
    const numeric = Number.isSafeInteger(error?.code) ? error.code : null;
    const denied = numeric !== null || error?.data !== undefined;
    return new DshControlError(
      denied ? `${method}: ${error?.message ?? 'the bridge refused the request'}` : String(error?.message ?? error),
      { code: numeric, ...(error?.data === undefined ? {} : { data: error.data }), stderr: this.stderr },
    );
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
