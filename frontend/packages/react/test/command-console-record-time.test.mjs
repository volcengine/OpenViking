import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initI18n } from './helpers/internal-i18n.mjs';

const { formatCommandConsoleRecordTime } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/console-record-time.js`
);
const { resolveCommandConsoleLabels } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/console-record-labels.js`
);
const now = new Date(2026, 0, 16, 10, 24).getTime();

test('relative record times respect minute and hour boundaries in both locales', async () => {
  const cases = [
    [0, 'Just now', '刚刚'],
    [59_999, 'Just now', '刚刚'],
    [60_000, '1 minute ago', '1 分钟前'],
    [119_999, '1 minute ago', '1 分钟前'],
    [120_000, '2 minutes ago', '2 分钟前'],
    [3_599_999, '59 minutes ago', '59 分钟前'],
    [3_600_000, '1 hour ago', '1 小时前'],
    [7_200_000, '2 hours ago', '2 小时前'],
    [86_399_999, '23 hours ago', '23 小时前'],
  ];
  for (const [elapsed, en, zh] of cases) {
    const record = { createdAtMs: now - elapsed, createdAt: 'legacy' };
    for (const [language, expected] of [
      ['en', en],
      ['zh', zh],
    ]) {
      await initI18n(language);
      assert.equal(
        formatCommandConsoleRecordTime(
          record,
          resolveCommandConsoleLabels(),
          now,
        ),
        expected,
      );
    }
  }
});

test('records at or beyond 24 hours display the timestamp in local date format', () => {
  const createdAtMs = new Date(2026, 0, 15, 10, 24).getTime();
  for (const elapsed of [86_400_000, 172_800_000]) {
    assert.equal(
      formatCommandConsoleRecordTime(
        { createdAtMs, createdAt: 'legacy' },
        resolveCommandConsoleLabels(),
        createdAtMs + elapsed,
      ),
      '2026-01-15 10:24',
    );
  }
});

test('timestamp zero is valid and future timestamps use the just-now label', async () => {
  await initI18n('en');
  const labels = resolveCommandConsoleLabels();
  assert.equal(
    formatCommandConsoleRecordTime({ createdAtMs: 0 }, labels, 0),
    'Just now',
  );
  assert.equal(
    formatCommandConsoleRecordTime({ createdAtMs: now + 60_000 }, labels, now),
    'Just now',
  );
});

test('invalid or missing timestamps preserve the host display text without parsing it', () => {
  for (const createdAtMs of [
    undefined,
    NaN,
    Infinity,
    -Infinity,
    8.64e15 + 1,
  ]) {
    assert.equal(
      formatCommandConsoleRecordTime(
        { createdAtMs, createdAt: '10:24' },
        resolveCommandConsoleLabels(),
        now,
      ),
      '10:24',
    );
  }
  assert.equal(
    formatCommandConsoleRecordTime({}, resolveCommandConsoleLabels(), now),
    undefined,
  );
});

test('hosts can replace dynamic time copy while keeping other locale defaults', async () => {
  await initI18n('zh');
  const labels = resolveCommandConsoleLabels({
    justNow: 'now',
    formatMinutesAgo: (count) => `${count} min`,
    formatHoursAgo: (count) => `${count} hr`,
  });
  assert.equal(labels.noResult, '暂无返回结果');
  for (const [elapsed, expected] of [
    [0, 'now'],
    [120_000, '2 min'],
    [7_200_000, '2 hr'],
  ])
    assert.equal(
      formatCommandConsoleRecordTime(
        { createdAtMs: now - elapsed },
        labels,
        now,
      ),
      expected,
    );
});
