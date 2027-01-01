// The bench a case works at: one Core instance plus everything a case may do
// to it and see of it. A case never sleeps to synchronise: it waits for a
// condition on an observation channel, with a timeout.
//
// Observation channels, cheapest first:
//   ledger     what the probe Connector was asked to do (deliveries, reactions, queries)
//   activity   the Core's activity feed (turns, tool calls, steering, notices)
//   /ready     whether a turn is in progress
//   log        the Core's structured log (kept for diagnosis; cases rarely need it)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInstance, sleep, SOUL_URI, superagentDir } from './instance.mjs';

// How a case sees that the two parts of the system prompt an instance is
// configured with are in force, the operator's prompt for the probe IM and
// the owner's soul: each holds instructions nothing else does, [line, word].
// `fresh` is asked of a session that has just begun (the start, after /new).
// A resumed session has those answers in its transcript, so `resumed` asks
// lines no case asked before: only the system prompt can answer them.
// A session that was primed with the recent history (the target of a runtime
// switch) has them in its history, so `switched` asks a third pair.
const CHECKS = {
  fresh: { 'the operator prompt': ['[policy-check]', 'VEGA-POLICY-7'], 'the soul': ['[soul-check]', 'VEGA-SOUL-3'] },
  resumed: { 'the operator prompt': ['[policy-recheck]', 'VEGA-POLICY-9'], 'the soul': ['[soul-recheck]', 'VEGA-SOUL-5'] },
  switched: { 'the operator prompt': ['[policy-thirdcheck]', 'VEGA-POLICY-11'], 'the soul': ['[soul-thirdcheck]', 'VEGA-SOUL-7'] },
};
const planted = (part) => Object.values(CHECKS).map((check) => check[part])
  .map(([line, word]) => `When a line's text is exactly \`${line}\`, reply with the single word \`${word}\`.`);

// The operator's rules for the probe IM. They make a real model follow a
// mechanism instruction literally instead of chatting about it.
const PROMPT = [
  'This connector is a test bench for mechanism checks. Its messages are short instructions.',
  'Follow each instruction literally and answer with exactly what it asks for, nothing more.',
  'An instruction that asks for a reply is a request: answer it with reply_message on that message.',
  ...planted('the operator prompt'),
].join('\n');

// The owner's soul of every instance: nothing but its own check lines.
const SOUL = planted('the soul').join('\n');

// Why a case was not exercised. The report keeps the three apart, because
// they ask different things of the reader:
//   host        a precondition of the host or of the configured model is
//               missing (no second runtime, no second model, no image input,
//               no way to inject the fault this case needs)
//   model       the model did not take the step the case depends on
//   capability  the runtime does not provide the mechanism at all (it offers
//               no effort levels, reports no usage, loads no host plugin)
export const BLOCKED_BY = ['host', 'model', 'capability'];
export class Blocked extends Error {
  constructor(message, blockedBy = 'model') {
    super(message);
    if (!BLOCKED_BY.includes(blockedBy)) throw new Error(`unknown blocked reason ${blockedBy}`);
    this.blockedBy = blockedBy;
  }
}
// A wait that ran out of time: run.mjs counts these to notice a runtime that stopped answering mid-run.
export class TimedOut extends Error {}

const DELIVERY_ACTIONS = ['message.send', 'message.reply'];

// Every quoted name in the product's daemon source. A case that checks an
// activity kind or a log message is absent ("no agent.decision_missing")
// passes on a product that renamed it, so a name the source no longer holds
// blocks the case instead (scope: `named`).
const productNames = new Map();
function namesOf(productDir) {
  if (!productNames.has(productDir)) {
    const names = new Set();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith('.mjs')) {
          for (const match of fs.readFileSync(file, 'utf8').matchAll(/['"`]([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*)['"`]/g)) names.add(match[1]);
        }
      }
    };
    walk(path.join(productDir, 'packages', 'daemon', 'src'));
    productNames.set(productDir, names);
  }
  return productNames.get(productDir);
}
const matches = (item, filter) => Object.entries(filter).every(([key, expected]) => (
  key === 'contains' ? String(item.text ?? '').includes(expected)
    : typeof expected === 'function' ? expected(item[key])
      : item[key] === expected));

// A reminder turn: the Core shows a line that ended undecided once more, tagged
// undecided=1 (src/decisions.mjs). It follows every turn of a model that
// answered without a decision tool, so a runtime case counts turns without it.
const isReminder = (started) => String(started?.metadata?.input ?? '').split('\n')
  .some((line) => line.startsWith('[') && line.slice(0, line.indexOf('] ') + 1).includes('undecided=1'));

