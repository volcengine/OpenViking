import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from './helpers/command-console-dom.mjs';

const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);
const { getI18n, initI18n } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
const reportEn = 'I want to create a weekly/daily report and schedule updates';
const reference = {
  name: 'Team',
  uri: 'viking://resources/team',
  type: 'directory',
};

test('English compile shortcuts replace exact legacy drafts after mounting', async () => {
  await initI18n('en');
  const select = async (draft, index, legacyKey) => {
    const changes = [];
    let view;
    function Host() {
      view = useConversation(
        {
          conversation: {
            draft,
            onDraftChange: (value) => changes.push(value),
            references: { rows: [], selected: [reference], onChange() {} },
          },
        },
        () =>
          assert.fail('A controlled draft must update through onDraftChange'),
      );
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(() => root.render(createElement(Host)));
      if (legacyKey) {
        await act(() =>
          getI18n().addResource('en', 'openviking-ui', legacyKey, draft),
        );
      }
      await act(() => view.onQuickInputSelect(view.quickInputs[index]));
      return changes;
    } finally {
      await act(() => root.unmount());
    }
  };
  try {
    for (const [draft, index = 0, legacyKey] of [
      ['基于选中的目录生成日报，并设置定时更新'],
      [
        'Generate a daily report from the selected directory and schedule updates',
      ],
      [
        'Generate a daily report based on the selected directory and set up regular updates',
      ],
      ['Organize the files in the selected directory into a wiki.', 1],
      [
        'Create a wiki from our source folders.',
        1,
        'organize_the_files_in_the_selected_directory_into_a_wiki_',
      ],
      [
        'Schedule our legacy team report.',
        0,
        'generate_a_daily_newspaper_based_on_the_selected_directory_and_set_up_regular_up',
      ],
    ]) {
      assert.deepEqual(await select(draft, index, legacyKey), [
        index === 1 ? reportEn : 'I want to create a Wiki.',
      ]);
    }
    assert.deepEqual(
      await select('基于选中的目录生成日报，并设置定时更新，先只看本周', 0),
      [],
    );
  } finally {
    await initI18n('zh');
  }
});
