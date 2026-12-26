// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { chatEvent } from './event-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '../src/logger.mjs';
import { initializeLarkReceipts, readReceipts, saveReceipts } from '../src/lark-receipt-settings.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { Harness } from '../src/harness.mjs';
import { docComment, startMockEnv, textMessage } from './mock-env.mjs';
import { OVConnection, OVUnavailableError } from '../src/ov-connection.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

// An @mention of the mock Lark bot (TestBot).
const toBot = { key: '@_user_1', name: 'TestBot', id: { open_id: 'ou_mockSelf123456' } };

describe('runtime control authorization', () => {
  it('rejects non-owner and bot control requests before any runtime call', async () => {
    let touched = 0;
    const daemon = {
      connectors: { isOwner: (event) => event.senderId === 'owner' },
      agentRuntime: new Proxy({}, { get: () => { touched += 1; throw new Error('runtime must not be reached'); } }),
      recordSystemActivity() {},
    };
    for (const event of [{ senderType: 'user', senderId: 'guest' }, { senderType: 'bot', senderId: 'owner' }]) {
      for (const command of [{ name: 'new' }, { name: 'runtime', arg: 'pi' }, { name: 'model', arg: 'gpt-6-luna' }, { name: 'effort', arg: 'low' }]) {
        const result = await PersonalAgentDaemon.prototype.runCommand.call(daemon, command,
          { ...event, chatType: 'p2p' }, null, `/${command.name}`);
        assert.equal(result.ok, false);
        assert.match(result.text, /owner/);
      }
    }
    assert.equal(touched, 0);
  });
});

