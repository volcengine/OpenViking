// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createLogger, redactSensitive } from '../src/logger.mjs';

function captured(t, write) {
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try { write(); } finally { process.stdout.write = original; }
  return lines.map((line) => JSON.parse(line));
}

it('redacts secrets by value in the message and in every field, top-level included', (t) => {
  const [record] = captured(t, () => createLogger('info', { appSecret: 'base-secret-value' }).info(
    'calling with sk-abcdefghijklmnop1234 and ovgm_abcdefghijklmnop',
    { apiKey: 'plain-value', token: 'x', note: 'key oc_sk_abcdefghijklmnop here', nested: { secret: 'y', ok: 'fine' } },
  ));
  const text = JSON.stringify(record);
  for (const leaked of ['sk-abcdefghijklmnop1234', 'ovgm_abcdefghijklmnop', 'plain-value', 'oc_sk_abcdefghijklmnop', 'base-secret-value']) {
    assert.ok(!text.includes(leaked), `${leaked} leaked`);
  }
  assert.equal(record.apiKey, '[REDACTED]');
  assert.equal(record.appSecret, '[REDACTED]');
  assert.equal(record.nested.ok, 'fine');
  assert.match(record.message, /^calling with \[REDACTED\] and \[REDACTED\]$/);
});

it('leaves ordinary Lark ids and text alone', (t) => {
  const [record] = captured(t, () => createLogger('info').info('event_delivered', { chatRef: 'oc_abcdef1234567890', seq: 3 }));
  assert.equal(record.chatRef, 'oc_abcdef1234567890');
  assert.equal(record.seq, 3);
});

it('redacts cloud keys, tokens and complete cookies without losing nearby evidence', () => {
  const raw = [
    'AKLT' + 'aB10'.repeat(6) + ' SecretAccessKey="private value" 令牌：example，密钥=example。',
    'Cookie: session="first"; csrf=second',
    'https://example.org/a?access_token=example&topic=42',
    'GITHUB_TOKEN=example github_pat_' + 'x'.repeat(25) + ' xoxb-' + '1'.repeat(18),
    'ep-20260101-test inputTokens=123 @Alice',
  ].join('\n');
  const expected = [
    '[REDACTED] SecretAccessKey="[REDACTED]" 令牌：[REDACTED]，密钥=[REDACTED]。',
    'Cookie: [REDACTED]',
    'https://example.org/a?access_token=[REDACTED]&topic=42',
    'GITHUB_TOKEN=[REDACTED] [REDACTED] [REDACTED]',
    'ep-20260101-test inputTokens=123 @Alice',
  ].join('\n');
  assert.equal(redactSensitive(raw), expected);
  assert.equal(redactSensitive(expected), expected);
  assert.equal(redactSensitive('curl -H "Cookie: sid=a; b=c" https://example.org/'),
    'curl -H "Cookie: [REDACTED]" https://example.org/');
  assert.equal(redactSensitive('Cookie: "sid=a; b=c"'), 'Cookie: "[REDACTED]"');
  assert.equal(redactSensitive('Bearer\nsample-token\n令牌：\nexample'), 'Bearer\n[REDACTED]\n令牌：\n[REDACTED]');
  assert.equal(redactSensitive('secret={"value":"sample"} done'), 'secret=[REDACTED] done');
  assert.equal(redactSensitive('dbPassword=a GITHUB_TOKEN_VALUE=b clientSecret=c'),
    'dbPassword=[REDACTED] GITHUB_TOKEN_VALUE=[REDACTED] clientSecret=[REDACTED]');
  assert.equal(redactSensitive('AKIA'+'0'.repeat(16)+' eyJabcdefgh.eyJabcdefgh.abcdefgh'),
    '[REDACTED] [REDACTED]');
});

it('masks structured credentials without changing token usage or reformatting clean input', () => {
  const clean = '{ "inputTokens": 12, "usage": {"total_tokens": 42}, "tokens": 3 }';
  assert.equal(redactSensitive(clean), clean);
  const payload = { ...JSON.parse(clean), config: { 密钥:'sample', SecretAccessKey:'sample' } };
  assert.deepEqual(JSON.parse(redactSensitive(JSON.stringify(payload))), {
    ...JSON.parse(clean), config: { 密钥:'[REDACTED]', SecretAccessKey:'[REDACTED]' },
  });
});

it('retains nested tool arguments and exact numeric IDs when replacing a password', () => {
  const args = JSON.stringify({ command: 'run --password "a b" --next', covers: ['evt-1'] });
  const safe = JSON.stringify({ command: 'run --password "[REDACTED]" --next', covers: ['evt-1'] });
  const wrap = args => '{"id":1234567890123456789,"arguments":' + JSON.stringify(args) + '}';
  assert.equal(redactSensitive(wrap(args)), wrap(safe));
  assert.equal(redactSensitive('tool: ' + args), 'tool: ' + safe);
});

it('masks multiline private keys, including a clipped final block', () => {
  for (const type of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']) {
    const block = '-----BEGIN '+type+'-----\nfirst line\nsecond line\n-----END '+type+'-----';
    assert.equal(redactSensitive('before\n'+block+'\nafter'), 'before\n[REDACTED]\nafter');
    assert.equal(redactSensitive(block.slice(0, block.indexOf('-----END'))), '[REDACTED]');
  }
});
