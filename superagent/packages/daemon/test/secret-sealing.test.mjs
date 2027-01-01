// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { callTool } from '../src/actions/client.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { Harness } from '../src/harness.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import personalAgentMcp from '../src/pi-mcp-extension.mjs';
import { askSealer, codexHookArgs, sealHookOutput, withSealHooks } from '../src/seal-hook.mjs';
import { SecretSealer, sealedLineNote } from '../src/secret-sealing.mjs';

const SECRET = `tok_${'x1'.repeat(12)}`;
const reference = (key) => `{{ov_privacy:bot:viking://~/privacy/auto/${key}#/values/token}}`;

// The server's two routes over an in-memory vault: `tok_…` is what its
// detector recognises.
function vault({ down = false, delayOf = () => 0 } = {}) {
  const values = new Map();
  const state = { values, down, calls: [] };
  state.json = async (route, body) => {
    state.calls.push(route);
    if (state.down) throw Object.assign(new Error('OpenViking request failed (HTTP 503)'), { httpStatus: 503 });
    if (route.endsWith('/resolve')) {
      const value = [...values].find(([, key]) => reference(key) === body.selector)?.[0];
      if (!value) throw Object.assign(new Error('not found'), { httpStatus: 404 });
      return { status: 'ok', result: { value } };
    }
    await new Promise((resolve) => setTimeout(resolve, delayOf(body)));
    for (const { text, enroll } of body.texts) {
      for (const [value] of enroll ? text.matchAll(/tok_\w{20,}/g) : []) if (!values.has(value)) values.set(value, `k${values.size}`);
    }
    return { status: 'ok', result: { texts: body.texts.map(({ text }) => {
      const replaced = [...values].flatMap(([value, key]) => [...text.matchAll(new RegExp(value, 'g'))]
        .map(({ index }) => ({ start: index, end: index + value.length, reference: reference(key), temporary: true })))
        .sort((left, right) => left.start - right.start);
      return replaced.length ? { replaced } : null;
    }) } };
  };
  return state;
}
const sealerOver = (ov) => new SecretSealer({ connect: () => ov });

const envelope = (id, text, data = { supported: true }) => ({
  protocol_version: '0.2', type: 'EVENT', connector: 'lark', instance: 'lark', id, kind: 'message.created',
  occurred_at: Date.now(), subject: { type: 'message', id }, actor: { type: 'user', id: 'ou_someone1' },
  content: { text }, conversation: { id: 'oc_a', type: 'p2p' }, message: { id, type: 'text' },
  reply_route: { action: 'message.reply', input: { message_id: id } }, data,
});

function harnessOver(sealer) {
  const stored = []; const delivered = []; const commands = [];
  const harness = new Harness({
    config: { maxEventBytes: 1_000_000, maxEventAgeMs: 1e9 },
    logger: { info() {}, warn() {}, debug() {}, error(...args) { assert.fail(JSON.stringify(args)); } },
    recordActivity() {},
    store: { ingest: (event, filterReason) => {
      stored.push(event);
      return { inserted: true, inbound: { seq: stored.length }, filterReason };
    }, botsSincePerson: () => 0, getInboundByMessage: { get: () => null } },
    runtime: { submit() {}, snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }) },
    onSlashCommand: async (command) => { commands.push(command.name); },
    sealer,
  });
  harness.deliver = async (event) => { delivered.push(event); };
  return { harness, stored, delivered, commands };
}

