// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { removeTempDir } from './safe-rm.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Store } from '../src/store.mjs';
import { welcome, persona, tones, guide, sample, advanced, onboardingBody, COMMUNITY_URL, WEBSITE_URL } from '../assets/onboarding/cards.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { MAX_FILE_BYTES } from '../src/actions/content.mjs';
import { Harness } from '../src/harness.mjs';
import { normalizeEvent as normalizeConnectorEvent, deterministicFilter } from '../src/event.mjs';
import { normalizeLarkMessage, normalizeLarkEvent } from '../src/connectors/lark-events.mjs';
import { isWelcomeEvent, welcomeEvent, welcomeStep } from '../src/onboarding.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { rolePresetText } from '../src/conversation-policy.mjs';
import { editCard, registerCard, resolveCardAction, settledChoiceCard } from '../src/card-messages.mjs';
import { fakeConnectors, larkConnectors, larkSuccess as success } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fileLink } from './symlink-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const profile = 'test-profile';
const chatId = 'oc_cardtest123456';
const userId = 'ou_answerer123456';
const decisionId = 'om_question123456';
const decisionEvent = 'evt-question';
const remoteId = 'om_delivered123456';
const authority = 'runtime-test-token';
const question = { prompt: '选择实现方案', options: [{ key: 'small', label: '小改动' }, { key: 'full', label: '完整实现' }] };
const config = { profile, maxEventBytes: 100_000, maxEventAgeMs: 600_000, ignoredSenderIds: new Set() };
const normalizeEvent = (raw) => normalizeLarkMessage(raw);
const normalizeCardAction = (db, raw, selectedProfile) => resolveCardAction(db,
  normalizeConnectorEvent(normalizeLarkEvent(raw)), selectedProfile);

function fixture(t, { thread = false, chatType = 'group', run } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-card-test-'));
  const workspace = path.join(directory, 'workspace');
  const tempDir = path.join(directory, 'tmp');
  fs.mkdirSync(workspace);
  const databasePath = path.join(directory, 'state.sqlite3');
  const store = new Store(databasePath, logger);
  store.initializeCognition('codex', authority);
  store.ingest(normalizeEvent({ type: 'im.message.receive_v1', event_id: decisionEvent,
    message_id: decisionId, chat_id: chatId, chat_type: chatType, message_type: 'text',
    sender_id: userId, sender_type: 'user', content: '做个选择',
    thread_id: thread ? 'omt_thread123456' : undefined,
    root_id: thread ? 'om_rootcard123456' : undefined,
  }, profile));
  const connectors = larkConnectors({ profile, tempDir, run: (bin, args, options) => (run
    ? run(bin, args, options)
    : success({ message_id: remoteId, chat_id: chatId,
      ...(thread ? { thread_id: 'omt_thread123456', root_id: 'om_rootcard123456' } : {}) })) });
  const service = new ActionService({
    config: { profile, workspace, tempDir, maxReplyChars: 30_000 }, store, connectors, logger,
  });
  const call = (tool, input) => service.call(tool, input, { authority });
  t.after(() => { store.close(); removeTempDir(directory); });
  return { directory, workspace, tempDir, databasePath, store, service, call, calls: connectors.calls };
}

function callback(overrides = {}) {
  return { type: 'card.action.trigger', event_id: 'evt-click-1', message_id: remoteId,
    chat_id: chatId, operator_id: userId, timestamp: String(Date.now()),
    token: 'must-never-enter-model-or-db', action_tag: 'button',
    action_value: JSON.stringify({ superagent_choice: 'full' }), ...overrides };
}

it('normalizes Lark card callback times from SDK headers and flat events to milliseconds', () => {
  const ms = 1_794_644_646_108;
  for (const time of [String(ms), String(ms * 1000 + 987)]) {
    const raw = { header: { event_type: 'card.action.trigger', event_id: 'evt-click-1', create_time: time },
      event: { operator: { open_id: userId }, context: { open_message_id: remoteId } } };
    assert.equal(normalizeLarkEvent(raw).occurred_at, ms);
    assert.equal(normalizeLarkEvent(callback({ timestamp: time })).occurred_at, ms);
  }
});

it('delivers received cards even when Lark omits or blanks their content', () => {
  for (const content of [undefined, null, '', '   ', '{}']) {
    const event = normalizeEvent({ type: 'im.message.receive_v1', event_id: 'evt-empty-card',
      message_id: remoteId, chat_id: chatId, chat_type: 'group', message_type: 'interactive',
      sender_id: userId, sender_type: 'user', content }, profile);
    assert.equal(event.content, '[card]');
    assert.equal(deterministicFilter(event, config), null);
  }
});

it('sends a document snapshot from the workspace into the original thread and cleans it up', async (t) => {
  let staged;
  const f = fixture(t, { thread: true, run: (_bin, args, options) => {
    const relative = args[args.indexOf('--file') + 1];
    staged = path.join(options.cwd, relative);
    assert.equal(fs.readFileSync(staged, 'utf8'), 'document bytes');
    assert.ok(args.includes('--reply-in-thread'));
    assert.ok(!args.includes('--markdown'));
    return success({ message_id: remoteId });
  } });
  fs.writeFileSync(path.join(f.workspace, '报告.pdf'), 'document bytes');
  const input = { message_id: decisionId, decision_id: decisionEvent, reply_in_thread: true, file_path: '报告.pdf' };
  const result = await f.call('reply_message', input);
  assert.equal(result.data.message_id, remoteId);
  assert.equal(fs.existsSync(staged), false);
  assert.deepEqual(fs.readdirSync(f.workspace), ['报告.pdf']);
  const again = await f.call('reply_message', input);
  assert.equal(again.data.duplicate, true);
  assert.match(again.text, /Already delivered/);
  assert.equal(f.calls.length, 1);
});

