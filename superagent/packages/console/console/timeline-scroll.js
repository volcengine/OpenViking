// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

const EDGE = 36;

export function timelineScroll(viewport, { content = viewport, loadOlder, preserveDetails = false } = {}) {
  viewport.classList.add('timeline-viewport');
  viewport.tabIndex = 0;
  let lastTop = viewport.scrollTop;
  const setTop = (top) => { viewport.scrollTop = top; lastTop = viewport.scrollTop; };
  const latest = () => setTop(viewport.scrollHeight);
  const details = () => preserveDetails ? content.querySelectorAll('[data-scroll-key]') : [];
  const capture = () => {
    const top = viewport.getBoundingClientRect().top;
    const anchor = [...content.children].find((node) =>
      !node.hidden && node.dataset.timelineKey && node.getBoundingClientRect().bottom > top);
    const offsets = new Map();
    for (const node of details()) {
      if (node.scrollTop || node.scrollLeft) offsets.set(node.dataset.scrollKey, [node.scrollTop, node.scrollLeft]);
    }
    return {
      offsets,
      top: viewport.scrollTop, height: viewport.scrollHeight,
      pinned: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= EDGE,
      key: anchor?.dataset.timelineKey, offset: anchor?.getBoundingClientRect().top - top,
    };
  };
  function restore(old, { prepend = false } = {}) {
    if (old.offsets.size) for (const node of details()) {
      const offset = old.offsets.get(node.dataset.scrollKey);
      if (offset) [node.scrollTop, node.scrollLeft] = offset;
    }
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
      // A memory block can itself contain another scrollable raw excerpt.
      for (let node = event.target; node && node !== viewport; node = node.parentElement) {
        if (node.scrollTop > 0) return;
      }
      loadOlder();
    }, { passive: true });
  }
  return { capture, restore, latest };
}
