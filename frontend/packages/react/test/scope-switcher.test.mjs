import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';

const trigger = { label: 'Current library' };
const data = {
  onSelectionChange() {},
  selectedKey: 'one',
  options: [
    { id: 'one', label: 'One' },
    { id: 'two', label: 'Two', disabled: true },
  ],
};

const render = ({ data: overrides, state, slots } = {}) =>
  renderMarkup(
    createElement(ScopeCascade, {
      levels: [
        {
          trigger,
          ...data,
          ...overrides,
          open: true,
          onOpenChange() {},
          state,
          slots,
        },
      ],
    }),
  );
test('renders selected and disabled options without API dependencies', () => {
  const html = render();
  assert.match(html, /role="option" aria-selected="true"/);
  assert.match(html, /aria-disabled="true"[^>]*>.*Two/);
  assert.match(html, /Current library/);
});

test('loading and failure hide stale options and support host recovery content', () => {
  assert.doesNotMatch(render({ state: { loading: true } }), /role="option"/);
  assert.match(render({ state: { loading: true } }), /Loading/);
  const html = render({
    state: { error: true },
    slots: { errorFallback: createElement('button', null, 'Retry request') },
  });
  assert.match(html, /role="alert"/);
  assert.match(html, /Retry request/);
  assert.doesNotMatch(html, /role="option"/);
});

test('the selector derives search visibility from its options and active query', () => {
  const options = Array.from({ length: 11 }, (_, i) => ({
    id: String(i),
    label: 'Space ' + i,
  }));
  assert.doesNotMatch(
    render({ data: { options: options.slice(0, 10) } }),
    /type="search"/,
  );
  assert.match(render({ data: { options } }), /type="search"/);
});

test('the component renders the selection it is given, without normalising it', () => {
  const options = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta', disabled: true },
    { id: 'c', label: 'Gamma' },
  ];
  // Normalising an invalid selection changes the scope and its requests, so it
  // belongs to whoever owns the selection. The view must not invent one: an
  // empty or unknown id marks nothing, and the trigger keeps the host's label.
  for (const selectedId of ['', 'missing']) {
    const html = render({ data: { options, selectedKey: selectedId } });
    assert.doesNotMatch(html, /aria-selected="true"/);
  }
  // A valid id is rendered as given.
  assert.match(render({ data: { options, selectedKey: 'c' } }), /Gamma/);
  // A disabled match keeps both flags: disabled blocks interaction, it does not
  // clear the selection. The host is expected to normalise it away.
  const disabled = render({ data: { options, selectedKey: 'b' } });
  assert.match(disabled, /aria-selected="true"[^>]*aria-disabled="true"/);
});

test('busy disables all options; disabled and fixed levels have no panel', () => {
  assert.equal(
    (render({ state: { busy: true } }).match(/aria-disabled="true"/g) ?? [])
      .length,
    2,
  );
  assert.doesNotMatch(render({ state: { disabled: true } }), /role="dialog"/);
  const html = renderMarkup(
    createElement(ScopeCascade, {
      levels: [{ trigger: { label: 'Fixed library' } }],
    }),
  );
  assert.match(html, /Fixed library/);
  assert.doesNotMatch(html, /<button|role="dialog"/);
});

test('a host-owned panel is marked so it shares the default height cap', () => {
  const custom = render({
    slots: {
      panel: ({ list }) => createElement('section', null, list),
    },
  });
  assert.match(custom, /ov-scope-switcher__panel--custom/);
  assert.doesNotMatch(render(), /ov-scope-switcher__panel--custom/);
});

test('custom panel keeps the default option list', () => {
  const html = render({
    slots: {
      panel: ({ list }) => createElement('section', null, 'Libraries', list),
    },
  });
  assert.match(html, /<section>Libraries/);
  assert.match(html, /role="option"/);
});
