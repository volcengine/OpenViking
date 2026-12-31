// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { SUBJECT_START } from '../../daemon/src/onboarding.mjs';

// What setup and the console go by in a soul they find in OpenViking. A shipped
// role is written with the placeholder for the agent's name in it, which the
// daemon fills in with the instance's own (conversation-policy.mjs): the soul
// then holds after the bot is renamed, and for another machine's instance.
// Earlier releases wrote the name itself. This is how each of them opens.
const NAME_PLACEHOLDER = '{{AGENT_NAME}}';
const SEEDED_SOULS = Object.freeze({
  colleague: /^You are (.{1,40}?), the owner's AI counterpart\b/m,
  qa: /^You are (.{1,40}?), a Q&A assistant\b/m,
});

// The shipped role a soul came from, and the name written into it. Neither for
// one the owner wrote.
export function seededSoul(text) {
  for (const [role, opening] of Object.entries(SEEDED_SOULS)) {
    const name = opening.exec(text)?.[1];
    if (name) return { role, name: name === NAME_PLACEHOLDER ? null : name };
  }
  return { role: null, name: null };
}

// The role a soul gives it, edited or not; null for one of the owner's own.
export function soulRole(text) {
  const soul = String(text ?? '');
  return soul.includes(SUBJECT_START) ? 'qa' : seededSoul(soul).role;
}

// The same soul for an instance of another name.
export function withNamePlaceholder(text) {
  const { role, name } = seededSoul(text);
  return name ? text.replace(SEEDED_SOULS[role], (opening) => opening.replace(name, () => NAME_PLACEHOLDER)) : text;
}

// Where an instance keeps a soul of its own when the owner does not want it to
// share the one at OV_SOUL_URI with another instance on the same OpenViking
// user. A setting like that one, so it sits next to it and not in resources.
export const ownSoulUri = (instanceId) => `viking://~/SOUL-${instanceId}.md`;
