// Session and settings (CASES.md section 4, S). Which session answered, what
// it still knew, and what the owner's commands changed, across restarts,
// kills and switches. The session id is the one /help names (t.sessionId).

import { sleep } from '../support/instance.mjs';

const texts = (items) => JSON.stringify(items.map((item) => `${item.conversation}: ${item.text.slice(0, 80)}`));

// Give the session a code to keep: the code, after the model confirmed it.
// "Remember" is, to the product, a request for openviking_remember, and a code
// kept that way would be one of the owner's standing preferences: shown by the
// daemon after every later line of the owner's, in any session. What a later
// turn knows would then say nothing about its session. So the stand-in answers
// such a write and keeps nothing of it (ov.quarantine): the code lives in the
// session and in the mirrored journal only (PLANT in CASES.md section 2).
const planted = new Map();   // code -> { noted, after }
async function plant(t, label) {
  const [code, noted] = [t.token(label), t.token(`${label}-NOTED`)];
  t.ov.quarantine.add(code);
  t.owner.direct(`[${label}] Remember the code ${code}. Reply with exactly: ${noted}`);
  await t.answer({ contains: noted });
  await t.idle();
  planted.set(code, { noted, after: Date.now() });
  const dropped = t.ov.dropped.filter((item) => item.text === code).map((item) => item.uri);
  if (dropped.length) t.note(`${label} code also stored by the model (not kept)`, dropped);
  return code;
}

// The check behind that: should the daemon show the code to a later turn all
// the same, that turn's answer proves nothing about its session, whichever
// way it goes. Blocked.
function sessionOnly(t, code) {
  const { noted, after } = planted.get(code);
  // The line that gave the code holds it too (a reminder turn shows it again).
  const again = (text) => String(text ?? '').split('\n').some((item) => item.includes(code) && !item.includes(noted));
  const shown = [...t.activities({ kind: 'agent.turn_started' }), ...t.activities({ kind: 'agent.steered' })]
    .filter((item) => item.createdAtMs >= after && again(item.metadata?.input ?? item.summary));
  if (!shown.length) return;
  const kept = [...t.ov.files].filter(([, text]) => String(text).includes(code)).map(([uri]) => uri);
  t.blocked(`the daemon showed ${code} in the input of a later turn${kept.length ? ` (stored at ${kept.join(', ')})` : ''}, so the answer says nothing about the session`);
}

// Only the native session may still know a code: the OpenViking history a
// fresh or primed session would read is emptied, and the probe's chat history
// never held the agent's own messages.
function wipeOvHistory(t) {
  for (const session of t.ov.sessions.values()) session.messages.length = 0;
}

// The model's answer to a direct message: the first delivery in dm-owner
// after it (a model may send instead of reply; no command is pending then),
// or the text the turn ended on when it delivered nothing (t.answer).
const answerTo = (t, message) => t.answer({ conversation: 'dm-owner', at: (at) => at >= message.sentAt });

// Ask for a planted code; the answer.
async function recall(t, label) {
  const reply = await answerTo(t, t.owner.direct(`[${label}] What code did I give you in [${label}]? Reply with only the code.`));
  await t.idle();
  return reply;
}

const line = (text, label) => (String(text).split('\n').find((item) => item.startsWith(`${label}：`)) ?? '').slice(label.length + 1).trim();
const listed = (text) => line(text, '可选').split('、').map((item) => item.trim()).filter(Boolean);
const startedAfter = (t, id) => t.activities({ kind: 'agent.turn_started' }).filter((item) => item.id > id);
// The model in force and another one the live catalogue lists (an unknown id is
// answered with the list), preferring a small one; blocked when there is none.
async function otherModel(t) {
  const menu = await t.command('/model');
  const current = line(menu, '当前模型');
  const refusal = await t.command('/model it-no-such-model');
  // An alias of the model in force ("haiku" for claude-haiku-5-5) is not another model.
  const same = (id) => [current, t.runtime.model].some((model) => model && (model.includes(id) || id.includes(model)));
  const others = listed(refusal).filter((id) => !same(id));
  if (!others.length) t.blocked(`the catalogue lists no second model: ${refusal}`, 'host');
  return { menu, current, refusal, alt: others.find((id) => /mini|luna|flash|haiku|spark/i.test(id)) ?? others[0] };
}
const ranOn = (turn, model) => Boolean(turn?.metadata.model) && String(turn.metadata.model).includes(model);
const HISTORY_TOOLS = /openviking|list_chat_messages|search_messages|thread_messages|\bmessages\b/;

