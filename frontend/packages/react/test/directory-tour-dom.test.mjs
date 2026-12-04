import {
  DirectoryTour,
  act,
  assert,
  frame,
  h,
  mount,
  props,
  rect,
  settle,
  surface,
  target,
  test,
} from './directory-tour-dom-fixture.mjs';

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
