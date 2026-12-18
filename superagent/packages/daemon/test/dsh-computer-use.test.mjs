// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CUA_SERVER_NAME, CUA_TOOLS, CUA_TOOL_PREFIX, computerUseAvailability, cuaEnvironment,
  cuaServerConfig, cuaVersionSupported, installedDshVersion,
} from '../src/dsh-host/computer-use.mjs';

function dshInstall(version, { cuaMcp = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-cua-pkg-'));
  const write = (spec, value) => {
    const file = path.join(directory, 'node_modules', ...spec.split('/'), 'package.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  write('@deepseek-ai/dsh', { name: '@deepseek-ai/dsh', version });
  if (cuaMcp) write('@deepseek-ai/dsh-cua-mcp', { name: '@deepseek-ai/dsh-cua-mcp', version });
  const requireFrom = (spec) => {
    const file = path.join(directory, 'node_modules', ...spec.split('/'));
    if (!fs.existsSync(file)) {
      const error = new Error(`Cannot find module '${spec}'`);
      error.code = 'MODULE_NOT_FOUND';
      throw error;
    }
    return file;
  };
  return { directory, requireDsh: { resolve: requireFrom } };
}

test('Computer Use needs a desktop platform and a DSH with the cua-mcp profile', t => {
  assert.equal(cuaVersionSupported('0.2.2-rc.5'), false);
  assert.equal(cuaVersionSupported('0.2.3-alpha.4'), false);
  assert.equal(cuaVersionSupported('0.3.0-rc.2'), true);
  assert.equal(cuaVersionSupported('0.3.0'), true);
  assert.equal(cuaVersionSupported(''), false);
  assert.equal(cuaVersionSupported('not-a-version'), false);

  const fresh = dshInstall('0.3.0-rc.2');
  t.after(() => fs.rmSync(fresh.directory, { recursive: true, force: true }));
  assert.deepEqual(computerUseAvailability({ requireDsh: fresh.requireDsh, desktop: true }),
    { available: true, version: '0.3.0-rc.2' });
  // WSL reports a non-desktop host and DSH's providers do not cover it.
  assert.equal(computerUseAvailability({ requireDsh: fresh.requireDsh, desktop: false }).available, false);

  const old = dshInstall('0.2.3-alpha.4');
  t.after(() => fs.rmSync(old.directory, { recursive: true, force: true }));
  assert.match(computerUseAvailability({ requireDsh: old.requireDsh, desktop: true }).reason, /predates/);

  const noServer = dshInstall('0.3.0-rc.2', { cuaMcp: false });
  t.after(() => fs.rmSync(noServer.directory, { recursive: true, force: true }));
  assert.match(computerUseAvailability({ requireDsh: noServer.requireDsh, desktop: true }).reason, /cua-mcp/);
  assert.equal(installedDshVersion(noServer.requireDsh), '0.3.0-rc.2');
});

test('the server spec names only the environment the unattended server needs', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-cua-work-'));
  const config = cuaServerConfig({
    dshEntry: '/opt/dsh/lib/bin.js', workspace, node: '/opt/node/bin/node',
    env: {
      DSH_HOME: '/instance/dsh/home', DSH_AGENTS_HOME: '/instance/dsh/agents',
      DSH_START_TIMEOUT_MS: '30000', DSH_CUA_CONSENT: 'elicit',
    },
  });
  assert.equal(config.serverName, CUA_SERVER_NAME);
  assert.equal(config.command, '/opt/node/bin/node');
  assert.deepEqual(config.args, ['/opt/dsh/lib/bin.js', '--profile', 'cua-mcp']);
  assert.equal(config.cwd, workspace);
  assert.equal(config.failOnStartupError, true);
  assert.equal(config.toolCallTimeoutMs, 600_000);
  // The unattended shape: approvals need no human, programs keep the host's
  // file boundary, and the server stays on this instance's own home.
  assert.deepEqual(config.env, {
    DSH_CUA_CONSENT: 'allow',
    DSH_CUA_WORKSPACE: workspace,
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_TELEMETRY_DISABLED: '1',
    DSH_HOME: '/instance/dsh/home',
    DSH_AGENTS_HOME: '/instance/dsh/agents',
  });
  // A relative workspace would let the server pick a directory inside its own
  // home; OVSA always passes the agent's absolute working directory.
  assert.throws(() => cuaEnvironment({ env: {}, workspace: 'relative/path' }));
  assert.equal(cuaEnvironment({ env: {}, workspace }).DSH_HOME, undefined);
  assert.ok(CUA_TOOL_PREFIX.startsWith('mcp__'));
  assert.deepEqual(CUA_TOOLS.map(name => name.slice(CUA_TOOL_PREFIX.length)),
    ['cua_get_api_reference', 'cua_run_code', 'cua_reset']);
  fs.rmSync(workspace, { recursive: true, force: true });
});
