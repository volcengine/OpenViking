// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Qoder runtime helpers: CLI resolution, authentication and the model
// catalogue translation. The runtime itself is runtime/drivers/qoder.mjs; this
// file keeps what can be decided before a session exists (setup probes,
// availability, configuration) away from the transport.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

import { findExecutable } from './platform/index.mjs';
import { turnFailure as runtimeFailure } from './runtime-input.mjs';
import { isOpenViking } from './ov-isolation.mjs';

const execFile = promisify(execFileCallback);

export const QODER_RUNTIME_ID = 'qoder';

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
    const thinking = model?.thinking_config?.enabled?.efforts
      ?? model?.thinkingConfig?.enabled?.efforts
      ?? {};
    return {
      id,
      name: model?.displayName ?? model?.display_name ?? undefined,
      resolvedModel: model?.serverModel?.key ?? undefined,
      efforts: Object.keys(thinking ?? {}),
      isDefault: Boolean(model?.isDefault ?? model?.is_default ?? (currentModel && id === currentModel)),
    };
  }).filter(Boolean);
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
