import assert from 'node:assert/strict';
import test from 'node:test';
import { act, click, settle, target } from './helpers/preview-native-dom.mjs';
import { file, mountDirectory } from './helpers/wiki-directory-repair.mjs';
test('opens the dashboard from the resource handle before a different file is loaded', async () => {
  const { view, browserRef } = await mountDirectory('write', false);
  const active = () =>
    view.container
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.getAttribute('data-key');
  try {
    assert.equal(active(), target);
    await act(async () => {
      assert.equal(
        await browserRef.current.openResource(file, {
          view: 'dashboard',
          reveal: false,
        }),
        true,
      );
    });
    await settle();
    assert.equal(active(), `dashboard:${file}`);
    await act(async () => {
      await browserRef.current.openResource(file, { reveal: false });
    });
    await settle();
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});

test('a host dashboard can guard switching to the body of the same file', async () => {
  let draft;
  let guard = false;
  const { view, browserRef } = await mountDirectory('write', false, {
    editing: {
      confirmLeave: () =>
        !guard ||
        new Promise((resolve) => {
          draft = () => resolve(true);
        }),
    },
  });
  try {
    await act(async () => {
      await browserRef.current.openResource(file, {
        view: 'dashboard',
        reveal: false,
      });
    });
    await settle();
    const active = () =>
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key');
    assert.equal(active(), `dashboard:${file}`);

    guard = true;
    await click(
      view.container.querySelector(`[role="tab"][data-key="${file}"]`),
    );
    assert.equal(active(), `dashboard:${file}`);
    assert.equal(typeof draft, 'function');
    await act(async () => draft());
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});

test('same-resource imperative changes guard both directions, reselecting stays local', async () => {
  let allow = true,
    checks = 0;
  const { view, browserRef } = await mountDirectory('write', false, {
    editing: {
      confirmLeave() {
        checks++;
        return allow;
      },
    },
  });
  const open = async (view) => {
    let result;
    await act(async () => {
      result = await browserRef.current.openResource(file, {
        view,
        reveal: false,
      });
    });
    await settle();
    return result;
  };
  try {
    assert.equal(await open(undefined), true);
    checks = 0;
    allow = false;
    assert.equal(await open(undefined), true);
    assert.equal(checks, 0);
    assert.equal(await open('dashboard'), false);
    allow = true;
    assert.equal(await open('dashboard'), true);
    allow = false;
    assert.equal(await open(undefined), false);
    assert.equal(checks, 3);
  } finally {
    await view.unmount();
  }
});
