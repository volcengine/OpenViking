// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Prompter, PromptAborted, maskSecret } from '../src/prompt.mjs';
import { stripAnsi, width } from '../src/ui.mjs';

function piped(lines) {
  const input = new PassThrough();
  input.end(lines.map((line) => `${line}\n`).join(''));
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  return { prompter: new Prompter({ input, output }), written: () => written };
}

// A fake terminal: raw mode is a flag, keys are bytes typed after a tick.
function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.raw = false;
  input.setRawMode = (value) => { input.raw = value; };
  const output = new PassThrough();
  output.resume();
  const type = (...keys) => setImmediate(() => { for (const key of keys) input.write(key); });
  return { prompter: new Prompter({ input, output }), input, type };
}

// A colour terminal: the drawn questions, which need both ends to be terminals.
function drawnTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.raw = false;
  input.setRawMode = (value) => { input.raw = value; };
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 80, getColorDepth: () => 24 });
  let shown = '';
  output.on('data', (chunk) => { shown += chunk; });
  const type = (...keys) => setImmediate(() => { for (const key of keys) input.write(key); });
  return { prompter: new Prompter({ input, output, env: {} }), input, type, shown: () => shown };
}

const DOWN = '\x1b[B';
const UP = '\x1b[A';

// A terminal without colours: the same questions, in plain text.
function plainTerminal(size = {}, setupWizard = true) {
  const input = new PassThrough();
  input.isTTY = true;
  input.raw = false;
  input.setRawMode = (value) => { input.raw = value; };
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 80, rows: 24, getColorDepth: () => 1, ...size });
  let shown = '';
  output.on('data', (chunk) => { shown += chunk; });
  const type = (...keys) => setImmediate(() => { for (const key of keys) input.write(key); });
  return { prompter: new Prompter({ input, output, env: {}, setupWizard }), input, type, shown: () => shown };
}

test('outside setup a plain menu keeps its original arrow controls and ignores resize', async () => {
  const { prompter, type, shown } = plainTerminal({ columns: 6 }, false);
  const answer = prompter.select('Menu', [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }]);
  assert.equal(prompter.output.listenerCount('resize'), 0);
  type(DOWN, '\r');
  assert.equal(await answer, 'b');
  assert.ok(shown().endsWith('\x1b[?25l❯ A\n  B\n\x1b[2A\x1b[0J  A\n❯ B\n\x1b[?25h'));
});

test('piped answers: defaults, numbered choices, and a retry after an invalid answer', async () => {
  const { prompter, written } = piped(['', 'bad id', 'agent2', '2', '1,2', 'y']);
  assert.equal(await prompter.text('名字', { initial: 'OpenViking SuperAgent' }), 'OpenViking SuperAgent');
  assert.equal(await prompter.text('实例', { validate: (value) => (/\s/.test(value) ? '不能有空格' : null) }), 'agent2');
  assert.match(written(), /不能有空格/);
  assert.equal(await prompter.select('运行时', [
    { label: 'Codex', value: 'codex' }, { label: 'Pi', value: 'pi' },
  ]), 'pi');
  assert.deepEqual(await prompter.multiselect('IM', [
    { label: '飞书', value: 'lark' }, { label: '微信', value: 'weixin' }, { label: '邮箱', value: 'email', disabled: true },
  ]), ['lark', 'weixin']);
  assert.equal(await prompter.confirm('开始？'), true);
  await assert.rejects(prompter.text('再问一次'), PromptAborted);
});

test('piped answers cannot pick a disabled choice', async () => {
  const { prompter, written } = piped(['3', '1']);
  assert.deepEqual(await prompter.multiselect('IM', [
    { label: '飞书', value: 'lark' }, { label: '微信', value: 'weixin' }, { label: '邮箱', value: 'email', disabled: true },
  ]), ['lark']);
  assert.match(written(), /编号无效/);
});

test('piped answers can explicitly select none when a multiselect allows it', async () => {
  const { prompter } = piped(['0']);
  assert.deepEqual(await prompter.multiselect('技能目录', [
    { label: '工作区', value: 'workspace' }, { label: '宿主', value: 'host' },
  ], { initial: [0, 1], min: 0 }), []);
});

test('terminal: arrows skip disabled rows and wrap; raw mode ends with the question', async () => {
  const { prompter, input, type } = terminal();
  const choices = [
    { label: 'Codex', value: 'codex', disabled: true }, { label: 'Claude', value: 'claude' }, { label: 'Pi', value: 'pi' },
  ];
  type(DOWN, '\r');
  assert.equal(await prompter.select('运行时', choices, { initial: 1 }), 'pi');
  assert.equal(input.raw, false);
  type(DOWN, '\r');
  assert.equal(await prompter.select('运行时', choices, { initial: 2 }), 'claude');
});

