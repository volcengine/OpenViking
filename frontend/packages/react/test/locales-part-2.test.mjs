import {
  FilePreview,
  ScopeCascade,
  act,
  assert,
  h,
  initI18n,
  mount,
  previewTabs,
  render,
  test,
} from './locales-fixture.mjs';

test('preview tab copy overrides outer labels while remaining fields follow the shared language', async () => {
  await initI18n();
  const html = render(FilePreview, {
    locale: 'zh-CN',
    labels: { fileEmpty: 'Outer empty' },
    tabs: [{ ...previewTabs[0], labels: { fileEmpty: 'Tab empty' } }],
  });
  assert.match(html, /Tab empty/);
  assert.doesNotMatch(html, /Outer empty|This file is empty/);
  const loadingDelay = 200;
  const view = await mount(
    h(FilePreview, {
      locale: 'zh-CN',
      tabs: [{ ...previewTabs[0], loading: true }],
    }),
  );
  try {
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, loadingDelay));
    });
    assert.match(view.container.textContent, /加载中/);
  } finally {
    await view.unmount();
  }
});

test('undefined preview tab copy inherits outer or language defaults, while empty strings remain explicit', async () => {
  for (const [language, fallback] of [
    ['zh', '该文件为空'],
    ['en', 'This file is empty'],
  ]) {
    await initI18n(language);
    const props = {
      tabs: [{ ...previewTabs[0], labels: { fileEmpty: undefined } }],
    };
    assert.ok(render(FilePreview, props).includes(fallback));
    assert.match(
      render(FilePreview, { ...props, labels: { fileEmpty: 'Host empty' } }),
      /Host empty/,
    );
    const empty = render(FilePreview, {
      ...props,
      labels: { fileEmpty: 'Host empty' },
      tabs: [{ ...previewTabs[0], labels: { fileEmpty: '' } }],
    });
    assert.doesNotMatch(empty, /Host empty/);
    assert.ok(!empty.includes(fallback));
  }
});

test('ScopeCascade uses the shared language for default level names', async () => {
  await initI18n();
  const level = {
    getSnapshot: () => ({
      options: [],
      enabled: true,
      loading: false,
      error: null,
      scopeKey: '',
    }),
    subscribe: () => () => {},
  };
  const html = render(ScopeCascade, {
    locale: 'zh-CN',
    controller: { levels: [level, level, level] },
  });
  assert.match(html, /知识库/);
  assert.match(html, /数据空间/);
  assert.match(html, /用户/);
});
