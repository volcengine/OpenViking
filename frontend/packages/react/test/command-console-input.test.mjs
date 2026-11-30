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
const {
  formatCommandConsoleCommandInput,
  matchCommandConsoleCommandInput,
  getCommandConsoleArgumentHints,
} = await import(pathToFileURL(join(output, 'input.js')));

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

const commandText =
  '<span class="ov-command-console__command-prefix">host </span><span class="ov-command-console__command-name">read</span>';

test('host input prefixes and aliases preserve arguments, whitespace and unknown text', () => {
  assert.equal(
    formatCommandConsoleCommandInput('  /cat "viking://demo/a b"\n', commands),
    '  host read "viking://demo/a b"\n',
  );
  assert.equal(
    formatCommandConsoleCommandInput('/unknown --raw', commands),
    '/unknown --raw',
  );
  assert.equal(
    matchCommandConsoleCommandInput('host read viking://demo', commands)?.rest,
    ' viking://demo',
  );
  assert.equal(
    matchCommandConsoleCommandInput('host reader', commands),
    undefined,
  );
  const longer = {
    ...commands[0],
    name: 'read all',
    inputText: 'host read all',
  };
  assert.equal(
    matchCommandConsoleCommandInput('host read all demo', [commands[0], longer])
      ?.command.name,
    'read all',
  );
});

test('confirmed commands use inline hints without opening the full parameter panel', () => {
  const html = renderMarkup(createElement(CommandConsole, props));
  assert.ok(html.includes(commandText));
  assert.ok(html.includes('ov-command-console__input-arguments'));
  assert.ok(html.includes('&lt;uri&gt;'));
  assert.ok(!html.includes('class="ov-command-console__hint"'));
  assert.ok(!html.includes('role="listbox"'));
  assert.match(
    html,
    /<textarea(?:[^>"']|"[^"]*"|'[^']*')*>host read <\/textarea>/,
  );
});

test('inline placeholders disappear once real arguments are typed and never enter the value', () => {
  const html = renderMarkup(
    createElement(CommandConsole, {
      ...props,
      value: 'host read viking://demo',
    }),
  );
  assert.ok(!html.includes('class="ov-command-console__input-arguments"'));
  assert.ok(!html.includes('class="ov-command-console__hint"'));
  assert.ok(html.includes(commandText));
  assert.match(
    html,
    /<textarea(?:[^>"']|"[^"]*"|'[^']*')*>host read viking:\/\/demo<\/textarea>/,
  );
});

test('slash discovery opens an unselected list without unsolicited details', () => {
  const html = renderMarkup(
    createElement(CommandConsole, { ...props, value: '/' }),
  );
  assert.ok(html.includes('role="listbox"'));
  assert.ok(!html.includes('class="ov-command-console__hint"'));
  assert.ok(!html.includes('aria-selected="true"'));
  assert.ok(!html.includes('aria-activedescendant'));
});

test('commands without positional arguments hint only explicitly required flags', () => {
  const command = {
    ...commands[0],
    params: [],
    options: [
      { token: '--target <uri>', description: 'Target', required: true },
      { token: '--verbose', description: 'Optional output' },
    ],
  };
  assert.deepEqual(getCommandConsoleArgumentHints(command), [
    { label: '--target <uri>', description: 'Target' },
  ]);
});