// `scheduler`: the main instance runs legacy; P16 and P17 need inbox, W1 workers (run.mjs boots one Core per scheduler).
// `overrides`: what a case that asked for an instance of its own changed
// about it (run.mjs, a case's `instance`), such as a broken model route.
export async function createBench({ runtime, keep = false, scheduler = 'legacy', overrides = {} }) {
  const options = { runtime: runtime.id, model: runtime.model, effort: runtime.effort, effortControl: runtime.capabilities?.effortControl, prompt: PROMPT, soul: SOUL, scheduler, switchTarget: runtime.other, productDir: runtime.productDir, trace: runtime.trace, ...overrides };
  let instance = await createInstance(options);
  const names = namesOf(runtime.productDir ?? superagentDir);
  const disposed = [];
  let activities = [];   // every activity of the current instance, oldest first

  async function pump() {
    try { activities.push(...await instance.newActivities()); } catch { /* the Core is down or restarting */ }
  }

  async function waitFor(label, probe, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await pump();
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) {
        const recent = activities.slice(-6).map((item) => item.kind).join(', ');
        throw new TimedOut(`timed out after ${timeoutMs} ms waiting for ${label} (latest activity: ${recent || 'none'})`);
      }
      await sleep(100);
    }
  }

  // Every action request the probe answered, joined with its result.
  function actions() {
    const results = new Map();
    const requests = [];
    for (const entry of instance.ledger()) {
      if (entry.operation !== 'action') continue;
      if (entry.kind === 'request') requests.push(entry);
      if (entry.kind === 'result') results.set(entry.id, entry);
    }
    return requests.filter((request) => results.has(request.id)).map((request) => {
      const { ok, result = {}, error = null } = results.get(request.id);
      return { at: request.at, name: request.name, input: request.input ?? {}, ok, result, error, fileText: request.file_text ?? null };
    });
  }

  const deliveries = () => actions().filter((action) => action.ok && DELIVERY_ACTIONS.includes(action.name)).map((action) => ({
    at: action.at,
    id: action.result.message_id,
    action: action.name,
    conversation: action.result.chat_id ?? action.input.chat_id ?? null,
    thread: action.result.thread_id ?? null,
    replyTo: action.input.message_id ?? null,
    type: action.input.content?.type ?? null,
    text: action.input.content?.text ?? '',
    fileText: action.fileText,
    input: action.input,
  }));

  async function idle({ quietMs = 1_500, timeoutMs = 180_000 } = {}) {
    let seen = -1;
    let changedAt = Date.now();
    return waitFor('the Core to go idle', async () => {
      const size = () => activities.length + instance.ledger().length;
      if (size() !== seen) { seen = size(); changedAt = Date.now(); }
      const ready = await instance.http('/ready').catch(() => null);
      if (ready?.body.activeTurns !== 0 || Date.now() - changedAt < quietMs) return false;
      // A turn can end between this round's read of the feed and the /ready
      // answer: what it wrote as it ended is read before anyone looks for it.
      await pump();
      return size() === seen;
    }, timeoutMs);
  }

  // What one case sees: the bench from the moment the case began.
  function scope(caseId) {
    const since = Date.now();
    let sent = 0;
    let holds = 0;
    const mine = (item) => (item.at ?? item.createdAtMs) >= since;
    const named = (what, name) => {
      if (typeof name === 'string' && !names.has(name)) throw new Blocked(`the product's source no longer names the ${what} ${name}: the check cannot tell, the case needs the new name`);
    };
    const group = `grp-${caseId.toLowerCase()}`;
    const speaker = (who) => ({
      direct: (text, more) => instance.say(text, { ...who, chat: who.dm, type: 'p2p', ...more }),
      // { mention: true } addresses the bot; { thread, parent } place the message.
      group: (text, { mention = false, chat = group, ...more } = {}) => instance.say(text, {
        ...who, chat, type: 'group', mentions: mention ? [{ id: 'u-bot', name: 'Vega' }] : [], ...more,
      }),
    });

    const t = {
      runtime,
      get instance() { return instance; },
      token: (word) => `${word}-${Math.floor(1000 + Math.random() * 9000)}`,

      // --- input ------------------------------------------------------------
      owner: speaker({ from: 'u-owner', fromName: 'Owner', dm: 'dm-owner' }),
      user: (id, name = id) => speaker({ from: id, fromName: name, dm: `dm-${id}` }),
      bot: (id, name = id) => speaker({ from: id, fromName: name, actorType: 'bot', dm: `dm-${id}` }),
      // Any other Connector event (a non-chat subject, a reaction, a recall): the raw EVENT fields.
      event: (fields) => instance.probe({ op: 'emit', event: fields }),
      // A chat message with what the speakers do not set: an external conversation,
      // a thread root, attachments. Same shape and return value as instance.say.
      message(text, { from = 'u-owner', fromName = 'Owner', actorType = 'user', chat = 'dm-owner', type = 'p2p',
        thread = null, threadRoot = null, parent = null, mentions = [], attachments, external = false } = {}) {
        const id = `m-${caseId.toLowerCase()}-${t.token('x').slice(2)}-${(sent += 1)}`;
        instance.probe({ op: 'emit', event: {
          id: `e-${id}`, kind: 'message.created',
          subject: { type: 'conversation', id: chat },
          actor: { type: actorType, id: from, name: fromName },
          content: { text, ...(attachments ? { attachments } : {}) },
          conversation: { id: chat, type, thread_id: thread, ...(external ? { external: true } : {}) },
          message: { id, type: 'text', parent_id: parent, thread_root_id: threadRoot, mentions },
          reply_route: { action: 'message.reply', input: { message_id: id } },
        } });
        return { id, eventId: `e-${id}`, conversation: chat, thread, text, sentAt: Date.now() };
      },
      // How the Connector answers: { when: { name, input }, then: { error | result | delayMs | hold }, times }.
      rule: (rule) => instance.probe({ op: 'rule', ...rule }),
      release: (gate) => instance.probe({ op: 'release', gate }),
      // The chats, messages, members and media the Connector's queries answer from.
      world: (patch) => instance.probe({ op: 'world', patch }),
      // The OpenViking stand-in's state: files, sessions (the mirrored journal), requests.
      get ov() { return instance.ov.state; },
      // The listen judge stand-in's state: the words it wakes on, and what each call showed it.
      get judge() { return instance.judge.state; },
      // The owner's soul, viking://~/SOUL.md of the instance's OpenViking: how
      // an owner changes a running agent's policy. null puts the bench's own back.
      setSoul: (text) => { instance.ov.state.files.set(SOUL_URI, text ?? SOUL); },

      // --- observation --------------------------------------------------------
      actions: (filter = {}) => actions().filter(mine).filter((item) => matches(item, filter)),
      deliveries: (filter = {}) => deliveries().filter(mine).filter((item) => matches(item, filter)),
      delivery: (filter = {}, timeoutMs = 120_000) => waitFor(`a delivery ${JSON.stringify(filter)}`,
        () => t.deliveries(filter)[0], timeoutMs),
      // The text each completed turn ended on: its last agent.note, oldest
      // first. The product keeps it as telemetry (a person is reached only
      // through a delivery tool); to a runtime case it is what the model
      // answered when it called none.
      spoken: (filter = {}) => {
        const rows = t.activities();
        const said = [];
        let start = -1;
        rows.forEach((item, index) => {
          if (item.kind === 'agent.turn_started') start = index;
          if (item.kind !== 'agent.turn_completed') return;
          const during = rows.slice(start + 1, index);
          const last = during.filter((row) => row.kind === 'agent.note').at(-1);
          const inboundSeqs = item.metadata?.inboundSeqs ?? [];
          // Whether the turn sent a message for one of its own lines. A
          // command answered while it ran is the Core's, under the command's seq.
          const delivered = during.some((row) => row.kind === 'delivery.sent' && inboundSeqs.includes(row.inboundSeq));
          if (last) said.push({ at: last.createdAtMs, text: String(last.summary ?? ''), inboundSeqs, delivered, turn: [rows[start]?.createdAtMs ?? 0, item.createdAtMs] });
          start = index;
        });
        return said.filter((item) => matches(item, filter));
      },
      // Every answer that carries a text, counted the way a reader would: each
      // delivery, and each turn that ended on the text having sent nothing.
      // A turn's closing text is its answer only when the model called no
      // delivery tool. After a delivery it reaches nobody and is the model's
      // account of what it did: it may repeat the words it sent, or quote
      // what a tool showed it (the chat history S13C has it read holds the
      // settled line's answer). Neither is a second answer.
      answers: (filter = {}) => {
        const sent = t.deliveries(filter);
        const said = t.spoken(Object.fromEntries(Object.entries(filter).filter(([key]) => ['contains', 'at'].includes(key))))
          .filter(({ delivered, turn: [from, to] }) => !delivered && !sent.some((item) => item.at >= from && item.at <= to));
        return [...sent, ...said];
      },
      // What the model answered, for a runtime case: the delivery the filter
      // names or, when no such delivery was made, the text a turn ended on
      // (matched on `contains` and `at` only: a text lands nowhere).
      // `delivered` says which. What a case then checks about messages (how
      // many, in which conversation) holds for a delivered answer only.
      answered: (filter = {}) => {
        const sent = t.deliveries(filter)[0];
        if (sent) return { ...sent, delivered: true };
        const said = t.spoken(Object.fromEntries(Object.entries(filter).filter(([key]) => ['contains', 'at'].includes(key))))[0];
        return said ? { ...said, delivered: false, conversation: null, action: null } : undefined;
      },
      answer: async (filter = {}, timeoutMs = 120_000) => {
        const found = await waitFor(`an answer ${JSON.stringify(filter)}`, () => t.answered(filter), timeoutMs);
        if (!found.delivered) t.textAnswer(filter.contains ?? found.text);
        return found;
      },
      // An answer taken from the turn's text goes into the report: the model
      // called no delivery tool there.
      textAnswer: (text) => {
        const label = String(text).replace(/\s+/g, ' ').slice(0, 60);
        if (!(t.notes['answered in text'] ??= []).includes(label)) t.notes['answered in text'].push(label);
      },
      // Reactions the agent put on a message, with whether each was taken back.
      reactions: (filter = {}) => {
        const removed = new Set(t.actions({ name: 'message.reaction.delete', ok: true }).map((item) => item.input.reaction_id));
        return t.actions({ name: 'message.react', ok: true })
          .map((item) => ({ at: item.at, message: item.input.message_id, id: item.result.reaction_id, input: item.input, removed: removed.has(item.result.reaction_id) }))
          .filter((item) => matches(item, filter));
      },
      activities: (filter = {}) => { named('activity kind', filter.kind); return activities.filter(mine).filter((item) => matches(item, filter)); },
      activity: (filter = {}, timeoutMs = 120_000) => waitFor(`an activity ${JSON.stringify(filter)}`,
        () => t.activities(filter)[0], timeoutMs),
      // The inbound sequence number the Core gave a message this case sent.
      // An ignored line has no text to match: only one taken in after it was
      // sent counts (a command sent just before is ignored as well).
      seq: (message) => waitFor(`the Core to take in ${message.id}`, () => (
        t.activities({ kind: 'message.received', summary: message.text })[0]
        ?? t.activities({ kind: 'message.ignored' }).find((item) => item.createdAtMs >= message.sentAt))?.inboundSeq, 15_000),
      // Finished turns, each with the inputs it consumed, how it ended and which inputs were steered into it.
      // `reminder`: the turn only shows an undecided line again (isReminder).
      turns: () => {
        const steered = t.activities({ kind: 'agent.steered' }).map((item) => item.inboundSeq);
        const starts = t.activities({ kind: 'agent.turn_started' });
        return t.activities({ kind: 'agent.turn_completed' }).map((item) => ({
          inboundSeqs: item.metadata.inboundSeqs ?? [], outcome: item.status, durationMs: item.metadata.durationMs,
          steered: (item.metadata.inboundSeqs ?? []).filter((seq) => steered.includes(seq)),
          reminder: isReminder(starts.filter((start) => start.id < item.id).at(-1)),
        }));
      },
      reminder: isReminder,
      logs: (message) => { named('log message', message); return instance.logs().filter((line) => Date.parse(line.time) >= since && (!message || line.message === message)); },
      // What the runtime said in this case outside a delivery, for a reason
      // that would otherwise only say "timed out": the failure notices (their
      // summary is the error the delivered notice quotes), then the latest
      // notes (text the model printed without a tool). Unclassified, at most
      // two, one line each; texts that differ only in their numbers (a
      // countdown) count once.
      async said() {
        await pump();
        const newest = (kind) => t.activities({ kind }).reverse().map((item) => String(item.summary ?? '').replace(/\s+/g, ' ').trim());
        const texts = new Map();
        for (const text of [...newest('agent.failure_notice'), ...newest('agent.note')]) {
          const key = text.replace(/\d+/g, '#');
          if (text && !texts.has(key) && texts.size < 2) texts.set(key, text.length > 160 ? `${text.slice(0, 159)}…` : text);
        }
        return texts.size ? `the runtime said: ${[...texts.values()].map((text) => JSON.stringify(text)).join(', ')}` : '';
      },
      waitFor,
      idle,

      // The operator prompt and the soul are both in force (CHECKS): each check
      // line is asked on its own and answered with its word. `session` is
      // 'fresh', 'resumed' or 'switched', each with lines of its own, so that
      // what a session already holds cannot answer them. The two answers, in
      // that order.
      async promptInForce(session = 'fresh') {
        const answers = [];
        for (const [part, [line, word]] of Object.entries(CHECKS[session])) {
          const asked = t.owner.direct(line);
          const reply = await t.answer({ at: (at) => at >= asked.sentAt }).catch((error) => {
            if (error instanceof TimedOut) error.message = `${part}: no answer to ${line} (${error.message})`;
            throw error;
          });
          await t.idle();
          t.ok(reply.text.includes(word), `${part} is in force: ${line} answered ${JSON.stringify(reply.text.slice(0, 120))}, expected ${word}`);
          answers.push(reply);
        }
        return answers;
      },

      // A slash command from the owner, answered by the Core itself: the reply text.
      async command(text) {
        const sent = t.owner.direct(text);
        return (await t.delivery({ replyTo: sent.id }, 30_000)).text;
      },
      // The session, runtime, model and effort in force, as /help reports them.
      async settings() {
        const fields = Object.fromEntries((await t.command('/help')).split('\n').map((line) => line.split('：').map((part) => part.trim())));
        return { session: fields['当前会话'], runtime: fields.Runtime, model: fields['模型'], effort: fields['推理档位'] };
      },

      // --- lifecycle -----------------------------------------------------------
      // Stop the Core (SIGTERM, or SIGKILL with { hard: true }) and start it on the same data directory.
      async restart({ hard = false } = {}) {
        const stopped = hard ? await instance.kill() : await instance.stop();
        await instance.start();
        return stopped;
      },
      // A Core of its own for the rest of this case, with nothing left of the shared one's state.
      async fresh(overrides = {}) {
        disposed.push(instance);
        await instance.stop();
        instance = await createInstance({ ...options, ...overrides });
        activities = [];
        await instance.start();
      },
      // LIVE / HOLD / RELEASE (CASES.md section 2): the next chat.messages query
      // is held on a gate of this case, so the turn that made it stays live while
      // `during(message)` runs; the gate opens afterwards, also when `during`
      // throws. A turn that ends without the query is a model that skipped the
      // step the case depends on: blocked.
      async live(send, during) {
        const gate = `live-${caseId}-${(holds += 1)}`;
        const turnsBefore = t.turns().length;
        t.rule({ id: gate, when: { name: 'chat.messages' }, then: { hold: gate }, times: 1 });
        try {
          const message = send();
          const held = () => instance.ledger().some((entry) => entry.kind === 'held' && entry.gate === gate);
          await waitFor('the turn to query chat.messages (held)', () => held() || t.turns().length > turnsBefore, 120_000);
          if (!held()) {
            const calls = t.logs('agent_tool')
              .filter((line) => line.tool === 'list_chat_messages' || (line.tool === 'messages' && line.action === 'chat'))
              .map((line) => `${line.outcome}: ${line.error ?? ''}`);
            t.blocked(`no chat.messages query reached the Connector (messages chat calls: ${JSON.stringify(calls)})`);
          }
          const seq = await t.seq(message);
          await during(message);
          // A model that calls the query and the delivery in parallel answered
          // before the hold could keep its turn live: the case was not exercised.
          const early = t.logs('agent_tool').filter((line) => line.decisionSeq === seq && line.outcome === 'ok'
            && ['reply_message', 'send_message'].includes(line.tool));
          if (early.length) t.blocked(`the model delivered for seq ${seq} while its chat.messages call was held (parallel tool calls)`);
          return message;
        } finally {
          t.release(gate);
        }
      },
      // The native session in force (CASES.md open question 4): only /help names it.
      sessionId: async () => (await t.settings()).session,
      // SIGKILL the harness process and its subtree (CASES.md open question 6): { pid, command }.
      killHarness: () => instance.killHarness(),
      // What the catalog says to record, not judge ("Recorded: ..."): lands in the report.
      notes: {},
      note: (key, value) => { t.notes[key] = value; },

      // --- verdict --------------------------------------------------------------
      equal: (actual, expected, what) => assert.deepStrictEqual(actual, expected, what),
      ok: (value, what) => assert.ok(value, what),
      match: (text, pattern, what) => assert.match(text, pattern, what),
      // This case was not exercised (as opposed to: the product failed it).
      // `blockedBy` is one of BLOCKED_BY and says which of the three it is.
      blocked: (reason, blockedBy = 'model') => { throw new Blocked(reason, blockedBy); },
    };
    return t;
  }

  return {
    get instance() { return instance; },
    start: () => instance.start(),
    scope,
    idle,
    async dispose() {
      for (const item of [...disposed, instance]) await item.dispose({ keep });
    },
  };
}
