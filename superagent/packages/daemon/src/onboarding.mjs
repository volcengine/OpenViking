// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How an agent introduces itself is a prompt the owner can read and edit in
// OpenViking. The daemon only puts it there, keeps an unedited copy current,
// and takes the pointer to it out of the soul once the introduction is done.

import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const ONBOARDING_PROMPT_URI = 'viking://~/resources/onboarding/prompt.md';
// Raise this with every change to agent/onboarding.md: an installed copy is
// replaced only by a newer one (test/onboarding.test.mjs pins the text).
export const ONBOARDING_PROMPT_VERSION = 1;

const WRITE = '/api/v1/content/write';
const HEADER = /^<!-- ovsa-onboarding v(\d+) ([0-9a-f]{16}) -->\n/;
const SOUL_BLOCK = /<!-- onboarding:start -->[\s\S]*?<!-- onboarding:end -->\n*/g;
const TODO = /^viking:\/\/(?:~|user\/[^/]+)\/resources\/onboarding\/todo\.md$/;

const digest = (text) => createHash('sha256').update(text.trim()).digest('hex').slice(0, 16);

export const offersOnboarding = (config) => config.scheduler === 'workers' && Boolean(config.openVikingConfigPath);

export const withoutIntroduction = (soul) => soul.replace(SOUL_BLOCK, '');

export function onboardingPromptFile(text, version = ONBOARDING_PROMPT_VERSION) {
  return `<!-- ovsa-onboarding v${version} ${digest(text)} -->\n${text.trim()}\n`;
}

async function readFile(client, uri) {
  try {
    const { result, meta } = await client.json(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true&with_meta=true`);
    return { text: String(result ?? ''), version: meta?.timestamp_version };
  } catch (error) {
    if (error?.httpStatus === 404) return null;
    throw error;
  }
}

// Creates the prompt, or replaces an older copy nobody edited. An edited or
// emptied file is the owner's. Resolves to what was done.
export async function seedOnboardingPrompt(client, text) {
  const content = onboardingPromptFile(text);
  const current = await readFile(client, ONBOARDING_PROMPT_URI);
  if (!current) {
    await client.json(WRITE, { uri: ONBOARDING_PROMPT_URI, content, mode: 'create', wait: false });
    return 'created';
  }
  const [header, version, hash] = HEADER.exec(current.text) ?? [];
  if (!header || digest(current.text.slice(header.length)) !== hash) return 'edited';
  if (Number(version) >= ONBOARDING_PROMPT_VERSION) return 'current';
  await client.json(WRITE, { uri: ONBOARDING_PROMPT_URI, content, mode: 'replace', wait: false,
    ...(current.version ? { expected_timestamp_version: current.version } : {}) });
  return 'updated';
}

// A todo file with something ticked and nothing open: the introduction is over.
export function finishesIntroduction({ uri, content, mode }) {
  return mode !== 'append' && TODO.test(uri) && /^\s*- \[x\]/im.test(content) && !/^\s*- \[ \]/m.test(content);
}

// Takes exactly the marked block out of the soul; the rest stays byte for byte.
export async function removeIntroduction(client, soulUri) {
  if (!soulUri.startsWith('viking://')) {
    const text = fs.readFileSync(soulUri, 'utf8');
    const next = withoutIntroduction(text);
    if (next === text) return false;
    fs.writeFileSync(soulUri, next);
    return true;
  }
  const current = await readFile(client, soulUri);
  const next = current && withoutIntroduction(current.text);
  if (!current || next === current.text || !next.trim()) return false;
  await client.json(WRITE, { uri: soulUri, content: next, mode: 'replace', wait: false,
    ...(current.version ? { expected_timestamp_version: current.version } : {}) });
  return true;
}
