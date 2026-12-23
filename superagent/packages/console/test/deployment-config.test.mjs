// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import nodeTest from 'node:test';
import { cleanPm2ControlEnv } from '../src/pm2.mjs';
// The Windows preview does not ship the console (docs/windows.md), so its
// suite has no Windows behavior to measure. Keep the same cases for POSIX.
const test = (name, ...rest) => {
  const fn = rest.pop();
  const options = typeof rest[0] === 'object' && rest[0] !== null ? rest[0] : {};
  const skip = process.platform === 'win32' ? 'the Windows preview does not ship the console' : false;
  return nodeTest(name, { ...options, ...(skip ? { skip } : {}) }, fn);
};

const require = createRequire(import.meta.url);
const {
  applyDeploymentAgentEnv,
  PRIVACY_CONSENT_VERSION,
  deploymentDaemonEnvOverrides,
  applyDeploymentDaemonEnv,
  loadDeploymentManifest,
  resolveDeploymentManifestPath,
  resolveSecretsFilePath,
  resolvedDeploymentDaemonEnv,
  selectDeploymentAgent,
} = require('../../../deployment-config.cjs');

function validManifest() {
  return {
    version: 1,
    defaultInstance: 'beta',
    env: {
      OV_SUPERAGENT_LOG_LEVEL: 'info',
      OV_SUPERAGENT_DRY_RUN: 'false',
      OV_SUPERAGENT_TRAEX_EFFORT: 'medium',
      OV_SUPERAGENT_IGNORED_SENDER_IDS: '',
    },
    agents: [
      {
        id: 'alpha',
        displayName: 'Alpha',
        profile: 'cli_alpha',
        port: 3738,
        dataDir: '/srv/superagent/data/alpha',
        workspace: '/srv/superagent/workspaces/alpha',
        ovConfig: '/srv/superagent/ov/alpha.json',
        model: 'gpt-5.6-sol',
      },
      {
        id: 'beta',
        displayName: 'Beta',
        profile: 'cli_beta',
        port: 3740,
        dataDir: '/srv/superagent/data/beta',
        workspace: '/srv/superagent/workspaces/beta',
        ovConfig: '/srv/superagent/ov/beta.json',
        model: 'gpt-5.6-sol',
      },
      {
        id: 'gamma',
        displayName: 'Gamma',
        profile: 'cli_gamma',
        port: 3741,
        dataDir: '/srv/superagent/data/gamma',
        workspace: '/srv/superagent/workspaces/gamma',
        ovConfig: '/srv/superagent/ov/gamma.json',
        model: 'gpt-5.6-sol',
      },
    ],
  };
}

function withManifest(value, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-deployment-'));
  const manifestPath = path.join(directory, 'config.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(value, null, 2)}\n`);
  try {
    return callback(manifestPath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('loads any number of agents from one absolute deployment manifest', () => {
  const value = validManifest();
  value.agents[0].primaryRuntime = 'copilot';
  value.agents[0].fallbackRuntime = 'droid';
  value.agents[0].fallbackReturnAfterMs = 600_000;
  withManifest(value, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    const env = { OV_SUPERAGENT_PRIMARY_RUNTIME: 'claude' };
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_PRIMARY_RUNTIME, 'copilot');
    assert.equal(env.OV_SUPERAGENT_FALLBACK_RUNTIME, 'droid');
    assert.equal(env.OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS, '600000');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_PRIMARY_RUNTIME, undefined);
    assert.equal(env.OV_SUPERAGENT_FALLBACK_RUNTIME, undefined);
  });
  withManifest(validManifest(), (manifestPath) => {
    const deployment = loadDeploymentManifest({
      OV_SUPERAGENT_CONFIG: manifestPath,
    });

    assert.equal(deployment.version, 1);
    assert.equal(deployment.defaultInstance, 'beta');
    assert.deepEqual(deployment.env, {
      OV_SUPERAGENT_LOG_LEVEL: 'info',
      OV_SUPERAGENT_DRY_RUN: 'false',
      OV_SUPERAGENT_TRAEX_EFFORT: 'medium',
      OV_SUPERAGENT_IGNORED_SENDER_IDS: '',
    });
    assert.deepEqual(deployment.agents.map(({ id }) => id), ['alpha', 'beta', 'gamma']);
    assert.equal(selectDeploymentAgent(deployment).id, 'beta');
    assert.equal(selectDeploymentAgent(deployment, 'gamma').profile, 'cli_gamma');
  });
});

test('accepts Qoder as primary and fallback runtime and forwards both to the daemon', () => {
  const value = validManifest();
  value.agents[0].model = 'qoder:auto';
  value.agents[0].primaryRuntime = 'qoder';
  value.agents[0].fallbackRuntime = 'qoder';
  withManifest(value, manifestPath => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    const env = {};
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_PRIMARY_RUNTIME, 'qoder');
    assert.equal(env.OV_SUPERAGENT_FALLBACK_RUNTIME, 'qoder');
  });
});

test('passes timer storage selection from the manifest into the daemon environment', () => {
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_TIMER_STORAGE = 'sqlite';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    const env = {};
    applyDeploymentDaemonEnv(env, deployment);
    assert.equal(env.OV_SUPERAGENT_TIMER_STORAGE, 'sqlite');
    assert.equal(resolvedDeploymentDaemonEnv(deployment, { OV_SUPERAGENT_TIMER_STORAGE: 'ov' }).OV_SUPERAGENT_TIMER_STORAGE, 'ov');
  });
});

test('passes OV_SUPERAGENT_COMPACT_TOOLS from the manifest and shell into the daemon environment', () => {
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_COMPACT_TOOLS = '0';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.ignoredFields, []);
    const env = {};
    applyDeploymentDaemonEnv(env, deployment);
    assert.equal(env.OV_SUPERAGENT_COMPACT_TOOLS, '0');
    const shell = cleanPm2ControlEnv({ HOME: os.homedir(), OV_SUPERAGENT_COMPACT_TOOLS: '1' });
    assert.equal(resolvedDeploymentDaemonEnv(deployment, shell).OV_SUPERAGENT_COMPACT_TOOLS, '1');
  });
});

test('DF_BASH_SANDBOX reaches the daemon from the manifest and the shell that runs ovsa', () => {
  const manifest = validManifest();
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.equal(resolvedDeploymentDaemonEnv(deployment, {}).DF_BASH_SANDBOX, undefined);
    const shell = cleanPm2ControlEnv({ HOME: os.homedir(), DF_BASH_SANDBOX: '1' });
    assert.equal(resolvedDeploymentDaemonEnv(deployment, shell).DF_BASH_SANDBOX, '1');
  });
  manifest.env.DF_BASH_SANDBOX = '1';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.ignoredFields, []);
    assert.equal(resolvedDeploymentDaemonEnv(deployment, {}).DF_BASH_SANDBOX, '1');
  });
});

test('preserves Qoder site, CLI overrides and config homes across managed daemon restarts', () => {
  const value = validManifest();
  const settings = {
    OV_SUPERAGENT_QODER_SITE: 'global', QODER_BIN: '/opt/qoder/bin/qodercli',
    QODERCLI_PATH: '/opt/qoder/alternate', QODER_CONFIG_DIR: '/srv/qoder/global',
    QODERCN_CONFIG_DIR: '/srv/qoder/cn',
    OV_SUPERAGENT_QODER_MCP_CONFIG: '/srv/qoder/mcp.json',
  };
  Object.assign(value.env, settings);
  withManifest(value, manifestPath => {
    const source = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(source);
    assert.deepEqual(deployment.ignoredFields, []);
    const started = {};
    applyDeploymentDaemonEnv(started, deployment, source);
    for (const [key, expected] of Object.entries(settings)) assert.equal(started[key], expected, key);
    const restarted = resolvedDeploymentDaemonEnv(deployment, started);
    for (const [key, expected] of Object.entries(settings)) assert.equal(restarted[key], expected, key);
    const overrides = { ...source, OV_SUPERAGENT_QODER_SITE: 'cn', QODER_BIN: '/custom/qoderclicn' };
    assert.equal(resolvedDeploymentDaemonEnv(deployment, overrides).QODER_BIN, '/custom/qoderclicn');
    assert.equal(deploymentDaemonEnvOverrides(overrides).OV_SUPERAGENT_QODER_SITE, 'cn');
  });
});

