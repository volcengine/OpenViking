// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Local slash commands. A message whose text starts with '/' is reserved for the
// daemon: it is handled here deterministically and replied to directly — it never
// reaches codex. Any unambiguous prefix of a command name works (/h → /help,
// /m gpt-5.5 → /model gpt-5.5); effort levels match by prefix too.

import { commandCard, commandSummary, facts, heading, note, table } from './command-cards.mjs';
import { CARD_COMMAND } from './task-commands.mjs';
import {
  DEFAULT_RUNTIME_ID,
  MODEL_ID_MAX_LENGTH,
  getRuntimeDefinition,
  modelIdPattern,
  modelIdProblem,
  modelIdSymbols,
  RUNTIME_ALIASES,
  RUNTIME_IDS,
  currentModelEntry,
  isRuntimeDefaultModel,
  supportedModelEfforts,
  parseRuntimeModelSelector,
} from './runtime-catalog.mjs';

const effortUnsupported = (runtime) => `${runtime} 不能在这里调推理档位`;
const EFFORT_REMOTE = '推理档位由火山方舟上的 Agent 配置决定，这里改不了';

// Default vocabulary for callers; command validation uses current model metadata.
export const EFFORT_LEVELS = getRuntimeDefinition(DEFAULT_RUNTIME_ID).efforts;

const COMMANDS = ['new', 'help', 'status', 'runtime', 'model', 'effort', 'primary', 'tasks', 'task', 'worker'];

// Group commands are queries; task-commands.mjs scopes their tasks to the chat.
const PUBLIC_COMMANDS = new Set(['help', 'status', 'tasks', 'task']);

const PUBLIC_ONLY_TEXT = '群里只能用 /help、/status、/tasks、/task <编号>，别的命令请私聊我。';

function settingsAdjustmentText(result) {
  const lines = [];
  if (result.modelFallback) lines.push(`原来的模型 ${result.modelFallback.from} 用不了了，已改回默认模型。`);
  if (result.effortChanged) lines.push(result.effort
    ? `推理档位跟着模型从 ${result.previousEffort || '未设置'} 改成了 ${result.effort}。`
    : '新模型不支持推理档位，原来的档位设置已去掉。');
  return lines.length ? `\n${lines.join('\n')}` : '';
}

// All candidates the token is a prefix of; an exact match wins outright so a
// short name can never be shadowed by a longer one added later.
export function matchPrefix(token, candidates) {
  if (!token) return [];
  if (candidates.includes(token)) return [token];
  return candidates.filter((name) => name.startsWith(token));
}

// Where slash commands are accepted: a private chat takes bare /commands. In a
// group, only a line that @mentions the bot itself and whose text is the
// command counts — "@bot /tasks" — never a line that calls someone else, or
// calls both. ConnectorManager.mentionTarget tells them apart by the bot's own
// id. A group line that does not start with '/' stays a message (and can still
// be an approval reply). Returns the parse candidate text, or null when the
// message is not eligible (it then flows to codex as a normal message).
//
// Group commands are opened on Lark only for now: its inbound line carries a
// mention as the placeholder withoutMentions takes out, while Slack and OneBot
// keep the display name in the text ("@OpenViking /help"), so the command would
// never be found there. Teaching those inbound paths their own mention form is
// a separate change; until it lands, a group command on another Connector stays
// ordinary input instead of half-working.
export function commandCandidate(event, { mention = null } = {}) {
  // A choice on a card the Core answered a command with runs the command it
  // names, in the direct chat the card is in: the task picked in /tasks opens
  // as /tasks <id>, and a card's refresh button runs the /tasks it was drawn
  // by. Only that command, with no argument or a task id: never text anyone
  // wrote.
  if (event.kind === 'message.action' && event.messageType === 'card_action') {
    const { value, option } = event.data?.interaction ?? {};
    if (event.chatType !== 'p2p' || !event.chatId || !event.replyRoute || value?.[CARD_COMMAND] !== '/tasks') return null;
    const arg = value.refresh === true ? value.arg : option;
    if (value.refresh === true && arg === '') return '/tasks';
    return /^t[0-9]{1,6}$/.test(arg ?? '') ? `/tasks ${arg}` : null;
  }
  if (event.kind !== 'message.created' || !event.chatId || !event.messageId
    || !event.replyRoute || !['text', 'post'].includes(event.messageType)) return null;
  const text = String(event.content ?? '').trim();
  if (event.chatType === 'p2p') return text;
  if (event.chatType !== 'group' || mention !== 'me' || event.senderType !== 'user') return null;
  if (event.source !== 'lark') return null;
  const commandText = withoutMentions(text, event.mentions);
  return commandText.startsWith('/') ? commandText : null;
}

