#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Generates the inputs of one A2A round with fresh code words, so a target
// cannot answer from an earlier round's history:
//   node scripts/fixtures.mjs --out <dir> [--target <bot name>] [--round <id>]
//     [--lang zh|en] [--previous <the previous round's expected.json>]
// Writes c2b-card.json, c2c-secret.txt, c2d-code.png and expected.json.
// --lang sets the language of the card and the file; tags and code words are
// the same in every language. --previous keeps the previous round's words out
// of this one.
//   node scripts/fixtures.mjs --selftest
// Checks the word lists against the rules in cases.md ("Code words") and
// generates rounds to check what comes out. The list checks also run before
// every generation.

import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

// Code words are WORD-NN. The words are neutral nouns of 4 to 8 letters. The
// script checks what it can: the form, no O and no I (0 and 1 in the image), no
// two words with the same first three letters or one or two letters apart.
// That a word is no personal name, brand, or term from a film or a game is
// checked by whoever adds it.
const WORDS = {
  plants: ['CEDAR', 'ALDER', 'LARCH', 'SPRUCE', 'CACTUS', 'AGAVE', 'YUCCA', 'SEDGE', 'JUTE', 'BARLEY', 'WHEAT', 'BALSA', 'NETTLE', 'RHUBARB', 'VETCH', 'HENNA', 'RATTAN', 'CASSAVA', 'WALNUT'],
  spices: ['THYME', 'FENNEL', 'SUMAC', 'NUTMEG'],
  minerals: ['FELDSPAR', 'GYPSUM', 'TALC', 'GALENA', 'SULFUR', 'ALUM'],
  fruits: ['GRAPE', 'GUAVA', 'LYCHEE', 'KUMQUAT', 'PAPAYA', 'CURRANT', 'RAMBUTAN', 'PAWPAW'],
};
const CODE_WORDS = Object.values(WORDS).flat();
// Digits 2-9 only: no 0 and no 1 to misread in the image.
const DIGITS = '23456789';
const CODE = /^[A-Z]{4,8}-\d\d$/;
// The call and the response of C0 and the closing word of C14: short ordinary
// words, one of each per round.
const CALLS = ['lantern', 'kettle', 'window', 'bridge', 'garden', 'ladder'];
const RESPONSES = ['pebble', 'canvas', 'basket', 'meadow', 'ribbon', 'saddle'];
const CLOSINGS = ['curtain', 'harbour', 'shutter', 'doorstep', 'landing', 'bookmark'];

const TEXTS = {
  zh: {
    cardTitle: '[C2b] 卡片输入测试', labels: ['字段一', '字段二'], colon: '：', secret: (code) => `暗号 ${code}`,
    cities: ['东莞', '天津', '成都', '武汉', '西安'],
  },
  en: {
    cardTitle: '[C2b] Card input test', labels: ['Field one', 'Field two'], colon: ': ', secret: (code) => `Code word: ${code}`,
    cities: ['Dongguan', 'Tianjin', 'Chengdu', 'Wuhan', "Xi'an"],
  },
};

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

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// The rules of cases.md that a script can check. Returns what breaks them.
function listProblems() {
  const problems = [];
  for (const word of CODE_WORDS) {
    if (!/^[A-Z]{4,8}$/.test(word)) problems.push(`${word}: not 4 to 8 uppercase letters`);
    if (/[OI]/.test(word)) problems.push(`${word}: has an O or an I`);
    if ([...`${word}-`].some((char) => !FONT[char])) problems.push(`${word}: a letter has no glyph`);
  }
  CODE_WORDS.forEach((a, index) => {
    for (const b of CODE_WORDS.slice(index + 1)) {
      if (a === b) problems.push(`${a}: listed twice`);
      else if (a.slice(0, 3) === b.slice(0, 3)) problems.push(`${a} and ${b}: same first three letters`);
      else if (distance(a, b) <= 2) problems.push(`${a} and ${b}: one or two letters apart`);
    }
  });
  if ([...DIGITS].some((digit) => !FONT[digit]) || /[01]/.test(DIGITS)) problems.push('digits: a 0, a 1, or a digit with no glyph');
  const plain = [...CALLS, ...RESPONSES, ...CLOSINGS];
  for (const word of plain) if (!/^[a-z]{4,8}$/.test(word)) problems.push(`${word}: not 4 to 8 lowercase letters`);
  for (const word of new Set(plain)) {
    if (plain.filter((other) => other === word).length > 1) problems.push(`${word}: listed twice`);
    if (CODE_WORDS.includes(word.toUpperCase())) problems.push(`${word}: also a code word`);
  }
  return problems;
}

