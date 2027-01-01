// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Local slash commands. A message whose text starts with '/' is reserved for the
// daemon: it is handled here deterministically and replied to directly — it never
// reaches codex. Any unambiguous prefix of a command name works (/h → /help,
// /m gpt-5.5 → /model gpt-5.5); effort levels match by prefix too.

import { TONE, commandCard, commandSummary, factStrip, heading, markdown, note, table } from './command-cards.mjs';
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

// Default vocabulary for callers; command validation uses current model metadata.
export const EFFORT_LEVELS = getRuntimeDefinition(DEFAULT_RUNTIME_ID).efforts;

const COMMANDS = ['new', 'help', 'status', 'skills', 'runtime', 'model', 'effort', 'primary', 'tasks', 'task', 'worker'];

// Group commands are queries; task-commands.mjs scopes their tasks to the chat.
const PUBLIC_COMMANDS = new Set(['help', 'status', 'tasks', 'task']);

const PUBLIC_ONLY_TEXT = '群里只能用 /help、/status、/tasks、/task <编号>；其他命令和设置请在私聊里用。';

function changeFeedback(applied) {
  return {
    code: applied.unchanged ? 'unchanged' : 'applied',
    details: {
      resumedInputs: applied.resumedInputs || 0,
      modelReset: Boolean(applied.modelFallback),
      effortAdjusted: Boolean(applied.effortChanged),
    },
  };
}

function settingsAdjustmentText(result) {
  const lines = [];
  if (result.modelFallback) lines.push(`原模型 ${result.modelFallback.from} 已不可用，已恢复默认模型。`);
  if (result.effortChanged) lines.push(result.effort
    ? `推理档位已从 ${result.previousEffort || '未设置'} 调整为 ${result.effort}，以匹配目标模型。`
    : '目标模型不支持推理档位，已取消额外的 effort 配置。');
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
    const { value, option, form } = event.data?.interaction ?? {};
    if (event.chatType !== 'p2p' || !event.chatId || !event.replyRoute || value?.[CARD_COMMAND] !== '/tasks') return null;
    const arg = value.refresh === true ? value.arg : option;
    if (value.refresh === true && arg === '') return '/tasks';
    const validRev = Number.isSafeInteger(value.rev) && value.rev >= 1;
    if (value.refresh === true && validRev && /^(?:pause|resume|start|approve|retry|stop) t[0-9]{1,6}$/.test(arg ?? '')) {
      return `/tasks ${arg}`;
    }
    if (value.refresh === true && validRev && ['answer', 'resume'].includes(value.action) && /^t[0-9]{1,6}$/.test(value.id ?? '')) {
      const reply = String(form?.reply ?? '').trim();
      return reply ? `/tasks ${value.action} ${value.id} ${reply}` : `/tasks ${value.action} ${value.id}`;
    }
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
  ['/help', '显示群里可用的命令'],
  ['/status', '查看我是否在工作'],
  ['/tasks', '查看这个群里的后台任务'],
  ['/task <编号>', '查看这个群里的任务详情'],
];
const GROUP_HELP_NOTE = '在群里 @ 我后发命令。停止任务或修改设置请用私聊。';

function helpContent(snapshot, publicView) {
  if (publicView) return {
    intro: '群里可用的只读命令（支持前缀匹配，如 /h）：',
    sections: [['本群查询', GROUP_HELP]],
    footer: GROUP_HELP_NOTE,
    facts: [],
  };
  const effort = snapshot.capabilities?.effortControl === 'selectable';
  return {
    intro: '可用命令（支持前缀匹配，如 /h、/m）：',
    sections: [
      ['会话', [
        ['/help', '查看命令与当前配置'],
        ['/status', '查看工作状态与耗时'],
        ['/new', '清除上下文，开启新会话'],
      ]],
      ['后台任务与 Skills · 仅限 owner 私聊', [
        ['/skills', '查看已安装的 OpenViking Skills'],
        ['/worker', '打开 Worker 设置卡片；/worker slots <n> [reserved <m>] 设置全范围槽位'],
        ['/tasks [编号 | stop 编号]', '查看或停止后台任务'],
        ['/task <编号>', '查看后台任务详情'],
      ]],
      ['配置', [
        ['/runtime [名称]', '查看或切换 Runtime，可用 /run'],
        ['/model [名称]', '查看或切换模型，保留会话'],
        ['/effort [档位]', effort ? '查看或切换当前模型的推理档位' : '当前 Runtime 无本地档位配置'],
        ['/primary', '将此 IM 设为主 IM（仅限 owner 私聊）'],
        ['/primary status', '查看当前主 IM（仅限 owner 私聊）'],
      ]],
    ],
    footer: 'Slack 中请在命令前加一个空格，例如「 /primary」。',
    facts: [
      ['当前会话', snapshot.session?.id ?? snapshot.threadId ?? '（未连接）'],
      ['Runtime', snapshot.runtime ?? 'codex'],
      ['模型', modelText(snapshot)],
      ...(effort ? [['推理档位', snapshot.effort || '未设置']] : []),
    ],
  };
}