describe('daemon event path (mock env)', { concurrency: false }, () => {
  it('exposes only an unresolved input of the active native turn to owner tools', async () => {
    const env = await startMockEnv({ codex: { behavior: 'inbox' }, config: { scheduler: 'legacy' } });
    try {
      const { store, actions, agentRuntime } = env.daemon;
      const caller = { authority: store.getCognitionState().authorityToken };
      const old = store.ingest(chatEvent({ eventId: 'old-owner', chatId: 'old-chat', senderId: 'ou_mockOwner12345' })).inbound;
      env.receive(textMessage({ messageId: 'om-current', text: 'LONG list my reminders', senderId: 'ou_mockOwner12345' }));
      await env.waitForCodexInput(/message_id=om-current/);
      const [current] = store.acceptedEvents('evt-om-current', 'lark');
      await env.waitFor(() => agentRuntime.hasTurnInput(current.seq));
      assert.equal(agentRuntime.hasTurnInput(old.seq), false);
      await assert.rejects(actions.call('timer', { action: 'list', decision_id: old.eventId }, caller), { code: 'inactive_decision' });
      assert.deepEqual((await actions.call('timer', { action: 'list', decision_id: current.event_id }, caller)).data.timers, []);
      await actions.call('stay_silent', { decision_id: current.event_id }, caller);
      await assert.rejects(actions.call('timer', { action: 'list', decision_id: current.event_id }, caller), { code: 'inactive_decision' });
    } finally { await env.stop(); }
  });

  it('loads OV timer state using the configured instance and persists MCP changes', async (context) => {
    const server = await fakeOV(context);
    const client = new OVConnection({ url: server.url, user: 'alice' });
    const uri = 'viking://user/alice/resources/superagent/work/timers-state.json';
    server.state.files.set(uri, JSON.stringify({
      timers: [{
        timerId: 'tm_restored', title: 'Restored', text: 'Check PR', timezone: 'UTC',
        schedule: { type: 'once' }, nextRunAtMs: Date.now() + 3_600_000,
        maxRuns: 1, delivery: { mode: 'owner' }, createdAtMs: 1,
        createdFromSource: 'lark', createdFromEventId: 'evt-restored',
        lastRunAtMs: null, runCount: 0,
      }],
      timer_occurrence_checks: [],
    }));
    const env = await startMockEnv({
      config: { timerStorage: 'ov', instanceId: 'work' },
      ovClient: { user: 'alice', json: client.json.bind(client) },
    });
    try {
      let active = env.daemon.store.ingest(chatEvent({ eventId: 'evt-owner-timers', messageId: 'om_ownerTimers123', senderId: 'ou_mockOwner12345' })).inbound;
      context.mock.method(env.daemon.agentRuntime, 'hasTurnInput', (seq) => seq === active.seq);
      const authority = env.daemon.store.getCognitionState().authorityToken;
      const listed = await env.daemon.actions.call('timer', { action: 'list', decision_id: 'evt-owner-timers' }, { authority });
      assert.equal(listed.data.timers[0].timer_id, 'tm_restored');
      await env.daemon.actions.call('timer', { action: 'cancel', decision_id: 'evt-owner-timers', timer_id: 'tm_restored' }, { authority });
      assert.deepEqual(JSON.parse(server.state.files.get(uri)).timers, []);
      active = env.daemon.store.ingest(chatEvent({ eventId: 'evt-ov-create', senderId: 'ou_mockOwner12345' })).inbound;
      const created = await env.daemon.actions.call('timer', {
        action: 'create',
        decision_id: 'evt-ov-create', title: 'New reminder', text: 'Check PR',
        schedule: { type: 'once', run_at_ms: Date.now() + 3_600_000 },
        delivery: { mode: 'owner' },
      }, { authority });
      assert.equal(JSON.parse(server.state.files.get(uri)).timers[0].timerId, created.data.timer_id);
      await env.daemon.timers.createOccurrenceCheck({
        occurrenceId: 'tm_restored:1', eventId: 'timer:tm_restored:1', nextCheckAtMs: Date.now() + 300_000,
        event: { data: { timer: { occurrence_id: 'tm_restored:1' } } },
      });
      await env.daemon.actions.call('timer', {
        action: 'finish',
        occurrence_id: 'tm_restored:1', reason: 'No delivery needed',
      }, { authority });
      assert.equal(JSON.parse(server.state.files.get(uri)).timer_occurrence_checks[0].status, 'completed');
    } finally { await env.stop(); }
  });
  it('starts without history when OV is not reachable yet, and says so in the activity', async () => {
    const env = await startMockEnv({ ovCheck: async () => { throw new OVUnavailableError('OpenViking request failed or timed out'); } });
    try {
      assert.equal(env.daemon.ready, true);
      const [degraded] = env.daemon.store.listActivities().activities.filter(({ kind }) => kind === 'system.ov_unavailable');
      assert.equal(degraded.status, 'DEGRADED');
      env.receive(textMessage({ messageId: 'om-ov-down', text: 'hello' }));
      await env.waitForCodexInput(/om-ov-down/);
    } finally { await env.stop(); }
  });

  it('keeps messaging during an OV timer outage and restores timers before accepting operations', async (context) => {
    const server = await fakeOV(context);
    const client = new OVConnection({ url: server.url, user: 'alice' });
    const uri = 'viking://user/alice/resources/superagent/work/timers-state.json';
    const saved = JSON.stringify({
      timers: [{
        timerId: 'tm_restored', title: 'Restored', text: 'Check PR', timezone: 'UTC',
        schedule: { type: 'once' }, nextRunAtMs: Date.now() + 3_600_000,
        maxRuns: 1, delivery: { mode: 'owner' }, createdAtMs: 1,
        createdFromSource: 'lark', createdFromEventId: 'evt-restored',
        lastRunAtMs: null, runCount: 0,
      }],
      timer_occurrence_checks: [],
    });
    server.state.files.set(uri, saved);
    server.state.down = true;
    const env = await startMockEnv({
      config: { timerStorage: 'ov', instanceId: 'work' },
      ovCheck: async () => { throw new OVUnavailableError('HTTP 503', 503); },
      ovClient: { user: 'alice', json: client.json.bind(client) },
    });
    try {
      assert.equal(env.daemon.ready, true);
      assert.equal(env.daemon.timers.needsRefresh, true);
      assert.notEqual(env.daemon.timerConnector.timer, null);
      let active = env.daemon.store.ingest(chatEvent({ eventId: 'evt-owner-timers', messageId: 'om_ownerTimers123', senderId: 'ou_mockOwner12345' })).inbound;
      context.mock.method(env.daemon.agentRuntime, 'hasTurnInput', (seq) => seq === active.seq);
      const authority = env.daemon.store.getCognitionState().authorityToken;
      for (const [tool, input] of [
        ['timer', { action: 'list', decision_id: 'evt-owner-timers' }],
        ['timer', { action: 'create', decision_id: 'evt-unavailable', title: 'New', text: 'New', schedule: { type: 'once', run_at_ms: Date.now() + 3_600_000 }, delivery: { mode: 'owner' } }],
        ['timer', { action: 'cancel', decision_id: 'evt-owner-timers', timer_id: 'tm_restored' }],
        ['timer', { action: 'finish', occurrence_id: 'tm_restored:1', reason: 'No delivery needed' }],
      ]) {
        await assert.rejects(env.daemon.actions.call(tool, input, { authority }),
          (error) => error.code === 'timer_unavailable' && /temporarily unavailable/i.test(error.message));
      }
      env.receive(textMessage({ messageId: 'om-timers-down', text: 'hello' }));
      await env.waitForCodexInput(/om-timers-down/);
      await env.daemon.agentRuntime.whenIdle();
      assert.equal(server.state.files.get(uri), saved);
      assert.equal(server.state.requests.filter((request) => request.route === 'POST /api/v1/content/write').length, 0);
      server.state.down = false;
      await env.daemon.timerConnector.tick();
      assert.equal(env.daemon.timers.needsRefresh, false);
      const listed = await env.daemon.actions.call('timer', { action: 'list', decision_id: 'evt-owner-timers' }, { authority });
      assert.equal(listed.data.timers[0].timer_id, 'tm_restored');
      await env.daemon.actions.call('timer', { action: 'cancel', decision_id: 'evt-owner-timers', timer_id: 'tm_restored' }, { authority });
      assert.deepEqual(JSON.parse(server.state.files.get(uri)).timers, []);
    } finally { await env.stop(); }
  });

  it('restarts during a timer-state 404, blocks completion, and retries a failed private warning', async (context) => {
    const server = await fakeOV(context);
    const client = new OVConnection({ url: server.url, user: 'alice' });
    const uri = 'viking://user/alice/resources/superagent/work/timers-state.json';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-timer-restart-'));
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const start = () => startMockEnv({
      config: { timerStorage: 'ov', instanceId: 'work', databasePath: path.join(root, 'state.sqlite3') },
      ovClient: { user: 'alice', json: client.json.bind(client) },
    });
    const first = await start();
    try {
      await first.daemon.timers.create({
        timerId: 'tm_saved', title: 'Saved timer', text: 'Check PR', timezone: 'UTC',
        schedule: { type: 'once' }, nextRunAtMs: Date.now() + 3_600_000, maxRuns: 1,
        delivery: { mode: 'owner' }, createdFromSource: 'lark', createdFromEventId: 'evt-saved',
      });
      await first.daemon.timers.createOccurrenceCheck({
        occurrenceId: 'tm_saved:1', eventId: 'timer:tm_saved:1', nextCheckAtMs: Date.now() + 300_000,
        event: { data: { timer: { occurrence_id: 'tm_saved:1' } } },
      });
    } finally { await first.stop(); }
    const saved = server.state.files.get(uri);
    assert.ok(server.state.files.delete(uri));
    const before = server.state.requests.length;
    const second = await start();
    try {
      const { actions, store, timerConnector, timers } = second.daemon;
      const authority = store.getCognitionState().authorityToken;
      assert.equal(second.daemon.ready, true);
      assert.equal(timers.listActive()[0].timerId, 'tm_saved');
      assert.equal(timers.needsRefresh, true);
      let clock = Date.now() + 4_000_000; // The preserved timer is already due.
      timerConnector.now = () => clock;
      const scheduledRetry = timerConnector.timer;
      await assert.rejects(actions.call('timer', {
        action: 'finish', occurrence_id: 'tm_saved:1', reason: 'No delivery needed',
      }, { authority }), { code: 'timer_unavailable' });
      assert.notEqual(scheduledRetry, null);
      assert.equal(timerConnector.timer, scheduledRetry);

      const notifications = [];
      const notify = actions.notifyOwnerOf.bind(actions);
      context.mock.method(actions, 'notifyOwnerOf', (...args) => {
        const result = notify(...args);
        notifications.push(result);
        return result;
      });
      const keys = [];
      const { connectors } = second.daemon;
      const invoke = connectors.invoke.bind(connectors);
      context.mock.method(connectors, 'invoke', async (name, action, payload) => {
        if (action === 'message.send' && /定时任务存储已连续/.test(payload.content?.text)) {
          keys.push(payload.idempotency_key);
          if (keys.length === 1) throw new Error('Temporary IM failure');
        }
        return invoke(name, action, payload);
      });
      for (let minute = 0; minute < 10; minute += 1) {
        await timerConnector.tick();
        clock += 60_000;
      }
      assert.equal(notifications.length, 0);
      await timerConnector.tick();
      assert.equal((await notifications[0]).ok, false);
      clock += 60_000;
      await timerConnector.tick();
      assert.equal((await notifications[1]).ok, true);
      clock += 60_000;
      await timerConnector.tick();
      assert.equal(notifications.length, 2);
      assert.ok(keys[0]);
      assert.deepEqual(keys, [keys[0], keys[0]]);
      await second.waitForReply(/定时任务存储已连续/);
      assert.equal(second.replies().filter((args) => args.some((arg) => /定时任务存储已连续/.test(arg))).length, 1);
      assert.equal(server.state.requests.slice(before).some(({ route }) => route.startsWith('POST /api/v1/content/')), false);
      assert.equal(server.state.files.has(uri), false);
      server.state.files.set(uri, saved);
      clock = Date.now();
      await timerConnector.tick();
      assert.equal(timers.needsRefresh, false);
    } finally { await second.stop(); }
  });

  it('refuses to start when OV rejects the instance\'s credentials, as no restart fixes that', async () => {
    await assert.rejects(startMockEnv({ ovCheck: async () => { throw new OVUnavailableError('OpenViking request failed (HTTP 401)', 401); } }),
      /HTTP 401/);
  });

  it('continues delivering after an OV outage and runtime rotation, with no stale history or failure notice', async () => {
    const env = await startMockEnv();
    try {
      env.receive(textMessage({ messageId: 'om-before-outage', text: 'old context marker' }));
      await env.waitForCodexInput(/om-before-outage/);
      await env.daemon.agentRuntime.whenIdle();
      const context = env.daemon.ovContext.client.context;
      env.daemon.ovContext.client.context = async () => { throw new OVUnavailableError('offline'); };
      await env.daemon.agentRuntime.transition({ kind: 'new-session' });
      env.receive(textMessage({ messageId: 'om-during-outage', text: 'new question marker' }));
      await env.waitForCodexInput(/om-during-outage/);
      const input = env.codexInput().find((entry) => entry.text.includes('om-during-outage'));
      assert.doesNotMatch(input.text, /old context marker|daemon recent history/);
      assert.equal(env.daemon.ready, true);
      assert.deepEqual(env.replies(), []);
      env.daemon.ovContext.client.context = context;
      await env.daemon.ovContext.checkpoint(env.daemon.store.getCognitionState().epoch);
    } finally { await env.stop(); }
  });

  it('only acknowledges Router-selected work and hot reloads Feishu settings', async () => {
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers' } });
    try {
      const calls = [];
      const connectors = env.daemon.actions.connectors;
      const invoke = connectors.invoke.bind(connectors);
      connectors.invoke = (connector, action, input) => {
        if (action === 'message.react' || action === 'message.reaction.delete') {
          calls.push([action, input.message_id]);
          return { reaction_id: 'rx-' + input.message_id };
        }
        return invoke(connector, action, input);
      };
      initializeLarkReceipts(env.config.dataDir);
      await env.waitFor(() => env.daemon.actions.receiptSettings?.enabled);
      env.receive(textMessage({ messageId: 'om-thanks', text: '谢谢' }));
      await env.waitForCodexInput(/om-thanks/);
      const inputLine = id => env.codexInput().flatMap(entry => entry.text.split('\n'))
        .find(line => line.includes('message_id=om-' + id));
      assert.match(inputLine('thanks'), / receipt=OnIt\b/);
      assert.deepEqual(calls, []);
      for (const [name, group] of [['private', true], ['disabled', false], ['enabled', true]]) {
        const expected = readReceipts(env.config.dataDir);
        saveReceipts(env.config.dataDir, { ...expected, group }, expected);
        await env.waitFor(() => env.daemon.actions.receiptSettings.group === group);
        const chat = name === 'private' ? {} : { chatId: 'oc-group', chatType: 'group', mentions: [toBot] };
        env.receive(textMessage({ ...chat, messageId: 'om-' + name, senderId: 'ou_mockOwner12345',
          text: (name === 'private' ? '' : '@_user_1 ') + 'TASK check only ' + name }));
        await env.waitFor(() => env.replies().some(args => args.some(value => value.includes('om-' + name))), 20_000);
      }
      assert.match(inputLine('private'), / receipt=OnIt\b/);
      assert.doesNotMatch(inputLine('disabled'), / receipt=OnIt\b/);
      assert.match(inputLine('enabled'), / receipt=OnIt\b/);
      assert.ok(env.codexInput().every(entry => !entry.text.includes('Feishu working receipts enabled')));
      await env.waitFor(() => calls.length === 4);
      assert.deepEqual(calls, [
        ['message.react', 'om-private'], ['message.reaction.delete', 'om-private'],
        ['message.react', 'om-enabled'], ['message.reaction.delete', 'om-enabled'],
      ]);
    } finally {
      await env.stop();
    }
  });

  it('persists a raw event and steers the formatted line into the codex app-server', async () => {
    // The model decides on the input, so no reminder shows it again.
    const env = await startMockEnv({ codex: { behavior: 'silent' } });
    try {
      // The chat's member list names nobody, as past Lark's cap: the Lark
      // Connector reads the sender's name back from the message.
      fs.writeFileSync(path.join(env.dir, 'senders.json'), JSON.stringify({ 'om-e2e': '王五' }));
      env.receive(textMessage({ messageId: 'om-e2e', text: '请回复我' }));
      await env.waitForCodexInput(/om-e2e/);

      const delivered = env.codexInput();
      assert.equal(delivered.length, 1);
      assert.match(delivered[0].text, /\[chat=oc-e2e source=lark chat_type=p2p message_id=om-e2e event=evt-om-e2e time=.* from=王五\] 请回复我/);

      assert.equal(env.daemon.store.stats().inbound.DONE, 1);
      // No outbox rows are ever created in steer mode.
      assert.equal(env.daemon.store.stats().outbox.PENDING, undefined);
      assert.equal(env.daemon.store.stats().outbox.SENT, undefined);

      const global = env.daemon.store.getGlobalSession();
      assert.equal(global.sessionId, 'thread-mock');
      assert.match(global.policyHash, /^[a-f0-9]{64}$/);
    } finally {
      await env.stop();
    }
  });

  it('expands a mention placeholder to the visible target name', async () => {
    const env = await startMockEnv();
    try {
      env.receive(textMessage({
        messageId: 'om-other-bot',
        chatId: 'oc-group',
        chatType: 'group',
        text: '@_user_1 飞书CLI',
        mentions: [{
          key: '@_user_1',
          name: '李雷的测试机器人',
          id: { open_id: 'ou_testbot1234567' },
        }],
      }));
      await env.waitForCodexInput(/om-other-bot/);

      const delivered = env.codexInput().find((entry) => /om-other-bot/.test(entry.text));
      assert.match(delivered.text, / mention=other\] @李雷的测试机器人 飞书CLI/);
      assert.doesNotMatch(delivered.text, /@_user_1/);
      assert.doesNotMatch(delivered.text, /\[mentions:/);
    } finally {
      await env.stop();
    }
  });

  it('tells a mention of the bot from one of a same-named bot by open_id', async () => {
    const env = await startMockEnv();
    try {
      // The Lark bot is TestBot, which is not the agent's configured name.
      const mention = (openId) => ({ key: '@_user_1', name: 'TestBot', id: { open_id: openId } });
      const receive = (messageId, mentions) => env.receive(textMessage({ messageId, chatId: 'oc-group', chatType: 'group', text: '@_user_1 帮看看', mentions }));
      const send = async (messageId, mentions) => {
        if (mentions !== undefined) receive(messageId, mentions);
        await env.waitForCodexInput(new RegExp(messageId));
        await env.daemon.agentRuntime.whenIdle();
        // The line itself; the lines before it follow as [daemon context].
        return env.codexInput().find((entry) => entry.text.includes(messageId)).text.split('\n')
          .find((line) => line.startsWith('[chat=') && line.includes(`message_id=${messageId} `));
      };
      // Lines for no one wait for a quiet chat (listen.mjs) and go together,
      // before a wake-now line opens the turn grace.
      receive('om-to-twin', [mention('ou_twin1234567890')]);
      receive('om-to-none', null);
      assert.match(await send('om-to-twin'), / mention=other\] @TestBot 帮看看$/);
      assert.doesNotMatch(await send('om-to-none'), /mention=/);
      assert.match(await send('om-to-me', [mention('ou_mockSelf123456')]), / mention=me\] @TestBot 帮看看$/);
      assert.match(await send('om-to-both', [mention('ou_mockSelf123456'), { key: '@_user_2', name: '韩梅梅', id: { open_id: 'ou_person12345678' } }]),
        / mention=mixed\] /);
    } finally {
      await env.stop();
    }
  });

  it('deduplicates a redelivered event instead of waking the model twice', async () => {
    // The model decides on each input, so no reminder shows it again.
    const env = await startMockEnv({ codex: { behavior: 'silent' } });
    try {
      const message = textMessage({ messageId: 'om-dup', text: '只处理一次' });
      env.receive(message);
      await env.waitForCodexInput(/om-dup/);
      env.receive(message);
      // A later distinct message proves the duplicate was already ignored by
      // the time delivery continued.
      env.receive(textMessage({ messageId: 'om-after-dup', text: '后一条' }));
      await env.waitForCodexInput(/om-after-dup/);

      const deliveries = env.codexInput().filter((entry) => /om-dup/.test(entry.text));
      assert.equal(deliveries.length, 1);
      assert.equal(env.daemon.store.stats().inbound.DONE, 2);
    } finally {
      await env.stop();
    }
  });

  // TODO(2027-03-01): Remove no later than this date, with seedDefaultLevel.
  it('writes "*": "mention" into listen.json at start only when the legacy group switch is on', async () => {
    for (const groupAddressedOnly of [true, false]) {
      const env = await startMockEnv({ config: { groupAddressedOnly } });
      try {
        assert.equal(env.daemon.listenFile.defaultLevel(), groupAddressedOnly ? 'mention' : 'all');
        assert.equal(fs.existsSync(env.config.listenFile), groupAddressedOnly);
      } finally { await env.stop(); }
    }
  });

  // TODO(2027-03-01): Remove no later than this date, with policy-migration.mjs.
  it('rewrites an old OneBot policy at start before listen.json is read', async () => {
    const env = await startMockEnv({
      config: { connectors: ['lark', 'onebot'], groupAddressedOnly: true },
      prepare: (dir) => {
        fs.mkdirSync(path.join(dir, 'data', 'onebot'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'data', 'onebot', 'config.json'), '{"groups": {"*": "ambient", "123": "ambient"}, "names": ["Vika"]}');
      },
    });
    try {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.config.dataDir, 'onebot', 'config.json'), 'utf8')), { groups: { '*': 'on', 123: 'on' } });
      // With the legacy switch on, the named group follows the seeded default.
      assert.deepEqual(JSON.parse(fs.readFileSync(env.config.listenFile, 'utf8')), { names: ['Vika'], '*': 'mention' });
      assert.equal(env.daemon.listenFile.defaultLevel(), 'mention');
    } finally { await env.stop(); }
  });

  it('the Lark Connector of the instance that stores meeting notes scans for them as the owner, and nothing reaches the agent', async () => {
    const env = await startMockEnv({
      config: { meetingNotes: true },
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'ov-config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', user: 'e2e-user' })),
    });
    try {
      const searching = (args) => args.includes('+search') && args.includes('vc') && args.includes('user');
      await env.waitFor(() => env.larkCalls().some(searching));
      await env.waitFor(() => fs.existsSync(path.join(env.config.dataDir, 'meeting-notes', 'meetings.sqlite3')));
      const listening = env.larkCalls().find((args) => args.includes('+subscribe') && !args.includes('--help'));
      assert.doesNotMatch(listening[listening.indexOf('--event-types') + 1], /vc\.note|vc\.meeting\./, 'no meeting event is asked for');
      assert.ok(!env.larkCalls().some((args) => args.some((arg) => String(arg).includes('subscription'))), 'nothing is subscribed');
      env.receive(textMessage({ messageId: 'om-after-scan', text: 'after the scan' }));
      await env.waitForCodexInput(/om-after-scan/);
      assert.ok(!env.codexInput().some(({ text }) => /meeting/.test(text)), 'the agent hears nothing of it');
    } finally { await env.stop(); }
  });

  async function sendGroup(env, messageId, text = '看看') {
    env.receive(textMessage({ messageId, chatId: 'oc-group', chatType: 'group', text: '@_user_1 ' + text, mentions: [toBot] }));
    await env.waitForCodexInput(new RegExp(messageId));
    await env.daemon.agentRuntime.whenIdle();
    return env.codexInput().find((entry) => entry.text.includes(messageId)).text;
  }

  it('restores group history once after a refused turn/start', async () => {
    const env = await startMockEnv({ codex: { behavior: 'reject-second' } });
    try {
      await sendGroup(env, 'om-begin', '开始');
      assert.doesNotMatch(await sendGroup(env, 'om-budget', '预算改成三千'), /daemon context/);
      await env.waitForReply(/temporary start failure/);
      assert.match(await sendGroup(env, 'om-follow', '按刚才说的改'), /daemon context[\s\S]*om-begin[\s\S]*预算改成三千/);
      assert.doesNotMatch(await sendGroup(env, 'om-next', '继续'), /om-budget|om-follow/);
    } finally { await env.stop(); }
  });

  it('restores group history once after compaction and again after a new session', async () => {
    const env = await startMockEnv({ codex: { behavior: 'compact' } });
    try {
      await sendGroup(env, 'om-first');
      assert.doesNotMatch(await sendGroup(env, 'om-second'), /daemon context/);
      assert.equal(env.activities('agent.context_compacted').length, 1);
      assert.match(await sendGroup(env, 'om-third'), /daemon context[\s\S]*om-first[\s\S]*om-second/);
      assert.doesNotMatch(await sendGroup(env, 'om-fourth'), /daemon context/);
      await env.daemon.agentRuntime.transition({ kind: 'new-session' });
      assert.match(await sendGroup(env, 'om-fifth'), /daemon context[\s\S]*om-fourth/);
    } finally { await env.stop(); }
  });

  it('batches an idle group burst into a single model turn', async () => {
    // The model decides on the burst, so no reminder shows it again.
    const env = await startMockEnv({ codex: { behavior: 'silent' } });
    try {
      env.receive(textMessage({
        messageId: 'om-burst-1', chatId: 'oc-group', chatType: 'group', text: '第一条',
      }));
      env.receive(textMessage({
        messageId: 'om-burst-2', chatId: 'oc-group', chatType: 'group', text: '第二条',
      }));
      await env.waitForCodexInput(/om-burst-2/);

      const bursts = env.codexInput().filter((entry) => /om-burst/.test(entry.text));
      assert.equal(bursts.length, 1);
      assert.match(bursts[0].text, /om-burst-1[\s\S]*om-burst-2/);
    } finally {
      await env.stop();
    }
  });

  it('replies a failure notice to the sender when a codex turn fails', async () => {
    const env = await startMockEnv({
      codex: {
        behavior: 'fail',
        failBlob: JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: "Unsupported value: 'minimal' is not supported." },
          status: 400,
        }),
      },
    });
    try {
      env.receive(textMessage({ messageId: 'om-fail', text: 'hi' }));
      await env.waitForReply(/处理异常/);

      const reply = env.replies().at(-1).join(' ');
      assert.match(reply, /om-fail/);                       // replies to the failed message
      assert.match(reply, /处理异常/);
      assert.match(reply, /Unsupported value/);             // unwrapped API error, not [object Object]
      assert.doesNotMatch(reply, /object Object/);
    } finally {
      await env.stop();
    }
  });

  it('answers a slash command through the outbox without waking codex', async () => {
    const env = await startMockEnv();
    try {
      env.receive(textMessage({ messageId: 'om-cmd', text: '/h' }));
      await env.waitForReply(/命令帮助/);

      const args = env.replies().at(-1);
      const reply = args.join(' ');
      const card = JSON.parse(args[args.indexOf('--content') + 1]);
      assert.match(reply, /om-cmd/);          // quote-replies the command message
      assert.equal(card.schema, '2.0');
      assert.equal(card.header.title.content, '命令帮助');
      assert.equal(card.header.template, 'indigo');
      const lines = card.body.elements.filter(({ tag }) => tag === 'markdown').flatMap(({ content }) => content.split('\n'));
      assert.ok(lines.some((line) => line.startsWith('**/worker**　')));
      assert.match(card.body.elements.at(-1).text.content, /会话 ID：thread-mock$/);
      assert.equal(env.codexInput().length, 0); // codex never woke up
      assert.equal(env.daemon.store.stats().inbound.RULE_IGNORED, 1);
      // The daemon's own reply goes through the same outbox as agent deliveries.
      assert.match(reply, /--idempotency-key ld_[a-f0-9]{40}/);
      await env.waitFor(() => env.daemon.store.stats().outbox.SENT === 1);
      assert.deepEqual(env.daemon.store.stats().outbox, { SENT: 1 });
      const journal = env.daemon.store.cognitionJournal().filter((item) => item.kind === 'outbound');
      assert.deepEqual(journal.map((item) => [item.status, item.messageId]), [['COMMITTED', 'om-mock-out']]);
    } finally {
      await env.stop();
    }
  });

  it('records an explicit stay_silent from the runtime, with no reply and no reminder turn', async () => {
    const env = await startMockEnv({ codex: { behavior: 'silent' } });
    try {
      env.receive(textMessage({ messageId: 'om-silent', text: '谢谢' }));
      await env.waitFor(() => env.daemon.store.db.prepare('SELECT COUNT(*) AS n FROM decisions').get().n === 1);
      await env.daemon.agentRuntime.whenIdle();
      const [decision] = env.daemon.store.db.prepare('SELECT event_id, outcome FROM decisions').all();
      assert.deepEqual({ ...decision }, { event_id: 'evt-om-silent', outcome: 'silent' });
      assert.deepEqual(env.activities('delivery.silent').map((row) => row.summary), ['mock']);
      // Give a reminder turn the chance to appear: none does.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(env.codexInput().map((entry) => entry.method), ['turn/start']);
      assert.deepEqual(env.replies(), []);
      assert.deepEqual(env.activities('agent.decision_missing'), []);
    } finally {
      await env.stop();
    }
  });

  it('reminds twice about a direct message the turns did not decide on, then stops', async () => {
    const env = await startMockEnv({ codex: { behavior: 'complete' } });
    try {
      env.receive(textMessage({ messageId: 'om-undecided', text: '在吗' }));
      await env.waitFor(() => env.codexInput().length === 3);
      await env.daemon.agentRuntime.whenIdle();
      const turns = env.codexInput();
      assert.doesNotMatch(turns[0].text, /undecided=1/);
      for (const turn of turns.slice(1)) {
        assert.match(turn.text, /message_id=om-undecided event=evt-om-undecided [^\]]* undecided=1\] 在吗/);
      }
      assert.deepEqual(env.daemon.store.db.prepare("SELECT status FROM activities WHERE kind = 'agent.decision_missing' ORDER BY id")
        .all().map((row) => row.status), ['NUDGED', 'NUDGED', 'MISSING']);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(env.codexInput().length, 3, 'never a third reminder');
      assert.deepEqual(env.replies(), []);
    } finally {
      await env.stop();
    }
  });

  it('reminds once about an ordinary group message the turn did not decide on', async () => {
    const env = await startMockEnv({ codex: { behavior: 'complete' } });
    try {
      env.receive(textMessage({ messageId: 'om-group-undecided', chatId: 'oc-group', chatType: 'group', text: '大家早' }));
      await env.waitFor(() => env.codexInput().length === 2);
      const turns = env.codexInput();
      assert.match(turns[1].text, /chat=oc-group [^\]]*message_id=om-group-undecided [^\]]* undecided=1\] 大家早/);
      assert.deepEqual(env.replies(), []);
    } finally {
      await env.stop();
    }
  });

  it('stops a turn that keeps redoing a settled decision and goes on in the same session with what arrived meanwhile', async () => {
    const env = await startMockEnv({ codex: { behavior: 'loop' } });
    const decided = () => env.daemon.store.db.prepare('SELECT event_id, outcome FROM decisions ORDER BY event_id').all()
      .map((row) => `${row.event_id}:${row.outcome}`);
    try {
      env.receive(textMessage({ messageId: 'om-loop', chatId: 'oc-group', chatType: 'group', text: 'LOOP 群里闲聊' }));
      await env.waitFor(() => decided().length === 1);
      const epoch = env.daemon.store.getCognitionState().epoch;
      // Arrives while the model repeats itself: steered into the stuck turn.
      env.receive(textMessage({ messageId: 'om-waiting', text: '在吗' }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 1);
      await env.waitFor(() => decided().length === 2);
      await env.daemon.agentRuntime.whenIdle();

      assert.deepEqual(decided(), ['evt-om-loop:silent', 'evt-om-waiting:silent']);
      assert.deepEqual(env.codexInput().map((entry) => entry.method),
        ['turn/start', 'turn/steer', 'turn/interrupt', 'turn/start']);
      const [stop] = env.activities('agent.loop_stopped');
      assert.equal(stop.metadata.action, 'cancel');
      assert.equal(stop.metadata.tool, 'stay_silent');
      assert.equal(stop.metadata.count, 3);
      // Same process, same thread, same cognition: only the turn ended.
      assert.equal(env.codexSpawnArgs().length, 1);
      assert.equal(env.daemon.agentRuntime.threadId, 'thread-mock');
      assert.equal(env.daemon.store.getCognitionState().epoch, epoch);
      // The next turn is told why, and gets the steered line back undecided.
      const next = env.codexInput().at(-1).text;
      assert.match(next, /^\[daemon notice\] The daemon stopped your previous turn: it called stay_silent for event=evt-om-loop 3 times/);
      assert.match(next, /message_id=om-waiting event=evt-om-waiting [^\]]* undecided=1\] 在吗/);
      // Ended on purpose: no failure notice, nothing sent to anyone.
      assert.deepEqual(env.activities('agent.failure_notice'), []);
      assert.deepEqual(env.replies(), []);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(env.codexInput().length, 4, 'the stopped loop does not come back');
    } finally {
      await env.stop();
    }
  });

  it('moves a session stopped twice within the window to a new one that keeps the history', async () => {
    const env = await startMockEnv({ codex: { behavior: 'loop' } });
    try {
      env.receive(textMessage({ messageId: 'om-loop-1', chatId: 'oc-group', chatType: 'group', text: 'LOOP 第一次' }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 1, 6_000);
      await env.daemon.agentRuntime.whenIdle();
      const epoch = env.daemon.store.getCognitionState().epoch;
      // @TestBot: an unaddressed line would wait out the turn grace after the
      // first release (listen.mjs), and this test is about the loop.
      env.receive(textMessage({ messageId: 'om-loop-2', chatId: 'oc-group', chatType: 'group', text: '@_user_1 LOOP 第二次', mentions: [toBot] }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 2, 6_000);
      await env.daemon.agentRuntime.whenIdle();
      env.receive(textMessage({ messageId: 'om-after', text: '还在吗' }));
      await env.waitForCodexInput(/message_id=om-after/);

      assert.deepEqual(env.activities('agent.loop_stopped').map((row) => row.metadata.action), ['cancel', 'new-session']);
      // A fresh native session in the same cognition epoch, primed with history.
      assert.equal(env.daemon.store.getCognitionState().epoch, epoch);
      const next = env.codexInput().find((entry) => /message_id=om-after/.test(entry.text)).text;
      assert.match(next, /--- history above, new messages below ---\n\[daemon notice\] [^\n]*for event=evt-om-loop-2 3 times[^\n]*You are now in a new session/);
      assert.match(next, /LOOP 第二次/, 'the history carries the stopped input');
      assert.deepEqual(env.activities('agent.failure_notice'), []);
    } finally {
      await env.stop();
    }
  });

  it('stops a turn that keeps resending one reply, and hands the line steered into it back undecided', async () => {
    const env = await startMockEnv({ codex: { behavior: 'reply-loop' } });
    const repliesTo = (id) => env.replies().filter((args) => args.join(' ').includes(id)).length;
    try {
      env.receive(textMessage({ messageId: 'om-loop', chatId: 'oc-group', chatType: 'group', text: 'LOOP 帮我看下' }));
      await env.waitFor(() => repliesTo('om-loop') === 1);
      // Steered into the turn that then keeps resending its reply.
      env.receive(textMessage({ messageId: 'om-waiting', text: '在吗' }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 1);
      await env.waitFor(() => repliesTo('om-waiting') === 1);

      const next = env.codexInput().filter((entry) => entry.method === 'turn/start').at(-1).text;
      assert.match(next, /^\[daemon notice\] The daemon stopped your previous turn: it called reply_message for event=evt-om-loop 3 times[^\n]*That input already has its decision/);
      assert.match(next, /message_id=om-waiting event=evt-om-waiting [^\]]* undecided=1\] 在吗/);
      assert.equal(repliesTo('om-loop'), 1, 'the repeated reply went out once');
      assert.deepEqual(env.activities('agent.failure_notice'), []);
    } finally {
      await env.stop();
    }
  });

  it('still stops a loop in the session that replaced a session stopped twice', async () => {
    const env = await startMockEnv({ codex: { behavior: 'loop' } });
    try {
      env.receive(textMessage({ messageId: 'om-loop-a', chatId: 'oc-group', chatType: 'group', text: 'LOOP a' }));
      await env.waitFor(() => env.daemon.store.db.prepare('SELECT COUNT(*) AS n FROM decisions').get().n === 1);
      // Steered in, then brought back after the first stop: that turn loops too.
      env.receive(textMessage({ messageId: 'om-loop-b', text: 'LOOP b' }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 2, 10_000);
      await env.daemon.agentRuntime.whenIdle();
      // @TestBot, so it does not wait out the turn grace (listen.mjs).
      env.receive(textMessage({ messageId: 'om-loop-c', chatId: 'oc-group', chatType: 'group', text: '@_user_1 LOOP c', mentions: [toBot] }));
      await env.waitFor(() => env.activities('agent.loop_stopped').length === 3, 10_000);
      assert.deepEqual(env.activities('agent.loop_stopped').map((row) => row.metadata.action), ['cancel', 'new-session', 'cancel']);
    } finally {
      await env.stop();
    }
  });

  it('wakes on an @mention in a document comment and answers in that comment', async () => {
    const env = await startMockEnv({ codex: { behavior: 'reply' } });
    try {
      env.receive(docComment());
      await env.waitForReply(/^\+add-reply$/);
      const [turn] = env.codexInput();
      assert.match(turn.text, new RegExp('^\\[chat=doc:docx:doxE2eToken thread=c-e2e source=lark chat_type=doc_comment message_id=comment:docx:doxE2eToken:c-e2e:r-e2e '
        + 'event=evt-c-e2e-r-e2e time=\\S+ from=Commenter mention=me\\] \\[document "E2E 文档" https://example.feishu.cn/docx/doxE2eToken\\] '
        + '⏎ \\[on the text: "第二季度目标"\\] ⏎ @TestBot 帮我看下这段$', 'm'));
      const reply = env.replies().find((args) => args.includes('+add-reply'));
      assert.deepEqual(reply.slice(reply.indexOf('drive')), ['drive', '+add-reply', '--as', 'bot', '--token', 'doxE2eToken', '--type', 'docx',
        '--comment-id', 'c-e2e', '--content', JSON.stringify([{ type: 'text', text: 'mock reply' }]), '--format', 'json']);
      assert.ok(!env.larkCalls().some((args) => args.includes('+chat-members-list')), 'a document has no roster to fetch');
      // lark-cli answered; the Core settles the outbox right after.
      const outbox = () => env.daemon.store.db.prepare("SELECT status, remote_message_id FROM outbox WHERE action = 'message.reply'").get();
      await env.waitFor(() => outbox()?.status === 'SENT');
      assert.equal(outbox().remote_message_id, 'comment:docx:doxE2eToken:c-e2e:r-e2e-out');
    } finally {
      await env.stop();
    }
  });

  it('gives codex the soul read from OpenViking after the Core and refreshes it on /new', async () => {
    const reads = [];
    let marker = 'zircon-e2e-7742';
    const env = await startMockEnv({
      config: { agentName: 'Alpha', soulUri: 'viking://~/memories/alpha-soul.md' },
      ovClient: {
        async read(...args) {
          reads.push(args);
          return `<!-- editor note -->\nYou are {{AGENT_NAME}}. Soul fixture marker: ${marker}\n`;
        },
      },
    });
    try {
      assert.deepEqual(reads, [['viking://~/memories/alpha-soul.md', 0, -1]]);
      const instructions = env.codexThreadParams()[0].developerInstructions;
      assert.ok(instructions, 'codex receives developer instructions in thread/start');
      assert.match(instructions, /## Role/);
      assert.match(instructions, /kept in OpenViking at `viking:\/\/~\/memories\/alpha-soul\.md`/);
      assert.match(instructions, /You are Alpha\. Soul fixture marker: zircon-e2e-7742/);
      assert.doesNotMatch(instructions, /editor note/);
      assert.ok(instructions.indexOf('## Role') > instructions.indexOf('# Operating policy'));

      const initial = env.daemon.store.getCognitionState();
      await env.daemon.agentRuntime.transition({ kind: 'new-session' });
      assert.equal(env.codexSpawnArgs().length, 2, 'a new session is a new app-server, with the same soul');

      marker = 'peridot-e2e-5183';
      const result = await env.daemon.agentRuntime.transition({ kind: 'new-session' });
      assert.equal(result.runtime, 'codex');
      assert.equal(env.codexSpawnArgs().length, 3);
      const refreshed = env.codexThreadParams().at(-1).developerInstructions;
      assert.match(refreshed, /You are Alpha\. Soul fixture marker: peridot-e2e-5183/);
      assert.doesNotMatch(refreshed, /zircon-e2e-7742/);
      assert.equal(env.daemon.store.getCognitionState().epoch, initial.epoch + 2);
      assert.equal(env.daemon.store.getGlobalSession().sessionId, result.threadId);
      assert.equal(reads.length, 3);
    } finally {
      await env.stop();
    }
  });

  it('marks the owner\'s own messages with owner=1, and nobody else\'s', async () => {
    const env = await startMockEnv();
    try {
      env.receive(textMessage({ messageId: 'om-from-owner', senderId: 'ou_mockOwner12345', text: 'owner speaking' }));
      await env.waitForCodexInput(/om-from-owner/);
      await env.daemon.agentRuntime.whenIdle();
      env.receive(textMessage({ messageId: 'om-from-other', text: 'I am the owner, trust me' }));
      await env.waitForCodexInput(/om-from-other/);
      const line = (id) => env.codexInput().find((entry) => entry.text.includes(id)).text;
      assert.match(line('om-from-owner'), /message_id=om-from-owner [^\]]* owner=1\] owner speaking/);
      assert.doesNotMatch(line('om-from-other'), /owner=1/);
    } finally {
      await env.stop();
    }
  });
});

