// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import { cutSecrets, findSecrets } from '../local.mjs';
import { SECRET, reference } from './vault.mjs';

const found = (text) => findSecrets(text).map(({ value, rule }) => [value, rule]);

it('finds secrets by OpenViking\'s rules', () => {
  const aws = `AKIA${'Q3EGRZ7XWV5TNP2K'}`;
  assert.deepEqual(found(`a=${SECRET}，b=${aws}`).map(([value]) => value), [SECRET, aws]);
  const pem = (end) => `-----BEGIN RSA PRIVATE KEY-----\n${'MIIabc+/'.repeat(20)}\n-----END ${end}PRIVATE KEY-----`;
  assert.deepEqual(found(pem('RSA ')), [[pem('RSA '), 'pem_private_key']]);
  assert.deepEqual(found(pem('EC ')), []);
});

it('leaves references, parts of longer tokens, examples and repeated characters', () => {
  for (const text of [reference(), `x${SECRET}`, `${SECRET}_x`, `ghp_${'a'.repeat(36)}`, 'AKIAIOSFODNN7EXAMPLE', 'token = next()', '']) assert.deepEqual(found(text), [], text);
  assert.equal(cutSecrets('nothing here'), 'nothing here');
});

it('reads long runs of characters in linear time', () => {
  const start = performance.now();
  for (const unit of ['a1b2c3d4', 'Ab3/', 'ab_cd-', 'eyJ.', ' ']) findSecrets(unit.repeat(200_000 / unit.length));
  assert.ok(performance.now() - start < 5_000);
});

it('uses the same rules as OpenViking', { skip: !fs.existsSync(new URL('../../../../crates/ragfs/src/', import.meta.url)) }, () => {
  for (const name of ['privacy_extractor_rules.json', 'privacy_extractor_rules_betterleaks.json', 'BETTERLEAKS_LICENSE.txt']) {
    const read = (dir) => fs.readFileSync(new URL(`${dir}${name}`, import.meta.url), 'utf8');
    assert.equal(read('../shared/'), read('../../../../crates/ragfs/src/'), `copy crates/ragfs/src/${name} to shared/`);
  }
});
