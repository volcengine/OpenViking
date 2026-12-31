// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LATEST_TIMEOUT_MS = 3_000;

// `minimum`: the oldest one the daemon runs (docs/installation-reference.md).
const RUNTIME_CLIS = Object.freeze({
  codex: { package: '@openai/codex' },
  claude: { package: '@anthropic-ai/claude-code', minimum: '2.1.259' },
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

// The version that is out when this runtime's is older, for a hint: setup leaves
// the CLI as it is. Null when it is current or cannot be looked up.
export async function newerVersion(runtime, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!runtime?.version || !RUNTIME_CLIS[runtime.id]) return null;
  const latest = await latestVersion(runtime.id, { env, fetchImpl });
  return olderThan(runtime.version, latest) ? latest : null;
}
