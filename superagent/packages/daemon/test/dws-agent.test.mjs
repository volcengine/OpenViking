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
import { ActionService } from '../src/actions/service.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { activityDefinition } from '../src/activity.mjs';
import { ConnectorProcess } from '../src/connectors/process.mjs';
import { connectorManifest, statusMessage } from '../src/connectors/protocol.mjs';
import { TOOLS } from '../src/actions/tools.mjs';
import { installDwsCliBinary } from '../../../scripts/release/dws.mjs';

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
  const fallback = path.resolve('release', 'libexec', 'dws');
  assert.equal(parsePolicy({ dws }, fallback).dws.cliBin, fallback);
  const instanceDir = path.resolve('instance-data', 'dws-cli');
  assert.equal(parsePolicy({ dws }, fallback, instanceDir).dws.configDir, instanceDir);
  assert.equal(parsePolicy({ dws: { ...dws, configDir } }, fallback, instanceDir).dws.configDir, configDir);
  assert.equal(parsePolicy({ dws }, fallback).dws.configDir, undefined);
  assert.equal(parsePolicy({ dws: { ...dws, cliBin: 'installed-dws', configDir } }, fallback).dws.cliBin, 'installed-dws');
  assert.throws(() => parsePolicy({ dws: { ...dws, configDir: 'relative' } }), /absolute path/);
});

test('DWS release installation rejects an archive with the wrong SHA-256', async () => {
  await assert.rejects(
    installDwsCliBinary({ platformId: 'linux-x64', fetchImpl: async () => new Response('corrupt') }),
    /SHA-256 mismatch/,
  );
});

test('DWS history identity is available without relaxing bot-only Lark access', async () => {
  const tool = TOOLS.find(({ name }) => name === 'list_chat_messages');
  const thread = TOOLS.find(({ name }) => name === 'list_thread_messages');
  const manifests = [['lark', { name: 'lark', queries: ['chat.messages', 'thread.messages'] }]];
  const service = {
    config: { larkMessageAccess: 'bot' },
    connectors: { manifests: () => manifests },
  };
  const definition = tool => ActionService.prototype.definition.call(service, tool);
  assert.deepEqual(definition(tool).inputSchema.properties.as.enum, ['bot']);
  manifests.push(['dingtalk', { name: 'dingtalk', queries: ['chat.messages'] }]);
  assert.deepEqual(definition(tool).inputSchema.properties.as.enum, ['bot', 'user']);
  assert.equal(Object.hasOwn(definition(tool).inputSchema.properties.as, 'default'), false);
  service.config.larkMessageAccess = 'owner';
  service.config.privacyConsent = [];
  assert.equal(Object.hasOwn(definition(tool).inputSchema.properties.as, 'default'), false);
  assert.deepEqual(definition(thread).inputSchema.properties.as.enum, ['bot']);
  const caller = { trace: {} };
  service.route = () => 'lark';
  service.manifest = id => manifests.find(([name]) => name === id)[1];
  await assert.rejects(ActionService.prototype.query.call(service, caller, 'chat.messages', { as: 'user' }), /reads only the chats the Lark bot has joined/);
});

test('DWS guidance is limited to instances with DingTalk', () => {
  const config = { dwsCliBin: path.resolve('dws'), connectors: ['lark'] };
  for (const assemble of [assembleConversationPolicy, assembleWorkerPolicy]) {
    assert.doesNotMatch(assemble(config), /schema --cli-path/);
    assert.doesNotMatch(assemble(config), /DWS CLI:/);
    assert.doesNotMatch(assemble(config), /- dws:/);
    assert.match(assemble({ ...config, connectors: ['lark', 'dingtalk'] }), /schema --cli-path/);
  }
});

test('DingTalk media timeout has a response margin without changing other actions', async () => {
  const calls = [];
  const manifest = connectorManifest({ name: 'dingtalk', version: 'test', capabilities: ['events'],
    queries: ['message.media'], operation_timeouts_ms: { 'message.media': 120_000 } });
  const connector = { available: true, type: 'dingtalk', manifest, config: { sendTimeoutMs: 30_000 },
    request: (...args) => { calls.push(args); } };
  ConnectorProcess.prototype.invoke.call(connector, 'message.media', {});
  ConnectorProcess.prototype.invoke.call(connector, 'message.send', {});
  assert.equal(calls[0][2], 122_000);
  assert.equal(calls[1][2], 30_000);
  assert.throws(() => connectorManifest({ ...manifest, operation_timeouts_ms: { 'message.media': -1 } }), /timeout is invalid/);
  assert.throws(() => connectorManifest({ ...manifest, operation_timeouts_ms: { unknown: 120_000 } }), /timeout is invalid/);
  const legacy = { ...manifest };
  delete legacy.operation_timeouts_ms;
  assert.equal(Object.hasOwn(connectorManifest(legacy), 'operation_timeouts_ms'), false);
});

test('DingTalk transport degradation is forwarded without marking the Connector failed', () => {
  const calls = [];
  const connector = { type: 'dingtalk', id: 'dingtalk', started: true, stopping: false,
    onTransportStatus: (status) => calls.push(status) };
  ConnectorProcess.prototype.handleLine.call(connector, JSON.stringify(statusMessage('dingtalk',
    'transport_degraded', { transport: 'dws', failures: 3 })));
  assert.deepEqual(calls, [{ status: 'transport_degraded', connector: 'dingtalk', transport: 'dws', failures: 3 }]);
  assert.equal(connector.started, true);
});

test('non-DingTalk agents do not receive DWS credential environment', () => {
  const config = { connectors: ['lark'], dwsCliBin: path.resolve('dws'), dwsConfigDir: path.resolve('dws-cli') };
  assert.equal(Object.hasOwn(agentToolEnv(config, 'authority'), 'dws'), false);
});

test('daemon maps DingTalk degradation and recovery to visible activity definitions', () => {
  const events = [];
  const daemon = { shuttingDown: false, recordSystemActivity: (kind, fields) => events.push({ kind, fields }) };
  for (const status of ['transport_degraded', 'transport_recovered']) {
    PersonalAgentDaemon.prototype.handleConnectorStatus.call(daemon, { status, connector: 'dingtalk', transport: 'dws', failures: 3 });
  }
  assert.deepEqual(events.map(({ kind, fields }) => [kind, fields.status, activityDefinition(kind).severity]), [
    ['system.connector_transport_degraded', 'DEGRADED', 'warn'],
    ['system.connector_transport_recovered', 'RUNNING', 'success'],
  ]);
});
