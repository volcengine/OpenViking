// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

const EDGE = 36;

export function timelineScroll(viewport, { content = viewport, loadOlder } = {}) {
  viewport.classList.add('timeline-viewport');
  viewport.tabIndex = 0;
  let lastTop = viewport.scrollTop;
  const setTop = (top) => { viewport.scrollTop = top; lastTop = viewport.scrollTop; };
  const latest = () => setTop(viewport.scrollHeight);
  const capture = () => {
    const top = viewport.getBoundingClientRect().top;
    const anchor = [...content.children].find((node) =>
      !node.hidden && node.dataset.timelineKey && node.getBoundingClientRect().bottom > top);
    return {
      top: viewport.scrollTop, height: viewport.scrollHeight,
      pinned: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= EDGE,
      key: anchor?.dataset.timelineKey, offset: anchor?.getBoundingClientRect().top - top,
    };
  };
  function restore(old, { prepend = false } = {}) {
    if (!prepend && old.pinned) { latest(); return; }
    const anchor = old.key && [...content.children].find((node) => node.dataset.timelineKey === old.key);
    if (anchor) {
      const offset = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      setTop(viewport.scrollTop + offset - old.offset);
    } else {
      setTop(old.top + (prepend ? viewport.scrollHeight - old.height : 0));
    }
  }

  if (loadOlder) {
    viewport.addEventListener('scroll', () => {
      const top = viewport.scrollTop;
      const headingUp = top < lastTop;
      lastTop = top;
      if (headingUp && top <= EDGE) loadOlder();
    }, { passive: true });
    viewport.addEventListener('wheel', (event) => {
      if (event.deltaY >= 0 || viewport.scrollTop > EDGE) return;
      // Expanding a tool payload can create its own scrollable pre element.
      const inner = event.target instanceof Element && event.target.closest('pre');
      if (!inner || inner.scrollTop <= 0) loadOlder();
    }, { passive: true });
  }
  return { capture, restore, latest };
}

export function timelineSnapshot(viewport) {
  const scroll = timelineScroll(viewport);
  requestAnimationFrame(() => { if (viewport.isConnected) scroll.latest(); });
  return viewport;
}
