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
// What it may read is the owner's setup choice alone (privacyConsent
// ownerMessages, which a new AI colleague has ticked): onboarding asks only
// whether to spend a few minutes reading, and reads what that choice allows.
// The reading is one task (agent/onboarding-scan.md) that the daemon starts,
// with the same two lines to the owner either way: when the router says the
// owner agreed (onboarding_scan), or by itself half an hour after the
// owner's last direct line when nobody started it (watch()).

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROMPT_DIR, larkMessageReads, normalizePolicyText, substitutePromptPlaceholders } from './conversation-policy.mjs';

const STATE_KEY = 'onboarding';
export const ONBOARDING_QUIET_MS = 24 * 60 * 60 * 1000;
// An owner who has not written in the direct chat within a week of setup uses
// the agent elsewhere: it does not start onboarding later.
export const ONBOARDING_START_MS = 7 * 24 * 60 * 60 * 1000;
// The owner's last direct line this long ago, and the reading not started:
// it starts by itself (their tick at setup allowed it).
export const ONBOARDING_SCAN_WAIT_MS = 30 * 60 * 1000;
export const GUIDE_FILE = 'onboarding.md';
export const SCAN_GUIDE_FILE = 'onboarding-scan.md';
export const SCAN_TITLE = 'Onboarding scan';

// What the owner is told when the reading starts, in the language of their
// line (Chinese unless it has none).
export function scanStartLines(text = '') {
  const english = Boolean(text) && !/[\u3400-\u9fff]/.test(text);
  return english
    ? ['OK, I\'m reading now. It takes a few minutes; I\'ll come back when I\'m done 👌',
      'Meanwhile you can still ask me anything: I talk with you while the reading runs in the background. /tasks shows what I\'m working on, and you can ask me what I can do.']
    : ['好，我开始看了，大概要几分钟，看完来找你 👌',
      '这段时间你还是可以随时找我问其他问题，我的前后台是分离的，你可以通过 /tasks 命令查看我当前正在运行的任务，你也可以问问我我都可以做什么'];
}

// Whether a new instance gets to know its owner: it reads the owner's chats
// as them (Lark, with chat history allowed at setup) and has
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

export class Onboarding {
  constructor({ store, config, clock = Date.now, isOwner = () => false, logger = null, recordActivity = () => {} }) {
    Object.assign(this, { store, config, clock, isOwner, logger, recordActivity });
    this.guideText = null;
    this.watcher = null;
    this.starting = false;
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
    this.stop();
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
  // line starts it; each one keeps it from going quiet, and is the one the
  // reading starts on if nobody starts it (`seq`, its inbound row).
  hint(event, { owner, seq = null } = {}) {
    if (!this.ownerDirect(event, owner) || !this.isOpen()) return '';
    const now = this.clock();
    const state = this.state();
    this.store.setMetaJson(STATE_KEY, { ...state, started_at: state.started_at ?? now, owner_at: now, owner_seq: seq ?? state.owner_seq ?? null });
    return this.notice();
  }

  // The reading has started, as this task.
  scanStarted(taskId) {
    const state = this.state();
    this.store.setMetaJson(STATE_KEY, { ...state, scan_task: taskId, scan_at: this.clock() });
    this.logger?.info('onboarding', { event: 'scan_started', task: taskId });
  }

  // The owner's line the reading starts on by itself, once their last direct
  // line is half an hour old and nobody started it; null until then.
  dueScan() {
    if (!this.isOpen()) return null;
    const state = this.state();
    if (state.scan_task || !state.owner_seq || !state.owner_at) return null;
    return this.clock() - state.owner_at >= ONBOARDING_SCAN_WAIT_MS ? state.owner_seq : null;
  }

  // Checks every minute while the daemon runs; `start(seq)` starts the
  // reading on that line (ActionService.startOnboardingScanAfterWait).
  watch(start, intervalMs = 60_000) {
    this.stop();
    if (this.state()?.status !== 'open') return;
    this.watcher = setInterval(() => void this.checkScan(start), intervalMs);
    this.watcher.unref?.();
  }

  async checkScan(start) {
    if (this.starting) return;
    const seq = this.dueScan();
    if (!seq) {
      if (this.state()?.status !== 'open') this.stop();
      return;
    }
    this.starting = true;
    try {
      await start(seq);
    } catch (error) {
      this.logger?.warn('onboarding', { event: 'scan_start_failed', error: error?.message ?? String(error) });
    } finally {
      this.starting = false;
    }
  }

  stop() {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
  }

  // The scan task's brief: where its guide is, and what the owner said.
  scanNote(said = '') {
    const dir = this.config.promptDir || DEFAULT_PROMPT_DIR;
    const owner = String(said ?? '').trim();
    return `Follow the onboarding scan guide at ${path.join(dir, SCAN_GUIDE_FILE)}.${owner ? ` What the owner said about it: ${owner}` : ''}`;
  }

  // The guide on a task report that answers in the owner's direct chat.
  reportHint(origin) {
    if (!origin?.origin_seq || origin.origin_chat_type !== 'p2p' || !this.isOpen()) return '';
    const event = this.store.inboundBySeq(origin.origin_seq);
    if (!event || !this.ownerDirect(event, this.isOwner(event))) return '';
    return this.notice();
  }

  notice() {
    const task = this.state()?.scan_task;
    const reading = task ? `the reading started as ${task}` : 'the reading has not started';
    return [
      `[daemon onboarding] Getting to know the owner is still open on this instance (${reading}). Follow this guide in their direct chat:`,
      this.guide(),
      '[/daemon onboarding]',
    ].join('\n');
  }

  guide() {
    if (this.guideText !== null) return this.guideText;
    const dir = this.config.promptDir || DEFAULT_PROMPT_DIR;
    const text = normalizePolicyText(fs.readFileSync(path.join(dir, GUIDE_FILE), 'utf8')).replace(/<!--[\s\S]*?-->\n?/g, '');
    this.guideText = substitutePromptPlaceholders(text, this.config)
      .replaceAll('{{LISTEN_FOCUS}}', this.config.listenJudge
        ? ', `level` "smart" and `focus` = one line on what the owner wants watched there'
        : '')
      .trim();
    return this.guideText;
  }
}
