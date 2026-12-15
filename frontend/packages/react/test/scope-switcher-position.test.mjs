import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';
import { mount } from './helpers/module-dom.mjs';

test('wrapped scope panels stay inside desktop viewport edges and preserve the mobile sheet', async (t) => {
  let left = -143.3;
  const width = 272;
  const viewport = window.innerWidth;
  const original = window.HTMLElement.prototype.getBoundingClientRect;
  t.mock.method(
    window.HTMLElement.prototype,
    'getBoundingClientRect',
    function () {
      if (!this.classList.contains('ov-scope-switcher__panel'))
        return original.call(this);
      const shift =
        parseFloat(
          this.style.getPropertyValue('--ov-ui-scope-switcher-panel-shift'),
        ) || 0;
      return new window.DOMRect(
        left + shift,
        180,
        Math.min(width, parseFloat(this.style.maxWidth) || width),
        120,
      );
    },
  );
  const observed = new Map();
  let disconnects = 0;
  t.mock.method(globalThis, 'ResizeObserver', function (update) {
    return {
      observe(node) {
        observed.set(node, update);
      },
      disconnect() {
        disconnects++;
      },
    };
  });
  const css = document.createElement('style');
  css.textContent = '.ov-scope-switcher__panel { position: absolute; }';
  document.head.append(css);
  const view = await mount(
    h(ScopeCascade, {
      levels: [
        {
          trigger: { label: 'Research library title' },
        },
        {
          'aria-label': 'Switch user',
          onSelectionChange() {},
          selectedKey: 'alice',
          options: [{ id: 'alice', label: 'Alice' }],
          open: true,
          onOpenChange() {},
        },
      ],
    }),
  );
  try {
    const panel = view.container.querySelector('[role="dialog"]');
    const preceding = view.container.querySelector('.ov-scope-switcher__level');
    assert.ok(
      observed.has(preceding),
      'preceding levels are observed when they resize without changing row count',
    );
    assert.ok(
      panel.getBoundingClientRect().left >= 8,
      'wrapped final level is visible near the left edge',
    );
    left = viewport - 80;
    window.dispatchEvent(new window.Event('resize'));
    assert.ok(
      panel.getBoundingClientRect().right <= viewport - 8,
      'right-edge collision is corrected',
    );
    left = -20;
    observed.get(preceding)();
    assert.equal(
      panel.getBoundingClientRect().left,
      8,
      'a preceding label resize recomputes the correction even at the same row count',
    );
    left = 100;
    window.dispatchEvent(new window.Event('scroll'));
    assert.equal(
      panel.getBoundingClientRect().left,
      100,
      'scrolling back releases the correction',
    );
    let available = 500;
    const container = view.container;
    container.style.overflowX = 'auto';
    t.mock.method(
      container,
      'getBoundingClientRect',
      () => new window.DOMRect(240, 0, available, 480),
    );
    window.dispatchEvent(new window.Event('resize'));
    assert.equal(
      panel.getBoundingClientRect().left,
      248,
      'a scrolling parent clips the panel before the viewport edge',
    );
    left = 620;
    window.dispatchEvent(new window.Event('scroll'));
    assert.equal(
      panel.getBoundingClientRect().right,
      732,
      'the panel also stays inside the right scroll boundary',
    );
    available = 240;
    observed.get(container)();
    assert.equal(panel.getBoundingClientRect().left, 240);
    assert.equal(panel.getBoundingClientRect().right, 480);
    available = 500;
    observed.get(container)();
    assert.equal(panel.getBoundingClientRect().width, width);
    panel.style.position = 'fixed';
    window.dispatchEvent(new window.Event('resize'));
    assert.equal(
      panel.style.getPropertyValue('--ov-ui-scope-switcher-panel-shift'),
      '',
      'the fixed mobile sheet keeps its CSS positioning',
    );
  } finally {
    await view.unmount();
    css.remove();
    assert.equal(disconnects, 1, 'the observer is released on unmount');
  }
});
