// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_PROMPT_DIR, rolePresetText, rolePrompt } from '../src/conversation-policy.mjs';
import {
  ONBOARDING_QUIET_MS, ONBOARDING_SCAN_WAIT_MS, ONBOARDING_SEED_FILE, ONBOARDING_START_MS, Onboarding, SUBJECT_END, SUBJECT_START,
  cleanSubject, onboardingApplies, onboardingVariant, runtimeTip, scanStartLines, soulWithSubject, writeOnboardingSeed, writeSoulSubject,
} from '../src/onboarding.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const OWNER = 'ou_owner12345678';
const CONFIG = { channel: 'lark', scheduler: 'workers', openVikingConfigPath: '/ov.json' };

function setup(t, { config = CONFIG, history = false, role = undefined } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'));
  // Setup's seed, in the data directory the daemon starts with.
  if (role !== undefined) writeOnboardingSeed(directory, { role });
  config = { ...config, dataDir: directory };
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  if (history) store.ingest(chatEvent({ messageId: 'om_before12345678', senderId: OWNER }));
  let now = Date.UTC(2026, 11, 16, 6);
  const activities = [];
  const onboarding = new Onboarding({
    store, config, clock: () => now, isOwner: (event) => event.senderId === OWNER,
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
  });
  return { directory, store, onboarding, activities, advance: (ms) => { now += ms; } };
}

const ownerLine = (fields = {}) => chatEvent({ messageId: 'om_owner12345678', chatId: 'oc_dm1234567890', senderId: OWNER, ...fields });