test('folds a retired per-runtime model variable into the model of an instance on that runtime', () => {
  const value = validManifest();
  value.agents[0].model = 'agy';
  value.agents[1].model = 'qcn:';
  value.agents[2].model = 'codex:';
  Object.assign(value.env, {
    OV_SUPERAGENT_AGY_MODEL: 'gemini-3.8-flash-high',
    OV_SUPERAGENT_QODER_MODEL: 'auto',
    // No instance runs Claude; config.example.json used to carry an empty one.
    OV_SUPERAGENT_CLAUDE_MODEL: 'opus',
    OV_SUPERAGENT_PI_MODEL: '',
  });
  withManifest(value, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.agents.map((agent) => agent.model), ['agy:gemini-3.8-flash-high', 'qcn:auto', 'codex:']);
    assert.deepEqual(deployment.migratedFields.map(({ field, key, to }) => [field, key, to]), [
      ['agents[0].model', 'OV_SUPERAGENT_AGY_MODEL', 'agy:gemini-3.8-flash-high'],
      ['agents[1].model', 'OV_SUPERAGENT_QODER_MODEL', 'qcn:auto'],
    ]);
    assert.deepEqual([...deployment.ignoredFields].sort(), ['env.OV_SUPERAGENT_CLAUDE_MODEL', 'env.OV_SUPERAGENT_PI_MODEL']);
    // The daemon reads the model only from OV_SUPERAGENT_MODEL now.
    assert.equal(resolvedDeploymentDaemonEnv(deployment, {}).OV_SUPERAGENT_AGY_MODEL, undefined);
    const env = {};
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_MODEL, 'agy:gemini-3.8-flash-high');
  });
  // A model that already names one, or a primaryRuntime that picks another
  // runtime, is left as it is.
  value.agents[0].model = 'agy:gemini-3.8-flash-low';
  value.agents[1].model = 'qoder';
  value.agents[1].primaryRuntime = 'codex';
  withManifest(value, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.agents.map((agent) => agent.model), ['agy:gemini-3.8-flash-low', 'qoder', 'codex:']);
    assert.deepEqual(deployment.migratedFields, []);
    assert.deepEqual([...deployment.ignoredFields].sort(), [
      'env.OV_SUPERAGENT_AGY_MODEL', 'env.OV_SUPERAGENT_CLAUDE_MODEL', 'env.OV_SUPERAGENT_PI_MODEL', 'env.OV_SUPERAGENT_QODER_MODEL',
    ]);
  });
});

test('the retired model variables recognise the runtime spellings the catalogue does', async () => {
  const { RUNTIME_ALIASES, getRuntimeDefinition } = await import('../../daemon/src/runtime-catalog.mjs');
  const { RETIRED_MODEL_RUNTIME_ALIASES, RETIRED_RUNTIME_MODEL_ENV } = require('../../../deployment-config.cjs');
  assert.deepEqual(Object.keys(RETIRED_MODEL_RUNTIME_ALIASES), Object.keys(RETIRED_RUNTIME_MODEL_ENV));
  for (const [runtime, aliases] of Object.entries(RETIRED_MODEL_RUNTIME_ALIASES)) {
    const qualifiers = Object.keys(RUNTIME_ALIASES).filter((alias) => RUNTIME_ALIASES[alias] === runtime);
    assert.deepEqual([...aliases].sort(), qualifiers.sort(), runtime);
    // Every spelling also names the runtime alone, except `claude`.
    const direct = getRuntimeDefinition(runtime).directAliases;
    assert.deepEqual([...direct].sort(), runtime === 'claude' ? [] : [...aliases].sort(), runtime);
  }
});

test('loads Qoder tokens from secrets.env on restart and keeps them out of manifest env', () => {
  const value = validManifest();
  value.env.QODER_PERSONAL_ACCESS_TOKEN = 'manifest-token-is-ignored';
  value.env.QODERCN_PERSONAL_ACCESS_TOKEN = 'manifest-token-is-ignored';
  withManifest(value, manifestPath => {
    const secretsPath = path.join(path.dirname(manifestPath), 'secrets.env');
    fs.writeFileSync(secretsPath, 'QODER_PERSONAL_ACCESS_TOKEN=global-test-token\nQODERCN_PERSONAL_ACCESS_TOKEN=cn-test-token\n', { mode: 0o600 });
    const source = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_SECRETS_FILE: secretsPath };
    const deployment = loadDeploymentManifest(source);
    assert.deepEqual([...deployment.ignoredFields].sort(), ['env.QODERCN_PERSONAL_ACCESS_TOKEN', 'env.QODER_PERSONAL_ACCESS_TOKEN'].sort());
    assert.equal(deployment.env.QODER_PERSONAL_ACCESS_TOKEN, undefined);
    const restored = resolvedDeploymentDaemonEnv(deployment, source);
    assert.equal(restored.QODER_PERSONAL_ACCESS_TOKEN, 'global-test-token');
    assert.equal(restored.QODERCN_PERSONAL_ACCESS_TOKEN, 'cn-test-token');
    assert.equal(deploymentDaemonEnvOverrides(source).QODER_PERSONAL_ACCESS_TOKEN, 'global-test-token');
    assert.equal(resolvedDeploymentDaemonEnv(deployment, { ...source, QODER_PERSONAL_ACCESS_TOKEN: 'shell-token' }).QODER_PERSONAL_ACCESS_TOKEN, 'shell-token');
  });
});

test('defaults the manifest path under HOME and accepts an explicit absolute override', () => {
  assert.equal(
    resolveDeploymentManifestPath({ HOME: '/Users/test' }),
    '/Users/test/.ov-superagent/config.json',
  );
  assert.equal(resolveDeploymentManifestPath({
    HOME: '/Users/test',
    OV_SUPERAGENT_CONFIG: '/srv/lark/config.json',
  }), '/srv/lark/config.json');
  assert.throws(
    () => resolveDeploymentManifestPath({ HOME: 'relative' }),
    /HOME must be an absolute path/,
  );
});

test('passes the temporary directory through deployment and supports isolated instance overrides', () => {
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_TEMP_DIR = '/tmp/superagent-default';
  manifest.agents[0].tempDir = '/tmp/superagent-alpha';
  manifest.agents[1].tempDir = '/tmp/superagent-beta';
  withManifest(manifest, (manifestPath) => {
    const sourceEnv = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(sourceEnv);
    assert.deepEqual(deployment.ignoredFields, []);
    assert.equal(deploymentDaemonEnvOverrides({ ...sourceEnv, OV_SUPERAGENT_TEMP_DIR: '/tmp/from-shell' }).OV_SUPERAGENT_TEMP_DIR, '/tmp/from-shell');
    for (const [id, expected] of [['alpha', '/tmp/superagent-alpha'], ['beta', '/tmp/superagent-beta'], ['gamma', '/tmp/superagent-default']]) {
      const env = { ...sourceEnv };
      applyDeploymentDaemonEnv(env, deployment);
      applyDeploymentAgentEnv(env, deployment, id);
      assert.equal(env.OV_SUPERAGENT_TEMP_DIR, expected);
      assert.equal(env.OV_SUPERAGENT_DATA_DIR, `/srv/superagent/data/${id}`);
    }
    assert.equal(resolvedDeploymentDaemonEnv(deployment, { OV_SUPERAGENT_TEMP_DIR: '/tmp/from-shell' }).OV_SUPERAGENT_TEMP_DIR, '/tmp/from-shell');
  });
  manifest.agents[1].tempDir = '/tmp/superagent-alpha';
  withManifest(manifest, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /storage paths overlap/);
  });
  manifest.agents[1].tempDir = 'relative/tmp';
  withManifest(manifest, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /tempDir must be an absolute path/);
  });
});

