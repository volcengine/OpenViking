// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Task queries answered by the Core. The owner sees all tasks in a direct chat;
// a group sees its own tasks through the same cards, without callback controls.
//
//   /tasks              live tasks, the last few that ended, slots in use
//   /tasks t12          one task: request, inputs, reports and their delivery
//   /task t12           one task, also available in a group
//   /tasks stop t12 …   stop it (and hand back what its worker never saw)
//
// The overview is also a card (Card JSON 2.0, a table per group of tasks),
// sent where the connector takes cards (Lark); elsewhere, and should the card
// be refused, the text goes. Direct-chat cards can refresh in place.

import { formatBytes } from './task-dirs.mjs';
import { TONE, cardText, commandCard, commandSummary, factLines, factStrip, heading, markdown, md, note } from './command-cards.mjs';
import { GOAL_LABELS, GoalError, goalConfirmation, goalErrorMessage, goalSyncMessage } from './goals.mjs';
import { workerCard, workerOverview } from './worker-card.mjs';
import { applyWorkerSetting } from './worker-settings-actions.mjs';

const TASK_ID = /^t[0-9]{1,6}$/;
const USAGE = '用法：/tasks 查看任务；/tasks <编号> 查看详情；/tasks stop <编号> [原因] 停止任务';
const WORKER_SLOTS_USAGE = '用法：/worker 打开设置卡片；/worker slots <1–64|default> [reserved <0–64|default>] 设置槽位，default 恢复实例默认。';
const GROUP_USAGE = '用法：/tasks 查看本群任务；/task <编号> 查看本群任务详情；停止任务请在私聊里用。';
const RECENT = 5;
const LIVE_SHOWN = 20;

const STATUS = { queued: '排队', running: '运行', waiting: '等待回复', blocked: '受阻', done: '完成', dropped: '无需处理', failed: '失败', stopped: '已停止' };
const STATE = { done: '完成', needs_user: '提问', blocked: '受阻', dropped: '无需处理', failed: '失败', progress: '进展' };
// Why a task moved to another runtime (tasks.mjs, task_handovers).
export const HANDOVER_REASON = { round: '新一轮请求，worker 已改用此 Runtime', exhausted: '原 Runtime 额度用尽', failing: '原 Runtime 持续失败' };
const DELIVERY = { sent: '已发出', silent: '未发（router 判定不必回复）', unrelayed: '未能转发', settled: '已了结', offered: '待 router 转发', pending: '待投递' };

function since(ms, now) {
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}` : `${Math.floor(hours / 24)} 天`;
}

function clock(ms) {
  const date = new Date(ms);
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// When /tasks measures a task from: a round that reopened an ended task was
// asked later than the task itself.
function askedAt(task) {
  return task.round_opened_at_ms ?? task.created_at_ms;
}

// How long a task has run: from when it was asked to when it ended, or to now
// while it is still going. The wait for a worker slot is part of it: the task
// record keeps no later start.
function duration(task, now) {
  return since(askedAt(task), task.ended_at_ms ?? now);
}

// The two moments duration() measures between, in one cell. A row is narrow:
// the end's date is left out when it is the start's day, and the years show
// only when the span crosses one.
function ranBetween(task) {
  const start = askedAt(task);
  const end = task.ended_at_ms;
  const years = Boolean(end) && new Date(start).getFullYear() !== new Date(end).getFullYear();
  const moment = (ms) => (years ? `${new Date(ms).getFullYear()}-${clock(ms)}` : clock(ms));
  if (!end) return `${moment(start)} → 进行中`;
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  const closing = moment(end);
  return `${moment(start)} → ${sameDay ? closing.slice(6) : closing}`;
}

// When a card was drawn, to the second: a refresh shows it took.
function drawnAt(ms) {
  const date = new Date(ms);
  return `更新于 ${[date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')}`;
}

function oneLine(text, chars) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > chars ? `${value.slice(0, chars)}…` : value;
}

// The text of an input line without its daemon metadata.
function said(text) {
  return String(text ?? '').replace(/^\[[^\]]*\]\s*/, '');
}

const SOURCE = { lark: '飞书', weixin: '微信', slack: 'Slack', telegram: 'Telegram', qq: 'QQ', onebot: 'QQ', dingtalk: '钉钉', email: '邮件' };

// Where a task was asked: a group by its name (clipped), a direct chat as one
// (it has no name; the requester says with whom), a mail by its source. A
// group whose name is not known yet shows the end of its id.
const TERMINAL_GOAL = new Set(['done', 'cancelled']);

function goalStateKey(task) {
  const goal = task.goal;
  if (!goal) return null;
  if (goal.syncError) return 'sync_error';
  if (goal.status === 'active') {
    if (task.status === 'running') return 'running';
    if (task.status === 'queued') return 'queued';
    return 'active';
  }
  return goal.status;
}

function goalLabel(task) {
  const goal = task.goal;
  if (!goal) return '';
  if (goal.syncError) return '同步受阻';
  return `${GOAL_LABELS[goal.status] ?? goal.status}${goal.pending ? '（同步中）' : ''}`;
}

function where(task) {
  if (task.kanban_id) return '私聊';
  const source = SOURCE[task.origin_source] ?? task.origin_source ?? '';
  const chat = task.chatName ? oneLine(task.chatName, 20)
    : task.origin_chat_type === 'p2p' ? `${source}私聊`
      : task.origin_chat ? `${source}群 …${task.origin_chat.slice(-6)}` : source;
  return `${chat}${task.origin_thread ? ' · 话题' : ''}`;
}

// How long a task has been at what it is doing: its running turn, its wait
// for a slot or an answer, or since it ended.
function elapsed(task, now) {
  if (task.status === 'running') return `${task.turnStartedAt ? since(task.turnStartedAt, now) : ''}（第 ${task.turns} 次运行）`;
  if (task.status === 'queued' || task.status === 'waiting') return since(task.updated_at_ms, now);
  return `${since(task.ended_at_ms ?? task.updated_at_ms, now)}前`;
}