it('rejects traversal, URLs, escaped symlinks, directories, oversized files, and mixed bodies before sending', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'outside.pdf'), 'private');
  const linked = fileLink(path.join(f.directory, 'outside.pdf'), path.join(f.workspace, 'link.pdf'));
  fs.mkdirSync(path.join(f.workspace, 'folder'));
  const fd = fs.openSync(path.join(f.workspace, 'large.pdf'), 'w');
  fs.ftruncateSync(fd, MAX_FILE_BYTES + 1); fs.closeSync(fd);
  for (const file_path of ['../outside.pdf', '/tmp/outside.pdf', 'https://example.com/a', ...(linked ? ['link.pdf'] : []), 'folder', 'large.pdf']) {
    await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, file_path }));
  }
  await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent,
    markdown: 'hi', file_key: 'file_existing123456' }), /exactly one of/);
  assert.equal(f.calls.length, 0);
});

it('sends an existing sticker by file_key once, and refuses malformed or mixed sticker bodies', async (t) => {
  const f = fixture(t);
  for (const sticker of ['img_v3_notasticker', 'file_v3_notasticker', 'v2_sho', 'v2_has space1234']) {
    await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, sticker }));
  }
  await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent,
    markdown: 'hi', sticker: 'v2_sticker12345678' }), /exactly one of/);
  assert.equal(f.calls.length, 0);
  const input = { message_id: decisionId, decision_id: decisionEvent, reply_in_thread: true, sticker: 'v2_sticker12345678' };
  const result = await f.call('reply_message', input);
  assert.equal(result.data.message_id, remoteId);
  const args = f.calls[0].args;
  assert.deepEqual(args.slice(args.indexOf('api'), args.indexOf('api') + 3), ['api', 'POST', `/open-apis/im/v1/messages/${decisionId}/reply`]);
  const body = JSON.parse(args[args.indexOf('--data') + 1]);
  assert.deepEqual({ ...body, uuid: typeof body.uuid }, { msg_type: 'sticker', content: JSON.stringify({ file_key: 'v2_sticker12345678' }),
    reply_in_thread: true, uuid: 'string' });
  assert.equal((await f.call('reply_message', input)).data.duplicate, true);
  assert.equal(f.calls.length, 1);
  await f.call('reply_message', { ...input, sticker: 'v3_0013b_sticker12345678' });
  const v3 = f.calls[1].args;
  assert.equal(JSON.parse(v3[v3.indexOf('--data') + 1]).content, JSON.stringify({ file_key: 'v3_0013b_sticker12345678' }));
});

it('supports existing file keys, dry runs, and cleanup after an uncertain upload/send', async (t) => {
  const f = fixture(t, { run: () => { throw new Error('network lost'); } });
  f.service.config.dryRun = true;
  assert.equal((await f.call('send_message', { chat_id: chatId, decision_id: decisionEvent,
    file_key: 'file_existing123456' })).data.dry_run, true);
  assert.equal(f.calls.length, 0);
  f.service.config.dryRun = false;
  fs.writeFileSync(path.join(f.workspace, 'report.docx'), 'report');
  await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent,
    file_path: 'report.docx' }), /network lost/);
  assert.deepEqual(fs.readdirSync(f.workspace), ['report.docx']);
  assert.deepEqual(fs.readdirSync(path.join(f.tempDir, 'outbox')), []);
  assert.equal(f.store.db.prepare("SELECT status FROM cognition_journal WHERE kind='outbound'").get().status, 'UNCERTAIN');
  assert.deepEqual(f.store.stats().outbox, { UNCERTAIN: 1 });
});

it('sends a choice card and feeds a click to the agent with durable routing and a replyable card id', async (t) => {
  const f = fixture(t, { thread: true });
  const result = await f.call('reply_message', { message_id: decisionId, decision_id: decisionEvent,
    reply_in_thread: true, choices: question });
  assert.equal(result.data.message_id, remoteId);
  assert.equal(result.data.delivery_warning, undefined);
  const sent = f.calls[0].args;
  assert.equal(sent[sent.indexOf('--msg-type') + 1], 'interactive');
  const card = JSON.parse(sent[sent.indexOf('--content') + 1]);
  assert.equal(card.elements[1].actions[1].value.superagent_choice, 'full');
  // Reopen the database to prove this is not a process-local callback map.
  const reopened = new Store(f.databasePath, logger);
  t.after(() => reopened.close());
  const input = [];
  const updates = [];
  const harness = new Harness({ config, store: reopened, logger, recordActivity() {},
    runtime: { snapshot: () => ({ session: { connected: true }, work: { turnInProgress: true } }),
      submit: (items) => input.push(...items) },
    onSlashCommand: () => assert.fail('card clicks must not become slash commands'),
    prepareEvent: (event) => resolveCardAction(reopened.db, event, profile),
    afterEvent: (event) => updates.push([event.parentId, settledChoiceCard(event)]),
  });
  harness.handleConnectorEvent(normalizeLarkEvent(callback()));
  await harness.ingressBarrier;
  assert.equal(input.length, 1);
  assert.match(input[0].text, /message_id=ca_/);
  assert.match(input[0].text, new RegExp(`card=${remoteId}`));
  assert.match(input[0].text, /reply_to=me/);
  assert.match(input[0].text, /"key":"full"/);
  assert.equal(input[0].target.threadId, 'omt_thread123456');
  assert.equal(updates.length, 1);
  assert.ok(!JSON.stringify(input).includes('must-never'));
  assert.ok(!JSON.stringify(reopened.db.prepare('SELECT * FROM connector_events').all()).includes('must-never'));
  harness.handleConnectorEvent(normalizeLarkEvent(callback()));
  harness.handleConnectorEvent(normalizeLarkEvent(callback({ event_id: 'evt-click-2' })));
  await harness.ingressBarrier;
  assert.equal(input.length, 1);
  const inbound = reopened.inboundBySeq(input[0].seq);
  assert.equal(f.service.fence({ decision_id: inbound.eventId }, { trace: {} }).message_id, inbound.messageId);
  await f.call('reply_message', { message_id: remoteId, decision_id: inbound.eventId,
    reply_in_thread: true, markdown: '继续执行完整实现' });
  const replyArgs = f.calls.at(-1).args;
  assert.equal(replyArgs[replyArgs.indexOf('--message-id') + 1], remoteId);
  assert.equal((await f.service.replyToEvent(inbound, 'runtime failed', 'failure-notice')).ok, true);
  const noticeArgs = f.calls.at(-1).args;
  assert.equal(noticeArgs[noticeArgs.indexOf('--message-id') + 1], remoteId);
  const cancel = normalizeLarkMessage({ type: 'im.message.receive_v1', event_id: 'evt-cancel',
    message_id: 'om_cancelled123456', chat_id: chatId, chat_type: 'group', message_type: 'text',
    sender_id: userId, sender_type: 'user', content: '取消执行',
    thread_id: 'omt_thread123456', root_id: 'om_rootcard123456',
  });
  assert.equal(cancel.conversationKey, inbound.conversationKey);
  reopened.ingest(cancel);
  assert.throws(() => f.service.fence({ decision_id: inbound.eventId }, { trace: {} }), /newer authenticated input/);
  harness.stop();
});

