import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, act } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { ContextPicker } from './helpers/internal-hooks.mjs';
const row = {
  kind: 'entry',
  type: 'directory',
  name: 'docs',
  uri: 'viking://resources/docs',
  id: 'dir',
  depth: 0,
  hasChildren: false,
};
const common = { open: true, rows: [row], onCancel: () => {} };
const click = async (node) =>
  act(async () => {
    node.focus();
    node.click();
  });
const modal = () => document.querySelector('.ov-context-picker[role=dialog]');
const confirm = () =>
  modal().querySelector('.ov-context-picker__actions .arco-btn-primary');

test('changing the title during search leaves keyboard focus on cancel', async () => {
  const picker = (title) =>
    h(ContextPicker, { ...common, title, query: '', onQueryChange() {} });
  const v = await mount(picker('A'));
  try {
    const button = modal().querySelector('.ov-context-picker__actions button');
    button.focus();
    await v.render(picker('B'));
    assert.ok(document.activeElement === button);
  } finally {
    await v.unmount();
  }
});
test('controlled selection deduplicates trailing slashes and projects only entry fields', async () => {
  let saved;
  const v = await mount(
    h(ContextPicker, {
      ...common,
      multiple: true,
      value: [row, { ...row, uri: row.uri + '/' }],
      onChange() {},
      onConfirm: (items) => (saved = items),
    }),
  );
  try {
    await click(confirm());
    assert.deepEqual(saved, [{ uri: row.uri, type: row.type, name: row.name }]);
  } finally {
    await v.unmount();
  }
});
test('one in-flight save, retry after failure and no lock on the next selection', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const v = await mount(
    h(ContextPicker, {
      ...common,
      defaultValue: [row],
      onConfirm() {
        calls++;
        return calls === 1 ? pending.promise : undefined;
      },
    }),
  );
  try {
    await act(async () => {
      confirm().click();
      confirm().click();
    });
    assert.equal(calls, 1);
    assert.ok(confirm().disabled);
    await act(async () => pending.reject(new Error('controlled failure')));
    await click(confirm());
    assert.equal(calls, 2);
  } finally {
    await v.unmount();
  }
});

test('a selected link keeps the original URI and a keyboard move cancels delayed reveal', async () => {
  const opened = [],
    scrolled = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function () {
    scrolled.push(this.dataset.fileTreeRowId);
  };
  const v = await mount(
    h(ContextPicker, {
      ...common,
      defaultValue: [row],
      onOpenEntry: (entry) => opened.push(entry.uri),
    }),
  );
  try {
    const link = modal().querySelector('a');
    assert.equal(link.getAttribute('aria-label'), row.uri);
    const item = modal().querySelector('[data-file-tree-row-id=dir]');
    await act(async () =>
      item.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      ),
    );
    scrolled.length = 0;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 330)));
    assert.deepEqual(scrolled, []);
    await click(link);
    assert.deepEqual(opened, [row.uri]);
  } finally {
    await v.unmount();
    HTMLElement.prototype.scrollIntoView = original;
  }
});