// A group line carries its @mentions as placeholders ("@_user_1 /tasks"), often
// with a zero-width space Lark put in front of them; take both out so the
// command is found where the person put it.
function withoutMentions(text, mentions) {
  let value = String(text ?? '');
  for (const mention of mentions ?? []) {
    if (typeof mention?.key === 'string' && mention.key) value = value.split(mention.key).join(' ');
  }
  return value.replace(/[\u200b\u200c\u200d\ufeff]/g, '').trim();
}

// null → not a command (does not start with '/'). Otherwise { name, arg } for a
// unique match, or { name: null, token, matches } for unknown/ambiguous input.
//
// `arg` is the text after the command token exactly as typed, minus the
// whitespace around it. It used to be re-joined with single spaces, which
// rewrote a real catalogue id (`r1/a  b`) into a different string and then
// reported the user's own id as a typo. Commands that compare a spelling
// (/model) need the user's spelling, so nothing downstream may normalise it.
export function parseCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const body = trimmed.slice(1);
  const token = /^\S*/.exec(body)[0];
  const arg = body.slice(token.length).trim();
  const matches = matchPrefix(token.toLowerCase(), COMMANDS);
  if (matches.length === 1) return { name: matches[0], arg };
  return { name: null, arg, token, matches };
}

const GROUP_HELP = [
  ['/help', '群里能用的命令'],
  ['/status', '我现在在忙什么'],
  ['/tasks', '这个群的后台任务'],
  ['/task <编号>', '这个群某个任务的详情'],
];
const GROUP_HELP_NOTE = '先 @ 我再发命令。停任务、改设置请私聊我。';

function helpContent(snapshot, publicView) {
  if (publicView) return {
    intro: '群里能用的命令（可以只打前缀，如 /h）：',
    sections: [['群里', GROUP_HELP]],
    footer: GROUP_HELP_NOTE,
    facts: [],
  };
  const effort = snapshot.capabilities?.effortControl === 'selectable';
  return {
    intro: '可用命令（可以只打前缀，如 /h、/m）：',
    sections: [
      ['会话', [
        ['/status', '我现在在忙什么'],
        ['/new', '清空上下文，开一个新会话'],
        ['/help', '命令和当前配置'],
      ]],
      ['配置', [
        ['/runtime [名称]', '查看或切换 Runtime'],
        ['/model [名称]', '查看或切换模型，上下文保留'],
        ['/effort [档位]', effort ? '查看或切换推理档位' : '当前 Runtime 不能调推理档位'],
        ['/primary', '把这个 IM 设为主 IM，主动通知发到这里'],
        ['/primary status', '查看主 IM'],
      ]],
      ['后台任务', [
        ['/tasks', '后台任务一览'],
        ['/tasks <编号>', '某个任务的详情'],
        ['/tasks stop <编号>', '停止任务'],
        ['/worker', 'Worker 配置、槽位和排队'],
      ]],
    ],
    footer: '后台任务和 /primary 只有 owner 能在私聊里用。',
    slack: 'Slack 里命令前要加一个空格，如「 /help」。',
    facts: [
      ['Runtime', snapshot.runtime ?? 'codex'],
      ['模型', modelText(snapshot)],
      ...(effort ? [['推理档位', snapshot.effort || '未设置']] : []),
    ],
    session: snapshot.session?.id ?? snapshot.threadId ?? null,
  };
}