it('rejects unknown cards, wrong app/chat/user, invalid options, expired questions and ignored senders', async (t) => {
  const f = fixture(t);
  await f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, choices: question });
  for (const changes of [
    { message_id: 'om_unknown123456' }, { chat_id: 'oc_otherchat1234' }, { operator_id: 'ou_otheruser1234' },
    { action_value: '{"superagent_choice":"forged"}' },
  ]) assert.throws(() => normalizeCardAction(f.store.db, callback(changes), profile));
  assert.throws(() => normalizeCardAction(f.store.db, callback(), 'other-profile'));
  const event = normalizeCardAction(f.store.db, callback(), profile);
  const ignored = deterministicFilter(event, { ...config, ignoredSenderIds: new Set([userId]) });
  f.store.ingest(event, ignored);
  assert.equal(f.store.db.prepare('SELECT answer_event_id FROM lark_cards').get().answer_event_id, null);
  f.store.db.prepare('UPDATE lark_cards SET expires_at_ms = 0').run();
  const expired = normalizeCardAction(f.store.db, callback({ event_id: 'evt-expired' }), profile);
  assert.equal(f.store.ingest(expired).filterReason, 'card_already_answered_or_expired');
});

it('resolves a newly created thread from the delivered card before accepting callbacks', async (t) => {
  const f = fixture(t, { run: (_bin, args) => args.includes('+messages-mget')
    ? success({ items: [{ message_id: remoteId, chat_id: chatId,
      thread_id: 'omt_newthread12345', root_id: decisionId }] })
    : success({ message_id: remoteId }) });
  const result = await f.call('reply_message', { message_id: decisionId, decision_id: decisionEvent,
    reply_in_thread: true, choices: question });
  assert.equal(result.data.delivery_warning, undefined);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[1].args.includes('--no-reactions'));
  const event = normalizeCardAction(f.store.db, callback(), profile);
  assert.equal(event.threadId, 'omt_newthread12345');
  assert.equal(event.threadRootId, decisionId);
  assert.equal(JSON.parse(event.conversationKey).at(-1), 'omt_newthread12345');
});

it('reports a sent card with failed callback registration without inviting a duplicate send', async (t) => {
  const f = fixture(t, { run: (_bin, args) => {
    if (args.includes('+messages-mget')) throw new Error('lookup failed');
    return success({ message_id: remoteId });
  } });
  const args = { message_id: decisionId, decision_id: decisionEvent,
    reply_in_thread: true, choices: question };
  const result = await f.call('reply_message', args);
  assert.equal(result.data.message_id, remoteId);
  assert.match(result.data.delivery_warning, /Do not resend/);
  assert.match(result.text, /Do not resend/);
  assert.equal(f.store.db.prepare("SELECT status FROM cognition_journal WHERE kind='outbound'").get().status, 'COMMITTED');
  assert.throws(() => normalizeCardAction(f.store.db, callback(), profile), /not sent through/);
  assert.equal((await f.call('reply_message', args)).data.duplicate, true);
  assert.equal(f.calls.length, 2);
});

const examples = {
  knowledge: { example: ['把常用的报价单存进 OpenViking。', '下次报价，我会沿用这份格式。'] },
  work: { example: ['把家长群的通知发给我。', '我可以列出孩子明天要带的东西。'] },
};

