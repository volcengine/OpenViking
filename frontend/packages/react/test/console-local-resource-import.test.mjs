import { mount, ok } from './helpers/console-dom.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { hover, setDescWidth } from './helpers/quick-command-widths.mjs';

test('local add-resource opens the host upload page without picking a file or submitting an import', async () => {
  await initI18n('en');
  const calls = [];
  let opened = 0;
  const originalInputClick = window.HTMLInputElement.prototype.click;
  window.HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') assert.fail('Opened the native file picker');
  };
  const host = await mount(
    async (url, init) => {
      calls.push([new URL(url).pathname, JSON.parse(init.body)]);
      return ok({});
    },
    {
      commandOptions: {
        onOpenLocalResourceImport: () => {
          opened++;
        },
      },
    },
  );
  try {
    await host.execute('ov add-resource "./notes/a file.md"');
    await host.execute('ov add-resource');
    assert.equal(opened, 2);
    assert.match(host.records.at(-1).textContent, /Choose files or folders/);

    await host.execute(
      'ov add-resource ./notes/a.md --parent viking://resources/notes',
    );
    assert.equal(opened, 2);
    assert.match(
      host.records.at(-1).textContent,
      /Use Local upload to configure the import/,
    );
    assert.deepEqual(calls, []);

    await host.execute('ov add-resource https://example.com/notes.md');
    await host.execute(
      'ov add-resource git@github.com:volcengine/OpenViking.git',
    );
    await host.execute('ov add-resource --temp-file-id file-123 --wait');
    assert.deepEqual(calls, [
      ['/gateway/api/v1/resources', { path: 'https://example.com/notes.md' }],
      [
        '/gateway/api/v1/resources',
        { path: 'git@github.com:volcengine/OpenViking.git' },
      ],
      ['/gateway/api/v1/resources', { temp_file_id: 'file-123', wait: true }],
    ]);
    assert.equal(opened, 2);
  } finally {
    window.HTMLInputElement.prototype.click = originalInputClick;
    await host.dispose();
  }
});

test('the add-resource quick action describes the local upload flow available in the host', async () => {
  setDescWidth(80);
  const props = {
    locale: 'zh-CN',
    commandOptions: { onOpenLocalResourceImport: () => {} },
  };
  const host = await mount(
    async () => assert.fail('Unexpected request'),
    props,
  );
  try {
    const action = () =>
      [
        ...host.container.querySelectorAll('.ov-command-console__empty-action'),
      ].find((item) => item.textContent.includes('add-resource'));
    assert.match(action().textContent, /导入网页链接、仓库或本地文件/);
    const actionTooltip = async () => {
      await act(() => action().focus());
      return hover(action());
    };
    assert.match(
      await actionTooltip(),
      /仅传入本地路径，会打开「本地上传」页面.*选择文件或文件夹/,
    );
    await act(() => getI18n().changeLanguage('en'));
    assert.match(
      action().textContent,
      /Import a web URL, repository, or local file/,
    );
    assert.match(
      await actionTooltip(),
      /Running the command directly or passing only a local path opens the "Local Upload" page, where you can select a file or folder/,
    );
    await host.execute('ov help');
    assert.match(
      host.records.at(-1).textContent,
      /open Local upload for files and folders/,
    );
    await act(() => getI18n().changeLanguage('zh'));
    await host.execute('ov help');
    assert.match(
      host.records.at(-1).textContent,
      /打开「本地上传」选择文件或文件夹/,
    );
  } finally {
    await host.dispose();
    setDescWidth(1000);
  }
});
