// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Qoder runtime helpers: CLI resolution, authentication and the model
// catalogue translation. The runtime itself is runtime/drivers/qoder.mjs; this
// file keeps what can be decided before a session exists (setup probes,
// availability, configuration) away from the transport.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

import { findExecutable, spawn as spawnProcess, spawnDetached, terminateProcessTree } from './platform/index.mjs';
import { turnFailure as runtimeFailure } from './runtime-input.mjs';
import { isOpenViking } from './ov-isolation.mjs';

const execFile = promisify(execFileCallback);

export const QODER_RUNTIME_ID = 'qoder';
// Daemon protocol and client version shared by the live driver and one-shot
// model discovery (measured on qoderclicn 1.1.104 / 1.1.112).
export const QODER_DAEMON_PROTOCOL_VERSION = 2;
export const QODER_SDK_CLIENT_VERSION = '1.0.61';

// Explicit opt-in only; never discover or rewrite the owner's config files.
export function qoderAdditionalMcpServers(config = {}) {
  if (!config.qoderMcpConfig) return {};
  const data = JSON.parse(fs.readFileSync(config.qoderMcpConfig, 'utf8'));
  if (!data?.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) {
    throw new Error('Qoder MCP config must contain an mcpServers object');
  }
  return Object.fromEntries(Object.entries(data.mcpServers).filter(([name, server]) =>
    name !== 'personal_agent' && !isOpenViking(name) && !isOpenViking(JSON.stringify(server))));
}

// 1.1.104 is the version this integration was verified against. A newer CLI
// still has to pass the daemon's own initialize handshake.
export const QODER_MINIMUM_CLI = Object.freeze({ major: 1, minor: 0, patch: 0 });

export function qoderSite(config = {}) {
  return config.qoderSite === 'global' ? 'global' : 'cn';
}

export function qoderDefaultCli(config = {}) {
  return qoderSite(config) === 'global' ? 'qodercli' : 'qoderclicn';
}

export function qoderConfigDirEnv(config = {}) {
  return qoderSite(config) === 'global' ? 'QODER_CONFIG_DIR' : 'QODERCN_CONFIG_DIR';
}

export function qoderTokenEnvVars(config = {}) {
  return qoderSite(config) === 'global'
    ? ['QODER_PERSONAL_ACCESS_TOKEN', 'QODERCN_PERSONAL_ACCESS_TOKEN']
    : ['QODERCN_PERSONAL_ACCESS_TOKEN', 'QODER_PERSONAL_ACCESS_TOKEN'];
}

export function qoderDefaultConfigDir(config = {}, env = process.env) {
  const home = env.HOME || os.homedir();
  return path.join(home, qoderSite(config) === 'global' ? '.qoder' : '.qoder-cn');
}

export function parseQoderVersion(output) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? ''));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: match[0],
  };
}

export function assertSupportedQoderVersion(output) {
  const version = parseQoderVersion(output);
  if (!version) throw new Error('qodercli --version returned an unrecognised version');
  const minimum = `${QODER_MINIMUM_CLI.major}.${QODER_MINIMUM_CLI.minor}.${QODER_MINIMUM_CLI.patch}`;
  const numeric = version.major * 1_000_000 + version.minor * 1_000 + version.patch;
  const floor = QODER_MINIMUM_CLI.major * 1_000_000
    + QODER_MINIMUM_CLI.minor * 1_000 + QODER_MINIMUM_CLI.patch;
  if (numeric < floor) {
    throw new Error(`qodercli ${version.raw} is too old; update to ${minimum} or newer`);
  }
  return version;
}

export async function probeQoderVersion(bin, env = process.env) {
  try {
    const { stdout, stderr } = await execFile(bin, ['--version'], {
      env,
      timeout: 15_000,
      windowsHide: true,
    });
    const raw = String(stdout || stderr || '').trim();
    return { ok: true, raw, version: parseQoderVersion(raw) };
  } catch (error) {
    return { ok: false, raw: '', version: null, error };
  }
}

// Explicit overrides are authoritative. Otherwise resolve only the selected
// site's CLI: CN and Global use different credentials and config homes.
export function qoderCliBin(config = {}, env = process.env, lookups = {}) {
  const find = lookups.findExecutable ?? findExecutable;
  const exists = lookups.exists ?? ((file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  });
  const candidate = String(config.qoderBin ?? '').trim()
    || String(env.QODERCLI_PATH ?? '').trim()
    || qoderDefaultCli(config);
  if (path.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\')) {
    return exists(candidate) ? candidate : '';
  }
  return find(candidate, env) || '';
}

