// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Getting to know the owner, once, on a new instance.
//
// The state is the daemon's own (meta `onboarding`), so it needs no
// OpenViking and survives /new and restarts. A new Lark instance with workers
// and OpenViking starts `open`; every other one, and every instance that
// already had lines when this arrived, starts `done`. While it is open, the
// owner's lines in their direct chat with the agent, and the task reports that
// answer there, carry the guide; once it is done nothing of it reaches the
// model. It is done when the router says so (onboarding_finish), after a day
// in which the owner wrote nothing there, or when a week passed without their
// first line there.
//
// How it goes is decided once, at the first start, from the role setup seeded
// the soul with (ONBOARDING_SEED_FILE) and from what the owner let it read at
// setup (privacyConsent ownerMessages): the VARIANTS.
// - colleague-scan: an AI colleague that reads the owner's chats as them. One
//   reading task (agent/onboarding-scan.md) learns what they are busy with,
//   and the agent tells them in three messages (agent/onboarding.md). The
//   daemon starts the reading, with the same two lines to the owner either
//   way: when the router says the owner agreed (onboarding_scan), or by
//   itself half an hour after the owner's last direct line (watch()).
// - colleague-tour: an AI colleague that does not read their chats. Nothing
//   is read: it shows how it works, handing a piece of work to a worker while
//   it goes on talking, and how to use it (agent/onboarding-tour.md).
// - qa: a Q&A assistant. It asks what it answers questions about, writes that
//   into its soul (soulWithSubject; a new session takes it), and one reading
//   task (agent/onboarding-qa-scan.md) finds the documents on it, and the
//   messages on it only where the owner lets it read their chats; then it
//   tells the owner what it understood (agent/onboarding-qa.md).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isCompactTools } from './actions/tools.mjs';
import {
  DEFAULT_PROMPT_DIR, OV_SOUL_URI, isLocalSoul, larkMessageReads, normalizePolicyText, readOpenVikingSoul,
  resolveLocalSoulPath, substitutePromptPlaceholders,
} from './conversation-policy.mjs';

const { ROLE_PRESETS } = createRequire(import.meta.url)('../../../deployment-config.cjs');

const STATE_KEY = 'onboarding';
export const ONBOARDING_QUIET_MS = 24 * 60 * 60 * 1000;
// An owner who has not written in the direct chat within a week of setup uses
// the agent elsewhere: it does not start onboarding later.
export const ONBOARDING_START_MS = 7 * 24 * 60 * 60 * 1000;
// The owner's last direct line this long ago, and the reading not started:
// it starts by itself (their tick at setup allowed it). colleague-scan only.
export const ONBOARDING_SCAN_WAIT_MS = 30 * 60 * 1000;
export const SCAN_TITLE = 'Onboarding scan';
// Left in the instance's data directory by setup and the console for its
// first start (writeOnboardingSeed): which role's soul they seeded.
export const ONBOARDING_SEED_FILE = 'onboarding.json';
// A task note is kept to this many characters (TaskManager.create).
const NOTE_CHARS = 400;
const SUBJECT_CHARS = 80;

// Each variant's guide for the router and, where it reads, the reading task's.
export const VARIANTS = Object.freeze({
  'colleague-scan': Object.freeze({ guide: 'onboarding.md', scanGuide: 'onboarding-scan.md', autoScan: true }),
  'colleague-tour': Object.freeze({ guide: 'onboarding-tour.md' }),
  qa: Object.freeze({ guide: 'onboarding-qa.md', scanGuide: 'onboarding-qa-scan.md', subject: true }),
});

// Where the Q&A subject sits in the soul (agent/roles/qa.md). The markers are
// comments: the prompt never shows them (rolePrompt).
export const SUBJECT_START = '<!-- onboarding:subject -->';
export const SUBJECT_END = '<!-- /onboarding:subject -->';

// runtimeTip tells the owner how to choose what the agent runs on: /runtime
// (on Lark a card) for the router and the workers, and a task's own in plain
// words where the instance lets a task choose its worker
// (agents[].taskWorkerChoice; off, the router could not apply that choice,
// actions/tools.mjs WORKER_CHOICE_OFF). `example` names what runs here, as
// "codex+gpt-6.3-astra" (ActionService.workerChoiceExample); none, none is given.
// With the choice it also says what the router does with it
// (ActionService.workerChoiceNote): only the owner's request chooses, and on
// the owner's work clearly heavy or light it picks the model and effort.
export function runtimeTip({ english = false, taskChoice = false, example = '' } = {}) {
  if (english) {
    const base = 'You can choose the agent and model I use in the foreground with /runtime and in the background with /worker';
    if (!taskChoice) return `${base}.`;
    const named = example
      ? `${base}, or name them for one piece of work in plain words, like "use ${example} to look at this MR".`
      : `${base}, or name them for one piece of work in plain words.`;
    return `${named} Only your own naming counts; when work you give me is clearly heavy or light, I also adjust its model and effort myself.`;
  }
  const base = '你可以通过 /runtime 指定前台使用的 agent 和模型，通过 /worker 指定后台使用的 agent 和模型';
  if (!taskChoice) return base;
  const named = example
    ? `${base}，也可以用自然语言给某个任务指定，比如「用 ${example} 看下这个 MR」`
    : `${base}，也可以用自然语言给某个任务单独指定`;
  return `${named}。这种点名只认你本人；你交的活很重或很轻时，我也会自己调模型和档位`;
}

