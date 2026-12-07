// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { headerIconAsset } from '../src/card-icons.mjs';
import { LarkClient } from '../src/lark.mjs';

const PROFILE = 'explicit-daemon-profile';
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const ok = (data) => ({ code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
const card = { schema: '2.0', header: { template: 'indigo', title: { tag: 'plain_text', content: '新会话' } }, body: { elements: [] } };

function fixture(t, { failUpload = false, profile = PROFILE } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-icon-'));
  const config = { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp'), profile, instance: 'lark', larkCliBin: '/fake/lark-cli' };
  fs.mkdirSync(config.dataDir, { mode: 0o700 });
  const f = { config, uploads: 0, sent: [], patched: [] };
  f.open = () => {
    f.lark = new LarkClient(config, { async run(_bin, args, options) {
      if (args[3] === 'images') {
        f.uploads++;
        assert.equal(fs.existsSync(path.join(options.cwd, args[10].slice('image=./'.length))), true);
        return failUpload ? { code: 1, stdout: '', stderr: 'upload failed' } : ok({ image_key: 'img_v3_ovlogo' });
      }
      if (args.includes('patch')) {
        f.patched.push({ messageId: args[args.indexOf('--message-id') + 1], card: JSON.parse(JSON.parse(args[args.indexOf('--data') + 1]).content) });
        return ok({});
      }
      f.sent.push(JSON.parse(args[args.indexOf('--content') + 1]));
      return ok({ message_id: 'om_sent', chat_id: 'oc_chat' });
    } }, logger);
  };
  f.send = (n) => f.lark.sendMessage({ chat_id: 'oc_chat', content: { type: 'card', card, header_icon: 'ov-logo' }, idempotency_key: `k${n}` });
  f.open();
  t.after(async () => { await f.lark.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('the OV logo asset ships as a PNG', () => {
  const { path: file } = headerIconAsset('ov-logo');
  assert.deepEqual([...fs.readFileSync(file).subarray(1, 4)].map((c) => String.fromCharCode(c)).join(''), 'PNG');
});

test('a header icon is uploaded once, cached durably, and shown on the card', async (t) => {
  const f = fixture(t);
  await f.send(1);
  await f.send(2);
  await f.lark.stop();
  f.open();
  await f.send(3);
  assert.equal(f.uploads, 1);
  for (const sent of f.sent) {
    assert.deepEqual(sent.header.icon, { tag: 'custom_icon', img_key: 'img_v3_ovlogo' });
    assert.equal(sent.header.title.content, '新会话');
  }
});

test('an edited card keeps the header icon it is given, and gets none unasked', async (t) => {
  const f = fixture(t);
  await f.lark.updateCard('om_card123456789', card, 'ov-logo');
  await f.lark.updateCard('om_card123456789', card);
  assert.equal(f.uploads, 1);
  assert.deepEqual(f.patched, [
    { messageId: 'om_card123456789', card: { ...card, header: { ...card.header, icon: { tag: 'custom_icon', img_key: 'img_v3_ovlogo' } } } },
    { messageId: 'om_card123456789', card },
  ]);
});

test('a failed icon upload still sends the card, without the icon', async (t) => {
  const f = fixture(t, { failUpload: true });
  await f.send(1);
  assert.equal(f.uploads, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].header.icon, undefined);
  assert.deepEqual(f.sent[0], card);
});

test('without an explicit profile the card goes without the icon and nothing is uploaded', async (t) => {
  const f = fixture(t, { profile: null });
  await f.send(1).catch(() => {});
  assert.equal(f.uploads, 0);
  assert.ok(f.sent.every((sent) => sent.header.icon === undefined));
});
