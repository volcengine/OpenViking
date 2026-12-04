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
