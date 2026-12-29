// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCallback, findExecutable, homeDir, spawn } from '../../daemon/src/platform/index.mjs';
import { resolveRuntimeModelTarget } from '../../daemon/src/runtime-catalog.mjs';

// Codex and Claude Code are the owner's own installs, and an old one is refused
// the newer models ("requires a newer version of Codex") long after setup. So
// setup and `ovsa upgrade` keep them current, each with its own updater: it
// knows how it was installed. A version is looked up first, so an install that
// is current costs one small request, and an update that fails changes nothing.

const execFile = promisify(execFileCallback);
const LATEST_TIMEOUT_MS = 3_000;
const UPDATE_TIMEOUT_MS = 5 * 60_000;

// `minimum`: the oldest one the daemon runs (docs/installation-reference.md).
const RUNTIME_CLIS = Object.freeze({
  codex: { label: 'Codex', binEnv: 'CODEX_BIN', package: '@openai/codex', cask: 'codex' },
  claude: { label: 'Claude Code', binEnv: 'CLAUDE_BIN', package: '@anthropic-ai/claude-code', cask: 'claude-code', minimum: '2.1.259' },
});

export function cliVersion(text) {
  return /\d+\.\d+\.\d+/.exec(String(text ?? ''))?.[0] ?? null;
}

export function olderThan(version, other) {
  const [a, b] = [version, other].map((value) => cliVersion(value)?.split('.').map(Number));
  if (!a || !b) return false;
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] < b[at];
}

export const belowMinimum = (runtime) => olderThan(runtime?.version, RUNTIME_CLIS[runtime?.id]?.minimum);

// The registry npm itself would use, so a mirror the owner set is asked too.
function npmRegistry(env) {
  let configured = env.npm_config_registry || env.NPM_CONFIG_REGISTRY;
  if (!configured) {
    try {
      configured = /^\s*registry\s*=\s*"?(https?:\/\/[^\s"]+)/m.exec(fs.readFileSync(path.join(env.HOME || os.homedir(), '.npmrc'), 'utf8'))?.[1];
    } catch {}
  }
  return String(configured || 'https://registry.npmjs.org').replace(/\/+$/, '');
}

async function latestVersion(id, { env, fetchImpl }) {
  try {
    const response = await fetchImpl(`${npmRegistry(env)}/${RUNTIME_CLIS[id].package}/latest`, { signal: AbortSignal.timeout(LATEST_TIMEOUT_MS) });
    return response.ok ? cliVersion((await response.json())?.version) : null;
  } catch {
    return null;
  }
}

// Whether the owner told the CLI itself not to look for updates.
function updatesOff(id, env) {
  const home = env.HOME || os.homedir();
  const on = (value) => Boolean(value) && !/^(0|false|no)$/i.test(String(value));
  if (id === 'codex') {
    try {
      return /^\s*check_for_update_on_startup\s*=\s*false\b/m.test(fs.readFileSync(path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), 'utf8'));
    } catch { return false; }
  }
  if (on(env.DISABLE_UPDATES) || on(env.DISABLE_AUTOUPDATER)) return true;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'), 'utf8'));
    return on(settings?.env?.DISABLE_UPDATES) || on(settings?.env?.DISABLE_AUTOUPDATER);
  } catch { return false; }
}

// The command that updates this install. Every Claude Code has `update`; a
// Codex from before it takes the word as a prompt, so its help is asked first
// and the package manager it came from is used instead. Null when neither says.
async function updateCommand(runtime, { env, execFileImpl }) {
  const { id, bin } = runtime;
  const own = { command: bin, args: ['update'], text: `${id} update` };
  if (id === 'claude') return own;
  try {
    const { stdout } = await execFileImpl(bin, ['update', '--help'], { env, timeout: 10_000 });
    if (/usage:\s+\S+\s+update\b/i.test(String(stdout))) return own;
  } catch {}
  let real;
  try { real = fs.realpathSync(bin); } catch { return null; }
  const { package: name, cask } = RUNTIME_CLIS[id];
  const managed = (command, args) => ({ command, args, text: [command, ...args].join(' ') });
  if (/[\\/](Caskroom|Cellar)[\\/]/.test(real)) return managed('brew', ['upgrade', '--cask', cask]);
  if (/[\\/]\.bun[\\/]/.test(real)) return managed('bun', ['install', '-g', `${name}@latest`]);
  if (/[\\/]\.?pnpm[\\/]/.test(real)) return managed('pnpm', ['add', '-g', `${name}@latest`]);
  // The prefix it is in, which is not always the one the npm on PATH uses.
  const prefix = /^(.+?)(?:[\\/]lib)?[\\/]node_modules[\\/]@openai[\\/]codex[\\/]/.exec(real)?.[1];
  return prefix ? managed('npm', ['install', '-g', '--prefix', prefix, `${name}@latest`]) : null;
}

