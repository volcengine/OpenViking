// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { supportsFileModes, urlOpenCommand } from '../../daemon/src/platform/index.mjs';
import { PassThrough } from 'node:stream';
import { inflateSync, crc32 } from 'node:zlib';
import test from 'node:test';
import { qrMatrix, qrPng, terminalQr } from '../src/qr-code.mjs';
import { showPage, showScan } from '../src/qr.mjs';
import { setLanguage } from '../src/i18n.mjs';
import { Prompter } from '../src/prompt.mjs';
import { stripAnsi, width } from '../src/ui.mjs';

const TELEGRAM = 'https://t.me/superagent_test_bot?start=abcdefghijklmnopqrstuvwxyz012345';
const FEISHU = `https://open.feishu.cn/page/cli?addons=${'x'.repeat(1500)}`;

function screen(columns = 100, rows = 40, interactive = false) {
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns, rows, getColorDepth: () => 24 });
  const input = new PassThrough();
  if (interactive) Object.assign(input, { isTTY: true, setRawMode() {} });
  let text = ''; output.on('data', (chunk) => { text += chunk; });
  return { output, input, text: () => text, prompter: new Prompter({ input, output, env: {} }) };
}

// [top, bottom] dark per cell. A glyph only ever draws light modules; with
// colour, a white-background cell is all light, a black one is dark where no
// glyph covers it.
const PAPER = new Set(['48;2;255;255;255', '48;5;231', '107']);
const INK = new Set(['48;2;0;0;0;38;2;255;255;255', '48;5;16;38;5;231', '40;97']);
const GLYPH = { ' ': [true, true], '▀': [false, true], '▄': [true, false], '█': [false, false] };