test('system environment overrides manifest daemon env while agent identity stays pinned', () => {
  withManifest(validManifest(), (manifestPath) => {
    const env = {
      HOME: '/Users/test',
      OV_SUPERAGENT_CONFIG: manifestPath,
      OV_SUPERAGENT_LOG_LEVEL: 'debug',
      ARK_API_KEY: 'system-only-secret',
      OV_SUPERAGENT_PORT: '9999',
      OV_SUPERAGENT_LARK_PROFILE: 'wrong',
    };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentDaemonEnv(env, deployment);
    applyDeploymentAgentEnv(env, deployment, 'alpha');

    assert.equal(env.OV_SUPERAGENT_LOG_LEVEL, 'debug');
    assert.equal(env.OV_SUPERAGENT_DRY_RUN, 'false');
    assert.equal(env.OV_SUPERAGENT_IGNORED_SENDER_IDS, '');
    assert.equal(env.ARK_API_KEY, 'system-only-secret');
    assert.equal(env.OV_SUPERAGENT_PORT, '3738');
    assert.equal(env.OV_SUPERAGENT_LARK_PROFILE, 'cli_alpha');
  });
});

test('deployment manifest accepts the timer occurrence check delay env', () => {
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS = '120000';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.ignoredFields, []);
    assert.equal(deployment.env.OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS, '120000');
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    applyDeploymentDaemonEnv(env, deployment);
    assert.equal(env.OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS, '120000');
  });
});

test('deployment manifest passes the worker slot counts and the onboarding switch to every instance', () => {
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_WORKER_SLOTS = '8';
  manifest.env.OV_SUPERAGENT_WORKER_RESERVED_SLOTS = '2';
  manifest.env.OV_SUPERAGENT_ONBOARDING = 'off';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.ignoredFields, []);
    for (const id of ['alpha', 'beta']) {
      const env = { OV_SUPERAGENT_CONFIG: manifestPath };
      applyDeploymentDaemonEnv(env, deployment);
      applyDeploymentAgentEnv(env, deployment, id);
      assert.equal(env.OV_SUPERAGENT_WORKER_SLOTS, '8');
      assert.equal(env.OV_SUPERAGENT_WORKER_RESERVED_SLOTS, '2');
      assert.equal(env.OV_SUPERAGENT_ONBOARDING, 'off');
    }
  });
});