function helpLines({ intro, sections, footer, facts }) {
  const commands = sections.flatMap(([, rows]) => rows.map(([name, description]) => `${name} — ${description}`));
  const lines = [intro, ...commands, '', footer];
  if (facts.length) lines.push('', ...facts.map(([label, value]) => `${label}：${value}`));
  return lines.join('\n');
}

export function helpText(snapshot, { publicView = false } = {}) {
  return helpLines(helpContent(snapshot, publicView));
}

function commandHelp(snapshot, { publicView = false, error = null } = {}) {
  const help = helpContent(snapshot, publicView);
  // The session id is long: it goes in the small print, the rest on the strip.
  const [session, ...settings] = help.facts;
  const elements = [
    ...(error ? [heading(error)] : []),
    ...(settings.length ? [factStrip(settings)] : []),
    ...help.sections.flatMap(([label, rows]) => [
      ...(publicView ? [] : [heading(label)]),
      markdown(rows.map(([command, description]) => `**${command.replace(/</g, '＜').replace(/>/g, '＞')}**　<font color='grey'>${description}</font>`).join('\n')),
    ]),
    note(publicView ? help.footer : `支持前缀，例如 /h、/m。${session ? ` · 会话 ID：${session[1]}` : ''}`),
  ];
  const text = publicView && error ? `${error}\n\n${PUBLIC_ONLY_TEXT}`
    : (error ? `${error}\n\n` : '') + helpLines(help);
  return { ok: !error, text,
    card: commandCard({ title: publicView ? '群里可用的命令' : '命令帮助', template: error ? TONE.attention : TONE.neutral, elements }) };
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
      ? `状态：模型工作中，已持续 ${durationText(nowMs - status.startedAtMs)}`
      : '状态：模型工作中';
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
  return commandCard({ title: '新会话', elements: [
    factStrip([['Runtime', snapshot.runtime ?? 'codex'], ...(known ? [['Model', modelText(snapshot)]] : [])]),
    note(threadId ? `会话 ID：${threadId}` : '待 Runtime 重连'),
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
  if (queued > 0) lines.push(`排队消息：${queued}`);
  return lines.join('\n');
}

// What a catalogue entry looks like in a menu: its display name first when it
// adds information beyond the id, with the selectable id (and resolved version
// if distinct) in parentheses so text `/model` callers can still type the id.
function modelEntryLabel(entry) {
  const name = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
  if (name && name.toLowerCase() !== entry.id.toLowerCase()) {
    const details = [...new Set([entry.id, entry.resolvedModel].filter((value) => value && value !== name))];
    return `${name}（${details.join(' · ')}）`;
  }
  const details = [...new Set([entry.resolvedModel].filter((value) => value && value !== entry.id))];
  return entry.id + (details.length ? `（${details.join(' · ')}）` : '');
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
  else if (models.length) lines.push('可选：无 — 目录里的 ID 都不符合当前 Runtime 的 /model 规则');
  else lines.push('模型列表暂不可用');
  if (refused.length) {
    lines.push('以下模型在目录里但 OpenViking SuperAgent 当前规则不接受（配置不会改动）：');
    for (const entry of refused) lines.push(`  ${entry.id}（${modelIdRefusal(entry.id, runtime)}）`);
  }
  const lists = [
    ['可选模型', '名称或实际版本', acceptable.map((entry) => ({ model: entry.id,
      details: [entry.displayName, entry.resolvedModel].filter((value) => value && value !== entry.id).join(' · ') || '—' }))],
    ['目录中暂不可选', '原因', refused.map((entry) => ({ model: entry.id, details: modelIdRefusal(entry.id, runtime) }))],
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
// The owner's /skills: the private Skills, and whether each line also pushes
// the ones that may fit (agents[].ovSkillRecall). Without the push, the work
// still finds them where it looks things up (an openviking_find).
export function skillsCommandReply({ skills = [], recallEnabled = false, error = null } = {}) {
  const recallState = recallEnabled ? '已开启' : '关闭（查记忆时按需发现）';
  if (error) {
    const text = `获取 OpenViking Skills 失败：${error}`;
    return {
      ok: false,
      text,
      card: commandCard({
        title: 'OpenViking Skills',
        template: TONE.attention,
        elements: [
          factStrip([['自动推送', recallState]]),
          markdown(text),
        ],
      }),
    };
  }
  const items = Array.isArray(skills) ? skills : [];
  if (!items.length) {
    const text = `当前未安装任何 OpenViking Skill（自动推送：${recallState}）。`;
    return {
      ok: true,
      text,
      card: commandCard({
        title: 'OpenViking Skills',
        template: TONE.neutral,
        elements: [
          factStrip([['已安装', '0 个'], ['自动推送', recallState]]),
          markdown('当前未安装任何私有 Skill。可发送 SKILL.md、Git 地址或 `.zip`/`.skill` 包让我安装（需 owner 发起或确认）。'),
        ],
      }),
    };
  }
  const textLines = [`已安装 ${items.length} 个 OpenViking Skill（自动推送：${recallState}）：`];
  const mdLines = [];
  for (const skill of items) {
    const name = String(skill.name ?? '').trim();
    const description = String(skill.description ?? '').replace(/\s+/g, ' ').trim();
    const short = description.length > 120 ? `${description.slice(0, 119)}…` : description;
    const root = String(skill.root_uri || skill.uri || '').replace(/\/SKILL\.md$/, '').replace(/\/+$/, '');
    const uri = root ? `${root}/SKILL.md` : '';
    textLines.push(`- ${name}${short ? `：${short}` : ''}${uri ? ` (${uri})` : ''}`);
    mdLines.push(`- **${name}**${short ? `　<font color='grey'>${short}</font>` : ''}`);
  }
  return {
    ok: true,
    text: textLines.join('\n'),
    card: commandCard({
      title: 'OpenViking Skills',
      template: TONE.neutral,
      elements: [
        factStrip([['已安装', `${items.length} 个`], ['自动推送', recallState]]),
        markdown(mdLines.join('\n')),
        note('私有目录：viking://~/skills'),
      ],
    }),
  };
}

export async function executeCommand(command, runtime, { primary, tasks, worker, skills, statusExtra = () => '', runtimeCard = null, statusCard = null, publicView = false, availability = null, expectedRevision } = {}) {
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
  if (command.name === 'skills') {
    return skills ? skills(command) : { ok: false, text: '当前环境未配置 OpenViking，不支持 /skills。' };
  }
  const cached = await runtime.snapshot({ catalog: 'cached' });
  if (expectedRevision !== undefined && expectedRevision !== cached.revision) {
    return { ok: false, code: 'stale', text: 'Router 设置已变更，请刷新后重试。' };
  }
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
      text: threadId ? `已开启新会话：${threadId}` : '已清除会话，重连后将开启新会话',
      card: newSessionCard(cached, threadId),
    };
  }

  if (command.name === 'runtime') {
    const startable = availability
      ? RUNTIME_IDS.filter((id) => availability[id]?.available !== false) : RUNTIME_IDS;
    const options = (startable.length ? startable : RUNTIME_IDS).join('、');
    if (!command.arg) {
      let card;
      if (runtimeCard) {
        // The card offers the router's live models: refresh the catalogue.
        let current = cached;
        try { current = await runtime.snapshot({ catalog: 'refresh' }); } catch { /* offline: cached options */ }
        card = await runtimeCard(current);
      }
      return { ok: true, text: `当前 Runtime：${cached.runtime}\n可选：${options}\n用法：/runtime <名称>（可简写 /run）`, ...(card ? { card } : {}) };
    }
    const matches = matchPrefix(command.arg.toLowerCase(), Object.keys(RUNTIME_ALIASES));
    const targets = [...new Set(matches.map((alias) => RUNTIME_ALIASES[alias]))];
    if (targets.length !== 1) {
      return { ok: false, code: 'runtime_unavailable', text: `未知或有歧义的 Runtime：${command.arg}\n可选：${options}` };
    }
    const applied = await runtime.transition({ kind: 'select-runtime', runtime: targets[0],
      expectedRuntime: cached.runtime, expectedRevision: cached.revision, resumeInterrupted: true });
    if (applied.ok === false) return { ok: false, code: 'stale', text: 'Runtime 已变更，请重试 /runtime' };
    const adjustment = settingsAdjustmentText(applied);
    const resumed = applied.resumedInputs > 0
      ? `\n被打断的 ${applied.resumedInputs} 条消息由 ${applied.runtime} 接着处理，不用重发`
      : '';
    return { ok: true, ...changeFeedback(applied), text: (applied.unchanged
      ? `当前已是 Runtime：${applied.runtime}（会话保留）`
      : `已切换 Runtime：${applied.runtime}。会尝试从 OV 接上历史对话；隐藏思考和未落盘的工具过程不会继承`) + resumed + adjustment,
    card: commandSummary(applied.unchanged ? 'Runtime 未变' : 'Runtime 已切换', [['Runtime', applied.runtime]], {
      template: applied.unchanged ? TONE.neutral : TONE.done, detail: [resumed.trim(), adjustment.trim()].filter(Boolean).join('\n'),
      footer: applied.unchanged ? '当前会话保留。' : '会尝试从 OpenViking 接上对话历史。',
    }) };
  }

  let current = cached;
  try { current = await runtime.snapshot({ catalog: 'refresh' }); } catch { /* offline: cached options */ }
  if (expectedRevision !== undefined && expectedRevision !== current.revision) {
    return { ok: false, code: 'stale', text: 'Router 设置已变更，请刷新后重试。' };
  }
  const models = current.models ?? [];

  if (command.name === 'model') {
    const pattern = modelIdPattern(current.runtime);
    const ids = [...new Set(models.flatMap((model) => [model.id, model.resolvedModel].filter(Boolean)))];
    const selectable = ids.filter((id) => pattern.test(id));
    if (!command.arg) {
      const selected = currentModelEntry(current);
      const resolved = selected?.resolvedModel || current.resolvedModel;
      const lines = [`Runtime：${current.runtime}`, `当前模型：${modelText(current)}`];
      const facts = [['Runtime', current.runtime], ['当前模型', modelText(current)]];
      // The default already names the session's own model.
      if (resolved && !isRuntimeDefaultModel(current.runtime, current.model)) {
        lines.push(`实际模型：${resolved}`);
        facts.push(['实际模型', resolved]);
      }
      const catalog = modelMenu(models, current.runtime);
      const usage = '/model <名称>（支持前缀匹配）；切换 Runtime 请用 /runtime';
      return { ok: true, text: [...lines, ...catalog.lines, `用法：${usage}`].join('\n'),
        card: commandCard({ title: '模型', elements: [factStrip(facts), ...catalog.elements,
          ...(!models.length ? [note('模型列表暂不可用')] : []), note(usage)] }) };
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
        return { ok: false, code: 'model_invalid', text: [
          `这个模型 ID 在当前 Runtime 的目录里，但 OpenViking SuperAgent 的 /model 不接受它：${lookupName}`,
          `原因：${reason}。配置本身不会被改动。`,
          '可选的模型：' + (selectable.length ? selectable.join('、') : '（无）'),
        ].join('\n') };
      }
      if (problem === 'length') {
        return { ok: false, code: 'model_invalid', text: `模型名太长：${lookupName.length} 个字符，上限是 ${MODEL_ID_MAX_LENGTH} 个`
          + '（Runtime 限定符不计入）' };
      }
      return { ok: false, code: 'model_invalid', text: lookupName ? `无效的模型名：${lookupName}` : '无效的模型名' };
    }
    const namedRuntime = getRuntimeDefinition(command.arg);
    const foreignRuntime = selector.runtime || namedRuntime?.id;
    if (foreignRuntime && foreignRuntime !== current.runtime) {
      return { ok: false, code: 'model_runtime_mismatch', text: `/model 只选择当前 Runtime（${current.runtime}）的模型；请先 /runtime ${foreignRuntime}` };
    }
    const matches = matchPrefix(lookupName, selectable);
    if (matches.length > 1) return { ok: false, code: 'model_ambiguous', text: `模型名有歧义：${matches.join('、')}` };
    if (ids.length && !matches.length) {
      // Only what the rule accepts is a candidate, so the menu here can never
      // offer an id the very next command would refuse.
      return { ok: false, code: 'model_unknown', text: `未找到模型：${lookupName}\n可选：${selectable.length ? selectable.join('、') : '（无）'}\n切换 Runtime 请用 /runtime` };
    }
    const target = matches[0] || lookupName;
    const applied = await runtime.transition({ kind: 'select-model', selector: target,
      expectedRuntime: current.runtime, expectedRevision: current.revision });
    if (applied.ok === false) return { ok: false, code: applied.reason === 'model-capabilities-unavailable' ? 'capabilities_unavailable' : 'stale', text: applied.reason === 'model-capabilities-unavailable'
      ? '暂时无法确认目标模型支持的推理档位，模型和档位均未修改，请稍后重试 /model'
      : '模型设置已变更，请重试 /model' };
    return { ok: true, ...changeFeedback(applied), text: (applied.unchanged
      ? `当前已是模型：${applied.model || target}（上下文保留）`
      : `已切到 ${applied.model || target}（从你下次发消息起生效，上下文保留）`) + settingsAdjustmentText(applied),
    card: commandSummary(applied.unchanged ? '模型未变' : '模型已切换', [['Runtime', current.runtime], ['模型', applied.model || target]], {
      template: applied.unchanged ? TONE.neutral : TONE.done, detail: settingsAdjustmentText(applied).trim(),
      footer: applied.unchanged ? '当前会话保留。' : '从你下次发消息起生效；正在执行的任务不受影响，当前会话保留。',
    }) };
  }

  const capabilities = current.capabilities ?? getRuntimeDefinition(current.runtime)?.capabilities;
  const effortControl = capabilities?.effortControl ?? 'unsupported';
  if (effortControl === 'unsupported') {
    return {
      ok: false, code: 'effort_unsupported',
      text: '当前 Runtime 不支持 daemon 侧 /effort 配置',
    };
  }

  const supported = supportedModelEfforts(current);
  if (!supported.length) {
    const entry = currentModelEntry(current);
    const knownUnsupported = entry?.effortsKnown !== false && Array.isArray(entry?.efforts) && !entry.efforts.length;
    return { ok: !command.arg, code: knownUnsupported ? 'effort_unsupported' : 'capabilities_unavailable', text: knownUnsupported
      ? '当前模型不支持配置推理档位'
      : `当前推理档位：${current.effort || '未设置'}\n当前模型没有可用的推理档位信息，请稍后重试 /effort` };
  }
  if (!command.arg) {
    return { ok: true, text: `当前推理档位：${current.effort}\n可选：${supported.join('、')}`,
      card: commandCard({ title: '推理档位', elements: [
        factStrip([['模型', modelText(current)], ['当前档位', current.effort || '未设置']]),
        markdown(`<font color='grey'>可选</font>　${supported.map((level) => (level === current.effort ? `**${level}**` : level)).join(' · ')}`),
        note('/effort <档位> 切换，当前会话保留。'),
      ] }) };
  }
  const levels = matchPrefix(command.arg.toLowerCase(), supported);
  if (levels.length !== 1) {
    const head = levels.length > 1
      ? `档位有歧义：${levels.join('、')}`
      : `不支持的档位：${command.arg}`;
    return { ok: false, code: 'effort_invalid', text: `${head}\n可选：${supported.join('、')}` };
  }
  const applied = await runtime.transition({
    kind: 'select-effort',
    effort: levels[0],
    expectedRuntime: current.runtime,
    expectedRevision: current.revision,
  });
  if (applied.ok === false && ['runtime-changed', 'stale-snapshot'].includes(applied.reason)) {
    return {
      ok: false, code: 'stale',
      text: 'Runtime 在命令排队期间已变更，请重试 /effort',
    };
  }
  if (applied.ok === false && applied.reason === 'unsupported-effort-control') {
    return {
      ok: false, code: 'effort_unsupported',
      text: '当前 Runtime 不支持 daemon 侧 /effort 配置',
    };
  }
  if (applied.ok === false) {
    return { ok: false, code: 'effort_invalid', text: `不支持的档位：${levels[0]}` };
  }
  return {
    ok: true, ...changeFeedback(applied),
    text: applied.unchanged
      ? `当前已是推理档位：${levels[0]}（上下文保留）`
      : `已切换推理档位：${levels[0]}（从你下次发消息起生效，上下文保留）`,
    card: commandSummary(applied.unchanged ? '推理档位未变' : '推理档位已切换', [['模型', modelText(current)], ['档位', levels[0]]], {
      template: applied.unchanged ? TONE.neutral : TONE.done, footer: applied.unchanged ? '当前会话保留。' : '从你下次发消息起生效；正在执行的任务不受影响，当前会话保留。' }),
  };
}