// Whether this runtime has an update waiting. Null when it is current, cannot
// be looked up, or is not a CLI setup knows how to update; otherwise what to
// run: { runtime, from, latest, command, off }. Nothing is changed here.
export async function planRuntimeUpdate(runtime, { env = process.env, fetchImpl = globalThis.fetch, execFileImpl = execFile } = {}) {
  if (!runtime?.bin || !RUNTIME_CLIS[runtime.id] || !runtime.version) return null;
  const latest = await latestVersion(runtime.id, { env, fetchImpl });
  if (!olderThan(runtime.version, latest) && !belowMinimum(runtime)) return null;
  return { runtime, from: runtime.version, latest, off: updatesOff(runtime.id, env),
    command: await updateCommand(runtime, { env, execFileImpl }) };
}

// Runs the update to its end and resolves with the version installed after it:
// { version, updated }. It writes to a log instead of the terminal and has a
// process group of its own: Ctrl-C in setup must not stop a package manager
// halfway through replacing the CLI.
export async function runRuntimeUpdate({ runtime, from, command }, {
  env = process.env, logFile, execFileImpl = execFile, spawnImpl = spawn, timeoutMs = UPDATE_TIMEOUT_MS,
} = {}) {
  if (command) {
    let log = 'ignore';
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      log = fs.openSync(logFile, 'w', 0o600);
    } catch {}
    try {
      await new Promise((resolve) => {
        const child = spawnImpl(command.command, command.args, { env: { ...env, CODEX_NON_INTERACTIVE: '1' }, detached: true, stdio: ['ignore', log, log] });
        const timer = setTimeout(resolve, timeoutMs);
        const done = () => { clearTimeout(timer); resolve(); };
        child.on('error', done);
        child.on('close', done);
      });
    } finally { if (typeof log === 'number') fs.closeSync(log); }
  }
  let version = from;
  try {
    version = cliVersion((await execFileImpl(runtime.bin, ['--version'], { env, timeout: 20_000 })).stdout) ?? from;
  } catch {}
  return { version, updated: olderThan(from, version) };
}

// For `ovsa upgrade`: the CLIs these instances (manifest agents) run on, brought
// up to date. Resolves with the ones that changed: [{ label, from, version,
// instances }]. An owner who switched updates off is left alone, and whatever
// goes wrong leaves an instance on what it has.
export async function updateRuntimesOf(agents, { env = process.env, execFileImpl = execFile, plan = planRuntimeUpdate, run = runRuntimeUpdate } = {}) {
  const users = Map.groupBy(agents, ({ model }) => resolveRuntimeModelTarget(model).runtime);
  const updated = await Promise.all([...users].filter(([id]) => RUNTIME_CLIS[id]).map(async ([id, instances]) => {
    const { label, binEnv } = RUNTIME_CLIS[id];
    const named = String(env[binEnv] ?? '').trim() || id;
    const bin = named.includes(path.sep) ? named : findExecutable(named, env);
    if (!bin) return null;
    try {
      const version = cliVersion((await execFileImpl(bin, ['--version'], { env, timeout: 20_000 })).stdout);
      const found = await plan({ id, bin, version }, { env });
      if (!found?.command || found.off) return null;
      const logFile = path.join(homeDir(env) || os.homedir(), '.ov-superagent', 'logs', `update-${id}.log`);
      const result = await run(found, { env, logFile });
      return result.updated ? { label, from: version, version: result.version, instances: instances.map((agent) => agent.id) } : null;
    } catch { return null; }
  }));
  return updated.filter(Boolean);
}