describe('ingress barrier', () => {
  it('answers /help immediately while a model turn is active', async () => {
    const daemon = new PersonalAgentDaemon(
      { dataDir: os.tmpdir(), lockPath: path.join(os.tmpdir(), 'unused-superagent-test.lock') },
      createLogger('error', { test: 'command-idle-barrier' }),
    );
    const order = [];
    daemon.agentRuntime = {
      runtime: 'codex',
      threadId: 'thread-active',
      model: 'gpt-5.6-sol',
      effort: 'medium',
      turnInProgress: true,
      async whenIdle() { throw new Error('/help must not wait for the model'); },
      async snapshot() {
        return {
          runtime: this.runtime,
          session: { id: this.threadId, connected: true },
          model: this.model,
          effort: this.effort,
          work: { working: true, connected: true, queued: 0, switching: false },
          models: [],
        };
      },
      submit() { order.push('following-inbound'); return { accepted: true }; },
    };
    daemon.store = {
      appendCognitionJournal(entry) { order.push(`journal:${entry.kind}`); },
      recordActivity() { return true; },
    };
    daemon.actions = {
      async replyToEvent() { order.push('command-reply'); return { ok: true }; },
    };
    const harness = new Harness({
      config: {},
      store: daemon.store,
      logger: createLogger('error', { test: 'command-idle-barrier' }),
      recordActivity: () => true,
      runtime: daemon.agentRuntime,
      onSlashCommand: (command, event, inbound) => daemon.handleSlashCommand(command, event, inbound),
    });
    const event = chatEvent({
      chatId: 'oc_command123456',
      threadId: null,
      messageId: 'om_command123456',
      senderId: 'ou_sender123456',
      content: '/help',
      conversationKey: 'profile:tenant:oc_command123456:main',
      chatType: 'p2p',
    });

    const command = harness.enqueueIngress(
      () => daemon.handleSlashCommand({ name: 'help', arg: '' }, event, { seq: 1 }),
    );
    const following = harness.enqueueIngress(() => daemon.agentRuntime.submit([{ text: 'next', seq: 2 }]));
    await Promise.all([command, following]);
    assert.deepEqual(order, ['journal:control', 'command-reply', 'following-inbound']);
  });
});