for (const [page, card, labels, links = {}] of [
  ['welcome', welcome({ ...examples, picture: false }), ['看看 SOUL', 'OVSA 怎么用']],
  ['persona', persona(), ['试试三种语气', 'OVSA 怎么用']],
  ['guide', guide(), ['找群里的待办', '加入社群'], { 1: COMMUNITY_URL }],
]) {
  it(`delivers ${page} in a private chat and handles its two actions independently`, async (t) => {
    const f = fixture(t, { chatType: 'p2p' });
    assert.equal(card.config.enable_forward, false);
    const sent = await f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, card });
    assert.equal(sent.data.message_id, remoteId);
    const row = card.body.elements.find(({ tag }) => tag === 'column_set');
    const buttons = row.columns.map((column) => column.elements[0]);
    assert.deepEqual(buttons.map(({ text }) => text.content), labels);
    for (const [i, button] of buttons.entries()) {
      if (links[i]) {
        assert.deepEqual(button.behaviors, [{ type: 'open_url', default_url: links[i] }]);
        continue;
      }
      const value = button.behaviors[0].value;
      assert.deepEqual(value, { page, item: i + 1, request: labels[i] });
      const event = normalizeCardAction(f.store.db, callback({
        event_id: page + '-' + i, action_value: JSON.stringify(value),
      }), profile);
      assert.equal(event.chatType, 'p2p');
      assert.equal(event.parentId, remoteId);
      assert.match(event.content, /^\[card action\]/);
      assert.deepEqual(event.data.interaction.value, value);
      assert.equal(f.store.ingest(event).inserted, true);
      assert.equal(f.store.ingest(event).inserted, false);
    }
  });
}

it('points the guide to the website', () => {
  assert.ok(guide().body.elements.at(-1).content.endsWith(`[官网](${WEBSITE_URL})`));
});

it('ends a Chinese self-introduction at the name and keeps the rest of the greeting', () => {
  for (const [greeting, expected] of [
    ['小林，你好。我是 小舟。', '小林，你好。我是 小舟'],
    ['你好，我是 小舟。', '你好，我是 小舟'],
    ['你好，我是 Kai', '你好，我是 Kai'],
    ['你好，很高兴认识你。', '你好，很高兴认识你。'],
  ]) {
    assert.equal(welcome({ ...examples, greeting }).body.elements[1].content, `<font color='grey'>${expected}</font>`);
  }
});

it('uses a small release line and two folded examples without requiring history', () => {
  for (const version of ['0.6.0', '0.6.0-dev.2', '1.2.3-rc.1+build.5']) {
    const card = welcome({ ...examples, version, greeting: '<at> @name' });
    const elements = card.body.elements;
    assert.doesNotMatch(JSON.stringify(card), /<at>|@name|周五下午|帮我写完|试写邀请/);
    const verse = elements[2].content.replaceAll('**', '').split('\n');
    assert.equal(verse.length, 2);
    for (const v of verse) assert.match(v, /^\p{Script=Han}{7}$/u);
    assert.equal(verse.join('　'), card.config.summary.content);
    assert.equal(elements[3].text_size, 'notation');
    assert.equal(elements[3].content, `<font color='grey'>OpenViking SuperAgent ${version}</font>`);
    assert.deepEqual(elements.slice(5).map((e) => e.header.title.content), ['**OpenViking**', '**我能做什么**']);
    assert.ok(elements.slice(5).every((p) => !p.expanded && p.elements.length === 1));
  }
  assert.doesNotMatch(JSON.stringify(welcome({ ...examples, version: '<invalid>' })), /invalid/);
});

it('renders independent fresh facts or examples without putting either in notifications or callbacks', () => {
  const saved = { subject: '湖边露营清单', facts: ['上次借了帐篷。', '这次要自带睡袋。'] };
  const recent = { facts: ['周六要去露营。', '你负责带水。', '晚上可能下雨。'] };
  for (const knowledge of [saved, examples.knowledge]) {
    for (const work of [recent, examples.work]) {
      const card = welcome({ knowledge, work });
      const [first, second] = card.body.elements.slice(-2);
      assert.equal(first.header.title.content, '**OpenViking**');
      assert.equal(second.header.title.content, work.facts ? '**飞书近况**' : '**我能做什么**');
      assert.ok(!first.expanded && !second.expanded);
      assert.equal(first.elements[0].content, knowledge.facts ?
        '**湖边露营清单**\n' + saved.facts.join('\n') : knowledge.example.join('\n'));
      assert.equal(second.elements[0].content, (work.facts ?? work.example).join('\n'));
      assert.doesNotMatch(JSON.stringify([card.config, card.body.elements.slice(0, -2)]),
        /露营|帐篷|带水|报价单|家长群/);
    }
  }
});

it('replaces both folds when a second welcome is requested, even with unchanged greeting and art', () => {
  const render = (name) => welcome({
    knowledge: { subject: name, facts: [name + '定在周日。', '地点在图书馆。'] },
    work: { facts: [name + '改到了下午。', '你已经通知了大家。'] },
  });
  const first = render('读书会');
  const next = render('交流会');
  assert.deepEqual(first.body.elements.slice(0, -2), next.body.elements.slice(0, -2));
  assert.doesNotMatch(JSON.stringify(next), /读书会/);
  for (const fold of next.body.elements.slice(-2)) assert.match(fold.elements[0].content, /交流会/);
  assert.deepEqual(next, render('交流会'));
});

it('rejects incomplete input without falling back to old facts or exposing them in errors', () => {
  assert.throws(() => welcome(), /Invalid knowledge/);
  const invalid = [null, 'text', ['一句'], ['重复', '重复'], ['缺一条', ''], ['<at>', '注入'],
    ['x'.repeat(61), 'x'.repeat(60)], ['1','2','3','4']];
  for (const key of ['knowledge', 'work']) {
    const facts = ['图书馆周一闭馆。', '请周二去。'];
    for (const value of [undefined, null, {}, { facts, example: facts }, { subject: '<at>', facts },
      ...invalid.map((example) => ({ example })), ...invalid.map((facts) => ({ facts }))]) {
      assert.throws(() => welcome({ ...examples, [key]: value }), (error) => {
        assert.ok(error.message.startsWith('Invalid ' + key + ':'));
        assert.doesNotMatch(error.message, /图书馆|注入/);
        return true;
      });
    }
  }
});

