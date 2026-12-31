import assert from 'node:assert/strict';
import { test } from 'node:test';
import { click } from './helpers/command-console-dom.mjs';
import { mount, ok } from './helpers/console-dom.mjs';

test('L1 links display and open absolute URIs based on their own result', async () => {
  const opened = [];
  const stats = [];
  const content = [
    '- [./api](./api)',
    '- [index](./index.md?view=full#intro)',
    '- [guide](./中文%20%231.md "title")',
    '`[inline](./ignored)`',
    '~~~md\n[code](./ignored)\n~~~',
    '[fragment](#here) [external](//example.org)',
  ].join('\n');
  const host = await mount(
    async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/fs/stat')) {
        const path = searchParams.get('uri');
        stats.push(path);
        if (path.endsWith('/unknown')) return new Response('', { status: 403 });
        return ok(path.endsWith('/file') ? { is_dir: false } : { isDir: true });
      }
      return ok(content);
    },
    { onOpenUri: (target) => opened.push(target) },
  );
  const body = () =>
    host.records.at(-1).querySelector('.ov-command-console__preview-content');
  try {
    await host.execute('ov overview viking://resources/docs.v1');
    const first = body();
    assert.equal(
      first.textContent,
      content
        .replace('(./api)', '(viking://resources/docs.v1/api)')
        .replace('./index.md', 'viking://resources/docs.v1/index.md')
        .replace('./中文%20%231.md', 'viking://resources/docs.v1/中文 #1.md'),
    );
    const links = first.querySelectorAll('a');
    assert.equal(links.length, 3);
    assert.equal(
      links[1].getAttribute('href'),
      'viking://resources/docs.v1/index.md',
    );
    for (const link of [links[0], links[2]])
      assert.equal(link.textContent, link.getAttribute('href'));
    await host.execute('ov overview viking://resources/other/file');
    assert.equal(
      body().querySelector('a').textContent,
      'viking://resources/other/api',
    );
    await click(body().querySelector('a'));
    await click(links[2]);
    await host.execute('ov read viking://resources/team/.overview.md');
    assert.equal(
      body().querySelector('a').textContent,
      'viking://resources/team/api',
    );
    await click(body().querySelector('a'));
    assert.deepEqual(opened, [
      'viking://resources/other/api',
      'viking://resources/docs.v1/中文 #1.md',
      'viking://resources/team/api',
    ]);
    for (const cmd of [
      'abstract viking://resources/docs',
      'read viking://resources/note.md',
      'overview viking://resources/unknown',
    ]) {
      await host.execute('ov ' + cmd);
      assert.equal(body().textContent, content);
      assert.equal(body().querySelector('a'), null);
    }
    assert.deepEqual(stats, [
      'viking://resources/docs.v1',
      'viking://resources/other/file',
      'viking://resources/unknown',
    ]);
  } finally {
    await host.dispose();
  }
});

test('L1 absolute Markdown links stop before punctuation and work without a base lookup', async () => {
  const opened = [];
  const stats = [];
  const root = 'viking://resources/docs';
  const old = [
    '- [api](viking://resources/docs/api)：接口说明。',
    '- [guide](viking://resources/docs/guide(1).md): English summary.',
    '- [中文](viking://resources/docs/中文%20文档.md?view=full#intro "title")',
    '- [encoded](viking://resources/a%20b/x%23%25%2F.md)',
    '- [copied](viking://resources/docs/x%231.md?ov_path_encoding=percent)',
    '- [root](viking://)',
    'viking://resources/plain.md',
  ].join('\n');
  const targets = [
    root + '/api',
    root + '/guide(1).md',
    root + '/中文 文档.md',
    'viking://resources/a b/x%23%25%2F.md',
    root + '/x#1.md',
    'viking://',
    'viking://resources/plain.md',
  ];
  const host = await mount(
    async (input) => {
      const { pathname, searchParams } = new URL(input);
      const path = searchParams.get('uri');
      if (pathname.endsWith('/fs/stat')) {
        stats.push(path);
        return path.endsWith('/unknown')
          ? new Response('', { status: 403 })
          : ok({ isDir: true });
      }
      return ok(path === root ? old : '[new](./api)\n' + old);
    },
    { onOpenUri: (uri) => opened.push(uri) },
  );
  try {
    for (const [command, relative] of [
      ['overview ' + root, undefined],
      ['overview viking://resources/mixed', 'viking://resources/mixed/api'],
      ['read ' + root + '/.overview.md', root + '/api'],
      ['overview viking://resources/unknown', undefined],
    ]) {
      await host.execute('ov ' + command);
      const body = host.records
        .at(-1)
        .querySelector('.ov-command-console__preview-content');
      const links = [...body.querySelectorAll('a')];
      const expected = relative ? [relative, ...targets] : targets;
      assert.deepEqual(
        links.map((link) => link.getAttribute('href')),
        expected,
      );
      const prefix =
        command === 'overview ' + root
          ? ''
          : '[new](' + (relative ?? './api') + ')\n';
      assert.equal(
        body.textContent,
        prefix +
          old
            .replace('中文%20文档', '中文 文档')
            .replace('a%20b', 'a b')
            .replace('x%231.md', 'x#1.md'),
      );
      assert.deepEqual(
        links.map((link) => link.textContent),
        expected.map((uri) =>
          uri.endsWith('文档.md')
            ? uri + '?view=full#intro'
            : uri.endsWith('x#1.md')
              ? uri + '?ov_path_encoding=percent'
              : uri,
        ),
      );
      for (const link of links) await click(link);
      assert.deepEqual(opened.splice(0), expected);
    }
    assert.deepEqual(stats, [
      'viking://resources/mixed',
      'viking://resources/unknown',
    ]);
  } finally {
    await host.dispose();
  }
});

test('overview links retain native hrefs without an onOpenUri callback', async () => {
  const host = await mount(async (input) =>
    ok(
      !input.includes('/fs/stat')
        ? '[new](./guide.md) [old](viking://resources/api): Reference'
        : { isDir: true },
    ),
  );
  try {
    await host.execute('ov overview viking://resources/demo');
    const body = host.records
      .at(-1)
      .querySelector('.ov-command-console__preview-content');
    assert.deepEqual(
      [...body.querySelectorAll('a')].map((a) => a.getAttribute('href')),
      ['viking://resources/demo/guide.md', 'viking://resources/api'],
    );
  } finally {
    await host.dispose();
  }
});