// `previous` is the text of the previous round's expected.json, or ''.
function makeRound({ round, target, lang, previous }) {
  const used = new Set(previous.match(/[A-Za-z]{4,8}/g) ?? []);
  const fresh = (list) => list.filter((word) => !used.has(word));
  // Every code of a round has its own word, so a wrong answer is never half right.
  const words = fresh(CODE_WORDS);
  const code = () => `${words.splice(randomInt(words.length), 1)[0]}-${pick(DIGITS)}${pick(DIGITS)}`;
  const numbers = [randomInt(2, 10), randomInt(2, 10), randomInt(11, 30)];
  const expected = {
    round,
    target,
    lang,
    c0: { call: pick(fresh(CALLS)), response: pick(fresh(RESPONSES)) },
    c2a: { numbers, sum: numbers[0] + numbers[1] + numbers[2] },
    c2b: { labels: TEXTS[lang].labels, field1: code(), field2: code() },
    c2c: { code: code() },
    c2d: { code: code() },
    c9c: { remove: pick(TEXTS[lang].cities) },
    c14: { closing: pick(fresh(CLOSINGS)) },
  };
  // The code words in the order the cases present them: C13 and C10 ask for it.
  expected.sequence = [expected.c2b.field1, expected.c2b.field2, expected.c2c.code, expected.c2d.code];
  return expected;
}

function selftest() {
  const problems = listProblems();
  let previous = '';
  for (let run = 0; run < 500 && !problems.length; run += 1) {
    const expected = makeRound({ round: `T${run}`, target: 'bot', lang: run % 2 ? 'en' : 'zh', previous });
    const codes = [expected.c2b.field1, expected.c2b.field2, expected.c2c.code, expected.c2d.code];
    const mine = [...codes.map((code) => code.split('-')[0]), expected.c0.call, expected.c0.response, expected.c14.closing];
    if (codes.some((code) => !CODE.test(code) || /[01]/.test(code))) problems.push(`round ${run}: a code is not WORD-NN with digits 2-9: ${codes}`);
    if (new Set(mine).size !== mine.length) problems.push(`round ${run}: a word is used twice: ${mine}`);
    if (mine.some((word) => previous.includes(`"${word}`))) problems.push(`round ${run}: a word of the previous round is used again: ${mine}`);
    if (expected.sequence.join() !== codes.join()) problems.push(`round ${run}: the sequence is not the codes in case order`);
    previous = JSON.stringify(expected);
  }
  return problems;
}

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

const USAGE = 'usage: node scripts/fixtures.mjs --out <dir> [--target <bot name>] [--round <id>] [--lang zh|en] [--previous <expected.json>]\n       node scripts/fixtures.mjs --selftest\n';
const { values } = parseArgs({ options: {
  out: { type: 'string' }, target: { type: 'string', default: 'bot' }, round: { type: 'string', default: 'R1' },
  lang: { type: 'string', default: 'zh' }, previous: { type: 'string' }, selftest: { type: 'boolean', default: false },
} });
const problems = values.selftest ? selftest() : listProblems();
if (problems.length) {
  process.stderr.write(`the word lists break the code word rules:\n${problems.map((line) => `  ${line}\n`).join('')}`);
  process.exit(1);
}
if (values.selftest) {
  process.stdout.write(`ok: ${CODE_WORDS.length} code words, ${CALLS.length} calls, ${RESPONSES.length} responses, ${CLOSINGS.length} closing words\n`);
  process.exit(0);
}
if (!values.out || !TEXTS[values.lang]) {
  process.stderr.write(USAGE);
  process.exit(2);
}

const texts = TEXTS[values.lang];
const expected = makeRound({
  round: values.round, target: values.target, lang: values.lang,
  previous: values.previous ? fs.readFileSync(values.previous, 'utf8') : '',
});

fs.mkdirSync(values.out, { recursive: true });
const write = (name, data) => fs.writeFileSync(path.join(values.out, name), data);
// Card 2.0: the one form every sender takes (a Card 1.0 body is refused by
// tools that accept 2.0 only).
write('c2b-card.json', `${JSON.stringify({
  schema: '2.0',
  header: { title: { tag: 'plain_text', content: texts.cardTitle } },
  body: { elements: [{ tag: 'markdown', content: `**${texts.labels[0]}**${texts.colon}${expected.c2b.field1}\n**${texts.labels[1]}**${texts.colon}${expected.c2b.field2}` }] },
}, null, 2)}\n`);
write('c2c-secret.txt', `${texts.secret(expected.c2c.code)}\n`);
write('c2d-code.png', textPng(expected.c2d.code));
write('expected.json', `${JSON.stringify(expected, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(expected)}\n`);
