import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode } from 'react';
import { OpenVikingThemeProvider } from '@openviking/react/theme';
import { mount } from './helpers/module-dom.mjs';

test('system theme follows changes only while active and restores the host on unmount', async () => {
  const root = document.documentElement;
  const original = root.className;
  const media = Object.assign(new window.EventTarget(), { matches: false });
  const descriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  const tree = (theme) =>
    h(StrictMode, null, h(OpenVikingThemeProvider, { theme }, h('main')));
  let view;
  try {
    root.classList.add('dark', 'fixture-host');
    window.matchMedia = (query) => {
      assert.equal(query, '(prefers-color-scheme: dark)');
      return media;
    };
    const dark = () => root.classList.contains('dark');
    const change = async (value) => {
      media.matches = value;
      await act(async () => {
        media.dispatchEvent(new window.Event('change'));
      });
    };
    view = await mount(tree('system'));
    assert.equal(dark(), false);
    await change(true);
    assert.equal(dark(), true);
    await view.render(tree('light'));
    await change(true);
    assert.equal(dark(), false);
    await view.render(tree('dark'));
    await change(false);
    assert.equal(dark(), true);
    await view.render(tree('system'));
    assert.equal(dark(), false);
    await view.unmount();
    view = undefined;
    await change(false);
    assert.equal(dark(), true);
    assert.ok(root.classList.contains('fixture-host'));
  } finally {
    await view?.unmount();
    if (descriptor) Object.defineProperty(window, 'matchMedia', descriptor);
    else delete window.matchMedia;
    root.className = original;
  }
});
