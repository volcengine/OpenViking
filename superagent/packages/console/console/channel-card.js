// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { localized, t } from './i18n.js';

export const CHANNEL_LABELS = localized(() => ({ lark: t("飞书"), weixin: t("微信"), telegram: 'Telegram', slack: 'Slack', qq: 'QQ', onebot: 'OneBot', dingtalk: t("钉钉"), email: t("邮件") }));
export const CHANNEL_BRAND = new Set(['lark', 'weixin', 'email', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']);
// A mailbox Connector is `email-<name>`; the rest are named after their IM.
export const channelType = (id) => (/^email-/.test(id) ? 'email' : id);
export function channelLabel(id) {
  const type = channelType(id);
  const label = CHANNEL_LABELS[type] ?? id;
  return type === 'email' && id !== type ? `${label} · ${id.slice('email-'.length)}` : label;
}

export function channelLogo(id, size = 'sm') {
  const type = channelType(id);
  return h('span', { class: `logo ${size} ${CHANNEL_BRAND.has(type) ? 'brand-tile channel-tile' : ''}` }, CHANNEL_BRAND.has(type)
    ? h('img', { src: `/brand/${type}.svg`, alt: '' })
    : channelLabel(id).slice(0, 1));
}

const CONNECTOR_STATE = localized(() => ({ connected: [t("已连接"), 'ok'], offline: [t("实例未运行"), 'bad'], unknown: [t("未知"), ''], stopped: [t("未连接"), 'warn'], reconnecting: [t("重连中"), 'warn'] }));
export function stateChip(item) {
  const [text, tone] = CONNECTOR_STATE[item?.state] ?? [t("未连接（{0}）", item?.state ?? t("未知")), 'warn'];
  return h('span', { class: `chip ${tone}` }, h('span', { class: `dot ${tone}`.trim() }), text);
}

// Keep routing IDs out of the title whenever we know the account. A Weixin
// internal ID is neither a public WeChat ID nor the owner's nickname.
export function channelIdentity(item, bot = null) {
  const platform = CHANNEL_LABELS[channelType(item.id)] ?? item.id;
  const account = item.id === 'weixin' ? '' : item.account;
  const nickname = bot?.name || item.nickname;
  const alias = !item.primary && item.channelName;
  const mailbox = channelType(item.id) === 'email' && account?.split('@')[0];
  const automatic = item.id === 'weixin' && nickname ? `${platform} · ${nickname}` : nickname || mailbox || account;
  const name = alias || automatic || channelLabel(item.id);
  const details = [...new Set([alias && nickname, account].filter((value) => value && value !== name))];
  const label = mailbox && !alias ? account : [name, ...details].join(' · ');
  return { name, platform, details: details.join(' · '), label };
}

export function channelCardHead(item, displayName, lark, avatarImg) {
  const bot = lark?.bot ?? null;
  const useChannelIcon = item.id === 'weixin' || (!item.primary && !bot);
  const { name: title, platform: label, details } = channelIdentity(item, bot);
  const name = item.primary && !useChannelIcon ? bot?.name || displayName || label : title;
  const named = item.primary && !useChannelIcon && !bot?.name ? t("平台未提供机器人名称，这里显示实例名") : '';
  const initial = name.slice(0, 1);
  const avatar = useChannelIcon ? channelLogo(item.id, 'md')
    : h('span', { class: 'bot-avatar' },
      bot?.avatar ? avatarImg(null, h('span', {}, initial)) : h('span', {}, initial),
      h('span', { class: 'bot-badge', title: label }, channelLogo(item.id, 'xs')));
  const role = t("附加渠道");
  const showPlatform = item.channelName || !(title === label || title.startsWith(label + ' · '));
  const subtitle = item.primary ? (name === label ? '' : label)
    : showPlatform || !useChannelIcon ? `${label} · ${role}` : role;
  return [
    avatar,
    h('div', { class: 'grow' },
      h('div', { class: 'channel-card-title' },
        h('b', { title: named || name }, name),
        item.primary ? h('span', { class: 'chip', title: t("owner 私聊走这里") }, t("主渠道")) : null),
      subtitle && h('div', { class: 'muted' }, subtitle),
      details && !(item.primary && bot?.name) ? h('div', { class: 'muted mono-line', title: details }, details) : null),
    stateChip(item),
  ];
}

const PAGE_SIZE = 6;

export function channelPage(items, { query = '', attention = false, page = 1 } = {}, bot = null) {
  const text = query.trim().toLowerCase();
  const matches = items.filter((item) => {
    if (attention && item.state === 'connected') return false;
    if (!text) return true;
    const { platform, name, label } = channelIdentity(item, item.id === 'lark' ? bot : null);
    return [item.id, platform, name, label, item.primary && t("主渠道")].filter(Boolean)
      .some((field) => field.toLowerCase().includes(text));
  });
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const current = Math.max(1, Math.min(page, pages));
  const start = (current - 1) * PAGE_SIZE;
  return { items: matches.slice(start, start + PAGE_SIZE), count: matches.length, current, pages };
}

// Keep browsing state in memory for this instance only, including after rename.
export function channelDirectory(connectors, view, card) {
  const grid = h('div', { class: 'channel-grid' });
  const count = h('span', { class: 'muted num', role: 'status' });
  const searchLabel = t("搜索渠道名称、平台或账号");
  const search = h('input', { type: 'search', placeholder: searchLabel, 'aria-label': searchLabel,
    value: view.query ?? '', oninput: () => { view.query = search.value; draw(1); } });
  const needsAttention = connectors.filter((item) => item.state !== 'connected').length;
  const attention = h('button', { type: 'button', class: 'btn small', onclick: () => {
    view.attention = !view.attention;
    draw(1);
  } }, t("需关注（{0}）", needsAttention));
  const reset = h('button', { type: 'button', class: 'channel-rename', onclick: () => {
    view.query = search.value = '';
    view.attention = false;
    draw(1);
    search.focus();
  } }, t("清除筛选"));
  const prev = h('button', { type: 'button', class: 'btn small', onclick: () => draw(view.page - 1) }, t("上一页"));
  const next = h('button', { type: 'button', class: 'btn small', onclick: () => draw(view.page + 1) }, t("下一页"));
  const position = h('span', { class: 'num' });
  const pager = h('div', { class: 'channel-pager' }, prev, position, next);
  const toolbar = h('div', { class: 'channel-tools' }, h('div', { class: 'mini-search' }, search),
    attention, reset, h('div', { class: 'channel-results' }, count, pager));
  const empty = h('div', { class: 'empty' }, t("没有匹配的渠道"));
  const large = connectors.length > PAGE_SIZE;
  const items = [...connectors].sort((a, b) => Number(!!b.primary) - Number(!!a.primary));
  let bot = null;
  function draw(page) {
    const result = channelPage(items, { ...view, page }, bot);
    view.page = result.current;
    count.textContent = t("{0} 个渠道", result.count);
    count.hidden = result.count === items.length;
    attention.setAttribute('aria-pressed', String(Boolean(view.attention)));
    reset.hidden = !(view.query || view.attention);
    attention.disabled = !view.attention && !needsAttention;
    pager.hidden = result.pages === 1;
    position.textContent = t("第 {0} / {1} 页", result.current, result.pages);
    prev.disabled = result.current === 1;
    next.disabled = result.current === result.pages;
    empty.hidden = result.count > 0;
    grid.replaceChildren(...result.items.map(card));
  }
  if (!large) { view.query = ''; view.attention = false; }
  return { elements: [large && toolbar, grid, empty], render(profile) {
    bot = profile?.bot;
    draw(view.page);
  } };
}
