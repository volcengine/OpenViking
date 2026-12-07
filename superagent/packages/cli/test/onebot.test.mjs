// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { connectOneBot } from '../src/onebot.mjs';
import { setLanguage } from '../src/i18n.mjs';
import { Prompter } from '../src/prompt.mjs';
import { OneBotState } from '../../daemon/src/onebot/state.mjs';

const URL_ = 'ws://127.0.0.1:3001/';
const TOKEN = 'napcat-Secret_123';
const SELF = '10001';
const OWNER = '20002';
const OLD = Object.freeze({ url: 'ws://old.example:3001/', token: 'old-token', selfId: SELF, selfName: 'Old', ownerId: '30003', activatedAt: 1 });
const GROUPS = [{ group_id: 123456789, group_name: 'Friends' }, { group_id: 987654321, group_name: 'Work' }];

function fixture(t, answers, { tty = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ob-ui-'));
  const state = new OneBotState(dataDir);
  state.saveAccount(OLD);
  const input = new PassThrough();
  if (tty) { input.isTTY = true; input.setRawMode = () => {}; }
  else input.end(answers.join('\n') + '\n');
  const output = new PassThrough();
  let text = ''; output.on('data', (data) => { text += data; });
  t.after(() => { state.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, state, input, text: () => text, options: { plan: { dataDir }, prompter: new Prompter({ input, output }) } };
}

const ok = (data, echo) => ({ status: 'ok', retcode: 0, data, message: '', wording: '', echo });

// A OneBot WebSocket server for one account. It refuses another token the
// way NapCat does, and once the CLI shows the code, the owner sends it in a
// private friend message (unless `deliver` is off).
function server(text, { groups = GROUPS, deliver = true, onCode = () => {} } = {}) {
  const opened = [];
  class Socket extends EventTarget {
    constructor(url, init) {
      super();
      Object.assign(this, { url, init, readyState: 0 });
      opened.push(this);
      setImmediate(async () => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        if (init?.headers?.Authorization !== `Bearer ${TOKEN}`) {
          this.frame({ status: 'failed', retcode: 1403, data: null, message: 'token验证失败', wording: 'token验证失败', echo: null });
          return;
        }
        this.frame({ time: 1, self_id: Number(SELF), post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
        const deadline = Date.now() + 3000;
        let code;
        while (this.readyState === 1 && !(code = text().match(/superagent-[a-z2-9]{8}/)?.[0]) && Date.now() < deadline) await delay(5);
        onCode(this);
        if (!deliver) return;
        this.frame({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: Number(SELF), user_id: Number(OWNER),
          time: Math.floor(Date.now() / 1000), message_id: -123, message: [{ type: 'text', data: { text: code } }],
          sender: { user_id: Number(OWNER), nickname: 'Owner' } });
      });
    }

    send(data) {
      const { action, echo } = JSON.parse(data);
      const answer = { get_login_info: ok({ user_id: Number(SELF), nickname: 'Vika' }), get_group_list: ok(groups) }[action];
      setImmediate(() => this.frame({ ...(answer ?? { status: 'failed', retcode: 1404, data: null }), echo }));
    }

    close(code = 1005) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }

    frame(value) {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
    }
  }
  return { Socket, opened };
}

for (const language of ['zh', 'en']) test(`the address and token are checked, the token hidden, and the account saved only after the owner sends the code (${language})`, async (t) => {
  setLanguage(language);
  t.after(() => setLanguage('zh'));
  const f = fixture(t, ['http://127.0.0.1:3001', `${URL_}?access_token=${TOKEN}`, URL_, '', TOKEN]);
  const ws = server(f.text, { onCode: () => assert.deepEqual(f.state.account(), OLD) });
  // The token is asked with the hidden prompt, and nothing else is.
  const { prompter } = f.options;
  const secret = prompter.secret.bind(prompter);
  const hidden = [];
  prompter.secret = async (question) => { const value = await secret(question); hidden.push([question, value]); return value; };
  await connectOneBot({ ...f.options, WebSocketImpl: ws.Socket });
  assert.deepEqual(hidden, [['OneBot access token', ''], ['OneBot access token', TOKEN]]);
  assert.deepEqual(f.state.account(), { url: URL_, token: TOKEN, selfId: SELF, selfName: 'Vika', ownerId: OWNER, activatedAt: 1 });
  assert.equal(ws.opened.length, 1);
  assert.equal(ws.opened[0].url, URL_);
  assert.equal(ws.opened[0].readyState, 3);
  const policy = path.join(f.dataDir, 'onebot', 'config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(policy, 'utf8')), { groups: { '*': 'on' } });
  if (supportsFileModes) assert.equal(fs.statSync(policy).mode & 0o777, 0o600);
  const text = f.text();
  // The address saved before is offered again.
  assert.ok(text.includes('(ws://old.example:3001/)'));
  assert.ok(text.includes(policy));
  assert.match(text, /\n {3}123456789 {2}Friends\n {3}987654321 {2}Work\n/);
  assert.match(text, /\{ "groups": \{ "123456789": "off" \} \}/);
  assert.match(text, /\{ "groups": \{ "\*": "off", "123456789": "on" \} \}/);
  assert.ok(text.includes(path.join(f.dataDir, 'listen.json')));
  // The default is said before the code, with the way to keep the account out of every group.
  assert.ok(text.indexOf(policy) < text.search(/\nsuperagent-[a-z2-9]{8}\n/));
  if (language === 'zh') {
    assert.ok(text.includes(`绑定后，这个号会跟进它所在的每个群；不想让它进群，先在 ${policy} 里写上 {"groups": {"*": "off"}}。`));
    assert.match(text, /以 ws:\/\/ 或 wss:\/\/ 开头[\s\S]*以 ws:\/\/ 或 wss:\/\/ 开头[\s\S]*access token 不能为空[\s\S]*私聊 Vika（10001）[\s\S]*QQ（OneBot） 已接好（Vika，10001）[\s\S]*这个账号所在的每个群默认都接入。[\s\S]*把某个群号改成 "off" 就不接这个群；"\*" 改的是没写出来的群[\s\S]*"mention" 被找才看，"all" 全都看/);
  } else {
    assert.ok(text.includes(`Once bound, the account follows every group it is in; to keep it out, write {"groups": {"*": "off"}} to ${policy} first.`));
    assert.match(text, /starts with ws:\/\/ or wss:\/\/[\s\S]*cannot be empty[\s\S]*to Vika \(10001\) in a private QQ message[\s\S]*QQ \(OneBot\) is connected \(Vika, 10001\)[\s\S]*Every group the account is in is connected by default\.[\s\S]*set a group's number to "off" to leave it; "\*" sets the groups not listed[\s\S]*"mention": only when addressed, "all": every message/);
    assert.doesNotMatch(text, /[一-鿿]/);
  }
  assert.ok(!text.includes(TOKEN));
});

test('the owner\'s policy file is kept, and without a group list the owner is told where group numbers are', async (t) => {
  const f = fixture(t, [URL_, TOKEN]);
  const policy = path.join(f.dataDir, 'onebot', 'config.json');
  fs.writeFileSync(policy, '{"groups":{"123456789":"off"}}\n', { mode: 0o644 });
  fs.chmodSync(policy, 0o644); // Establish the fixture independently of the host umask.
  await connectOneBot({ ...f.options, WebSocketImpl: server(f.text, { groups: [] }).Socket });
  assert.equal(f.state.account().ownerId, OWNER);
  assert.equal(fs.readFileSync(policy, 'utf8'), '{"groups":{"123456789":"off"}}\n');
  if (supportsFileModes) assert.equal(fs.statSync(policy).mode & 0o777, 0o644);
  assert.match(f.text(), /没有读到这个账号所在的群；群号可以在 QQ 的群资料里看到/);
  assert.ok(f.text().includes(`已有的 ${policy} 保留不动：没写在里面的群按 "on"，写在里面的群各按自己那一项。`));
  assert.doesNotMatch(f.text(), /每个群默认都接入|绑定后，这个号会跟进它所在的每个群/);
});

// What an existing file decides is said before and after binding, never the default.
for (const [content, said] of [
  ['{"groups": {"*": "off"}}\n', 'is kept as it is: groups it does not name are "off", and a group it names follows its own entry.'],
  ['{"groups": {"123456789": "loud"}}\n', 'is kept as it is; it could not be read as a valid policy.'],
  // Edited from the old starter: the owner's, and the daemon's error names where its parts went.
  ['{\n  "groups": {\n    "*": "ambient",\n    "123456789": "off"\n  }\n}\n', 'is kept as it is; it could not be read as a valid policy.'],
]) test(`an existing policy file is described as it is: ${content.trim()}`, async (t) => {
  setLanguage('en');
  t.after(() => setLanguage('zh'));
  const f = fixture(t, [URL_, TOKEN]);
  const policy = path.join(f.dataDir, 'onebot', 'config.json');
  fs.writeFileSync(policy, content);
  await connectOneBot({ ...f.options, WebSocketImpl: server(f.text).Socket });
  assert.equal(fs.readFileSync(policy, 'utf8'), content);
  const text = f.text();
  const line = `The existing ${policy} ${said}`;
  assert.ok(text.indexOf(line) >= 0 && text.indexOf(line) < text.search(/\nsuperagent-[a-z2-9]{8}\n/), 'before the code');
  assert.ok(text.lastIndexOf(line) > text.indexOf('is connected'), 'and after binding');
  assert.doesNotMatch(text, /followed by default|follows every group/);
});

test('an untouched old starter file becomes the new one, so the daemon can read it', async (t) => {
  setLanguage('en');
  t.after(() => setLanguage('zh'));
  const f = fixture(t, [URL_, TOKEN]);
  const policy = path.join(f.dataDir, 'onebot', 'config.json');
  fs.writeFileSync(policy, '{\n  "groups": {\n    "*": "ambient"\n  }\n}\n', { mode: 0o600 });
  await connectOneBot({ ...f.options, WebSocketImpl: server(f.text).Socket });
  assert.deepEqual(JSON.parse(fs.readFileSync(policy, 'utf8')), { groups: { '*': 'on' } });
  assert.match(f.text(), /Every group the account is in is connected by default/);
  assert.doesNotMatch(f.text(), /is kept as it is/);
});

for (const canGoBack of [true, false]) test(`a refused token keeps the old account and writes no policy file (back=${canGoBack})`, async (t) => {
  const f = fixture(t, [URL_, 'wrong-token', '2']);
  await assert.rejects(connectOneBot({ ...f.options, WebSocketImpl: server(f.text).Socket, canGoBack }),
    { name: canGoBack ? 'GoBack' : 'PromptAborted' });
  assert.deepEqual(f.state.account(), OLD);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'onebot', 'config.json')), false);
  assert.match(f.text(), /OneBot 拒绝了这个 access token/);
  assert.ok(!f.text().includes('wrong-token'));
});

test('a retry offers the address typed last and binds with the corrected token', async (t) => {
  const f = fixture(t, [URL_, 'wrong-token', '1', '', TOKEN]);
  await connectOneBot({ ...f.options, WebSocketImpl: server(f.text).Socket });
  assert.equal(f.state.account().url, URL_);
  assert.equal(f.state.account().token, TOKEN);
  assert.ok(f.text().includes(`(${URL_})`));
  assert.match(f.text(), /OneBot 拒绝了这个 access token[\s\S]*QQ（OneBot） 已接好/);
});

test('back at the hidden token prompt leaves the step, as the hint says, and the typed token shows only as *', { timeout: 3000 }, async (t) => {
  const f = fixture(t, [], { tty: true });
  f.options.prompter.text = async () => URL_;
  const ws = server(f.text);
  const leaving = connectOneBot({ ...f.options, WebSocketImpl: ws.Socket, canGoBack: true });
  while (!f.text().includes('OneBot access token')) await delay(2);
  f.input.emit('keypress', 's', { name: 's' });
  f.input.emit('keypress', 'k', { name: 'k' });
  f.input.emit('keypress', '', { name: 'backspace' });
  f.input.emit('keypress', '', { name: 'backspace' });
  f.input.emit('keypress', '', { name: 'left' });
  await assert.rejects(leaving, { name: 'GoBack' });
  assert.match(f.text(), /按 ← \/ Esc 可以返回/);
  assert.match(f.text(), /OneBot access token: \*\*/);
  assert.doesNotMatch(f.text(), /sk/);
  assert.equal(ws.opened.length, 0);
  assert.deepEqual(f.state.account(), OLD);
});

test('back while waiting for the code closes the connection and keeps the old account', { timeout: 3000 }, async (t) => {
  const f = fixture(t, [], { tty: true });
  f.options.prompter.text = async () => URL_;
  f.options.prompter.secret = async () => TOKEN;
  const ws = server(f.text, { deliver: false, onCode: () => f.input.emit('keypress', '', { name: 'left' }) });
  await assert.rejects(connectOneBot({ ...f.options, WebSocketImpl: ws.Socket, canGoBack: true }), { name: 'GoBack' });
  assert.equal(ws.opened[0].readyState, 3);
  assert.deepEqual(f.state.account(), OLD);
});