// What the owner is told when the reading starts, in the language of their
// line (Chinese unless it has none), one message each: that it started (a Q&A
// assistant names the subject, and chats only where it may read them), that
// the owner can go on talking meanwhile, and runtimeTip.
export function scanStartLines(text = '', { variant = 'colleague-scan', subject = '', messages = false, taskChoice = false, example = '' } = {}) {
  const english = Boolean(text) && !/[㐀-鿿]/.test(text);
  const tip = runtimeTip({ english, taskChoice, example });
  if (variant === 'qa') {
    return english
      ? [`OK, I'm looking for the documents on ${subject}${messages ? ' and what your chats say about it' : ''}. It takes a few minutes; I'll come back with what I understood 👌`,
        'Meanwhile you can still ask me anything: I talk with you while the reading runs in the background, and /tasks shows what I\'m working on.', tip]
      : [`好，我去找找「${subject}」相关的文档${messages ? '，也看看你聊天里关于它的讨论' : ''}，大概要几分钟，看完来跟你讲讲我的理解 👌`,
        '这段时间你还是可以随时找我问其他问题，我的前后台是分离的，你可以通过 /tasks 命令查看我当前正在运行的任务', tip];
  }
  return english
    ? ['OK, I\'m reading now. It takes a few minutes; I\'ll come back when I\'m done 👌',
      'Meanwhile you can still ask me anything: I talk with you while the reading runs in the background. /tasks shows what I\'m working on, and you can ask me what I can do.', tip]
    : ['好，我开始看了，大概要几分钟，看完来找你 👌',
      '这段时间你还是可以随时找我问其他问题，我的前后台是分离的，你可以通过 /tasks 命令查看我当前正在运行的任务，你也可以问问我我都可以做什么', tip];
}

// Whether a new instance gets to know its owner: on Lark, with workers for
// the work it shows or the reading and OpenViking for what it learns.
// OV_SUPERAGENT_ONBOARDING `off` turns it off; `on` drops the Lark condition
// (a test Connector) and opens it on an instance used before too, at its
// first start with this version (trying it out).
export function onboardingApplies(config) {
  if (config.onboarding === 'off') return false;
  if (config.scheduler !== 'workers' || !config.openVikingConfigPath) return false;
  if (config.onboarding === 'on') return true;
  return config.channel === 'lark';
}

// Which onboarding a new instance gets: the role setup seeded (null when the
// soul was kept, which counts as a colleague) and whether it reads the
// owner's chats as them.
export function onboardingVariant(config, role = null) {
  if (role === 'qa') return 'qa';
  return larkMessageReads(config) === 'owner' ? 'colleague-scan' : 'colleague-tour';
}

// Setup and the console leave the role whose soul they seeded for the new
// instance's first start; the daemon reads it once and removes it.
export function writeOnboardingSeed(dataDir, { role = null } = {}) {
  const file = path.join(dataDir, ONBOARDING_SEED_FILE);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  const seed = { version: 1, role: ROLE_PRESETS.includes(role) ? role : null, createdAt: new Date().toISOString() };
  fs.writeFileSync(temp, `${JSON.stringify(seed)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function takeSeed(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, ONBOARDING_SEED_FILE);
  let seed = null;
  try { seed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  try { fs.rmSync(file, { force: true }); } catch {}
  return seed && typeof seed === 'object' ? seed : null;
}

// The owner's words for what a Q&A assistant answers questions about, as one
// line fit for the soul: no line breaks, code or comment marks.
export function cleanSubject(value) {
  return String(value ?? '').replace(/<!--|-->/g, ' ').replace(/[`\s]+/g, ' ').trim().slice(0, SUBJECT_CHARS).trim();
}

// The soul with the subject in its place: between the markers, or at the end
// in a section of its own when they are gone (a soul written by hand).
export function soulWithSubject(text, subject) {
  const block = `${SUBJECT_START}\nYou answer questions about: ${subject}\n${SUBJECT_END}`;
  const source = String(text ?? '');
  const start = source.indexOf(SUBJECT_START);
  const end = start < 0 ? -1 : source.indexOf(SUBJECT_END, start);
  if (end >= 0) return `${source.slice(0, start)}${block}${source.slice(end + SUBJECT_END.length)}`;
  const base = source.trimEnd();
  return `${base}${base ? '\n\n' : ''}## What you support\n\n${block}\n`;
}