function state(task, now) {
  if (task.goal) {
    const kind = goalStateKey(task);
    const goal = task.goal;
    const at = goal.updatedAt ?? task.updated_at_ms;
    if (kind === 'sync_error') return `同步受阻 · ${since(at, now)}前`;
    if (kind === 'running') return `运行 ${task.turnStartedAt ? since(task.turnStartedAt, now) : ''}（第 ${task.turns}/${goal.until} 轮）`.replace(' （', '（');
    if (kind === 'queued') return `排队 ${since(task.updated_at_ms, now)}`;
    if (kind === 'active') return `推进中（第 ${goal.turns}/${goal.until} 轮）`;
    if (kind === 'handing_off') return goal.handoff?.status === 'restarting' ? '重启交接中' : '交接中';
    if (kind === 'needs_user') return `等你答复 ${since(at, now)}`;
    if (kind === 'proposed') return `待确认建议 ${since(at, now)}`;
    if (kind === 'open') return '待办';
    if (kind === 'paused') return `已暂停 · ${since(at, now)}前`;
    if (kind === 'blocked') return `受阻 · ${since(at, now)}前`;
    if (kind === 'done') return `完成 · ${since(task.ended_at_ms ?? at, now)}前`;
    if (kind === 'cancelled') return `已取消 · ${since(task.ended_at_ms ?? at, now)}前`;
  }
  if (task.status === 'running') return `运行 ${elapsed(task, now)}`.replace(' （', '（');
  if (task.status === 'queued') return `排队 ${elapsed(task, now)}`;
  if (task.status === 'waiting') return `等 ${task.requester_name ?? '请求人'} 回复 ${elapsed(task, now)}`;
  return `${STATUS[task.status] ?? task.status} · ${elapsed(task, now)}`;
}

// A task that left the runtime it was asked onto, or one that could not serve.
function moved(task) {
  return `已从 ${task.movedFrom} 切到 ${task.runtime}`;
}

// What else marks a task in a list: more than one round, the task it follows.
function extras(task) {
  if (task.goal) {
    return [
      `多轮 ${task.goal.turns}/${task.goal.until} 轮`,
      ...(task.goal.pending ? ['同步中'] : []),
      ...(task.movedFrom ? [moved(task)] : []),
    ];
  }
  return [
    ...(task.round > 1 ? [`${task.round} 次请求`] : []),
    ...(task.parent_id ? [`跟进 ${task.parent_id}`] : []),
    // What task_create asked its worker to run on, a runtime it had to leave,
    // and what a worker's CLI refused of it.
    ...(task.worker_profile ? [`Worker 配置 ${task.worker_profile}`] : []),
    ...(task.movedFrom ? [moved(task)] : task.asked_runtime ? [`指定 ${task.asked_runtime}`] : []),
    ...(task.asked_model ? [`模型 ${task.asked_model}`] : []),
    ...(task.asked_effort ? [`档位 ${task.asked_effort}`] : []),
    ...(task.refused ?? []).map((entry) => `${entry.runtime} 不支持${entry.what === 'model' ? '模型' : '档位'} ${entry.value}`),
  ];
}

// What became of its latest result, for a task that has one to show.
function delivered(task, labels = DELIVERY) {
  if (task.goal) return '';
  return task.report?.delivery && ['done', 'dropped', 'failed', 'waiting', 'blocked'].includes(task.status)
    ? labels[task.report.delivery] ?? '' : '';
}

function line(task, now) {
  const result = delivered(task);
  return `${task.id} ${state(task, now)}「${oneLine(task.title, 40)}」${task.requester_name ?? '未知'} · ${where(task)}${extras(task).map((extra) => ` · ${extra}`).join('')}${result ? ` · 结果${result}` : ''}`;
}

function isRunningTask(task) {
  return task.goal ? ['running', 'active', 'handing_off'].includes(goalStateKey(task)) : task.status === 'running';
}

function isQueuedTask(task) {
  return task.goal ? goalStateKey(task) === 'queued' : task.status === 'queued';
}

function isWaitingTask(task) {
  return task.goal ? ['needs_user', 'proposed'].includes(goalStateKey(task)) : task.status === 'waiting' && !task.dormant;
}

function isPausedTask(task) {
  return task.goal ? ['paused', 'blocked', 'sync_error'].includes(goalStateKey(task)) : false;
}

function isBacklogTask(task) {
  return task.goal ? goalStateKey(task) === 'open' : false;
}

// The tasks that have not ended, by what they are doing: a worker on them
// (running, or queued for a slot), a question waiting for a person, paused or
// blocked multi-turn tasks, backlog items, or one nobody answered for days (dormant).
function liveCounts(live) {
  const count = (test) => live.filter(test).length;
  return [
    ['运行中', count(isRunningTask)],
    ['排队', count(isQueuedTask)],
    ['等待回复', count(isWaitingTask)],
    ['已暂停', count(isPausedTask)],
    ['待办', count(isBacklogTask)],
    ['久未回复', count((task) => task.dormant)],
  ];
}

// The one line /status adds when there are tasks at work.
export function taskStatusLine(tasks, { includeGoals = false } = {}) {
  if (!tasks) return '';
  const { live } = tasks.overview({ recent: 0, includeGoals });
  if (live.length === 0) return '';
  const parts = liveCounts(live).filter(([, n]) => n > 0).map(([label, n]) => `${label} ${n}`);
  return `后台任务：${parts.join(' · ')}（/tasks 查看）`;
}

// The questions nobody answered for days, in one line at the end: still
// waiting, but out of the router's task hints.
function dormantLines(lines, dormant, days, now, { publicView = false } = {}) {
  if (dormant.length === 0) return;
  const shown = dormant.slice(0, LIVE_SHOWN).map((task) => `${task.id} 等 ${task.requester_name ?? '请求人'} ${since(task.updated_at_ms, now)}`);
  lines.push('', `久未回复（${days} 天以上无动静${publicView ? '' : '，router 的任务提示里不再出现；/tasks stop <编号> 可关闭'}）`,
    `${shown.join('、')}${dormant.length > LIVE_SHOWN ? ` 等 ${dormant.length} 个` : ''}`);
}

function section(lines, title, tasks, now) {
  if (tasks.length === 0) return;
  lines.push('', title);
  for (const task of tasks.slice(0, LIVE_SHOWN)) lines.push(line(task, now));
  if (tasks.length > LIVE_SHOWN) lines.push(`…另有 ${tasks.length - LIVE_SHOWN} 个`);
}

