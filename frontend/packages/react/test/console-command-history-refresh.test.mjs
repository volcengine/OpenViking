import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { key } from './helpers/command-console-dom.mjs';
import { mount, ok } from './helpers/console-dom.mjs';

const member = 'workbench:staging:library-a:member-a';
const otherMember = 'workbench:staging:library-a:member-b';
const otherLibrary = 'workbench:staging:library-b:member-a';
const importCommand = 'ov add-resource https://example.com/readme.md';
const props = (historyKey) => ({
  modes: ['command'],
  commandOptions: { historyKey },
});
const listedCommands = () =>
  [...document.querySelectorAll('.ov-console__history-command')].map(
    (item) => item.textContent,
  );

test('Console restores command recall for the same library and user after a reload', async (t) => {
  const storage = new JSDOM('', { url: 'https://workbench.test' }).window;
  t.after(() => storage.close());
  t.mock.getter(window, 'localStorage', () => storage.localStorage);
  const transport = t.mock.fn(async (url) => {
    if (url.endsWith('/api/v1/resources')) {
      return ok({
        task_id: 'import-task',
        root_uri: 'viking://resources/readme',
        status: 'success',
      });
    }
    if (url.endsWith('/api/v1/tasks/import-task')) {
      return ok({ task_id: 'import-task', status: 'running' });
    }
    return ok({ state: 'ready' });
  });
  const first = await mount(transport, props(member));
  try {
    await first.execute(importCommand);
    await first.execute('ov health');
    assert.equal(first.records.length, 2);
    assert.equal(first.records[0].dataset.status, 'pending');
  } finally {
    await first.dispose();
  }

  const reopened = await mount(transport, props(member));
  try {
    assert.equal(reopened.records.length, 0);
    await reopened.press('Command history');
    assert.deepEqual(listedCommands(), ['ov health', importCommand]);
    assert.match(
      document.querySelector('.ov-console__history-time').textContent,
      /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/,
    );
    await reopened.press('Command history');
    await key(reopened.input, 'ArrowUp');
    assert.equal(reopened.input.value, 'ov health');
    await key(reopened.input, 'ArrowUp');
    assert.equal(reopened.input.value, importCommand);
    await key(reopened.input, 'ArrowDown');
    assert.equal(reopened.input.value, 'ov health');
    await key(reopened.input, 'ArrowDown');
    assert.equal(reopened.input.value, '');
    assert.equal(
      transport.mock.calls.filter(
        ({ arguments: [url] }) => !url.endsWith('/api/v1/tasks/import-task'),
      ).length,
      2,
    );

    await reopened.render(props(otherMember));
    await reopened.press('Command history');
    assert.deepEqual(listedCommands(), []);
    await reopened.render(props(otherLibrary));
    assert.deepEqual(listedCommands(), []);
    await reopened.render(props(member));
    assert.deepEqual(listedCommands(), ['ov health', importCommand]);
    await reopened.press('New session');
    assert.equal(reopened.records.length, 0);
  } finally {
    await reopened.dispose();
  }

  const afterNewSession = await mount(transport, props(member));
  try {
    await afterNewSession.press('Command history');
    assert.deepEqual(listedCommands(), ['ov health', importCommand]);
    await afterNewSession.press('Command history');
    await key(afterNewSession.input, 'ArrowUp');
    assert.equal(afterNewSession.input.value, 'ov health');
  } finally {
    await afterNewSession.dispose();
  }
});

test('Console starts a clean terminal session while preserving scoped history by default', async (t) => {
  const storage = new JSDOM('', { url: 'https://workbench.test' }).window;
  t.after(() => storage.close());
  t.mock.getter(window, 'localStorage', () => storage.localStorage);
  const options = props(member);
  const transport = async () => ok({});
  const view = await mount(transport, options);
  try {
    await view.execute('ov help');
    assert.equal(view.records.length, 1);
    await view.press('New session');
    assert.equal(view.records.length, 0);
    await view.press('Command history');
    assert.deepEqual(listedCommands(), ['ov help']);
  } finally {
    await view.dispose();
  }
  const reopened = await mount(transport, options);
  try {
    await reopened.press('Command history');
    assert.deepEqual(listedCommands(), ['ov help']);
  } finally {
    await reopened.dispose();
  }
});
