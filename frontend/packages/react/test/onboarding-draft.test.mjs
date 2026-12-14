import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h, createRef } from 'react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import {
  mount as mountCommand,
  type,
  key,
} from './helpers/command-console-dom.mjs';
import { mount, settle } from './helpers/module-dom.mjs';

for (const mode of ['command', 'composer']) {
  test(
    mode +
      ' owns a local draft, locks only submission and keeps edits across late responses',
    async () => {
      const attempts = [];
      const pending = Promise.withResolvers();
      const send = (text) => {
        attempts.push(text);
        if (attempts.length === 1) return pending.promise;
        if (attempts.length === 2) throw new Error('offline');
      };
      const ref = createRef();
      const command = mode === 'command';
      const view = command
        ? await mountCommand({ value: undefined, onSubmit: send }, false, {
            strict: true,
          })
        : await mount(
            h(VikingBotComposer, { ref, onSend: ({ text }) => send(text) }),
          );
      try {
        if (!command) {
          for (let n = 0; n < 100 && !ref.current; n++) await settle();
          assert.ok(ref.current);
        }
        const edit = (text) =>
          command
            ? type(view.input, text)
            : act(async () => ref.current.setText(text));
        const submit = () =>
          command
            ? key(view.input, 'Enter')
            : act(async () =>
                view.container.querySelector('.ov-viking-bot__submit').click(),
              );
        await edit('draft');
        await submit();
        await submit();
        assert.deepEqual(attempts, ['draft']);
        await edit('new');
        await edit('draft');
        await act(async () => pending.resolve());
        await submit();
        await submit();
        await submit();
        assert.deepEqual(attempts, ['draft', 'draft', 'draft']);
      } finally {
        await (command ? view.dispose() : view.unmount());
      }
    },
  );
}

test('a controlled command keeps host text and accepts a retry after rejection', async () => {
  const pending = Promise.withResolvers();
  const attempts = [];
  const view = await mountCommand({
    value: 'read',
    onSubmit(command) {
      attempts.push(command);
      if (attempts.length === 1) return pending.promise;
    },
  });
  try {
    await key(view.input, 'Enter');
    await key(view.input, 'Enter');
    assert.deepEqual(attempts, ['read']);
    await act(async () => pending.reject(new Error('offline')));
    await key(view.input, 'Enter');
    assert.deepEqual(attempts, ['read', 'read']);
    assert.equal(view.input.value, 'read');
  } finally {
    await view.dispose();
  }
});

test('a synchronous host edit during submit belongs to the next draft', async () => {
  const editor = createRef();
  const calls = [];
  const view = await mount(
    h(VikingBotComposer, {
      ref: editor,
      onSend({ text }) {
        calls.push(text);
        if (calls.length === 1) editor.current.setText('next');
      },
    }),
  );
  try {
    for (let n = 0; n < 100 && !editor.current; n++) await settle();
    await act(async () => editor.current.setText('first'));
    for (let i = 0; i < 2; i++)
      await act(async () =>
        view.container.querySelector('.ov-viking-bot__submit').click(),
      );
    assert.deepEqual(calls, ['first', 'next']);
  } finally {
    await view.unmount();
  }
});

test('session copy feedback follows the scope and ignores old clipboard results', async () => {
  const { VikingBotSessionActions } =
    await import('@openviking/react/components/viking-bot');
  const operation = Promise.withResolvers();
  let attempts = 0;
  const render = (scopeKey) =>
    h(VikingBotSessionActions, {
      sessions: { activeKey: 'same', scopeKey, onNew() {} },
      onCopy: () => {
        attempts++;
        return operation.promise;
      },
    });
  const v = await mount(render('first'));
  try {
    const button = () =>
      v.container.querySelector('.ov-viking-bot__session-meta-action');
    await act(async () => button().click());
    await v.render(render('first'));
    await act(async () => button().click());
    assert.equal(attempts, 1);
    await v.render(render('second'));
    await act(async () => operation.resolve());
    assert.equal(button().hasAttribute('data-copied'), false);
    await act(async () => button().click());
    assert.equal(attempts, 2);
    assert.equal(button().getAttribute('data-copied'), 'true');
  } finally {
    await v.unmount();
  }
});