test('falls back to a secrets file for daemon-wide secrets missing from the environment', () => {
  withManifest(validManifest(), (manifestPath) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-secrets-'));
    const secretsPath = path.join(directory, 'secrets.env');
    fs.writeFileSync(secretsPath, '# comment\nARK_API_KEY=from-file-secret\nOTHER=ignored\n');
    try {
      const env = {
        HOME: '/Users/test',
        OV_SUPERAGENT_CONFIG: manifestPath,
        OV_SUPERAGENT_SECRETS_FILE: secretsPath,
      };
      const deployment = loadDeploymentManifest(env);
      applyDeploymentDaemonEnv(env, deployment);
      assert.equal(env.ARK_API_KEY, 'from-file-secret');
      assert.equal(deploymentDaemonEnvOverrides(env).ARK_API_KEY, 'from-file-secret');
      assert.equal(env.OTHER, undefined);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('the secrets file can carry a Pi provider key', () => {
  withManifest(validManifest(), (manifestPath) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-secrets-'));
    const secretsPath = path.join(directory, 'secrets.env');
    fs.writeFileSync(secretsPath, 'OPENAI_API_KEY=sk-test\nANTHROPIC_API_KEY=ak-test\n');
    try {
      const env = {
        HOME: '/Users/test',
        OV_SUPERAGENT_CONFIG: manifestPath,
        OV_SUPERAGENT_SECRETS_FILE: secretsPath,
      };
      const deployment = loadDeploymentManifest(env);
      applyDeploymentDaemonEnv(env, deployment);
      assert.equal(env.OPENAI_API_KEY, 'sk-test');
      assert.equal(env.ANTHROPIC_API_KEY, 'ak-test');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('the environment still wins over the secrets file', () => {
  withManifest(validManifest(), (manifestPath) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-secrets-'));
    const secretsPath = path.join(directory, 'secrets.env');
    fs.writeFileSync(secretsPath, 'ARK_API_KEY=from-file-secret\n');
    try {
      const env = {
        HOME: '/Users/test',
        OV_SUPERAGENT_CONFIG: manifestPath,
        OV_SUPERAGENT_SECRETS_FILE: secretsPath,
        ARK_API_KEY: 'from-shell-env',
      };
      const deployment = loadDeploymentManifest(env);
      applyDeploymentDaemonEnv(env, deployment);
      assert.equal(env.ARK_API_KEY, 'from-shell-env');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('a missing secrets file is not an error', () => {
  withManifest(validManifest(), (manifestPath) => {
    const env = {
      HOME: '/Users/test',
      OV_SUPERAGENT_CONFIG: manifestPath,
      OV_SUPERAGENT_SECRETS_FILE: '/no/such/file/secrets.env',
    };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentDaemonEnv(env, deployment);
    assert.equal(env.ARK_API_KEY, undefined);
  });
});

test('manifest env passes on only the daemon-wide allowlist and drops every other key', () => {
  const dropped = [
    ['reserved identity', 'OV_SUPERAGENT_LARK_PROFILE', 'cli_wrong'],
    ['reserved control plane', 'OV_SUPERAGENT_CONSOLE_SOCKET', '/tmp/wrong'],
    ['system-only secret', 'ARK_API_KEY', 'must-not-live-in-manifest'],
    ['removed Codex model', 'OV_SUPERAGENT_CODEX_MODEL', 'gpt-5.6-sol'],
    ['retired history cap', 'OV_SUPERAGENT_COGNITION_MAX_CHARS', '120000'],
    ['unknown key', 'UNRELATED_SETTING', 'value'],
  ];
  for (const [name, key, value] of dropped) {
    const manifest = validManifest();
    manifest.env[key] = value;
    withManifest(manifest, (manifestPath) => {
      const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
      assert.deepEqual(deployment.ignoredFields, [`env.${key}`], name);
      assert.equal(Object.hasOwn(deployment.env, key), false, name);
      const processEnv = resolvedDeploymentDaemonEnv(deployment, { OV_SUPERAGENT_SECRETS_FILE: '/no/such/file/secrets.env' });
      assert.equal(Object.hasOwn(processEnv, key), false, name);
    });
  }
  const manifest = validManifest();
  manifest.env.OV_SUPERAGENT_HISTORY_LIMIT = 30;
  withManifest(manifest, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /env\.OV_SUPERAGENT_HISTORY_LIMIT must be a string/);
  });
});

test('ignores and reports unknown manifest fields at every level', () => {
  const manifest = validManifest();
  manifest.instances = [];
  manifest.agents[0].alias = 'old-name';
  manifest.agents[0].meetingAudio = { pythonCommand: '/usr/bin/python3' };
  manifest.agents[1].connectors = ['lark', 'email'];
  manifest.agents[1].emailAccounts = [{ id: 'email-gmail', config: '/srv/superagent/secrets/beta-gmail.json', label: 'Gmail' }];
  manifest.env.OV_SUPERAGENT_COGNITION_MAX_CHARS = '120000';
  withManifest(manifest, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(deployment.ignoredFields, [
      'instances',
      'env.OV_SUPERAGENT_COGNITION_MAX_CHARS',
      'agents[0].alias',
      'agents[0].meetingAudio',
      'agents[1].emailAccounts[0].label',
    ]);
    const alpha = selectDeploymentAgent(deployment, 'alpha');
    assert.equal(Object.hasOwn(alpha, 'alias'), false);
    assert.deepEqual(selectDeploymentAgent(deployment, 'beta').emailAccounts, [
      { id: 'email-gmail', config: '/srv/superagent/secrets/beta-gmail.json' },
    ]);
  });
  withManifest(validManifest(), (manifestPath) => {
    assert.deepEqual(loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }).ignoredFields, []);
  });
});

test('foreground selection defaults to defaultInstance and pins every identity boundary', () => {
  withManifest(validManifest(), (manifestPath) => {
    const env = {
      OV_SUPERAGENT_CONFIG: manifestPath,
    };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentAgentEnv(env, deployment);

    assert.deepEqual({
      id: env.OV_SUPERAGENT_INSTANCE_ID,
      target: env.OV_SUPERAGENT_UPGRADE_TARGET,
      name: env.OV_SUPERAGENT_AGENT_NAME,
      profile: env.OV_SUPERAGENT_LARK_PROFILE,
      cliProfile: env.LARKSUITE_CLI_PROFILE,
      port: env.OV_SUPERAGENT_PORT,
      dataDir: env.OV_SUPERAGENT_DATA_DIR,
      workspace: env.OV_SUPERAGENT_WORKSPACE,
      ovConfig: env.OPENVIKING_CLI_CONFIG_FILE,
      model: env.OV_SUPERAGENT_MODEL,
    }, {
      id: 'beta',
      target: 'beta',
      name: 'Beta',
      profile: 'cli_beta',
      cliProfile: 'cli_beta',
      port: '3740',
      dataDir: '/srv/superagent/data/beta',
      workspace: '/srv/superagent/workspaces/beta',
      ovConfig: '/srv/superagent/ov/beta.json',
      model: 'gpt-5.6-sol',
    });
    assert.equal(env.OV_SUPERAGENT_CODEX_MODEL, undefined);
  });
});

test('DWS host login reuse is explicit and belongs to the selected instance', () => {
  const manifest = validManifest();
  manifest.agents[0].dwsAuthMode = 'shared';
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_DWS_AUTH_MODE, 'shared');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_DWS_AUTH_MODE, 'isolated');
  });
});

test('starts an external connector program and can make it the primary channel', () => {
  const manifest = validManifest();
  const external = { id: 'mattermost', command: '/usr/local/bin/ovsa-mattermost', args: ['--once'] };
  Object.assign(manifest.agents[1], {
    channel: 'mattermost',
    connectors: ['mattermost'],
    externalConnectors: [external],
    profile: undefined,
  });
  delete manifest.agents[1].profile;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(env);
    const agent = selectDeploymentAgent(deployment);
    assert.equal(agent.channel, 'mattermost');
    assert.deepEqual(agent.connectors, ['mattermost']);
    assert.deepEqual(agent.externalConnectors, [{ ...external, prompt: null }]);
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_CHANNEL, 'mattermost');
    assert.equal(env.OV_SUPERAGENT_CONNECTORS_JSON, '["mattermost"]');
    assert.deepEqual(JSON.parse(env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON), [{ ...external, prompt: null }]);
  });
  for (const [name, mutate, error] of [
    ['built-in id', (agent) => { agent.externalConnectors = [{ id: 'lark', command: '/bin/true' }]; }, /built-in/],
    ['reserved id', (agent) => {
      agent.externalConnectors = [{ id: 'timer', command: '/bin/true' }];
      agent.connectors = ['timer'];
      agent.channel = 'timer';
      delete agent.profile;
    }, /reserved/],
    ['missing prompt', (agent) => {
      agent.externalConnectors = [{ ...external, prompt: '/no/such/ovsa-prompt.md' }];
      agent.connectors = ['mattermost'];
      agent.channel = 'mattermost';
      delete agent.profile;
    }, /does not exist/],
    ['relative command', (agent) => { agent.externalConnectors = [{ id: 'discord', command: 'ovsa-discord' }]; agent.connectors = ['lark', 'discord']; }, /absolute path/],
    ['unused program', (agent) => { agent.externalConnectors = [{ id: 'discord', command: '/usr/local/bin/ovsa-discord' }]; }, /not listed/],
  ]) {
    const next = validManifest();
    mutate(next.agents[1]);
    withManifest(next, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), error, name);
    });
  }
});

test('connects mailboxes only together with the email connector, each account file once', () => {
  const manifest = validManifest();
  const mailboxes = [{ id: 'email-gmail', config: '/srv/superagent/secrets/beta-gmail.json' }, { id: 'email-qq', config: '/srv/superagent/secrets/beta-qq.json' }];
  manifest.agents[1].connectors = ['email', 'lark'];
  manifest.agents[1].emailAccounts = mailboxes;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON: '[]' };
    const deployment = loadDeploymentManifest(env);
    // A mailbox is never the primary IM, wherever it is listed.
    assert.equal(selectDeploymentAgent(deployment).channel, 'lark');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_CONNECTORS_JSON, '["email","lark"]');
    assert.deepEqual(JSON.parse(env.OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON), mailboxes);
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(env.OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON, undefined);
  });
  for (const [mutate, error] of [
    [(agent) => { agent.connectors = ['lark', 'email']; }, /emailAccounts and the email connector must be configured together/],
    [(agent) => { agent.emailAccounts = mailboxes; }, /emailAccounts and the email connector must be configured together/],
    [(agent) => { agent.connectors = ['lark', 'email']; agent.emailAccounts = [mailboxes[0], { ...mailboxes[1], id: 'email-gmail' }]; }, /two mailboxes called email-gmail/],
    [(agent) => { agent.connectors = ['lark', 'email']; agent.emailAccounts = [{ ...mailboxes[0], id: 'Gmail' }]; }, /must be email-<name>/],
    [(agent) => { agent.connectors = ['lark', 'email']; agent.emailAccounts = [mailboxes[0], { ...mailboxes[1], config: mailboxes[0].config }]; }, /duplicate email account file/],
  ]) {
    const broken = validManifest();
    mutate(broken.agents[1]);
    withManifest(broken, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), error);
    });
  }
});


