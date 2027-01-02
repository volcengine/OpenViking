// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { SealToReplace } from 'seal_to_replace';
import { SECRET, reference, startVault } from '../../seal_to_replace/test/vault.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { callTool } from '../src/actions/client.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { Harness } from '../src/harness.mjs';
import { localSocketPath } from '../src/platform/index.mjs';

const envelope = (id, text, data = { supported: true }) => ({
  protocol_version: '0.2', type: 'EVENT', connector: 'lark', instance: 'lark', id, kind: 'message.created',
  occurred_at: Date.now(), subject: { type: 'message', id }, actor: { type: 'user', id: 'ou_someone1' },
  content: { text }, conversation: { id: 'oc_a', type: 'p2p' }, message: { id, type: 'text' },
  reply_route: { action: 'message.reply', input: { message_id: id } }, data,
});

it('stores the reference of a secret someone sends, never the value', async (t) => {
  const vault = await startVault(t);
  const sealer = new SealToReplace(vault);
  const stored = [];
  const harness = new Harness({
    config: { maxEventBytes: 1_000_000, maxEventAgeMs: 1e9 }, sealer,
    logger: { info() {}, warn() {}, debug() {}, error() {} }, recordActivity() {},
    store: { ingest: (event, filterReason) => { stored.push(event); return { inserted: true, inbound: { seq: stored.length }, filterReason }; },
      botsSincePerson: () => 0, getInboundByMessage: { get: () => null } },
    runtime: { submit() {}, snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }) },
  });
  harness.deliver = async () => {};
  harness.handleConnectorEvent(envelope('om_1', `密钥是 ${SECRET}`));
  harness.handleConnectorEvent(envelope('om_2', '[card action]', { interaction: { value: { id: 'tok_button_value_is_left_alone' }, form: { key: SECRET } } }));
  assert.equal(stored.length, 0);
  await sealer.tail;
  assert.equal(stored[0].content, `密钥是 ${reference()}`);
  assert.deepEqual(stored[1].data.interaction, { value: { id: 'tok_button_value_is_left_alone' }, form: { key: reference() }, input: undefined });
  vault.status = 503;
  harness.handleConnectorEvent(envelope('om_3', `现在几点 ghp_${'a1'.repeat(18)}`));
  await sealer.tail;
  assert.match(stored[2].content, /^现在几点 \[secret removed/);
});

it('seals what Core tools answer', async (t) => {
  const vault = await startVault(t, { stored: [SECRET] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
  const socketPath = localSocketPath(dir, 'seal');
  const server = await startActionApi({ socketPath, logger: null, sealer: new SealToReplace(vault),
    service: { call: async () => ({ text: `history: ${SECRET}`, data: { count: 1 } }) } });
  t.after(async () => { await stopActionApi(server); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await callTool({ socketPath, authority: 'x', client: 'mcp' }, 'messages', {}),
    { text: `history: ${reference()}`, data: { count: 1 } });
});

it('stores or cuts out the secrets in chat messages a Core tool reads', async (t) => {
  const vault = await startVault(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
  const socketPath = localSocketPath(dir, 'seal');
  const server = await startActionApi({ socketPath, logger: null, sealer: new SealToReplace(vault),
    service: { call: async () => ({ text: `history: ${SECRET}`, data: { items: [SECRET] } }) } });
  t.after(async () => { await stopActionApi(server); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (tool) => callTool({ socketPath, authority: 'x', client: 'mcp' }, tool, {});
  // Another tool's result is not a place to store secrets from.
  assert.equal((await call('openviking_read')).text, `history: ${SECRET}`);
  for (const tool of ['messages', 'list_chat_messages', 'list_thread_messages', 'search_messages']) {
    vault.values.clear();
    assert.deepEqual(await call(tool), { text: `history: ${reference()}`, data: { items: [reference()] } });
  }
  vault.status = 503;
  const cut = await call('messages');
  assert.match(cut.text, /^history: \[secret removed/);
  assert.match(cut.data.items[0], /^\[secret removed/);
});

it('tells the model only where its runtime can use references', () => {
  for (const assemble of [assembleConversationPolicy, assembleWorkerPolicy]) {
    assert.match(assemble({ sealConfig: 'x' }, { runtime: 'claude' }), /## Sealed secrets/);
    assert.doesNotMatch(assemble({ sealConfig: 'x' }, { runtime: 'opencode' }), /Sealed secrets/);
    assert.doesNotMatch(assemble({ sealConfig: '' }, { runtime: 'claude' }), /Sealed secrets/);
  }
});
