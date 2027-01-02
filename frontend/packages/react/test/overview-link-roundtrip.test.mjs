import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';

const { copyOverviewText } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/overview-links.js`
);
const { openPreviewLink } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/preview-links.js`
);

async function open(markdown, directory) {
  const link = fromMarkdown(markdown).children[0].children[0];
  assert.equal(link.type, 'link');
  const calls = [];
  await openPreviewLink(
    { kind: 'directory', key: directory },
    link.url,
    async (uri, options) => {
      calls.push({ uri, ...options });
      return true;
    },
  );
  assert.equal(calls.length, 1);
  return calls[0];
}

test('copied L1 links open the same resources from a different directory', async () => {
  const docs = 'viking://resources/docs';
  for (const [base, path, expected] of [
    [docs, './x%231.md', 'x#1.md'],
    [docs, './x%25.md', 'x%.md'],
    [docs, './x%3F.md?view=full#part', 'x?.md'],
    [docs, './x%231.md?copy;#intro', 'x#1.md'],
    [docs, './x%25.md#intro', 'x%.md'],
    [docs, './x%2523.md', 'x%23.md'],
    [docs, './x%2525.md', 'x%25.md'],
    [docs, './a%2520b', 'a%20b'],
    [docs, './a%2Fb', 'a%2Fb'],
    [docs, './guide%20%281%29.md', 'guide (1).md'],
    [docs + '/Finance#Q4', './guide.md', 'guide.md'],
    [docs + '/100%20', './guide.md', 'guide.md'],
    [docs, 'viking://resources/docs/x%231.md', 'x%231.md'],
    [
      docs,
      'viking://resources/docs/x%231.md#?ov_path_encoding=percent',
      'x%231.md',
    ],
    [
      docs,
      'viking://resources/docs/x%231.md?q=ov_path_encoding=percent',
      'x%231.md',
    ],
  ]) {
    const markdown = `[guide](${path})`;
    const original = await open(markdown, base);
    assert.equal(original.uri, base + '/' + expected);
    const copy = copyOverviewText(markdown, base);
    assert.ok(copy.startsWith('[guide](viking://resources/'));
    const target = fromMarkdown(copy).children[0].children[0].url;
    if (path.includes('view=full')) assert.match(target, /&view=full#part$/);
    if (path.includes('copy;')) assert.match(target, /&copy;#intro$/);
    assert.deepEqual(await open(copy, 'viking://user/alice'), original, copy);
    assert.equal(copyOverviewText(copy, 'viking://user/alice'), copy);
  }
});

test('copied links keep entity-encoded delimiters before literal ones', () => {
  for (const [input, suffix] of [
    ['guide.md&#63;view=full#part', '?view=full#part'],
    ['guide.md&num;part?x=1', '#part?x=1'],
  ]) {
    const copy = copyOverviewText(
      `[guide](${input})`,
      'viking://resources/docs',
    );
    const target = fromMarkdown(copy).children[0].children[0].url;
    assert.equal(target, 'viking://resources/docs/guide.md' + suffix);
  }
});
