// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A tool description is a string, or parts of which some speak of the IMs they
// name: `on(connectors, text, otherwise)` is shown when this instance runs one
// of those connectors and reads `otherwise` when it runs none (a part that
// carries the field's whole text passes it; a part that only adds to what a
// plain string already says leaves it out). A plain string is always shown.
//
// The instance's connectors decide what its model reads: a Lark-only instance
// has no one to follow a OneBot cursor with, and a Slack-only one cannot send a
// Lark card. `toolDefinition` renders the description with them (tools.mjs).
// The words are only ever trimmed: the schema keeps every field, and the Core
// still accepts and refuses a call exactly as before.
export function on(connectors, text, otherwise = '') {
  return { on: connectors, text, otherwise };
}

// The built-in connectors whose line formats and bodies tool descriptions can
// speak of. It mirrors connectors/catalog.mjs (a test holds them together);
// `externalConnectors` are not in it, and a description says nothing about the
// capabilities of one, so its own prompt section carries them.
export const BUILTIN_CONNECTORS = Object.freeze(['lark', 'slack', 'weixin', 'telegram', 'qq', 'onebot', 'dingtalk', 'email']);

export function descriptionText(value, connectors = BUILTIN_CONNECTORS) {
  if (typeof value === 'string' || value === undefined) return value;
  const shown = value
    .map((part) => (typeof part === 'string' ? part
      : (part.on.some((id) => connectors.includes(id)) ? part.text : part.otherwise)))
    .filter(Boolean);
  return shown.join(' ').replace(/\s+/g, ' ').trim();
}