// The overview, in the order both forms show it: tasks with a worker on them
// first, then the questions waiting for a person, the latest asked first, the
// tasks that ended last, and those nobody answered for days, in one line: a
// question nobody answers never takes the place of work being done.
function overviewParts(view) {
  const { live, ended, total, slots, disk } = view;
  const byUpdated = (a, b) => (b.goal?.updatedAt ?? b.updated_at_ms) - (a.goal?.updatedAt ?? a.updated_at_ms);
  const optional = new Set(['已暂停', '待办', '久未回复']);
  return {
    counts: liveCounts(live).filter(([label, n]) => n > 0 || !optional.has(label)),
    slots: `共 ${total} 个 · worker 槽位 ${slots.used}/${slots.of}（跟进预留 ${slots.reserved}/${slots.reservedOf}）`,
    disk: disk ? `任务目录占用 ${formatBytes(disk.bytes)}${disk.budget > 0 ? `（上限 ${formatBytes(disk.budget)}）` : ''}` : null,
    sections: [
      ['进行中', [...live.filter(isRunningTask), ...live.filter(isQueuedTask)]],
      ['等待回复', live.filter(isWaitingTask).sort(byUpdated)],
      ['已暂停', live.filter(isPausedTask).sort(byUpdated)],
      ['待办', live.filter(isBacklogTask).sort(byUpdated)],
      ['最近结束', ended],
    ],
    dormant: live.filter((task) => task.dormant).sort(byUpdated),
  };
}

function overviewText(view, now, { publicView = false } = {}) {
  const parts = overviewParts(view);
  const lines = [`${publicView ? '本群的' : ''}后台任务：${parts.counts.map(([label, n]) => `${label} ${n}`).join(' · ')} · ${parts.slots}`];
  if (parts.disk) lines.push(parts.disk);
  for (const [title, tasks] of parts.sections) section(lines, title, tasks, now);
  dormantLines(lines, parts.dormant, view.dormantDays, now, { publicView });
  lines.push('', publicView ? GROUP_USAGE : USAGE);
  return lines.join('\n');
}

// ---- the overview as a card (Lark, Card JSON 2.0) ----------------------------

// The callback value on a card control that runs a command (commands.mjs).
export const CARD_COMMAND = 'superagent_command';

// The refresh button: it runs /tasks with the argument it carries (none, or
// the task its card shows), and the answer redraws the card it is on.
function refreshButton(arg) {
  return { tag: 'button', text: plain('刷新'), type: 'default', size: 'medium',
    behaviors: [{ type: 'callback', value: { [CARD_COMMAND]: '/tasks', arg, refresh: true } }] };
}

// A choice that redraws the card it was made on rather than send a new one.
export function refreshesCard(event) {
  return event?.messageType === 'card_action' && event.data?.interaction?.value?.refresh === true
    && /^om_[A-Za-z0-9_-]{8,}$/.test(event.parentId ?? '');
}

// Controls side by side, on a phone too: the first takes what the other leaves.
function controls(fill, button) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: [
    { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [fill] },
    { tag: 'column', width: 'auto', vertical_align: 'center', elements: [button] },
  ] };
}

// A task's status as a coloured tag.
const TAG = {
  running: ['运行中', 'blue'], queued: ['排队', 'wathet'], waiting: ['等待回复', 'orange'], done: ['完成', 'green'],
  blocked: ['受阻', 'red'], failed: ['失败', 'carmine'], dropped: ['无需处理', 'neutral'], stopped: ['已停止', 'neutral'],
};
// The delivery states in a few characters, for a line of small print.
const CELL_DELIVERY = { ...DELIVERY, silent: '未发', offered: '待转发' };

function plain(content, style = {}) {
  return { tag: 'plain_text', content: cardText(content), ...style };
}

// One group of tasks as a table without a header row, a task a line: its id,
// its status, then the title over when it ran, who asked and where in small
// print, and how long it took at the end. A task at work has no result yet.
const GOAL_TAG = {
  sync_error: ['同步受阻', 'red'],
  running: ['运行中', 'blue'],
  queued: ['排队', 'wathet'],
  active: ['推进中', 'blue'],
  handing_off: ['交接中', 'wathet'],
  needs_user: ['等你答复', 'orange'],
  proposed: ['待确认', 'orange'],
  open: ['待办', 'wathet'],
  paused: ['已暂停', 'orange'],
  blocked: ['受阻', 'red'],
  done: ['完成', 'green'],
  cancelled: ['已取消', 'neutral'],
};

function taskTag(task) {
  if (task.goal) return GOAL_TAG[goalStateKey(task)] ?? [task.goal.status, 'wathet'];
  return TAG[task.status] ?? [task.status, 'wathet'];
}

function taskRows(tasks, now, { result }) {
  const cell = (width, content, extra = {}) => ({ tag: 'column', width, ...extra, elements: [{ tag: 'markdown', content }] });
  return tasks.slice(0, LIVE_SHOWN).map((task) => {
    const [label, color] = taskTag(task);
    const more = extras(task);
    const title = md(`${oneLine(task.title, 120)}${more.length ? `（${more.join(' · ')}）` : ''}`);
    const detail = md([ranBetween(task), task.requester_name ?? '未知', where(task),
      ...(result ? [delivered(task, CELL_DELIVERY)] : [])].filter(Boolean).join(' · '));
    return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: [
      cell('32px', `**${task.id}**`),
      cell('64px', `<text_tag color='${color}'>${label}</text_tag>`),
      cell('weighted', `${title}\n<font color='grey'>${detail}</font>`, { weight: 1 }),
      cell('auto', `<font color='grey'>${duration(task, now)}</font>`),
    ] };
  });
}

function overviewCard(view, now, { publicView = false } = {}) {
  const parts = overviewParts(view);
  const grey = { text_size: 'notation', text_color: 'grey' };
  const elements = [factStrip(parts.counts.map(([label, n]) => [label, String(n)]))];
  for (const [title, tasks] of parts.sections) {
    if (tasks.length === 0) continue;
    elements.push(heading(title), ...taskRows(tasks, now, { result: title !== '进行中' }));
    if (tasks.length > LIVE_SHOWN) elements.push({ tag: 'div', text: plain(`…另有 ${tasks.length - LIVE_SHOWN} 个`, grey) });
  }
  if (parts.dormant.length) {
    const shown = parts.dormant.slice(0, LIVE_SHOWN).map((task) => `${task.id} 等 ${task.requester_name ?? '请求人'} ${since(task.updated_at_ms, now)}`);
    elements.push({ tag: 'div', text: plain(`久未回复（${view.dormantDays} 天以上无动静，router 的任务提示里不再出现）：${shown.join('、')}`
      + `${parts.dormant.length > LIVE_SHOWN ? ` 等 ${parts.dormant.length} 个` : ''}`) });
  }
  // Choosing a task sends its card, as /tasks <id> would (commands.mjs,
  // commandCandidate): every task the card lists, the dormant ones too.
  if (!publicView) {
    const listed = [...parts.sections.flatMap(([, tasks]) => tasks.slice(0, LIVE_SHOWN)), ...parts.dormant.slice(0, LIVE_SHOWN)];
    const refresh = refreshButton('');
    elements.push(listed.length ? controls({
      tag: 'select_static', placeholder: plain('查看任务详情…'), width: 'fill',
      options: listed.map((task) => ({ text: plain(`${task.id}「${oneLine(task.title, 30)}」`), value: task.id })),
      behaviors: [{ type: 'callback', value: { [CARD_COMMAND]: '/tasks' } }],
    }, refresh) : refresh);
  }
  elements.push({ tag: 'div', text: plain([drawnAt(now), parts.slots, ...(parts.disk ? [parts.disk] : []),
    publicView ? '/task <编号> 查看本群任务详情' : '/tasks <编号> 查看详情 · /tasks stop <编号> [原因] 停止任务'].join(' · '), grey) });
  return commandCard({ title: `${publicView ? '本群的' : ''}后台任务`, elements, update: true });
}