test('OV memory is the daemon\'s; per-line search and Skill push are opt-in; any OV plugin that loads stays inert; no Lark profile for Weixin', () => {
  const manifest = validManifest();
  manifest.agents[1].ovAutoRecall = true;
  manifest.agents[1].ovSkillRecall = true;
  // Retired options: ignored, never an error.
  manifest.agents[1].ovRecallScope = 'actor';
  manifest.agents[1].ovRemember = true;
  manifest.agents[2].channel = 'weixin';
  manifest.agents[2].connectors = ['weixin'];
  delete manifest.agents[2].profile;
  withManifest(manifest, (manifestPath) => {
    const env = {
      OV_SUPERAGENT_CONFIG: manifestPath,
      OPENVIKING_CLI_CONFIG_FILE: '/stale/ovcli.conf',
      OV_SUPERAGENT_LARK_PROFILE: 'stale',
      LARKSUITE_CLI_PROFILE: 'stale',
    };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovAutoRecall, false);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovSkillRecall, false);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OPENVIKING_CLI_CONFIG_FILE, '/srv/superagent/ov/alpha.json');
    assert.equal(env.OPENVIKING_MEMORY_ENABLED, '0');
    assert.equal(env.OPENVIKING_AUTO_RECALL, '0');
    assert.equal(env.OV_SUPERAGENT_OV_AUTO_RECALL, 'false');
    assert.equal(env.OV_SUPERAGENT_OV_SKILL_RECALL, 'false');
    assert.equal(env.OV_SUPERAGENT_OV_RECALL_SCOPE, undefined);
    assert.equal(env.OV_SUPERAGENT_OV_REMEMBER, undefined);
    // OpenViking SuperAgent owns OV: a plugin that loads anyway writes and recalls nothing.
    assert.equal(env.OPENVIKING_AUTO_CAPTURE, '0');
    assert.equal(env.OPENVIKING_AUTO_COMMIT_ON_COMPACT, '0');
    assert.equal(env.OPENVIKING_TAKEOVER, '0');
    assert.equal(env.OPENVIKING_WORKSPACE_PEER, '0');
    assert.equal(env.OPENVIKING_RECALL_PEER_SCOPE, 'all');
    // Plugin state and queued writes stay inside this instance.
    assert.equal(env.OPENVIKING_HOME, '/srv/superagent/data/alpha/openviking');
    assert.equal(env.OPENVIKING_STATE_DIR, '/srv/superagent/data/alpha/openviking/state');
    assert.equal(env.OPENVIKING_HOOK_STATE_DIR, '/srv/superagent/data/alpha/openviking/hook-state');
    assert.equal(env.OPENVIKING_CODEX_STATE_DIR, '/srv/superagent/data/alpha/openviking/codex-plugin-state');
    assert.equal(env.OPENVIKING_PENDING_DIR, '/srv/superagent/data/alpha/openviking/pending');
    assert.equal(env.OPENVIKING_RECALL_LEDGER_DIR, '/srv/superagent/data/alpha/openviking/recall-ledger');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OPENVIKING_CLI_CONFIG_FILE, '/srv/superagent/ov/beta.json');
    assert.equal(env.OPENVIKING_MEMORY_ENABLED, '0');
    // Search on: the daemon searches (ov-recall.mjs); the plugins' own stays off.
    assert.equal(env.OPENVIKING_AUTO_RECALL, '0');
    assert.equal(env.OV_SUPERAGENT_OV_AUTO_RECALL, 'true');
    assert.equal(env.OV_SUPERAGENT_OV_SKILL_RECALL, 'true');
    assert.equal(selectDeploymentAgent(deployment, 'beta').ovRecallScope, undefined);
    assert.equal(env.OPENVIKING_PENDING_DIR, '/srv/superagent/data/beta/openviking/pending');
    assert.equal(env.LARKSUITE_CLI_PROFILE, 'cli_beta');
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(selectDeploymentAgent(deployment, 'gamma').profile, null);
    assert.equal(env.OV_SUPERAGENT_LARK_PROFILE, undefined);
    assert.equal(env.LARKSUITE_CLI_PROFILE, undefined);
  });
});

test('explicit silence, staged replies and natural writing are always on: their old switches load as ignored and pin nothing', () => {
  const manifest = validManifest();
  Object.assign(manifest.agents[0], { explicitSilence: true, stagedReplies: true, naturalWriting: true });
  Object.assign(manifest.agents[1], { explicitSilence: false, stagedReplies: false, naturalWriting: false });
  // An invalid value is no longer checked: nothing reads it.
  manifest.agents[2].stagedReplies = 1;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(env);
    assert.deepEqual(deployment.ignoredFields, [
      'agents[0].explicitSilence', 'agents[0].stagedReplies', 'agents[0].naturalWriting',
      'agents[1].explicitSilence', 'agents[1].stagedReplies', 'agents[1].naturalWriting',
      'agents[2].stagedReplies',
    ]);
    for (const id of ['alpha', 'beta', 'gamma']) {
      const agent = selectDeploymentAgent(deployment, id);
      for (const key of ['explicitSilence', 'stagedReplies', 'naturalWriting']) assert.equal(Object.hasOwn(agent, key), false, `${id}.${key}`);
      applyDeploymentAgentEnv(env, deployment, id);
      for (const name of ['OV_SUPERAGENT_EXPLICIT_SILENCE', 'OV_SUPERAGENT_STAGED_REPLIES', 'OV_SUPERAGENT_NATURAL_WRITING']) {
        assert.equal(env[name], undefined, `${id} ${name}`);
      }
    }
  });
});

test('the legacy group switch (listen.json\'s default level) is off unless the instance turns it on, and is always pinned in the daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].groupAddressedOnly = true;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_GROUP_ADDRESSED_ONLY: 'true' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').groupAddressedOnly, false);
    assert.equal(selectDeploymentAgent(deployment, 'beta').groupAddressedOnly, true);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_GROUP_ADDRESSED_ONLY, 'false', 'the shell\'s value does not leak in');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_GROUP_ADDRESSED_ONLY, 'true');
  });
  const broken = validManifest();
  broken.agents[0].groupAddressedOnly = 'yes';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.groupAddressedOnly must be a boolean/);
  });
});

