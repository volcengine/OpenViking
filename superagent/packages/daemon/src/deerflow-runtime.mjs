// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What the daemon's DeerFlow driver, availability check, and setup probe all
// share, kept apart from the driver so setup probes stay lightweight.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findExecutable as defaultFindExecutable } from './platform/index.mjs';
import { turnFailure } from './runtime-input.mjs';

export const DEERFLOW_PROTOCOL_VERSION = 1;
export const DEERFLOW_MIN_PROTOCOL = 1;
export const DEERFLOW_NOT_CONFIGURED = 'DEERFLOW_NOT_CONFIGURED';
export const DEERFLOW_BRIDGE_PATH = fileURLToPath(new URL('./deerflow-bridge.py', import.meta.url));
export const DEERFLOW_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high']);

const defaultExists = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

function defaultReadShebang(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(512);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/, 1)[0] ?? '';
    return firstLine.startsWith('#!') ? firstLine.slice(2).trim() : '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function resolveExplicit(command, { env, findExecutable, exists }) {
  const value = String(command ?? '').trim();
  if (!value) return '';
  if (path.isAbsolute(value) || value.includes('/') || value.includes(path.sep)) {
    const resolved = path.resolve(value);
    return exists(resolved) ? resolved : '';
  }
  return findExecutable(value, env) || '';
}

function pythonFromShebang(shebang, { env, findExecutable, exists }) {
  if (!shebang) return '';
  const parts = shebang.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const head = path.basename(parts[0]).toLowerCase();
  if (head === 'env') {
    const target = parts.slice(1).find((part) => !part.startsWith('-'));
    return target ? resolveExplicit(target, { env, findExecutable, exists }) : '';
  }
  return resolveExplicit(parts[0], { env, findExecutable, exists });
}

/**
 * Resolve the Python interpreter that has `deerflow` installed.
 *
 * Resolution order:
 * 1. Explicit `config.deerflowPython` / `env.DEERFLOW_PYTHON`.
 * 2. The `#!` interpreter of `config.deerflowBin` / `env.DEERFLOW_BIN` / `deerflow` on PATH
 *    (which points directly to the virtualenv/uv-tool Python carrying `deerflow-harness`).
 * 3. `config.deerflowBin` itself when it already points to a Python executable.
 */
export function resolveDeerflowPython(config = {}, env = process.env, options = {}) {
  const lookup = {
    env,
    findExecutable: options.findExecutable ?? defaultFindExecutable,
    exists: options.exists ?? defaultExists,
    readShebang: options.readShebang ?? defaultReadShebang,
  };

  const explicitPython = config.deerflowPython || env.DEERFLOW_PYTHON || '';
  if (explicitPython) {
    return resolveExplicit(explicitPython, lookup);
  }

  const cliSpec = config.deerflowBin || env.DEERFLOW_BIN || 'deerflow';
  const resolvedCli = resolveExplicit(cliSpec, lookup);
  if (!resolvedCli) return '';

  const base = path.basename(resolvedCli).toLowerCase();
  if (/^python(\d+(\.\d+)*)?(\.exe)?$/.test(base)) {
    return resolvedCli;
  }

  const fromShebang = pythonFromShebang(lookup.readShebang(resolvedCli), lookup);
  if (fromShebang) return fromShebang;

  // Fallback for compiled/wrapper launchers (e.g. Windows .exe shims) that sit
  // beside python/python3 in the same Scripts/ or bin/ directory.
  const dir = path.dirname(resolvedCli);
  for (const candidate of ['python3', 'python', 'python.exe']) {
    const sibling = path.join(dir, candidate);
    if (lookup.exists(sibling)) return sibling;
  }
  return '';
}

/**
 * Resolve the source DeerFlow `config.yaml` path if configured or present in the
 * standard locations. Returns '' when none is found.
 */
export function resolveDeerflowConfigPath(config = {}, env = process.env, options = {}) {
  const exists = options.exists ?? defaultExists;
  const candidates = [
    config.deerflowConfig,
    env.DEERFLOW_CONFIG,
    env.DEER_FLOW_CONFIG_PATH,
    env.DEER_FLOW_HOME ? path.join(env.DEER_FLOW_HOME, 'config.yaml') : '',
    config.workspace ? path.join(config.workspace, 'config.yaml') : '',
  ].filter(Boolean);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (exists(resolved)) return resolved;
  }
  return '';
}

/**
 * Validate a `deerflow.initialize` response from the bridge.
 * @param {unknown} result
 * @returns {string} empty string when compatible, or a diagnostic reason.
 */
