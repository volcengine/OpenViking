// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatEvent } from './event-fixture.mjs';
import { describe, it } from 'node:test';
import {
  EFFORT_LEVELS,
  commandCandidate,
  executeCommand,
  matchPrefix,
  parseCommand,
} from '../src/commands.mjs';
import { RUNTIME_IDS } from '../src/runtime-catalog.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { getConnectorManifest } from '../src/connectors/catalog.mjs';
import { ListenFile } from '../src/listen-config.mjs';
import { registerNameResolver } from '../src/roster.mjs';

function fakeCodex(overrides = {}) {
  const calls = [];
  return {
    calls,
    runtime: 'codex',
    threadId: 'th-live',
    model: '',
    effort: 'medium',
    async listModels() { return [{ id: this.model || 'gpt-default', isDefault: true, efforts: EFFORT_LEVELS }]; },
    state: { connected: true, activeTurn: 0, queued: 0 },
    turnInProgress: false,
    async interruptTurn() { calls.push(['interrupt']); },
    async rotateSession(options) { calls.push(['rotate', options]); return 'th-new'; },
    async setModel(model) { calls.push(['setModel', model]); return 'th-new'; },
    async setEffort(effort) { calls.push(['setEffort', effort]); return 'th-new'; },
    async snapshot({ catalog = 'cached' } = {}) {
      const models = catalog === 'refresh' ? await this.listModels?.() ?? [] : [];
      return {
        runtime: this.runtime,
        session: { id: this.threadId, connected: this.state.connected },
        model: this.model,
        resolvedModel: this.resolvedModel,
        effort: this.effort,
        queued: this.state.queued,
        work: this.workStatus ?? {
          working: this.turnInProgress,
          startedAtMs: null,
          connected: this.state.connected,
          queued: this.state.queued,
          switching: false,
        },
        capabilities: {
          effortControl: 'selectable',
        },
        models,
      };
    },
    async transition(request) {
      if (request.kind === 'new-session') {
        await this.interruptTurn();
        return { ok: true, threadId: await this.rotateSession({ resume: false }) };
      }
      if (request.kind === 'select-runtime') {
        calls.push(['runtime', request.runtime]);
        const unchanged = this.runtime === request.runtime;
        this.runtime = request.runtime;
        return { ok: true, runtime: this.runtime, unchanged };
      }
      if (request.kind === 'select-model') {
        const result = await this.setModel(request.selector);
        return result && typeof result === 'object'
          ? { ok: true, ...result }
          : { ok: true, runtimeChanged: false, model: request.selector, threadId: result };
      }
      if (request.kind === 'select-effort') {
        const unchanged = this.effort === request.effort;
        if (!unchanged) await this.setEffort(request.effort);
        this.effort = request.effort;
        return {
          ok: true,
          effort: request.effort,
          unchanged,
        };
      }
      throw new Error(`unexpected transition ${request.kind}`);
    },
    ...overrides,
  };
}

describe('parseCommand', () => {
  it('returns null for anything that does not start with a slash', () => {
    assert.equal(parseCommand('hello'), null);
    assert.equal(parseCommand('说说 /new 是什么'), null);
    assert.equal(parseCommand(''), null);
    assert.equal(parseCommand(null), null);
  });

  it('matches exact names and unambiguous prefixes, case-insensitively', () => {
    assert.deepEqual(parseCommand('/new'), { name: 'new', arg: '' });
    assert.deepEqual(parseCommand('  /h  '), { name: 'help', arg: '' });
    assert.deepEqual(parseCommand('/M gpt-5.5'), { name: 'model', arg: 'gpt-5.5' });
    assert.deepEqual(parseCommand('/eff high'), { name: 'effort', arg: 'high' });
    assert.deepEqual(parseCommand('/run claude'), { name: 'runtime', arg: 'claude' });
    assert.deepEqual(parseCommand(' /primary STATUS '), { name: 'primary', arg: 'STATUS' });
    assert.deepEqual(parseCommand('/p'), { name: 'primary', arg: '' });
    assert.deepEqual(parseCommand('/task t12'), { name: 'task', arg: 't12' });
    assert.deepEqual(parseCommand('/tasks'), { name: 'tasks', arg: '' });
  });

  it('keeps everything after the command token as one arg', () => {
    assert.deepEqual(parseCommand('/model  a  b '), { name: 'model', arg: 'a  b' });
  });

  it('reports unknown and bare-slash tokens without a name', () => {
    const unknown = parseCommand('/foo bar');
    assert.equal(unknown.name, null);
    assert.equal(unknown.token, 'foo');
    assert.deepEqual(unknown.matches, []);
    assert.equal(parseCommand('/').name, null);
  });
});