function cells(line) {
  const result = [];
  let style = null;
  for (const [, sgr, ch] of line.matchAll(/\x1b\[0;([0-9;]+)m|\x1b\[0m|(.)/gu)) {
    if (sgr) style = sgr;
    else if (ch) result.push({ style, ch });
  }
  return result;
}

test('terminal QR preserves every module in half-height cells with four white modules of quiet space', () => {
  for (const url of [TELEGRAM, FEISHU]) {
    const matrix = qrMatrix(url);
    for (const depth of [1, 4, 8, 24]) {
      const lines = terminalQr(matrix, depth);
      assert.equal(lines.length, Math.ceil(matrix.length / 2));
      assert.ok(lines.every((line) => width(line) === matrix.length));
      if (depth >= 4) assert.ok(lines.every((line) => line.startsWith('\x1b[0;') && line.endsWith('\x1b[0m')));
      const decoded = lines.flatMap((line) => {
        const pixels = cells(line).map(({ style, ch }) => {
          if (depth < 4) return GLYPH[ch];
          if (PAPER.has(style)) { assert.equal(ch, ' '); return [false, false]; }
          assert.ok(INK.has(style), style);
          assert.notEqual(ch, '█', 'a cell with a dark module is black, not a white glyph');
          return GLYPH[ch];
        });
        return [pixels.map(([top]) => top), pixels.map(([, bottom]) => bottom)];
      }).slice(0, matrix.length);
      assert.deepEqual(decoded, matrix);
    }
    matrix.forEach((row, y) => row.forEach((pixel, x) => {
      if (x < 4 || y < 4 || x >= matrix.length - 4 || y >= matrix.length - 4) assert.equal(pixel, false);
    }));
  }
});

test('PNG chunks have valid checksums and lossless black/white pixels at an integer scale', () => {
  for (const url of [TELEGRAM, FEISHU]) {
    const matrix = qrMatrix(url), png = qrPng(matrix);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const chunks = {};
    for (let at = 8; at < png.length;) {
      const length = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8);
      assert.equal(crc32(png.subarray(at + 4, at + 8 + length)), png.readUInt32BE(at + 8 + length));
      chunks[type] = png.subarray(at + 8, at + 8 + length); at += length + 12;
    }
    const size = chunks.IHDR.readUInt32BE(0);
    assert.equal(size, chunks.IHDR.readUInt32BE(4));
    assert.equal(size % matrix.length, 0);
    assert.equal(chunks.IHDR[8], 8); assert.equal(chunks.IHDR[9], 0);
    const pixels = inflateSync(chunks.IDAT), scale = size / matrix.length;
    assert.equal(pixels.length, size * (size + 1));
    for (let y = 0; y < size; y += 1) {
      assert.equal(pixels[y * (size + 1)], 0);
      for (let x = 0; x < size; x += 1) assert.equal(pixels[y * (size + 1) + x + 1],
        matrix[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255);
    }
  }
});

test('a code too big for the window says what it needs and where its private image is; resizing redraws it', (t) => {
  const s = screen();
  const scan = showScan(s.prompter, { url: FEISHU, title: '创建飞书', env: { TERM_PROGRAM: 'vscode' } });
  t.after(() => scan.stop());
  if (supportsFileModes) assert.equal(fs.statSync(scan.imagePath).mode & 0o777, 0o600);
  if (supportsFileModes) assert.equal(fs.statSync(path.dirname(scan.imagePath)).mode & 0o777, 0o700);
  assert.match(s.text(), /终端放不下这个二维码（要 \d+×\d+，现在 100×40）[\s\S]*也可以打开图片 \S+scan\.png/);
  assert.doesNotMatch(s.text(), /[▀▄█]/);
  Object.assign(s.output, { columns: 200, rows: 120 }); s.output.emit('resize');
  assert.match(s.text(), /\x1b\[0;48;2;255;255;255m/);
  const first = s.text(); s.output.emit('resize');
  assert.ok(s.text().length > first.length, 'redraw even after a QR was already shown');
  scan.stop();
  assert.equal(fs.existsSync(scan.imagePath), false);
  assert.equal(s.output.listenerCount('resize'), 0);
});

test('a code that fits comes first, its short link under it, and a long status cannot wrap it offscreen', (t) => {
  const s = screen(80, 25, true);
  const scan = showScan(s.prompter, { url: TELEGRAM, title: 'Telegram', label: '等待'.repeat(100),
    env: { TERM_PROGRAM: 'vscode' }, onBack() {} });
  t.after(() => scan.stop());
  const text = s.text();
  const codeAt = text.indexOf('\x1b[0;48;2;255;255;255m');
  assert.ok(codeAt >= 0 && codeAt < text.indexOf(TELEGRAM));
  assert.ok(!text.includes(scan.imagePath), 'the image is a key away, not a path on screen');
  assert.ok(width(text.slice(text.lastIndexOf('\r\x1b[2K'))) < 80);
  assert.match(text.slice(codeAt), /\r\n/);
});

test('a link too long to print waits for l, and the page speaks the run\'s language', async (t) => {
  setLanguage('en');
  t.after(() => setLanguage('zh'));
  const s = screen(200, 120, true);
  const scan = showScan(s.prompter, { url: FEISHU, title: 'Create', where: 'Lark', env: {} });
  t.after(() => scan.stop());
  assert.ok(!s.text().includes(FEISHU));
  assert.match(stripAnsi(s.text()), /Waiting for the scan 0:00 +│ [^\r\n]*\bl show link/);
  s.input.write('l');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(stripAnsi(s.text()), new RegExp(`Can't scan it\\? Open in Lark: ${FEISHU.replace(/[?.]/g, '\\$&')}`));
  const small = screen(100, 40);
  showScan(small.prompter, { url: FEISHU, title: 'Create', env: {} }).stop();
  assert.match(small.text(), /This code needs a \d+×\d+ terminal \(now 100×40\): shrink the font or enlarge the window/);
});

const settled = () => new Promise((resolve) => { setImmediate(resolve); });
const page = (s, options) => showPage(s.prompter, { url: FEISHU, title: '创建飞书机器人', todo: '在页面上点创建', env: {}, ...options });
const press = async (s, key) => { s.input.write(key); await settled(); };

// What the last `draw` left on screen, for a wait whose rows are drawn again
// under whatever is printed above them.
const lastRows = (s) => stripAnsi(s.text()).split(/\r+/).at(-1);
const keyRows = (s) => [...stripAnsi(s.text().slice(s.text().lastIndexOf('\x1b[J') + 1)).matchAll(/^ {2}按 (\S) (.+)$/gm)].map(([, key, does]) => `${key} ${does}`);

test('a page to confirm opens by itself: no code, no link, and a row for each key saying what it does', async (t) => {
  const s = screen(100, 40, true);
  const opened = [];
  const scan = page(s, { open: async (url) => { opened.push(url); return true; }, onBack() {}, stopKey: 'm', stopLabel: '用已有的机器人，填它的 App ID',
    env: { TERM_PROGRAM: 'vscode', PATH: '' } });
  t.after(() => scan.stop());
  await settled();
  assert.deepEqual(opened, [FEISHU]);
  assert.match(stripAnsi(s.text()), /创建飞书机器人[\s\S]*飞书页面已在浏览器里打开。在页面上点创建\n/);
  assert.deepEqual(keyRows(s), ['l 显示链接，页面没出来时用', 'q 显示二维码，用手机飞书扫', 'm 用已有的机器人，填它的 App ID', '← 返回上一步']);
  assert.match(lastRows(s), /^\S* *\S 等你在页面上确认 0:00$/);
  assert.doesNotMatch(stripAnsi(s.text()), /[▀▄█]|open\.feishu\.cn/);

  // With the link on screen, copying it takes the place of showing it.
  await press(s, 'l');
  assert.ok(stripAnsi(s.text()).includes(`\n${FEISHU}\n`), 'the whole address, on a line of its own');
  assert.deepEqual(keyRows(s).slice(0, 2), ['c 复制链接', 'q 显示二维码，用手机飞书扫']);
});

// macOS and Windows can always show the code as an image, so q stays on offer there.
test('a browser that does not open leaves the whole address, to click or to copy', { skip: Boolean(urlOpenCommand({})) }, async (t) => {
  const s = screen(100, 40, true);
  const copied = [];
  const first = page(s, { open: async () => false, copy: async (text) => { copied.push(text); return false; } });
  t.after(() => first.stop());
  await settled();
  assert.match(stripAnsi(s.text()), /这台机器打不开浏览器。点下面的链接，或者复制到你电脑的浏览器里打开：\n/);
  assert.ok(stripAnsi(s.text()).includes(`\n${FEISHU}\n`));
  assert.ok(s.text().includes(`\x1b]8;;${FEISHU}\x07`), 'every row of it is the link');
  assert.match(stripAnsi(s.text()), /› 在页面上点创建\n/);
  assert.doesNotMatch(stripAnsi(s.text()), /⌘|Ctrl/);
  // The code would be a file on this server, so it is not on offer, and a key that is not does nothing.
  assert.deepEqual(keyRows(s), ['c 复制链接']);
  const before = s.text().length;
  await press(s, 'q');
  await press(s, 'l');
  assert.doesNotMatch(stripAnsi(s.text().slice(before)), /二维码|open\.feishu\.cn/);
  await press(s, 'c');
  await press(s, 'c');
  assert.deepEqual(copied, [FEISHU, FEISHU]);
  assert.equal(stripAnsi(s.text()).split('链接已复制。粘贴出来不对的话，直接选中上面的链接复制').length, 2, 'said once');

  // It looked open, and then the opener gave up.
  const late = screen(100, 40, true);
  let failed;
  const second = page(late, { open: async (url, { onFailed }) => { failed = onFailed; return true; } });
  t.after(() => second.stop());
  await settled();
  assert.ok(!stripAnsi(late.text()).includes(FEISHU));
  failed();
  assert.ok(stripAnsi(late.text()).includes(`\n${FEISHU}\n`));
});

test('the code of a page is drawn where it fits, and is an image where one can be shown', async (t) => {
  const roomy = screen(100, 60, true);
  const drawn = page(roomy, { url: TELEGRAM, open: async () => false });
  t.after(() => drawn.stop());
  await settled();
  assert.deepEqual(keyRows(roomy), ['c 复制链接', 'q 显示二维码，用手机飞书扫']);
  await press(roomy, 'q');
  assert.match(roomy.text(), /\x1b\[0;48;2;255;255;255m/);

  // Too big for the window, with a desktop whose opener fails: the file is named.
  const small = screen(100, 40, true);
  const saved = page(small, { open: async () => true, env: { TERM_PROGRAM: 'vscode', PATH: '' } });
  t.after(() => saved.stop());
  await settled();
  await press(small, 'q');
  for (let left = 50; left && !/存成了图片/.test(small.text()); left -= 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
  const [, image] = stripAnsi(small.text()).match(/存成了图片：(\S+scan\.png)/);
  assert.equal(fs.existsSync(image), true);
  saved.stop();
  assert.equal(fs.existsSync(image), false);
});

test('the rows under a page are cleared as they were drawn, also after the window got narrower', async () => {
  const s = screen(100, 40, true);
  const scan = page(s, { open: async () => true, onBack() {}, env: { TERM_PROGRAM: 'vscode', PATH: '' } });
  await settled();
  // l, q, ← and the spinner: the cursor is on the last of four rows.
  let before = s.text().length;
  await press(s, 'l');
  assert.ok(s.text().slice(before).startsWith('\r\x1b[3A\x1b[J'));
  Object.assign(s.output, { columns: 16 });
  before = s.text().length;
  s.output.emit('resize');
  const [, up] = s.text().slice(before).match(/^\r\x1b\[(\d+)A\x1b\[J/);
  assert.ok(Number(up) > 3, 'rows that no longer fit take two or more');
  scan.stop();
  assert.ok(stripAnsi(s.text()).endsWith('\r'));
  assert.equal(s.output.listenerCount('resize'), 0);
});

test('a page that is over says nothing more, and piped output gets the link at once', async () => {
  const s = screen(100, 40, true);
  let answer;
  const scan = page(s, { open: () => new Promise((resolve) => { answer = resolve; }) });
  scan.stop();
  const before = s.text();
  answer(false);
  await settled();
  assert.equal(s.text(), before);

  const piped = screen(100, 40);
  page(piped, { open: () => assert.fail('nothing opens for a script') }).stop();
  assert.match(stripAnsi(piped.text()), /在浏览器里打开这个链接：\n[\s\S]*在页面上点创建\n$/);
  assert.ok(stripAnsi(piped.text()).includes(FEISHU));
});