// ---- one task as a card ------------------------------------------------------

const HEADER = { waiting: TONE.attention, done: TONE.done, blocked: TONE.failed, failed: TONE.failed, stopped: TONE.stopped };
const REPORT_TAG = { done: ['完成', 'green'], needs_user: ['提问', 'orange'], blocked: ['受阻', 'red'], dropped: ['无需处理', 'neutral'], failed: ['失败', 'carmine'] };
const INPUT_TAG = { 追加: 'blue', 已退回: 'neutral', 背景: 'wathet', 备注: 'green' };

// A detail table: its text wraps in the cell (up to a few lines), so a request
// or a result can be read without opening it.
function detailTable(columns, rows) {
  return {
    tag: 'table', page_size: 10, row_height: 'auto', row_max_height: '124px',
    header_style: { background_style: 'grey', bold: true },
    columns: columns.map(([name, display_name, width, data_type = 'text']) => ({ name, display_name, data_type, ...(width ? { width } : {}) })),
    rows,
  };
}

function detailCard(task, parts, now, { live, publicView = false }) {
  // Who asked, where and when on the strip; what only some tasks have, a line each.
  const facts = [
    ...(task.parent_id ? [['跟进自', task.parent_id]] : []),
    ...(parts.children ? [['后续任务', parts.children]] : []),
    ...(parts.runtime ? [['Runtime', parts.runtime]] : []),
    ...(task.worker_profile ? [['Profile', task.worker_profile]] : []),
    ...(task.note ? [['Router 备注', oneLine(task.note, 400)]] : []),
    ...(parts.artifacts.length ? [['产出', parts.artifacts.join('、')]] : []),
    ...(task.lastError ? [['最近一次失败', `${clock(task.lastError.occurred_at_ms)} ${oneLine(task.lastError.summary, 400)}`]] : []),
  ];
  // Round 1 is the request the task was created with; the rest reopened it.
  const first = task.rounds.find((round) => round.round === 1);
  const rounds = [
    { round: '第 1 次', at: clock(task.created_at_ms), requester: first?.requester_name ?? task.requester_name ?? '未知',
      text: parts.request.join('\n'), outcome: first?.outcome ? STATUS[first.outcome] ?? first.outcome : task.round === 1 ? STATUS[task.status] ?? task.status : '' },
    ...parts.rounds.map((round) => ({ round: `第 ${round.round} 次`, at: clock(round.at), requester: round.requester, text: round.text, outcome: round.outcome })),
  ].slice(-10);
  const elements = [
    factStrip([['请求人', task.requester_name ?? '未知'], ['位置', where(task)], ['创建于', clock(task.created_at_ms)]]),
    ...(task.dormant ? [note(DORMANT_NOTE.replace(/^（|）$/g, ''))] : []),
    ...(facts.length ? [factLines(facts.map(([key, value]) => [key, oneLine(value, 600)]))] : []),
    heading('请求'),
    // One request reads as text; the table is for a task asked more than once.
    rounds.length === 1 ? { tag: 'div', text: plain(oneLine(rounds[0].text, 600)) }
      : detailTable([['round', '轮次', '80px'], ['at', '时间', '110px'], ['requester', '请求人'], ['text', '内容', '320px'], ['outcome', '结果']],
        rounds.map((round) => ({ ...round, requester: cardText(round.requester), text: cardText(oneLine(round.text, 600)) }))),
  ];
  if (parts.followUps.length) {
    elements.push(heading(`追加与上下文（${parts.followUps.length}）`),
      detailTable([['round', '轮次', '80px'], ['at', '时间', '110px'], ['tag', '类型', '100px', 'options'], ['text', '内容', '320px'], ['read', 'worker']],
        parts.followUps.slice(-10).map((input) => ({ round: `第 ${input.round} 轮`, at: clock(input.at),
          tag: [{ text: input.tag, color: INPUT_TAG[input.tag] ?? 'blue' }], text: cardText(oneLine(input.text, 600)), read: READ(input.read) }))));
  }
  if (parts.reports.length) {
    elements.push(heading('结果'),
      detailTable([['round', '轮次', '80px'], ['at', '时间', '110px'], ['state', '类型', '100px', 'options'], ['delivery', '投递'], ['text', '内容', '320px']],
        parts.reports.slice(-5).map((report) => {
          const [label, color] = REPORT_TAG[report.state] ?? [STATE[report.state] ?? report.state, 'blue'];
          return { round: `第 ${report.round} 轮`, at: clock(report.at), state: [{ text: label, color }], delivery: report.delivery,
            text: cardText(oneLine(report.text, 600)) };
        })));
  }
  if (parts.handovers.length) {
    elements.push(heading('Runtime 交接'),
      detailTable([['at', '时间', '110px'], ['round', '轮次', '80px'], ['move', '交接'], ['reason', '原因']],
        parts.handovers.slice(-5).map((handover) => ({ at: clock(handover.at), round: `第 ${handover.round} 轮`, move: `${handover.from} → ${handover.to}`,
          reason: `${handover.reason}${handover.pending ? '；新 worker 还没完成一次运行' : ''}` }))));
  }
  const small = `${drawnAt(now)} · worker 运行 ${task.turns} 次 · 目录 ${parts.dir}`;
  elements.push(publicView ? note(`${small} · /tasks 查看本群任务`)
    : controls(note(`${small} · ${live ? `/tasks stop ${task.id} [原因] 停止任务 · ` : ''}/tasks 查看全部任务`), refreshButton(task.id)));
  return commandCard({ title: cardText(`${task.id}「${oneLine(task.title, 80)}」`), subtitle: cardText(state(task, now)),
    template: HEADER[task.status] ?? TONE.neutral, elements, update: true });
}