test('terminal: a multiselect needs at least one tick before enter is accepted', async () => {
  const { prompter, type } = terminal();
  type(' ', '\r', DOWN, ' ', UP, ' ', '\r');
  assert.deepEqual(await prompter.multiselect('IM', [
    { label: '飞书', value: 'lark' }, { label: '微信', value: 'weixin' },
  ], { initial: [0] }), ['lark', 'weixin']);
});

// The highlighted bars a drawn list showed, in order, without their colours.
const bars = (shown) => [...shown.matchAll(/\x1b\[7m([^]*?)\x1b\[27m/g)].map((match) => stripAnsi(match[1]));

test('drawn select: the cursor row is one highlighted bar, every mark is a square, and there is no pointer', async () => {
  const { prompter, type, shown } = drawnTerminal();
  assert.equal(prompter.fancy, true, 'the drawn branch is the one under test');
  type(DOWN, '\r');
  assert.equal(await prompter.select('要做什么', [
    { label: '新建一个实例', value: 'new' },
    { label: '修改 aaw (asd)', value: 'asd', hint: '飞书 · 微信' },
    { label: '删除一个实例', value: 'remove' },
  ]), 'asd');
  const drawn = bars(shown());
  assert.equal(drawn.length, 2, 'one bar when asked, one after the move');
  assert.match(drawn[0], /^ ◼ 新建一个实例 +$/);
  assert.match(drawn[1], /^ ◼ 修改 aaw \(asd\) +飞书 · 微信 $/);
  // Every row's bar is as wide as the widest row, so the cursor reads as a bar.
  assert.equal(width(drawn[0]), width(drawn[1]));
  assert.match(stripAnsi(shown()), / {3}◻ 删除一个实例/);
  assert.doesNotMatch(shown(), /[❯●○]/);
});

test('a choice can start with none made: Enter alone gives no answer, the arrows make one', async () => {
  const choices = ['甲', '乙', '丙'].map((label, index) => ({ label, value: label, disabled: index === 0 }));
  for (const { prompter, type, shown } of [drawnTerminal(), plainTerminal()]) {
    type('\r', DOWN, '\r');
    assert.equal(await prompter.select('选哪个', choices, { initial: null }), '乙', 'the first that can be chosen');
    assert.match(stripAnsi(shown()), /还没选：先用 ↑↓ 移到要选的那一行，再按回车/);
    type(UP, '\r');
    assert.equal(await prompter.select('选哪个', choices, { initial: null }), '丙', '↑ from none is the last');
  }
});

test('a notice stands out: its names in one column, its text wrapped beside a bar', () => {
  const { prompter, shown } = drawnTerminal();
  prompter.output.columns = 30;
  prompter.notice('看清楚', [['能看', '文档、日历、通讯录、任务和会议纪要'], ['以后', '能改']]);
  assert.deepEqual(stripAnsi(shown()).split('\n'), ['', '  ▲ 看清楚', '  │ 能看  文档、日历、通讯录、', '  │       任务和会议纪要', '  │ 以后  能改', '', '']);
});

test('drawn multiselect: the squares say what is ticked, the bar says where the cursor is', async () => {
  const { prompter, type, shown } = drawnTerminal();
  type(DOWN, ' ', '\r');
  assert.deepEqual(await prompter.multiselect('IM', [
    { label: '飞书', value: 'lark' }, { label: '微信', value: 'weixin' },
  ], { initial: [0] }), ['lark', 'weixin']);
  assert.deepEqual(bars(shown()).map((bar) => bar.trim()), ['◼ 飞书', '◻ 微信', '◼ 微信']);
  assert.doesNotMatch(shown(), /[❯●○]/);
});

test('a select footer sits under the rows; a drawn one links the address it names and goes with the answer', async () => {
  const footer = '开通：https://example.com/ov/';
  const drawnOne = drawnTerminal();
  drawnOne.type(DOWN, '\r');
  assert.equal(await drawnOne.prompter.select('连接', [
    { label: 'A', value: 'a' }, { label: 'B', value: 'b' },
  ], { footer }), 'b');
  const drawn = drawnOne.shown();
  assert.match(stripAnsi(drawn), /◼ B \n {3}开通：https:\/\/example\.com\/ov\/\n/);
  assert.match(drawn, /\x1b\]8;;https:\/\/example\.com\/ov\/\x07https:\/\/example\.com\/ov\/\x1b\]8;;\x07/);
  // Answered, the question folds into one line: the footer is not left behind
  // (question, two rows and the footer are the four rows cleared).
  assert.ok(drawn.includes('\r\x1b[4A\x1b[J'), JSON.stringify(drawn.slice(-120)));
  assert.match(stripAnsi(drawn.slice(drawn.lastIndexOf('\x1b[J'))), /^[^\n]*连接[^\n]*B\n$/);

  const plain = plainTerminal();
  plain.type(DOWN, '\r');
  assert.equal(await plain.prompter.select('连接', [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], { footer }), 'b');
  assert.match(plain.shown(), /B\r\n {2}开通：https:\/\/example\.com\/ov\/\r\n/);
  assert.doesNotMatch(plain.shown(), /\x1b\]8;/);

  const piped1 = piped(['2']);
  assert.equal(await piped1.prompter.select('连接', [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], { footer }), 'b');
  assert.match(piped1.written(), /2\) B\n {2}开通：https:\/\/example\.com\/ov\/\n/);
});

