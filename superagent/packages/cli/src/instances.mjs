// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { list, t } from './i18n.mjs';

// Which instance a command means, when the user did not say or does not
// remember: the only one, or a choice that shows each instance's IMs.

const require = createRequire(import.meta.url);
const { loadDeploymentManifest, resolveDeploymentManifestPath } = require('../../../deployment-config.cjs');

// Read when used, so they are in the language of the run.
export const IM_LABELS = Object.freeze({
  get lark() { return t('飞书', 'Feishu/Lark'); },
  get weixin() { return t('微信', 'WeChat'); },
  get email() { return t('邮箱', 'Email'); },
  telegram: 'Telegram',
  qq: 'QQ',
  slack: 'Slack',
  // A QQ account through OneBot, told apart from the official QQ bot.
  get dingtalk() { return t('钉钉（群机器人）', 'DingTalk (group bot)'); },
  get onebot() { return t('QQ（OneBot）', 'QQ (OneBot)'); },
});

// The primary IM (`channel`) is where the bot reaches the owner unasked.
export const primaryMeaning = () => t('机器人主动找你时用，比如新邮件提醒', 'where the bot reaches you first, e.g. new-mail alerts');

// A manifest agent's connectors, as the loader reads them.
export function connectorsOf(agent) {
  return agent.connectors ?? [agent.channel ?? 'lark'];
}

// Built-in IMs have a display name. An external connector is shown as its id.
export function imLabel(connector) {
  return IM_LABELS[connector] ?? connector;
}

// An instance's IMs by name, several mailboxes counted as one entry.
export function imNames(connectors, mailboxes = 0) {
  return connectors.map((connector) => (connector === 'email' && mailboxes > 1
    ? `${IM_LABELS.email}×${mailboxes}` : imLabel(connector)));
}

export function imList(connectors, mailboxes = 0) {
  return list(imNames(connectors, mailboxes));
}

// An instance as people see it: the bot's name, then the id commands take when
// that is another word. Half-width brackets around the id (always ASCII):
// full-width ones leave a gap inside them in a terminal.
export function instanceName({ displayName, id }) {
  return displayName.toLowerCase() === id ? displayName : `${displayName} (${id})`;
}

// The loaded manifest, or null while OpenViking SuperAgent has no instance yet.
export function loadInstances(env = process.env) {
  if (!fs.existsSync(resolveDeploymentManifestPath(env))) return null;
  return loadDeploymentManifest(env);
}

// One line naming the manifest fields this release skipped, or null.
export function ignoredFieldsNotice(fields, filePath) {
  if (!fields?.length) return null;
  return t(`配置里有当前版本不认识的项，已忽略，可以从 ${filePath} 删掉：${list(fields)}`,
    `Ignored settings this version does not know; you can remove them from ${filePath}: ${list(fields)}`);
}

// One line per retired per-runtime model variable folded into an instance's
// `model`, naming the `model` to write instead, or null.
export function migratedFieldsNotice(fields, filePath) {
  if (!fields?.length) return null;
  return fields.map(({ field, key, to }) => t(
    `${key} 已不再支持，${field} 暂按 "${to}" 运行：把 ${filePath} 里的 model 改成 "${to}"，再删掉 ${key}`,
    `${key} is no longer supported; ${field} runs as "${to}" for now: set model to "${to}" in ${filePath} and remove ${key}`,
  )).join('\n');
}

export function describeInstances(deployment) {
  const width = Math.max(...deployment.agents.map((agent) => agent.id.length));
  return deployment.agents.map((agent) => `  ${agent.id.padEnd(width)}  ${agent.displayName}  ${imList(agent.connectors, agent.emailAccounts?.length)}`).join('\n');
}

export async function chooseInstance({ deployment, requested, prompter, question }) {
  if (!deployment) throw new Error(t('还没有任何实例：先运行 ovsa setup', 'No instance yet: run ovsa setup first'));
  const { agents } = deployment;
  if (requested) {
    const agent = agents.find((candidate) => candidate.id === requested.toLowerCase());
    if (!agent) throw new Error(t(`没有叫 ${requested} 的实例。现有实例：`, `No instance named ${requested}. The instances are:`) + `\n${describeInstances(deployment)}`);
    return agent;
  }
  if (agents.length === 1) return agents[0];
  if (!prompter?.tty) throw new Error(t('有多个实例，请在命令后面写上实例名：', 'There are several instances; name one after the command:') + `\n${describeInstances(deployment)}`);
  return prompter.select(question, agents.map((agent) => ({
    label: instanceName(agent), hint: imList(agent.connectors, agent.emailAccounts?.length), value: agent,
  })), { initial: Math.max(0, agents.findIndex((agent) => agent.id === deployment.defaultInstance)) });
}
