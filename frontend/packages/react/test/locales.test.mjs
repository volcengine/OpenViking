import {
  FileBrowser,
  FileTree,
  OpenVikingProvider,
  act,
  assert,
  cases,
  getI18n,
  h,
  initI18n,
  mount,
  render,
  renderMarkup,
  test,
} from './locales-fixture.mjs';

for (const [Component, props, zh, en] of cases) {
  test(`${typeof Component === 'function' ? Component.name : Component.render.name} follows the shared language`, async () => {
    await initI18n();
    const chinese = render(Component, { ...props, locale: 'en-US' });
    assert.ok(chinese.includes(zh), chinese);
    assert.ok(!chinese.includes(en), chinese);
    await getI18n().changeLanguage('en');
    const english = renderMarkup(
      h(
        OpenVikingProvider,
        { locale: 'zh-CN' },
        h(Component, { ...props, locale: 'zh-CN' }),
      ),
    );
    assert.ok(english.includes(en), english);
  });
}

test('changing the shared language updates copy while preserving host overrides', async () => {
  await initI18n();
  const props = {
    onConnectAgent() {},
    onImportResources() {},
    labels: { actionBar: { connectAgent: 'Host agent' } },
  };
  const view = await mount(
    h(
      OpenVikingProvider,
      {
        fetch: async () =>
          new Response(JSON.stringify({ status: 'ok', result: [] })),
      },
      h(FileBrowser, { ...props, locale: 'zh-CN' }),
    ),
  );
  assert.equal(
    view.container.querySelector('.ov-file-browser-action-bar').textContent,
    'Host agent导入资源',
  );
  await act(() => getI18n().changeLanguage('en'));
  assert.equal(
    view.container.querySelector('.ov-file-browser-action-bar').textContent,
    'Host agentImport resources',
  );
  await view.unmount();
});

test('tree directory descriptions and per-key overrides use the selected language', async () => {
  await initI18n();
  const props = {
    locale: 'zh-CN',
    rows: [
      {
        kind: 'entry',
        id: 'u',
        uri: 'viking://user/alice',
        name: 'alice',
        type: 'directory',
        depth: 0,
      },
    ],
    labels: { retry: 'Host retry', info: { description: { memories: '' } } },
  };
  assert.match(render(FileTree, props), /当前用户的上下文数据/);
  assert.doesNotMatch(
    render(FileTree, props),
    /Context data for the current user/,
  );
  assert.match(
    render(FileTree, {
      ...props,
      labels: { info: { description: { userRoot: 'Host description' } } },
    }),
    /Host description/,
  );
});