describe('sealing secrets (agents[].sealSecrets)', () => {
  it('stores and delivers the reference of a secret someone sends, never the value', async () => {
    const ov = vault();
    const { harness, stored, delivered } = harnessOver(sealerOver(ov));
    await harness.handleConnectorEvent(envelope('om_1', `密钥是 ${SECRET}，存一下`));
    await harness.ingressBarrier;
    assert.equal(stored[0].content, `密钥是 ${reference('k0')}，存一下`);
    assert.ok(!JSON.stringify([stored, delivered]).includes(SECRET));
    assert.equal(ov.values.get(SECRET), 'k0');
    assert.match(sealedLineNote(stored[0].content), /OpenViking stored a secret from the user's message/);
    assert.equal(sealedLineNote('{{ov_privacy:bot:viking://~/privacy/credential/github#/values/token}}'), '');
  });

  it('accepts events in the order they arrived, however long each takes to seal', async () => {
    const ov = vault({ delayOf: ({ texts }) => (texts[0].text.startsWith('first') ? 30 : 0) });
    const { harness, stored } = harnessOver(sealerOver(ov));
    harness.handleConnectorEvent(envelope('om_1', 'first message'));
    harness.handleConnectorEvent(envelope('om_2', 'second message'));
    assert.equal(harness.pendingIngress, 2);
    await harness.sealed();
    assert.deepEqual(stored.map(({ content }) => content), ['first message', 'second message']);
  });

  it('withholds the text when OpenViking cannot seal, and still answers slash commands', async () => {
    const { harness, stored, commands } = harnessOver(sealerOver(vault({ down: true })));
    harness.handleConnectorEvent(envelope('om_1', `key ${SECRET}`, { supported: true, note: SECRET }));
    harness.handleConnectorEvent(envelope('om_2', '/status'));
    await harness.sealed();
    await harness.ingressBarrier;
    assert.match(stored[0].content, /^\[OpenViking withheld this message: sealing secrets failed/);
    assert.deepEqual(stored[0].data, { supported: true });
    assert.ok(!JSON.stringify(stored).includes(SECRET));
    assert.deepEqual(commands, ['status']);
  });

  it('seals what is typed into a card, and leaves the button value alone', async () => {
    const event = await sealerOver(vault()).sealEvent(envelope('om_1', '[card action]',
      { interaction: { value: { id: `tok_${'b2'.repeat(12)}` }, form: { key: SECRET } } }));
    assert.deepEqual(event.data.interaction, { value: { id: `tok_${'b2'.repeat(12)}` }, form: { key: reference('k0') }, input: undefined });
  });

  it('seals what Core tools answer, and serves hooks only under a valid authority', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ov = vault();
    ov.values.set(SECRET, 'k0');
    const service = {
      call: async () => ({ text: `history: ${SECRET}`, data: { count: 1 } }),
      assertAuthority: (authority) => { if (authority !== 'good') throw new Error('revoked'); },
    };
    const socketPath = localSocketPath(dir, 'seal');
    const server = await startActionApi({ socketPath, service, logger: null, sealer: sealerOver(ov) });
    t.after(() => stopActionApi(server));
    const endpoint = { socketPath, authority: 'good', client: 'mcp' };
    assert.deepEqual(await callTool(endpoint, 'messages', {}), { text: `history: ${reference('k0')}`, data: { count: 1 } });
    const answer = await askSealer({ op: 'unseal', tool: 'Bash', value: { command: `echo ${reference('k0')}` } }, endpoint);
    assert.equal(answer.value.command, `echo ${SECRET}`);
    await assert.rejects(askSealer({ op: 'unseal', tool: 'Bash', value: {} }, { ...endpoint, authority: 'bad' }), /revoked/);
    ov.down = true;
    assert.match((await callTool(endpoint, 'messages', {})).text, /withheld this tool result/);
  });

  it('gives a runtime tool the value and the model the reference', async () => {
    const ov = vault();
    ov.values.set(SECRET, 'k0');
    const sealer = sealerOver(ov);
    const ask = ({ op, tool, value }) => (op === 'unseal' ? sealer.unsealInput(tool, value) : sealer.sealResult(value));
    const pre = (tool) => sealHookOutput({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command: `run ${reference('k0')}` } }, { ask });
    assert.deepEqual((await pre('Bash')).hookSpecificOutput.updatedInput, { command: `run ${SECRET}` });
    // Another model, or a chat, would read these arguments.
    for (const tool of ['Agent', 'mcp__personal_agent__send_message']) assert.equal(await pre(tool), null);
    const post = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: SECRET, stderr: '', interrupted: false } };
    assert.deepEqual((await sealHookOutput(post, { ask })).hookSpecificOutput.updatedToolOutput,
      { stdout: reference('k0'), stderr: '', interrupted: false });
    assert.deepEqual(await sealHookOutput({ ...post, tool_response: SECRET }, { codex: true, ask }), { decision: 'block', reason: reference('k0') });
    assert.equal(await sealHookOutput({ ...post, tool_response: { stdout: 'ok' } }, { ask }), null);

    const broken = async () => { throw new Error('ECONNREFUSED'); };
    const denied = await sealHookOutput({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: reference('k0') } }, { ask: broken });
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    const hidden = await sealHookOutput(post, { ask: broken });
    assert.match(hidden.hookSpecificOutput.updatedToolOutput.stdout, /withheld this tool result/);
    assert.equal(hidden.hookSpecificOutput.updatedToolOutput.interrupted, false);
  });

  it('refuses to start on a server without the seal route, not on one that is down', async () => {
    const missing = { json: async () => { throw Object.assign(new Error('x'), { httpStatus: 404 }); } };
    await assert.rejects(sealerOver(missing).supported(), /sealSecrets is on, but .*0\.5\.7/);
    assert.equal(await sealerOver(vault({ down: true })).supported(), true);
    assert.equal(await new SecretSealer({ connect: () => missing, auto: true }).supported(), false);
  });

  it('keeps working by default while OpenViking is down, without the keys it can tell by format', async () => {
    const ov = vault({ down: true });
    let time = 0;
    const sealer = new SecretSealer({ connect: () => ov, auto: true, now: () => time });
    const key = `ghp_${'a1'.repeat(12)}`;
    const ordinary = envelope('om_1', '明天几点开会');
    assert.deepEqual((await sealer.sealEvent(ordinary)).content, { title: undefined, text: '明天几点开会' });
    const cut = await sealer.sealEvent(envelope('om_2', `用 ${key}`));
    assert.match(cut.content.text, /^用 \[REDACTED\]\n\[OpenViking could not store a secret/);
    assert.deepEqual(await sealer.sealResult({ stdout: `token = next() ${key}` }), { value: { stdout: 'token = next() [REDACTED]' } });
    assert.equal(ov.calls.length, 1, 'no wait on a server that just failed');
    assert.equal(await sealer.sealEdit(ordinary, '明天开会'), ordinary);
    await assert.rejects(sealer.sealEdit(envelope('om_1', key), 'x'));
    await assert.rejects(sealer.sealEdit(ordinary, reference('k0')));
    time = 60_000;
    ov.down = false;
    assert.equal((await sealer.sealEvent(envelope('om_3', SECRET))).content.text, reference('k0'));
  });

  it('by default leaves a runtime that cannot use references alone', async () => {
    const auto = { sealSecrets: 'auto' };
    assert.match(assembleConversationPolicy(auto, { runtime: 'claude' }), /## Sealed secrets/);
    assert.doesNotMatch(assembleConversationPolicy(auto, { runtime: 'opencode' }), /Sealed secrets/);
    const sealer = new SecretSealer({ connect: () => vault(), auto: true, active: () => false });
    const sent = envelope('om_1', SECRET);
    assert.equal(await sealer.sealEvent(sent), sent);
  });

  it('does the same for Pi\'s own tools through the extension', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
    const saved = { ...process.env };
    const ov = vault();
    ov.values.set(SECRET, 'k0');
    const socketPath = localSocketPath(dir, 'pi');
    const server = await startActionApi({ socketPath, service: { assertAuthority() {} }, logger: null, sealer: sealerOver(ov) });
    t.after(async () => {
      await stopActionApi(server);
      fs.rmSync(dir, { recursive: true, force: true });
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    for (const key of Object.keys(process.env)) if (key.startsWith('PERSONAL_AGENT_')) delete process.env[key];
    Object.assign(process.env, { PERSONAL_AGENT_MCP_CONFIG: '{}', PERSONAL_AGENT_SOCKET: socketPath, PERSONAL_AGENT_SEAL_SECRETS: '1' });
    const handlers = new Map();
    personalAgentMcp({ registerMcpServer() {}, on: (name, handler) => handlers.set(name, handler) });
    const call = { toolName: 'bash', input: { command: `run ${reference('k0')}` } };
    assert.equal(await handlers.get('tool_call')(call), undefined);
    assert.equal(call.input.command, `run ${SECRET}`);
    const result = { toolName: 'bash', content: [{ type: 'text', text: SECRET }, { type: 'image', data: 'x' }], details: { out: SECRET } };
    assert.deepEqual(await handlers.get('tool_result')(result),
      { content: [{ type: 'text', text: reference('k0') }, { type: 'image', data: 'x' }], details: { out: reference('k0') } });
    ov.down = true;
    assert.equal((await handlers.get('tool_call')({ toolName: 'bash', input: { command: reference('k0') } })).block, true);
    const hidden = await handlers.get('tool_result')(result);
    assert.equal(hidden.isError, true);
    assert.ok(!JSON.stringify(hidden).includes(SECRET));
  });

  it('adds its policy and hooks only when it is on', () => {
    const on = { sealSecrets: true };
    for (const assemble of [assembleConversationPolicy, assembleWorkerPolicy]) {
      assert.match(assemble(on), /## Sealed secrets/);
      assert.doesNotMatch(assemble({}), /Sealed secrets/);
    }
    const own = { PostToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] };
    assert.equal(withSealHooks({}, own), own);
    assert.equal(withSealHooks(on, own).PostToolUse.length, 2);
    assert.deepEqual(codexHookArgs({}, { PreToolUse: { command: 'x', timeout: 10 } }), ['-c', 'hooks.PreToolUse=[{hooks=[{type="command",command="x",timeout=10}]}]']);
    assert.match(codexHookArgs(on, { PreToolUse: { command: 'x' } })[1], /^hooks\.PreToolUse=\[\{.*\},\{.*--codex.*\}\]$/);
  });
});
