import {
  assert,
  card,
  click,
  initHitlI18n,
  input,
  mountHitl,
  settle,
  submit,
  test,
} from './console-hitl-fixture.mjs';
import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  localCompileScheduleToUtc,
} from '@openviking/react/client';

test('custom schedule cards created by host createRequest keep their declared timezone without browser conversion', async () => {
  await initHitlI18n('en');
  const view = await mountHitl([card('compile_schedule', 'Schedule')], {
    hitl: {
      cards: {
        compile_schedule: {
          createRequest: ({ title }) => ({
            kind: 'schedule',
            question: title,
            timezone: 'UTC',
            defaultValue: { mode: 'weekly', weekday: 1, time: '02:15' },
          }),
        },
      },
    },
  });
  try {
    await view.start();
    await settle();
    const label = view.container.querySelector(
      '.ov-viking-bot__schedule-time-controls .ov-form-field__label:last-of-type',
    );
    assert.ok(label);
    assert.match(view.container.textContent, /\(UTC\)/);
    await submit(view);
    await settle();
    const wire = JSON.parse(view.requests[1].text);
    assert.deepEqual(wire.answers[0].value, {
      frequency: 'weekly',
      weekday: 'monday',
      time: '02:15',
      timezone: 'UTC',
    });
    const summary = view.props.messages.find((m) => m.answerSummary);
    assert.match(summary.answerSummary[0].value, /Mon.*02:15 \(UTC\)/);
  } finally {
    await view.unmount();
  }
});

test('custom schedule cards without timezone keep raw weekday and time in history summaries', async () => {
  await initHitlI18n('zh');
  const view = await mountHitl([card('compile_schedule', '定时')], {
    hitl: {
      cards: {
        compile_schedule: {
          createRequest: ({ title }) => ({
            kind: 'schedule',
            question: title,
            defaultValue: { mode: 'weekly', weekday: 7, time: '22:15' },
          }),
        },
      },
    },
  });
  try {
    await view.start();
    await settle();
    await submit(view);
    await settle();
    const wire = JSON.parse(view.requests[1].text);
    assert.deepEqual(wire.answers[0].value, {
      frequency: 'weekly',
      weekday: 'sunday',
      time: '22:15',
    });
    const summary = view.props.messages.find((m) => m.answerSummary);
    assert.deepEqual(summary.answerSummary[0], {
      label: '定时',
      value: '每周日 22:15',
    });
  } finally {
    await view.unmount();
  }
});

test('switching a schedule card without initial_value from disabled to daily displays a visible timezone label', async () => {
  await initHitlI18n('zh');
  const tz = formatUtcOffsetLabel();
  const view = await mountHitl([card('compile_schedule', '定时')]);
  try {
    await view.start();
    await settle();
    assert.equal(
      view.container.querySelector('[data-field="schedule-time"]'),
      null,
    );
    await click(view.container.querySelector('input[type=radio][value=daily]'));
    const labels = [
      ...view.container.querySelectorAll('.ov-form-field__label'),
    ].filter(
      (node) => !node.classList.contains('ov-viking-bot__interaction-sr'),
    );
    assert.ok(
      labels.some((node) => node.textContent?.includes(`(${tz})`)),
      `expected visible time label to include (${tz})`,
    );
    const timeInput = view.container.querySelector(
      '[data-field="schedule-time"] input',
    );
    await input(timeInput, '09:30');
    await submit(view);
    await settle();
    const wire = JSON.parse(view.requests[1].text);
    const expectedUtc = localCompileScheduleToUtc({
      frequency: 'daily',
      hour: 9,
      minute: 30,
    });
    assert.deepEqual(wire.answers[0].value, {
      frequency: 'daily',
      time: formatCompileWallClockTime(expectedUtc.hour, expectedUtc.minute),
      timezone: 'UTC',
    });
  } finally {
    await view.unmount();
  }
});
