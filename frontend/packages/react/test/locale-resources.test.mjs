import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { getI18n, initI18n } = await load('ui-i18n');
const { resolveLabels } = await load('browser-labels');
const { resolveConsoleLocale } = await load('console-copy');

test('initialization and late translations apply to component defaults', async () => {
  const namespace = 'openviking-ui';
  const key = 'file_browser_retry';
  await initI18n();
  assert.equal(getI18n().language, 'zh');
  assert.equal(resolveLabels(undefined).retry, '重试');

  await initI18n('zh', { [key]: '再试一次' });
  assert.equal(resolveLabels(undefined).retry, '再试一次');
  assert.equal(resolveLabels(undefined, 'en-US').retry, '再试一次');

  getI18n().addResourceBundle(
    'zh',
    namespace,
    { [key]: '立即重试' },
    true,
    true,
  );
  assert.equal(resolveLabels({ retry: undefined }).retry, '立即重试');
  assert.equal(resolveLabels({ retry: '' }).retry, '');

  await getI18n().changeLanguage('en');
  assert.equal(resolveLabels(undefined, 'zh-CN').retry, 'Retry');
  assert.equal(resolveLabels(undefined).retry, 'Retry');
});

test('file browser formatters use the current language and keep literal user text', async () => {
  await initI18n('en');
  const english = resolveLabels(undefined);
  assert.equal(english.formatCharacterCount(1), '1 character');
  assert.equal(english.formatCharacterCount(1000), '1,000 characters');
  assert.equal(
    english.searchAdvancedLabelWithCount('Filters', '1,000'),
    'Filters (1,000)',
  );
  await initI18n();
  const chinese = resolveLabels(undefined);
  assert.equal(chinese.formatCharacterCount(1000), '1,000 字符数');
  assert.match(chinese.deleteMessage('a & <b>'), /a & <b>/);
});

test('weekly schedules interpolate the weekday in defaults and late translations', async () => {
  await initI18n('zh');
  const weeklySchedule = () => resolveLabels(undefined).workflow.weeklySchedule;
  assert.equal(weeklySchedule()('星期一'), '每周一');

  await getI18n().changeLanguage('en');
  assert.equal(weeklySchedule()('Monday'), 'Every Monday');
  getI18n().addResourceBundle(
    'en',
    'openviking-ui',
    { file_browser_preview_workflow_weekly_schedule: 'Weekly on {weekday}' },
    true,
    true,
  );
  assert.equal(weeklySchedule()('Monday'), 'Weekly on Monday');
});

test('console task notices keep per-kind labels and progress controls', async () => {
  await initI18n();
  const zh = resolveConsoleLocale().taskNotice;
  assert.deepEqual(
    [
      zh.kinds.resource.running,
      zh.kinds.resource.completed,
      zh.kinds.resource.failed,
      zh.kinds.resource.partial,
    ],
    ['数据导入中', '数据导入成功', '数据导入失败', '数据导入部分完成'],
  );
  assert.equal(zh.kinds.skill.running, '技能导入中');
  assert.equal(zh.kinds.compile.running, '知识编译执行中');
  assert.equal(zh.kinds.compile.completed, '知识编译成功');
  assert.equal(zh.kinds.memory.running, '记忆生成中');
  assert.equal(zh.fileProgress, '文件进度');
  assert.equal(zh.hideFileProgress, '收起文件进度');
  await getI18n().changeLanguage('en');
  const en = resolveConsoleLocale().taskNotice;
  assert.equal(en.kinds.resource.running, 'Importing data');
  assert.equal(en.kinds.resource.completed, 'Data import completed');
  assert.equal(en.kinds.compile.completed, 'Knowledge compilation completed');
  assert.equal(en.fileProgress, 'File progress');
});
