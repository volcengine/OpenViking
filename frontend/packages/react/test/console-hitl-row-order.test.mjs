import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  customizeHitl,
  initHitlI18n,
  mountHitl,
  settle,
} from './helpers/console-hitl.mjs';

const target = 'viking://resources/notes_wiki';
const skill = 'viking://agent/skills/llm-wiki';

const fetch = () =>
  recordingFetch(({ uri }) => ok({ uri, isDir: true, access: 'write' }));

const mount = async (cards, language = 'en') => {
  await initHitlI18n(language);
  const view = await mountHitl(cards, { fetch: fetch() });
  await view.start();
  return view;
};

const rowLabels = (view) =>
  [...view.container.querySelectorAll('dl > div > dt')].map(
    (node) => node.textContent,
  );

for (const [language, expected] of [
  [
    'en',
    [
      'Task name',
      'Source directories',
      'Output directory',
      'Compile skill',
      'Additional instructions',
      'Update frequency and time',
    ],
  ],
  [
    'zh',
    [
      '任务名称',
      '数据源目录',
      '输出目录',
      '编译技能',
      '补充要求',
      '更新的频次和时间',
    ],
  ],
]) {
  test(`${language} confirmation uses concise labels in the spec order`, async () => {
    const view = await mount(
      [
        card('compile_schedule', 'Schedule', {
          initial_value: { frequency: 'disabled' },
        }),
        card('compile_instruction', 'Instructions', { current_value: 'keep' }),
        card('compile_skill', 'Skill', {
          candidates: [{ uri: skill, label: 'Wiki' }],
        }),
        card('compile_target', 'Target', { suggested_value: target }),
        card('compile_source', 'Source', {
          suggested_values: ['viking://resources/source'],
        }),
        card('compile_name', 'Name', { suggested_value: 'notes' }),
      ],
      language,
    );
    try {
      await settle();
      assert.deepEqual(rowLabels(view), expected);
    } finally {
      await view.unmount();
    }
  });
}

test('the questions keep the tool order except the requirement and schedule pair', async () => {
  const view = await mount([
    card('compile_schedule', 'Schedule', {
      initial_value: { frequency: 'disabled' },
    }),
    card('compile_instruction', 'Instructions', { current_value: 'keep' }),
    card('compile_name', 'Name', { suggested_value: 'notes' }),
  ]);
  try {
    await settle();
    await customizeHitl(view);
    // The requirement is asked before the schedule even though the tool listed it second.
    assert.match(view.container.textContent, /Confirm task name/);
    assert.doesNotMatch(view.container.textContent, /Instructions/);
  } finally {
    await view.unmount();
  }
});
