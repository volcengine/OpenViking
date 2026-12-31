// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { bundledLarkCli } from '../src/lark-cli-bin.mjs';
import { bundledRipgrep, RIPGREP_VERSION } from '../src/ripgrep-bin.mjs';
import { bundledSlackCli, SLACK_CLI_VERSION } from '../src/slack/cli.mjs';
import { agentCliCommands } from '../src/agent-clis.mjs';
import { sanitizeCodexEnv, sanitizeTraexEnv } from '../src/codex-runtime.mjs';
import { sanitizeClaudeEnv } from '../src/claude-runtime.mjs';
import { sanitizePiEnv } from '../src/pi-runtime.mjs';
import { sanitizeAgentChildEnv, sanitizeNonArkChildEnv } from '../src/process-utils.mjs';
import { findExecutable, hostPlatformId, supportsShellScripts, systemEnvironmentKeys } from '../src/platform/index.mjs';

const nativeShell = findExecutable('sh');
const posixShell = { skip: !supportsShellScripts && 'requires POSIX shell fixtures' };
const isTermux = hostPlatformId.startsWith('termux-');
// Keep Android's loader settings even in fixtures with an intentionally isolated PATH.
const loaderEnv = Object.fromEntries(systemEnvironmentKeys
  .filter((key) => process.env[key] !== undefined)
  .map((key) => [key, process.env[key]]));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-agent-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const systemBin = path.join(root, 'system-bin');
  fs.mkdirSync(workspace);
  fs.mkdirSync(systemBin);
  return { root, workspace, systemBin };
}

function executable(file, output) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${nativeShell}\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
}

