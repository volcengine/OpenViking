// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerCard, resolveCardAction } from '../src/card-messages.mjs';
import { normalizeLarkEvent } from '../src/connectors/lark-events.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fixture, group } from './group-fixture.mjs';

function deliveryFixture(t) {
  const fixtureState = fixture(t);
  const { host, inbound } = fixtureState;
  const owner = { chatId: 'oc_ownerDM123456', senderId: host.connectors.owner('lark').id, chatType: 'p2p' };
  const dm = inbound('dm', owner);
  const row = inbound('group');
  host.config.profile = 'test-profile';
  host.connectors.connector = () => ({ self: { id: 'ou_bot12345678' } });
  const { calls } = host.connectors;
  host.connectors.invoke = async (connector, action, input) => {
    calls.push({ connector, action, input });
    return { message_id: 'om_delivery00000' + calls.length, chat_id: input.user_id ? owner.chatId : input.chat_id };
  };
  return { ...fixtureState, owner, row, dm, calls };
}

test('a confirmed idempotent retry keeps the destination and a replay never sends twice', async t => {
  const { host, row, save, call, calls } = deliveryFixture(t);
  await save();
  const decision_id = row.eventId;
  const send = () => call('reply_message', { decision_id, message_id: row.messageId, markdown: 'report' });
  const invoke = host.connectors.invoke;
  host.connectors.invoke = async () => { throw new Error('timeout'); };
  await assert.rejects(send(), /timeout/);
  host.connectors.invoke = invoke;
  const { data: { message_id } } = await send();
  assert.equal((await send()).data.duplicate, true);
  assert.equal(calls.length, 1);
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await call('reply_message', { decision_id, message_id, markdown: 'follow-up' });
  await call('retract_message', { decision_id, message_id });
  assert.deepEqual(calls.map(c => c.action), ['message.reply', 'message.react', 'message.reply', 'message.retract']);
});

test('changing the bot during uncertainty does not reclaim an earlier reservation', async t => {
  const { host, row, save, call, calls } = deliveryFixture(t);
  await save();
  const send = () => call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: 'report' });
  const invoke = host.connectors.invoke;
  host.connectors.invoke = async () => { throw new Error('timeout'); };
  await assert.rejects(send(), /timeout/);
  host.connectors.invoke = invoke;
  host.connectors.connector = () => ({ self: { id: 'ou_changed12345678' } });
  await assert.rejects(send(), { code: 'uncertain_not_retried' });
  assert.equal(calls.length, 0);
});

test('messages sent with policy off remain bound to the actual chat and bot after enabling', async t => {
  const { host, row, dm, save, call, calls } = deliveryFixture(t);
  const { data: { message_id } } = await call('send_message', { decision_id: dm.eventId, chat_id: group, markdown: 'hello' });
  await save();
  const decision_id = row.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'reply' });
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await save({ whitelist: [] });
  await assert.rejects(call('retract_message', { decision_id, message_id }), /group policy/);
  await save();
  await call('retract_message', { decision_id, message_id });
  host.connectors.connector = () => ({ self: { id: 'ou_changed12345678' } });
  await assert.rejects(call('react_to_message', { decision_id, message_id, emoji_type: 'OK' }), { code: 'unverified_target' });
  assert.equal(calls.length, 4);
});

test('owner notifications use their confirmed direct chat, never their source group', async t => {
  const { host, row, dm, owner, inbound, save, call, calls } = deliveryFixture(t);
  await save();
  const notify = () => call('notify_owner', { decision_id: row.eventId, markdown: 'report' });
  const { data: { message_id } } = await notify();
  assert.equal((await notify()).data.duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(host.actions.messageScope('lark', message_id).chat_id, owner.chatId);
  await assert.rejects(call('reply_message', { decision_id: row.eventId, message_id, markdown: 'leak' }), { code: 'other_chat' });
  const decision_id = dm.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'reply' });
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await call('retract_message', { decision_id, message_id });
  assert.equal(calls.length, 4);
  inbound('collision', { chatId: owner.chatId, tenantKey: 'other' });
  await assert.rejects(call('reply_message', { decision_id, message_id, markdown: 'conflict' }), { code: 'unverified_target' });
});

