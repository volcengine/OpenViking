// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Getting to know the owner, once, on a new instance (agent/onboarding.md).
//
// The state is the daemon's own (meta `onboarding`), so it needs no
// OpenViking and survives /new and restarts. A new instance that reads the
// owner's chats as them starts `open`; every other one, and every instance
// that already had lines when this arrived, starts `done`. While it is open,
// the owner's lines in their direct chat with the agent, and the task reports
// that answer there, carry the guide; once it is done nothing of it reaches
// the model. It is done when the router says so (onboarding_finish), after a
// day in which the owner wrote nothing there, or when a week passed without
// their first line there.
//
// What the agent may read as the owner (meta `owner_reads`): their private
// chats or not, and chats they asked it to skip. ActionService enforces it on
// every read with the owner's identity. Unset, everything their identity sees,
// as before; an instance in onboarding starts with private chats off until
// the owner allows them.

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROMPT_DIR, larkMessageReads, normalizePolicyText, substitutePromptPlaceholders } from './conversation-policy.mjs';

const STATE_KEY = 'onboarding';
const READS_KEY = 'owner_reads';
export const ONBOARDING_QUIET_MS = 24 * 60 * 60 * 1000;
// An owner who has not written in the direct chat within a week of setup uses
// the agent elsewhere: it does not start onboarding later.
export const ONBOARDING_START_MS = 7 * 24 * 60 * 60 * 1000;
export const GUIDE_FILE = 'onboarding.md';
export const SCAN_GUIDE_FILE = 'onboarding-scan.md';

// Whether a new instance gets to know its owner: it reads the owner's chats
// as them (Lark, unless the owner kept reads to the bot at setup) and has
// workers for the reading and OpenViking for what it learns.
// OV_SUPERAGENT_ONBOARDING `off` turns it off; `on` drops the Lark condition
// (a test Connector that reads as the owner) and opens it on an instance used
// before too, at its first start with this version (trying it out).
export function onboardingApplies(config) {
  if (config.onboarding === 'off') return false;
  if (config.scheduler !== 'workers' || !config.openVikingConfigPath) return false;
  if (config.onboarding === 'on') return true;
  return config.channel === 'lark' && larkMessageReads(config) === 'owner';
}

// What the agent may read as the owner. `answered` once the owner said it;
// skip_chats are { chat_id, name? }.
export function ownerReads(store) {
  const value = store.getMetaJson(READS_KEY);
  return {
    private_chats: value?.private_chats === 'deny' ? 'deny' : 'allow',
    skip_chats: Array.isArray(value?.skip_chats) ? value.skip_chats.filter((chat) => chat?.chat_id) : [],
    answered: value?.answered === true,
    updated_at: value?.updated_at ?? null,
  };
}

export function setOwnerReads(store, { private_chats, skip_chats, answered = true }, now = Date.now()) {
  const current = ownerReads(store);
  const next = {
    private_chats: private_chats ?? current.private_chats,
    skip_chats: skip_chats ?? current.skip_chats,
    answered: answered || current.answered,
    updated_at: now,
  };
  store.setMetaJson(READS_KEY, next);
  return next;
}

export class Onboarding {
  constructor({ store, config, clock = Date.now, isOwner = () => false, logger = null, recordActivity = () => {} }) {
    Object.assign(this, { store, config, clock, isOwner, logger, recordActivity });
    this.guideText = null;
  }

  state() {
    return this.store.getMetaJson(STATE_KEY);
  }

  // At daemon start, before any line is taken in: decides once whether this
  // instance gets to know its owner.
  init() {
    const existing = this.state();
    if (existing) return existing;
    const now = this.clock();
    const fresh = !this.store.hasHistory();
    const state = (fresh || this.config.onboarding === 'on') && onboardingApplies(this.config)
      ? { status: 'open', created_at: now }
      : { status: 'done', reason: fresh ? 'not_applicable' : 'existing', created_at: now, finished_at: now };
    this.store.setMetaJson(STATE_KEY, state);
    if (state.status === 'open') setOwnerReads(this.store, { private_chats: 'deny', skip_chats: [], answered: false }, now);
    this.logger?.info('onboarding', { event: 'init', status: state.status, reason: state.reason ?? null });
    return state;
  }

