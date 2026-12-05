#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Generates the inputs of one A2A round with fresh codes, so a target cannot
// answer from an earlier round's history:
//   node scripts/fixtures.mjs --out <dir> [--target <bot name>] [--round <id>]
// Writes c2b-card.json, c2c-secret.txt, c2d-code.png and expected.json.

import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

const WORDS = ['ZEBRA', 'KIWI', 'MANGO', 'PEAR', 'BASIL', 'CEDAR', 'FALCON', 'GARNET', 'HAZEL', 'JUNIPER', 'LOTUS', 'MAPLE', 'NUTMEG', 'QUARTZ', 'SAFFRON', 'TULIP', 'WALNUT', 'YARROW'];
const CITIES = ['东莞', '天津', '成都', '武汉', '西安'];

// 5x7 glyphs, one 5-bit row per line, top to bottom.
const FONT = {
  A: [4, 10, 17, 17, 31, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30], E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 25, 21, 19, 17, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4], U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 27, 17], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14], 4: [2, 6, 10, 18, 31, 2, 2],
  5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12], '-': [0, 0, 0, 31, 0, 0, 0],
};

const pick = (list) => list[randomInt(list.length)];
// Every code of a round has its own word, so a wrong answer is never half right.
// Digits 2-9 only: no 0/O or 1/I to misread in the image.
const words = [...WORDS];
const code = () => `${words.splice(randomInt(words.length), 1)[0]}-${randomInt(2, 10)}${randomInt(2, 10)}`;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([head, body, tail]);
}

// Black text on white, 8-bit greyscale.
function textPng(text, scale = 14, margin = 40) {
  const width = margin * 2 + text.length * 6 * scale - scale;
  const height = margin * 2 + 7 * scale;
  const rows = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y += 1) rows[y * (width + 1)] = 0;
  [...text].forEach((char, index) => {
    FONT[char].forEach((bits, row) => {
      for (let column = 0; column < 5; column += 1) {
        if (!(bits & (16 >> column))) continue;
        const left = margin + (index * 6 + column) * scale;
        const top = margin + row * scale;
        for (let y = top; y < top + scale; y += 1) rows.fill(0, y * (width + 1) + 1 + left, y * (width + 1) + 1 + left + scale);
      }
    });
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const { values } = parseArgs({ options: { out: { type: 'string' }, target: { type: 'string', default: 'bot' }, round: { type: 'string', default: 'R1' } } });
if (!values.out) {
  process.stderr.write('usage: node scripts/fixtures.mjs --out <dir> [--target <bot name>] [--round <id>]\n');
  process.exit(2);
}

const numbers = [randomInt(2, 10), randomInt(2, 10), randomInt(11, 30)];
const expected = {
  round: values.round,
  target: values.target,
  c2a: { numbers, sum: numbers[0] + numbers[1] + numbers[2] },
  c2b: { field1: code(), field2: code() },
  c2c: { code: code() },
  c2d: { code: code() },
  c9c: { remove: pick(CITIES) },
  c10: { code: code() },
};

fs.mkdirSync(values.out, { recursive: true });
const write = (name, data) => fs.writeFileSync(path.join(values.out, name), data);
// Card 2.0: the one form every sender takes (a Card 1.0 body is refused by
// tools that accept 2.0 only).
write('c2b-card.json', `${JSON.stringify({
  schema: '2.0',
  header: { title: { tag: 'plain_text', content: '[C2b] 卡片输入测试' } },
  body: { elements: [{ tag: 'markdown', content: `**字段一**：${expected.c2b.field1}\n**字段二**：${expected.c2b.field2}` }] },
}, null, 2)}\n`);
write('c2c-secret.txt', `暗号 ${expected.c2c.code}\n`);
write('c2d-code.png', textPng(expected.c2d.code));
write('expected.json', `${JSON.stringify(expected, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(expected)}\n`);