// Reserve through the same public API as a pre-policy daemon, with no
// larkDelivery metadata. No direct mutations of the delivery ledger.
function legacy(host, message_id, chat_id, payload, metadata = {}, caller = 'agent') {
  const action = payload.message_id ? 'message.reply' : 'message.send';
  const { id } = host.store.reserveOutbox({ connector: 'lark', action, caller, payload, metadata,
    idempotencyKey: message_id, chatId: payload.user_id ? null : chat_id });
  host.store.settleOutbox(id, 'SENT', { result: { message_id, chat_id } });
}

test('legacy private sends and daemon alerts stay in the confirmed DM', async t => {
  const { host, dm, row, save, call, owner, calls } = deliveryFixture(t);
  const message_id = 'om_beforeUpgrade01';
  const decision_id = dm.eventId;
  legacy(host, message_id, dm.chatId, { chat_id: dm.chatId });
  legacy(host, 'om_legacyAlert01', dm.chatId, { user_id: owner.senderId }, {}, 'daemon');
  await save();
  await assert.rejects(call('retract_message', { decision_id: row.eventId, message_id }), { code: 'unverified_target' });
  await call('retract_message', { decision_id, message_id });
  await call('reply_message', { decision_id, message_id: 'om_legacyAlert01', markdown: 'ack' });
  host.actions.tellOwner('bot-fuse', ['test'], 'alert');
  await new Promise(resolve => setImmediate(resolve));
  await call('reply_message', { decision_id, message_id: 'om_delivery000003', markdown: 'ack' });
  assert.equal(calls.length, 4);
});

test('a legacy group receipt alone cannot authorize a retraction', async t => {
  const { host, row, inbound, save, call } = deliveryFixture(t);
  const message_id = 'om_legacyGroup01';
  legacy(host, message_id, group, { message_id: row.messageId });
  await save();
  const decision_id = row.eventId;
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await assert.rejects(call('retract_message', { decision_id, message_id }), { code: 'unverified_target' });
  const self = inbound('self', { messageId: message_id, senderType: 'app', senderId: 'ou_bot12345678' });
  await call('retract_message', { decision_id: self.eventId, message_id });
});

function click(host, message_id, chat_id, operator_id) {
  return resolveCardAction(host.store.db, normalizeEvent(normalizeLarkEvent({
    type: 'card.action.trigger', event_id: 'owner-click', message_id, chat_id, operator_id,
    timestamp: String(Date.now()), action_tag: 'button', action_value: { ok: true },
  })), host.config.profile, host.actions);
}

test('old unthreaded DM cards distinguish owner notifications from ordinary cards', async t => {
  const { host, dm, owner, save, call } = deliveryFixture(t);
  const other = 'ou_other12345678';
  const card = (id, recipient) => {
    const address = recipient ? { user_id: recipient } : { chat_id: dm.chatId };
    legacy(host, id, dm.chatId, { ...address, content: { type: 'card' } }, recipient ? { notify: 'owner' } : {});
    registerCard(host.store.db, { messageId: id, instance: 'lark', profile: host.config.profile,
      chatId: dm.chatId, chat: { chat_type: 'p2p', tenant_key: dm.tenantKey }, data: {} });
    return operator => click(host, id, dm.chatId, operator);
  };
  const message_id = 'om_oldOwnerDirect';
  const open = card(message_id, owner.senderId);
  const ordinary = card('om_oldOrdinary01');
  const current = host.connectors.owners.lark;
  for (const enabled of [false, true]) {
    if (enabled) await save();
    host.connectors.owners.lark = current;
    assert.equal(open(owner.senderId).chatType, 'p2p');
    assert.throws(() => open(other));
    host.connectors.owners.lark = { id: other, target: { user_id: other } };
    assert.throws(() => open(owner.senderId));
    assert.throws(() => open(other));
    const target = { decision_id: dm.eventId, message_id };
    const denied = { code: 'unverified_target' };
    await assert.rejects(call('reply_message', { ...target, markdown: 'wrong owner' }), denied);
    await assert.rejects(call('react_to_message', { ...target, emoji_type: 'OK' }), denied);
    await assert.rejects(call('retract_message', target), denied);
    assert.equal(ordinary(owner.senderId).chatType, 'p2p');
    host.connectors.owners.lark = null;
    const connector = host.connectors.connector;
    host.connectors.connector = () => ({});
    assert.equal(open(owner.senderId).chatType, 'p2p');
    assert.throws(() => open(other));
    host.connectors.connector = connector;
  }
  host.connectors.owners.lark = current;
  host.store.ingest(chatEvent({ chatId: dm.chatId, messageId: message_id, messageType: 'interactive',
    senderType: 'app', senderId: 'ou_unrelatedBot1' }), 'ignored_sender');
  assert.throws(() => open(owner.senderId));
});

