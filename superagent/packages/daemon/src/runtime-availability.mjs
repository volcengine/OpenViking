// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Which runtimes this machine can start at all.
//
// runtime-catalog.mjs answers what OpenViking SuperAgent supports, and it is the same
// list on every machine. This answers the other question the Runtime dropdown asks:
// whether the runtime is here. The card used to offer every id in the catalogue, so an
// install running on the runtimes it ships with showed codex, traex, claude, volc,
// opencode and agy as if they were choices: picking one interrupted the running turn
// and then failed to start.
//
// A local runtime is available when the command the daemon would spawn resolves, using
// the same PATH lookup the spawn uses (the daemon's own environment, fixed at start).
// Ark runs remotely and needs its key instead. Being signed in is a separate question
// this does not answer: a CLI that is installed but logged out still starts, and says
// so in its own words.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { RUNTIME_IDS } from './runtime-catalog.mjs';
import { OMP_LAUNCHER, OMP_VERSION, normalizeOmpVersion } from './omp.mjs';
import { findExecutable, supportsShellScripts } from './platform/index.mjs';
import { managedPiBin } from './pi-runtime.mjs';
import { durableHostPath } from './durable-runtime.mjs';

// The command the daemon spawns for one runtime, or '' where it spawns none.
function spawnCommand(id, config) {
  try {
    if (id === 'durable') return durableHostPath(config.durableHostPath ?? '');
    if (id === 'pi') return config.piBin || managedPiBin();
    if (id === 'omp') return config.ompBin || OMP_LAUNCHER;
    return config[`${id}Bin`] || id;
  } catch {
    // The bundled runtime's entry point could not be resolved at all (an install
    // without its dependencies), which is exactly "not available here".
    return '';
  }
}

const defaultExists = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
};

const execFileAsync = promisify(execFile);
const PROBE_FLAGS = Object.freeze(['--mode', '--append-system-prompt', '--thinking', '--session-id', '--session-dir', '--model', '--extension']);

export function runtimeAvailabilitySnapshot(config = {}, options = {}) {
  const env = options.env ?? process.env;
  const exists = options.exists ?? defaultExists;
  const find = options.findExecutable ?? findExecutable;
  const resolve = (command) => command && (path.isAbsolute(command) || command.includes('/') || command.includes(path.sep)
    ? exists(path.resolve(command)) : Boolean(find(command, env)));
  const result = Object.fromEntries(RUNTIME_IDS.map((id) => {
    if (id === 'volc') return [id, { available: Boolean(String(config.volcApiKey ?? env.ARK_API_KEY ?? '').trim()) }];
    if (id === 'omp' && !(options.supportsShellScripts ?? supportsShellScripts)) return [id, { available: false }];
    return [id, { available: resolve(spawnCommand(id, config)) }];
  }));
  if ((options.supportsShellScripts ?? supportsShellScripts) && result.omp.available) {
    const command = (config.ompBin || OMP_LAUNCHER).trim();
    const cache = options.probeOmp
      ? injectedOmpCaches.get(options.probeOmp) ?? null
      : defaultOmpCache;
    if (cache?.key === ompProbeKey(command, env) && !cache.pending) result.omp.available = cache.available;
  }
  return result;
}

async function defaultOmpProbe(command, env, signal) {
  const run = (args) => execFileAsync(command, args, {
    env, signal, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const version = await run(['--version']);
  if (normalizeOmpVersion(version.stdout) !== OMP_VERSION) return false;
  const help = await run(['-ne', '--help']);
  for (const flag of PROBE_FLAGS) {
    if (!help.stdout.includes(flag)) return false;
  }
  if (!help.stdout.includes('rpc')) return false;
  const catalog = await run(['models', '--json', '--no-extensions']);
  const { models } = JSON.parse(catalog.stdout);
  return Array.isArray(models) && models.some((model) => model?.kind === 'chat');
}

const OMP_PROBE_SUCCESS_TTL_MS = 30_000;
const OMP_PROBE_FAILURE_TTL_MS = 1_000;
let defaultOmpCache = null;
const injectedOmpCaches = new WeakMap();

function ompProbeKey(command, env) {
  return JSON.stringify([command, env.PATH ?? '',
    env.OMP_BINARY ?? '', env.PI_CODING_AGENT_DIR ?? '', env.PI_CONFIG_DIR ?? '',
    env.PI_CONFIG_FILES ?? '', env.OMP_PROFILE ?? '', env.PI_PROFILE ?? '',
    env.XDG_CONFIG_HOME ?? '', env.XDG_DATA_HOME ?? '', env.XDG_STATE_HOME ?? '',
    env.XDG_CACHE_HOME ?? '', env.HOME ?? '']);
}

async function ompAvailability(config, options) {
  if (!(options.supportsShellScripts ?? supportsShellScripts)) return { available: false };
  const command = (config.ompBin || OMP_LAUNCHER).trim();
  const env = options.env ?? process.env;
  const exists = options.exists ?? defaultExists;
  const resolved = command && (path.isAbsolute(command) || command.includes('/') || command.includes(path.sep)
    ? exists(path.resolve(command)) : Boolean((options.findExecutable ?? findExecutable)(command, env)));
  if (!resolved) return { available: false };

  const probeOmp = options.probeOmp ?? defaultOmpProbe;
  const now = options.now ?? Date.now;
  let cache = options.probeOmp
    ? injectedOmpCaches.get(options.probeOmp) ?? null
    : defaultOmpCache;
  const at = now();
  const key = ompProbeKey(command, env);
  if (cache?.key !== key || (!cache.pending && at - cache.at >= (cache.available ? OMP_PROBE_SUCCESS_TTL_MS : OMP_PROBE_FAILURE_TTL_MS))) {
    const request = { key, at, available: cache?.key === key ? cache.available : false, pending: null };
    request.pending = Promise.resolve().then(() => probeOmp(command, env, options.signal))
      .then((available) => {
        request.available = available === true;
        request.pending = null;
      }, () => {
        request.available = false;
        request.pending = null;
      });
    if (options.probeOmp) injectedOmpCaches.set(options.probeOmp, request);
    else defaultOmpCache = request;
  }
  cache = options.probeOmp
    ? injectedOmpCaches.get(options.probeOmp)
    : defaultOmpCache;
  if (cache.pending) await cache.pending;
  return { available: cache.key === key ? cache.available : false };
}

/**
 * Whether each runtime in the catalogue can start on this machine.
 * Callers that serve commands must run this in the background and use its last
 * completed result; probing OMP starts the installed CLI and can take seconds.
 * @param {object} [config] - the daemon configuration (the `*Bin` fields, `durableHostPath`, `volcApiKey`).
 * @param {object} [options] - injected environment and lookups, for tests.
 * @param {object} [options.env] - the environment used for command resolution and the OMP probe.
 * @param {Function} [options.findExecutable] - PATH lookup.
 * @param {Function} [options.exists] - path existence check.
 * @param {Function} [options.probeOmp] - OMP launcher probe, synchronous or asynchronous.
 * @param {AbortSignal} [options.signal] - cancels an in-flight launcher probe.
 * @param {boolean} [options.supportsShellScripts] - platform capability override for tests.
 * @param {Function} [options.now] - clock for the OMP probe cache.
 * @returns {Promise<Record<string, {available: boolean}>>} one entry per runtime id, in catalogue order.
 */
export async function runtimeAvailability(config = {}, options = {}) {
  const snapshot = runtimeAvailabilitySnapshot(config, options);
  snapshot.omp = await ompAvailability(config, options);
  return snapshot;
}
