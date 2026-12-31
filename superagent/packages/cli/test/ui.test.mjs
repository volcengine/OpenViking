// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { BANNER_ROWS, BANNER_WIDTH, COMPACT_BANNER_WIDTH, bannerLines, openingBanner, playBanner } from '../src/banner.mjs';
import { Prompter } from '../src/prompt.mjs';
import { urlOpenCommand, qrLines, showScan } from '../src/qr.mjs';
import { ansi256, box, colorDepth, flushOutput, mix, stripAnsi, width, wrapText } from '../src/ui.mjs';

// A colour terminal of a given size, recording what is written.
function screen({ columns = 100, rows = 40, depth = 24 } = {}) {
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns, rows, getColorDepth: (env = {}) => (env.NO_COLOR ? 1 : depth) });
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  return { output, written: () => written };
}

// Decode the RGB cells actually sent to a terminal, including backgrounds.
function rgbCells(line) {
  const cells = [];
  let fg = null, bg = null;
  for (const match of line.matchAll(/\x1b\[([0-9;]*)m|([^\x1b])/gu)) {
    if (match[1] === undefined) cells.push({ ch: match[2], fg, bg });
    else {
      const params = match[1].split(';').map(Number);
      if (params[0] === 0) { fg = null; bg = null; }
      else if (params[0] === 1 || params[0] === 22) continue;
      else {
        assert.equal(params[1], 2, 'RGB output on a truecolor terminal');
        if (params[0] === 38) fg = params.slice(2);
        else if (params[0] === 48) bg = params.slice(2);
      }
    }
  }
  return cells;
}

test('widths count CJK as two columns and escape codes as none', () => {
  assert.equal(width('abc'), 3);
  assert.equal(width('飞书 · 微信'), 11);
  assert.equal(width('\x1b[38;2;1;2;3m飞\x1b[0m'), 2);
  assert.equal(stripAnsi('\x1b[1mOV\x1b[22m'), 'OV');
});

test('a long line breaks between words, and never inside a command or an address', () => {
  assert.deepEqual(wrapText('其他不受影响。运行 ovsa login lark 可以看', 24), ['其他不受影响。运行 ovsa', 'login lark 可以看']);
  assert.deepEqual(wrapText('读文档、日历、聊天', 9), ['读文档、', '日历、聊', '天'], 'no row starts with punctuation');
  const url = `https://ov.example/${'x'.repeat(30)}`;
  assert.deepEqual(wrapText(`open ${url} first`, 20), ['open', url, 'first']);
  const linked = '点一下 \x1b]8;;https://ov.example\x07打开飞书\x1b]8;;\x07，再继续';
  assert.deepEqual(wrapText(linked, 14).map(width), [13, 10], 'escape codes take no room');
});

test('colours fall back to 256 colours, and nothing without a terminal', () => {
  assert.equal(ansi256([255, 0, 0]), 196);
  assert.equal(ansi256([128, 128, 128]), 244);
  assert.deepEqual(mix([[0, 0, 0], [200, 100, 0]], 0.5), [100, 50, 0]);
  assert.equal(colorDepth(new PassThrough()), 1);
  assert.equal(colorDepth(screen({ depth: 8 }).output, { LC_TERMINAL: 'iTerm2' }), 24, 'iTerm2 over ssh still has truecolor');
});

test('setup exit flushing waits for earlier terminal output to finish', async () => {
  let completed = '';
  const output = new Writable({
    write(chunk, encoding, callback) { setTimeout(() => { completed += chunk.toString(); callback(); }, 15); },
  });
  output.write('final box\n');
  let flushed = false;
  const waiting = flushOutput(output).then(() => { flushed = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(flushed, false, 'the queued box has not reached the terminal yet');
  await waiting;
  assert.equal(completed, 'final box\n');
});

test('a box lines up its borders whatever the text is', () => {
  const { output } = screen();
  const lines = stripAnsi(box(['机器人  小V · Codex', 'IM  飞书'], { output, title: '将添加实例 primary' })).split('\n');
  assert.equal(new Set(lines.map(width)).size, 1, lines.join('\n'));
});

test('the banner is the 85-column shadow-font wordmark, and a 79-column cut of it on 80 columns', () => {
  assert.equal(BANNER_WIDTH, 85);
  assert.equal(COMPACT_BANNER_WIDTH, 79);
  for (const [columns, span] of [[100, BANNER_WIDTH], [80, COMPACT_BANNER_WIDTH]]) {
    const lines = bannerLines({ depth: 24, version: '0.4.0-cdb22789fc75', columns });
    assert.equal(lines.length, BANNER_ROWS);
    assert.ok(lines.every((line) => width(line) <= span), lines.map(stripAnsi).join('\n'));
    assert.equal(width(lines[2]), span, 'SUPERAGENT spans the banner');
    // The header is the name and a rule out to the wordmark's right edge, nothing after it.
    assert.match(stripAnsi(lines[0]), /^OPENVIKING ━+$/);
    assert.equal(width(stripAnsi(lines[0])), span);
    assert.match(stripAnsi(lines.at(-1)), /v0\.4\.0-cdb22789fc75$/);
    assert.match(stripAnsi(lines.at(-1)), /^Lark · WeChat · Slack · Telegram · QQ · DingTalk · Email +v/);
    // Solid cells are coloured spaces, not █, so no font can leave gaps
    // between them; the font's ╗║╝ strokes are the shadow.
    assert.doesNotMatch(lines.join('\n'), /VIKA|[▓▒░▀▄█]/);
    const word = lines.slice(2, 8).flatMap(rgbCells);
    const solid = word.filter((cell) => cell.bg);
    const strokes = word.filter((cell) => cell.ch !== ' ');
    assert.ok(solid.every(({ ch, fg }) => ch === ' ' && !fg));
    assert.deepEqual(solid[0].bg, [255, 106, 213], 'S starts pink');
    assert.ok(solid.some(({ bg }) => bg[2] - bg[0] > 90), 'the sail reaches sky blue');
    assert.ok(solid.every(({ bg }) => Math.max(...bg) > 200), 'letters are bright');
    assert.ok(strokes.length > 0 && strokes.every(({ fg, bg }) => !bg && Math.max(...fg) < 160), 'the shadow is darker');
  }
  // Without colour the letters are █.
  assert.match(bannerLines({ depth: 1 })[2], /^███████╗██╗   ██╗/);
  assert.match(bannerLines({ depth: 1, columns: 80 })[2], /^███████╗██╗  ██╗/);
});

test('openingBanner adapts cleanly across 80-col, 100-col, and 256-colour terminals', async () => {
  for (const [cols, depth, expectedMax, ansiPattern] of [
    [80, 24, 80, /\x1b\[38;2;/],
    [100, 24, 85, /\x1b\[38;2;/],
    [100, 8, 85, /\x1b\[38;5;/],
  ]) {
    const { output, written } = screen({ columns: cols, rows: 30, depth });
    const banner = await openingBanner({ output, input: new PassThrough(), env: {}, version: '1.0.0' });
    assert.equal(banner.top(), null);
    const plain = stripAnsi(written());
    assert.match(plain, /OPENVIKING/);
    assert.doesNotMatch(plain, /DAEMON|SETUP/);
    assert.ok(plain.split('\n').every((line) => width(line) <= expectedMax));
    assert.match(written(), ansiPattern);
    assert.doesNotMatch(plain, /aboard|带上船/);
    assert.match(plain, /v1\.0\.0/);
    assert.doesNotMatch(written(), /VIKA/);
  }
});

test('only openingBanner uses candidate A at 256 colours and solid blocks at 16 colours', async () => {
  async function render(show, depth) {
    const { output, written } = screen({ depth });
    await show({ output, env: {}, version: '1.0.0' });
    return written();
  }
  const backgrounds = (banner, row) => Array.from(banner.split('\n')[3 + row].matchAll(/\x1b\[48;5;(\d+)m/g),
    (match) => Number(match[1]));
  const setup = await render(openingBanner, 8);
  const regular = await render(playBanner, 8);
  assert.equal(stripAnsi(setup), stripAnsi(regular));
  assert.deepEqual(backgrounds(setup, 0).slice(-6), [111, 147, 147, 141, 141, 177]);
  assert.equal(backgrounds(setup, 4).at(-1), 213);
  assert.equal(backgrounds(regular, 0).at(-1), 212);

  assert.equal(await render(openingBanner, 4), `\n${bannerLines({ depth: 1, version: '1.0.0' }).join('\n')}\n\n`);
  assert.equal(stripAnsi(await render(playBanner, 4)), '\n▲ OpenViking SuperAgent  v1.0.0\n\n');
  assert.equal(await render(openingBanner, 24), await render(playBanner, 24));
});

test('narrow, colourless, CI and short terminals get one title line', async () => {
  const expected = () => '▲ OpenViking SuperAgent  v1.0.0';
  for (const [size, env, tag] of [
    [{ columns: 40 }, {}, false],
    [{ columns: 64 }, {}, false],
    [{ columns: 74 }, {}, false],
    [{ columns: 78 }, {}, false],
    [{ columns: 100 }, { NO_COLOR: '1' }, true],
    [{ columns: 100 }, { CI: '1' }, true],
    [{ columns: 100, rows: 6 }, {}, true],
    [{ columns: 100, depth: 1 }, {}, true],
  ]) {
    const { output, written } = screen(size);
    await playBanner({ output, input: new PassThrough(), env, version: '1.0.0' });
    assert.equal(stripAnsi(written()).trim(), expected(tag), JSON.stringify([size, env]));
    assert.ok(stripAnsi(written()).split('\n').every((line) => width(line) <= size.columns));
    if (env.NO_COLOR || size.depth === 1) assert.doesNotMatch(written(), /\x1b\[/);
  }
});

test('on a colour terminal an answered question folds into one line', async () => {
  const { output, written } = screen();
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const prompter = new Prompter({ input, output, env: {} });
  assert.equal(prompter.fancy, true);
  setImmediate(() => input.write('小V\r'));
  assert.equal(await prompter.text('机器人名字', { initial: 'OpenViking SuperAgent' }), '小V');
  setImmediate(() => input.write('\x1b[B\r'));
  assert.equal(await prompter.select('运行时', [{ label: 'Codex', value: 'codex' }, { label: 'Pi', value: 'pi' }]), 'pi');
  const plain = stripAnsi(written());
  assert.match(plain, /✔ 机器人名字 · 小V\n/);
  assert.match(plain, /✔ 运行时 · Pi\n/);
});

test('setup spaces questions and keeps help, hints and notices readable at low colour depths', async () => {
  for (const [depth, setupWizard] of [[4, true], [8, true], [24, true], [4, false], [8, false]]) {
    const { output, written } = screen({ depth });
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
    const prompter = new Prompter({ input, output, env: {}, setupWizard });
    const { s } = prompter;
    const readable = setupWizard && depth < 24;
    prompter.notice('注意', [['名称', '示例']]);
    setImmediate(() => input.write('小V\r'));
    await prompter.text('名字');
    setImmediate(() => input.write('\r'));
    await prompter.select('运行时', [
      { label: 'Codex', value: 'codex' }, { label: 'Pi', value: 'pi', hint: '可选' },
    ], { footer: '更多信息' });
    const log = written();
    assert.ok(log.includes(` ${readable ? s.bold('注意') : s.yellow(s.bold('注意'))}\n`));
    for (const text of ['↑↓ 移动 · 回车确认', '可选', '更多信息']) {
      assert.ok(log.includes(`  ${readable ? text : s.gray(text)}\n`), text);
    }
    assert.ok(stripAnsi(log).includes(`✔ 名字 · 小V\n${setupWizard ? '\n' : ''}◆ 运行时`));
  }
});

test('going back takes the screen back: below a pinned header the questions are drawn again from the record', () => {
  const { output, written } = screen();
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const prompter = new Prompter({ input, output, env: {} });
  prompter.pageTop = () => 18;
  prompter.write('kept\n');
  const mark = prompter.mark();
  prompter.write('gone\n');
  prompter.rewind(mark);
  assert.ok(written().endsWith('\x1b[18;1H\x1b[Jkept\n'));
  assert.deepEqual(prompter.transcript, ['kept\n']);
  // Without a pinned header, the rows written since are cleared in place.
  prompter.pageTop = null;
  const later = prompter.mark();
  prompter.write('one\ntwo\n');
  prompter.rewind(later);
  assert.ok(written().endsWith('\r\x1b[2A\x1b[J'));
});

test('a code too big for the window waits for the window to grow, then draws itself', () => {
  const url = `https://open.feishu.cn/page/cli?addons=${'x'.repeat(1500)}`;
  const qrWidth = width(qrLines(url)[0]);
  assert.ok(qrWidth > 120, `Feishu-sized codes are wide (${qrWidth})`);
  const { output, written } = screen({ columns: 100, rows: 40 });
  const prompter = new Prompter({ input: new PassThrough(), output, env: {} });
  const scan = showScan(prompter, { url, title: '第 1 次扫码', env: {} });
  assert.match(stripAnsi(written()), /终端放不下这个二维码（要 \d+×\d+，现在 100×40）：缩小字体或拉大窗口，它会自动出现；也可以打开图片 \S+scan\.png/);
  assert.doesNotMatch(written(), /[▀▄█]/);
  Object.assign(output, { columns: 200, rows: 120 });
  output.emit('resize');
  assert.match(written(), /[▀▄█]/);
  scan.stop();
  assert.equal(output.listenerCount('resize'), 0);
});

test('a link uses the native desktop or Termux URL opener', () => {
  const native = process.platform === 'android' ? 'termux-open-url'
    : process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : null;
  assert.equal(urlOpenCommand({ DISPLAY: ':0' }), native || (process.platform === 'linux' ? 'xdg-open' : null));
  assert.equal(urlOpenCommand({}), native);
});