it('keeps personal style out of callbacks, works with different settings sources and omits unknown facts', () => {
  for (const location of ['viking://~/SOUL.md', 'viking://~/memories/soul.md', 'viking://~/my_role/style.md']) {
    const card = persona({ location, habits: ['习惯一', '习惯二', '习惯三', '多余的', '<secret>'] });
    assert.ok(JSON.stringify(card).includes(location));
    const content = card.body.elements.map((e) => e.content || '').join('\n');
    assert.ok(content.indexOf(location) < content.indexOf('习惯一'));
    assert.ok(content.indexOf('习惯三') < content.indexOf('口头禅'));
    assert.doesNotMatch(content, /多余的|secret/);
    assert.doesNotMatch(JSON.stringify(card.body.elements.at(-1)), /viking:|习惯一/);
  }
  for (const location of [null, '/private/data/SOUL.md', 'viking://user/other/file', 'bad\npath']) {
    const card = persona({ location, habits: ['<secret>'] });
    assert.match(JSON.stringify(card), /人设与群聊/);
    assert.doesNotMatch(JSON.stringify(card), /private|secret|我平时怎么回你|other|bad/);
  }
  assert.match(JSON.stringify(tones()), /试读/);
  assert.match(JSON.stringify(sample()), /虚构/);
  assert.doesNotMatch(JSON.stringify([tones(), sample()]), /callback/);
});

it('keeps optional examples folded, with no implicit tasks', () => {
  const panels = (card) => card.body.elements.filter(({ tag }) => tag === 'collapsible_panel');
  for (const panel of [...panels(welcome(examples)), ...panels(guide()), ...panels(advanced())]) {
    assert.equal(panel.expanded, false);
    assert.ok(panel.elements.every((e) => e.tag === 'markdown'));
  }
  for (const language of ['zh', 'en']) assert.equal(panels(advanced({ language })).length, 3);
});

it('draws every onboarding page from short texts, only where the owner is introduced on Lark', async (t) => {
  const f = fixture(t, { chatType: 'p2p' });
  const send = (onboarding_card, extra = {}) => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, onboarding_card, ...extra });
  await assert.rejects(send({ page: 'guide' }), /unknown field: onboarding_card/);
  assert.equal(f.calls.length, 0);
  Object.assign(f.service.config, { scheduler: 'workers', openVikingConfigPath: '/ov.json', connectors: ['lark'] });
  f.service.connectors.isOwner = (event) => event.senderId === userId;
  for (const [input, extra, reason] of [
    [{ page: 'welcome', ...examples, habits: ['短句'] }, {}, /does not belong on the welcome page/],
    [{ page: 'welcome', knowledge: examples.knowledge }, {}, /Invalid work/],
    [{ page: 'welcome', work: { example: ['一句'] } }, {}, /needs at least 2 items/],
    [{ page: 'secret' }, {}, /must be one of/],
    [{ page: 'persona' }, {}, /habits is required on the persona page/],
    [{ page: 'guide' }, { markdown: '你好' }, /exactly one of/],
    [{ page: 'guide' }, { card: guide() }, /leave out card/],
  ]) await assert.rejects(send(input, extra), reason);
  assert.equal(f.calls.length, 0, 'nothing is sent for a refused page');
  for (const [page, fields, expected] of [['persona', { habits: ['先说结论'] }, persona({ habits: ['先说结论'] })],
    ['tones', {}, tones()], ['guide', {}, guide()], ['advanced', {}, advanced()], ['sample', {}, sample()]]) {
    assert.deepEqual(onboardingBody({ page, ...fields }, f.workspace), { card: expected });
  }
  await send({ page: 'guide' });
  assert.ok(f.calls.at(-1).args.some((arg) => arg.includes(COMMUNITY_URL)));
});

// OpenViking as the welcome sees it: one todo file, and the soul.
function welcomeFixture(t, options = {}) {
  const f = fixture(t, { chatType: 'p2p', ...options });
  const files = { 'viking://~/SOUL.md': rolePresetText('colleague') };
  const conn = { json: async (route, body) => {
    if (body) { files[body.uri] = body.content; return { result: {} }; }
    const uri = new URL(route, 'http://ov').searchParams.get('uri');
    if (!(uri in files)) throw Object.assign(new Error('not found'), { httpStatus: 404 });
    return { result: files[uri], meta: { timestamp_version: 1 } };
  } };
  Object.assign(f.service.config, { scheduler: 'workers', openVikingConfigPath: '/ov.json', connectors: ['lark'], channel: 'lark', soulUri: 'viking://~/SOUL.md' });
  f.service.ovTools = { conn: () => conn };
  const connectors = fakeConnectors({ ids: ['lark'], run: options.run ?? (() => ({ message_id: remoteId, chat_id: chatId })) });
  Object.assign(connectors, { owner: () => ({ id: userId }), isOwner: (event) => event.senderId === userId, available: () => f.up !== false });
  f.service.connectors = connectors;
  new MessageInbox({ db: f.store.db, runtime: {}, logger }); // makes its table
  // One start of the daemon, up to the welcome.
  const start = async () => {
    const events = [];
    const daemon = { config: { ...f.service.config, soulText: files['viking://~/SOUL.md'] }, store: f.store, connectors, logger, actions: f.service,
      harness: { handleConnectorEvent: async (event) => { f.store.ingest(normalizeConnectorEvent(event)); events.push(event.id); } } };
    daemon.again = () => PersonalAgentDaemon.prototype.welcomeOwner.call(daemon, conn);
    await daemon.again();
    return { daemon, events };
  };
  const todo = () => files['viking://~/resources/onboarding/todo.md'];
  return Object.assign(f, { files, start, todo });
}