function helpLines({ intro, sections, footer, slack, facts: current, session }) {
  const commands = sections.flatMap(([, rows]) => rows.map(([name, description]) => `${name} — ${description}`));
  const lines = [intro, ...commands, '', [footer, slack].filter(Boolean).join('')];
  if (current.length) lines.push('', `当前：${current.map(([, value]) => value).join(' · ')}`, `会话：${session ?? '未连接'}`);
  return lines.join('\n');
}

export function helpText(snapshot, { publicView = false } = {}) {
  return helpLines(helpContent(snapshot, publicView));
}

// /help, and the answer to a command nobody has: an unknown or ambiguous one
// names itself in the header, then the same list.
function commandHelp(snapshot, { publicView = false, error = null } = {}) {
  const help = helpContent(snapshot, publicView);
  const elements = [
    ...facts(help.facts),
    ...help.sections.flatMap(([label, rows]) => [
      ...(publicView ? [] : [heading(label)]),
      table([['command', '命令', '42%'], ['description', '用途']],
        rows.map(([command, description]) => ({ command, description })), { rowHeight: 'auto' }),
    ]),
    note(publicView ? help.footer : `可以只打前缀，如 /h、/m。${help.footer}${help.session ? `\n会话 ID：${help.session}` : ''}`),
  ];
  const text = publicView && error ? `${error}\n\n${PUBLIC_ONLY_TEXT}`
    : (error ? `${error}\n\n` : '') + helpLines(help);
  return { ok: !error, text,
    card: commandCard({ title: error ?? (publicView ? '群里能用的命令' : '命令'),
      subtitle: error ? (publicView ? '群里能用的命令如下' : '能用的命令如下') : undefined,
      template: error ? 'orange' : 'blue', elements }) };
}

function durationText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const minuteRemainder = minutes % 60;
  return minuteRemainder ? `${hours} 小时 ${minuteRemainder} 分` : `${hours} 小时`;
}

// What the agent is doing, in one line: the head of /status.
export function statusHeadline(snapshot, nowMs = Date.now()) {
  const status = snapshot.work ?? snapshot.workStatus ?? {
    working: Boolean(snapshot.turnInProgress),
    startedAtMs: null,
    connected: Boolean(snapshot.state?.connected ?? true),
    queued: snapshot.queued ?? snapshot.state?.queued ?? 0,
    switching: false,
  };
  let headline = '状态：空闲';
  if (status.switching) headline = '状态：正在切换 Runtime';
  else if (status.working) {
    headline = status.startedAtMs
      ? `状态：工作中，已持续 ${durationText(nowMs - status.startedAtMs)}`
      : '状态：工作中';
  } else if (!status.connected) headline = '状态：Runtime 未连接';
  return { headline, queued: status.queued ?? 0 };
}

// The router's model as a reader needs it. A runtime with no model chosen
// reports its canonical default (the manifest's runtime selector, e.g. "pi"),
// which is not an id; what the session actually runs on is the fact worth
// naming then (snapshot.resolvedModel, when the runtime reports one).
function modelText(snapshot) {
  if (!isRuntimeDefaultModel(snapshot.runtime, snapshot.model)) return snapshot.model || '（默认）';
  return snapshot.resolvedModel ? `默认（${snapshot.resolvedModel}）` : '默认';
}

// The /new reply: where the fresh session runs, then its id in small grey text.
// A model is named only when the snapshot knows one; the bare runtime default
// selector (e.g. "pi") without a resolved version says nothing to a reader.
function newSessionCard(snapshot, threadId) {
  const known = snapshot.resolvedModel || (snapshot.model && !isRuntimeDefaultModel(snapshot.runtime, snapshot.model));
  return commandCard({ title: '新会话', template: 'indigo', elements: [
    ...facts([['Runtime', snapshot.runtime ?? 'codex'], ...(known ? [['模型', modelText(snapshot)]] : [])]),
    note(threadId ? `会话 ID：${threadId}` : 'Runtime 重连后开始'),
  ] });
}

export function statusText(snapshot, nowMs = Date.now()) {
  const { headline, queued } = statusHeadline(snapshot, nowMs);
  const lines = [
    headline,
    `Runtime：${snapshot.runtime ?? 'codex'}`,
    `模型：${modelText(snapshot)}`,
    ...(snapshot.effort ? [`推理档位：${snapshot.effort}`] : []),
  ];
  if (queued > 0) lines.push(`排队中的消息：${queued}`);
  return lines.join('\n');
}

