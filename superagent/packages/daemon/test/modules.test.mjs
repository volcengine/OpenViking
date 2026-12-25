// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { projectDir as daemonProjectDir } from '../src/config.mjs';
import { capabilities } from '../src/capabilities.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function sourceFiles(directory) {
  return fs.readdirSync(directory)
    .filter((name) => /\.(?:mjs|js)$/.test(name))
    .map((name) => path.join(directory, name));
}

describe('module boundaries', () => {
  it('loads daemon configuration from the release root', () => {
    assert.equal(daemonProjectDir, root);
  });

  it('builds every daemon plus the console from one manifest', () => {
    const require = createRequire(import.meta.url);
    const ecosystemPath = path.join(root, 'ecosystem.config.cjs');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-ecosystem-'));
    const manifestPath = path.join(directory, 'config.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify({
      version: 1,
      defaultInstance: 'beta',
      env: {
        OV_SUPERAGENT_LOG_LEVEL: 'info',
        OV_SUPERAGENT_DRY_RUN: 'false',
      },
      agents: [
        {
          id: 'alpha',
          displayName: 'Alpha',
          profile: 'cli_alpha',
          port: 3738,
          dataDir: '/Users/test/.ov-superagent/data/alpha',
          tempDir: '/tmp/superagent-alpha',
          workspace: '/Users/test/Documents/work/alpha-workspace',
          ovConfig: '/Users/test/.openviking/ovcli.conf.alpha',
          model: 'gpt-5.6-sol',
        },
        {
          id: 'beta',
          displayName: 'Beta',
          profile: 'cli_beta',
          port: 3740,
          dataDir: '/Users/test/.ov-superagent/data/beta',
          workspace: '/Users/test/Documents/work/beta-workspace',
          ovConfig: '/Users/test/.openviking/ovcli.conf.beta',
          ovAutoRecall: true,
          ovSkillRecall: true,
          model: 'claude:sonnet',
        },
      ],
    }, null, 2)}\n`);
    const env = {
      HOME: '/Users/test',
      PATH: '/safe/bin',
      OV_SUPERAGENT_CONFIG: manifestPath,
      OV_SUPERAGENT_LOG_LEVEL: 'debug',
      OV_SUPERAGENT_TEMP_DIR: '/tmp/superagent-default',
      ARK_API_KEY: 'system-only-secret',
      OV_SUPERAGENT_VOLC_SESSION_ID: 'seed-session-ref',
      SESSION_ID: 'generic-session-ref',
      // The proxy this host's shell exports, and its own bypass list.
      HTTPS_PROXY: 'http://127.0.0.1:10809',
      NO_PROXY: 'corp.example',
    };
    const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let ecosystem;
    let manifestOnlyEcosystem;
    try {
      delete require.cache[require.resolve(ecosystemPath)];
      const { buildEcosystem } = require(ecosystemPath);
      ecosystem = buildEcosystem(env);
      manifestOnlyEcosystem = buildEcosystem({
        HOME: '/Users/test',
        PATH: '/safe/bin',
        OV_SUPERAGENT_CONFIG: manifestPath,
      });
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    }
    assert.deepEqual(
      ecosystem.apps.map((app) => app.name),
      ['superagent-alpha', 'superagent-beta',
        ...(capabilities.console ? ['superagent-console'] : []),
        // Compatibility entry for releases that predate the console rename.
        ...(capabilities.console && capabilities.upgrade ? ['superagent-updater'] : [])],
    );
    const [alpha, beta, consoleApp] = ecosystem.apps;
    assert.match(alpha.script, /packages[\\/]daemon[\\/]src[\\/]main\.mjs$/);
    assert.equal(alpha.env.OV_SUPERAGENT_PORT, '3738');
    assert.equal(alpha.env.OV_SUPERAGENT_TEMP_DIR, '/tmp/superagent-alpha');
    assert.equal(beta.env.OV_SUPERAGENT_TEMP_DIR, '/tmp/superagent-default');
    assert.equal(manifestOnlyEcosystem.apps[0].env.OV_SUPERAGENT_TEMP_DIR, '/tmp/superagent-alpha');
    assert.equal(manifestOnlyEcosystem.apps[1].env.OV_SUPERAGENT_TEMP_DIR, '');
    assert.equal(alpha.env.OV_SUPERAGENT_HTTP_ENABLED, 'true');
    assert.equal(alpha.env.OV_SUPERAGENT_LARK_PROFILE, 'cli_alpha');
    assert.equal(alpha.env.LARKSUITE_CLI_PROFILE, 'cli_alpha');
    assert.equal(alpha.env.OV_SUPERAGENT_AGENT_NAME, 'Alpha');
    assert.equal(alpha.env.OV_SUPERAGENT_UPGRADE_TARGET, 'alpha');
    assert.equal(alpha.env.OPENVIKING_CLI_CONFIG_FILE, '/Users/test/.openviking/ovcli.conf.alpha');
    // Recall is the daemon's; the plugins' own is off on every instance.
    assert.equal(alpha.env.OPENVIKING_AUTO_RECALL, '0');
    assert.equal(beta.env.OPENVIKING_AUTO_RECALL, '0');
    assert.equal(beta.env.OPENVIKING_RECALL_PEER_SCOPE, 'all');
    assert.equal(alpha.env.OPENVIKING_AUTO_CAPTURE, '0');
    assert.equal(alpha.env.OPENVIKING_PENDING_DIR, path.join('/Users/test/.ov-superagent/data/alpha', 'openviking', 'pending'));
    assert.equal(alpha.env.OV_SUPERAGENT_CODEX_MODEL, undefined);
    assert.equal(alpha.env.OV_SUPERAGENT_MODEL, 'gpt-5.6-sol');
    assert.equal(alpha.env.OV_SUPERAGENT_LOG_LEVEL, 'debug');
    assert.equal(alpha.env.OV_SUPERAGENT_DRY_RUN, 'false');
    assert.equal(alpha.env.ARK_API_KEY, 'system-only-secret');
    // A proxy exported where ovsa runs reaches every app, with the switch
    // Node's fetch needs and loopback kept out of it.
    assert.equal(alpha.env.HTTPS_PROXY, 'http://127.0.0.1:10809');
    assert.equal(alpha.env.NO_PROXY, 'corp.example,localhost,127.0.0.1,::1');
    assert.equal(alpha.env.NODE_USE_ENV_PROXY, '1');
    assert.equal(manifestOnlyEcosystem.apps[0].env.HTTPS_PROXY, undefined);
    assert.equal(manifestOnlyEcosystem.apps[0].env.NODE_USE_ENV_PROXY, undefined);
    assert.equal(beta.env.OV_SUPERAGENT_LARK_PROFILE, 'cli_beta');
    assert.equal(beta.env.OV_SUPERAGENT_MODEL, 'claude:sonnet');
    assert.equal(alpha.env.OV_SUPERAGENT_OV_SKILL_RECALL, 'false');
    assert.equal(beta.env.OV_SUPERAGENT_OV_SKILL_RECALL, 'true');
    assert.equal(beta.env.OV_SUPERAGENT_CODEX_MODEL, undefined);
    if (capabilities.console) {
      assert.equal(consoleApp.env.HTTPS_PROXY, 'http://127.0.0.1:10809');
      assert.equal(consoleApp.env.NODE_USE_ENV_PROXY, '1');
      assert.match(consoleApp.script, /packages[\\/]console[\\/]src[\\/]main\.mjs$/);
      // POSIX names a socket file; Windows has none, so the same install
      // directory maps to one stable named pipe the CLI derives too.
      assert.ok(
        /updater\.sock$/.test(consoleApp.env.OV_SUPERAGENT_CONSOLE_SOCKET)
        || consoleApp.env.OV_SUPERAGENT_CONSOLE_SOCKET.startsWith('\\\\.\\pipe\\superagent-updater-'),
        consoleApp.env.OV_SUPERAGENT_CONSOLE_SOCKET,
      );
      assert.equal(consoleApp.env.OV_SUPERAGENT_CONFIG, manifestPath);
      assert.equal(consoleApp.env.OV_SUPERAGENT_LOG_LEVEL, 'debug');
      assert.equal(consoleApp.env.ARK_API_KEY, 'system-only-secret');
      assert.equal(consoleApp.env.OV_SUPERAGENT_DRY_RUN, undefined);
    }
    const [manifestOnlyAlpha, , manifestOnlyConsole] = manifestOnlyEcosystem.apps;
    assert.equal(manifestOnlyAlpha.env.OV_SUPERAGENT_LOG_LEVEL, 'info');
    assert.equal(manifestOnlyAlpha.env.OV_SUPERAGENT_DRY_RUN, 'false');
    if (capabilities.console) {
      assert.equal(manifestOnlyConsole.env.OV_SUPERAGENT_LOG_LEVEL, undefined);
      assert.equal(manifestOnlyConsole.env.OV_SUPERAGENT_DRY_RUN, undefined);
      // The console reads its targets from the manifest per request, not a list
      // frozen into its environment at start.
      assert.equal(consoleApp.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON, undefined);
      assert.equal(consoleApp.wait_ready, true);
    } else {
      assert.equal(consoleApp, undefined);
      assert.equal(manifestOnlyConsole, undefined);
    }
    const legacyConsole = ecosystem.apps.find((app) => app.name === 'superagent-updater');
    if (capabilities.console && capabilities.upgrade) {
      assert.deepEqual(legacyConsole, { ...consoleApp, name: 'superagent-updater' });
    } else {
      assert.equal(legacyConsole, undefined);
    }
    assert.equal(alpha.wait_ready, true);
    assert.equal(beta.wait_ready, true);
  });

  it('keeps the console independent from daemon source code', () => {
    const consoleSource = sourceFiles(path.join(root, 'packages', 'console', 'src'))
      .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    assert.doesNotMatch(consoleSource, /packages\/daemon|store\.mjs|lark\.mjs/);
  });

  it('runs all package test suites from the root command', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.match(manifest.scripts.test, /packages\/daemon\/test\/\*\.test\.mjs/);
    assert.match(manifest.scripts.test, /packages\/console\/test\/\*\.test\.mjs/);
    assert.match(manifest.scripts.test, /packages\/cli\/test\/\*\.test\.mjs/);
  });

  it('allows exact sibling operations, and self control only at the owner\'s request', () => {
    const prompt = fs.readFileSync(
      path.join(root, 'packages', 'daemon', 'agent', 'mechanisms.md'),
      'utf8',
    );
    assert.match(prompt, /ends the operation in progress, so do it only when the owner/);
    assert.match(prompt, /The usual self-update is `ovsa upgrade \{\{OV_SUPERAGENT_UPGRADE_TARGET\}\}`/);
    assert.match(prompt, /installs the latest published release/);
    assert.match(prompt, /Manage another named instance only when directly asked, after verifying that it is not the one you run in/);
    assert.match(prompt, /never use broad PM2 selectors or touch unrelated applications/);
  });
});