// Writes the subject into the soul where the instance keeps it; resolves
// whether its text changed. `readOV(uri)` gives a stored text whole and
// `writeOV(uri, text)` replaces it. The release's own files are never written.
export async function writeSoulSubject({ config, subject, readOV, writeOV }) {
  const uri = config.soulUri || OV_SOUL_URI;
  if (isLocalSoul(uri)) {
    const file = resolveLocalSoulPath(uri);
    const within = path.relative(DEFAULT_PROMPT_DIR, file);
    if (!within.startsWith('..') && !path.isAbsolute(within)) throw new Error('the soul is a file of the release');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const next = soulWithSubject(text, subject);
    if (next === text) return false;
    fs.writeFileSync(file, next);
    return true;
  }
  const read = await readOpenVikingSoul(uri, readOV, { attempts: 2, delayMs: 300 });
  if (read.unavailable) throw new Error('the soul could not be read');
  const next = soulWithSubject(read.text, subject);
  if (next === read.text) return false;
  await writeOV(read.uri ?? uri, next);
  return true;
}

export class Onboarding {
  constructor({ store, config, clock = Date.now, isOwner = () => false, taskChoice = null, logger = null, recordActivity = () => {} }) {
    Object.assign(this, { store, config, clock, isOwner, taskChoiceSetting: taskChoice, logger, recordActivity });
    this.guides = new Map();
    this.watcher = null;
    this.starting = false;
    // runtimeTip's example, null until findExample has looked.
    this.example = null;
    this.exampleLookup = null;
  }

  // The example runtimeTip names (ActionService.workerChoiceExample), looked
  // up once, by whoever asks first: the daemon once its router has started,
  // so that the tour's guide, read on each owner line, can name it, or the
  // reading's start; '' when none is found.
  findExample(find) {
    this.exampleLookup ??= (async () => {
      try { return String((await find()) ?? ''); } catch { return ''; }
    })().then((example) => {
      this.example = example;
      return example;
    });
    return this.exampleLookup;
  }

  // runtimeTip for this instance, in Chinese like the guides' lines.
  tip() {
    const taskChoice = typeof this.taskChoiceSetting === 'function'
      ? this.taskChoiceSetting() === true
      : this.config.taskWorkerChoice === true;
    return runtimeTip({ taskChoice, example: this.example ?? '' });
  }

  state() {
    return this.store.getMetaJson(STATE_KEY);
  }

  update(fields) {
    const state = { ...this.state(), ...fields };
    this.store.setMetaJson(STATE_KEY, state);
    return state;
  }

  // At daemon start, before any line is taken in: decides once whether this
  // instance gets to know its owner, and how. Setup's seed goes either way.
  init() {
    const seed = takeSeed(this.config.dataDir);
    const existing = this.state();
    if (existing) return existing;
    const now = this.clock();
    const fresh = !this.store.hasHistory();
    const state = (fresh || this.config.onboarding === 'on') && onboardingApplies(this.config)
      ? { status: 'open', variant: onboardingVariant(this.config, seed?.role ?? null), created_at: now }
      : { status: 'done', reason: fresh ? 'not_applicable' : 'existing', created_at: now, finished_at: now };
    this.store.setMetaJson(STATE_KEY, state);
    this.logger?.info('onboarding', { event: 'init', status: state.status, variant: state.variant ?? null, reason: state.reason ?? null });
    return state;
  }

  // A state from before there were variants read the owner's chats.
  variant() {
    const variant = this.state()?.variant;
    return Object.hasOwn(VARIANTS, variant ?? '') ? variant : 'colleague-scan';
  }

  // Whether this onboarding has a reading task, which onboarding_scan starts.
  reads() {
    return Boolean(VARIANTS[this.variant()].scanGuide);
  }

  // Whether onboarding_scan takes the subject it answers questions about.
  asksSubject() {
    return VARIANTS[this.variant()].subject === true;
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
      status: 'OK', metadata: { reason, variant: this.variant() },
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
    this.update({ started_at: state.started_at ?? now, owner_at: now, owner_seq: seq ?? state.owner_seq ?? null });
    return this.notice();
  }

  // The reading has started, as this task.
  scanStarted(taskId) {
    this.update({ scan_task: taskId, scan_at: this.clock() });
    this.logger?.info('onboarding', { event: 'scan_started', task: taskId });
  }

  // What a Q&A assistant answers questions about, as the owner put it.
  subjectSet(subject) {
    this.update({ subject });
    this.logger?.info('onboarding', { event: 'subject_set' });
  }

