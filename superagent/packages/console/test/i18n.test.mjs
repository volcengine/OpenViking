import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import english from '../console/en.js';
import { resolveLanguage } from '../console/i18n.js';

test('explicit console language wins, then the first supported browser language, then Chinese', () => {
  assert.equal(resolveLanguage('zh', ['en-US']), 'zh');
  assert.equal(resolveLanguage('en', ['zh-Hans']), 'en');
  assert.equal(resolveLanguage('old-value', ['fr', 'en-GB', 'zh']), 'en');
  assert.equal(resolveLanguage(null, ['zh-Hant', 'en']), 'zh');
  assert.equal(resolveLanguage(null, ['ja']), 'zh');
});

test('console messages have English copy with the same interpolation slots', async () => {
  const slots = (message) => [...message.matchAll(/\{\d+\}/g)].map(([slot]) => slot).sort();
  for (const [source, translation] of Object.entries(english)) {
    assert.ok(translation.trim(), source);
    assert.deepEqual(slots(translation), slots(source), source);
  }
  for (const file of ['console.js', 'service.js', 'setup.js']) {
    const source = await readFile(new URL('../console/' + file, import.meta.url), 'utf8');
    for (const [, , message] of source.matchAll(/\bt\((["'])(.*?)\1/g)) {
      assert.ok(Object.hasOwn(english, message), file + ': ' + message);
    }
  }
});