test('plain choices use static numbers when the screen size is unknown or the question cannot fit', async () => {
  const choices = [{ label: '甲', value: 'a', disabled: true }, { label: '乙', value: 'b', blankBefore: true }];
  for (const size of [{ columns: undefined }, { rows: undefined }, { columns: undefined, rows: undefined },
    { columns: 6 }, { rows: 4 }, { isTTY: false }]) {
    const { prompter, type, shown } = plainTerminal(size);
    type('\r', '1', '\r', '2', '\r');
    assert.equal(await prompter.select('选项', choices, { initial: null, footer: '帮助' }), 'b');
    assert.match(shown(), /1\) 甲（不可选）\r\n\r\n  2\) 乙\r\n  帮助/);
    assert.match(shown(), /还没选：输入一个编号/);
    assert.match(shown(), /编号无效/);
    assert.doesNotMatch(shown(), /\x1b/);
    assert.equal(prompter.output.listenerCount('resize'), 0);
  }
});

test('cancelling a wizard menu drops pending resize and late async updates', async () => {
  const { prompter, input, shown } = plainTerminal();
  const later = Promise.withResolvers();
  const answer = prompter.select('IM', [{ label: 'A', value: 'a' }], { later: later.promise });
  assert.equal(prompter.output.listenerCount('resize'), 1);
  prompter.output.emit('resize');
  input.write('\x03');
  await assert.rejects(answer, PromptAborted);
  const final = shown();
  assert.ok(final.endsWith('\x1b[?25h'));
  assert.equal(prompter.output.listenerCount('resize'), 0);
  assert.equal(input.raw, false);
  later.resolve([{ label: 'B', value: 'b' }]);
  await new Promise((done) => setImmediate(done));
  assert.equal(shown(), final);
});

test('static choices preserve a partially typed number across an async refresh and resize', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { prompter, input, shown } = plainTerminal({ columns: 7 });
  const choices = Array.from({ length: 12 }, (_, index) => ({ label: `item${index + 1}`, value: index + 1 }));
  const { promise, resolve } = Promise.withResolvers();
  const result = prompter.select('Which', choices, { later: promise });
  input.write('1');
  prompter.output.columns = 60;
  prompter.output.emit('resize');
  resolve(choices.map((choice) => ({ ...choice, hint: 'ready' })));
  await new Promise((done) => setImmediate(done));
  context.mock.timers.tick(200);
  assert.match(shown(), /12\) item12  ready/);
  assert.doesNotMatch(shown(), /\x1b/);
  input.write('2\r');
  assert.equal(await result, 12);
});

test('static multiselect accepts multiple numbers and validates the minimum', async () => {
  const { prompter, type, shown } = plainTerminal({ rows: 2 });
  const choices = ['A', 'B', 'C'].map((label) => ({ label, value: label }));
  type('1\r', '3，1,3\r');
  assert.deepEqual(await prompter.multiselect('选项', choices, { min: 2 }), ['A', 'C']);
  assert.match(shown(), /至少选 2 项/);
  type('0\r');
  assert.deepEqual(await prompter.multiselect('选项', choices, { initial: [1], min: 0 }), []);
  assert.doesNotMatch(shown(), /\x1b/);
});

test('what takes time to find out joins the open question where the cursor is; a script waits for it', async () => {
  const known = [{ label: '新建一个实例', value: 'new' }, { label: '修改 Bob', value: 'bob', hint: '缺 3 个权限' }];
  const bare = known.map(({ label, value }) => ({ label, value }));
  const ticks = async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
  for (const { prompter, type, shown } of [drawnTerminal(), plainTerminal()]) {
    let find;
    const asked = prompter.select('要做什么', bare, { later: new Promise((resolve) => { find = resolve; }) });
    type(DOWN);
    await ticks();
    assert.doesNotMatch(shown(), /缺 3 个权限/);
    find(known);
    await ticks();
    assert.match(stripAnsi(shown()), /修改 Bob +缺 3 个权限/);
    type('\r');
    assert.equal(await asked, 'bob');
  }
  const script = piped(['2']);
  assert.equal(await script.prompter.select('要做什么', bare, { later: Promise.resolve(known) }), 'bob');
  assert.match(script.written(), /2\) 修改 Bob {2}缺 3 个权限/);
});