function shell(command, env, cwd) {
  assert.ok(path.isAbsolute(nativeShell), 'requires an absolute native sh on PATH');
  const result = spawnSync(nativeShell, ['-c', command], { env: { ...loaderEnv, ...env }, cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

for (const layout of ['source', 'release']) {
  test(`agent shell resolves the pinned CLI from a ${layout} outside the workspace`, posixShell, (t) => {
    const { root, workspace, systemBin } = fixture(t);
    const install = layout === 'source' ? path.join(root, 'checkout', 'superagent') : path.join(root, '.ov-superagent', 'releases', '1.0');
    const relativeBin = 'node_modules/@larksuite/cli/bin/lark-cli';
    executable(path.join(install, relativeBin), 'pinned');
    executable(path.join(install, 'bin', 'slack'), 'slack-pinned');
    const current = path.join(root, '.ov-superagent', 'current');
    if (layout === 'release') fs.symlinkSync(install, current, 'dir');
    const larkCliBin = path.join(layout === 'release' ? current : install, relativeBin);
    const slackCliBin = path.join(layout === 'release' ? current : install, 'bin', 'slack');
    const inherited = { HOME: root, PATH: systemBin };
    assert.notEqual(shell('command -v lark-cli', inherited, workspace).status, 0);
    const env = sanitizeAgentChildEnv(inherited, { cliBins: agentCliCommands({ larkCliBin, slackCliBin }).map(({ bin }) => bin) });
    const result = shell('command -v lark-cli && lark-cli --version && command -v slack && slack version', env, workspace);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${larkCliBin}\npinned\n${slackCliBin}\nslack-pinned\n`);
    assert.equal(inherited.PATH, systemBin);
  });
}

test('the configured CLI takes precedence over a global CLI without duplicating its directory', posixShell, (t) => {
  const { root, workspace, systemBin } = fixture(t);
  const larkCliBin = path.join(root, 'custom tools', 'lark-cli');
  executable(larkCliBin, 'configured');
  executable(path.join(systemBin, 'lark-cli'), 'global');
  const env = sanitizeAgentChildEnv({ PATH: [systemBin, path.dirname(larkCliBin)].join(path.delimiter) }, { cliBins: [larkCliBin] });
  assert.equal(env.PATH, [path.dirname(larkCliBin), systemBin].join(path.delimiter));
  assert.equal(shell('lark-cli --version', env, workspace).stdout, 'configured\n');
  assert.equal(sanitizeAgentChildEnv(env, { cliBins: [larkCliBin] }).PATH, env.PATH);
});

test('additional bundled CLIs share discovery without runtime-specific PATH changes', posixShell, (t) => {
  const { root, workspace, systemBin } = fixture(t);
  const bin = path.join(root, 'future-cli', 'enterprise-chat');
  executable(bin, 'future-pinned');
  const env = sanitizeAgentChildEnv({ PATH: systemBin }, { cliBins: [bin] });
  assert.equal(shell('enterprise-chat --version', env, workspace).stdout, 'future-pinned\n');
});

for (const sanitize of [sanitizeCodexEnv, sanitizeClaudeEnv, sanitizePiEnv, sanitizeTraexEnv]) {
  test(`${sanitize.name} uses configured CLIs and the daemon profile from an unrelated workspace`, posixShell, (t) => {
    const { root, workspace, systemBin } = fixture(t);
    const config = { larkCliBin: path.join(root, 'lark', 'lark-cli'), slackCliBin: path.join(root, 'slack', 'slack') };
    executable(config.larkCliBin, 'lark');
    executable(config.slackCliBin, 'slack');
    const env = sanitize({ HOME: root, PATH: systemBin, LARKSUITE_CLI_PROFILE: 'wrong' }, 'fixed', null, config);
    const result = shell('lark-cli --version && slack version; printf "%s\\n" "$LARKSUITE_CLI_PROFILE"', env, workspace);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'lark\nslack\nfixed\n');
  });
}

test('missing or empty PATH retains system commands without adding the workspace to PATH', posixShell, (t) => {
  const { root, workspace } = fixture(t);
  const larkCliBin = path.join(root, 'bin', 'lark-cli');
  executable(larkCliBin, 'configured');
  for (const inherited of [{}, { PATH: '' }]) {
    const env = sanitizeAgentChildEnv(inherited, { cliBins: [larkCliBin] });
    assert.ok(!env.PATH.split(path.delimiter).includes(''));
    assert.equal(shell('sh -c "lark-cli --version"', env, workspace).stdout, 'configured\n');
  }
});

test('bare CLI names do not add the current directory to PATH', () => {
  for (const larkCliBin of ['lark-cli', 'custom-lark']) {
    const env = sanitizeAgentChildEnv({ PATH: '/usr/bin:/bin' }, { cliBins: [larkCliBin] });
    assert.equal(env.PATH, '/usr/bin:/bin');
  }
});

test('CLI discovery preserves the agent credential boundary and leaves connector PATH alone', () => {
  const inherited = {
    PATH: '/usr/bin:/bin', LARK_CLI_BIN: '/ignored/lark-cli', LARK_APP_SECRET: 'secret',
    FEISHU_TOKEN: 'secret', LARKSUITE_CLI_PROFILE: 'wrong', OV_SUPERAGENT_PRIVATE: 'secret',
    ARK_API_KEY: 'secret', VOLCENGINE_TOKEN: 'secret', SESSION_ID: 'secret', CLAUDECODE: 'nested',
    OPENAI_API_KEY: 'model-key', OPENVIKING_CLI_CONFIG_FILE: '/tmp/ov.conf',
  };
  const before = { ...inherited };
  const env = sanitizeAgentChildEnv(inherited, {
    cliBins: ['/configured/lark-cli'], profile: 'fixed', stripClaudeCode: true,
    actions: { socketPath: '/tmp/actions.sock', authority: 'authority' },
  });
  assert.deepEqual(Object.keys(env).filter(key => /^(LARK|FEISHU|LARKSUITE|OV_SUPERAGENT|ARK|VOLCENGINE)_/.test(key)), ['LARKSUITE_CLI_PROFILE']);
  assert.equal(env.LARKSUITE_CLI_PROFILE, 'fixed');
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.SESSION_ID, undefined);
  assert.equal(env.OPENAI_API_KEY, 'model-key');
  assert.equal(env.OPENVIKING_CLI_CONFIG_FILE, '/tmp/ov.conf');
  assert.equal(env.PERSONAL_AGENT_SOCKET, '/tmp/actions.sock');
  assert.equal(env.PERSONAL_AGENT_AUTHORITY, 'authority');
  assert.equal(sanitizeNonArkChildEnv(inherited).PATH, inherited.PATH);
  assert.deepEqual(inherited, before);
});

test('a host agent workspace never reaches a connector or lark-cli child', () => {
  const inherited = {
    PATH: '/usr/bin:/bin', HERMES_HOME: '/home/me/.hermes', OPENCLAW_HOME: '/home/me/.openclaw',
    CODEX_HOME: '/home/me/.codex', CLAUDE_CONFIG_DIR: '/home/me/.claude', LARK_APP_ID: 'keep',
  };
  const before = { ...inherited };
  const nonArk = sanitizeNonArkChildEnv(inherited);
  assert.equal(nonArk.HERMES_HOME, undefined);
  assert.equal(nonArk.OPENCLAW_HOME, undefined);
  // Only the two markers lark-cli refuses on are stripped: the other agents'
  // homes still identify the runtime that needs them.
  assert.equal(nonArk.CODEX_HOME, '/home/me/.codex');
  assert.equal(nonArk.CLAUDE_CONFIG_DIR, '/home/me/.claude');
  assert.equal(nonArk.LARK_APP_ID, 'keep');
  assert.equal(sanitizeAgentChildEnv(inherited).HERMES_HOME, undefined);
  assert.deepEqual(inherited, before);
});

const bundled = bundledLarkCli();
test('the installed Lark CLI runs --version in an agent shell', {
  skip: posixShell.skip || (!path.isAbsolute(bundled) && 'run scripts/install-lark-cli.mjs to install the pinned binary'),
}, (t) => {
  const { root, workspace, systemBin } = fixture(t);
  const env = sanitizeAgentChildEnv({ HOME: root, PATH: systemBin });
  const result = shell('command -v lark-cli && lark-cli --version', env, workspace);
  assert.equal(result.status, 0, result.stderr);
  if (isTermux) {
    assert.equal(bundled, findExecutable('lark-cli'));
    assert.ok(result.stdout.startsWith(`${bundled}\nlark-cli version `), result.stdout);
  } else {
    const { version } = createRequire(import.meta.url)('@larksuite/cli/package.json');
    assert.equal(result.stdout.trim(), `${bundled}\nlark-cli version ${version}`);
  }
});

test('the installed Slack CLI runs version in an agent shell', {
  skip: posixShell.skip || (!fs.existsSync(bundledSlackCli()) && 'run scripts/install-slack-cli.mjs to install the pinned binary'),
}, (t) => {
  const { root, workspace, systemBin } = fixture(t);
  const env = sanitizeAgentChildEnv({ HOME: root, PATH: systemBin, SLACK_DISABLE_TELEMETRY: 'true' });
  const result = shell('command -v slack && slack version --skip-update --no-color', env, workspace);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith(`${bundledSlackCli()}\n`));
  assert.ok(result.stdout.includes(SLACK_CLI_VERSION), result.stdout);
});

test('the installed ripgrep is the rg of an agent shell', {
  skip: posixShell.skip || (!fs.existsSync(bundledRipgrep()) && 'run scripts/install-ripgrep.mjs to install the pinned binary'),
}, (t) => {
  const { root, workspace, systemBin } = fixture(t);
  executable(path.join(systemBin, 'rg'), 'global');
  const env = sanitizeAgentChildEnv({ HOME: root, PATH: systemBin });
  const result = shell('command -v rg && rg --version', env, workspace);
  assert.equal(result.status, 0, result.stderr);
  if (isTermux) {
    assert.equal(bundledRipgrep(), findExecutable('rg'));
    assert.ok(result.stdout.startsWith(`${bundledRipgrep()}\nripgrep `), result.stdout);
  } else {
    assert.ok(result.stdout.startsWith(`${bundledRipgrep()}\nripgrep ${RIPGREP_VERSION} `), result.stdout);
  }
});

test('Windows runtime PATH preserves inherited mixed-case Path before adding CLI prefixes', { skip: process.platform !== 'win32' }, () => {
  const original = { Path: 'C:\\Git\\bin;C:\\Node', Pathext: '.EXE;.CMD' };
  const env = sanitizeAgentChildEnv(original, { cliBins: ['C:\\superagent\\lark-cli.exe'] });
  assert.equal(env.PATH, 'C:\\superagent;C:\\Git\\bin;C:\\Node');
  assert.equal(env.Path, undefined);
  assert.equal(original.Path, 'C:\\Git\\bin;C:\\Node');
});

test('ProcessRegistry flags only truncated stdout and keeps the default tail', async () => {
  const { ProcessRegistry } = await import('../src/process-utils.mjs');
  const registry = new ProcessRegistry();
  const run = n => registry.run(process.execPath, ['-e', `process.stdout.write('a' + 'b'.repeat(${n}))`]);
  const full = await run(199_999);
  assert.equal(full.stdoutTruncated, false);
  assert.equal(full.stdout.length, 200_000);
  const truncated = await run(200_000);
  assert.equal(truncated.stdoutTruncated, true);
  assert.equal(truncated.stdout, 'b'.repeat(200_000));
});

test('ProcessRegistry honors a caller disabling process detachment', { skip: process.platform === 'win32' }, async () => {
  const { ProcessRegistry } = await import('../src/process-utils.mjs');
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const script = 'try { process.kill(-process.pid, 0); process.stdout.write("group-leader"); } catch { process.stdout.write("inherited-group"); }';
  const inherited = await new ProcessRegistry(logger, { detached: false }).run(process.execPath, ['-e', script]);
  const detached = await new ProcessRegistry(logger, { detached: true }).run(process.execPath, ['-e', script]);
  assert.equal(inherited.stdout, 'inherited-group');
  assert.equal(detached.stdout, 'group-leader');
});