describe('onboarding', () => {
  it('applies to a new Lark instance with workers and OpenViking, whatever it may read', () => {
    assert.equal(onboardingApplies(CONFIG), true);
    assert.equal(onboardingApplies({ ...CONFIG, larkMessageAccess: 'bot' }), true);
    assert.equal(onboardingApplies({ ...CONFIG, privacyConsent: ['ownerDocs'] }), true);
    assert.equal(onboardingApplies({ ...CONFIG, channel: 'weixin' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, channel: 'weixin', onboarding: 'on' }), true);
    assert.equal(onboardingApplies({ ...CONFIG, onboarding: 'off' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, scheduler: 'inbox' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, openVikingConfigPath: '' }), false);
  });

  it('opens once on a new instance', (t) => {
    const { store, onboarding } = setup(t);
    assert.equal(onboarding.init().status, 'open');
    // A later start, now that the database is used, keeps what the first decided.
    store.ingest(ownerLine());
    assert.equal(onboarding.init().status, 'open');
    assert.equal(onboarding.isOpen(), true);
  });

  it('never opens on an instance that was used before or does not apply', (t) => {
    const used = setup(t, { history: true });
    assert.deepEqual([used.onboarding.init().status, used.onboarding.state().reason], ['done', 'existing']);
    assert.equal(used.onboarding.hint(ownerLine(), { owner: true }), '');
    const tryingOut = setup(t, { history: true, config: { ...CONFIG, onboarding: 'on' } });
    assert.equal(tryingOut.onboarding.init().status, 'open', 'on: opened on a used instance, to try it out');
    const inbox = setup(t, { config: { ...CONFIG, scheduler: 'inbox' } });
    assert.deepEqual([inbox.onboarding.init().status, inbox.onboarding.state().reason], ['done', 'not_applicable']);
  });

  it('goes the way the seeded role and the owner\'s chat consent say, decided at the first start', (t) => {
    // role × may it read the owner's chats as them.
    const noChats = { ...CONFIG, privacyConsent: ['ownerDocs'] };
    const botOnly = { ...CONFIG, larkMessageAccess: 'bot' };
    for (const [role, config, variant] of [
      ['colleague', CONFIG, 'colleague-scan'],
      ['colleague', noChats, 'colleague-tour'],
      ['colleague', botOnly, 'colleague-tour'],
      ['qa', CONFIG, 'qa'],
      ['qa', noChats, 'qa'],
      ['qa', botOnly, 'qa'],
      // A kept soul, or an instance setup left nothing for, is a colleague's.
      [null, CONFIG, 'colleague-scan'],
      [undefined, noChats, 'colleague-tour'],
    ]) {
      assert.equal(onboardingVariant(config, role ?? null), variant, `${role} ${JSON.stringify(config)}`);
      const { directory, onboarding } = setup(t, { config, role });
      assert.deepEqual([onboarding.init().status, onboarding.variant()], ['open', variant], `${role}`);
      assert.ok(!fs.existsSync(path.join(directory, ONBOARDING_SEED_FILE)), 'the seed is read once');
    }
    // A seed left on a used instance is removed and changes nothing.
    const used = setup(t, { history: true, role: 'qa' });
    assert.equal(used.onboarding.init().status, 'done');
    assert.ok(!fs.existsSync(path.join(used.directory, ONBOARDING_SEED_FILE)));
    // An unknown role is not kept.
    const odd = setup(t, { role: 'pirate' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(odd.directory, ONBOARDING_SEED_FILE), 'utf8')).role, null);
    assert.equal(odd.onboarding.init().variant, 'colleague-scan');
    // A state from before the variants read the owner's chats.
    const older = setup(t);
    older.store.setMetaJson('onboarding', { status: 'open', created_at: 1 });
    assert.equal(older.onboarding.variant(), 'colleague-scan');
  });

  it('shows a colleague that does not read chats how it works, with no reading to start', async (t) => {
    const { onboarding, advance } = setup(t, { role: 'colleague', config: { ...CONFIG, privacyConsent: ['ownerDocs'] } });
    onboarding.init();
    assert.equal(onboarding.reads(), false);
    const hint = onboarding.hint(ownerLine(), { owner: true, seq: 3 });
    assert.match(hint, /^\[daemon onboarding\] Getting to know the owner is still open on this instance\. Follow this guide/);
    assert.ok(hint.includes('我能一边在后台帮你干活，一边接着陪你聊'), 'the opening lines');
    assert.match(hint, /`task\(action="create"\)`/);
    assert.match(hint, /\*\*更了解你\*\*：.*「其他设置 → 隐私授权」/, 'how to let it read their chats');
    assert.match(hint, /\*\*有人@你\*\*：在我所在的群里，有人@你的消息我也会帮你看/, 'what it does with a group line that @mentions the owner');
    assert.ok(hint.includes(`"${runtimeTip()}"`), 'how to choose what it runs on; no task\'s own choice where the instance turns it off');
    assert.ok(hint.includes('/runtime are fine'), 'the command is not a product term to leave out');
    const choosing = setup(t, { role: 'colleague', config: { ...CONFIG, privacyConsent: ['ownerDocs'], taskWorkerChoice: true } });
    choosing.onboarding.init();
    assert.ok(choosing.onboarding.hint(ownerLine(), { owner: true }).includes(`"${runtimeTip({ taskChoice: true })}"`), 'no example until one is found');
    // The example names what runs here (ActionService.workerChoiceExample), found once.
    assert.equal(await choosing.onboarding.findExample(async () => 'codex+gpt-6.3-astra'), 'codex+gpt-6.3-astra');
    assert.equal(await choosing.onboarding.findExample(async () => 'claude+opus'), 'codex+gpt-6.3-astra');
    assert.ok(choosing.onboarding.hint(ownerLine(), { owner: true })
      .includes(`"${runtimeTip({ taskChoice: true, example: 'codex+gpt-6.3-astra' })}"`));
    const failing = setup(t, { role: 'colleague', config: { ...CONFIG, privacyConsent: ['ownerDocs'], taskWorkerChoice: true } });
    failing.onboarding.init();
    assert.equal(await failing.onboarding.findExample(async () => { throw new Error('no catalogue'); }), '');
    assert.ok(!hint.includes('{{') && !hint.includes('<!--'));
    advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(onboarding.dueScan(), null, 'nothing starts by itself');
    // On a bot-only instance there is no reading of their chats to offer.
    const botOnly = setup(t, { role: 'colleague', config: { ...CONFIG, larkMessageAccess: 'bot' } });
    botOnly.onboarding.init();
    const bot = botOnly.onboarding.hint(ownerLine(), { owner: true });
    assert.ok(bot.includes('**拉我进群**'));
    assert.ok(bot.includes('**有人@你**'), 'the owner is known on a bot-only instance too');
    assert.ok(!bot.includes('更了解你'));
  });

  it('asks a Q&A assistant what it answers for, and reads chats on it only where the owner allowed', (t) => {
    const { directory, onboarding, advance } = setup(t, { role: 'qa' });
    onboarding.init();
    assert.equal(onboarding.asksSubject(), true);
    const hint = onboarding.hint(ownerLine(), { owner: true, seq: 5 });
    assert.match(hint, /\(the reading has not started\)/);
    assert.ok(hint.includes('我主要负责哪个产品或项目的答疑？'), 'the opening question');
    assert.ok(hint.includes('only the messages about it (they let you read their chats at setup)'));
    assert.ok(!hint.includes('{{') && !hint.includes('<!--'));
    advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(onboarding.dueScan(), null, 'the reading needs the subject: it never starts by itself');
    onboarding.subjectSet('OpenViking');
    assert.match(onboarding.notice(), /\(the reading has not started; the subject is "OpenViking"\)/);
    const guide = path.join(directory, 'onboarding-qa-scan.compact.md');
    assert.equal(onboarding.scanNote('文档在 wiki', { subject: 'OpenViking' }),
      `Follow the onboarding scan guide at ${guide}. The subject: OpenViking. Chats: the owner lets you read theirs. What the owner said about it: 文档在 wiki`);
    // What the owner said is cut to what a task note keeps.
    const long = onboarding.scanNote('长'.repeat(500), { subject: 'OpenViking' });
    assert.equal(long.length, 400);
    assert.ok(long.endsWith('长…'));

    const docsOnly = setup(t, { role: 'qa', config: { ...CONFIG, privacyConsent: ['ownerDocs'] } });
    docsOnly.onboarding.init();
    assert.ok(docsOnly.onboarding.hint(ownerLine(), { owner: true }).includes('and no chat messages: they did not let you read their chats at setup'));
    assert.match(docsOnly.onboarding.scanNote('', { subject: 'X' }), /Chats: not allowed; documents only\.$/);
  });

  it('keeps the subject in the soul between its markers, as one clean line', async (t) => {
    assert.equal(cleanSubject('  Open`Viking`\n<!-- 火山版 -->  '), 'Open Viking 火山版');
    assert.equal(cleanSubject('x'.repeat(100)).length, 80);
    const preset = rolePresetText('qa');
    assert.ok(preset.includes(SUBJECT_START) && preset.includes(SUBJECT_END), 'the Q&A preset has its place');
    assert.match(rolePrompt({ soulText: preset }), /What you answer questions about is not set yet: ask the owner privately\./);
    const written = soulWithSubject(preset, 'OpenViking 火山版');
    assert.match(rolePrompt({ soulText: written }), /You answer questions about: OpenViking 火山版\n/);
    assert.doesNotMatch(rolePrompt({ soulText: written }), /not set yet/);
    assert.equal(soulWithSubject(written, 'OpenViking 火山版'), written, 'the same subject changes nothing');
    assert.equal(written.split(SUBJECT_START).length, 2, 'replaced in place, once');
    const corrected = soulWithSubject(written, 'OpenViking');
    assert.ok(corrected.includes('You answer questions about: OpenViking\n') && !corrected.includes('火山版'));
    // A soul written by hand gets a section of its own at the end.
    assert.equal(soulWithSubject('# SOUL.md\n\nBe brief.\n', 'X'),
      `# SOUL.md\n\nBe brief.\n\n## What you support\n\n${SUBJECT_START}\nYou answer questions about: X\n${SUBJECT_END}\n`);

    // Where the soul is kept: a local file, or OpenViking.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-soul-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'SOUL.md');
    fs.writeFileSync(file, preset);
    assert.equal(await writeSoulSubject({ config: { soulUri: file }, subject: 'X' }), true);
    assert.equal(fs.readFileSync(file, 'utf8'), soulWithSubject(preset, 'X'));
    assert.equal(await writeSoulSubject({ config: { soulUri: file }, subject: 'X' }), false);
    await assert.rejects(writeSoulSubject({ config: { soulUri: path.join(DEFAULT_PROMPT_DIR, 'SOUL.md') }, subject: 'X' }), /a file of the release/);
    const stored = new Map([['viking://~/SOUL.md', preset]]);
    const writes = [];
    const ov = {
      readOV: async (uri) => {
        if (!stored.has(uri)) throw Object.assign(new Error('missing'), { httpStatus: 404 });
        return stored.get(uri);
      },
      writeOV: async (uri, text) => { writes.push(uri); stored.set(uri, text); },
    };
    assert.equal(await writeSoulSubject({ config: {}, subject: 'Y', ...ov }), true);
    assert.deepEqual(writes, ['viking://~/SOUL.md']);
    assert.ok(stored.get('viking://~/SOUL.md').includes('You answer questions about: Y'));
    // Only at the older place: it is written there.
    stored.clear();
    stored.set('viking://~/memories/soul.md', 'old soul');
    assert.equal(await writeSoulSubject({ config: {}, subject: 'Z', ...ov }), true);
    assert.equal(writes.at(-1), 'viking://~/memories/soul.md');
    await assert.rejects(writeSoulSubject({ config: {}, subject: 'Z', readOV: async () => { throw Object.assign(new Error('down'), { httpStatus: 503 }); }, writeOV: ov.writeOV }),
      /could not be read/);
  });

  it('carries the guide on the owner\'s direct lines only, while it is open', (t) => {
    const { onboarding } = setup(t);
    onboarding.init();
    assert.equal(onboarding.hint(ownerLine({ senderId: 'ou_lisi' }), { owner: false }), '');
    assert.equal(onboarding.hint(ownerLine({ chatType: 'group' }), { owner: true }), '');
    assert.equal(onboarding.hint(ownerLine({ source: 'slack', connectorInstance: 'slack' }), { owner: true }), '', 'not on the main IM');
    const hint = onboarding.hint(ownerLine(), { owner: true });
    assert.match(hint, /^\[daemon onboarding\] Getting to know the owner is still open on this instance \(the reading has not started\)\. Follow this guide/);
    assert.ok(hint.includes('要不要我花上几分钟看看你最近在做什么？'), 'the opening question');
    // Any group line that @mentions the owner wakes it (listen.mjs owner_mention): the third message says so.
    assert.ok(hint.includes('另外，只要是我在的群，有人@你的消息我也会帮你看'), 'what it does with a group line that @mentions the owner');
    assert.ok(!hint.includes('{{'), 'every placeholder filled');
    assert.ok(!hint.includes('<!--'), 'no comment');
    assert.match(hint, /\[\/daemon onboarding\]$/);
    assert.ok(onboarding.state().started_at, 'the first such line starts it');
  });

  it('starts the reading by itself half an hour after the owner\'s last direct line, once, on that line', async (t) => {
    const { directory, onboarding, advance } = setup(t);
    onboarding.init();
    assert.equal(onboarding.dueScan(), null, 'the owner has not written yet');
    onboarding.hint(ownerLine(), { owner: true, seq: 7 });
    advance(ONBOARDING_SCAN_WAIT_MS - 1);
    assert.equal(onboarding.dueScan(), null);
    onboarding.hint(ownerLine(), { owner: true, seq: 9 });
    advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(onboarding.dueScan(), 9, 'on their last line');
    const started = [];
    await onboarding.checkScan(async (seq) => { started.push(seq); onboarding.scanStarted('t3'); });
    await onboarding.checkScan(async (seq) => { started.push(seq); });
    assert.deepEqual(started, [9], 'once');
    assert.equal(onboarding.state().scan_task, 't3');
    assert.match(onboarding.hint(ownerLine(), { owner: true, seq: 10 }), /\(the reading started as t3\)/);
    assert.equal(onboarding.scanNote('别看家里群'), `Follow the onboarding scan guide at ${path.join(directory, 'onboarding-scan.compact.md')}. What the owner said about it: 别看家里群`);
    // Finished, nothing starts.
    const declined = setup(t);
    declined.onboarding.init();
    declined.onboarding.hint(ownerLine(), { owner: true, seq: 4 });
    declined.onboarding.finish('finished');
    declined.advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(declined.onboarding.dueScan(), null);
  });

  it('tells the owner the reading started in the language of their line', () => {
    assert.equal(scanStartLines('好')[0], '好，我开始看了，大概要几分钟，看完来找你 👌');
    assert.match(scanStartLines('好')[1], /\/tasks/);
    assert.match(scanStartLines('sure, go ahead')[0], /^OK, I'm reading now/);
    assert.equal(scanStartLines('')[0], scanStartLines('好')[0]);
    // A Q&A assistant names the subject, and chats only where it reads them.
    assert.equal(scanStartLines('OpenViking', { variant: 'qa', subject: 'OpenViking', messages: false })[0],
      'OK, I\'m looking for the documents on OpenViking. It takes a few minutes; I\'ll come back with what I understood 👌');
    assert.equal(scanStartLines('负责 OpenViking', { variant: 'qa', subject: 'OpenViking', messages: true })[0],
      '好，我去找找「OpenViking」相关的文档，也看看你聊天里关于它的讨论，大概要几分钟，看完来跟你讲讲我的理解 👌');
    assert.match(scanStartLines('负责 OpenViking', { variant: 'qa', subject: 'OpenViking' })[1], /\/tasks/);
    // A third message: how to choose what it runs on. A task's own choice in
    // plain words where the instance lets a task choose its worker, with an
    // example of what runs here when one is found, and what setup's switch
    // used to say: only the owner's choice counts, and work clearly heavy or
    // light gets its model and effort from the router (service.mjs
    // workerChoiceNote).
    assert.equal(scanStartLines('好').length, 3);
    assert.equal(scanStartLines('好')[2], '你可以通过 /runtime 指定前台使用的 agent 和模型，通过 /worker 指定后台使用的 agent 和模型');
    assert.equal(scanStartLines('好', { taskChoice: true, example: 'codex+gpt-6.3-astra' })[2],
      '你可以通过 /runtime 指定前台使用的 agent 和模型，通过 /worker 指定后台使用的 agent 和模型，也可以用自然语言给某个任务指定，比如「用 codex+gpt-6.3-astra 看下这个 MR」。这种点名只认你本人；你交的活很重或很轻时，我也会自己调模型和档位');
    assert.equal(scanStartLines('好', { taskChoice: true })[2],
      '你可以通过 /runtime 指定前台使用的 agent 和模型，通过 /worker 指定后台使用的 agent 和模型，也可以用自然语言给某个任务单独指定。这种点名只认你本人；你交的活很重或很轻时，我也会自己调模型和档位');
    assert.equal(scanStartLines('负责 OpenViking', { variant: 'qa', subject: 'OpenViking' })[2], runtimeTip());
    assert.equal(scanStartLines('sure, go ahead', { taskChoice: true, example: 'claude+opus' })[2],
      'You can choose the agent and model I use in the foreground with /runtime and in the background with /worker, or name them for one piece of work in plain words, like "use claude+opus to look at this MR". Only your own naming counts; when work you give me is clearly heavy or light, I also adjust its model and effort myself.');
    assert.equal(scanStartLines('sure, go ahead', { taskChoice: true })[2],
      'You can choose the agent and model I use in the foreground with /runtime and in the background with /worker, or name them for one piece of work in plain words. Only your own naming counts; when work you give me is clearly heavy or light, I also adjust its model and effort myself.');
    assert.equal(scanStartLines('sure, go ahead')[2], 'You can choose the agent and model I use in the foreground with /runtime and in the background with /worker.');
  });

  it('names the judge\'s focus only where a judge is set up', (t) => {
    const plain = setup(t);
    plain.onboarding.init();
    assert.ok(!plain.onboarding.hint(ownerLine(), { owner: true }).includes('focus'));
    const judged = setup(t, { config: { ...CONFIG, listenJudge: { api: 'openai', model: 'm' } } });
    judged.onboarding.init();
    assert.match(judged.onboarding.hint(ownerLine(), { owner: true }), /`level` "smart" and `focus`/);
  });

  it('ends after a day without a word from the owner, or when the router finishes it', (t) => {
    const { onboarding, advance, activities } = setup(t);
    onboarding.init();
    advance(3 * ONBOARDING_QUIET_MS);
    assert.equal(onboarding.isOpen(), true, 'not started yet: nothing to wait for');
    assert.ok(onboarding.hint(ownerLine(), { owner: true }));
    advance(ONBOARDING_QUIET_MS - 1);
    assert.ok(onboarding.hint(ownerLine(), { owner: true }), 'each owner line keeps it going');
    advance(ONBOARDING_QUIET_MS + 1);
    assert.equal(onboarding.hint(ownerLine(), { owner: true }), '');
    assert.deepEqual([onboarding.state().status, onboarding.state().reason], ['done', 'quiet']);
    assert.equal(activities.at(-1).kind, 'onboarding.finished');

    const other = setup(t);
    other.onboarding.init();
    assert.equal(other.onboarding.finish('finished'), true);
    assert.equal(other.onboarding.finish('finished'), false, 'once');
    assert.equal(other.onboarding.hint(ownerLine(), { owner: true }), '');
    assert.equal(other.onboarding.init().status, 'done', 'a restart does not open it again');
  });

  it('does not start a week after setup when the owner never wrote in the direct chat', (t) => {
    const { onboarding, advance } = setup(t);
    onboarding.init();
    advance(ONBOARDING_START_MS + 1);
    assert.equal(onboarding.hint(ownerLine(), { owner: true }), '');
    assert.deepEqual([onboarding.state().status, onboarding.state().reason], ['done', 'not_started']);
  });

  it('carries the guide on a task report that answers the owner\'s direct chat', (t) => {
    const { onboarding, store } = setup(t);
    onboarding.init();
    const owner = store.ingest(ownerLine()).inbound;
    const other = store.ingest(ownerLine({ messageId: 'om_lisi123456789', chatId: 'oc_lisi12345678', senderId: 'ou_lisi' })).inbound;
    assert.match(onboarding.reportHint({ origin_seq: owner.seq, origin_chat_type: 'p2p' }), /^\[daemon onboarding\]/);
    assert.equal(onboarding.reportHint({ origin_seq: other.seq, origin_chat_type: 'p2p' }), '');
    onboarding.finish('finished');
    assert.equal(onboarding.reportHint({ origin_seq: owner.seq, origin_chat_type: 'p2p' }), '');
  });
});

