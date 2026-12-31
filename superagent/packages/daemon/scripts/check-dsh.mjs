// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Keyless smoke of the installed dsh with this release's host plugin, through
// the clients the product uses: settings, credentials and models as `ovsa dsh
// model` edits them, then a session on the shared host as a router has it. The
// provider accepts requests and never answers, so a turn is live until it is
// cancelled, and nothing needs a key or the network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { managedDshBin, dshInvocation } from '../../../managed-dsh.cjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { withDshControl } from '../src/dsh-control.mjs';
import { closeDshHost, dshHost } from '../src/dsh-host/manager.mjs';
import {
  DSH_SESSION_METHODS, assertDshNodeVersion, assertSupportedDshVersion, dshHostSupports, dshProfilePatchPath, dshVersionText,
} from '../src/dsh-runtime.mjs';
import { localSocketPath, spawn, supportsFileModes } from '../src/platform/index.mjs';
import { JsonRpcPeer } from '../src/runtime/jsonrpc-peer.mjs';
import { probeProcess } from '../src/runtime/runtime-process.mjs';

// A source-tree dsh starts through tsx, far slower than a packaged one: the
// bound is generous on purpose.
const STARTUP_MS = Number(process.env.DSH_CHECK_STARTUP_MS || 120_000);
const CREDENTIAL_REF = 'CHECK_ROUTE_KEY';
const CREDENTIAL_VALUE = 'check-route-secret';
const bin = process.env.DSH_BIN || managedDshBin();
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-check-'));
fs.chmodSync(dataDir, 0o700);
const workspace = path.join(dataDir, 'workspace');
fs.mkdirSync(workspace);
// The two documents DSH's services own.
const settingsFile = dshProfilePatchPath({ dataDir });
const credentialsFile = path.join(dataDir, 'dsh', 'home', '.credentials.yaml');
const config = { dataDir, workspace, connectors: [], dshBin: bin, dshSkillRoots: [], dshStartTimeoutMs: STARTUP_MS,
  actionSocketPath: localSocketPath(dataDir) };

async function checkControl(baseURL) {
  const routeProfile = {
    api: 'openai-completions', baseURL, apiKeyEnv: CREDENTIAL_REF, displayName: 'Check Route',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text', 'image'],
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, contextWindow: 1_000_000, maxTokens: 384_000 }],
  };
  await withDshControl({ dataDir, bin, helloTimeoutMs: STARTUP_MS }, async (client) => {
    const route = async () => (await client.listModels()).providers.find(entry => entry.provider === 'check-route');
    const { descriptor } = await client.describeSettings();
    assert.ok(descriptor, 'llm-pi-ai must be a configurable namespace');
    // The first write to the credentials service also waits for it to mount.
    await client.unsetCredential(CREDENTIAL_REF);
    await client.mutateSettings([{ op: 'set', path: ['providers', 'check-route'], value: routeProfile }], descriptor.revision);
    assert.equal((await client.describeSettings()).descriptor.value.providers['check-route'].apiKeyEnv, CREDENTIAL_REF);
    assert.match(fs.readFileSync(settingsFile, 'utf8'), /check-route/);
    const unkeyed = await route();
    assert.deepEqual([unkeyed.credential, unkeyed.models], [{ ref: CREDENTIAL_REF, present: false, known: true }, []]);

    await client.setCredential(CREDENTIAL_REF, CREDENTIAL_VALUE);
    const keyed = await route();
    assert.equal(keyed.credential.present, true);
    assert.deepEqual(keyed.models.map(model => model.id), ['deepseek-chat']);
    if (supportsFileModes) assert.equal(fs.statSync(credentialsFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes(CREDENTIAL_VALUE), 'the settings name the credential, never its value');
    await assert.rejects(client.setCredential('not a ref', CREDENTIAL_VALUE), /POSIX shell identifier/);
  });
}

async function checkSession() {
  const { socket, token } = await dshHost(config, { logger: quiet }).connect({ role: 'router', preset: 'router', owner: 'router',
    policy: 'keyless smoke', cwd: workspace, authority: 'check', enforceRouterBudget: true });
  const events = [];
  const decoder = new StringDecoder('utf8');
  const peer = new JsonRpcPeer({ label: 'dsh check', maxFrameBytes: 16_000_000, defaultTimeoutMs: 60_000,
    write: text => socket.write(text), onMessage: ({ params }) => events.push(params) });
  socket.on('data', chunk => peer.read(decoder.write(chunk)));
  socket.once('close', () => peer.close(new Error('the host closed the session')));
  assert.ok(dshHostSupports(await peer.request('session/bind', { token }), DSH_SESSION_METHODS));
  const route = { provider: 'check-route', model: 'deepseek-chat' };
  await peer.request('session/open', { sessionId: randomUUID(), ...route });

  const { providers } = await peer.request('superagent/llm/models', { efforts: true });
  assert.deepEqual(providers.find(entry => entry.provider === 'check-route').models[0].efforts, ['low', 'high', 'max']);
  assert.deepEqual(await peer.request('superagent/session/model/select', { ...route, reasoningEffort: 'max' }), { ...route, reasoningEffort: 'max' });
  await assert.rejects(peer.request('superagent/session/model/select', { ...route, reasoningEffort: 'medium' }),
    error => error.data?.code === 'UNSUPPORTED_REASONING_EFFORT');

  await peer.request('session/steer', { contentBlocks: [{ type: 'text', text: 'Wait for an answer from the provider.' }] });
  // U+2028 and U+2029 are JSON string content, not line separators.
  const { messageId } = await peer.request('session/steer', { contentBlocks: [{ type: 'text', text: 'before\u2028middle\u2029after' }] });
  assert.ok(messageId);
  assert.deepEqual(await peer.request('session/cancel', {}), { cancelled: true });
  await peer.request('session/wait', {});
  assert.ok(events.some(event => event.type === 'end' && event.reason.kind === 'aborted'), 'expected the turn to end as aborted');
  const closed = new Promise(resolve => socket.once('close', resolve));
  socket.end();
  await closed;
}

const sockets = new Set();
const provider = http.createServer(() => { /* Deliberately never answers. */ });
provider.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
let api = null;
try {
  assertDshNodeVersion();
  const { command, args } = dshInvocation(bin, ['--version']);
  const output = await probeProcess({ runtime: 'dsh', cwd: workspace, command, args, env: process.env, startTimeoutMs: STARTUP_MS, spawn });
  const version = assertSupportedDshVersion(dshVersionText(output.stdout, output.stderr));
  await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve); });
  api = await startActionApi({ socketPath: config.actionSocketPath, logger: quiet, service: { tools: () => [] } });
  await checkControl(`http://127.0.0.1:${provider.address().port}/v1`);
  await checkSession();
  process.stdout.write(`DSH ${version}: settings, credentials, models, model selection, steer (incl. U+2028/U+2029) and cancel passed.\n`);
} catch (error) {
  process.stderr.write(`${error.stack ?? error.message}\n${error.stderr ?? ''}\n`);
  process.exitCode = 1;
} finally {
  await closeDshHost(config);
  await stopActionApi(api);
  provider.close();
  for (const socket of sockets) socket.destroy();
  // The host was killed as a tree; on Windows its files stay busy a moment longer.
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
}