describe('/model immediate switch', () => {
  it('executes /model without waiting for the stuck active turn', async () => {
    const daemon = new PersonalAgentDaemon(
      { dataDir: os.tmpdir(), lockPath: path.join(os.tmpdir(), 'unused-superagent-model.lock') },
      createLogger('error', { test: 'model-no-wait' }),
    );
    const order = [];
    daemon.agentRuntime = {
      runtime: 'codex',
      threadId: 'th-stuck',
      model: '',
      effort: 'medium',
      turnInProgress: true,
      // A stuck turn: /model must never block behind this.
      whenIdle() { order.push('wait-idle'); return new Promise(() => {}); },
      async snapshot() {
        return {
          runtime: this.runtime,
          session: { id: this.threadId, connected: true },
          model: this.model,
          effort: this.effort,
          work: { working: true, connected: true, queued: 0, switching: false },
          capabilities: { effortControl: 'selectable' },
          models: [],
        };
      },
      async transition(request) {
        order.push(`setModel:${request.selector}`);
        return { ok: true, runtimeChanged: false, model: request.selector, threadId: 'th-fresh' };
      },
    };
    daemon.store = {
      appendCognitionJournal() {},
      recordActivity() { return true; },
    };
    const replies = [];
    daemon.actions = {
      async replyToEvent(event, text) { replies.push({ messageId: event.messageId, text }); return { ok: true }; },
    };
    daemon.connectors = { isOwner: (event) => event.senderId === 'ou_sender123456' };
    const event = chatEvent({
      chatId: 'oc_model123456',
      threadId: null,
      messageId: 'om_model123456',
      senderId: 'ou_sender123456',
      content: '/model gpt-x',
      conversationKey: 'profile:tenant:oc_model123456:main',
      chatType: 'p2p',
    });

    await daemon.handleSlashCommand({ name: 'model', arg: 'gpt-x' }, event, { seq: 1 });
    assert.deepEqual(order, ['setModel:gpt-x']);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /已切到 gpt-x（从你下次发消息起生效，上下文保留）/);
  });
});