test('the listen judge gets its api defaults, is pinned per instance in the daemon env and never carries the key', () => {
  const manifest = validManifest();
  manifest.agents[0].listenJudge = { api: 'systemone', model: 'doubao-seed-2-1-lite-260915' };
  manifest.agents[1].listenJudge = { api: 'chat', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1/', apiKeyEnv: 'DEEPSEEK_API_KEY' };
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_LISTEN_JUDGE_JSON: '{"api":"shell"}' };
    const deployment = loadDeploymentManifest(env);
    assert.deepEqual({ ...selectDeploymentAgent(deployment, 'alpha').listenJudge }, {
      api: 'systemone', model: 'doubao-seed-2-1-lite-260915', baseUrl: 'https://ark.cn-beijing.volces.com/api/v1', threshold: 0.5, apiKeyEnv: 'ARK_API_KEY',
    });
    assert.deepEqual({ ...selectDeploymentAgent(deployment, 'beta').listenJudge }, {
      api: 'chat', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', threshold: 0.5, apiKeyEnv: 'DEEPSEEK_API_KEY',
      body: { thinking: { type: 'disabled' } },
    });
    assert.equal(selectDeploymentAgent(deployment, 'gamma').listenJudge, null);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(JSON.parse(env.OV_SUPERAGENT_LISTEN_JUDGE_JSON).apiKeyEnv, 'ARK_API_KEY');
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(env.OV_SUPERAGENT_LISTEN_JUDGE_JSON, undefined, 'another instance\'s or the shell\'s judge does not leak in');
  });
  // chat with nothing else named is Ark's chat API with thinking off; a body
  // in the manifest is sent instead.
  const chat = validManifest();
  chat.agents[0].listenJudge = { api: 'chat', model: 'm' };
  chat.agents[1].listenJudge = { api: 'chat', model: 'm', body: { reasoning_effort: 'minimal' } };
  withManifest(chat, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.deepEqual(JSON.parse(JSON.stringify(selectDeploymentAgent(deployment, 'alpha').listenJudge)), {
      api: 'chat', model: 'm', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', threshold: 0.5, apiKeyEnv: 'ARK_API_KEY',
      body: { thinking: { type: 'disabled' } },
    });
    assert.deepEqual(selectDeploymentAgent(deployment, 'beta').listenJudge.body, { reasoning_effort: 'minimal' });
  });
  for (const [judge, message] of [
    [{ api: 'other', model: 'm' }, /listenJudge\.api must be systemone, decisions, chat/],
    [{ api: 'systemone' }, /listenJudge\.model is required/],
    [{ api: 'systemone', model: 'm', body: {} }, /listenJudge\.body is only for api chat/],
    [{ api: 'chat', model: 'm', body: 'thinking' }, /listenJudge\.body must be an object/],
    [{ api: 'chat', model: 'm', baseUrl: 'https://example.test/v1', apiKeyEnv: 'OPENAI_API_KEY', threshold: 0.7 }, /listenJudge\.threshold is not used by api chat/],
    [{ api: 'decisions', model: 'm', threshold: 0 }, /listenJudge\.threshold must be a number above 0 and at most 1/],
    [{ api: 'decisions', model: 'm', threshold: '0.5' }, /listenJudge\.threshold must be a number/],
    [{ api: 'decisions', model: 'm', baseUrl: 'ftp://example.test/v1' }, /listenJudge\.baseUrl must be an http\(s\) URL/],
    [{ api: 'decisions', model: 'm', baseUrl: 'https://api.openai.com/v1/decisions' }, /listenJudge\.baseUrl must not end in \/decisions/],
    [{ api: 'systemone', model: 'm', apiKeyEnv: 'PATH' }, /listenJudge\.apiKeyEnv must be one of ARK_API_KEY/],
    [{ api: 'systemone', model: 'm', apiKeyEnv: 'ANTHROPIC_BASE_URL' }, /listenJudge\.apiKeyEnv must be one of/],
  ]) {
    const broken = validManifest();
    broken.agents[0].listenJudge = judge;
    withManifest(broken, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), message);
    });
  }
  // Bailian speaks System One at its own address with its own key.
  const bailian = validManifest();
  bailian.agents[0].listenJudge = { api: 'systemone', model: 'decision-model', baseUrl: 'https://ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY', threshold: 0.7 };
  withManifest(bailian, (manifestPath) => {
    const judge = selectDeploymentAgent(loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), 'alpha').listenJudge;
    assert.equal(judge.apiKeyEnv, 'DASHSCOPE_API_KEY');
    assert.equal(judge.threshold, 0.7);
  });
});

test('the scheduler is workers unless an instance picks legacy or the inbox, and is always pinned in the daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].scheduler = 'inbox';
  manifest.agents[2].scheduler = 'legacy';
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_SCHEDULER: 'inbox' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').scheduler, 'workers');
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_SCHEDULER, 'workers');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_SCHEDULER, 'inbox');
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(env.OV_SUPERAGENT_SCHEDULER, 'legacy');
  });
  const broken = validManifest();
  broken.agents[0].scheduler = 'parallel';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.scheduler must be legacy or inbox or workers/);
  });
});

test('worker profiles are validated and scoped to one instance', () => {
  const manifest = validManifest();
  const profile = { id: 'dev', runtime: 'claude', model: 'opus', description: 'Implement features', effort: 'high' };
  manifest.agents[1].workerProfiles = [profile];
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.deepEqual(JSON.parse(env.OV_SUPERAGENT_WORKER_PROFILES_JSON), [profile]);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_WORKER_PROFILES_JSON, '[]');
  });
  for (const invalid of [[profile, profile], [{ ...profile, runtime: 'opencode' }], [{ ...profile, id: 'bad id' }],
    [{ ...profile, effort: 'ultra' }], [{ ...profile, model: '--help' }], [{ ...profile, runtime: 'codex' }],
    [{ ...profile, skills: ['../etc'] }], [{ ...profile, instruction: 'typo' }]]) {
    manifest.agents[1].workerProfiles = invalid;
    withManifest(manifest, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[1\]\.workerProfiles/);
    });
  }
});

test('a task chooses its own worker unless the instance turns it off, always pinned in the daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].taskWorkerChoice = false;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_TASK_WORKER_CHOICE: 'false' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').taskWorkerChoice, true);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_TASK_WORKER_CHOICE, 'true', 'neither the shell nor another instance leaks in');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_TASK_WORKER_CHOICE, 'false');
  });
  const broken = validManifest();
  broken.agents[0].taskWorkerChoice = 'on';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.taskWorkerChoice must be a boolean/);
  });
});

test('extended OpenViking search (grep/glob) defaults on, supports env or per-agent rollback, and pins in daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].ovExtendedSearch = false;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_OV_EXTENDED_SEARCH: 'false' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovExtendedSearch, true);
    assert.equal(selectDeploymentAgent(deployment, 'beta').ovExtendedSearch, false);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_OV_EXTENDED_SEARCH, 'true', 'neither the shell nor another instance leaks in');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_OV_EXTENDED_SEARCH, 'false');
  });
  const envDisabled = validManifest();
  envDisabled.env.OV_SUPERAGENT_OV_EXTENDED_SEARCH = 'false';
  envDisabled.agents[1].ovExtendedSearch = true;
  withManifest(envDisabled, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovExtendedSearch, false);
    assert.equal(selectDeploymentAgent(deployment, 'beta').ovExtendedSearch, true);
  });
  const envEmpty = validManifest();
  envEmpty.env.OV_SUPERAGENT_OV_EXTENDED_SEARCH = '  ';
  withManifest(envEmpty, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovExtendedSearch, true);
  });
  const envBroken = validManifest();
  envBroken.env.OV_SUPERAGENT_OV_EXTENDED_SEARCH = 'maybe';
  withManifest(envBroken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /deployment manifest env\.OV_SUPERAGENT_OV_EXTENDED_SEARCH must be a boolean/);
  });
  const broken = validManifest();
  broken.agents[0].ovExtendedSearch = 'no';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.ovExtendedSearch must be a boolean/);
  });
});

test('layered OpenViking read/list defaults on, supports env or per-agent rollback, and pins in daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].ovLayeredRead = false;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_OV_LAYERED_READ: 'false' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovLayeredRead, true);
    assert.equal(selectDeploymentAgent(deployment, 'beta').ovLayeredRead, false);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_OV_LAYERED_READ, 'true');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_OV_LAYERED_READ, 'false');
  });
  const envDisabled = validManifest();
  envDisabled.env.OV_SUPERAGENT_OV_LAYERED_READ = 'false';
  envDisabled.agents[1].ovLayeredRead = true;
  withManifest(envDisabled, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovLayeredRead, false);
    assert.equal(selectDeploymentAgent(deployment, 'beta').ovLayeredRead, true);
  });
  const envEmpty = validManifest();
  envEmpty.env.OV_SUPERAGENT_OV_LAYERED_READ = '';
  withManifest(envEmpty, (manifestPath) => {
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath });
    assert.equal(selectDeploymentAgent(deployment, 'alpha').ovLayeredRead, true);
  });
  const envBroken = validManifest();
  envBroken.env.OV_SUPERAGENT_OV_LAYERED_READ = 'sometimes';
  withManifest(envBroken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /deployment manifest env\.OV_SUPERAGENT_OV_LAYERED_READ must be a boolean/);
  });
  const broken = validManifest();
  broken.agents[0].ovLayeredRead = 'no';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.ovLayeredRead must be a boolean/);
  });
});

