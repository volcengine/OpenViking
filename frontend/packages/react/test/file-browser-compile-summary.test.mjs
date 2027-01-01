import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { waitForPopup } from './helpers/popup-dom.mjs';
import {
  act,
  button,
  click,
  fixture,
  mount,
  ok,
  openAction,
  target,
  tree,
  workflow,
} from './helpers/preview-native-dom.mjs';
import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  resolveCompileScheduleWeekday,
  utcCompileScheduleToLocal,
} from '@openviking/react/client';

beforeEach(() => initI18n('en'));

const enWeekdays = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];
const zhWeekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

for (const [rule, labelName] of [
  [{ frequency: 'weekly', weekday: 1 }, 'Every Monday'],
  [{ frequency: 'weekly', weekday: 4 }, 'Every Thursday'],
  [{ frequency: 'weekly', weekday: 7 }, 'Every Sunday'],
  [{ frequency: 'weekly' }, 'Every Monday (default)'],
  [{ frequency: 'daily' }, 'Daily'],
  [null, 'Do not update'],
]) {
  test(`compile summary: ${labelName}`, async () => {
    const fetch = fixture(
      target,
      true,
      (call) =>
        call.path.endsWith('/compile/config')
          ? ok({
              to: target,
              from: ['viking://resources/source'],
              skill: 'viking://user/alice/skills/compile',
              instruction: null,
              auto_update: Boolean(rule),
              update_schedule: rule ? { ...rule, hour: 2, minute: 33 } : null,
            })
          : undefined,
      [{ to: target }],
    );
    const view = await mount(tree(fetch, target));
    const summary = (label) =>
      workflow().querySelector(`[aria-label="${label}"]`).textContent;
    const local = rule
      ? utcCompileScheduleToLocal({
          frequency: rule.frequency,
          hour: 2,
          minute: 33,
          weekday:
            rule.frequency === 'weekly'
              ? resolveCompileScheduleWeekday(rule.weekday)
              : undefined,
        })
      : null;
    const time = local
      ? ` ${formatCompileWallClockTime(local.hour, local.minute)} (${formatUtcOffsetLabel()})`
      : '';
    const english = !rule
      ? 'Do not update'
      : rule.frequency === 'daily'
        ? 'Daily'
        : `Every ${enWeekdays[(local.weekday ?? 1) - 1]}`;
    const chinese = !rule
      ? '不更新'
      : rule.frequency === 'daily'
        ? '每日'
        : `每${zhWeekdays[(local.weekday ?? 1) - 1]}`;
    try {
      await openAction('Compile configuration');
      assert.equal(summary('Update schedule'), `${english}${time}`);
      const calls = fetch.calls.length;
      await act(() => getI18n().changeLanguage('zh'));
      await view.render(tree(fetch, target, { locale: 'zh-CN' }));
      assert.equal(summary('更新时间'), `${chinese}${time}`);
      assert.equal(fetch.calls.length, calls);
      if (rule?.frequency === 'weekly') {
        await act(() =>
          initI18n('zh', {
            file_browser_preview_workflow_weekly_schedule: 'Host {weekday}',
          }),
        );
        assert.equal(summary('更新时间'), 'Host ' + chinese.slice(1) + time);
        await act(() => initI18n('zh'));
        assert.equal(summary('更新时间'), `${chinese}${time}`);
        assert.equal(fetch.calls.length, calls);
      }
      await click(workflow().querySelector('[aria-label="关闭"]'));
      await waitForPopup(() => !workflow(), 'Compile configuration closes');
    } finally {
      await view.unmount();
    }
  });
}

test('editing supplementary instructions preserves the saved compile settings', async () => {
  const config = {
    compile_name: 'test-wiki',
    to: target,
    from: ['viking://resources/source'],
    skill: 'viking://user/alice/skills/compile',
    instruction: 'Keep citations.',
    auto_update: false,
    update_schedule: null,
    args: { custom: true },
  };
  const fetch = fixture(
    target,
    true,
    (call) =>
      call.path.endsWith('/compile/config')
        ? ok(config)
        : call.path.endsWith('/compile/config/update')
          ? ok(call.body)
          : undefined,
    [config],
  );
  const view = await mount(tree(fetch, target));
  try {
    await openAction('Compile configuration');
    const trigger = () =>
      workflow().querySelector('[aria-label="Instructions"]');
    assert.equal(trigger().textContent, config.instruction);
    await click(trigger());
    const dialog = document.querySelector('.ov-compile-config[role="dialog"]');
    const field = dialog.querySelector('textarea');
    assert.equal(field.value, config.instruction);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      ).set.call(field, 'Keep headings.');
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click(button('Save', dialog));
    const update = fetch.calls.find(({ path }) =>
      path.endsWith('/compile/config/update'),
    );
    assert.deepEqual(update.body, { ...config, instruction: 'Keep headings.' });
    assert.equal(trigger().textContent, 'Keep headings.');
  } finally {
    await view.unmount();
  }
});
