import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRslib } from '@rslib/core';
import { createElement } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { CommandConsole } from '@openviking/react/components/command-console';

const output = await mkdtemp(join(tmpdir(), 'ov-command-console-input-'));
const source = new URL('../src/components/command-console/', import.meta.url);
const builder = await createRslib({
  config: {
    performance: { buildCache: false },
    lib: [
      {
        format: 'esm',
        dts: false,
        source: {
          entry: {
            input: fileURLToPath(new URL('command-input.ts', source)),
            completion: fileURLToPath(new URL('command-completion.ts', source)),
          },
        },
      },
    ],
    output: { target: 'node', distPath: { root: output } },
  },
});
await builder.build();
await writeFile(join(output, 'package.json'), '{"type":"module"}');

const { getCommandConsoleCommandQuery, getCommandConsoleInlineCompletion } =
  await import(pathToFileURL(join(output, 'completion.js')));
after(() => rm(output, { recursive: true, force: true }));
const commands = [
  {
    name: 'read',
    inputText: 'host read',
    aliases: ['cat'],
    description: 'Read a resource',
    usage: 'host read <uri> [--offset <n>]',
    params: [{ label: '<uri>', description: 'Resource URI', required: true }],
    options: [{ token: '--offset <n>', description: 'Optional offset' }],
  },
];
const props = {
  records: [],
  value: 'host read ',
  commands,
  onValueChange() {},
};

test('inline completion derives namespace tokens and command suffixes from host inputText', () => {
  for (const [value, suffix, accepted] of [
    ['h', 'ost', 'host'],
    ['host r', 'ead', 'host read '],
    ['  host  r', 'ead', '  host read '],
    ['host ca', 't', 'host read '],
    ['/ca', 't', 'host read '],
  ]) {
    const query = getCommandConsoleCommandQuery(value, commands);
    const hint = getCommandConsoleInlineCompletion(
      value,
      query,
      query.matches[0],
    );
    assert.equal(hint?.suffix, suffix);
    assert.equal(hint?.value, accepted);
  }
  const query = getCommandConsoleCommandQuery('host ', commands);
  assert.equal(query.canOpenPalette, true);
  assert.equal(query.automatic, false);
  assert.equal(
    getCommandConsoleInlineCompletion('host ', query, query.matches[0]),
    undefined,
  );
  assert.equal(
    getCommandConsoleInlineCompletion('host ', query, query.matches[0], true)
      ?.value,
    'host read ',
  );
});

test('completion stops at arguments and does not guess conflicting namespace prefixes', () => {
  for (const value of [
    '',
    'host read ',
    'host read resource',
    'host r\n',
    'unknown',
  ]) {
    const query = getCommandConsoleCommandQuery(value, commands);
    assert.equal(
      getCommandConsoleInlineCompletion(value, query, query.matches[0]),
      undefined,
    );
  }
  assert.equal(getCommandConsoleCommandQuery('/', []).automatic, false);
  const other = { ...commands[0], inputText: 'help read' };
  const ambiguous = getCommandConsoleCommandQuery('h', [...commands, other]);
  assert.equal(ambiguous.prefixTarget, undefined);
  assert.equal(ambiguous.canOpenPalette, true);
});

test('ghost text is visual only; ordinary CLI typing keeps the palette closed', () => {
  for (const [value, suffix] of [
    ['h', 'ost'],
    ['host r', 'ead'],
  ]) {
    const html = renderMarkup(
      createElement(CommandConsole, { ...props, value }),
    );
    assert.ok(
      html.includes(`ov-command-console__input-completion">${suffix}</span>`),
    );
    assert.ok(!html.includes('role="listbox"'));
    assert.ok(html.includes(`>${value}</textarea>`));
    assert.ok(!html.includes('class="ov-command-console__input-arguments"'));
  }
});
