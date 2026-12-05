import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement as h } from 'react';
import { mount, ok, recordingFetch } from './helpers/module-dom.mjs';
import { click } from './helpers/console-hitl.mjs';

const { CompilePicker, createOvClient } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-overlays.js'))
);

const entry = (uri) => ({
  uri,
  name: uri.split('/').pop(),
  type: uri.endsWith('/SKILL.md') ? 'file' : 'directory',
});
const hidden = [
  entry('viking://system'),
  entry('viking://system/compile/private'),
  entry('VIKING://SYSTEM/compile/private/'),
  entry('viking://%73ystem/compile/private'),
  entry('viking://%53%59%53%54%45%4d/compile/private'),
];
const source = entry('viking://resources/source');
const target = entry('viking://resources/output');

async function mountPicker(mode, initial) {
  const fetch = recordingFetch(({ path, uri }) =>
    path.endsWith('/ls')
      ? ok([])
      : ok({
          uri,
          isDir: !uri.endsWith('/SKILL.md'),
          access: 'manage',
        }),
  );
  const scope = {
    client: createOvClient({ fetch, baseURL: 'https://ov.test' }),
  };
  const triggerRef = { current: null };
  const confirmations = [];
  const render = (initial) =>
    h(CompilePicker, {
      mode,
      initial,
      scope,
      triggerRef,
      onCancel() {},
      onConfirm: (items) => confirmations.push(items),
    });
  const view = await mount(render(initial));
  return {
    ...view,
    confirmations,
    updateInitial: (initial) => view.render(render(initial)),
  };
}

const picker = () => document.querySelector('.ov-context-picker');
const confirm = () =>
  picker().querySelector('.ov-context-picker__actions button:last-child');

test('source confirmation removes hidden initial selections and retains an off-screen source', async () => {
  const view = await mountPicker('source', [...hidden, source]);
  try {
    assert.doesNotMatch(picker().textContent, /viking:\/\/system/i);
    assert.match(
      picker().querySelector('.ov-context-picker__footer-start').textContent,
      /1/,
    );
    assert.equal(confirm().disabled, false);
    await click(confirm());
    assert.deepEqual(
      view.confirmations.map((items) => items.map(({ uri }) => uri)),
      [[source.uri]],
    );
  } finally {
    await view.unmount();
  }
});

for (const [mode, valid] of [
  ['source', source],
  ['target', target],
]) {
  test(`${mode} cannot confirm only hidden selections and accepts a later valid selection`, async () => {
    const view = await mountPicker(mode, hidden);
    try {
      assert.doesNotMatch(picker().textContent, /viking:\/\/system/i);
      assert.equal(confirm().disabled, true);
      await click(confirm());
      assert.deepEqual(view.confirmations, []);
      await view.updateInitial([...hidden, valid]);
      assert.doesNotMatch(picker().textContent, /viking:\/\/system/i);
      assert.equal(confirm().disabled, false);
      await click(confirm());
      assert.deepEqual(
        view.confirmations.map((items) => items.map(({ uri }) => uri)),
        [[valid.uri]],
      );
    } finally {
      await view.unmount();
    }
  });
}

test('a hidden target cannot become the parent of a new output directory', async () => {
  const view = await mountPicker('target', hidden);
  try {
    const create = [...picker().querySelectorAll('button')].find((button) =>
      /New subdirectory|新建子目录/.test(button.textContent),
    );
    assert.ok(create);
    assert.equal(create.disabled, false);
    await click(create);
    const form = document.querySelector('.ov-viking-bot__create-directory');
    assert.ok(form);
    assert.match(form.textContent, /viking:\/\/resources/);
    assert.doesNotMatch(form.textContent, /viking:\/\/system/i);
  } finally {
    await view.unmount();
  }
});

for (const namespace of ['system', '%73ystem']) {
  test(`Skill confirmation retains ${namespace} skills`, async () => {
    const skill = entry(`viking://${namespace}/skills/wiki/SKILL.md`);
    const view = await mountPicker('skill', [skill]);
    try {
      assert.ok(
        picker()
          .querySelector('.ov-context-picker__selection')
          .textContent.includes(skill.uri),
      );
      assert.equal(confirm().disabled, false);
      await click(confirm());
      assert.deepEqual(
        view.confirmations.map((items) => items.map(({ uri }) => uri)),
        [[skill.uri]],
      );
    } finally {
      await view.unmount();
    }
  });
}