// What a catalogue entry looks like in a menu: its id, plus any name and
// resolved version that add information the id does not already carry.
function modelEntryLabel(entry) {
  const details = [entry.displayName, entry.resolvedModel]
    .filter((value) => value && value !== entry.id);
  return entry.id + (details.length ? `（${[...new Set(details)].join(' · ')}）` : '');
}

function displayModelIdChar(char) {
  return /[\u0000-\u001f\u007f]/.test(char) ? JSON.stringify(char) : char;
}

// Why the current rule refuses a catalogue id. Derived from the rule itself, so
// the reason cannot disagree with the check that produced the refusal.
function modelIdRefusal(id, runtime) {
  if (id.length > MODEL_ID_MAX_LENGTH) return '太长';
  const pattern = modelIdPattern(runtime);
  for (const char of id) {
    if (char === ' ') return '含空格';
    if (/\s/.test(char)) return `含空白字符 ${JSON.stringify(char)}`;
    if (!pattern.test(char)) return `含 ${displayModelIdChar(char)}`;
  }
  return '不符合规则';
}

// The /model menu, split in two blocks: what the current rule accepts (a real
// choice) and what the catalogue reports while the rule refuses it. A refused
// id is neither a typo nor a choice, so it is named separately, with the
// reason, and never offered under 可选.
function modelMenu(models, runtime) {
  const pattern = modelIdPattern(runtime);
  const acceptable = models.filter((entry) => pattern.test(entry.id));
  const refused = models.filter((entry) => !pattern.test(entry.id));
  const lines = [];
  if (acceptable.length) lines.push('可选：' + acceptable.map(modelEntryLabel).join('、'));
  else if (models.length) lines.push('可选：无，目录里的模型 ID 都不合 /model 的规则');
  else lines.push('暂时读不到模型列表');
  if (refused.length) {
    lines.push('目录里有、但 /model 选不了的：');
    for (const entry of refused) lines.push(`  ${entry.id}（${modelIdRefusal(entry.id, runtime)}）`);
  }
  const lists = [
    ['可选模型', '名称或版本', acceptable.map((entry) => ({ model: entry.id,
      details: [entry.displayName, entry.resolvedModel].filter((value) => value && value !== entry.id).join(' · ') || '—' }))],
    ['目录里有、但选不了', '原因', refused.map((entry) => ({ model: entry.id, details: modelIdRefusal(entry.id, runtime) }))],
  ];
  const elements = lists.flatMap(([title, detailLabel, rows]) => rows.length ? [heading(title),
    table([['model', '模型 ID', '57%'], ['details', detailLabel]], rows,
      { pageSize: 6, rowHeight: 'auto' })] : []);
  return { lines, elements };
}