function clipText(text, max = 3000) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max).toWellFormed()}\n…后文已省略，完整内容保留在 OpenViking 文件中。` : value;
}

function goalHeaderTone(goal) {
  if (goal.syncError || goal.status === 'blocked') return TONE.failed;
  if (['needs_user', 'proposed', 'paused'].includes(goal.status)) return TONE.attention;
  if (goal.status === 'done') return TONE.done;
  if (goal.status === 'cancelled') return TONE.stopped;
  return TONE.neutral;
}

function goalCommandHint(task) {
  const goal = task.goal;
  if (goal.syncError) return `/tasks retry ${task.id} 重试同步 · /tasks stop ${task.id} 取消任务`;
  if (goal.status === 'active' || goal.status === 'handing_off') return `/tasks pause ${task.id} 暂停 · /tasks stop ${task.id} 取消任务`;
  if (goal.status === 'needs_user') return `/tasks answer ${task.id} <答复> 回复并继续 · /tasks stop ${task.id} 取消任务`;
  if (['paused', 'blocked'].includes(goal.status)) return `/tasks resume ${task.id} [说明] 继续 · /tasks stop ${task.id} 取消任务`;
  if (goal.status === 'proposed') return `/tasks start ${task.id} 开始 · /tasks approve ${task.id} 收入待办 · /tasks stop ${task.id} 驳回`;
  if (goal.status === 'open') return `/tasks start ${task.id} 开始 · /tasks stop ${task.id} 取消`;
  return '';
}

function goalActionButton(name, label, arg, rev, type = 'default') {
  return {
    tag: 'button', name, text: plain(label), type, size: 'medium',
    behaviors: [{ type: 'callback', value: { [CARD_COMMAND]: '/tasks', arg, rev, refresh: true } }],
  };
}

function goalButtonRow(buttons) {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: buttons.map((button) => ({ tag: 'column', width: 'auto', elements: [button] })),
  };
}

function goalControls(task) {
  const goal = task.goal;
  const id = task.id;
  const rev = goal.revision;
  if (TERMINAL_GOAL.has(goal.status) && !goal.syncError) return [];
  if (goal.syncError) {
    return [goalButtonRow([
      goalActionButton(`retry_${id}`, '重试同步', `retry ${id}`, rev, 'primary'),
      goalActionButton(`stop_${id}`, '取消任务', `stop ${id}`, rev),
    ])];
  }
  if (goal.status === 'active' || goal.status === 'handing_off') {
    return [goalButtonRow([
      goalActionButton(`pause_${id}`, '暂停', `pause ${id}`, rev, 'default'),
      goalActionButton(`stop_${id}`, '取消任务', `stop ${id}`, rev),
    ])];
  }
  if (goal.status === 'needs_user' || ['paused', 'blocked'].includes(goal.status)) {
    const isAnswer = goal.status === 'needs_user';
    const isHandoffApproval = isAnswer && goal.handoff?.status === 'awaiting_approval';
    const action = isAnswer ? 'answer' : 'resume';
    return [{
      tag: 'form', name: `goal_${action}_${id}`,
      elements: [
        {
          tag: 'input', name: 'reply', input_type: 'multiline_text', rows: 2, auto_resize: true, max_rows: 6,
          max_length: 3000, width: 'fill',
          placeholder: plain(isHandoffApproval ? '输入答复（如：同意执行）…' : isAnswer ? '输入你的答复…' : '可选：补充说明…'),
        },
        goalButtonRow([
          {
            tag: 'button', name: `submit_${action}`, text: plain(isHandoffApproval ? '答复并交接' : isAnswer ? '答复并继续' : '继续推进'),
            type: 'primary', size: 'medium', form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { [CARD_COMMAND]: '/tasks', action, id, rev, refresh: true } }],
          },
          goalActionButton(`stop_${id}`, '取消任务', `stop ${id}`, rev),
        ]),
      ],
    }];
  }
  if (goal.status === 'proposed') {
    return [goalButtonRow([
      goalActionButton(`start_${id}`, '开始推进', `start ${id}`, rev, 'primary'),
      goalActionButton(`approve_${id}`, '收入待办', `approve ${id}`, rev),
      goalActionButton(`stop_${id}`, '驳回', `stop ${id}`, rev),
    ])];
  }
  if (goal.status === 'open') {
    return [goalButtonRow([
      goalActionButton(`start_${id}`, '开始推进', `start ${id}`, rev, 'primary'),
      goalActionButton(`stop_${id}`, '取消任务', `stop ${id}`, rev),
    ])];
  }
  return [];
}

const HANDOFF_STATUS_LABELS = {
  awaiting_approval: '等你确认',
  pending_router: '待交接',
  dispatched: '已交接给主对话',
  executing: '执行中',
  restarting: '正在重启，启动后自动核验',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function handoffSummaryLine(handoff) {
  if (!handoff) return '';
  const kindLabel = handoff.kind === 'restart' ? '重启' : '外部操作';
  const statusLabel = HANDOFF_STATUS_LABELS[handoff.status] ?? handoff.status;
  return `${kindLabel} · ${handoff.target} · ${statusLabel}${handoff.action ? `（${oneLine(handoff.action, 160)}）` : ''}`;
}

function goalDetailCard(task, now, { notice = null } = {}) {
  const goal = task.goal;
  const syncProblem = goalSyncMessage(goal.syncError);
  const handoffLine = handoffSummaryLine(goal.handoff);
  const elements = [
    factStrip([['类型', '多轮任务'], ['轮数', `${goal.turns}/${goal.until} 轮`], ['状态', goalLabel(task)]]),
    ...(notice ? [{ tag: 'div', text: plain(notice, { text_size: 'notation', text_color: 'orange' }) }] : []),
    ...(syncProblem ? [{ tag: 'div', text: plain(`同步受阻：${syncProblem}`, { text_color: 'red' }) }] : []),
    ...(handoffLine ? [factLines([['交接', handoffLine]])] : []),
    ...(goal.question ? [heading('等你答复'), { tag: 'div', text: plain(clipText(goal.question, 1500)) }] : []),
    ...(goal.reason ? [heading('当前原因'), { tag: 'div', text: plain(clipText(goal.reason, 1500)) }] : []),
    ...(goal.next ? [heading('下一步'), { tag: 'div', text: plain(clipText(goal.next, 1000)) }] : []),
    ...(goal.rationale ? [factLines([['背景', oneLine(goal.rationale, 600)]])] : []),
    heading('验收条件'),
    { tag: 'div', text: plain(clipText(goal.objective, 3000)) },
  ];
  if (goal.progress?.length) {
    elements.push(heading(`每轮进展（${goal.progress.length}）`),
      { tag: 'markdown', content: goal.progress.slice(-10).map((entry) => `- ${md(clipText(entry, 400))}`).join('\n') });
  }
  if (goal.decisions?.length) {
    elements.push(heading(`答复与决策（${goal.decisions.length}）`),
      { tag: 'markdown', content: goal.decisions.slice(-10).map((entry) => `- ${md(clipText(entry, 400))}`).join('\n') });
  }
  if (goal.artifacts?.length) {
    elements.push(factLines([['产出', goal.artifacts.slice(0, 10).join('、')]]));
  }
  if (goal.result) {
    elements.push(heading('最终结果'), { tag: 'div', text: plain(clipText(goal.result, 3000)) });
  }
  elements.push(...goalControls(task));
  const hint = goalCommandHint(task);
  const footer = [drawnAt(now), hint, '/tasks 查看全部任务'].filter(Boolean).join(' · ');
  elements.push(controls(note(footer), refreshButton(task.id)));
  return commandCard({
    title: cardText(`${task.id}「${oneLine(task.title, 80)}」`),
    subtitle: cardText(state(task, now)),
    template: goalHeaderTone(goal),
    elements,
    update: true,
  });
}

function goalDetailText(task, now, { notice = null } = {}) {
  const goal = task.goal;
  const syncProblem = goalSyncMessage(goal.syncError);
  const handoffLine = handoffSummaryLine(goal.handoff);
  const lines = [
    `${task.id}「${task.title}」`,
    `状态：${state(task, now)} · 多轮任务（${goal.turns}/${goal.until} 轮）`,
    ...(notice ? [`提示：${notice}`] : []),
    ...(syncProblem ? [`同步受阻：${syncProblem}`] : []),
    ...(handoffLine ? [`交接：${handoffLine}`] : []),
    ...(goal.question ? [`等你答复：${goal.question}`] : []),
    ...(goal.reason ? [`当前原因：${goal.reason}`] : []),
    ...(goal.next ? [`下一步：${goal.next}`] : []),
    ...(goal.rationale ? [`背景：${goal.rationale}`] : []),
    '验收条件：',
    ...clipText(goal.objective, 3000).split('\n').map((entry) => `  ${entry}`),
  ];
  if (goal.progress?.length) {
    lines.push(`每轮进展（${goal.progress.length}）：`);
    for (const entry of goal.progress.slice(-10)) lines.push(`  - ${oneLine(entry, 400)}`);
  }
  if (goal.decisions?.length) {
    lines.push(`答复与决策（${goal.decisions.length}）：`);
    for (const entry of goal.decisions.slice(-10)) lines.push(`  - ${oneLine(entry, 400)}`);
  }
  if (goal.artifacts?.length) lines.push(`产出：${goal.artifacts.slice(0, 10).join('、')}`);
  if (goal.result) lines.push('最终结果：', ...clipText(goal.result, 3000).split('\n').map((entry) => `  ${entry}`));
  const hint = goalCommandHint(task);
  if (hint) lines.push(`操作：${hint}`);
  lines.push(`记录：${goal.uri}`);
  return lines.join('\n');
}

function overview(tasks, now, { chatId = null } = {}) {
  const publicView = chatId !== null;
  const view = tasks.overview({ recent: RECENT, chatId, includeGoals: !publicView });
  if (view.total === 0 && !publicView) return { ok: true, text: `还没有后台任务。\n${USAGE}` };
  return { ok: true, text: overviewText(view, now, { publicView }), card: overviewCard(view, now, { publicView }) };
}

const FOLLOW_UPS = '用户追加消息与额外上下文';
const FOLLOW_UPS_NOTE = '追加：请求方补充、修改要求或回答提问，worker 必须处理；背景：任务附近的对话，仅供参考；备注：router 写给 worker 的说明；已退回：worker 判断不属于本任务，交回 router 重新处理';
const REPORTS_NOTE = '每轮结束时 worker 的最终回复；被新的追加打断的旧回复不再发出，标为“未投递（被后续结果取代）”';
const READ = (read) => (read === null ? '—' : read ? '已读' : '未读');

const DORMANT_NOTE = '（久未回复：router 的任务提示里不再出现，回复它的消息、在它的话题里或按编号仍能找到）';

// One task, as both forms show it: what it is, where it was asked, its
// requests round by round, what came in on top, its results and their
// delivery, and its runtime moves. The lists keep their full length here;
// each form shows the last few.
function detailParts(task, now) {
  // A later round's request is listed with its round, not as a follow-up.
  const reopenedBy = new Set(task.rounds.filter((round) => round.round > 1).map((round) => round.origin_seq));
  const roundText = (round) => task.inputs.find((input) => input.seq === round.origin_seq && input.role === 'owner')?.text;
  return {
    state: `${state(task, now)}${task.dormant ? DORMANT_NOTE : ''}`,
    request: task.inputs.filter((input) => input.role === 'owner' && input.seq === task.origin_seq).map((input) => said(input.text)),
    rounds: task.rounds.filter((round) => round.round > 1).map((round) => ({
      at: round.opened_at_ms, round: round.round, requester: round.requester_name ?? '未知', text: said(roundText(round)),
      outcome: round.outcome === 'handed_back' ? '已退回' : round.outcome ? STATUS[round.outcome] ?? round.outcome : '进行中',
    })),
    followUps: task.inputs.filter((input) => (input.seq !== task.origin_seq && !reopenedBy.has(input.seq)) || input.role !== 'owner')
      .map((input) => ({
        at: input.created_at_ms, text: said(input.text),
        round: input.round ?? 1,
        tag: input.handed_back_at_ms ? '已退回' : input.role === 'owner' ? '追加' : input.role === 'context' ? '背景' : '备注',
        // Whether its worker has seen it; a line handed back is no longer its.
        read: input.handed_back_at_ms ? null : Boolean(input.seen_at_ms || input.delivered_at_ms),
      })),
    reports: task.reports.filter((report) => report.state !== 'progress').map((report) => ({
      at: report.created_at_ms, round: report.round ?? 1, state: report.state, text: report.draft || report.question || report.summary,
      delivery: report.settled_at_ms ? DELIVERY[report.settled_by === 'stay_silent' ? 'silent' : report.settled_by === 'unrelayed' ? 'unrelayed' : report.settled_by ? 'sent' : 'settled']
        : report.inbox_id ? `待 router 转发${report.offers ? `（已重投 ${report.offers} 次）` : ''}`
          : report.relayed_at_ms === null && report.offers === null ? '未投递（被后续结果取代）' : '待投递',
    })),
    handovers: (task.handovers ?? []).map((handover) => ({
      at: handover.created_at_ms, round: handover.round, from: handover.from_runtime, to: handover.to_runtime,
      reason: HANDOVER_REASON[handover.reason] ?? handover.reason, pending: !handover.taken_at_ms,
    })),
    children: task.children.map((child) => `${child.id}（${STATUS[child.status] ?? child.status}）`).join('、'),
    runtime: task.runtime ? `${task.runtime}${task.model ? ` · 模型 ${task.model}` : ''}${task.effort ? ` · 档位 ${task.effort}` : ''}${task.movedFrom ? `（${moved(task)}）` : ''}` : '',
    artifacts: JSON.parse(task.artifacts_json || '[]').slice(0, 5),
    dir: `${task.workdir}${task.dir?.removed_at_ms ? '（已清理）' : task.dir?.pruned_at_ms ? '（依赖目录已清理）' : ''}`,
  };
}

function detailText(task, parts) {
  const lines = [
    `${task.id}「${task.title}」`,
    `状态：${parts.state}`,
    `请求人：${task.requester_name ?? '未知'} · ${where(task)} · 创建于 ${clock(task.created_at_ms)}`,
    ...(task.parent_id ? [`跟进自：${task.parent_id}`] : []),
    ...(parts.children ? [`后续任务：${parts.children}`] : []),
    ...(task.note ? [`router 备注：${oneLine(task.note, 120)}`] : []),
    ...(task.worker_profile ? [`Profile：${task.worker_profile}`] : []),
    ...(parts.runtime ? [`Runtime：${parts.runtime}`] : []),
    ...parts.handovers.slice(-5).map((handover) => `  ${clock(handover.at)} 第 ${handover.round} 轮从 ${handover.from} 交接到 ${handover.to}（${handover.reason}${handover.pending ? '；新 worker 还没完成一次运行' : ''}）`),
    '请求：',
    ...parts.request.map((text) => `  ${oneLine(text, 200)}`),
  ];
  if (parts.rounds.length) {
    lines.push(`之后的请求（${parts.rounds.length}）：`);
    for (const round of parts.rounds.slice(-10)) {
      lines.push(`  ${clock(round.at)} 第 ${round.round} 次 · ${round.requester}（${round.outcome}）：${oneLine(round.text, 80)}`);
    }
  }
  if (parts.followUps.length) {
    lines.push(`${FOLLOW_UPS}（${parts.followUps.length}）：`, `  （${FOLLOW_UPS_NOTE}）`);
    for (const input of parts.followUps.slice(-10)) {
      lines.push(`  ${clock(input.at)} 第 ${input.round} 轮 · ${input.tag} · ${READ(input.read)}：${oneLine(input.text, 80)}`);
    }
  }
  if (parts.reports.length) {
    lines.push('结果：', `  （${REPORTS_NOTE}）`);
    for (const report of parts.reports.slice(-5)) {
      lines.push(`  ${clock(report.at)} 第 ${report.round} 轮 · ${STATE[report.state] ?? report.state} · ${report.delivery}：${oneLine(report.text, 80)}`);
    }
  }
  if (parts.artifacts.length) lines.push(`产出：${parts.artifacts.join('、')}`);
  if (task.lastError) lines.push(`最近一次失败（${clock(task.lastError.occurred_at_ms)}）：${oneLine(task.lastError.summary, 160)}`);
  lines.push(`worker 运行次数：${task.turns} · 目录：${parts.dir}`);
  return lines.join('\n');
}

function detail(tasks, taskId, now, { chatId = null, notice = null } = {}) {
  const raw = tasks.get(taskId);
  if (chatId && (!raw || raw.kanban_id || raw.origin_chat !== chatId)) return { ok: false, text: `本群没有任务 ${taskId}。` };
  const task = tasks.detail(taskId);
  if (!task) return { ok: false, text: `没有任务 ${taskId}。\n${USAGE}` };
  if (task.goal && !chatId) {
    return {
      ok: true,
      text: goalDetailText(task, now, { notice }),
      card: goalDetailCard(task, now, { notice }),
    };
  }
  const parts = detailParts(task, now);
  return { ok: true, text: detailText(task, parts), card: detailCard(task, parts, now, { live: tasks.isLive(task), publicView: chatId !== null }) };
}

// /worker slots <n> [reserved <m>]: the text path to the full 1–64 / 0–64
// range the card's short dropdowns do not list; `default` clears an override.
async function workerSlotsText(arg, { tasks, settings }) {
  if (!tasks || !settings) return { ok: false, text: '这个实例没有启用 workers 调度。' };
  const tokens = String(arg).trim().split(/\s+/);
  const value = {};
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i]?.toLowerCase();
    const raw = tokens[i + 1];
    if ((key !== 'slots' && key !== 'reserved') || raw === undefined) return { ok: false, text: WORKER_SLOTS_USAGE };
    value[key === 'slots' ? 'slots' : 'reservedSlots'] = raw;
  }
  if (!Object.keys(value).length) return { ok: false, text: WORKER_SLOTS_USAGE };
  return applyWorkerSetting('limits', value, { settings, tasks });
}

// `snapshot` may be a thunk: the catalogue refresh and model probes it stands
// for run only once the owner check and the text path have passed, so a
// refused caller or a /worker slots call never starts a probe.
export async function executeWorkerCommand(command, { event, connectors, tasks, settings, snapshot = null, availability = null, defaults = null }) {
  if (event?.chatType !== 'p2p' || event.senderType !== 'user' || !connectors.isOwner(event)) {
    return { ok: false, text: '仅限已绑定的 owner 在私聊中使用 /worker。' };
  }
  if (command.arg) return workerSlotsText(command.arg, { tasks, settings });
  if (!tasks || !settings) {
    return { ok: true, text: '这个实例没有启用 workers 调度。',
      card: commandSummary('Worker 概览', [['调度', '未启用 workers']]) };
  }
  const router = settings.router?.() ?? {};
  const probed = typeof snapshot === 'function' ? await snapshot() : snapshot;
  const state = probed ?? { runtime: settings.preferred(), model: router.model ?? '', effort: router.effort ?? '' };
  const overview = workerOverview({ snapshot: state, settings, tasks });
  const footer = '/tasks 查看任务 · /worker 修改设置';
  return {
    ok: true,
    text: ['Worker 概览', ...[...overview.routing, ...overview.counts].map(([key, value]) => `${key}：${value}`), overview.warning, footer].filter(Boolean).join('\n'),
    card: workerCard({ snapshot: state, settings, tasks, availability, defaults }),
  };
}

async function runGoalAction(tasks, taskId, verb, rawValue, { now, fromCard, expectedRevision }) {
  if (!tasks.kanban) return { ok: false, noCard: !fromCard, text: '多轮任务功能需要启用 workers 调度和 OpenViking 工具。' };
  const action = { action: verb, id: taskId };
  if (Number.isSafeInteger(expectedRevision) && expectedRevision >= 1) action.revision = expectedRevision;
  if (rawValue) {
    const rounds = !fromCard ? /^--rounds\s+(\d{1,2})(?:\s+([\s\S]+))?$/.exec(rawValue) : null;
    if (!fromCard && rawValue.startsWith('--rounds') && !rounds) {
      const msg = '轮数参数格式：--rounds <1–50>';
      return { ok: false, noCard: true, text: msg };
    }
    if (rounds) action.limit = Number(rounds[1]);
    const text = rounds ? rounds[2] : rawValue;
    if (text) action.text = text;
  }
  if (verb === 'answer' && !action.text?.trim()) {
    const msg = '请输入答复内容。';
    return fromCard ? { ...detail(tasks, taskId, now, { notice: msg }), ok: false } : { ok: false, noCard: true, text: msg };
  }
  try {
    const updated = await tasks.kanban.apply(action);
    const confirmation = goalConfirmation(updated, verb);
    return fromCard
      ? { ...detail(tasks, taskId, now, { notice: confirmation }), ok: true, text: confirmation }
      : { ok: true, noCard: true, text: confirmation };
  } catch (error) {
    if (!(error instanceof GoalError)) throw error;
    const msg = goalErrorMessage(error.code);
    return fromCard
      ? { ...detail(tasks, taskId, now, { notice: msg }), ok: false, text: msg }
      : { ok: false, noCard: true, text: msg };
  }
}

export function executeTasksCommand(command, { event, connectors, tasks, now = Date.now(), publicView = false }) {
  const arg = String(command.arg ?? '').trim();
  if (publicView) {
    if (event?.chatType !== 'group' || !event.chatId) return { ok: false, text: GROUP_USAGE };
    if (!tasks) return { ok: true, text: '这个实例没有启用后台任务。' };
    if (command.name === 'task' && TASK_ID.test(arg.toLowerCase())) return detail(tasks, arg.toLowerCase(), now, { chatId: event.chatId });
    if (command.name === 'tasks' && !arg) return overview(tasks, now, { chatId: event.chatId });
    return { ok: false, text: GROUP_USAGE };
  }
  if (event?.chatType !== 'p2p' || event.senderType !== 'user' || !connectors?.isOwner?.(event)) {
    return { ok: false, text: '仅限已绑定的 owner 在与机器人的私聊中使用 /tasks。' };
  }
  if (!tasks) return { ok: false, text: '这个实例没有启用 workers 调度（agents[].scheduler = "workers"），没有后台任务。' };
  if (command.name === 'task') return TASK_ID.test(arg.toLowerCase()) ? detail(tasks, arg.toLowerCase(), now) : { ok: false, text: '用法：/task <编号> 查看任务详情' };
  const fromCard = event?.messageType === 'card_action';
  const expectedRevision = event?.data?.interaction?.value?.rev;
  const [verb = '', ...rest] = arg.split(/\s+/).filter(Boolean);
  if (!verb) return overview(tasks, now);
  if (TASK_ID.test(verb.toLowerCase()) && rest.length === 0) return detail(tasks, verb.toLowerCase(), now);
  const goalVerb = /^(pause|resume|answer|start|approve|retry)\s+(t[0-9]{1,6})(?:\s+([\s\S]+))?$/i.exec(arg);
  if (goalVerb) {
    const action = goalVerb[1].toLowerCase();
    const taskId = goalVerb[2].toLowerCase();
    const task = tasks.get(taskId);
    if (!task) return { ok: false, noCard: !fromCard, text: `没有任务 ${taskId}。` };
    if (!task.kanban_id) return { ok: false, noCard: !fromCard, text: `${taskId} 不是多轮任务。${USAGE}` };
    return runGoalAction(tasks, taskId, action, goalVerb[3], { now, fromCard, expectedRevision });
  }
  if (verb.toLowerCase() === 'stop' && TASK_ID.test(String(rest[0] ?? '').toLowerCase())) {
    const taskId = rest[0].toLowerCase();
    const task = tasks.get(taskId);
    if (!task) return { ok: false, noCard: !fromCard, text: `没有任务 ${taskId}。` };
    if (!tasks.isLive(task)) {
      const msg = `${taskId} 已结束（${STATUS[task.status] ?? task.status}），无需停止。`;
      return fromCard ? { ...detail(tasks, taskId, now, { notice: msg }), ok: false, text: msg } : { ok: false, text: msg };
    }
    if (task.kanban_id) {
      if (!tasks.kanban) return { ok: false, noCard: !fromCard, text: '多轮任务功能需要启用 workers 调度和 OpenViking 工具。' };
      return runGoalAction(tasks, taskId, 'cancel', '', { now, fromCard, expectedRevision });
    }
    const reason = rest.slice(1).join(' ');
    tasks.stop(taskId, `owner /tasks stop${reason ? `: ${reason}` : ''}`);
    return { ok: true, text: `已停止 ${taskId}「${oneLine(task.title, 40)}」。请求人不会自动收到通知；它的 worker 还没读到的追加已交回 router 处理。`,
      card: commandSummary(`已停止 ${taskId}`, [], {
        template: TONE.stopped, detail: cardText(oneLine(task.title, 80)), footer: '请求人不会自动收到通知。未读的追加消息已交回 Router。',
      }) };
  }
  return { ok: false, text: USAGE };
}
