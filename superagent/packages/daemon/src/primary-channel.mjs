// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { updateManifest } from './deployment-manifest.mjs';
import { commandSummary } from './command-cards.mjs';

// Only channels that can address an owner in a direct chat are eligible.
const IM_NAMES = { lark: '飞书', weixin: '微信', telegram: 'Telegram', slack: 'Slack', qq: 'QQ', onebot: 'QQ' };
const label = (id) => (IM_NAMES[id] ? `${IM_NAMES[id]}（${id}）` : (id || '未设置'));
const PRIMARY_NOTES = {
  weixin: '\n微信的主动通知要靠最近的对话。很久没聊的话，先给我发一条消息才能继续收到。',
  qq: '\nQQ 的主动通知要机器人开通主动消息权限，并且还有配额。配额用完后通知会发不出去，也不会重试。',
};
const USAGE = '/primary — 把这个 IM 设为主 IM\n/primary status — 查看主 IM';

// A Core setting, independent of the model/session. The owner is verified on
// the incoming Connector, so they can switch away from an unavailable primary.
export function executePrimaryCommand(command, { event, config, connectors }) {
  if (event?.chatType !== 'p2p' || event.senderType !== 'user' || !connectors.isOwner(event)) {
    return { ok: false, text: '/primary 只有 owner 能在私聊里用。' };
  }
  const target = event.connectorInstance;
  const arg = command.arg.trim().toLowerCase();
  if (arg === 'status') {
    return { ok: true, text: `主 IM：${label(config.channel)}\n这个聊天在：${label(target)}\n主动通知和新的邮件审批都发到主 IM。\n${USAGE}`,
      card: commandSummary(`主 IM：${IM_NAMES[config.channel] ?? label(config.channel)}`, [['主 IM', label(config.channel)], ['这个聊天', label(target)]], {
        footer: '主动通知和新的邮件审批都发到主 IM。想换，就在那个 IM 里私聊我发 /primary。',
      }) };
  }
  if (arg) return { ok: false, text: `${USAGE}\n要设哪个 IM，就在那个 IM 里私聊我。` };

  const manifest = new Map(connectors.manifests()).get(target);
  if (!config.connectors.includes(target)
    || !manifest?.actions?.['message.send']?.content?.includes('markdown')) {
    return { ok: false, text: '这个渠道当不了主 IM：主 IM 要已接入、并且能主动发消息。' };
  }
  if (!connectors.available(target)) {
    return { ok: false, text: '这个 IM 现在没连上，主 IM 没改。连上后再发一次。' };
  }
  const owner = connectors.owner(target);
  if (!owner?.target || ![owner.target.chat_id, owner.target.user_id].some((id) => typeof id === 'string' && id)) {
    return { ok: false, text: '这个 IM 里还没绑定 owner 的私聊，主 IM 没改。先完成账号绑定。' };
  }
  if (!config.manifestPath || !config.instanceId) {
    return { ok: false, text: '找不到这个实例的配置文件，主 IM 没改。' };
  }

  const previous = config.channel;
  updateManifest(config.manifestPath, (value, deployment) => {
    const instance = deployment.agents.find((agent) => agent.id === config.instanceId);
    if (!instance || instance.dataDir !== config.dataDir || !instance.connectors.includes(target)) {
      throw new Error('实例配置已变更，主 IM 未切换；请检查 ovsa setup 中的接入配置并重启实例。');
    }
    if (instance.channel !== previous && instance.channel !== target) {
      throw new Error('配置中的主 IM 已被其他操作修改，未覆盖该设置；请重启实例同步配置。');
    }
    value.agents.find((agent) => agent.id === config.instanceId).channel = target;
  });
  // ActionService shares this object and resolves the primary on each send.
  // Persist first: any failure above leaves the running route unchanged.
  config.channel = target;
  const text = previous === target
    ? `主 IM 已经是${label(target)}。`
    : `主 IM 从${label(previous)}换成了${label(target)}，马上生效，不用重启。\n之后的主动通知和新的邮件审批都发到这里，已有的待审批还在原 IM 处理。`;
  return { ok: true, text: text + (PRIMARY_NOTES[target] ?? ''),
    card: commandSummary(previous === target ? `主 IM 已经是${IM_NAMES[target] ?? target}` : `主 IM 换成了${IM_NAMES[target] ?? target}`,
      [...(previous === target ? [] : [['原来', label(previous)]]), ['现在', label(target)]], {
        subtitle: previous === target ? undefined : '马上生效，不用重启',
        template: previous === target ? 'blue' : 'green',
        detail: PRIMARY_NOTES[target]?.trim(), footer: previous === target ? undefined : '之后的主动通知和新的邮件审批都发到这里，已有的待审批还在原 IM 处理。',
      }) };
}
