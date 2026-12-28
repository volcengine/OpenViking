// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { channelIdentity, channelLogo, stateChip } from './channel-card.js';
import { t } from './i18n.js';

// Status lists individual mailboxes. Runtime only knows the configured channel
// types, so keep those rows without status badges if the status request fails.
export function settingsChannels(runtime, status) {
  const channels = status?.connectors ?? runtime.connectors.map((id) => ({ id }));
  return {
    primary: channels.find(({ id }) => id === runtime.channel),
    others: channels.filter(({ id }) => id !== runtime.channel),
  };
}

// Keep the configured order within each group. Only the short summaries
// promote channels that may need attention.
export function prioritizeChannels(items) {
  const rank = (item) => item.primary ? 0 : item.state === 'connected' ? 2 : 1;
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export function secondaryChannels(others) {
  if (!others.length) return null;
  const items = prioritizeChannels(others);
  const connected = items.filter((item) => item.state === 'connected').length;
  const healthy = connected === items.length;
  const summary = items.every((item) => item.state)
    ? t("{0} / {1} 已连接", connected, items.length) : t("状态未知");
  const rows = items.map((item) => {
    const { name, platform, details, label } = channelIdentity(item);
    const sub = details || (platform === name ? '' : platform);
    return h('a', { class: 'secondary-row', href: `#/channels/${encodeURIComponent(item.id)}`, title: label },
      channelLogo(item.id, 'sm'),
      h('span', { class: 'secondary-info' }, h('b', {}, name), sub && h('small', {}, sub)),
      item.state && !healthy ? stateChip(item) : null);
  });
  const list = h('div', { class: 'secondary-list', id: 'secondary-list', 'aria-label': t("附加渠道"), role: 'group' });
  let expanded = false;
  // Measuring an empty list briefly expands the role reader and clamps its
  // scroll position. Mount the rows that every grid width will show first.
  const minimum = 3;
  let visible = Math.min(minimum, rows.length);
  list.append(...rows.slice(0, visible));
  const toggle = h('button', { class: 'channel-rename', type: 'button', 'aria-controls': list.id,
    onclick() { expanded = !expanded; draw(); } });
  const section = h('div', { class: 'secondary-channels' },
    h('div', { class: 'secondary-head' }, h('span', {}, t("附加渠道")),
      h('span', { class: healthy ? 'secondary-ok num' : 'muted num' }, summary), toggle), list);
  function draw() {
    // Match the CSS grid. Retain a short list even in a single-column window.
    const style = getComputedStyle(list);
    const gap = parseFloat(style.columnGap);
    const columns = Math.floor((list.clientWidth + gap) / (parseFloat(style.getPropertyValue('--channel-width')) + gap));
    const limit = Math.max(minimum, columns || 0);
    const count = expanded ? rows.length : Math.min(limit, rows.length);
    if (visible !== count) {
      if (count > visible) list.append(...rows.slice(visible, count));
      else for (const row of rows.slice(count, visible)) row.remove();
      visible = count;
      list.scrollTop = 0;
    }
    if (rows.length <= limit && document.activeElement === toggle) rows[0].focus({ preventScroll: true });
    toggle.hidden = rows.length <= limit;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? t("收起") : t("展开全部（{0}）", items.length);
  }
  const observer = new ResizeObserver(draw);
  observer.observe(list);
  return { section, draw, dispose: () => observer.disconnect() };
}
