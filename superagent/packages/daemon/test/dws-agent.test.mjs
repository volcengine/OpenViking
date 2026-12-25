// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { agentCliCommands } from '../src/agent-clis.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { parsePolicy } from '../src/dingtalk/policy.mjs';
import { sanitizeAgentChildEnv } from '../src/process-utils.mjs';
import { agentToolEnv } from '../src/actions/api.mjs';
import { connectorManifest } from '../src/connectors/protocol.mjs';

test('DWS uses the native CLI and the selected instance owns config, credentials and audit', () => {
  const dwsCliBin = path.resolve('custom tools', 'dws');
  const inherited = {
    PATH: 'system', DWS_CONFIG_DIR: '/wrong/profile', DWS_KEYCHAIN_DIR: '/wrong/keychain',
    DWS_AUDIT_FORWARD_TOKEN: 'token', dws_client_secret: 'secret', DINGTALK_DEAP_DEV_MCP_URL: 'override',
  };
  const envs = ['alpha', 'beta'].map((agent) => {
    const dwsConfigDir = path.resolve(agent, 'dws-cli');
    const config = { dwsCliBin, dwsConfigDir, connectors: ['dingtalk'] };
    assert.equal(agentCliCommands(config).find(({ name }) => name === 'dws').bin, dwsCliBin);
    const env = sanitizeAgentChildEnv(inherited, {
      actions: agentToolEnv({ ...config, actionSocketPath: '/socket' }, 'authority'),
      cliBins: agentCliCommands(config).map(({ bin }) => bin),
    });
    assert.ok(env.PATH.split(path.delimiter).includes(path.dirname(dwsCliBin)));
    assert.equal(env.DWS_CONFIG_DIR, dwsConfigDir);
    assert.equal(env.DWS_AUDIT_DIR, path.join(dwsConfigDir, 'audit'));
    assert.equal(env.DWS_NO_UPDATE_CHECK, '1');
    for (const key of ['DWS_AUDIT_FORWARD_TOKEN', 'dws_client_secret', 'DINGTALK_DEAP_DEV_MCP_URL']) {
      assert.ok(!(key in env));
    }
    for (const prompt of [assembleConversationPolicy(config), assembleWorkerPolicy(config)]) {
      assert.ok(prompt.includes(dwsCliBin));
      assert.match(prompt, /schema --cli-path/);
      assert.match(prompt, /business writes/);
    }
    return env;
  });
  assert.notEqual(envs[0].DWS_KEYCHAIN_DIR, envs[1].DWS_KEYCHAIN_DIR);
  assert.equal(envs[0].DWS_KEYCHAIN_DIR, path.resolve('alpha', 'dws-cli', 'keychain'));
  const dwsConfigDir = path.resolve('shared-login', 'dws-cli');
  const shared = sanitizeAgentChildEnv(inherited, {
    actions: agentToolEnv({ dwsCliBin, dwsConfigDir, dwsAuthMode: 'shared', actionSocketPath: '/socket', connectors: ['dingtalk'] }, 'authority'),
  });
  assert.ok(!Object.hasOwn(shared, 'DWS_CONFIG_DIR'));
  assert.ok(!Object.hasOwn(shared, 'DWS_KEYCHAIN_DIR'));
  assert.equal(shared.DWS_AUDIT_DIR, path.join(dwsConfigDir, 'audit'));
});

test('DingTalk policy preserves explicit executable and allows a separate absolute DWS state directory', () => {
  const configDir = path.resolve('ding-auth');
  const dws = { allGroups: true, profile: 'corp:user', tenantId: 'corp', robotOpenId: 'bot' };
  const fallback = path.resolve('release', 'bin', 'dws-cli', 'dws');
  assert.equal(parsePolicy({ dws }, fallback).dws.cliBin, fallback);
  const instanceDir = path.resolve('instance-data', 'dws-cli');
  assert.equal(parsePolicy({ dws }, fallback, instanceDir).dws.configDir, instanceDir);
  assert.equal(parsePolicy({ dws: { ...dws, configDir } }, fallback, instanceDir).dws.configDir, configDir);
  assert.equal(parsePolicy({ dws }, fallback).dws.configDir, undefined);
  assert.equal(parsePolicy({ dws: { ...dws, cliBin: 'installed-dws', configDir } }, fallback).dws.cliBin, 'installed-dws');
  assert.throws(() => parsePolicy({ dws: { ...dws, configDir: 'relative' } }), /absolute path/);
});

test('DWS CLI catalog, environment and prompt are scoped to DingTalk instances', () => {
  const dwsCliBin = path.resolve('dws-tools', 'dws');
  const dwsConfigDir = path.resolve('instance', 'dws-cli');
  for (const [connectors, bin] of [[['lark'], dwsCliBin], [['slack'], dwsCliBin], [['dingtalk'], dwsCliBin],
    [['lark', 'dingtalk'], dwsCliBin], [['dingtalk'], null]]) {
    const enabled = connectors.includes('dingtalk') && Boolean(bin);
    const config = { connectors, dwsCliBin: bin, dwsConfigDir, actionSocketPath: '/socket' };
    const commands = agentCliCommands(config);
    const actions = agentToolEnv(config, 'authority');
    const env = sanitizeAgentChildEnv({ PATH: 'system', DWS_CONFIG_DIR: '/wrong' },
      { actions, cliBins: commands.map(({ bin }) => bin) });
    assert.equal(commands.some(({ name }) => name === 'dws'), enabled);
    assert.equal(Object.hasOwn(actions, 'dws'), enabled);
    assert.equal(env.PATH.split(path.delimiter).includes(path.dirname(dwsCliBin)), enabled);
    assert.equal(Object.hasOwn(env, 'DWS_CONFIG_DIR'), enabled);
    assert.equal(Object.hasOwn(env, 'DWS_KEYCHAIN_DIR'), enabled);
    assert.equal(Object.hasOwn(env, 'DWS_AUDIT_DIR'), enabled);
    assert.equal(Object.hasOwn(env, 'DWS_NO_UPDATE_CHECK'), enabled);
    for (const assemble of [assembleConversationPolicy, assembleWorkerPolicy]) {
      const prompt = assemble(config);
      assert.equal(prompt.includes(dwsCliBin), enabled);
      assert.equal(prompt.includes('schema --cli-path'), connectors.includes('dingtalk'));
      assert.match(prompt, /## Bundled command-line tools/);
      assert.equal(prompt.includes('- dws: '), enabled);
    }
  }
});

test('Connector manifests validate optional operation budgets', () => {
  const base = { name: 'dingtalk', version: 'test', capabilities: ['events'], queries: ['message.media'] };
  const manifest = connectorManifest({ ...base, operation_timeouts_ms: { 'message.media': 120_000 } });
  assert.equal(manifest.operation_timeouts_ms['message.media'], 120_000);
  assert.throws(() => connectorManifest({ ...base, operation_timeouts_ms: { 'message.media': -1 } }), /timeout is invalid/);
  assert.throws(() => connectorManifest({ ...base, operation_timeouts_ms: { unknown: 120_000 } }), /timeout is invalid/);
  assert.equal(Object.hasOwn(connectorManifest(base), 'operation_timeouts_ms'), false);
});