it('sends the startup welcome again after a failure, never after a success or an unconfirmed send', async (t) => {
  const f = welcomeFixture(t);
  f.up = false;
  const first = await f.start();
  assert.deepEqual(first.events, [], 'waits for the Lark connector');
  f.up = true;
  await first.daemon.again();
  await first.daemon.again();
  assert.deepEqual(first.events, ['onboarding:welcome:1']);
  // The turn failed before anything was sent: the next start asks again.
  assert.deepEqual((await f.start()).events, ['onboarding:welcome:2']);
  const notify = (id, body) => f.call('notify_owner', { decision_id: id, ...body });
  await assert.rejects(notify('onboarding:welcome:2', { markdown: '你好' }), /MUST be a card/);
  assert.equal(f.todo(), undefined);
  await notify('onboarding:welcome:2', { onboarding_card: { page: 'welcome', ...examples } });
  assert.match(f.todo(), /- \[x\]/);
  assert.doesNotMatch(f.files['viking://~/SOUL.md'], /onboarding:start/);
  assert.deepEqual((await f.start()).events, []);
  // The card went out and the note of it was lost.
  delete f.files['viking://~/resources/onboarding/todo.md'];
  f.files['viking://~/SOUL.md'] = rolePresetText('colleague');
  assert.deepEqual((await f.start()).events, []);
  assert.ok(f.todo());
  // A send that timed out may have arrived: the owner's greeting settles it, not a second card.
  const lost = welcomeFixture(t, { run: () => { throw new Error('timeout'); } });
  await lost.start();
  await assert.rejects(lost.call('notify_owner', { decision_id: 'onboarding:welcome:1', onboarding_card: { page: 'welcome', ...examples } }), /timeout/);
  assert.equal(lost.todo(), undefined);
  assert.deepEqual((await lost.start()).events, []);
  const [none, failed, sent, unsure] = [null, 'FAILED', 'SENT', 'UNCERTAIN'].map((delivery) => ({ delivery, waiting: 0 }));
  assert.deepEqual([[], [failed], [none, sent], [unsure], [{ ...none, waiting: 1 }], [none, none, failed]].map(welcomeStep),
    ['send', 'send', 'record', null, null, null]);
  assert.equal(isWelcomeEvent({ connector_instance: 'onboarding', kind: welcomeEvent('zh').kind }), true);
});

it('puts an onboarding card only into the owner\'s own private chat, and ticks the todo file once it is out', async (t) => {
  const card = { onboarding_card: { page: 'welcome', ...examples } };
  const ask = (f, extra) => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, ...card, ...extra });
  const group = welcomeFixture(t, { chatType: 'group' });
  await assert.rejects(ask(group), { code: 'owner_only' });
  await assert.rejects(group.call('reply_message', { message_id: decisionId, decision_id: decisionEvent, ...card }), { code: 'owner_only' });
  const f = welcomeFixture(t);
  await assert.rejects(ask(f, { chat_id: 'oc_otherchat1234' }), { code: 'owner_only' });
  f.service.connectors.isOwner = () => false;
  await assert.rejects(ask(f), { code: 'owner_only' });
  assert.equal(group.service.connectors.calls.length + f.service.connectors.calls.length, 0);
  assert.equal(f.todo(), undefined);
  f.service.connectors.isOwner = () => true;
  await ask(f);
  assert.match(f.todo(), /- \[x\]/);
  assert.doesNotMatch(f.files['viking://~/SOUL.md'], /onboarding:start/);
  // A click on a card that came as a notification, whose chat is not on record.
  const told = welcomeFixture(t);
  await told.call('notify_owner', { decision_id: decisionEvent, onboarding_card: { page: 'guide' } });
  assert.equal(told.store.deliveredMessage(remoteId, 'lark').chat_id, null);
  told.store.ingest(normalizeCardAction(told.store.db, callback(), profile));
  await told.call('reply_message', { message_id: remoteId, decision_id: 'evt-click-1', onboarding_card: { page: 'tones' } });
  assert.equal(told.service.connectors.calls.length, 2);
  f.store.ingest(normalizeConnectorEvent(welcomeEvent('zh')));
  await assert.rejects(f.call('notify_owner', { decision_id: 'onboarding:welcome:1', ...card }), { code: 'already_welcomed' });
});

it('puts a click on the card that opened the chat in the same conversation as the messages after it', async (t) => {
  const f = fixture(t, { chatType: 'p2p' });
  registerCard(f.store.db, { messageId: remoteId, profile, instance: 'lark', chatId, chat: { chat_type: 'p2p', tenant_key: null }, data: {} });
  const raw = { schema: '2.0', header: { event_type: 'card.action.trigger', event_id: 'evt-first', create_time: String(Date.now() * 1000), tenant_key: 'tenant_lark' },
    event: { operator: { open_id: userId }, context: { open_message_id: remoteId, open_chat_id: chatId }, action: { tag: 'button', value: { page: 'guide' } } } };
  const message = normalizeEvent({ type: 'im.message.receive_v1', event_id: 'evt-after', message_id: 'om_afterclick1234', chat_id: chatId, chat_type: 'p2p',
    message_type: 'text', sender_id: userId, sender_type: 'user', content: '算了', tenant_key: 'tenant_lark' }, profile);
  const clicked = normalizeCardAction(f.store.db, raw, profile);
  assert.equal(clicked.tenantKey, 'tenant_lark');
  assert.equal(clicked.conversationKey, message.conversationKey);
});

