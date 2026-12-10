import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  click,
  input,
  mountHitl,
  customizeHitl,
  openManualTarget,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('built-in targets leave missing or namespace-root suggestions blank and accept a nested directory', async () => {
  for (const suggested of [undefined, ' viking://resources/ ']) {
    const view = await mountHitl(
      [card('compile_target', 'Target', { suggested_value: suggested })],
      { locale: 'en-US' },
    );
    try {
      await view.start();
      assert.equal(view.props.interaction.request.initialValue, undefined);
      assert.equal(
        view.container.querySelector('button[type=submit]').disabled,
        true,
      );
      await openManualTarget(view);
      for (const root of [
        'viking://resources',
        'viking://~/resources',
        'viking://user/alice/resources/',
        'viking://user/alice/peers/research/resources',
        'viking://~/memories',
      ]) {
        await input(
          view.container.querySelector('input[name=custom-answer]'),
          root,
        );
        await submit(view);
        assert.match(
          view.container.textContent,
          /inside the resource or memory namespace/,
        );
        assert.equal(view.requests.length, 1);
      }
      await input(
        view.container.querySelector('input[name=custom-answer]'),
        'viking://resources/wiki',
      );
      await submit(view);
      assert.equal(
        JSON.parse(view.requests[1].text).answers[0].value,
        'viking://resources/wiki',
      );
    } finally {
      await view.unmount();
    }
  }
});

test('the full-width target field opens the directory picker and can create and submit a subdirectory', async () => {
  const suggested = 'viking://resources/suggested';
  const destination = 'viking://resources/selected';
  const child = destination + '/new';
  let created;
  const fetch = recordingFetch(({ path, uri, init }) => {
    if (path === '/api/v1/fs/mkdir') {
      created = JSON.parse(init.body).uri;
      return ok({ uri: created });
    }
    if (path === '/api/v1/fs/ls') {
      return ok([
        { uri: uri === destination ? child : destination, isDir: true },
      ]);
    }
    return ok({ uri, isDir: true, access: 'write' });
  });
  const view = await mountHitl(
    [card('compile_target', 'Target', { suggested_value: suggested })],
    { fetch, locale: 'en-US' },
  );
  try {
    await view.start();
    await customizeHitl(view);
    const trigger = view.container.querySelector(
      '.ov-viking-bot__compile-target button[aria-haspopup="dialog"]',
    );
    const recommendation = view.container.querySelector(
      `.ov-viking-bot__compile-target input[type="radio"][value="${suggested}"]`,
    );
    assert.equal(recommendation.checked, true);
    await click(trigger);
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    assert.ok(picker);
    assert.ok(
      ![...picker.querySelectorAll('button')].some(
        (button) => button.textContent === 'Enter a directory URI',
      ),
    );
    await click(
      picker.querySelector('[role="treeitem"][aria-label="selected"]'),
    );
    await click(
      [...picker.querySelectorAll('button')].find(({ textContent }) =>
        textContent.includes('New subdirectory'),
      ),
    );
    const create = document.querySelector('.ov-viking-bot__create-directory');
    await input(create.querySelector('input[name="directory-name"]'), 'new');
    await click(create.querySelector('button[type="submit"]'));
    await settle();
    assert.equal(created, child);
    const returned = document.querySelector('.ov-context-picker');
    assert.ok(
      returned
        .querySelector('.ov-context-picker__selection')
        .textContent.includes(child),
    );
    await click(
      returned.querySelector('.ov-context-picker__actions button:last-child'),
    );
    assert.equal(trigger.textContent, `Save to ${child}`);
    await submit(view);
    assert.equal(
      fetch.calls.findLast(({ path }) => path === '/api/v1/fs/stat').uri,
      child,
    );
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, child);
  } finally {
    await view.unmount();
  }
});
