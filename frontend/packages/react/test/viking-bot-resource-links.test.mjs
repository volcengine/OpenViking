import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { linkResourceNodes, resourceHref } = await load('bot-markdown-links');

const uri = 'viking://resources/notes';
// The paragraph node a Markdown parser produces for a line of prose.
const paragraph = (children) => ({ type: 'paragraph', children });
const text = (value) => ({ type: 'text', value });
const code = (value) => ({ type: 'inlineCode', value });

test('a resource URI written as code becomes a link around plain text, not around code', () => {
  const [node] = linkResourceNodes(paragraph([code(uri)])).children;
  assert.equal(node.type, 'link');
  assert.equal(resourceHref(node.url), uri);
  // The code node is replaced: the link reads as an ordinary link, without the code tag styling.
  assert.deepEqual(node.children, [text(uri)]);
});

test('a bare resource URI in prose becomes a link, keeping the surrounding text', () => {
  const nodes = linkResourceNodes(
    paragraph([text(`See ${uri} now.`)]),
  ).children;
  assert.deepEqual(nodes, [
    text('See '),
    { type: 'link', url: nodes[1].url, children: [text(uri)] },
    text(' now.'),
  ]);
  assert.equal(resourceHref(nodes[1].url), uri);
});

test('code that is not a resource URI is left alone', () => {
  assert.deepEqual(
    linkResourceNodes(paragraph([code('npm install')])).children,
    [code('npm install')],
  );
  assert.equal(resourceHref('https://example.com'), undefined);
});
