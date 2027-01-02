// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How an agent introduces itself is a prompt the owner can read and edit in
// OpenViking. The daemon puts it there and keeps an unedited copy current. On
// Lark it also has a new agent send its welcome card without waiting to be
// greeted, and it takes the pointer out of the soul once that is done.

import { createHash } from 'node:crypto';

export const ONBOARDING_PROMPT_URI = 'viking://~/resources/onboarding/prompt.md';
// Raise this with every change to agent/onboarding.md: an installed copy is
// replaced only by a newer one (test/onboarding.test.mjs pins the text).
export const ONBOARDING_PROMPT_VERSION = 1;

const WRITE = '/api/v1/content/write';
const HEADER = /^<!-- ovsa-onboarding v(\d+) ([0-9a-f]{16}) -->\n/;
export const ONBOARDING_TODO_URI = 'viking://~/resources/onboarding/todo.md';
const TODO = /^viking:\/\/(?:~|user\/[^/]+)\/resources\/onboarding\/todo\.md$/;
const SOUL_BLOCK = /<!-- onboarding:start -->[\s\S]*?<!-- onboarding:end -->\n*/g;

const digest = (text) => createHash('sha256').update(text.trim()).digest('hex').slice(0, 16);

export const offersOnboarding = (config) => config.scheduler === 'workers' && Boolean(config.openVikingConfigPath);

export const introducesItself = (soul) => soul.search(SOUL_BLOCK) >= 0;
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
    ...(current.version !== undefined ? { expected_timestamp_version: current.version } : {}) });
  return 'updated';
}

// What has a new agent on Lark welcome its owner first. The store takes an
// event id once, so each attempt has its own.
export function welcomeEvent(language, attempt = 1, now = Date.now()) {
  return {
    protocol_version: '0.2', type: 'EVENT', connector: 'onboarding', instance: 'onboarding',
    id: `onboarding:welcome:${attempt}`, kind: 'welcome.due', occurred_at: now,
    subject: { type: 'onboarding', id: 'welcome' }, actor: null,
    content: { title: 'Welcome the owner', attachments: [],
      text: `You were just set up and the owner has not heard from you yet. You MUST read ${ONBOARDING_PROMPT_URI} now, look up the material for the welcome, and send the welcome card with notify_owner (onboarding_card, page welcome, this event= as decision_id). Setup was done in ${language === 'en' ? 'English' : 'Chinese'}: write in that language unless the owner\'s own messages show another. The daemon ticks the todo file.` },
    conversation: null, message: null, reply_route: null, data: {},
  };
}

export const isWelcomeEvent = (row) => row?.connector_instance === 'onboarding' && row.kind === 'welcome.due';

const WELCOME_ATTEMPTS = 3;

// What a start owes the owner, from the earlier attempts (Store.welcomeAttempts):
// 'send' another one, 'record' one that went out, or null. A delivery nobody
// can confirm is never repeated, and one still waiting in the inbox goes on.
export function welcomeStep(attempts) {
  if (attempts.some(({ delivery }) => delivery === 'SENT')) return 'record';
  if (attempts.length >= WELCOME_ATTEMPTS
    || attempts.some(({ delivery, waiting }) => waiting || (delivery && delivery !== 'FAILED'))) return null;
  return 'send';
}

export async function readTodo(client) {
  return (await readFile(client, ONBOARDING_TODO_URI))?.text ?? null;
}

export async function recordWelcome(client, language) {
  const content = language === 'en'
    ? '- [x] Welcome the owner\n- [ ] Get a first task done for them\n\n## Advanced examples\n\n- Plan a book club meeting\n- Compare two versions of a proposal\n- Turn a week of notes into a report\n'
    : '- [x] 欢迎主人\n- [ ] 帮主人办成第一件事\n\n## 进阶用法\n\n- 筹备一场读书会\n- 比较两版方案\n- 把一周的零散记录写成周报\n';
  await client.json(WRITE, { uri: ONBOARDING_TODO_URI, content, mode: 'create', wait: false });
}

// A todo file with something ticked and nothing open: the introduction is over.
export function finishesIntroduction({ uri, content, mode }) {
  return mode !== 'append' && TODO.test(uri) && /^\s*- \[x\]/im.test(content) && !/^\s*- \[ \]/m.test(content);
}

// Takes exactly the marked block out of a soul in OpenViking; the rest stays
// byte for byte. A local file is left alone: it may be the packaged preset,
// which every instance shares, and the ticked todo file ends the introduction.
export async function removeIntroduction(client, soulUri) {
  if (!soulUri?.startsWith('viking://')) return false;
  const current = await readFile(client, soulUri);
  const next = current && withoutIntroduction(current.text);
  if (!current || next === current.text || !next.trim()) return false;
  await client.json(WRITE, { uri: soulUri, content: next, mode: 'replace', wait: false,
    ...(current.version !== undefined ? { expected_timestamp_version: current.version } : {}) });
  return true;
}