test('first owner card works during restart and after a self echo, but never on a different account', async t => {
  const { host, inbound, save, call } = fixture(t);
  const groupEvent = inbound('firstCard');
  const owner = host.connectors.owner('lark').id;
  const bot = 'ou_bot12345678';
  const chatId = 'oc_firstOwner1234';
  host.config.profile = 'test-profile';
  host.connectors.connector = () => ({ self: { id: bot } });
  host.connectors.invoke = async () => ({ message_id: 'om_firstOwner1234', chat_id: chatId });
  const { data: { message_id } } = await call('notify_owner', { decision_id: groupEvent.eventId, card: { elements: [] } });
  const open = () => click(host, message_id, chatId, owner);
  assert.equal(open().chatType, 'p2p');
  assert.throws(() => click(host, message_id, chatId, 'ou_other12345678'));
  const dm = inbound('dm', { chatId, chatType: 'p2p', senderId: owner });
  const reply = markdown => call('reply_message', { decision_id: dm.eventId, message_id, markdown });
  const { connector, owner: lookup } = host.connectors;
  host.connectors.connector = () => ({});
  host.connectors.owner = () => null;
  host.connectors.invoke = async () => ({ message_id: 'om_reply12345678', chat_id: chatId });
  await reply('restart');
  assert.equal(open().chatType, 'p2p');
  Object.assign(host.connectors, { connector, owner: lookup });
  host.store.ingest(chatEvent({ chatId, messageId: 'om_echo12345678', senderType: 'app', senderId: bot }), 'ignored_sender');
  await save();
  await reply('restored');
  assert.equal(open().chatType, 'p2p');
  await save({ permissionsEnabled: false });
  host.connectors.connector = () => ({ self: { id: 'ou_other12345678' } });
  assert.throws(open);
  await assert.rejects(reply('other'), { code: 'unverified_target' });
});

for (const enabled of [false, true]) {
  test(`pre-policy first-contact card requires the exact bot echo and owner DM (enabled: ${enabled})`, async t => {
    const { host, inbound, save, call } = fixture(t);
    const message_id = 'om_initialCard1234';
    const owner = host.connectors.owner('lark').id;
    const chatId = 'oc_firstOwner1234';
    const bot = 'ou_bot12345678';
    host.config.profile = 'test-profile';
    host.connectors.connector = () => ({ self: { id: bot } });
    legacy(host, message_id, chatId, { user_id: owner, content: { type: 'card' } }, { notify: 'owner' });
    registerCard(host.store.db, { messageId: message_id, instance: 'lark', profile: host.config.profile,
      chatId, chat: { tenant_key: 'tenant' }, data: {} });
    if (enabled) await save({ whitelist: [] });
    const open = () => click(host, message_id, chatId, owner);
    const receive = id => inbound(id, { chatId, chatType: 'p2p', senderId: owner });
    const echo = messageId => host.store.ingest(chatEvent({ chatId, messageId, messageType: 'interactive',
      senderType: 'app', senderId: bot }), 'ignored_sender');
    const reply = dm => call('reply_message', { decision_id: dm.eventId, message_id, markdown: 'ack' });
    const first = receive('first');
    assert.throws(open);
    await assert.rejects(reply(first), { code: 'unverified_target' });
    echo(message_id);
    assert.throws(() => click(host, message_id, chatId, 'ou_other12345678'));
    assert.equal(open().conversationKey, first.conversationKey);
    await assert.rejects(call('retract_message', { decision_id: first.eventId, message_id }), { code: 'unverified_target' });
    await reply(first);
    echo('om_unrelated123456');
    assert.throws(open);
    inbound('other', { chatId, chatType: 'p2p', senderId: 'ou_another123456' });
    assert.throws(open);
    const later = receive('later');
    assert.equal(open().conversationKey, later.conversationKey);
    await reply(later);
    host.connectors.connector = () => ({ self: { id: 'ou_other12345678' } });
    assert.throws(open);
    host.connectors.connector = () => ({ self: { id: bot } });
    inbound('collision', { chatId, tenantKey: 'other' });
    assert.throws(open);
  });
}