test('mid-task updates are off unless the instance turns them on, always pinned in the daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].taskProgress = true;
  // The variables of an earlier preview of it are no instance env.
  manifest.env.OV_SUPERAGENT_TASK_PROGRESS_ENABLED = 'true';
  manifest.env.OV_SUPERAGENT_TASK_PROGRESS_INTERVAL_MS = '60000';
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_TASK_PROGRESS_ENABLED: 'true' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').taskProgress, false);
    applyDeploymentDaemonEnv(env, deployment);
    assert.equal(env.OV_SUPERAGENT_TASK_PROGRESS_INTERVAL_MS, undefined);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_TASK_PROGRESS_ENABLED, 'false', 'neither the shell nor the manifest env leaks in');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_TASK_PROGRESS_ENABLED, 'true');
  });
  const broken = validManifest();
  broken.agents[0].taskProgress = 'on';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.taskProgress must be a boolean/);
  });
});

test('Lark message access is the owner\'s unless an instance keeps to the bot\'s chats, and only a Lark instance has it', () => {
  const manifest = validManifest();
  manifest.agents[1].larkMessageAccess = 'bot';
  manifest.agents[2].channel = 'weixin';
  manifest.agents[2].connectors = ['weixin'];
  delete manifest.agents[2].profile;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_LARK_MESSAGE_ACCESS: 'bot' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').larkMessageAccess, 'owner');
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_LARK_MESSAGE_ACCESS, 'owner');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_LARK_MESSAGE_ACCESS, 'bot');
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(selectDeploymentAgent(deployment, 'gamma').larkMessageAccess, null);
    assert.equal(env.OV_SUPERAGENT_LARK_MESSAGE_ACCESS, undefined);
  });
  const wrong = validManifest();
  wrong.agents[0].larkMessageAccess = 'everyone';
  withManifest(wrong, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.larkMessageAccess must be owner or bot/);
  });
  const elsewhere = validManifest();
  elsewhere.agents[2].channel = 'weixin';
  elsewhere.agents[2].connectors = ['weixin'];
  delete elsewhere.agents[2].profile;
  elsewhere.agents[2].larkMessageAccess = 'bot';
  withManifest(elsewhere, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[2\]\.larkMessageAccess is only used by the lark connector/);
  });
});

test('the voice-message trade-offs are chosen per Lark instance and pinned in its daemon env', () => {
  const manifest = validManifest();
  Object.assign(manifest.agents[1], { larkVoiceExactDuration: true, larkVoiceFileFallback: true });
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').larkVoiceExactDuration, false);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').larkVoiceFileFallback, false);
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION, 'true');
    assert.equal(env.OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK, 'true');
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION, 'false');
    assert.equal(env.OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK, 'false');
  });
  const wrong = validManifest();
  wrong.agents[0].larkVoiceFileFallback = 'yes';
  withManifest(wrong, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.larkVoiceFileFallback must be a boolean/);
  });
  const elsewhere = validManifest();
  Object.assign(elsewhere.agents[2], { channel: 'weixin', connectors: ['weixin'], larkVoiceExactDuration: true });
  delete elsewhere.agents[2].profile;
  withManifest(elsewhere, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[2\]\.larkVoiceExactDuration is only used by the lark connector/);
  });
});

test('a bot-only instance\'s owner is pinned in its daemon env, and never leaks into another instance', () => {
  const manifest = validManifest();
  Object.assign(manifest.agents[1], { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_owner12345678' });
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_LARK_OWNER_OPEN_ID: 'ou_stale12345678' };
    const deployment = loadDeploymentManifest(env);
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_LARK_OWNER_OPEN_ID, 'ou_owner12345678');
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(selectDeploymentAgent(deployment, 'alpha').larkOwnerOpenId, null);
    assert.equal(env.OV_SUPERAGENT_LARK_OWNER_OPEN_ID, undefined);
  });
  const wrong = validManifest();
  wrong.agents[0].larkOwnerOpenId = 'someone';
  withManifest(wrong, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.larkOwnerOpenId must be a Feishu\/Lark open_id/);
  });
  const elsewhere = validManifest();
  Object.assign(elsewhere.agents[2], { channel: 'weixin', connectors: ['weixin'], larkOwnerOpenId: 'ou_owner12345678' });
  delete elsewhere.agents[2].profile;
  withManifest(elsewhere, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[2\]\.larkOwnerOpenId is only used by the lark connector/);
  });
});

test('the owner\'s privacy consent is validated, and pinned in the daemon env only for the instance that has it', () => {
  const manifest = validManifest();
  manifest.agents[1].privacyConsent = { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-02T08:00:00.000Z', capabilities: ['ownerDocs'] };
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_PRIVACY_CONSENT_JSON: '["ownerMessages"]' };
    const deployment = loadDeploymentManifest(env);
    assert.deepEqual(selectDeploymentAgent(deployment, 'beta').privacyConsent.capabilities, ['ownerDocs']);
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_PRIVACY_CONSENT_JSON, '["ownerDocs"]');
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_PRIVACY_CONSENT_JSON, undefined, 'another instance\'s consent never leaks in');
  });
  for (const [consent, error] of [
    [{ version: 1, acceptedAt: '2026-12-02T08:00:00.000Z', capabilities: ['everything'] }, /privacyConsent\.capabilities must contain unique values/],
    [{ version: 0, acceptedAt: '2026-12-02T08:00:00.000Z', capabilities: [] }, /privacyConsent\.version must be a positive integer/],
    [{ version: 1, acceptedAt: 'yesterday', capabilities: [] }, /privacyConsent\.acceptedAt must be an ISO date/],
  ]) {
    const wrong = validManifest();
    wrong.agents[1].privacyConsent = consent;
    withManifest(wrong, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), error);
    });
  }
});

test('meeting notes are opt-in for one Feishu/Lark instance at most, and always pinned in the daemon env', () => {
  const manifest = validManifest();
  manifest.agents[1].meetingNotes = true;
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_MEETING_NOTES: 'true' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').meetingNotes, false);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_MEETING_NOTES, 'false');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_MEETING_NOTES, 'true');
  });
  const two = validManifest();
  two.agents[0].meetingNotes = true;
  two.agents[2].meetingNotes = true;
  withManifest(two, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /only one instance can store meeting notes; alpha and gamma both do/);
  });
  const weixin = validManifest();
  Object.assign(weixin.agents[1], { channel: 'weixin', connectors: ['weixin'], meetingNotes: true });
  delete weixin.agents[1].profile;
  withManifest(weixin, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[1\]\.meetingNotes requires the lark connector/);
  });
  const broken = validManifest();
  broken.agents[0].meetingNotes = 'yes';
  withManifest(broken, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /agents\[0\]\.meetingNotes must be a boolean/);
  });
  // Meeting notes are read as the owner, which a bot-only instance cannot.
  const botOnly = validManifest();
  Object.assign(botOnly.agents[1], { larkMessageAccess: 'bot', meetingNotes: true });
  withManifest(botOnly, (manifestPath) => {
    assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }),
      /agents\[1\]\.meetingNotes needs the owner's user access, which larkMessageAccess bot does not have/);
  });
});

