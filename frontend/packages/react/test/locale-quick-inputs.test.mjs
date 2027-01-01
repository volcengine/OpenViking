import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { act, createElement, useState } from 'react';
import { mount } from './helpers/module-dom.mjs';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { getI18n, initI18n } = await load('ui-i18n');
const { useCompileQuickInputProps } = await load('console-quick-inputs');

test('refreshing preset translations keeps drafts and lets the next preset replace a previous one', async () => {
  let quick;
  let edit;
  function Host() {
    const [draft, setDraft] = useState('');
    edit = setDraft;
    quick = useCompileQuickInputProps({
      enabled: true,
      busy: false,
      managedDraft: draft,
      setDraft,
    });
    return createElement('output', null, draft);
  }
  const choose = (index) =>
    act(() => quick.onQuickInputSelect(quick.quickInputs[index]));
  await initI18n('zh');
  const view = await mount(createElement(Host));
  try {
    const key = 'console_compile_quick_inputs_create_wiki_prompt';
    const previous = '从已选目录生成 Wiki';
    await act(() => {
      getI18n().addResource('zh', 'openviking-ui', key, previous);
    });
    await choose(0);
    assert.equal(view.container.textContent, previous);

    await act(() => getI18n().changeLanguage('en'));
    assert.equal(view.container.textContent, previous);
    await choose(1);
    assert.equal(
      view.container.textContent,
      'I want to create a weekly/daily report and schedule updates',
    );

    await act(() => edit('Custom draft'));
    await choose(0);
    assert.equal(view.container.textContent, 'Custom draft');
  } finally {
    await view.unmount();
    await initI18n();
  }
});