export function deerflowHandshakeProblem(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'DeerFlow bridge did not answer deerflow.initialize';
  }
  const version = result.protocolVersion;
  if (!Number.isInteger(version)) {
    return 'DeerFlow bridge reported no protocol version';
  }
  if (version < DEERFLOW_MIN_PROTOCOL) {
    return `DeerFlow bridge protocol ${version} is older than ${DEERFLOW_MIN_PROTOCOL}`;
  }
  return '';
}

export function notConfiguredError(detail = 'configure DeerFlow config.yaml and model API keys first') {
  const error = new Error(`deerflow is not configured: ${detail}`);
  error.code = DEERFLOW_NOT_CONFIGURED;
  error.kind = 'auth';
  return error;
}

/**
 * Map DeerFlow `client.list_models()` entries to SuperAgent `ModelEntry` items.
 *
 * DeerFlow entries look like:
 * `{ name, model, display_name, supports_thinking, supports_reasoning_effort,
 *    reasoning: { thinking, effort: { values: [...], default: '...' } | null } }`
 */
export function parseDeerflowModels(rawModels, currentModel = '', defaultModel = '') {
  if (!Array.isArray(rawModels)) return [];
  const entries = [];
  const effectiveDefault = currentModel || defaultModel;
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof (item.name ?? item.id) === 'string' ? String(item.name ?? item.id).trim() : '';
    if (!id) continue;
    const displayName = typeof (item.display_name ?? item.displayName) === 'string'
      ? String(item.display_name ?? item.displayName).trim()
      : '';
    const resolvedModel = typeof item.model === 'string' ? item.model.trim() : '';
    const effortContract = item.reasoning?.effort;
    let effortsKnown = false;
    let efforts = [];
    let defaultEffort = '';

    if (effortContract && typeof effortContract === 'object' && Array.isArray(effortContract.values)) {
      effortsKnown = true;
      efforts = effortContract.values.map(String).filter(Boolean);
      if (typeof effortContract.default === 'string') defaultEffort = effortContract.default;
    } else if (item.reasoning && typeof item.reasoning === 'object' && effortContract === null) {
      effortsKnown = true;
      efforts = [];
    } else if (item.supports_reasoning_effort === false) {
      effortsKnown = true;
      efforts = [];
    } else if (item.supports_reasoning_effort === true) {
      effortsKnown = true;
      efforts = [...DEERFLOW_EFFORTS];
    }

    entries.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(resolvedModel && resolvedModel !== id ? { resolvedModel } : {}),
      ...(id === effectiveDefault ? { isDefault: true } : {}),
      effortsKnown,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return entries;
}

/**
 * Normalize DeerFlow bridge / model errors into the codes the daemon coordinator
 * classifies by (`kind: 'auth'`, `MODEL_UNAVAILABLE`, `UNSUPPORTED_REASONING_EFFORT`,
 * and structured `failure` for provider HTTP/rate-limit outages).
 */
export function normalizeDeerflowError(error) {
  if (!error || typeof error !== 'object') return error;
  const message = String(error.message ?? '');
  const code = error.code;

  if (code === DEERFLOW_NOT_CONFIGURED || code === -32001
    || /config\.yaml.*not found|no models configured|missing.*api.?key|authentication|unauthorized|invalid.*api.?key/i.test(message)) {
    const authError = new Error(message || 'deerflow is not configured');
    authError.code = DEERFLOW_NOT_CONFIGURED;
    authError.kind = 'auth';
    return authError;
  }

  if (code === 'UNSUPPORTED_REASONING_EFFORT'
    || /unsupported.*reasoning.?effort|does not support reasoning.?effort|invalid.*reasoning.?effort/i.test(message)) {
    error.code = 'UNSUPPORTED_REASONING_EFFORT';
    return error;
  }

  if (code === 'MODEL_UNAVAILABLE'
    || /\b(?:unknown|invalid|unsupported|unavailable)\s+model\b|\bmodel\b[^\n]{0,120}\bnot\s+(?:found|available|configured)\b/i.test(message)) {
    error.code = 'MODEL_UNAVAILABLE';
    return error;
  }

  if (error.failure && typeof error.failure === 'object') {
    const failure = turnFailure(error.failure);
    if (failure) error.failure = failure;
  } else {
    const statusMatch = /\bHTTP\s*([45]\d\d)\b|\bstatus(?:\s*code)?[:=\s]+([45]\d\d)\b/i.exec(message);
    if (statusMatch) {
      const failure = turnFailure({ status: Number(statusMatch[1] || statusMatch[2]) });
      if (failure) error.failure = failure;
    }
  }
  return error;
}
