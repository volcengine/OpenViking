// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startMockEnv, textMessage } from './mock-env.mjs';

const count = (text, pattern) => (text.match(pattern) ?? []).length;

// A real daemon, a fake Codex app-server that works on a HOLD request until it
// is interrupted, and the same fake serving TraeX. The owner switches runtimes
// in the middle of that work and sends nothing else.
// The handover waits for the previous runtime's child to be interrupted and to
// answer once more. Windows terminates a child through taskkill rather than a
// signal, which this fake process cannot observe; the case is POSIX-only until
// the switch has a Windows live-runtime test.
describe('/runtime in the middle of a turn', { skip: process.platform === 'win32' ? 'the fake runtime cannot be interrupted the way Windows terminates a tree' : false }, () => {
  it('goes on with the interrupted request on the new runtime, once, with no new message', async () => {
    const env = await startMockEnv({ codex: { behavior: 'switch' } });
    try {
      env.receive(textMessage({ messageId: 'om-hold', text: 'HOLD: summarize the release notes' }));
      await env.waitFor(() => env.codexInput().some((entry) => entry.method === 'turn/start' && /message_id=om-hold/.test(entry.text)));
      const codexPid = env.codexInput().find((entry) => entry.method === 'turn/start').pid;

      env.receive(textMessage({ messageId: 'om-switch', text: '/runtime traex' }));
      await env.waitForReply(/Runtime 已切换/);
      const commandReply = env.replies().find((args) => args.includes('om-switch'));
      const card = JSON.parse(commandReply[commandReply.indexOf('--content') + 1]);
      assert.equal(card.header.title.content, 'Runtime 已切换');
      assert.equal(card.header.template, 'green');
      assert.deepEqual(card.body.elements[0].columns.map((column) => column.elements[0].content), ["<font color='grey'>Runtime</font>\n**traex**"]);
      await env.waitForReply(/mock reply/);

      const replies = env.replies().map((args) => args.join(' '));
      assert.equal(replies.filter((line) => /mock reply/.test(line)).length, 1, 'answered once');
      assert.ok(replies.some((line) => /om-hold/.test(line) && /mock reply/.test(line)), 'on the interrupted message');
      assert.ok(replies.some((line) => /被打断的 1 条消息由 traex 接着处理，不用重发/.test(line)));
      assert.equal(replies.filter((line) => /处理异常/.test(line)).length, 0, 'no failure notice');

      const turns = env.codexInput().filter((entry) => entry.method === 'turn/start');
      assert.equal(turns.length, 2);
      const [first, second] = turns;
      assert.equal(first.pid, codexPid);
      assert.notEqual(second.pid, codexPid, 'the second turn runs on the TraeX process');
      // The handed-on turn: notice, then the request, once (the history in
      // front of it ends before it).
      assert.match(second.text, /\[daemon notice\] \/runtime switched from codex to you while codex was working\./);
      assert.equal(count(second.text, /^\[chat=[^\]\n]* message_id=om-hold event=/gm), 1);
      assert.match(second.text, /\[daemon preferences message_id=om-hold: no sender preferences for this line\]/);
      assert.ok(second.text.indexOf('[daemon notice]') < second.text.indexOf('message_id=om-hold'));
      assert.doesNotMatch(second.text, /om-switch/, 'the command itself is not model input');
    } finally {
      await env.stop();
    }
  });
});
