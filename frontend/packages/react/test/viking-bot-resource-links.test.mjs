import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { linkResourceNodes, resourceHref, withResourceAstPlugin } =
  await load('bot-markdown-links');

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

test('link targets are captured before CJK spacing while regular links stay first', () => {
  const mixedUri = 'viking://resources/wiki/llm-wiki冲突检测.md';
  const externalUri = `https://example.com/?source=${mixedUri}`;
  const ast = paragraph([text(externalUri), text(`请看 ${mixedUri} 。`)]);
  const autolink = {
    config: { priority: -1 },
    modifier: (root) => {
      root.children[0] = { type: 'link', url: externalUri, children: [] };
    },
  };
  const autoSpacing = {
    config: { priority: 1 },
    modifier: (root) => {
      function addSpacing(node) {
        if (node.type === 'text')
          node.value = node.value.replaceAll('wiki冲突', 'wiki 冲突');
        node.children?.forEach(addSpacing);
      }
      addSpacing(root);
    },
  };
  for (const plugin of withResourceAstPlugin([autolink, autoSpacing])) {
    plugin.modifier(ast, { source: '' });
  }
  assert.equal(ast.children[0].url, externalUri);
  assert.equal(resourceHref(ast.children[2].url), mixedUri);
  assert.deepEqual(ast.children[2].children, [
    text(mixedUri.replace('wiki冲突', 'wiki 冲突')),
  ]);
  assert.deepEqual(ast.children[3], text(' 。'));
});
