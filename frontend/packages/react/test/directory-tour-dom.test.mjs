import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { act, createElement as h } from 'react';
import { DirectoryTour } from '@openviking/react/components/directory-tour';
import { mount, settle } from './helpers/module-dom.mjs';

globalThis.MutationObserver = window.MutationObserver;
HTMLElement.prototype.scrollIntoView = () => {};
const frames = new Map();
let frameId = 0;
window.requestAnimationFrame = (callback) => {
  frames.set(++frameId, callback);
  return frameId;
};
window.cancelAnimationFrame = (id) => frames.delete(id);
const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});
const originalRect = HTMLElement.prototype.getBoundingClientRect;
HTMLElement.prototype.getBoundingClientRect = function () {
  return this.classList.contains('ov-directory-tour')
    ? rect(0, 0, 270, 220)
    : originalRect.call(this);
};
const steps = [
  { id: 'one', target: 'one', title: 'Guide', description: 'Details' },
];
const props = { locale: 'en-US', open: true, steps };
const surface = () => document.querySelector('.ov-directory-tour');
async function frame() {
  const pending = [...frames.values()];
  frames.clear();
  await act(async () => pending.forEach((callback) => callback(0)));
}
function target(left = 100, top = 100) {
  const anchor = document.createElement('div');
  anchor.getBoundingClientRect = () => rect(left, top, 120, 32);
  document.body.append(anchor);
  return anchor;
}
afterEach(() => {
  assert.equal(frames.size, 0, 'unmount must cancel layout tracking');
  delete window.visualViewport;
});

test('Escape respects a host control and is consumed only when the tour can close', async () => {
  let closed = 0;
  const anchor = target();
  const locateTarget = async () => anchor;
  const view = await mount(
    h(DirectoryTour, { ...props, locateTarget, onClose: () => closed++ }),
  );
  assert.equal(surface().querySelector('.ov-directory-tour__close'), null);
  const input = document.createElement('input');
  document.body.append(input);
  input.addEventListener('keydown', (event) => event.preventDefault());
  input.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(closed, 0);
  const owned = new window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  await act(async () => document.dispatchEvent(owned));
  assert.equal(closed, 1);
  assert.equal(owned.defaultPrevented, true);
  await view.render(
    h(DirectoryTour, {
      ...props,
      locateTarget,
      showCloseButton: true,
      onClose: () => closed++,
    }),
  );
  await act(async () =>
    surface().querySelector('.ov-directory-tour__close').click(),
  );
  assert.equal(closed, 2);
  await view.render(
    h(DirectoryTour, { ...props, locateTarget, showCloseButton: true }),
  );
  assert.equal(surface().querySelector('.ov-directory-tour__close'), null);
  const unowned = new window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(unowned);
  assert.equal(unowned.defaultPrevented, false);
  await view.unmount();
  input.remove();
  anchor.remove();
});

test('visual viewport offsets bound the anchored card', async () => {
  const viewport = new window.EventTarget();
  Object.assign(viewport, {
    width: 400,
    height: 300,
    offsetLeft: 80,
    offsetTop: 160,
  });
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: viewport,
  });
  const anchor = target(380, 400);
  const view = await mount(
    h(DirectoryTour, { ...props, locateTarget: async () => anchor }),
  );
  assert.equal(surface().parentElement.style.left, '104px');
  assert.equal(surface().parentElement.style.top, '232px');
  assert.equal(
    surface().parentElement.style.getPropertyValue(
      '--ov-ui-directory-tour-viewport-height',
    ),
    '284px',
  );
  assert.equal(surface().parentElement.style.width, '384px');
  viewport.height = 180;
  await act(async () => viewport.dispatchEvent(new window.Event('resize')));
  assert.equal(surface().parentElement.style.top, '168px');
  assert.equal(
    surface().parentElement.style.getPropertyValue(
      '--ov-ui-directory-tour-viewport-height',
    ),
    '164px',
  );
  await view.unmount();
  anchor.remove();
});

test('a moved but unchanged-size anchor updates the card and highlight next frame', async () => {
  let top = 100;
  const anchor = target();
  anchor.getBoundingClientRect = () => rect(100, top, 120, 32);
  const view = await mount(
    h(DirectoryTour, { ...props, locateTarget: async () => anchor }),
  );
  assert.equal(surface().parentElement.style.top, '84px');
  top += 20;
  await frame();
  assert.equal(surface().parentElement.style.top, '104px');
  assert.equal(
    document.querySelector('.ov-directory-tour__highlight').style.top,
    '120px',
  );
  await view.unmount();
  anchor.remove();
});