export function qoderToken(config = {}, env = process.env) {
  for (const name of qoderTokenEnvVars(config)) {
    const value = String(env[name] ?? '').trim();
    if (value) return value;
  }
  return String(config.qoderAccessToken ?? '').trim();
}

// What the daemon's initialize request carries: a personal access token when
// one is configured, otherwise the signed-in CLI session a workstation install
// already has.
export function qoderAuthPayload(config = {}, env = process.env) {
  const token = qoderToken(config, env);
  return token ? { type: 'accessToken', accessToken: token } : { type: 'qodercli' };
}

export function qoderAuthConfigured(config = {}, env = process.env) {
  if (qoderToken(config, env)) return true;
  const directory = String(config.qoderConfigDir ?? '').trim()
    || env[qoderConfigDirEnv(config)]
    || qoderDefaultConfigDir(config, env);
  try {
    return fs.existsSync(path.join(directory, '.auth'));
  } catch {
    return false;
  }
}

// Only an explicit, non-empty configuration dir is forwarded. Otherwise the
// CLI sees the inherited environment and the user's normal config home.
export function qoderLaunchEnv(config = {}, env = process.env) {
  const overrides = {};
  const configured = String(config.qoderConfigDir ?? '').trim();
  if (configured) overrides[qoderConfigDirEnv(config)] = configured;
  const home = String(config.qoderHome ?? '').trim();
  if (home) overrides.HOME = home;
  return overrides;
}

// ModelInfo -> the catalogue shape the coordinator reads. Qoder reports the
// value the CLI accepts, a display name, and per-model thinking levels.
export function qoderModelEntries(models, currentModel = '') {
  return (Array.isArray(models) ? models : []).map((model) => {
    const id = String(model?.value ?? model?.id ?? model?.key ?? '');
    if (!id) return null;
    const displayName = model?.displayName ?? model?.display_name ?? undefined;
    const thinking = model?.thinking_config?.enabled?.efforts
      ?? model?.thinkingConfig?.enabled?.efforts
      ?? {};
    return {
      id,
      ...(displayName ? { displayName } : {}),
      resolvedModel: model?.serverModel?.key ?? undefined,
      efforts: Object.keys(thinking ?? {}),
      isDefault: Boolean(model?.isDefault ?? model?.is_default ?? (currentModel && id === currentModel)),
    };
  }).filter(Boolean);
}

