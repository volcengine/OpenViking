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
  const limit = 3;
  const connected = items.filter((item) => item.state === 'connected').length;
  const summary = items.every((item) => item.state)
    ? t("{0} / {1} 已连接", connected, items.length) : t("状态未知");
  const list = h('div', { class: 'secondary-list', id: 'secondary-list', 'aria-label': t("附加渠道"), role: 'group' });
  const toggle = h('button', { class: 'channel-rename', type: 'button', 'aria-controls': list.id,
    onclick: () => draw(!expanded) });
  let expanded = false;
  function draw(open) {
    expanded = open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? t("收起") : t("展开全部（{0}）", items.length);
    list.replaceChildren(...items.slice(0, open ? items.length : limit).map((item) => {
      const { name, platform, details, label } = channelIdentity(item);
      const sub = details || (platform === name ? '' : platform);
      return h('a', { class: 'secondary-row', href: `#/channels/${encodeURIComponent(item.id)}`, title: label },
        channelLogo(item.id, 'sm'),
        h('span', { class: 'secondary-info' }, h('b', {}, name), sub && h('small', {}, sub)),
        item.state ? stateChip(item) : null);
    }));
    list.scrollTop = 0;
  }
  draw(false);
  return h('div', { class: 'secondary-channels' },
    h('div', { class: 'secondary-head' }, h('span', {}, t("附加渠道")),
      h('span', { class: 'muted num' }, summary), items.length > limit ? toggle : null), list);
}