  // Open, and neither left quiet for a day since it started nor never started.
  isOpen() {
    const state = this.state();
    if (state?.status !== 'open') return false;
    const now = this.clock();
    if (!state.started_at && now - (state.created_at ?? now) > ONBOARDING_START_MS) {
      this.finish('not_started');
      return false;
    }
    if (state.started_at && now - Math.max(state.started_at, state.owner_at ?? 0) > ONBOARDING_QUIET_MS) {
      this.finish('quiet');
      return false;
    }
    return true;
  }

  finish(reason) {
    const state = this.state();
    if (state?.status !== 'open') return false;
    const now = this.clock();
    this.store.setMetaJson(STATE_KEY, { ...state, status: 'done', reason, finished_at: now });
    this.logger?.info('onboarding', { event: 'finished', reason });
    this.recordActivity('onboarding.finished', {
      summary: { quiet: '入职引导一天没有回音，按默认结束', not_started: '一周内没有私聊，入职引导不再开始' }[reason] ?? '入职引导结束',
      status: 'OK', metadata: { reason },
    });
    return true;
  }

  // The owner's own line in their direct chat with the agent on its main IM.
  ownerDirect(event, owner) {
    return Boolean(owner) && event.chatType === 'p2p'
      && (event.connectorInstance ?? event.source) === this.config.channel;
  }

  // The guide on the owner's line, while onboarding is open. The first such
  // line starts it; each one keeps it from going quiet.
  hint(event, { owner } = {}) {
    if (!this.ownerDirect(event, owner) || !this.isOpen()) return '';
    const now = this.clock();
    const state = this.state();
    this.store.setMetaJson(STATE_KEY, { ...state, started_at: state.started_at ?? now, owner_at: now });
    return this.notice();
  }

  // The guide on a task report that answers in the owner's direct chat.
  reportHint(origin) {
    if (!origin?.origin_seq || origin.origin_chat_type !== 'p2p' || !this.isOpen()) return '';
    const event = this.store.inboundBySeq(origin.origin_seq);
    if (!event || !this.ownerDirect(event, this.isOwner(event))) return '';
    return this.notice();
  }

  notice() {
    const reads = ownerReads(this.store);
    const privateChats = !reads.answered ? 'not answered yet: not read'
      : reads.private_chats === 'allow' ? 'allowed' : 'not allowed';
    const skipped = reads.skip_chats.length ? `; chats to skip: ${reads.skip_chats.map((chat) => chat.name || chat.chat_id).join(', ')}` : '';
    return [
      `[daemon onboarding] Getting to know the owner is still open on this instance (their private chats: ${privateChats}${skipped}). Follow this guide in their direct chat:`,
      this.guide(),
      '[/daemon onboarding]',
    ].join('\n');
  }

  guide() {
    if (this.guideText !== null) return this.guideText;
    const dir = this.config.promptDir || DEFAULT_PROMPT_DIR;
    const text = normalizePolicyText(fs.readFileSync(path.join(dir, GUIDE_FILE), 'utf8')).replace(/<!--[\s\S]*?-->\n?/g, '');
    this.guideText = substitutePromptPlaceholders(text, this.config)
      .replaceAll('{{ONBOARDING_SCAN_GUIDE}}', path.join(dir, SCAN_GUIDE_FILE))
      .replaceAll('{{LISTEN_FOCUS}}', this.config.listenJudge
        ? ', `level` "smart" and `focus` = one line on what the owner wants watched there'
        : '')
      .trim();
    return this.guideText;
  }
}
