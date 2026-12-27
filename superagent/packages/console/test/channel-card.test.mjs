// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { channelCardHead, channelIdentity, channelPage } from '../console/channel-card.js';
import { prioritizeChannels } from '../console/settings-channels.js';
import { t } from '../console/i18n.js';

// Supply only the DOM primitives used by the production element builder.
class Element {
  constructor(tag) { this.tag = tag; }
  children = [];
  attributes = {};
  setAttribute(key, value) { this.attributes[key] = value; }
  append(node) { this.children.push(node); }
  get textContent() { return this.children.map((node) => node.textContent).join(''); }
}

test('mailbox and Weixin cards render standalone brand icons and channel titles', (ctx) => {
  const { Node, document } = Object.getOwnPropertyDescriptors(globalThis);
  ctx.after(() => {
    for (const [key, descriptor] of Object.entries({ Node, document })) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  globalThis.Node = Element;
  globalThis.document = {
    createElement: (tag) => new Element(tag),
    createTextNode: (textContent) => ({ textContent }),
  };

  for (const id of ['lark', 'weixin', 'email-work', 'dingtalk', 'telegram', 'slack', 'qq', 'onebot', 'custom']) {
    const item = { id, account: id === 'weixin' ? 'private-id' : 'user@example.com', channelName: 'Work' };
    const [, info] = channelCardHead(item, 'Instance', null);
    assert.equal(info.children[0].textContent, 'Work');
    assert.equal(info.textContent.includes(item.account), id !== 'weixin');
    assert.equal(channelIdentity(item).label, id === 'weixin' ? 'Work' : 'Work · user@example.com');
  }
  for (const [item, brand, title] of [
    [{ id: 'email-work' }, 'email', t('邮件') + ' · work'],
    [{ id: 'weixin', nickname: 'Alice', account: 'bot-id' }, 'weixin', t('微信') + ' · Alice'],
    [{ id: 'weixin', account: 'bot-id' }, 'weixin', t('微信')],
  ]) {
    const [icon, info, status] = channelCardHead({ ...item, state: 'connected' }, 'Instance', null);
    assert.equal(icon.children.length, 1);
    assert.equal(icon.children[0].tag, 'img');
    assert.equal(icon.children[0].attributes.src, '/brand/' + brand + '.svg');
    assert.equal(info.children[0].textContent, title);
    assert.equal(info.textContent, title + t('附加渠道'));
    assert.equal(status.textContent, t('已连接'));
  }
});

test('large directories keep mailbox IDs distinct and surface unknown states in summaries', () => {
  const items = Array.from({ length: 25 }, (_, i) => ({
    id: 'email-gmail-' + i, account: 'user' + i + '@gmail.com', channelName: 'Work',
    state: i === 19 ? 'unknown' : i === 22 ? 'reconnecting' : 'connected',
  }));
  const primary = { id: 'lark', primary: true, state: 'connected' };
  assert.deepEqual(prioritizeChannels([...items, primary]).slice(0, 4), [primary, items[19], items[22], items[0]]);
  const results = Array.from({ length: 5 }, (_, i) => channelPage(items, { page: i + 1 }).items);
  assert.deepEqual(results.flat(), items);
  assert.equal(results[4].length, 1);
  assert.equal(channelPage(items, { query: ' Work ' }).count, 25);
  assert.equal(channelPage(items, { query: t('邮件') }).count, 25);
  assert.deepEqual(channelPage(items, { query: 'USER22@', attention: true, page: 5 }).items, [items[22]]);
  assert.deepEqual(channelPage(items, { attention: true }).items, [items[19], items[22]]);
  assert.equal(channelPage(items, { query: 'nothing' }).count, 0);
  assert.equal(channelPage(items, { page: 8 }).current, 5);
  assert.equal(channelPage([primary], { query: 'BIRD' }, { name: 'Bluebird' }).count, 1);
});
