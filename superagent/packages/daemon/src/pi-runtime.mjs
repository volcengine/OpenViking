// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentCliCommands } from './agent-clis.mjs';
import { codingShell } from './platform/index.mjs';
import { sanitizeAgentChildEnv } from './process-utils.mjs';

// The release's dependency is also the supported version for an explicit PI_BIN.
// Updating Pi is a reviewed package/lockfile change, never an implicit @latest.
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const PI_VERSION = manifest.dependencies['@earendil-works/pi-coding-agent'];
export const PI_MCP_EXTENSION = fileURLToPath(new URL('./pi-mcp-extension.mjs', import.meta.url));
export const PI_MCP_STATUS = 'personal-agent-mcp';

// Pi's bash has no default timeout: a command that never ends (a search over
// a whole home directory, a server started in the foreground) holds the turn,
// and a worker's task, until someone stops it. A Pi session that does the work
// itself (a worker, or a router of the legacy or inbox scheduler) gives a
// command without a timeout PI_SHELL_DEFAULT_S, and lets none ask for more than
// PI_SHELL_MAX_S (pi-mcp-extension.mjs). Builds and test runs can take longer
// than the default; the policy tells the model to give them their own.
export const PI_SHELL_DEFAULT_S = 300;
export const PI_SHELL_MAX_S = 3_600;

export function piShellTimeoutEnv() {
  return { PERSONAL_AGENT_SHELL_DEFAULT_S: String(PI_SHELL_DEFAULT_S), PERSONAL_AGENT_SHELL_MAX_S: String(PI_SHELL_MAX_S) };
}

export function managedPiBin() {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  return path.join(path.dirname(entry), 'bundle', 'cli.js');
}

// The managed Pi is a Node script. Run it with the daemon's own Node: its
// `#!/usr/bin/env node` line would take whichever node is first on PATH, and
// pm2 puts /usr/bin ahead of the user's Node. An explicit PI_BIN runs as given.
export function piCommand(piBin, args) {
  return piBin === managedPiBin()
    ? { command: process.execPath, args: [piBin, ...args] }
    : { command: piBin, args };
}

// Pi enables the bash tool by default; on Windows that resolves to the System32
// WSL launcher and fails when WSL is not installed. The powershell tool is Pi's
// Windows equivalent (it prefers pwsh 7). Use the same platform coding shell as
// the Durable runtime, so both managed runtimes make one decision: bash on
// POSIX, powershell on Windows. The +/- form keeps the other default tools.
export function piToolArgs(shell = codingShell) {
  return shell === 'powershell' ? ['--tools', '+powershell,-bash'] : [];
}

export function assertPiVersion(output) {
  if (String(output).trim() !== PI_VERSION) {
    throw new Error(`Pi ${PI_VERSION} is required by this release; run npm ci and remove PI_BIN to use the managed version, or point PI_BIN at Pi ${PI_VERSION}`);
  }
}

// The flags the daemon passes on every start. `check-pi.mjs` asserts the same
// list against `pi --help`, so one definition keeps the check from drifting
// away from the start it is supposed to predict.
export const PI_PREFLIGHT_FLAGS = [
  '--mode', '--append-system-prompt', '--thinking',
  '--session-id', '--session-dir', '--model', '--extension', '--approve', '--no-extensions',
];

// `pi --help` lists the flags Pi supports. Pi loads every extension it
// discovers to list their flags, OpenViking's own included (ov-isolation.mjs),
// so a broken extension shows up here rather than on the first message. Only
// the core flags are checked: a third-party extension may add or hide its own.
export function assertPiHelp(output) {
  const help = String(output);
  for (const flag of PI_PREFLIGHT_FLAGS) {
    if (!help.includes(flag)) throw new Error(`pi preflight is missing required flag ${flag}`);
  }
  if (!help.includes('rpc')) throw new Error('pi preflight is missing required flag --mode rpc');
}

// The check's budget covers both probes, not each one: a cold machine pays the
// cost once per process, and the two probes run back to back. It is deliberately
// below the 60s the updater allows the whole script, so a slow machine gets this
// message instead of an opaque outer timeout. The measured cold start is ~7s.
export const PI_CHECK_DEADLINE_MS = 30_000;

export function piCheckDeadlineMs(env = process.env) {
  const raw = String(env.OV_SUPERAGENT_PI_CHECK_MS ?? '').trim();
  if (!raw) return PI_CHECK_DEADLINE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : PI_CHECK_DEADLINE_MS;
}

// The environment a Pi child gets: the sanitized one, plus the Ark credential.
// Pi may use the locally configured Volcengine Ark provider, and unlike the
// other agent runtimes its model client runs in this child process, so it
// needs that provider credential to make inference requests.
export function sanitizePiEnv(environment, profile = '', actions = null, config = {}) {
  const safeEnv = sanitizeAgentChildEnv(environment, { profile, actions, cliBins: agentCliCommands(config).map(({ bin }) => bin) });
  if (typeof environment.ARK_API_KEY === 'string' && environment.ARK_API_KEY) {
    safeEnv.ARK_API_KEY = environment.ARK_API_KEY;
  }
  return safeEnv;
}

// A model as `/model` names it for Pi: `provider/id`, or a bare id Pi resolves itself.
export function parsePiModelSelector(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { provider: '', modelId: '', id: '' };
  const slash = raw.indexOf('/');
  if (slash <= 0) return { provider: '', modelId: raw, id: raw };
  return {
    provider: raw.slice(0, slash),
    modelId: raw.slice(slash + 1),
    id: raw,
  };
}

export function formatPiModelId(model) {
  if (!model || typeof model !== 'object') return '';
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  return String(model.id ?? '');
}