describe('commandCandidate', () => {
  it('passes p2p text through unchanged', () => {
    assert.equal(commandCandidate(chatEvent({ chatType: 'p2p', content: ' /new ', mentions: [] })), '/new');
    assert.equal(commandCandidate(chatEvent({ chatType: 'p2p', content: '普通消息', mentions: [] })), '普通消息');
  });

  it('takes a group command only from a line that calls the bot itself', () => {
    const me = { key: '@_user_1', name: 'Alpha', id: 'ou_bot12345678' };
    const other = { key: '@_user_2', name: 'Bob', id: 'ou_bob' };
    const group = (content, mentions, fields = {}) => chatEvent({ chatType: 'group', content, mentions, ...fields });
    assert.equal(commandCandidate(group('@_user_1 /help', [me]), { mention: 'me' }), '/help');
    assert.equal(commandCandidate(group('@_user_1 /tasks t3', [me]), { mention: 'me' }), '/tasks t3');
    assert.equal(commandCandidate(group('/tasks @_user_1', [me]), { mention: 'me' }), '/tasks');
    assert.equal(commandCandidate(group('\u200b@_user_1 /tasks', [me]), { mention: 'me' }), '/tasks', 'Lark puts a zero-width space before a mention');
    // Someone else's line, or one that calls both, is not the bot's command.
    assert.equal(commandCandidate(group('@_user_2 /help', [other]), { mention: 'other' }), null);
    assert.equal(commandCandidate(group('@_user_1 @_user_2 /help', [me, other]), { mention: 'mixed' }), null);
    // No mention, or a Connector that cannot say whether the bot was called.
    assert.equal(commandCandidate(group('/help', []), { mention: null }), null);
    assert.equal(commandCandidate(group('@_user_1 /help', [me])), null);
    // Another bot's line never runs a command.
    assert.equal(commandCandidate(group('@_user_1 /help', [me], { senderType: 'bot' }), { mention: 'me' }), null);
    // Ordinary text that calls the bot stays a message, so it can still be an
    // approval reply or reach the model.
    assert.equal(commandCandidate(group('@_user_1 你好', [me]), { mention: 'me' }), null);
    assert.equal(commandCandidate(group('@_user_1 发送 1', [me]), { mention: 'me' }), null);
    // Writes are recognised here too; the command layer refuses them outside a
    // direct chat before they can change anything.
    assert.equal(commandCandidate(group('@_user_1 /new', [me]), { mention: 'me' }), '/new');
    assert.equal(commandCandidate(group('@_user_1 /model gpt-5.5', [me]), { mention: 'me' }), '/model gpt-5.5');
  });

  it('opens a group command on Lark only, whose mentions are placeholders', () => {
    const me = { key: '@_user_1', name: 'Alpha', id: 'ou_bot12345678' };
    // Slack and OneBot keep the display name in the text ("@Alpha /help"), so a
    // group line there would never parse; it stays ordinary input for now.
    assert.equal(commandCandidate(chatEvent({ source: 'slack', chatType: 'group', content: '@Alpha /help', mentions: [me] }), { mention: 'me' }), null);
    assert.equal(commandCandidate(chatEvent({ source: 'onebot', chatType: 'group', content: '@Alpha /help', mentions: [me] }), { mention: 'me' }), null);
    // A direct chat keeps its commands on every Connector.
    assert.equal(commandCandidate(chatEvent({ source: 'slack', chatType: 'p2p', content: '/help', mentions: [] })), '/help');
    assert.equal(commandCandidate(chatEvent({ source: 'onebot', chatType: 'p2p', content: '/tasks', mentions: [] })), '/tasks');
  });
});

describe('commandCandidate on a card', () => {
  const choice = (value, { option, chatType = 'p2p' } = {}) => ({
    ...chatEvent({ kind: 'message.action', messageType: 'card_action', chatType, messageId: 'ca_choice', parentId: 'om_card123456789' }),
    data: { interaction: { value, ...(option === undefined ? {} : { option }) } },
  });

  it('opens the task picked in the /tasks dropdown', () => {
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks' }, { option: 't12' })), '/tasks t12');
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks' }, { option: 'stop t12' })), null);
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks' })), null);
  });

  it('runs the /tasks a refresh button was drawn by, and nothing else', () => {
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks', arg: '', refresh: true })), '/tasks');
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks', arg: 't3', refresh: true })), '/tasks t3');
    // The button names its argument; an option on it is ignored.
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks', arg: 't3', refresh: true }, { option: 't4' })), '/tasks t3');
    for (const arg of ['stop t3', 't3 x', undefined, null, 3]) {
      assert.equal(commandCandidate(choice({ superagent_command: '/tasks', arg, refresh: true })), null, String(arg));
    }
    assert.equal(commandCandidate(choice({ superagent_command: '/new', arg: '', refresh: true })), null);
    // Group cards have no controls that run commands.
    assert.equal(commandCandidate(choice({ superagent_command: '/tasks', arg: '', refresh: true }, { chatType: 'group' })), null);
  });
});