test('anchor tokens inherit from a portal parent without overwriting explicit surface tokens', async () => {
  const anchor = target();
  anchor.style.setProperty('--ov-ui-color-primary', 'blue');
  const view = await mount(
    h(DirectoryTour, {
      ...props,
      locateTarget: async () => anchor,
      className: 'host-theme',
      style: { '--ov-ui-color-primary': 'red' },
    }),
  );
  assert.equal(
    surface().style.getPropertyValue('--ov-ui-color-primary'),
    'red',
  );
  assert.equal(
    surface().parentElement.style.getPropertyValue('--ov-ui-color-primary'),
    'blue',
  );
  anchor.style.setProperty('--ov-ui-color-primary', 'green');
  await settle();
  assert.equal(
    surface().style.getPropertyValue('--ov-ui-color-primary'),
    'red',
  );
  assert.equal(
    surface().parentElement.style.getPropertyValue('--ov-ui-color-primary'),
    'green',
  );
  await view.unmount();
  anchor.remove();
});

function modal(tag = 'div', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (tag === 'dialog') node.setAttribute('open', '');
  else if (!className) {
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-modal', 'true');
  }
  node.getBoundingClientRect = () => rect(200, 100, 500, 400);
  const input = document.createElement('input');
  node.append(input);
  document.body.append(node);
  input.focus();
  return node;
}

test('a modal pauses the guide and highlight through nested dialogs and exit motion', async () => {
  const anchor = target();
  let closed = 0;
  let completed = 0;
  const view = await mount(
    h(DirectoryTour, {
      ...props,
      locateTarget: async () => anchor,
      onClose: () => closed++,
      onComplete: () => completed++,
    }),
  );
  const first = modal();
  await settle();
  assert.equal(surface().parentElement.style.visibility, 'hidden');
  assert.equal(document.querySelector('.ov-directory-tour__highlight'), null);
  assert.equal(document.activeElement, first.firstChild);
  const second = modal('dialog');
  await settle();
  const escape = new window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  second.firstChild.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, false);
  assert.equal(closed, 0);
  second.remove();
  first.classList.add('ov-modal--exit');
  first.style.opacity = '0';
  await settle();
  assert.equal(surface().parentElement.style.visibility, 'hidden');
  assert.equal(completed, 0);
  first.remove();
  await settle();
  assert.equal(surface().parentElement.style.visibility, 'visible');
  assert.ok(document.querySelector('.ov-directory-tour__highlight'));
  assert.equal(surface().querySelector('h2').textContent, 'Guide');
  assert.equal(document.activeElement, surface());
  assert.equal(closed, 0);
  assert.equal(completed, 0);
  await view.unmount();
  anchor.remove();
});

test('a guide mounted behind a modal never enters the top layer or takes focus', async () => {
  const anchor = target();
  const dialog = modal();
  let shown = 0;
  let hidden = 0;
  const originalShow = HTMLElement.prototype.showPopover;
  const originalHide = HTMLElement.prototype.hidePopover;
  HTMLElement.prototype.showPopover = () => shown++;
  HTMLElement.prototype.hidePopover = () => hidden++;
  let view;
  let next;
  try {
    view = await mount(
      h(DirectoryTour, { ...props, locateTarget: async () => anchor }),
    );
    assert.equal(shown, 0);
    assert.equal(surface().parentElement.style.visibility, 'hidden');
    assert.equal(document.activeElement, dialog.firstChild);
    dialog.remove();
    await settle();
    assert.equal(shown, 1);
    assert.equal(surface().parentElement.style.visibility, 'visible');
    next = modal('div', 'arco-drawer');
    await settle();
    assert.equal(hidden, 1);
    assert.equal(surface().parentElement.style.visibility, 'hidden');
    assert.equal(document.activeElement, next.firstChild);
    await view.unmount();
    view = undefined;
    assert.equal(document.activeElement, next.firstChild);
    next.remove();
  } finally {
    await view?.unmount();
    HTMLElement.prototype.showPopover = originalShow;
    HTMLElement.prototype.hidePopover = originalHide;
    next?.remove();
    dialog.remove();
    anchor.remove();
  }
});

test('retained hidden Arco modals unblock the guide and attribute-only reopening pauses it', async () => {
  const anchor = target();
  const wrapper = document.createElement('div');
  wrapper.style.display = 'none';
  const retained = modal('div', 'arco-modal');
  wrapper.append(retained);
  document.body.append(wrapper);
  const view = await mount(
    h(DirectoryTour, { ...props, locateTarget: async () => anchor }),
  );
  assert.equal(surface().parentElement.style.visibility, 'visible');
  wrapper.style.display = 'block';
  await settle();
  assert.equal(surface().parentElement.style.visibility, 'hidden');
  wrapper.hidden = true;
  await settle();
  assert.equal(surface().parentElement.style.visibility, 'visible');
  await view.unmount();
  wrapper.remove();
  anchor.remove();
});
