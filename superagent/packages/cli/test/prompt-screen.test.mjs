import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Prompter } from '../src/prompt.mjs';

const DOWN = '\x1b[B';
const UP = '\x1b[A';
const choices = (label) => [{ label, value: 'first' }, { label: 'B', value: 'second' }];

function menu(label, { split = false, later } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), {
    isTTY: true, columns: 12, rows: 32, getColorDepth: (env) => env.NO_COLOR ? 1 : 24,
  });
  const rows = [[]];
  let row = 0;
  let column = 0;
  let floor = 0;
  function newline() {
    column = 0;
    rows[++row] ??= [];
    assert.ok(row < output.rows, 'unexpected scroll');
  }
  function put(glyph, width) {
    if (column + width > output.columns) newline();
    rows[row][column++] = glyph;
    if (width === 2) rows[row][column++] = '';
  }
  output.setEncoding('utf8').on('data', (text) => {
    for (const token of text.match(/\x1b\[[\d;?]*[A-Za-z]|👩‍💻|./gsu)) {
      if (token === '\r') column = 0;
      else if (token === '\n') newline();
      else if (/^\x1b\[\d*A$/.test(token)) {
        row -= Number(token.slice(2, -1)) || 1;
        assert.ok(row >= floor, 'cursor moved above the current group');
      } else if (/^\x1b\[0?J$/.test(token)) {
        rows[row].splice(column);
        rows.splice(row + 1);
      } else if (token.startsWith('\x1b')) {
        assert.match(token, /^\x1b\[\?25[hl]$/);
      } else if (split && token === '👩‍💻') {
        put('👩\u200d', 2);
        put('💻', 2);
      } else put(token, /[\p{Script=Han}（），👩💻]/u.test(token) ? 2 : 1);
    }
  });

  const prompt = new Prompter({ input, output, env: { NO_COLOR: '1' }, setupWizard: true });
  prompt.write('=== SETUP ==\r\n');
  const answer = prompt.select('选择', choices(label), { later });
  const screen = () => rows.map((cells) => cells.join(''));
  const initial = screen();
  const heading = initial.slice(0, initial.findIndex((line) => line.startsWith('❯')));
  assert.equal(heading[0], '=== SETUP ==');
  assert.match(heading[1], /^\? 选择/);
  const body = () => {
    const lines = screen();
    assert.deepEqual(lines.slice(0, heading.length), heading);
    return lines.slice(heading.length).join('');
  };
  assert.equal(body(), `❯ ${label}  B`);
  return {
    answer, body, title: heading.slice(1).join(''),
    async press(key) { input.write(key); await tick(); },
    async resize(columns) {
      floor = row;
      output.columns = columns;
      output.emit('resize');
      await tick();
    },
  };
}

for (const [name, label, split] of [
  ['wide Chinese glyph at the last column', '123456789中文跨列测试!'],
  ['joined emoji (2 cells)', '👩‍💻'.repeat(10), false],
  ['separate emoji (2 + 2 cells)', '👩‍💻'.repeat(10), true],
  ['exactly one full row', '1234567890'],
]) {
  test(`NO_COLOR: ${name} leaves one intact menu after moving`, async () => {
    const { press, body, answer } = menu(label, { split });
    await press(DOWN);
    assert.equal(body(), `  ${label}❯ B`);
    await press('\r');
    assert.equal(await answer, 'second');
    assert.equal(body(), `  ${label}❯ B`);
  });
}

test('NO_COLOR: a shorter async update clears old rows and keeps the selection', async () => {
  const later = Promise.withResolvers();
  const { press, body, answer } = menu('旧内容'.repeat(8), { later: later.promise });
  await press(DOWN);
  later.resolve(choices('新'));
  await tick();
  assert.equal(body(), '  新❯ B');
  await press(UP);
  assert.equal(body(), '❯ 新  B');
  await press('\r');
  assert.equal(await answer, 'first');
});

test('NO_COLOR: resize never moves up by the old row count', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const label = '长选项'.repeat(8);
  const { press, resize, body, title, answer } = menu(label);
  await press(DOWN);
  const prefix = body() + title;
  const current = () => {
    const shown = body();
    return shown.startsWith(prefix) ? shown.slice(prefix.length) : shown;
  };
  await resize(40);
  context.mock.timers.tick(200);
  assert.equal(current(), `  ${label}❯ B`);
  await press(UP);
  assert.equal(current(), `❯ ${label}  B`);
  await press('\r');
  assert.equal(await answer, 'first');
});

test('NO_COLOR: a resize burst returning to the original width draws just one fresh menu with the latest choices', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const later = Promise.withResolvers();
  const { press, resize, body, title, answer } = menu('旧👩‍💻', { later: later.promise });
  await press(DOWN);
  const original = body();
  for (const columns of [221, 177, 90, 70, 100, 221, 12]) {
    await resize(columns);
    if (columns === 70) later.resolve(choices('新👩‍💻'));
    await tick();
    context.mock.timers.tick(60);
    assert.equal(body(), original);
  }
  context.mock.timers.tick(200);
  assert.equal(body(), `${original}${title}  新👩‍💻❯ B`);
  await press(UP);
  assert.equal(body(), `${original}${title}❯ 新👩‍💻  B`);
  await press('\r');
  assert.equal(await answer, 'first');
});

test('NO_COLOR: a key during resize refreshes immediately and cancels the delayed redraw', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, resize, body, title, answer } = menu('中文');
  const original = body();
  await resize(70);
  await press(DOWN);
  const expected = `${original}${title}  中文❯ B`;
  assert.equal(body(), expected);
  context.mock.timers.tick(200);
  assert.equal(body(), expected);
  await press('\r');
  assert.equal(await answer, 'second');
});