test('an instance names where its soul is kept; an old role is ignored', () => {
  const manifest = validManifest();
  // role from before the soul moved to OpenViking still loads, and means nothing.
  manifest.agents[0].role = 'colleague';
  manifest.agents[1].role = '/srv/superagent/roles/beta.md';
  manifest.agents[1].soulUri = 'viking://~/memories/beta-soul.md';
  manifest.agents[2].soulUri = '/srv/superagent/souls/gamma.md';
  withManifest(manifest, (manifestPath) => {
    const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_ROLE: 'qa', OV_SUPERAGENT_SOUL_URI: 'viking://~/shell.md' };
    const deployment = loadDeploymentManifest(env);
    assert.equal(selectDeploymentAgent(deployment, 'alpha').role, undefined);
    applyDeploymentAgentEnv(env, deployment, 'alpha');
    assert.equal(env.OV_SUPERAGENT_ROLE, undefined);
    assert.equal(env.OV_SUPERAGENT_SOUL_URI, undefined, 'the default soul; the shell\'s does not leak in');
    applyDeploymentAgentEnv(env, deployment, 'beta');
    assert.equal(env.OV_SUPERAGENT_SOUL_URI, 'viking://~/memories/beta-soul.md');
    applyDeploymentAgentEnv(env, deployment, 'gamma');
    assert.equal(env.OV_SUPERAGENT_SOUL_URI, '/srv/superagent/souls/gamma.md');
  });
  for (const [field, value, message] of [
    ['soulUri', 'souls/mine.md', /agents\[0\]\.soulUri must be a viking:\/\/ address or an absolute file path/],
    ['soulUri', 'viking://~/my soul.md', /agents\[0\]\.soulUri must be a viking:\/\/ address or an absolute file path/],
  ]) {
    const broken = validManifest();
    broken.agents[0][field] = value;
    withManifest(broken, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), message);
    });
  }
});

test('rejects missing and invalid manifest fields instead of guessing', () => {
  const cases = [
    {
      name: 'OV configuration is required',
      mutate: (manifest) => { delete manifest.agents[0].ovConfig; },
      error: /agents\[0\]\.ovConfig is required/,
    },
    {
      name: 'recall must be a JSON boolean',
      mutate: (manifest) => { manifest.agents[0].ovAutoRecall = 'true'; },
      error: /agents\[0\]\.ovAutoRecall must be a boolean/,
    },
    {
      name: 'Skill recall must be a JSON boolean',
      mutate: (manifest) => { manifest.agents[0].ovSkillRecall = 'true'; },
      error: /agents\[0\]\.ovSkillRecall must be a boolean/,
    },
    {
      name: 'missing daemon env',
      mutate: (manifest) => { delete manifest.env; },
      error: /deployment manifest env must be an object/,
    },
    {
      name: 'missing agent field',
      mutate: (manifest) => { delete manifest.agents[0].profile; },
      error: /agents\[0\]\.profile is required/,
    },
    {
      name: 'profile on an instance without the lark connector',
      mutate: (manifest) => { manifest.agents[1].channel = 'weixin'; manifest.agents[1].connectors = ['weixin']; },
      error: /agents\[1\]\.profile is only used by the lark connector/,
    },
    {
      name: 'display name too long for Web routing',
      mutate: (manifest) => { manifest.agents[0].displayName = 'x'.repeat(41); },
      error: /agents\[0\]\.displayName is invalid/,
    },
  ];

  for (const fixture of cases) {
    const manifest = validManifest();
    fixture.mutate(manifest);
    withManifest(manifest, (manifestPath) => {
      assert.throws(
        () => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }),
        fixture.error,
        fixture.name,
      );
    });
  }
});

test('an instance id cannot take the name of a shared control-plane app', () => {
  for (const id of ['all', 'console', 'web', 'updater']) {
    const manifest = validManifest();
    manifest.agents[1].id = id;
    manifest.defaultInstance = 'alpha';
    withManifest(manifest, (manifestPath) => {
      assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }), /cannot be all, console, web, updater/, id);
    });
  }
});

test('rejects duplicate agent identities, endpoints, and storage boundaries', () => {
  const cases = [
    ['id', (manifest) => { manifest.agents[1].id = 'alpha'; }, /duplicate agent id: alpha/],
    ['profile', (manifest) => { manifest.agents[1].profile = 'cli_alpha'; }, /duplicate agent profile: cli_alpha/],
    ['port', (manifest) => { manifest.agents[1].port = 3738; }, /duplicate agent port: 3738/],
    [
      'dataDir',
      (manifest) => { manifest.agents[1].dataDir = '/srv/superagent/data/alpha'; },
      /duplicate agent dataDir: \/srv\/superagent\/data\/alpha/,
    ],
    [
      'workspace',
      (manifest) => { manifest.agents[1].workspace = '/srv/superagent/workspaces/alpha'; },
      /duplicate agent workspace: \/srv\/superagent\/workspaces\/alpha/,
    ],
    [
      'ovConfig',
      (manifest) => { manifest.agents[1].ovConfig = '/srv/superagent/ov/alpha.json'; },
      /duplicate agent ovConfig: \/srv\/superagent\/ov\/alpha\.json/,
    ],
  ];

  for (const [name, mutate, error] of cases) {
    const manifest = validManifest();
    mutate(manifest);
    withManifest(manifest, (manifestPath) => {
      assert.throws(
        () => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }),
        error,
        name,
      );
    });
  }
});

test('rejects invalid defaults, relative paths, and overlapping agent storage', () => {
  const cases = [
    [
      'missing default',
      (manifest) => { manifest.defaultInstance = 'missing'; },
      /deployment instance is not configured: missing/,
    ],
    [
      'relative dataDir',
      (manifest) => { manifest.agents[0].dataDir = 'data/alpha'; },
      /agents\[0\]\.dataDir must be an absolute path/,
    ],
    [
      'cross-agent overlap',
      (manifest) => { manifest.agents[1].workspace = '/srv/superagent/data/alpha/nested'; },
      /agent storage paths overlap: agents\[0\]\.dataDir and agents\[1\]\.workspace/,
    ],
    [
      'same-agent overlap',
      (manifest) => { manifest.agents[0].workspace = '/srv/superagent/data/alpha/work'; },
      /agent storage paths overlap: agents\[0\]\.dataDir and agents\[0\]\.workspace/,
    ],
  ];

  for (const [name, mutate, error] of cases) {
    const manifest = validManifest();
    mutate(manifest);
    withManifest(manifest, (manifestPath) => {
      assert.throws(
        () => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: manifestPath }),
        error,
        name,
      );
    });
  }
});


test('a legacy pre-release home is neither an error nor read: the default is always ~/.ov-superagent', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-legacy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const name of ['.vika', '.ovsa', '.superagent']) {
    fs.mkdirSync(path.join(home, name));
    fs.writeFileSync(path.join(home, name, 'config.json'), '{}');
    fs.writeFileSync(path.join(home, name, 'secrets.env'), 'OV_SUPERAGENT_TEST=legacy');
  }
  assert.equal(resolveDeploymentManifestPath({ HOME: home }), path.join(home, '.ov-superagent', 'config.json'));
  assert.equal(resolveSecretsFilePath({ HOME: home }), path.join(home, '.ov-superagent', 'secrets.env'));
  const config = path.join(home, '.vika', 'config.json');
  assert.equal(resolveDeploymentManifestPath({ HOME: home, OV_SUPERAGENT_CONFIG: config }), config);
  assert.equal(fs.readFileSync(config, 'utf8'), '{}', 'legacy data is left alone');
});

test('a manifest can set every first model and effort the daemon reads', () => {
  const { DAEMON_ENV_FIELDS } = require('../../../deployment-config.cjs');
  // dsh takes its effort from the process environment only (config.mjs).
  const processOnly = new Set(['OV_SUPERAGENT_DSH_EFFORT']);
  const source = fs.readFileSync(new URL('../../daemon/src/config.mjs', import.meta.url), 'utf8');
  const read = [...new Set(source.match(/OV_SUPERAGENT_[A-Z]+_(?:MODEL|EFFORT)\b/g))];
  assert.deepEqual(read.filter((name) => !processOnly.has(name) && !DAEMON_ENV_FIELDS.includes(name)), []);
});