it('answers a click on a fixed page itself, shows the rest as being worked on, and takes a double click once', async (t) => {
  const f = welcomeFixture(t, { run: (_connector, action) => action === 'message.react' ? { reaction_id: 're_working' } : { message_id: remoteId, chat_id: chatId } });
  const daemon = { config: f.service.config, connectors: f.service.connectors, actions: f.service, logger };
  for (const name of ['onboardingClick', 'openOnboardingPage', 'openedPages']) daemon[name] = PersonalAgentDaemon.prototype[name];
  const press = (eventId, label, extra = {}) => ({ messageType: 'card_action', chatType: 'p2p', chatId, senderId: userId, eventId, parentId: remoteId,
    connectorInstance: 'lark', conversationKey: 'chat-1', data: { interaction: { value: { page: 'welcome', request: label } } }, ...extra });
  const guideClick = press('e1', 'OVSA 怎么用');
  const click = daemon.onboardingClick(guideClick);
  assert.deepEqual(click, { language: 'zh', page: 'guide', label: 'OVSA 怎么用' });
  assert.equal(daemon.onboardingClick(press('e2', 'OVSA 怎么用')).again, true);
  assert.equal(daemon.onboardingClick(press('e3', 'Try three tones')).page, 'tones');
  daemon.lastOnboardingClick.at -= 60_000;
  assert.equal(daemon.onboardingClick(press('e4', 'Try three tones')).again, undefined, 'later it is a new wish');
  assert.equal(daemon.onboardingClick(press('e5', '看看 SOUL')).page, null);
  for (const other of [press('e6', '别的'), press('e6', 'OVSA 怎么用', { chatType: 'group' }), press('e6', 'OVSA 怎么用', { senderId: 'ou_else' })]) {
    assert.equal(daemon.onboardingClick(other), null);
  }

  await daemon.openOnboardingPage(guideClick, click);
  const [sent] = f.service.connectors.calls;
  assert.deepEqual([sent.action, sent.input.chat_id, sent.input.content.card], ['message.send', chatId, guide()]);
  assert.ok(f.store.db.prepare('SELECT 1 FROM lark_cards WHERE message_id = ?').get(remoteId), 'its own buttons work');
  assert.equal(daemon.openedPages({ conversationKey: 'chat-2' }), '');
  assert.match(daemon.openedPages({ conversationKey: 'chat-1' }), /pressed "OVSA 怎么用".*Do not send it again/);
  assert.equal(daemon.openedPages({ conversationKey: 'chat-1' }), '', 'told once');

  await f.service.showWorking(press('e7', '看看 SOUL'));
  assert.deepEqual(f.service.connectors.calls.at(-1).input.emoji_type, 'OnIt');
  await f.service.clearTemporaryReaction('chat-1');
  assert.equal(f.service.connectors.calls.at(-1).action, 'message.reaction.delete');
});

it('draws every page in the language asked for, else that of its texts, else the one chosen at setup', () => {
  const english = { knowledge: { example: ['Send me a file and say “remember this”.', 'Ask about it next month and I will look it up.'] },
    work: { example: ['Forward me a long thread.', 'I will tell you what was decided and who is waiting for you.'] } };
  const fields = { welcome: english, persona: { habits: ['Conclusion first, then the reasons, in two sentences'] } };
  const han = /\p{Script=Han}/u;
  for (const page of ['welcome', 'persona', 'tones', 'guide', 'advanced', 'sample']) {
    const text = JSON.stringify(onboardingBody({ page, language: 'en', ...fields[page] }, os.tmpdir()).card);
    assert.doesNotMatch(text, han, page);
    assert.doesNotMatch(text, /undefined/, page);
  }
  const summary = (input, fallback) => onboardingBody(input, os.tmpdir(), fallback).card.config.summary.content;
  assert.match(summary({ page: 'welcome', ...english }, 'zh'), /^One stroke/);
  assert.match(summary({ page: 'welcome', ...examples }, 'en'), han);
  assert.equal(summary({ page: 'guide' }, 'en'), 'How to use OVSA');
  assert.equal(summary({ page: 'guide' }), 'OVSA 怎么用');
  // An English sentence may be longer than a Chinese one.
  const long = ['a'.repeat(150), 'b'.repeat(120)];
  assert.ok(onboardingBody({ page: 'welcome', language: 'en', ...english, work: { example: long } }, os.tmpdir()));
  assert.throws(() => onboardingBody({ page: 'welcome', language: 'zh', ...english, work: { example: long } }, os.tmpdir()), /at most 64 characters/);
});

