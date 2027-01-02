import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import english from '../console/en.js';
import { browserStorage } from '../console/storage.js';
import { routerFeedback } from '../console/router-feedback.js';
import { language, localized, resolveLanguage, setLanguage, t } from '../console/i18n.js';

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
  for (const file of ['console.js', 'channel-card.js', 'settings-channels.js', 'worker-profiles.js', 'governance.js', 'activity-card.js', 'activity-inspector.js', 'task-history-drawer.js', 'session-transcript.js', 'session-feed.js', 'quality.js', 'quality-dates.js', 'quality-history.js', 'quality-context.js', 'quality-history-timeline.js', 'quality-settings.js', 'service.js', 'setup.js', 'channel-form.js', 'channel-add.js', 'instance-new.js', 'router-feedback.js', 'router-review.js', 'review-cases.js', 'router-input.js', 'trace-debug.js']) {
    const source = await readFile(new URL('../console/' + file, import.meta.url), 'utf8');
    for (const [, , message] of source.matchAll(/\bt\((["'])(.*?)\1/g)) {
      assert.ok(Object.hasOwn(english, message), file + ': ' + message);
    }
  }
});

test('denied access to browser storage still supports tab-local reads, writes and sign-out', () => {
  const storage = browserStorage(() => { throw new DOMException('Disabled', 'SecurityError'); });
  assert.equal(storage.getItem('key'), null);
  storage.setItem('key', 'example');
  assert.equal(storage.getItem('key'), 'example');
  storage.removeItem('key');
  assert.equal(storage.getItem('key'), null);
});

test('language changes refresh existing labels and format Router feedback without server prose', () => {
  const initial = language;
  try {
    const labels = localized(() => [t("概览")]);
    setLanguage('zh');
    assert.equal(labels[0], '概览');
    setLanguage('en');
    assert.equal(labels[0], 'Overview');
    for (const [command, value] of [['runtime', 'codex'], ['model', 'example'], ['effort', 'high']]) {
      const feedback = routerFeedback(command, value, {
        ok: true, code: 'applied', message: '仅供旧版客户端使用', settings: { [command]: value },
      });
      assert.ok(feedback.includes(value));
      assert.doesNotMatch(feedback, /\p{Script=Han}/u);
    }
    assert.match(routerFeedback('model', 'example', { ok: false, code: 'stale' }), /latest settings/);
    assert.doesNotMatch(routerFeedback('model', 'example', { ok: false, code: 'stale' }), /drawer|panel/i);
    assert.match(routerFeedback('model', 'example', { ok: false, code: 'model_unknown' }), /catalog/);
    assert.match(routerFeedback('model', 'example', { ok: false, message: '未能应用' }), /Could not apply/);
    assert.equal(routerFeedback('runtime', 'agy', { ok: false, code: 'apply_failed', details: { reason: 'agy: command not found' } }),
      'Could not apply the setting: agy: command not found');
  } finally {
    setLanguage(initial);
  }
});

test('group behavior describes verified final parts without exposing a second reply preference', async () => {
  const ui = await readFile(new URL('../console/governance.js', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, /preferReactionAck|轻量确认优先用表情回复/);
  assert.equal(Object.hasOwn(english, '轻量确认优先用表情回复'), false);
  const description = Object.keys(english).find(key => key.includes('群内只发最终结果'));
  assert.ok(description && ui.includes(description) && description.includes('已核验'));
  assert.match(english[description], /verified parts/);
});
