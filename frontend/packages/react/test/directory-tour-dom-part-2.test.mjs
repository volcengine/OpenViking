import {
  DirectoryTour,
  assert,
  h,
  modal,
  mount,
  props,
  settle,
  surface,
  target,
  test,
} from './directory-tour-dom-fixture.mjs';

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