it('accepts raw SDK form callbacks without leaking tokens and keeps separate actions on one card', async (t) => {
  const f = fixture(t);
  await f.call('send_message', { chat_id: chatId, decision_id: decisionEvent,
    card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Form' }] } } });
  for (const id of ['raw-one', 'raw-two']) {
    const event = normalizeCardAction(f.store.db, {
      header: { event_type: 'card.action.trigger', event_id: id, create_time: String(Date.now()) },
      event: { operator: { open_id: userId }, context: { open_message_id: remoteId, open_chat_id: chatId },
        token: 'private-token', action: { tag: 'button', value: { action: 'example' }, form_value: { input: 'hello' } } },
    }, profile);
    assert.match(event.content, /hello/);
    assert.ok(!JSON.stringify(event).includes('private-token'));
    assert.equal(f.store.ingest(event).inserted, true);
  }
});

it('registers a cross-channel card where it landed, not where the decision came from', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-card-test-'));
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  t.after(() => { store.close(); removeTempDir(directory); });
  store.initializeCognition('pi', authority);
  const groupMessage = normalizeEvent({ type: 'im.message.receive_v1', event_id: 'evt-group',
    message_id: 'om_groupmsg123456', chat_id: chatId, chat_type: 'group', message_type: 'text',
    sender_id: userId, sender_type: 'user', content: '群里的消息', tenant_key: 'tenant_lark' }, profile);
  store.ingest(groupMessage);
  store.ingest(chatEvent({ source: 'weixin', messageId: 'wx-decision-0001', chatId: 'wxuser@im.wechat',
    tenantKey: 'wxbot@im.bot', senderId: 'wxuser@im.wechat' }));
  const delivered = ['om_crosscard12345', 'om_unseencard1234'];
  const connectors = fakeConnectors({ ids: ['lark', 'weixin'],
    run: (_connector, _action, input) => ({ message_id: delivered.shift(), chat_id: input.chat_id }) });
  const service = new ActionService({ config: { profile, workspace, tempDir: path.join(directory, 'tmp'),
    maxReplyChars: 30_000 }, store, connectors, logger });
  const send = (chat) => service.call('send_message', { source: 'lark', chat_id: chat,
    decision_id: 'message:wx-decision-0001', card: { elements: [{ tag: 'markdown', content: 'vote' }] } }, { authority });

  assert.equal((await send(chatId)).data.delivery_warning, undefined);
  const click = normalizeCardAction(store.db, callback({ message_id: 'om_crosscard12345' }), profile);
  assert.equal(click.connectorInstance, 'lark');
  assert.equal(click.conversationKey, groupMessage.conversationKey, 'clicks share the group conversation');

  // A chat the bot never heard from still gets the Lark tenant, never Weixin's.
  await send('oc_unseenchat1234');
  const scope = store.db.prepare('SELECT scope_json FROM lark_cards WHERE message_id = ?').get('om_unseencard1234');
  assert.deepEqual(JSON.parse(scope.scope_json), { instance: 'lark', threadRootId: null,
    conversation: { id: 'oc_unseenchat1234', type: 'group', tenant_id: 'tenant_lark', thread_id: null } });
});

it('validates card structure, size, mentions and choice keys without invoking the CLI', async (t) => {
  const f = fixture(t);
  for (const body of [
    { card: { type: 'template' } },
    { card: { elements: [{ tag: 'markdown', content: '<at id=all></at>' }] } },
    { card: { elements: [{ tag: 'markdown', content: 'x'.repeat(40000) }] } },
    { choices: { ...question, options: [question.options[0], question.options[0]] } },
    { choices: { ...question, timeout_seconds: 1 } },
  ]) await assert.rejects(() => f.call('send_message', { chat_id: chatId, decision_id: decisionEvent, ...body }));
  assert.equal(f.calls.length, 0);
});

// What the Lark connector throws when Lark refuses the edit of a card just clicked.
const LOCKED = new Error('lark-cli update answered card failed: Failed to create card content, ext=ErrCode: 11310; ErrMsg: card action is lock; ');
const UNIVERSAL = new Error('lark-cli update answered card failed: { "code": 230099, "message": "Failed to create card content, ext=ErrCode: 200800; ErrMsg: create universal card fail; " }');

function cardEdits(outcomes) {
  const calls = [];
  return { calls, connectors: { async updateCard(messageId, card, ...rest) {
    calls.push({ messageId, card, rest });
    const outcome = outcomes[calls.length - 1];
    if (outcome) throw outcome;
    return { ok: true };
  } } };
}

it('edits a card again while a click on it keeps it busy, up to four tries', async () => {
  const card = { elements: [] };
  const unlocked = cardEdits([LOCKED, UNIVERSAL]);
  assert.deepEqual(await editCard(unlocked.connectors, 'om_locked1234567', card, { waitMs: 0 }), { tries: 3, superseded: false });
  assert.equal(unlocked.calls.length, 3);

  const stuck = cardEdits([LOCKED, LOCKED, LOCKED, LOCKED, LOCKED]);
  await assert.rejects(editCard(stuck.connectors, 'om_locked1234567', card, { waitMs: 0 }), /ErrCode: 11310/);
  assert.equal(stuck.calls.length, 4);

  const old = cardEdits([new Error('message too old to edit')]);
  await assert.rejects(editCard(old.connectors, 'om_locked1234567', card, { waitMs: 0 }), /too old/);
  assert.equal(old.calls.length, 1, 'any other refusal is final');
});

it('passes the header icon to the connector as the third argument, on every try, and only when one is named', async () => {
  const card = { elements: [] };
  const iconed = cardEdits([LOCKED]);
  assert.deepEqual(await editCard(iconed.connectors, 'om_locked1234567', card, { waitMs: 0, headerIcon: 'ov-logo' }), { tries: 2, superseded: false });
  assert.deepEqual(iconed.calls, [
    { messageId: 'om_locked1234567', card, rest: ['ov-logo'] },
    { messageId: 'om_locked1234567', card, rest: ['ov-logo'] },
  ]);
  const plain = cardEdits([]);
  await editCard(plain.connectors, 'om_locked1234567', card, { waitMs: 0 });
  assert.deepEqual(plain.calls, [{ messageId: 'om_locked1234567', card, rest: [] }]);
});

it('stops waiting out the lock when a newer edit of the card is coming', async () => {
  let newer = false;
  const edits = cardEdits([LOCKED, LOCKED]);
  const pending = editCard(edits.connectors, 'om_locked1234567', {}, { waitMs: 5, superseded: () => newer });
  setTimeout(() => { newer = true; }, 1);
  assert.deepEqual(await pending, { tries: 1, superseded: true });
  assert.equal(edits.calls.length, 1);
  const now = cardEdits([LOCKED]);
  assert.deepEqual(await editCard(now.connectors, 'om_locked1234567', {}, { superseded: () => true }), { tries: 1, superseded: true },
    'a newer edit already waiting: no wait at all');
});

it('does not retry a permanent component limit error sharing the lock code', async () => {
  let calls = 0;
  const client = { updateCard() { calls++; throw Error('ErrCode: 11310; ErrMsg: element exceeds the limit;'); } };
  await assert.rejects(editCard(client, remoteId, {}, { waitMs: 0 }), /element exceeds/);
  assert.equal(calls, 1);
});
