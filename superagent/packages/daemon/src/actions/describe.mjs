// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A tool description is a string, or parts of which some speak of the IMs they
// name. Three parts:
//
// - `on(connectors, text, otherwise)`: `text` when this instance runs one of
//   those connectors, `otherwise` when it runs none (a part that carries the
//   field's whole text passes one; a part that only adds to what a plain string
//   already says leaves it out).
// - `caps(connectors, rule, otherwise)`: `rule(names)` for the connectors among
//   those that this instance runs, each named as it is, and `otherwise` when it
//   runs none of them. It says what the connectors here can do, not what some
//   other IM can: which ones page, and that a field is no use here.
// - A plain string, always shown.
//
// The instance's connectors decide what its model reads: a Lark-only instance
// has no one to follow a OneBot cursor with, and a Slack-only one cannot send a
// Lark card. `toolDefinition` renders the description with them (tools.mjs).
// The words are only ever trimmed: the schema keeps every field, and the Core
// still accepts and refuses a call exactly as before.
export function on(connectors, text, otherwise = '') {
  return { on: connectors, text, otherwise };
}

export function caps(connectors, rule, otherwise) {
  return { on: connectors, rule, otherwise };
}

const LABELS = Object.freeze({
  lark: 'Lark', slack: 'Slack', weixin: 'Weixin', telegram: 'Telegram',
  qq: 'QQ', onebot: 'OneBot', dingtalk: 'DingTalk', email: 'Email',
});

// The connectors named as a person would: "Lark", "Lark or Slack",
// "Lark, Slack or OneBot".
export function connectorNames(connectors) {
  const labels = connectors.map((id) => LABELS[id] ?? id);
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}`;
}

// The built-in connectors whose line formats and bodies tool descriptions can
// speak of. It mirrors connectors/catalog.mjs (a test holds them together);
// `externalConnectors` are not in it, and a description says nothing about the
// capabilities of one, so its own prompt section carries them.
export const BUILTIN_CONNECTORS = Object.freeze(['lark', 'slack', 'weixin', 'telegram', 'qq', 'onebot', 'dingtalk', 'email']);

export function descriptionText(value, connectors = BUILTIN_CONNECTORS) {
  if (typeof value === 'string' || value === undefined) return value;
  const shown = value
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part.rule) {
        const enabled = part.on.filter((id) => connectors.includes(id));
        return enabled.length ? part.rule(connectorNames(enabled)) : part.otherwise;
      }
      return part.on.some((id) => connectors.includes(id)) ? part.text : part.otherwise;
    })
    .filter(Boolean);
  return shown.join(' ').replace(/\s+/g, ' ').trim();
}