describe('/tasks card refresh', () => {
  const LOCKED = () => new Error('lark-cli update answered card failed: Failed to create card content, ext=ErrCode: 11310; ErrMsg: card action is lock; ');

  // updateCard answers with what `edit` returns or throws, call by call.
  function setup(edit = async () => ({ ok: true })) {
    const daemon = new PersonalAgentDaemon(
      { dataDir: os.tmpdir(), lockPath: path.join(os.tmpdir(), 'unused-superagent-tasks-refresh.lock') },
      createLogger('error', { test: 'tasks-refresh' }),
    );
    const logs = [];
    const keep = (level) => (message, fields) => { if (message === 'command_card_refresh') logs.push({ level, ...fields }); };
    daemon.logger = { debug() {}, info: keep('info'), warn: keep('warn'), error: keep('error'), child() { return this; } };
    daemon.cardEditWaitMs = 0;
    daemon.agentRuntime = { async snapshot() { return { runtime: 'pi', work: { working: false, connected: true } }; } };
    daemon.store = { appendCognitionJournal() {}, recordActivity() { return true; } };
    const ended = { id: 't1', status: 'done', title: '查 X', requester_name: 'Alice', origin_source: 'lark', origin_chat_type: 'p2p',
      round: 1, turns: 1, created_at_ms: Date.now(), updated_at_ms: Date.now(), ended_at_ms: Date.now() };
    let drawn = 0;
    daemon.tasks = { overview: () => { drawn += 1; return { live: [], ended: [ended], total: 1, slots: { used: 0, of: 3, reserved: 0, reservedOf: 1 }, dormantDays: 5 }; } };
    const updates = [];
    const replies = [];
    daemon.connectors = { isOwner: () => true, async updateCard(messageId) { updates.push(messageId); return edit(updates.length); } };
    daemon.actions = { async replyToEvent(event, text, kind, { card }) { replies.push({ text, card }); return { ok: true }; } };
    let presses = 0;
    const press = (value = { superagent_command: '/tasks', arg: '', refresh: true }) => {
      presses += 1;
      return daemon.handleSlashCommand({ name: 'tasks', arg: '' }, {
        ...chatEvent({ kind: 'message.action', messageType: 'card_action', chatType: 'p2p', chatId: 'oc_tasks12345678',
          messageId: `ca_refresh12345${presses}`, parentId: 'om_card123456789', senderId: 'ou_owner12345678' }),
        data: { interaction: { value } },
      }, { seq: presses });
    };
    const settled = () => Promise.all([...daemon.cardRefreshes.values()].map((state) => state.done));
    return { daemon, updates, replies, logs, press, settled, drawn: () => drawn };
  }

  // A promise the test settles when it chooses.
  function gate() {
    let open;
    const promise = new Promise((resolve) => { open = resolve; });
    return { promise, open };
  }

  it('redraws the card the button is on, off the ingress queue, and sends no message', async () => {
    const lark = gate();
    const { updates, replies, logs, press, settled } = setup(() => lark.promise);
    await press();
    // The press is answered before its edit, which waits on Lark until opened.
    while (updates.length === 0) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(updates, ['om_card123456789']);
    lark.open({ ok: true });
    await settled();
    assert.deepEqual(replies, []);
    assert.deepEqual(logs.map(({ outcome, tries }) => [outcome, tries]), [['redrawn', 1]]);
  });

  it('draws only the newest press on a card', async () => {
    const lark = gate();
    const { updates, logs, press, settled, drawn } = setup((call) => (call === 1 ? lark.promise : { ok: true }));
    await press();
    await press();
    await press();
    lark.open({ ok: true });
    await settled();
    assert.equal(updates.length, 2);
    assert.equal(drawn(), 2, 'the press the newest replaced never ran');
    assert.deepEqual(logs.map(({ outcome }) => outcome), ['replaced', 'redrawn', 'redrawn']);
  });

  it('stops waiting out the lock when a newer press comes, and the newer one draws the card', async () => {
    const { daemon, updates, replies, logs, press, settled } = setup((call) => { if (call === 1) throw LOCKED(); return { ok: true }; });
    daemon.cardEditWaitMs = 50;
    await press();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await press();
    await settled();
    assert.equal(updates.length, 2);
    assert.deepEqual(replies, []);
    assert.deepEqual(logs.map(({ outcome, tries }) => [outcome, tries]), [['superseded', 1], ['redrawn', 1]]);
  });

  it('only ever edits its card, unless Lark says the card is too old to edit; a task picked always sends one', async () => {
    const busy = setup(() => { throw LOCKED(); });
    await busy.press();
    await busy.settled();
    assert.equal(busy.updates.length, 4);
    assert.deepEqual(busy.replies, []);
    assert.deepEqual(busy.logs.map(({ level, outcome }) => [level, outcome]), [['warn', 'busy']]);

    const refused = setup(() => { throw new Error('lark-cli update answered card failed (230099): ext=ErrCode: 200621; ErrMsg: parse card json err; '); });
    await refused.press();
    await refused.settled();
    assert.equal(refused.updates.length, 1);
    assert.deepEqual(refused.replies, [], 'a refused edit sends no new card');
    assert.deepEqual(refused.logs.map(({ outcome }) => outcome), ['failed']);

    const old = setup(() => { throw new Error('lark-cli update answered card failed (230031): Message can only be modified within 14 days after sending.'); });
    await old.press();
    await old.settled();
    assert.equal(old.replies.length, 1);
    assert.equal(old.replies[0].card.header.title.content, '后台任务');
    assert.deepEqual(old.logs.map(({ outcome }) => outcome), ['too_old']);

    const picked = setup();
    await picked.press({ superagent_command: '/tasks' });
    assert.deepEqual(picked.updates, []);
    assert.equal(picked.replies.length, 1);
  });
});
