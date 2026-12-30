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

// Mailboxes and Weixin use their channel icons. Other channels show the platform
// bot (Lark) or the instance name, with the channel as a badge.
export function channelCardHead(item, displayName, lark, avatarImg) {
  const bot = lark?.bot ?? null;
  const weixin = item.id === 'weixin';
  const useChannelIcon = weixin || channelType(item.id) === 'email';
  const label = channelLabel(item.id);
  const title = weixin && item.nickname ? `${label} · ${item.nickname}` : label;
  const name = useChannelIcon ? title : bot?.name || displayName || label;
  const named = useChannelIcon || bot?.name ? '' : t("平台未提供机器人名称，这里显示实例名");
  const initial = name.slice(0, 1);
  const avatar = useChannelIcon ? channelLogo(item.id, 'md')
    : h('span', { class: 'bot-avatar' },
      bot?.avatar ? avatarImg(null, h('span', {}, initial)) : h('span', {}, initial),
      h('span', { class: 'bot-badge', title: label }, channelLogo(item.id, 'xs')));
  const role = item.primary ? t("主渠道") : t("附加渠道");
  return [
    avatar,
    h('div', { class: 'grow' },
      h('div', { class: 'channel-card-title' },
        h('b', { title: named || name }, name),
        item.primary ? h('span', { class: 'chip' }, t("主渠道")) : null),
      h('div', { class: 'muted', title: item.primary ? t("owner 私聊走这里") : '' }, useChannelIcon ? role : `${label} · ${role}`),
      !weixin && item.account && !bot?.name ? h('div', { class: 'muted mono-line', title: item.account }, item.account) : null),
    stateChip(item),
  ];
}
