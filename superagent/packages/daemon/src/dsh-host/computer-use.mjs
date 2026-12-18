// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// DSH Computer Use is a profile of its own (`cua-mcp`), not a row in the
// composition OVSA builds for a role. This module decides when a worker may
// use it and describes the stdio server the session connects to.
//
// Why the MCP server rather than the `ui-cua` rows of a role preset: the
// preset path asks a human to approve each application, and OVSA's host is
// unattended (it answers no DSH user questions). The cua-mcp profile is DSH's
// documented unattended shape — `DSH_CUA_CONSENT=allow` grants application
// access for the connection, and `DSH_CUA_WORKSPACE` bounds what the agent's
// programs write.

import fs from 'node:fs';
import path from 'node:path';
import { compareDshVersions } from '../dsh-runtime.mjs';

export const CUA_SERVER_NAME = 'dsh_cua';
export const CUA_TOOL_PREFIX = `mcp__${CUA_SERVER_NAME}__`;
export const CUA_TOOLS = Object.freeze([
  `${CUA_TOOL_PREFIX}cua_get_api_reference`,
  `${CUA_TOOL_PREFIX}cua_run_code`,
  `${CUA_TOOL_PREFIX}cua_reset`,
]);
// The first release that ships the `cua-mcp` profile template. 0.2.x carries
// the packages (0.2.3-alpha.4) or a macOS-only bundle (0.2.2-rc.5) but no
// profile to boot, so a session cannot reach them from here.
const CUA_MIN_DSH_VERSION = '0.3.0-rc.2';
// One program may run for ten minutes, the ceiling documented for cua_run_code.
const CUA_TOOL_CALL_TIMEOUT_MS = 600_000;
const CUA_STARTUP_TIMEOUT_MS = 60_000;

export function cuaVersionSupported(version) {
  if (typeof version !== 'string' || !version) return false;
  try {
    return compareDshVersions(version, CUA_MIN_DSH_VERSION) >= 0;
  } catch {
    return false;
  }
}

// The DSH running this host, read from the installation that launched it. The
// host never receives a version from another process, so the answer always
// describes the packages it will spawn.
export function installedDshVersion(requireDsh) {
  try {
    const file = requireDsh.resolve('@deepseek-ai/dsh/package.json');
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

// Whether this host can start a Computer Use server at all, and why not when it
// cannot. A missing cua-mcp package is the same answer as an old version.
export function computerUseAvailability({ requireDsh, desktop }) {
  if (desktop !== true) return { available: false, reason: 'this host has no Computer Use provider' };
  const version = installedDshVersion(requireDsh);
  if (!cuaVersionSupported(version)) return { available: false, reason: `DSH ${version || '(unknown)'} predates the cua-mcp profile` };
  try {
    requireDsh.resolve('@deepseek-ai/dsh-cua-mcp/package.json');
  } catch {
    return { available: false, reason: `DSH ${version} does not install @deepseek-ai/dsh-cua-mcp` };
  }
  return { available: true, version };
}

// The subprocess seam drops stale DSH_* names from the ambient environment, so
// every value the server needs is named here. DSH_HOME keeps the server on this
// instance's own home: the same profiles, storage and grants as the host.
export function cuaEnvironment({ env = process.env, workspace } = {}) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('cuaEnvironment requires an absolute workspace');
  const passed = {
    DSH_CUA_CONSENT: 'allow',
    DSH_CUA_WORKSPACE: workspace,
    // The host already runs the agent with full file access; the server's
    // programs keep the same boundary instead of stopping on an approval
    // nobody can answer.
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_TELEMETRY_DISABLED: '1',
  };
  if (env.DSH_HOME) passed.DSH_HOME = env.DSH_HOME;
  if (env.DSH_AGENTS_HOME) passed.DSH_AGENTS_HOME = env.DSH_AGENTS_HOME;
  return passed;
}

// The mcp-client spec of one worker's Computer Use server. The launcher is the
// node and dsh entry that already run this host, so the child uses the same
// Node version and the same installation without a PATH lookup or a Windows
// `.cmd` shim.
export function cuaServerConfig({ dshEntry, workspace, env = process.env, node = process.execPath }) {
  if (typeof dshEntry !== 'string' || !dshEntry) throw new Error('cuaServerConfig requires the DSH entry point');
  return {
    transport: 'stdio',
    serverName: CUA_SERVER_NAME,
    command: node,
    args: [dshEntry, '--profile', 'cua-mcp'],
    env: cuaEnvironment({ env, workspace }),
    cwd: workspace,
    toolCallTimeoutMs: CUA_TOOL_CALL_TIMEOUT_MS,
    startupTimeoutMs: CUA_STARTUP_TIMEOUT_MS,
    failOnStartupError: true,
  };
}