  // The owner's line the reading starts on by itself, once their last direct
  // line is half an hour old and nobody started it; null until then.
  dueScan() {
    if (!VARIANTS[this.variant()].autoScan || !this.isOpen()) return null;
    const state = this.state();
    if (state.scan_task || !state.owner_seq || !state.owner_at) return null;
    return this.clock() - state.owner_at >= ONBOARDING_SCAN_WAIT_MS ? state.owner_seq : null;
  }

  // Checks every minute while the daemon runs; `start(seq)` starts the
  // reading on that line (ActionService.startOnboardingScanAfterWait). Only
  // a reading the owner's tick at setup allowed starts by itself.
  watch(start, intervalMs = 60_000) {
    this.stop();
    if (this.state()?.status !== 'open' || !VARIANTS[this.variant()].autoScan) return;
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

  // Whether the reading may take in the owner's chats (their tick at setup).
  readsChats() {
    return larkMessageReads(this.config) === 'owner';
  }

  // Rendered scan guide path: substitute tool placeholders into an
  // instance-local copy so the scanning worker sees the active tool names.
  scanGuidePath() {
    const dir = this.config.promptDir || DEFAULT_PROMPT_DIR;
    const variant = this.variant();
    const name = VARIANTS[variant].scanGuide ?? VARIANTS['colleague-scan'].scanGuide;
    const source = path.join(dir, name);
    const compact = isCompactTools(this.config);
    const rendered = substitutePromptPlaceholders(normalizePolicyText(fs.readFileSync(source, 'utf8')), this.config);
    const targetDir = this.config.dataDir || os.tmpdir();
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, name.replace(/\.md$/, compact ? '.compact.md' : '.legacy.md'));
    fs.writeFileSync(target, rendered, 'utf8');
    return target;
  }

  // The reading task's brief: where its guide is, the subject, whether it
  // reads chats, and what the owner said, cut to what a task note keeps.
  scanNote(said = '', { subject = '' } = {}) {
    const variant = this.variant();
    const head = [
      `Follow the onboarding scan guide at ${this.scanGuidePath()}.`,
      ...(variant === 'qa' ? [
        `The subject: ${subject}.`,
        this.readsChats() ? 'Chats: the owner lets you read theirs.' : 'Chats: not allowed; documents only.',
      ] : []),
    ].join(' ');
    const owner = String(said ?? '').trim();
    const lead = ' What the owner said about it: ';
    const room = NOTE_CHARS - head.length - lead.length;
    if (!owner || room < 20) return head;
    return `${head}${lead}${owner.length > room ? `${owner.slice(0, room - 1)}…` : owner}`;
  }

  // The guide on a task report that answers in the owner's direct chat.
  reportHint(origin) {
    if (!origin?.origin_seq || origin.origin_chat_type !== 'p2p' || !this.isOpen()) return '';
    const event = this.store.inboundBySeq(origin.origin_seq);
    if (!event || !this.ownerDirect(event, this.isOwner(event))) return '';
    return this.notice();
  }

  notice() {
    const state = this.state();
    const facts = [];
    if (this.reads()) facts.push(state?.scan_task ? `the reading started as ${state.scan_task}` : 'the reading has not started');
    if (state?.subject) facts.push(`the subject is "${state.subject}"`);
    return [
      `[daemon onboarding] Getting to know the owner is still open on this instance${facts.length ? ` (${facts.join('; ')})` : ''}. Follow this guide in their direct chat:`,
      this.guide(),
      '[/daemon onboarding]',
    ].join('\n');
  }

  guide() {
    const variant = this.variant();
    // The tour's tip on what it runs on goes in fresh: its example may be
    // found after the guide is first read.
    if (this.guides.has(variant)) return this.guides.get(variant).replaceAll('{{RUNTIME_TIP}}', this.tip());
    const dir = this.config.promptDir || DEFAULT_PROMPT_DIR;
    const text = normalizePolicyText(fs.readFileSync(path.join(dir, VARIANTS[variant].guide), 'utf8')).replace(/<!--[\s\S]*?-->\n?/g, '');
    const botOnly = this.config.larkMessageAccess === 'bot';
    const guide = substitutePromptPlaceholders(text, this.config)
      .replaceAll('{{LISTEN_FOCUS}}', this.config.listenJudge
        ? ', `level` "smart" and `focus` = one line on what the owner wants watched there'
        : '')
      // The tour's tip on letting it read their chats, for an owner who can.
      .replace(/^.*\{\{CHAT_READING\}\}.*(?:\n|$)/gm, (line) => (botOnly ? '' : line.replace('{{CHAT_READING}}', '')))
      .replaceAll('{{QA_CHATS}}', this.readsChats()
        ? 'and in their chats only the messages about it (they let you read their chats at setup)'
        : 'and no chat messages: they did not let you read their chats at setup')
      .trim();
    this.guides.set(variant, guide);
    return guide.replaceAll('{{RUNTIME_TIP}}', this.tip());
  }
}
