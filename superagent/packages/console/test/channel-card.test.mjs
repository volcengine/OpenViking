// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { channelCardHead } from '../console/channel-card.js';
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
