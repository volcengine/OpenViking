// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Native <details> hides its children, but still builds them. Mount a heavy
// body on its first open and keep it for subsequent toggles. A deep link or
// an already open item must be measurable immediately after a redraw.
export function lazyDetails(h, attrs, summary, render) {
  let open = Boolean(attrs.open);
  let mounted = open;
  return h('details', {
    ...attrs,
    ontoggle(event) {
      const element = event.currentTarget;
      // Browsers also fire toggle on initial open. Only remember user
      // changes, so the auto-opened latest turn can close as new ones arrive.
      if (element.open === open) return;
      open = element.open;
      if (open && !mounted) {
        element.append(...[render()].flat().filter(Boolean));
        mounted = true;
      }
      attrs.ontoggle?.(event);
    },
  }, summary, mounted ? render() : null);
}

export function rememberOpen(keys, key) {
  if (!keys) return {};
  return {
    open: keys.has(key),
    ontoggle: ({ currentTarget }) => {
      if (currentTarget.open) keys.add(key);
      else keys.delete(key);
    },
  };
}