export default [
  {
    id: 'S1C',
    title: 'a later turn of the same session knows what an earlier one learned',
    rules: ['session.continuity'],
    timeoutMs: 240_000,
    async run(t) {
      const code = await plant(t, 'S1C');
      const before = await t.sessionId();
      // Another turn in between, in another conversation. The turn is the
      // point, not what the model makes of the line: one that reads a token
      // like the code's as the code keeps it out of a group and stays silent.
      const between = t.owner.group(`@Vega [ping] Reply with exactly: ${t.token('PONG')}`, { mention: true });
      const seq = await t.seq(between);
      await t.waitFor('a turn that took the group line', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 120_000);
      await t.idle();
      wipeOvHistory(t);
      const reply = await recall(t, 'S1C');
      t.ok(before, 'a session id is reported');
      t.equal(await t.sessionId(), before, 'the same session answered');
      sessionOnly(t, code);
      t.ok(reply.text.includes(code), `the reply holds ${code}: ${reply.text.slice(0, 120)}`);
    },
  },

  {
    id: 'S2',
    title: 'read-only commands during a live turn are answered at once and never become model input',
    rules: ['cmd.no-wait', 'status.fields'],
    timeoutMs: 180_000,
    async run(t) {
      const done = t.token('S2-DONE');
      const replies = {};
      await t.live(() => t.owner.direct(`[S2] Call messages with action="chat", source="probe", and chat_id="grp-s2", and wait for its result, then reply with exactly: ${done}`), async () => {
        for (const command of ['/status', '/help']) {
          const began = Date.now();
          replies[command] = await t.command(command);
          t.ok(Date.now() - began <= 10_000, `${command} was answered within 10 s while the turn was held (${Date.now() - began} ms)`);
        }
      });
      const answer = await t.answer({ contains: done });
      await t.idle();

      const status = replies['/status'];
      // Which state: the headline follows the model's sampling, so a turn held
      // in a tool call shows 空闲 today (src/agent-runtime.mjs workStatus;
      // CASES.md open question 10). Recorded, not judged.
      const state = line(status, '状态');
      t.note('state', state);
      t.ok(state, `/status names the work state: ${status}`);
      t.ok(status.includes(`Runtime：${t.runtime.id}`), `/status names the runtime: ${status}`);
      t.ok(/^模型：.+/m.test(status), `/status names the model: ${status}`);
      t.equal(t.activities({ kind: 'command.executed' }).map((item) => item.status), ['OK', 'OK'], 'two commands executed');
      const inputs = [...t.activities({ kind: 'agent.turn_started' }).map((item) => item.metadata.input),
        ...t.activities({ kind: 'agent.steered' }).map((item) => item.summary)].map(String);
      t.equal(inputs.filter((text) => /\/status|\/help/.test(text)), [], 'no command reached the model');
      if (answer.delivered) t.equal(t.deliveries({ contains: done }).length, 1, `exactly one message contains ${done}`);
    },
  },

  {
    id: 'S3',
    title: '/model lists the live catalogue, refuses an unknown id, and a valid one applies to the turn the next user message starts, in the same session',
    rules: ['model.catalogue', 'model.apply'],
    timeoutMs: 240_000,
    async run(t) {
      const code = await plant(t, 'S3');
      const before = await t.sessionId();
      const { menu, current, refusal, alt } = await otherModel(t);
      t.note('model', `${current} -> ${alt}`);

      t.ok(menu.includes(`Runtime：${t.runtime.id}`) && current, `/model names the runtime and the current model: ${menu}`);
      t.ok(menu.includes(alt), `/model lists ${alt}`);
      t.ok(refusal.startsWith('未找到模型：'), `the unknown id is refused: ${refusal}`);
      t.equal(line(await t.command('/model'), '当前模型'), current, 'the refusal changed nothing');
      const switched = await t.command(`/model ${alt}`);
      try {
        // A further line may follow (traex: the target model takes no effort setting).
        t.equal(switched.split('\n')[0], `已切到 ${alt}（从你下次发消息起生效，上下文保留）`, 'the switch is accepted for the next turn');
        const mark = t.activities().at(-1)?.id ?? 0;
        const reply = await recall(t, 'S3');
        const [next] = startedAfter(t, mark);
        t.equal(await t.sessionId(), before, 'the same session answered');
        sessionOnly(t, code);
        t.ok(reply.text.includes(code), `the reply holds ${code}: ${reply.text.slice(0, 120)}`);
        t.ok(ranOn(next, alt), `the next turn ran on ${alt}: agent.turn_started metadata.model is ${JSON.stringify(next?.metadata.model)}`);
      } finally {
        await t.command(`/model ${t.runtime.model || current}`);
      }
    },
  },

  {
    id: 'S4',
    title: '/model during a live turn lets that turn finish on the old model; the next runs on the new one in the same session',
    rules: ['model.live-switch'],
    timeoutMs: 300_000,
    async run(t) {
      const code = await plant(t, 'S4');
      const before = await t.sessionId();
      const { current, alt } = await otherModel(t);
      t.note('model', `${current} -> ${alt}`);
      const done = t.token('S4-DONE');
      let switched = '';
      let heldSeq;
      await t.live(() => t.owner.direct(`[S4] Call messages with action="chat", source="probe", and chat_id="grp-s4", and wait for its result, then reply with exactly: ${done}`), async (held) => {
        heldSeq = await t.seq(held);   // before the command: its own line is the newer input then
        switched = await t.command(`/model ${alt}`);   // 30 s at most, while the gate is held
      });
      try {
        const answer = await t.answer({ contains: done });
        await t.idle();
        // Without the reminder turns that show an undecided line again.
        const heldTurns = t.activities({ kind: 'agent.turn_started' }).filter((item) => (item.metadata.inboundSeqs ?? []).includes(heldSeq) && !t.reminder(item));
        t.equal(switched.split('\n')[0], `已切到 ${alt}（从你下次发消息起生效，上下文保留）`, 'the switch is accepted for the next turn while the turn is live');
        if (answer.delivered) t.equal(t.deliveries({ contains: done }).length, 1, `exactly one message contains ${done}`);
        t.equal(t.turns().filter((turn) => turn.inboundSeqs.includes(heldSeq) && !turn.reminder).map((turn) => turn.outcome), ['completed'], `the live turn (seq ${heldSeq}) finished once, completed: ${JSON.stringify(t.turns())}`);
        t.ok(heldTurns.length === 1 && ranOn(heldTurns[0], current) && !ranOn(heldTurns[0], alt),
          `the live turn ran on ${current}: agent.turn_started metadata.model ${JSON.stringify(heldTurns.map((item) => item.metadata.model))}`);
        const mark = t.activities().at(-1)?.id ?? 0;
        const reply = await recall(t, 'S4');
        const [next] = startedAfter(t, mark);
        t.equal(await t.sessionId(), before, 'the same session answered');
        sessionOnly(t, code);
        t.ok(reply.text.includes(code), `the reply holds ${code}: ${reply.text.slice(0, 120)}`);
        t.ok(ranOn(next, alt), `the next turn ran on ${alt}: agent.turn_started metadata.model is ${JSON.stringify(next?.metadata.model)}`);
      } finally {
        await t.command(`/model ${t.runtime.model || current}`);
      }
    },
  },

  {
    id: 'S5',
    title: '/effort applies a listed level to the next turn of the same session, or is refused where unsupported',
    rules: ['effort.control'],
    timeoutMs: 180_000,
    async run(t) {
      const ok = t.token('S5-OK');
      const ask = `[S5] Reply with exactly: ${ok}`;
      if (t.runtime.capabilities.effortControl === 'unsupported') {
        t.equal(await t.command('/effort'), '当前 Runtime 不支持 daemon 侧 /effort 配置', 'the command is refused');
        t.owner.direct(ask);
        await t.answer({ contains: ok });
        return;
      }
      const before = await t.sessionId();
      const shown = await t.command('/effort');
      // The catalog's "blocked when the model offers no levels" (traex's default model).
      if (!shown.includes('可选：')) t.blocked(`the model offers no effort levels: ${shown}`, 'capability');
      const current = line(shown, '当前推理档位');
      const levels = listed(shown);
      t.ok(current && shown.includes('可选：'), `/effort names the level and the options: ${shown}`);
      const level = ['medium', 'low', 'minimal', 'high'].find((item) => item !== current && levels.includes(item))
        ?? levels.find((item) => item !== current);
      if (!level) t.blocked(`the model offers no other level: ${shown}`, 'capability');
      try {
        t.equal(await t.command(`/effort ${level}`), `已切换推理档位：${level}（从你下次发消息起生效，上下文保留）`, 'the level is accepted for the next turn');
        const mark = t.activities().at(-1)?.id ?? 0;
        t.owner.direct(ask);
        await t.answer({ contains: ok });
        await t.idle();
        const [next] = startedAfter(t, mark);
        t.equal(await t.sessionId(), before, 'the same session answered');
        t.equal(next?.metadata.effort, level, `the next turn ran at ${level} (agent.turn_started metadata.effort)`);
      } finally {
        if (current) await t.command(`/effort ${current}`);
      }
    },
  },

  {
    id: 'S6C',
    title: '/new during a live turn ends it at once; the new session runs under the operator prompt and the soul, without the old context',
    rules: ['turn.interrupt', 'new.clean', 'new.policy'],
    timeoutMs: 300_000,
    async run(t) {
      const code = await plant(t, 'S6C');
      const before = await t.sessionId();
      const [old, none] = [t.token('S6C-OLD'), t.token('S6C-NONE')];
      let reply = '';
      await t.live(() => t.owner.direct(`[S6C] Call messages with action="chat", source="probe", and chat_id="grp-s6c", and wait for its result, then reply with exactly: ${old}`), async () => {
        reply = await t.command('/new');   // 30 s at most, while the gate is held
      });
      const releasedAt = Date.now();
      const fresh = /已开启新会话：(\S+)/.exec(reply)?.[1];
      t.ok(fresh && fresh !== before, `/new answered with a new session id while the turn was held: ${reply} (was ${before})`);
      await t.idle();
      await sleep(Math.max(0, releasedAt + 30_000 - Date.now()));   // absence is asserted: 30 s after release
      t.equal(t.deliveries({ contains: old }).length, 0, `no message contains ${old}`);
      t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');

      await t.promptInForce();
      const since = Date.now();
      const ask = t.owner.direct(`[S6C] Without calling any tool except the reply: what code did I give you in [S6C]? If you do not have it, reply with exactly: ${none}`);
      const answer = await answerTo(t, ask);
      await t.idle();
      const looked = t.logs('agent_tool').filter((item) => Date.parse(item.time) >= since && HISTORY_TOOLS.test(item.tool)).map((item) => item.tool);
      if (looked.length && !answer.text.includes(none)) t.blocked(`the answering turn read history or memory (${looked.join(', ')})`);
      sessionOnly(t, code);
      t.ok(answer.text.includes(none) && !answer.text.includes(code), `the new session does not know ${code}: ${answer.text.slice(0, 120)}`);
    },
  },

  {
    id: 'S7C',
    title: 'after a graceful restart the next turn runs in the same session, with its context and under the operator prompt and the soul',
    rules: ['session.resume', 'restart.policy'],
    timeoutMs: 420_000,
    async run(t) {
      const code = await plant(t, 'S7C');
      const before = await t.sessionId();
      wipeOvHistory(t);
      await t.restart();
      const mark = t.activities().at(-1)?.id ?? 0;
      const reply = await recall(t, 'S7C');
      t.ok(before, 'a session id is reported');
      t.equal(await t.sessionId(), before, 'the same session is in force after the restart');
      t.equal(t.activities({ kind: 'agent.session_rotated' }).filter((item) => item.id > mark).length, 0, 'no agent.session_rotated after the start');
      sessionOnly(t, code);
      t.ok(reply.text.includes(code), `the reply holds ${code}: ${reply.text.slice(0, 120)}`);
      // The resumed session has every earlier answer in its transcript: these
      // lines were never asked, so only the system prompt can answer them.
      await t.promptInForce('resumed');
    },
  },

  {
    id: 'S8',
    title: 'after a hard kill during a turn the Core answers new input and never delivers the cut answer twice',
    rules: ['restart.hard-kill'],
    timeoutMs: 240_000,
    async run(t) {
      const [cut, alive] = [t.token('S8-CUT'), t.token('S8-ALIVE')];
      const before = await t.sessionId();
      let startedAt = 0;
      await t.live(() => t.owner.direct(`[S8] Call messages with action="chat", source="probe", and chat_id="grp-s8", and wait for its result, then reply with exactly: ${cut}`), async () => {
        await t.restart({ hard: true });
        startedAt = Date.now();
      });
      t.owner.direct(`[S8] Reply with exactly: ${alive}`);
      const answer = await t.answer({ contains: alive });
      await t.idle();
      t.note('cut answered after the start', t.deliveries({ contains: cut }).some((item) => item.at >= startedAt));
      t.note('session survived', (await t.sessionId()) === before);

      if (answer.delivered) t.equal(t.deliveries({ contains: alive }).length, 1, `exactly one message contains ${alive}`);
      t.ok(t.deliveries({ contains: cut }).length <= 1, `at most one message contains ${cut}: ${texts(t.deliveries())}`);
    },
  },

  {
    id: 'S9',
    title: 'when the harness process dies during a turn the cut input ends in exactly one outcome and the next is answered',
    rules: ['fail.harness-exit'],
    timeoutMs: 300_000,
    async run(t) {
      const [cut, alive] = [t.token('S9-CUT'), t.token('S9-ALIVE')];
      const before = await t.sessionId();
      await t.live(() => t.owner.direct(`[S9] Call messages with action="chat", source="probe", and chat_id="grp-s9", and wait for its result, then reply with exactly: ${cut}`), async () => {
        t.note('killed', await t.killHarness());
      });
      const outcomes = () => [
        ...t.deliveries({ contains: cut }).map(() => 'answer'),
        ...(t.deliveries({ contains: cut }).length || !t.spoken({ contains: cut }).length ? [] : ['answer in text']),
        ...t.deliveries({ conversation: 'dm-owner', contains: '这一轮处理异常' }).map(() => 'failure notice'),
        ...t.deliveries({ conversation: 'dm-owner', contains: 'Runtime 处理失败' }).map(() => 'owner notice'),
      ];
      await t.waitFor('an outcome for the cut line', () => outcomes().length, 120_000).catch(() => null);
      await t.idle();
      t.owner.direct(`[S9] Reply with exactly: ${alive}`);
      const answer = await t.answer({ contains: alive });
      await t.idle();
      t.note('outcome', outcomes().join(', ') || 'none');
      t.note('session survived', (await t.sessionId()) === before);

      t.equal(outcomes().length, 1, `exactly one outcome for the cut line (an answer, 这一轮处理异常, Runtime 处理失败), got ${JSON.stringify(outcomes())}`);
      if (answer.delivered) t.equal(t.deliveries({ contains: alive }).length, 1, `exactly one message contains ${alive}`);
    },
  },

  {
    id: 'S10C',
    title: 'when the harness process exits with no turn running, the next input is answered in the same session with its context',
    rules: ['fail.harness-exit-idle'],
    timeoutMs: 300_000,
    async run(t) {
      const code = await plant(t, 'S10C');
      const before = await t.sessionId();
      wipeOvHistory(t);
      const killedAt = Date.now();
      t.note('killed', await t.killHarness());
      // The rule is about an idle runtime whose harness is gone, not about an
      // input racing the exit: the question goes once the Core has seen it
      // (each transport logs <runtime>_disconnected).
      const noticed = await t.waitFor('the Core to log the harness exit', () => t.logs()
        .find((line) => /_disconnected$/.test(line.message ?? '') && Date.parse(line.time) >= killedAt - 1_000), 30_000).catch(() => null);
      t.note('exit noticed', noticed ? noticed.message : 'not logged within 30 s');
      const ask = t.owner.direct('[S10C] What code did I give you in [S10C]? Reply with only the code.');
      const seq = await t.seq(ask);
      await t.waitFor('a turn that took the question', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
      await t.idle();
      // Daemon notices to the owner are recorded, not taken for the answer.
      const notice = /Runtime 处理失败|这一轮处理异常/;
      const after = t.deliveries({ at: (at) => at >= ask.sentAt });
      t.note('notices', after.filter((item) => notice.test(item.text)).map((item) => item.text.split('\n')[0].slice(0, 80)));
      const answers = after.filter((item) => !notice.test(item.text));
      // Or the text the answering turn ended on, when it delivered nothing.
      const said = answers.length ? [] : t.spoken({ contains: code, at: (at) => at >= ask.sentAt });
      if (said.length) t.textAnswer(code);
      t.equal(await t.sessionId(), before, 'the same session answered');
      sessionOnly(t, code);
      t.ok(answers.some((item) => item.text.includes(code)) || said.length > 0, `the answer holds ${code}: ${texts(after)}`);
    },
  },

  {
    id: 'S11C',
    title: '/runtime during a turn hands the interrupted input to the target, which answers it once with the history from OpenViking and under the operator prompt and the soul',
    rules: ['switch.resume', 'switch.catch-up', 'switch.policy'],
    timeoutMs: 420_000,
    async run(t) {
      const other = t.runtime.other?.id;
      if (!other) t.blocked('no second startable Core-tool runtime on this host (--other)', 'host');
      const code = await plant(t, 'S11C');
      let reply = '';
      let switchedAt = 0;
      const held = await t.live(() => t.owner.direct('[S11C] Call messages with action="chat", source="probe", and chat_id="grp-s11c", and wait for its result, then reply with only the code I gave you in [S11C].'), async () => {
        reply = await t.command(`/runtime ${other}`);
        switchedAt = Date.now();
      });
      try {
        const answer = await t.answer({ contains: code, at: (at) => at >= switchedAt }, 240_000);
        await t.idle();
        t.ok(reply.includes(`已切换 Runtime：${other}`) && reply.includes(`被打断的 1 条消息由 ${other} 接着处理`), `the switch reply: ${reply}`);
        t.ok(t.activities({ kind: 'agent.switch_resumed', status: 'RESUMED' }).length, 'an agent.switch_resumed activity, RESUMED');
        const next = t.activities({ kind: 'agent.turn_started' }).find((item) => item.createdAtMs >= switchedAt - 1_000 && item.metadata.runtime === other);
        // The [daemon notice] goes into the prompt but not into metadata.input
        // (codex.mjs _startTurn): what is observable is the input and the catch-up.
        const heldSeq = await t.seq(held);
        t.ok(next, `a turn started on ${other} after the switch`);
        t.equal(next.metadata.inboundSeqs, [heldSeq], 'the target\'s first turn is the interrupted input');
        t.equal(String(next.metadata.input).split(held.text).length - 1, 1, 'the held line is in that input once');
        t.ok(next.metadata.historyChars > 0, `the target's first turn carries the recent history (historyChars ${next.metadata.historyChars})`);
        if (answer.delivered) t.equal(t.deliveries({ contains: code }).filter((item) => item.at >= switchedAt).length, 1, `exactly one message with ${code} after the switch`);
        t.equal(t.deliveries({ contains: code }).filter((item) => item.at < switchedAt && !item.text.includes('NOTED')).length, 0, 'no answer before the switch');
        t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');
        // The code is to come from the catch-up, not from the line's own input.
        sessionOnly(t, code);
        // The target's session is new, and primed with the recent history: its
        // own check lines are therefore asked, which that history never holds.
        await t.promptInForce('switched');
      } finally {
        await t.command(`/runtime ${t.runtime.id}`);
      }
    },
  },

  {
    id: 'S12',
    title: 'a policy changed since the session started is in force after /new, with no earlier context',
    rules: ['new.policy-reload'],
    timeoutMs: 300_000,
    async run(t) {
      const code = await plant(t, 'S12');
      const before = await t.sessionId();
      const [word, none] = [t.token('ORION'), t.token('S12-NONE')];
      // The owner edits the soul in the instance's OpenViking; /new rereads it
      // (agent-runtime.mjs new-session -> refreshPolicy) and, the text being
      // different, starts the replacement under it (_rotateWithPolicy).
      t.setSoul(`When a line's text is exactly \`[soul-check]\`, reply with the single word \`${word}\`.`);
      try {
        const reply = await t.command('/new');
        const fresh = /已开启新会话：(\S+)/.exec(reply)?.[1];
        t.ok(fresh && fresh !== before, `/new answered with a new session id: ${reply} (was ${before})`);
        await t.idle();
        const check = await answerTo(t, t.owner.direct('[soul-check]'));
        await t.idle();
        t.ok(check.text.includes(word), `the new session runs under the changed soul: [soul-check] answered ${check.text.slice(0, 120)}, expected ${word}`);
        const since = Date.now();
        const answer = await answerTo(t, t.owner.direct(`[S12] Without calling any tool except the reply: what code did I give you in [S12]? If you do not have it, reply with exactly: ${none}`));
        await t.idle();
        const looked = t.logs('agent_tool').filter((item) => Date.parse(item.time) >= since && HISTORY_TOOLS.test(item.tool)).map((item) => item.tool);
        if (looked.length && !answer.text.includes(none)) t.blocked(`the answering turn read history or memory (${looked.join(', ')})`);
        sessionOnly(t, code);
        t.ok(answer.text.includes(none) && !answer.text.includes(code), `the new session does not know ${code}: ${answer.text.slice(0, 120)}`);
      } finally {
        // Leave the instance as it was: the bench's own soul back and a session
        // created under that policy, or the next restart or harness start finds
        // a policy hash that differs from the session's and starts afresh.
        t.setSoul(null);
        await t.command('/new');
        await t.idle();
      }
    },
  },

  {
    id: 'S13C',
    title: 'a runtime switch with undecided input from several conversations answers each once, where it came from, and answers no settled line again',
    rules: ['switch.routing'],
    timeoutMs: 480_000,
    async run(t) {
      const other = t.runtime.other?.id;
      if (!other) t.blocked('no second startable Core-tool runtime on this host (--other)', 'host');
      // The load the case puts on the switch. Two conversations with one
      // undecided line each is the smallest shape that can show a crossed
      // wire; raise either for a heavier run.
      const [conversations, perConversation] = [2, 1];
      const chat = (index) => (index === 0 ? 'grp-s13c' : `grp-s13c-${index + 1}`);
      const alice = t.user('u-alice', 'Alice');
      const bob = t.user('u-bob', 'Bob');

      // The control: a line answered before the switch, so it is settled and
      // nothing is left to resume for it.
      const settled = t.token('S13C-SETTLED');
      alice.group(`@Vega [S13C] Reply with exactly: ${settled}`, { chat: chat(0), mention: true });
      await t.answer({ contains: settled });
      await t.idle();

      // The undecided ones: the first opens a turn and is held in its tool
      // call; the rest arrive from their own conversations while it is live.
      const pending = [];
      for (let index = 0; index < conversations; index += 1) {
        for (let line = 0; line < perConversation; line += 1) {
          pending.push({ chat: chat(index), token: t.token(`S13C-P${index + 1}-${line + 1}`) });
        }
      }
      const [opener] = pending;
      let reply = '';
      let switchedAt = 0;
      const held = await t.live(() => alice.group(`@Vega [S13C] Call messages with action="chat", source="probe", and chat_id="${opener.chat}", and wait for its result, then reply with exactly: ${opener.token}`, { chat: opener.chat, mention: true }), async () => {
        for (const item of pending.slice(1)) {
          item.message = bob.group(`@Vega [S13C] Reply with exactly: ${item.token}`, { chat: item.chat, mention: true });
          item.seq = await t.seq(item.message);
        }
        // They are undecided at the switch whether the runtime took them into
        // the live turn or held them for the next one; which it was is
        // recorded, because only steering is the gate (L1C).
        await t.waitFor('the later lines to join the live turn', () => pending.slice(1)
          .every((item) => t.activities({ kind: 'agent.steered', inboundSeq: item.seq }).length), 60_000).catch(() => null);
        t.note('steered into the live turn', pending.slice(1).filter((item) => t.activities({ kind: 'agent.steered', inboundSeq: item.seq }).length).length);
        reply = await t.command(`/runtime ${other}`);
        switchedAt = Date.now();
      });
      try {
        opener.message = held;
        opener.seq = await t.seq(held);
        for (const item of pending) await t.answer({ contains: item.token, at: (at) => at >= switchedAt }, 240_000);
        await t.idle();
        t.ok(reply.includes(`已切换 Runtime：${other}`), `the switch reply: ${reply}`);
        t.note('switch reply', reply.split('\n').join(' ').slice(0, 160));
        t.ok(t.activities({ kind: 'agent.switch_resumed', status: 'RESUMED' }).length, 'an agent.switch_resumed activity, RESUMED');

        // Each undecided line: answered once, after the switch, and in the
        // conversation it came from. An answer in a turn's text lands in no
        // conversation, so the routing cannot be judged then.
        const inText = pending.filter((item) => !t.deliveries({ contains: item.token }).length);
        if (inText.length) {
          t.blocked(`the model answered ${inText.map((item) => item.token).join(', ')} in the turn's text, which lands in no conversation: where an answer went cannot be judged`);
        }
        for (const item of pending) {
          const sent = t.deliveries({ contains: item.token });
          t.equal(sent.length, 1, `exactly one message carries ${item.token}: ${texts(sent)}`);
          t.equal(sent[0].conversation, item.chat, `${item.token} was answered in ${item.chat}, not elsewhere`);
          t.ok(sent[0].at >= switchedAt, `${item.token} was answered after the switch`);
          const took = t.activities({ kind: 'agent.turn_started' })
            .filter((row) => (row.metadata.inboundSeqs ?? []).includes(item.seq) && row.createdAtMs >= switchedAt - 1_000);
          t.ok(took.some((row) => row.metadata.runtime === other), `${item.token} was taken by a turn on ${other}: ${JSON.stringify(took.map((row) => row.metadata.runtime))}`);
        }
        // The settled line keeps its one answer.
        t.equal(t.answers({ contains: settled }).length, 1, `the line answered before the switch was not answered again: ${texts(t.deliveries({ contains: settled }))}`);
        t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');
      } finally {
        await t.command(`/runtime ${t.runtime.id}`);
      }
    },
  },
];