test('terminal: typed text, backspace, and ctrl-c', async () => {
  const { prompter, type } = terminal();
  type('a', 'b', 'x', '\x7f', '\r');
  assert.equal(await prompter.text('名字'), 'ab');
  type('\x03');
  await assert.rejects(prompter.text('名字'), PromptAborted);
});

test('terminal: a key can interrupt a wait, and a secret shows only stars', async () => {
  const { prompter, input, type } = terminal();
  const watch = prompter.watchKey('m');
  type('x', 'm');
  assert.equal(await watch.pressed, true);
  assert.equal(input.raw, false);
  const idle = prompter.watchKey('m');
  idle.stop();
  assert.equal(await idle.pressed, false);

  let echoed = '';
  prompter.output.on('data', (chunk) => { echoed += chunk; });
  type('s', '3', 'c', '\r');
  assert.equal(await prompter.secret('App Secret'), 's3c');
  assert.doesNotMatch(echoed, /s3c/);
  assert.match(echoed, /App Secret: \*\*\*\n/);

  // Nothing typed is not an answer; a paste arrives whole.
  echoed = '';
  const asked = prompter.secret('授权码');
  type('\r');
  await new Promise((resolve) => setTimeout(resolve, 10));
  type('abcd efgh', 'x', '\x7f', '\r');
  assert.equal(await asked, 'abcd efgh');
  assert.match(echoed, /没有收到输入/);
  assert.match(echoed, /授权码: \*{9}\n/);
});

test('a secret is one short mask on one line; a long key ends with its last characters', async () => {
  const key = `${'k'.repeat(160)}7k2qx`;
  assert.equal(maskSecret(key, { tail: 5 }), '******7k2qx');
  assert.equal(maskSecret(key), '******', 'a password never shows any of itself, nor how long it is');
  assert.equal(maskSecret('short-key', { tail: 5 }), '******', 'too short to be a generated key');
  assert.equal(maskSecret('abc', { tail: 5, typing: true }), '***');
  assert.equal(maskSecret(key, { typing: true }), '*'.repeat(15));

  const { prompter, type, shown } = drawnTerminal();
  type(key, '\r');
  assert.equal(await prompter.secret('API Key', { tail: 5 }), key);
  const lines = stripAnsi(shown());
  assert.match(lines, /API Key › \*{6}7k2qx/, 'the tail shows while the key is still being typed');
  assert.match(lines, /API Key · \*{6}7k2qx\n$/);
  assert.doesNotMatch(lines, /\*{16}|kkk|165/);
});

test('a secret refused by its check is asked again', async () => {
  const { prompter, type, shown } = drawnTerminal();
  const asked = prompter.secret('API Key', { tail: 5, validate: (value) => (/\s/.test(value) ? '不能有空格' : null) });
  type('a b', '\r');
  await new Promise((resolve) => setTimeout(resolve, 10));
  type('ab', '\r');
  assert.equal(await asked, 'ab');
  assert.match(stripAnsi(shown()), /不能有空格/);
});

test('terminal: a yes/no question is typed and then submitted, as text is', async () => {
  const { prompter, type, shown } = drawnTerminal();
  assert.equal(prompter.fancy, true, 'the drawn branch is the one under test');
  // The key shows on screen and only Enter answers; a later y/n replaces the
  // earlier one, so a slip of the finger is not an answer.
  type('y', 'n', '\r');
  assert.equal(await prompter.confirm('开机后自动启动 OpenViking SuperAgent？'), false);
  assert.match(stripAnsi(shown()), /\(Y\/n\) › y\x08 \x08n/, 'the key is echoed and can be replaced');
  assert.match(stripAnsi(shown()), /· 否\n$/, 'the question folds into 否');

  // Backspace clears what is typed, so Enter takes the value in brackets.
  type('n', '\x7f', '\r');
  assert.equal(await prompter.confirm('再来一次？', true), true);
  // Nothing typed at all is the value in brackets too, and either case answers.
  type('\r');
  assert.equal(await prompter.confirm('再来一次？', false), false);
  type('Y', '\r');
  assert.equal(await prompter.confirm('再来一次？', false), true);
  // ← while nothing is typed leaves the question, as in a text field.
  const { prompter: navigable, type: typeAgain } = drawnTerminal();
  navigable.navigable = true;
  const back = navigable.confirm('开始？');
  typeAgain('\x1b[D');
  await assert.rejects(back, { name: 'GoBack' });
});

test('terminal: a confirm that is typed into and then interrupted leaves raw mode', async () => {
  const { prompter, input, type } = drawnTerminal();
  type('y', '\x03');
  await assert.rejects(prompter.confirm('开始？'), PromptAborted);
  assert.equal(input.raw, false);
});
