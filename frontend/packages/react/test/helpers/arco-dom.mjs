// Arco reads media queries for Grid and observes popup geometry.
export function installArcoDom(window) {
  window.matchMedia ??= (media) => ({
    media,
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  });
}