// Discover Qoder's account model catalogue without starting a router session
// or persisting a transcript. `daemon.get_models` answers immediately on
// builds that populate it at daemon init; otherwise an ephemeral session
// (`--no-session-persistence`) triggers `available_models_update` / session
// `initialize` and is closed before exit.
export async function discoverQoderModels(config = {}, {
  env = process.env,
  timeoutMs = 15_000,
  spawnImpl = spawnProcess,
} = {}) {
  const bin = qoderCliBin(config, env) || String(config.qoderBin ?? '').trim();
  if (!bin) return [];
  const childEnv = {
    ...env,
    ...qoderLaunchEnv(config, env),
    QODER_AGENT_SDK_DAEMON: '1',
    QODER_AGENT_SDK_ENTRYPOINT: 'sdk-ts',
    QODER_AGENT_SDK_VERSION: QODER_SDK_CLIENT_VERSION,
  };
  delete childEnv.NODE_OPTIONS;

  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(bin, ['--sdk'], {
        cwd: config.workspace || os.homedir(),
        env: childEnv,
        shell: false,
        detached: spawnDetached,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let buffer = '';
    let activeSessionId = null;
    let discovered = null;
    let closing = false;
    const ephemeralSessionId = randomUUID();

    const finish = (error, result = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { terminateProcessTree(child); } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
      if (error) reject(error);
      else resolve(result);
    };

    const send = (frame) => {
      if (settled) return;
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    };

    const closeAndResolve = (entries) => {
      if (activeSessionId && !closing) {
        closing = true;
        discovered = entries;
        try {
          send({
            type: 'control_request',
            request_id: 'sdk_daemon_close',
            session_id: activeSessionId,
            request: { type: 'daemon.close_session' },
          });
        } catch {
          finish(null, entries);
        }
        return;
      }
      finish(null, entries);
    };

    const handleMessage = (message) => {
      if (settled || !message || typeof message !== 'object') return;
      if (message.type === 'system' && message.subtype === 'available_models_update') {
        const list = message.models ?? message.available_models ?? message.availableModels ?? message.data?.models;
        if (Array.isArray(list) && list.length > 0) discovered = qoderModelEntries(list);
        return;
      }
      if (message.type !== 'control_response') return;
      const response = message.response ?? {};
      const requestId = response.request_id;
      if (requestId === 'sdk_daemon_close') {
        finish(null, discovered ?? []);
        return;
      }
      if (response.subtype === 'error') {
        finish(new Error(response.error || 'Qoder model discovery failed'));
        return;
      }
      const payload = response.response ?? {};
      if (requestId === 'sdk_daemon_init') {
        send({ type: 'control_request', request_id: 'sdk_daemon_models_1', request: { type: 'daemon.get_models' } });
      } else if (requestId === 'sdk_daemon_models_1') {
        if (Array.isArray(payload.models) && payload.models.length > 0) {
          closeAndResolve(qoderModelEntries(payload.models));
        } else {
          send({
            type: 'control_request',
            request_id: 'sdk_daemon_open',
            request: {
              type: 'daemon.open_session',
              cwd: config.workspace || os.homedir(),
              worker_args: [
                '--print',
                '--output-format', 'stream-json',
                '--input-format', 'stream-json',
                '--no-session-persistence',
                '--setting-sources', '',
                '--disable-builtin-skills',
                '--session-id', ephemeralSessionId,
              ],
            },
          });
        }
      } else if (requestId === 'sdk_daemon_open') {
        activeSessionId = message.session_id ?? payload.session_id ?? ephemeralSessionId;
        send({
          type: 'control_request',
          request_id: 'sdk_session_init',
          session_id: activeSessionId,
          request: {
            type: 'initialize',
            modelPolicyProvider: false,
            supportsCatalogReadyInitialize: true,
            supportsAvailableModelsUpdate: true,
          },
        });
      } else if (requestId === 'sdk_session_init') {
        if (Array.isArray(payload.models) && payload.models.length > 0) {
          closeAndResolve(qoderModelEntries(payload.models));
        } else if (discovered?.length) {
          closeAndResolve(discovered);
        } else {
          send({ type: 'control_request', request_id: 'sdk_daemon_models_2', request: { type: 'daemon.get_models' } });
        }
      } else if (requestId === 'sdk_daemon_models_2') {
        closeAndResolve(Array.isArray(payload.models) && payload.models.length > 0 ? qoderModelEntries(payload.models) : (discovered ?? []));
      }
    };

    const timer = setTimeout(() => {
      finish(discovered?.length ? null : new Error('Qoder model discovery timed out'), discovered ?? []);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          handleMessage(JSON.parse(line));
        } catch { /* ignore non-JSON output */ }
      }
    });
    child.once('error', (error) => finish(error));
    child.once('exit', () => {
      if (!settled) finish(null, discovered ?? []);
    });

    try {
      send({
        type: 'control_request',
        request_id: 'sdk_daemon_init',
        request: {
          type: 'daemon.initialize',
          daemon_protocol_version: QODER_DAEMON_PROTOCOL_VERSION,
          sdk_version: QODER_SDK_CLIENT_VERSION,
          capabilities: ['multi_session_v2'],
          auth: qoderAuthPayload(config, env),
        },
      });
    } catch (error) {
      finish(error);
    }
  });
}

// Router and one-shot workers interpret Qoder result errors identically.
export function qoderResultError(message) {
  const subtype = typeof message.subtype === 'string' ? message.subtype : '';
  const detail = typeof message.result === 'string' && message.result
    ? message.result
    : Array.isArray(message.errors) ? message.errors.filter(Boolean).join(' | ') : '';
  let error = null;
  if (subtype && subtype !== 'success') error = new Error(detail || `qoder turn ended: ${subtype}`);
  else if (message.is_error === true) error = new Error(detail || 'qoder turn failed');
  if (error && /not logged in|please run \/login/i.test(error.message)) error.kind = 'auth';
  // Bun's HTTP proxy transport reports tunnel refusals only in this exact
  // CLI error format (measured on 1.1.106), without error_notification.
  const tunnelStatus = /^Proxy refused to open a tunnel:\s*([1-5]\d\d)(?:\s|$)/.exec(detail)?.[1];
  if (error) error.failure = runtimeFailure({ status: message.status_code ?? tunnelStatus,
    code: String(message.error_code ?? '') });
  return error;
}