// Executes a runtime or Core command. Returns { ok, text, card? }; the caller replies
// on the incoming route and records the outcome. Core controls receive their
// own event/config context and do not wait for or change the model session.
// `runtimeCard(snapshot)` and `statusCard(snapshot)` answer /runtime (with no
// argument) and /status with a card too, where the caller can send one.
// `availability` is what runtime-availability.mjs reports for this machine: /runtime
// lists the runtimes it can start, not every runtime the catalogue knows.
export async function executeCommand(command, runtime, { primary, tasks, worker, statusExtra = () => '', runtimeCard = null, statusCard = null, publicView = false, availability = null } = {}) {
  // A group line reached the command layer only because it @mentioned the bot;
  // anything that is not one of the read-only views is answered here, before a
  // runtime call or a handler could change anything.
  if (publicView && !PUBLIC_COMMANDS.has(command.name)) {
    if (!command.name) {
      const head = command.matches.length > 1
        ? `命令 /${command.token} 有歧义：${command.matches.map((name) => `/${name}`).join('、')}`
        : `未知命令：/${command.token}`;
      return commandHelp(null, { publicView, error: head });
    }
    return { ok: false, text: PUBLIC_ONLY_TEXT };
  }
  if (command.name === 'primary') {
    return primary ? primary(command) : { ok: false, text: '当前环境不支持 /primary。' };
  }
  if (command.name === 'tasks' || command.name === 'task') {
    return tasks ? tasks(command) : { ok: false, text: `当前环境不支持 /${command.name}。` };
  }
  if (command.name === 'worker') {
    return worker ? worker(command) : { ok: false, text: '当前环境不支持 /worker。' };
  }
  const cached = await runtime.snapshot({ catalog: 'cached' });
  if (!command.name) {
    const head = command.matches.length > 1
      ? `命令 /${command.token} 有歧义：${command.matches.map((name) => `/${name}`).join('、')}`
      : `未知命令：/${command.token}`;
    return commandHelp(cached, { error: head });
  }

  if (command.name === 'help') return commandHelp(cached, { publicView });

  if (command.name === 'status') {
    return { ok: true, text: [statusText(cached), statusExtra()].filter(Boolean).join('\n'),
      ...(statusCard ? { card: statusCard(cached) } : {}) };
  }

  if (command.name === 'new') {
    const result = await runtime.transition({ kind: 'new-session' });
    const threadId = result.threadId;
    return {
      ok: true,
      text: threadId ? `新会话已开启：${threadId}` : '上下文已清空，Runtime 重连后开始新会话',
      card: newSessionCard(cached, threadId),
      cardIcon: 'ov-logo',
    };
  }

  if (command.name === 'runtime') {
    const startable = availability
      ? RUNTIME_IDS.filter((id) => availability[id]?.available !== false) : RUNTIME_IDS;
    const options = (startable.length ? startable : RUNTIME_IDS).map((id) => id === 'volc' ? 'volc（ark）' : id).join('、');
    if (!command.arg) {
      let card;
      if (runtimeCard) {
        // The card offers the router's live models: refresh the catalogue.
        let current = cached;
        try { current = await runtime.snapshot({ catalog: 'refresh' }); } catch { /* offline: cached options */ }
        card = await runtimeCard(current);
      }
      return { ok: true, text: `Runtime：${cached.runtime}\n可选：${options}\n/runtime <名称> 切换，可以只打前缀`, ...(card ? { card } : {}) };
    }
    const matches = matchPrefix(command.arg.toLowerCase(), Object.keys(RUNTIME_ALIASES));
    const targets = [...new Set(matches.map((alias) => RUNTIME_ALIASES[alias]))];
    if (targets.length !== 1) {
      return { ok: false, text: `${targets.length ? '对得上好几个' : '没有这个'} Runtime：${command.arg}\n可选：${options}` };
    }
    const applied = await runtime.transition({ kind: 'select-runtime', runtime: targets[0],
      expectedRuntime: cached.runtime, expectedRevision: cached.revision, resumeInterrupted: true });
    if (applied.ok === false) return { ok: false, text: 'Runtime 刚在别处被改过，这次没切，请再发一次 /runtime' };
    const adjustment = settingsAdjustmentText(applied);
    const resumed = applied.resumedInputs > 0
      ? `\n刚才被打断的 ${applied.resumedInputs} 条消息由 ${applied.runtime} 接着处理，不用重发`
      : '';
    const carried = '会从 OpenViking 接上之前的对话，隐藏的思考和没落盘的工具过程带不过来';
    return { ok: true, text: (applied.unchanged
      ? `已经在用 ${applied.runtime}，会话不变`
      : `已切换到 ${applied.runtime}。${carried}`) + resumed + adjustment,
    card: commandSummary(applied.unchanged ? `已经在用 ${applied.runtime}` : `已切换到 ${applied.runtime}`,
      [['Runtime', applied.runtime], ['模型', applied.model && !isRuntimeDefaultModel(applied.runtime, applied.model) ? applied.model : '默认']], {
        subtitle: applied.unchanged ? '会话不变' : undefined,
        template: applied.unchanged ? 'blue' : 'green', detail: [resumed.trim(), adjustment.trim()].filter(Boolean).join('\n'),
        footer: applied.unchanged ? undefined : `${carried}。`,
      }) };
  }

  let current = cached;
  try { current = await runtime.snapshot({ catalog: 'refresh' }); } catch { /* offline: cached options */ }
  const models = current.models ?? [];

  if (command.name === 'model') {
    const pattern = modelIdPattern(current.runtime);
    const ids = [...new Set(models.flatMap((model) => [model.id, model.resolvedModel].filter(Boolean)))];
    const selectable = ids.filter((id) => pattern.test(id));
    if (!command.arg) {
      const selected = currentModelEntry(current);
      const resolved = selected?.resolvedModel || current.resolvedModel;
      const lines = [`Runtime：${current.runtime}`, `当前模型：${modelText(current)}`];
      const chips = [['Runtime', current.runtime], ['当前模型', modelText(current)]];
      // The default already names the session's own model.
      if (resolved && !isRuntimeDefaultModel(current.runtime, current.model)) {
        lines.push(`实际模型：${resolved}`);
        chips.push(['实际模型', resolved]);
      }
      const catalog = modelMenu(models, current.runtime);
      const usage = '/model <名称> 切换，可以只打前缀。换 Runtime 用 /runtime';
      return { ok: true, text: [...lines, ...catalog.lines, usage].join('\n'),
        card: commandCard({ title: '模型', elements: [...facts(chips), ...catalog.elements,
          ...(!models.length ? [note('暂时读不到模型列表')] : []), note(usage)] }) };
    }
    const selector = parseRuntimeModelSelector(command.arg);
    const lookupName = selector.qualified ? selector.model : selector.raw;
    // The rule of the runtime that will serve the id, applied to the id alone:
    // the `dsh:`-style qualifier names the runtime, it is not part of the id, so
    // it must never count against the length bound. Measuring the whole
    // `command.arg` made a legal id fail only when it was written qualified, and
    // reported the length problem as a character problem.
    const problem = lookupName ? modelIdProblem(lookupName, current.runtime) : 'empty';
    if (problem) {
      // An id the catalogue reports but this rule refuses is not a typo: it is a
      // real route the runtime serves and OpenViking SuperAgent cannot address. Say which of the
      // two it is, and never touch the configuration over it. `known` compares
      // the catalogue against the spelling the user typed, so a refusal can
      // never be blamed on a name that was silently rewritten on the way in.
      const known = lookupName && ids.some((id) => id === lookupName || id === command.arg
        || id.endsWith(`/${lookupName}`));
      if (known) {
        const reason = problem === 'length'
          ? `${lookupName} 有 ${lookupName.length} 个字符，上限是 ${MODEL_ID_MAX_LENGTH} 个`
          : `${modelIdRefusal(lookupName, current.runtime)}，只接受字母、数字和 ${modelIdSymbols(current.runtime).join(' ')}`;
        return { ok: false, text: [
          `${lookupName} 在 ${current.runtime} 的模型目录里，但 /model 选不了它：${reason}。设置没有改动。`,
          '能选的模型：' + (selectable.length ? selectable.join('、') : '无'),
        ].join('\n') };
      }
      if (problem === 'length') {
        return { ok: false, text: `模型名太长：${lookupName.length} 个字符，最多 ${MODEL_ID_MAX_LENGTH} 个`
          + '（Runtime 前缀不算）' };
      }
      return { ok: false, text: lookupName ? `模型名不对：${lookupName}` : '模型名不对' };
    }
    const namedRuntime = getRuntimeDefinition(command.arg);
    const foreignRuntime = selector.runtime || namedRuntime?.id;
    if (foreignRuntime && foreignRuntime !== current.runtime) {
      return { ok: false, text: `/model 只选 ${current.runtime} 的模型。要用 ${foreignRuntime}，先发 /runtime ${foreignRuntime}` };
    }
    const matches = matchPrefix(lookupName, selectable);
    if (matches.length > 1) return { ok: false, text: `对得上好几个模型：${matches.join('、')}` };
    if (ids.length && !matches.length) {
      // Only what the rule accepts is a candidate, so the menu here can never
      // offer an id the very next command would refuse.
      return { ok: false, text: `${current.runtime} 没有这个模型：${lookupName}\n能选的：${selectable.length ? selectable.join('、') : '无'}\n换 Runtime 用 /runtime` };
    }
    const target = matches[0] || lookupName;
    const applied = await runtime.transition({ kind: 'select-model', selector: target,
      expectedRuntime: current.runtime, expectedRevision: current.revision });
    if (applied.ok === false) return { ok: false, text: applied.reason === 'model-capabilities-unavailable'
      ? '暂时读不到这个模型支持哪些推理档位，模型和档位都没改，过一会再发 /model'
      : '模型设置刚在别处被改过，这次没切，请再发一次 /model' };
    const model = applied.model || target;
    return { ok: true, text: (applied.unchanged
      ? `已经在用 ${model}`
      : `已切换到 ${model}，下一轮生效，上下文保留`) + settingsAdjustmentText(applied),
    card: commandSummary(applied.unchanged ? `已经在用 ${model}` : `已切换到 ${model}`,
      [['Runtime', current.runtime], ['模型', model], ...(applied.effort ? [['推理档位', applied.effort]] : [])], {
        subtitle: applied.unchanged ? undefined : '下一轮生效 · 上下文保留',
        template: applied.unchanged ? 'blue' : 'green', detail: settingsAdjustmentText(applied).trim(),
      }) };
  }

  const capabilities = current.capabilities ?? getRuntimeDefinition(current.runtime)?.capabilities;
  const effortControl = capabilities?.effortControl ?? 'unsupported';
  if (effortControl === 'unsupported') return { ok: false, text: effortUnsupported(current.runtime) };
  if (effortControl === 'remote-managed') return { ok: false, text: EFFORT_REMOTE };

  const supported = supportedModelEfforts(current);
  if (!supported.length) {
    const entry = currentModelEntry(current);
    const knownUnsupported = entry?.effortsKnown !== false && Array.isArray(entry?.efforts) && !entry.efforts.length;
    return { ok: !command.arg, text: knownUnsupported
      ? `${modelText(current)} 不支持调推理档位`
      : `推理档位：${current.effort || '未设置'}\n暂时读不到这个模型支持哪些档位，过一会再发 /effort` };
  }
  if (!command.arg) {
    return { ok: true, text: `推理档位：${current.effort || '未设置'}\n可选：${supported.join('、')}`,
      card: commandCard({ title: '推理档位', subtitle: modelText(current), elements: [
        ...facts([['当前档位', current.effort || '未设置'], ['可选', supported.join(' / ')]]),
        note('/effort <档位> 切换，下一轮生效，上下文保留'),
      ] }) };
  }
  const levels = matchPrefix(command.arg.toLowerCase(), supported);
  if (levels.length !== 1) {
    const head = levels.length > 1
      ? `对得上好几个档位：${levels.join('、')}`
      : `没有这个档位：${command.arg}`;
    return { ok: false, text: `${head}\n可选：${supported.join('、')}` };
  }
  const applied = await runtime.transition({
    kind: 'select-effort',
    effort: levels[0],
    expectedRuntime: current.runtime,
    expectedRevision: current.revision,
  });
  if (applied.ok === false && ['runtime-changed', 'stale-snapshot'].includes(applied.reason)) {
    return { ok: false, text: 'Runtime 刚在别处被改过，这次没改档位，请再发一次 /effort' };
  }
  if (applied.ok === false && applied.reason === 'remote-managed') return { ok: false, text: EFFORT_REMOTE };
  if (applied.ok === false && applied.reason === 'unsupported-effort-control') {
    return { ok: false, text: effortUnsupported(applied.runtime ?? current.runtime) };
  }
  if (applied.ok === false) return { ok: false, text: `这个模型不支持 ${levels[0]} 档位` };
  return {
    ok: true,
    text: applied.unchanged
      ? `推理档位已经是 ${levels[0]}`
      : `推理档位改成了 ${levels[0]}，下一轮生效，上下文保留`,
    card: commandSummary(applied.unchanged ? `推理档位已经是 ${levels[0]}` : `推理档位改成了 ${levels[0]}`,
      [['模型', modelText(current)], ['推理档位', levels[0]]], {
        subtitle: applied.unchanged ? undefined : '下一轮生效 · 上下文保留', template: applied.unchanged ? 'blue' : 'green' }),
  };
}
