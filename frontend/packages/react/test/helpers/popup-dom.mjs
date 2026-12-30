import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { act } from 'react';

// Arco attaches popup portals on the next animation frame.
export async function waitForPopup(find, description) {
  const deadline = Date.now() + 2000;
  let popup = find();
  while (!popup && Date.now() < deadline) {
    await act(() => delay(16));
    popup = find();
  }
  assert.ok(popup, description);
  return popup;
}

export function sizePopup(surface) {
  Object.defineProperties(document.documentElement, {
    clientWidth: { configurable: true, value: 1024 },
    clientHeight: { configurable: true, value: 768 },
  });
  Object.defineProperties(surface, {
    offsetWidth: { configurable: true, value: 200 },
    offsetHeight: { configurable: true, value: 80 },
  });
  surface.getBoundingClientRect = () => new window.DOMRect(0, 0, 200, 80);
  Object.defineProperty(surface.parentElement, 'scrollWidth', {
    configurable: true,
    value: 1024,
  });
  surface.parentElement.getBoundingClientRect = () =>
    new window.DOMRect(0, 0, 1024, 768);
}