describe('matchPrefix', () => {
  it('lets an exact match win over longer candidates and reports ambiguity', () => {
    assert.deepEqual(matchPrefix('low', ['low', 'lower']), ['low']);
    assert.deepEqual(matchPrefix('m', ['low', 'minimal', 'medium']), ['minimal', 'medium']);
    assert.deepEqual(matchPrefix('', ['low', 'minimal', 'medium']), []);
  });
});

describe('executeCommand', () => {
  it('shows current settings on a fact strip and distinct selectable and refused model IDs in tables', async () => {
    const runtime = fakeCodex({ model: 'model-a', listModels: async () => [
      { id: 'model-a', displayName: 'Model A', efforts: ['medium', 'high'] },
      { id: 'invalid?model' },
    ] });
    const model = await executeCommand(parseCommand('/model'), runtime);
    const stripFacts = (strip) => {
      assert.equal(strip.tag, 'column_set');
      assert.equal(strip.background_style, 'grey');
      return strip.columns.map((column) => column.elements[0].content);
    };
    assert.deepEqual(model.card.header, { template: 'indigo', title: { tag: 'plain_text', content: '模型' } });
    assert.deepEqual(stripFacts(model.card.body.elements[0]),
      ["<font color='grey'>Runtime</font>\n**codex**", "<font color='grey'>当前模型</font>\n**model-a**"]);
    const tables = model.card.body.elements.filter(({ tag }) => tag === 'table');
    assert.equal(tables.length, 2);
    assert.deepEqual(tables[0].rows, [{ model: 'model-a', details: 'Model A' }]);
    assert.deepEqual(tables[1].rows, [{ model: 'invalid?model', details: '含 ?' }]);
    const effort = await executeCommand(parseCommand('/effort'), runtime);
    assert.deepEqual(effort.card.header, { template: 'indigo', title: { tag: 'plain_text', content: '推理档位' } });
    assert.deepEqual(stripFacts(effort.card.body.elements[0]),
      ["<font color='grey'>模型</font>\n**model-a**", "<font color='grey'>当前档位</font>\n**medium**"]);
    // Every level on one line, the current one in bold.
    assert.deepEqual(effort.card.body.elements[1], { tag: 'markdown', content: "<font color='grey'>可选</font>　**medium** · high" });
  });

  it('dispatches primary commands without reading or changing the runtime', async () => {
    const command = parseCommand('/primary status');
    const outcome = { ok: true, text: '当前主 IM：飞书（lark）' };
    assert.deepEqual(await executeCommand(command, null, { primary: (parsed) => {
      assert.deepEqual(parsed, command);
      return outcome;
    } }), outcome);
    assert.equal((await executeCommand(command, null)).ok, false);
    const help = await executeCommand(parseCommand('/help'), fakeCodex());
    assert.match(help.text, /\/primary status/);
  });

  it('uses the resolved default model for effort instead of the catalog union', async () => {
    const agent = fakeCodex({ model: '', resolvedModel: 'gpt-active', listModels: async () => [
      { id: 'gpt-active', efforts: ['medium', 'high', 'max', 'ultra'] },
      { id: 'gpt-other', isDefault: true, efforts: ['minimal'] },
    ] });
    const listing = await executeCommand({ name: 'effort', arg: '' }, agent);
    assert.match(listing.text, /可选：medium、high、max、ultra/);
    assert.doesNotMatch(listing.text, /minimal|managed/);
    assert.equal((await executeCommand({ name: 'effort', arg: 'ultra' }, agent)).ok, true);
    assert.deepEqual(agent.calls, [['setEffort', 'ultra']]);
  });

  it('does not borrow effort levels when current model capabilities are unknown or empty', async () => {
    for (const models of [[], [{ id: 'gpt-current', efforts: [] }, { id: 'other', efforts: ['high'] }]]) {
      const agent = fakeCodex({ model: 'gpt-current', listModels: async () => models });
      const listing = await executeCommand({ name: 'effort', arg: '' }, agent);
      assert.doesNotMatch(listing.text, /可选：/);
      assert.equal((await executeCommand({ name: 'effort', arg: 'high' }, agent)).ok, false);
      assert.deepEqual(agent.calls, []);
    }
  });

  it('help reports commands and current session state', async () => {
    const codex = fakeCodex({ threadId: 'th-42', model: 'gpt-x', effort: 'high' });
    const outcome = await executeCommand({ name: 'help', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /\/new/);
    assert.match(outcome.text, /th-42/);
    assert.match(outcome.text, /gpt-x/);
    assert.match(outcome.text, /high/);
    assert.match(outcome.text, /\/runtime/);
    assert.doesNotMatch(outcome.text, /claude:|codex:/);
    assert.doesNotMatch(outcome.text, /restart/);
    assert.equal(codex.calls.length, 0);
  });

  it('help reports TraeX effort controls', async () => {
    const agent = fakeCodex({ runtime: 'traex', threadId: 'th-42', model: 'gpt-5.5', effort: 'medium' });
    const outcome = await executeCommand({ name: 'help', arg: '' }, agent);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /\/effort/);
    assert.match(outcome.text, /当前模型的推理档位/);
    assert.match(outcome.text, /推理档位：medium/);
  });

  it('new rotates the session without resume', async () => {
    const codex = fakeCodex({ model: 'gpt-5.5' });
    const outcome = await executeCommand({ name: 'new', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /th-new/);
    assert.deepEqual(outcome.card.header, { template: 'indigo', title: { tag: 'plain_text', content: '新会话' } });
    assert.deepEqual(outcome.card.body.elements, [
      { tag: 'column_set', flex_mode: 'none', background_style: 'grey', horizontal_spacing: '8px', columns: [
        { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: "<font color='grey'>Runtime</font>\n**codex**" }] },
        { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: "<font color='grey'>Model</font>\n**gpt-5.5**" }] },
      ] },
      { tag: 'div', text: { tag: 'plain_text', content: '会话 ID：th-new', text_size: 'notation', text_color: 'grey' } },
    ]);
    assert.deepEqual(codex.calls, [['interrupt'], ['rotate', { resume: false }]]);
    // The icon is the daemon's to add (COMMAND_CARD_ICON), the same on every command card.
    assert.equal('cardIcon' in outcome, false);
  });

  it('new shows only the runtime and a reconnect note when model and session are unknown', async () => {
    const codex = fakeCodex();
    codex.rotateSession = async () => null;
    const outcome = await executeCommand({ name: 'new', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    const [facts, line] = outcome.card.body.elements;
    assert.deepEqual(facts.columns.map((column) => column.elements[0].content), ["<font color='grey'>Runtime</font>\n**codex**"]);
    assert.equal(line.text.content, '待 Runtime 重连');
    assert.equal(outcome.card.body.elements.length, 2);
  });

  it('treats the removed /restart command as unknown', () => {
    assert.deepEqual(parseCommand('/restart'), {
      name: null,
      arg: '',
      token: 'restart',
      matches: [],
    });
  });

  it('new while disconnected still succeeds with a deferred message', async () => {
    const codex = fakeCodex({ rotateSession: async () => null });
    const outcome = await executeCommand({ name: 'new', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /重连/);
  });

  it('status reports active duration without consulting subagents', async () => {
    const codex = fakeCodex({
      runtime: 'codex',
      model: 'gpt-5.6-sol',
      workStatus: {
        working: true,
        startedAtMs: Date.now() - 125_000,
        connected: true,
        queued: 2,
        switching: false,
      },
    });
    const outcome = await executeCommand({ name: 'status', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /模型工作中，已持续 2 分/);
    assert.match(outcome.text, /排队消息：2/);
    assert.equal(codex.calls.length, 0);
  });

  it('model without an arg reports the current model and the available options', async () => {
    const codex = fakeCodex({
      model: '',
      listModels: async () => [
        { id: 'gpt-5.5', efforts: ['low', 'medium'] },
        { id: 'gpt-5.5-codex', efforts: [] },
      ],
    });
    const outcome = await executeCommand({ name: 'model', arg: '' }, codex);
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /（默认）/);
    assert.match(outcome.text, /可选：gpt-5\.5、gpt-5\.5-codex/);
    assert.equal(codex.calls.length, 0);
  });

  it('names a runtime with no model chosen as its default, never as the runtime id', async () => {
    // Pi reports its canonical default ("pi"), which is the manifest's runtime
    // selector. Nobody chose it and /model cannot set it; what the session runs
    // on is the fact worth naming.
    const pi = fakeCodex({
      runtime: 'pi',
      model: 'pi',
      resolvedModel: 'ollama/deepseek-v4.1-flash:1017',
      listModels: async () => [{ id: 'ollama/deepseek-v4.1-flash:1017', efforts: ['high'] }],
    });

    const help = await executeCommand({ name: 'help', arg: '' }, pi);
    assert.match(help.text, /模型：默认（ollama\/deepseek-v4\.1-flash:1017）/);
    assert.doesNotMatch(help.text, /模型：pi/);

    const status = await executeCommand({ name: 'status', arg: '' }, pi);
    assert.match(status.text, /模型：默认（ollama\/deepseek-v4\.1-flash:1017）/);

    const model = await executeCommand({ name: 'model', arg: '' }, pi);
    assert.match(model.text, /当前模型：默认（ollama\/deepseek-v4\.1-flash:1017）/);
    // Already named by the default, so it is not repeated as 实际模型.
    assert.doesNotMatch(model.text, /实际模型/);
    assert.doesNotMatch(model.text, /当前模型：pi/);

    // Without a session model to name, it is just 默认.
    const bare = fakeCodex({ runtime: 'pi', model: 'pi', listModels: async () => [] });
    assert.match((await executeCommand({ name: 'help', arg: '' }, bare)).text, /模型：默认\n/);
    assert.match((await executeCommand({ name: 'model', arg: '' }, bare)).text, /当前模型：默认\n/);
  });

  it('model resolves prefixes against the live list and rejects unknown or ambiguous names', async () => {
    const codex = fakeCodex({
      listModels: async () => [
        { id: 'gpt-5.5', efforts: [] },
        { id: 'gpt-5.5-codex', efforts: [] },
      ],
    });

    const prefixed = await executeCommand({ name: 'model', arg: 'gpt-5.5-c' }, codex);
    assert.equal(prefixed.ok, true);
    assert.deepEqual(codex.calls, [['setModel', 'gpt-5.5-codex']]);

    const exact = await executeCommand({ name: 'model', arg: 'gpt-5.5' }, codex);
    assert.equal(exact.ok, true);
    assert.deepEqual(codex.calls.at(-1), ['setModel', 'gpt-5.5']);

    const ambiguous = await executeCommand({ name: 'model', arg: 'gpt' }, codex);
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.text, /歧义/);

    const unknown = await executeCommand({ name: 'model', arg: 'claude-x' }, codex);
    assert.equal(unknown.ok, false);
    assert.match(unknown.text, /未找到模型/);
    assert.equal(codex.calls.length, 2);
  });

  it('model accepts a raw name when no list is available and rejects garbage', async () => {
    const codex = fakeCodex({ listModels: async () => [] });
    const outcome = await executeCommand({ name: 'model', arg: 'gpt-5.5-codex' }, codex);
    assert.equal(outcome.ok, true);
    assert.deepEqual(codex.calls, [['setModel', 'gpt-5.5-codex']]);

    const bad = await executeCommand({ name: 'model', arg: 'rm -rf /' }, codex);
    assert.equal(bad.ok, false);
    assert.equal(codex.calls.length, 1);
  });

  it('rejects cross-runtime model selectors without switching', async () => {
    const agent = fakeCodex({ runtime: 'claude', model: 'sonnet',
      listModels: async () => [{ id: 'sonnet', efforts: ['medium'] }] });
    for (const arg of ['gpt-5.6-sol', 'codex:gpt-5.6-sol', 'pi', 'traex']) {
      const result = await executeCommand({ name: 'model', arg }, agent);
      assert.equal(result.ok, false);
      assert.match(result.text, /\/runtime/);
    }
    assert.deepEqual(agent.calls, []);
  });

  it('accepts a same-runtime qualifier and preserves the session', async () => {
    const agent = fakeCodex({ runtime: 'claude', model: 'sonnet',
      listModels: async () => [{ id: 'sonnet' }, { id: 'opus' }] });
    const result = await executeCommand({ name: 'model', arg: 'claude:op' }, agent);
    assert.equal(result.ok, true);
    assert.deepEqual(agent.calls, [['setModel', 'opus']]);
    assert.match(result.text, /从你下次发消息起生效，上下文保留/);
    assert.doesNotMatch(result.text, /新会话/);
    assert.equal((await executeCommand({ name: 'model', arg: 'claude:' }, agent)).ok, false);
  });

  it('shows Claude versions and accepts resolved model ids', async () => {
    const agent = fakeCodex({ runtime: 'claude', model: 'sonnet',
      listModels: async () => [{ id: 'sonnet', displayName: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5' }] });
    const listing = await executeCommand({ name: 'model', arg: '' }, agent);
    assert.match(listing.text, /可选：Sonnet 5\.5（sonnet · claude-sonnet-5-5）/);
    assert.match(listing.text, /实际模型：claude-sonnet-5-5/);
    const result = await executeCommand({ name: 'model', arg: 'claude-sonnet-5-5' }, agent);
    assert.equal(result.ok, true);
    assert.deepEqual(agent.calls, [['setModel', 'claude-sonnet-5-5']]);
  });

  it('lists runtimes without consulting the model backend', async () => {
    const agent = fakeCodex({ listModels() { assert.fail('runtime listing is local'); } });
    const result = await executeCommand({ name: 'runtime', arg: '' }, agent);
    assert.match(result.text, /当前 Runtime：codex/);
    assert.match(result.text, /claude/);
    assert.deepEqual(agent.calls, []);
  });

  it('lists the runtimes this machine can start, not the whole catalogue', async () => {
    const agent = fakeCodex();
    const availability = Object.fromEntries(RUNTIME_IDS.map((id) => [id, { available: ['pi', 'dsh'].includes(id) }]));
    const result = await executeCommand({ name: 'runtime', arg: '' }, agent, { availability });

    assert.match(result.text, /^当前 Runtime：codex\n可选：pi、dsh\n/);
    assert.doesNotMatch(result.text, /traex|claude|opencode/);
  });

  it('selects runtime aliases and treats the current runtime as a no-op', async () => {
    const agent = fakeCodex();
    const switched = await executeCommand({ name: 'runtime', arg: 'trae' }, agent);
    assert.equal(switched.ok, true);
    assert.deepEqual(agent.calls, [['runtime', 'traex']]);
    const repeated = await executeCommand({ name: 'runtime', arg: 'traex' }, agent);
    assert.match(repeated.text, /当前已是 Runtime：traex（会话保留）/);
    assert.equal((await executeCommand({ name: 'runtime', arg: 'unknown' }, agent)).ok, false);
    assert.equal(agent.calls.length, 2);
  });

  it('rejects a stale model transition instead of reporting success', async () => {
    const agent = fakeCodex({ transition: async () => ({ ok: false, reason: 'stale-snapshot' }) });
    const result = await executeCommand({ name: 'model', arg: 'gpt-default' }, agent);
    assert.equal(result.ok, false);
    assert.match(result.text, /重试/);
  });

  it('keeps provider-qualified Pi model ids inside Pi', async () => {
    const agent = fakeCodex({ runtime: 'pi', model: 'google/gemini-pro',
      listModels: async () => [{ id: 'openai/gpt-4o' }] });
    for (const arg of ['pi:openai/gpt-4o', 'openai/gpt-4o']) {
      const result = await executeCommand({ name: 'model', arg }, agent);
      assert.equal(result.ok, true);
      assert.match(result.text, /上下文保留/);
      assert.deepEqual(agent.calls.at(-1), ['setModel', 'openai/gpt-4o']);
    }
  });

  it('switches TraeX effort while preserving the session', async () => {
    const agent = fakeCodex({
      runtime: 'traex',
      model: 'gpt-5.5',
      effort: 'medium',
      listModels: async () => [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high'] }],
    });
    const result = await executeCommand({ name: 'effort', arg: 'high' }, agent);
    assert.equal(result.ok, true);
    assert.equal(result.text, '已切换推理档位：high（从你下次发消息起生效，上下文保留）');
    assert.deepEqual(agent.calls, [['setEffort', 'high']]);
    const repeated = await executeCommand({ name: 'effort', arg: 'high' }, agent);
    assert.equal(repeated.text, '当前已是推理档位：high（上下文保留）');
    assert.equal(agent.calls.length, 1);
  });

  it('effort prefix-matches a level and rejects ambiguous or unknown input', async () => {
    const codex = fakeCodex();
    const high = await executeCommand({ name: 'effort', arg: 'h' }, codex);
    assert.equal(high.ok, true);
    assert.match(high.text, /从你下次发消息起生效，上下文保留/);
    assert.deepEqual(codex.calls, [
      ['setEffort', 'high'],
    ]);

    const ambiguous = await executeCommand({ name: 'effort', arg: 'm' }, codex);
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.text, /minimal、medium/);

    const unknown = await executeCommand({ name: 'effort', arg: 'turbo' }, codex);
    assert.equal(unknown.ok, false);
    assert.equal(codex.calls.length, 1);
  });

  it('saves effort while disconnected without announcing a cleared session', async () => {
    const agent = fakeCodex({ state: { connected: false, activeTurn: 0, queued: 0 } });
    const result = await executeCommand({ name: 'effort', arg: 'high' }, agent);
    assert.equal(result.text, '已切换推理档位：high（从你下次发消息起生效，上下文保留）');
    assert.deepEqual(agent.calls, [['setEffort', 'high']]);
  });

  it('does not report success when the runtime rejects an effort', async () => {
    const agent = fakeCodex({ transition: async () => ({ ok: false, reason: 'unsupported-effort' }) });
    const result = await executeCommand({ name: 'effort', arg: 'high' }, agent);
    assert.equal(result.ok, false);
    assert.equal(result.text, '不支持的档位：high');
  });

  it('effort validates against the current model and rejects unsupported levels', async () => {
    const codex = fakeCodex({
      model: 'gpt-5.6-sol',
      listModels: async () => [
        { id: 'gpt-5.5', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
        { id: 'gpt-5.6-sol', efforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
      ],
    });

    const unsupported = await executeCommand({ name: 'effort', arg: 'minimal' }, codex);
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.text, /不支持的档位：minimal/);
    assert.match(unsupported.text, /none、low、medium、high、xhigh/);
    assert.equal(codex.calls.length, 0);

    const none = await executeCommand({ name: 'effort', arg: 'n' }, codex);
    assert.equal(none.ok, true);
    assert.deepEqual(codex.calls, [['setEffort', 'none']]);

    const listing = await executeCommand({ name: 'effort', arg: '' }, codex);
    assert.match(listing.text, /可选：none、low、medium、high、xhigh/);
  });

  it('unknown commands answer with help instead of reaching codex', async () => {
    const codex = fakeCodex();
    const outcome = await executeCommand({ name: null, arg: '', token: 'foo', matches: [] }, codex);
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /未知命令：\/foo/);
    assert.match(outcome.text, /可用命令/);
    assert.equal(codex.calls.length, 0);
  });
});

describe('executeCommand in a group', () => {
  it('lists the group task queries in /help', async () => {
    const codex = fakeCodex({ model: 'gpt-5.5' });
    const help = await executeCommand(parseCommand('/help'), codex, { publicView: true });
    assert.equal(help.ok, true);
    assert.match(help.text, /群里可用的只读命令/);
    assert.match(help.text, /\/tasks — 查看这个群里的后台任务/);
    assert.match(help.text, /\/task <编号>/);
    assert.doesNotMatch(help.text, /\/workers/);
  });

  it('refuses every command that changes the session or a setting, before touching the runtime', async () => {
    const codex = fakeCodex({ model: 'gpt-5.5' });
    for (const line of ['/new', '/skills', '/runtime codex', '/model gpt-5.5', '/effort high', '/primary', '/primary status']) {
      const outcome = await executeCommand(parseCommand(line), codex, { publicView: true });
      assert.equal(outcome.ok, false, line);
      assert.match(outcome.text, /^群里只能用 \/help、\/status、\/tasks、\/task <编号>/, line);
    }
    const unknown = await executeCommand(parseCommand('/foo'), codex, { publicView: true });
    assert.match(unknown.text, /^未知命令：\/foo\n\n群里只能用/);
    assert.deepEqual(codex.calls, []);
  });
});

describe('/status and listen', () => {
  // The daemon's /status path with listen.json and the store stubbed.
  function daemonWith(t, listen, { judge = null } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'status-listen-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'listen.json');
    fs.writeFileSync(file, JSON.stringify(listen));
    const since = [];
    const daemon = {
      agentRuntime: { snapshot: async () => ({ runtime: 'pi', model: 'model-a', work: { working: false, connected: true, queued: 0 } }) },
      connectors: {
        isOwner: (event) => event.senderId === 'ou_owner',
        manifests: () => ['lark', 'weixin', 'email'].map((id) => [id, getConnectorManifest(id)]),
        self: (id) => (id === 'lark' ? { id: 'ou_bot' } : null),
      },
      store: {
        heldCount: (sinceMs) => { since.push(sinceMs); return 5; },
        chatName: (chatId) => (chatId === 'oc_release' ? '发版群' : null),
      },
      listenFile: new ListenFile({ file, judge: Boolean(judge) }),
      harness: { listen: { judgeStatus: () => judge } },
      listenStatus: PersonalAgentDaemon.prototype.listenStatus,
      tasks: null, workerSettings: null, runtimesAvailableHere: () => null, recordSystemActivity() {},
    };
    const run = (event) => PersonalAgentDaemon.prototype.runCommand.call(daemon, parseCommand('/status'),
      { senderType: 'user', ...event }, null, '/status');
    return { run, file, since };
  }

  it('shows the owner every configured chat, what was held, a broken file and the instances blind to @mentions', async (t) => {
    const { run, file, since } = daemonWith(t, { '*': 'mention', chats: { oc_release: 'all', oc_quiet: { keywords: ['x'] } } });
    const before = Date.now();
    const owner = await run({ chatType: 'p2p', chatId: 'oc_dm', senderId: 'ou_owner' });
    assert.ok(since[0] >= before - 24 * 60 * 60 * 1_000 && since[0] <= Date.now() - 24 * 60 * 60 * 1_000 + 1_000);
    assert.match(owner.text, /\n群里叫醒它：被找时（默认）\n单独设置的群：发版群 每条消息 · oc_quiet 被找时（默认）\n近 24 小时压下：5 条（只作上下文）\n看不到 @ 的实例：weixin$/);
    // A card writes @ full width, so it can never mention anyone.
    assert.match(JSON.stringify(owner.card), /看不到 ＠ 的实例/);
    // A hand edit that broke the file keeps the last good config and says so.
    fs.writeFileSync(file, '{"chat": {}}');
    assert.match((await run({ chatType: 'p2p', chatId: 'oc_dm', senderId: 'ou_owner' })).text,
      /listen\.json：有错误，仍用上一份：listen\.json key "chat" is unknown/);
  });

  it('shows the owner the judge backend and its last error', async (t) => {
    const { run } = daemonWith(t, { '*': 'smart' }, { judge: { api: 'systemone', model: 'doubao-lite', error: 'systemone judge: HTTP 401 AuthenticationError' } });
    const owner = await run({ chatType: 'p2p', chatId: 'oc_dm', senderId: 'ou_owner' });
    assert.match(owner.text, /\n群里叫醒它：判断相关时（默认）\n/);
    assert.match(owner.text, /\n判定后端：systemone · doubao-lite\n判定上次失败：systemone judge: HTTP 401 AuthenticationError\n/);
    const group = await run({ chatType: 'group', chatId: 'oc_x', senderId: 'ou_owner' });
    assert.doesNotMatch(group.text, /判定/, 'a group sees only its level');
  });

  it('shows a group only its own level, and someone else\'s direct chat nothing of it', async (t) => {
    const { run } = daemonWith(t, { '*': 'all', chats: { oc_release: 'mention' } });
    const group = await run({ chatType: 'group', chatId: 'oc_release', senderId: 'ou_lisi' });
    assert.match(group.text, /\n本群叫醒它：被找时$/);
    assert.doesNotMatch(group.text, /单独设置|压下|看不到|代答/);
    assert.match((await run({ chatType: 'group', chatId: 'oc_other', senderId: 'ou_owner' })).text, /\n本群叫醒它：每条消息$/);
    assert.doesNotMatch((await run({ chatType: 'p2p', chatId: 'oc_dm2', senderId: 'ou_lisi' })).text, /叫醒/);
  });

  it('shows proxy-reply mode in /status for the owner and enabled groups', async (t) => {
    const { run } = daemonWith(t, {
      '*': 'mention',
      replyForOwner: true,
      chats: { oc_release: { level: 'all', replyForOwner: false }, oc_proxy: { replyForOwner: true } },
    });
    const owner = await run({ chatType: 'p2p', chatId: 'oc_dm', senderId: 'ou_owner' });
    assert.match(owner.text, /\n群里叫醒它：被找时（默认）\n代答模式：开启（默认）\n单独设置的群：发版群 每条消息（代答关） · oc_proxy 被找时（默认，代答开）\n/);
    const enabledGroup = await run({ chatType: 'group', chatId: 'oc_proxy', senderId: 'ou_lisi' });
    assert.match(enabledGroup.text, /\n本群叫醒它：被找时\n本群代答模式：开启$/);
    const optOutGroup = await run({ chatType: 'group', chatId: 'oc_release', senderId: 'ou_lisi' });
    assert.match(optOutGroup.text, /\n本群叫醒它：每条消息$/);
    assert.doesNotMatch(optOutGroup.text, /代答/);
  });
});

describe('the listen judge profile', () => {
  it('names the agent, its owner, the soul, open tasks, the chat and its focus', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-profile-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'listen.json');
    fs.writeFileSync(file, JSON.stringify({ names: ['小维'], chats: { oc_team: { level: 'smart', focus: '发版' } } }));
    const tasks = [{ title: '修登录', status: 'running' }, { title: '旧的', status: 'done' }];
    // The roster names a Lark member only once warmed for that chat.
    const warmed = new Set();
    registerNameResolver((chatId, id) => (warmed.has(chatId) && id === 'ou_owner' ? '王总' : null));
    t.after(() => registerNameResolver(null));
    const owners = { lark: 'ou_owner', weixin: 'wx_owner' };
    const daemon = {
      config: { agentName: 'Vika', soulText: '我是 Vika。\n\n第二段' },
      connectors: { owner: (id) => (owners[id] ? { id: owners[id], target: {} } : null) },
      store: {
        chatName: (chatId) => (chatId === 'oc_team' ? '发版群' : null),
        latestSenderName: (instance, id) => (instance === 'weixin' && id === 'wx_owner' ? '老王' : null),
      },
      roster: { warm: async (chatId) => { warmed.add(chatId); return true; } },
      listenFile: new ListenFile({ file, judge: true }),
      tasks: { workingSet: () => tasks, isLive: (task) => task.status !== 'done' },
    };
    const profile = (event) => PersonalAgentDaemon.prototype.judgeProfile.call(daemon, event);
    assert.deepEqual(await profile({ connectorInstance: 'lark', source: 'lark', chatId: 'oc_team', chatType: 'group' }), {
      name: 'Vika', names: ['小维'], owner: '王总', role: '我是 Vika。\n\n第二段', tasks: ['修登录'], chat: '发版群', focus: '发版',
    });
    const other = await profile({ connectorInstance: 'weixin', source: 'weixin', chatId: 'oc_x', chatType: 'group' });
    assert.equal(other.owner, '老王', 'the name the owner\'s own lines carry');
    assert.deepEqual([...warmed], ['oc_team'], 'only a Lark chat has a roster to warm');
    assert.equal(other.chat, '');
    assert.equal(other.focus, '');
  });
});