describe('reloading the soul onboarding wrote', () => {
  function daemonWith(transition) {
    const calls = [];
    const warnings = [];
    const daemon = {
      logger: { ...logger, warn: (message) => warnings.push(message) },
      shuttingDown: false,
      agentRuntime: {
        whenIdle: async () => { calls.push('idle'); },
        transition: async (request) => { calls.push(request.kind); return transition(daemon); },
      },
      reloadSoulWhenIdle: PersonalAgentDaemon.prototype.reloadSoulWhenIdle,
    };
    return { daemon, calls, warnings };
  }

  it('waits for an idle router, asks again when a turn started meanwhile, and reads a change made during a reload', async () => {
    const results = [{ ok: false, reason: 'busy' }, { ok: true }, { ok: true, unchanged: true }];
    const { daemon, calls } = daemonWith((self) => {
      // The subject corrected while the second reload runs.
      if (results.length === 2) self.reloadSoulWhenIdle();
      return results.shift();
    });
    const first = daemon.reloadSoulWhenIdle();
    assert.equal(daemon.reloadSoulWhenIdle(), first, 'one at a time');
    await first;
    assert.deepEqual(calls, ['idle', 'reload-soul', 'idle', 'reload-soul', 'idle', 'reload-soul']);
    assert.equal(daemon.soulReload, null);
  });

  it('stops for a shutdown and keeps a failed reload to the log', async () => {
    const stopping = daemonWith(() => ({ ok: true }));
    stopping.daemon.agentRuntime.whenIdle = async () => { stopping.daemon.shuttingDown = true; };
    await stopping.daemon.reloadSoulWhenIdle();
    assert.deepEqual(stopping.calls, []);
    const failing = daemonWith(() => { throw new Error('replacement failed'); });
    await failing.daemon.reloadSoulWhenIdle();
    assert.deepEqual(failing.warnings, ['soul_reload_failed']);
    assert.equal(failing.daemon.soulReload, null);
  });
});
