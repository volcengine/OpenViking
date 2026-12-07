// SuperAgent console: read-only views over one instance at a time.
// Everything is built with DOM calls; no server text is ever parsed as HTML.

const RUNTIME_BRAND = new Set(['codex', 'claude', 'opencode', 'traex', 'pi']);
const RUNTIME_LABELS = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', traex: 'TraeX', pi: 'Pi', durable: 'Durable', agy: 'Antigravity', dsh: 'DSH', volc: 'Ark' };
const CHANNEL_LABELS = { lark: '飞书', weixin: '微信', telegram: 'Telegram', slack: 'Slack', qq: 'QQ', onebot: 'OneBot', dingtalk: '钉钉', email: '邮件' };
const SCHEDULER_TEXT = {
  workers: ['Workers', 'Router 受理，独立 Worker 执行'],
  inbox: ['Inbox', '模型工作时新消息排队，在检查点读取'],
  legacy: ['Legacy', '消息直接进入正在运行的回合'],
};
const TASK_STATUS = {
  running: ['进行中', 'info'], waiting: ['等待回复', 'warn'], queued: ['排队中', ''],
  done: ['已完成', 'ok'], blocked: ['受阻', 'warn'], failed: ['失败', 'bad'], dropped: ['无需处理', ''], stopped: ['已停止', ''],
};
const DELIVERY_TEXT = { sent: '✓ 已送达', queued: '排队发送中', uncertain: '发送结果不确定', blocked: '已拦截', failed: '发送失败', silent: '选择不回复' };

const state = { instances: [], instance: null, page: 'status', drawerReturn: null, timer: null, seq: 0 };
const main = document.getElementById('main');
const picker = document.getElementById('instance');
const drawer = document.getElementById('drawer');
const backdrop = document.getElementById('drawer-backdrop');
const show = (...nodes) => main.replaceChildren(...nodes.flat(Infinity).filter((node) => node != null && node !== false));

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'style') el.setAttribute('style', value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const pad = (n) => String(n).padStart(2, '0');
function time(ms, { date = false } = {}) {
  if (!ms) return '—';
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameDay && !date ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}
function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function dayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
function duration(ms) {
  if (!ms) return '';
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
}
function uptime(seconds) {
  if (seconds == null) return '—';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时`;
  return `${Math.floor(seconds / 86400)} 天 ${Math.floor((seconds % 86400) / 3600)} 小时`;
}
function tokens(n) {
  if (n == null) return '—';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}
const runtimeLabel = (id) => (id ? RUNTIME_LABELS[id] ?? id : '—');

function logo(runtime, size = '') {
  const label = runtimeLabel(runtime);
  return h('span', { class: `logo ${size} ${RUNTIME_BRAND.has(runtime) ? 'brand-tile' : ''}` }, RUNTIME_BRAND.has(runtime)
    ? h('img', { src: `/brand/${runtime}.svg`, alt: '' })
    : label.slice(0, 1));
}

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

async function api(path) {
  let response;
  try {
    response = await fetch(path, { headers: { accept: 'application/json' } });
  } catch {
    throw new HttpError(0, 'network');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new HttpError(response.status, body?.error ?? 'error');
  if (!body || typeof body !== 'object') throw new HttpError(response.status, 'malformed');
  return body;
}
const instancePath = (view) => `/api/instances/${encodeURIComponent(state.instance)}/${view}`;

function errorText(error) {
  if (error?.code === 'network') return '无法连接管理台服务，请确认 superagent-updater 正在运行。';
  if (error?.code === 'database_missing') return '这个实例还没有数据库，可能还没启动过。';
  if (error?.code === 'database_unreadable') return '读取实例数据库失败。';
  if (error?.code === 'instance_not_found') return '实例不存在或已被移除。';
  if (error?.code === 'task_not_found') return '任务不存在，或不属于当前实例。';
  if (error?.code === 'malformed') return '响应缺少字段，无法展示。';
  return `读取失败（${error?.status || ''} ${error?.code || ''}）`;
}

function pageHead(title, sub = [], actions = null) {
  return h('header', { class: 'page-head' },
    h('div', {}, h('h1', {}, title),
      h('div', { class: 'sub' }, sub.filter(Boolean).flatMap((item, index) => (index ? [h('span', { class: 'sep' }), item] : [item])))),
    actions);
}

function loading(title) {
  show(pageHead(title), h('div', { class: 'skeleton' }));
}

function failed(title, error) {
  show(pageHead(title, [], h('button', { class: 'btn', onclick: () => render() }, '↻ 重试')),
    h('div', { class: 'banner bad' }, errorText(error)));
}

function instanceName() {
  const item = state.instances.find((entry) => entry.id === state.instance);
  return item ? `${item.displayName}（${item.id}）` : state.instance;
}

// ---------------------------------------------------------------- Status

const ROUTER_STATE = {
  idle: ['✓', '空闲', '当前没有正在处理的消息', ''],
  working: ['◔', '模型工作中', '正在处理消息', 'working'],
  starting: ['◔', '启动中', '实例正在启动', 'working'],
  offline: ['!', 'Runtime 未连接', '实例进程没有响应 /health', 'offline'],
};
const SERVICE_STATE = { ready: ['就绪', 'ok'], degraded: ['部分渠道异常', 'warn'], starting: ['启动中', 'info'], unhealthy: ['不可用', 'bad'] };

async function renderStatus(seq) {
  const data = await api(instancePath('status'));
  if (seq !== state.seq) return;
  const [icon, title, text, tone] = ROUTER_STATE[data.routerState] ?? ROUTER_STATE.idle;
  const heroText = data.queued > 0 ? `${text} · ${data.queued} 条消息排队` : text;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const service = data.service.reachable ? (SERVICE_STATE[data.service.status] ?? [data.service.status ?? '未知', '']) : ['不可用', 'bad'];
  updateDot(data.service.reachable ? service[1] : 'bad');

  const tasks = data.tasks;
  const taskPanel = tasks ? h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, '后台任务'), h('a', { class: 'link', href: '#/tasks' }, '查看 Tasks ›')),
    h('div', { class: 'stat-row' },
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, h('span', { class: 'dot info' }), '运行中'), h('div', { class: 'stat-value num' }, tasks.running)),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, h('span', { class: 'dot warn' }), '等待回复'), h('div', { class: 'stat-value num' }, tasks.waiting))),
    tasks.slots ? h('div', { class: 'slots' },
      h('div', {}, h('b', {}, 'Worker 槽位'), h('div', { class: 'slot-bars' },
        Array.from({ length: tasks.slots.of }, (_, index) => h('i', { class: index < tasks.slots.used ? 'on' : '' })))),
      h('div', { class: 'meta num' }, h('b', {}, `${tasks.slots.used} / ${tasks.slots.of}`), `跟进预留 ${tasks.slots.reserved} / ${tasks.slots.reservedOf}`)) : null)
    : h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, '后台任务')),
      h('div', { class: 'panel-body muted' }, `这个实例的调度模式是 ${data.instance.scheduler}，没有启用 Workers。`));

  const worker = data.worker;
  const runtimePanel = h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, 'Runtime 与模型'), h('a', { class: 'link', href: '#/runtime' }, '查看设置 ›')),
    h('div', { class: 'kv-cols' },
      h('div', { class: 'kv-col' }, h('div', { class: 'kv-title' }, h('span', { class: 'ico' }, '⌘'), 'Router'),
        kv('Runtime', runtimeLabel(data.router.runtime)), kv('模型', data.router.model ?? '默认'), kv('推理档位', data.router.effort ?? '默认')),
      worker ? h('div', { class: 'kv-col' }, h('div', { class: 'kv-title' }, h('span', { class: 'ico' }, '▥'), 'Worker 默认'),
        kv('Runtime', `${runtimeLabel(worker.runtime)}${worker.followsRouter ? '（跟随 Router）' : ''}`),
        kv('模型', worker.model ?? 'CLI 默认'), kv('推理档位', worker.effort ?? 'CLI 默认'),
        worker.unavailable ? kv('状态', `暂不可用，${time(worker.unavailable.until, { date: true })} 恢复`) : null) : null));

  show(
    pageHead('Status', [instanceName(), `${clock(data.generatedAt)} 更新`], h('button', { class: 'btn', onclick: () => render() }, '↻ 刷新')),
    h('section', { class: `hero ${tone}` },
      h('div', { class: 'hero-icon' }, icon),
      h('div', {}, h('div', { class: 'hero-label' }, 'Router 状态'), h('div', { class: 'hero-title' }, title), h('div', { class: 'hero-text' }, heroText)),
      h('a', { class: 'btn', href: '#/conversation' }, '查看 Router 会话 ›')),
    h('div', { class: 'grid-2' }, taskPanel, runtimePanel),
    h('details', { class: 'panel fold' },
      h('summary', {}, '实例与渠道', h('span', { class: `chip ${service[1]}` }, service[0]),
        h('span', { class: 'muted' }, `${connected} / ${data.connectors.length} 已连接`)),
      kvRow('服务状态', data.service.reachable ? `${service[0]}（HTTP ${data.service.httpStatus}）` : '无法连接实例的 /health'),
      kvRow('持续运行', uptime(data.service.uptimeSeconds)),
      data.connectors.map((item) => kvRow(`${CHANNEL_LABELS[item.id] ?? item.id}${item.primary ? '（主渠道）' : ''}`,
        connectorChip(item)))),
  );
}

function kv(label, value) {
  return h('div', { class: 'kv' }, h('span', {}, label), h('span', {}, value));
}
function kvRow(label, value) {
  return h('div', { class: 'list-row' }, h('span', { class: 'muted' }, label), h('span', {}, value));
}
function connectorChip(item) {
  const map = { connected: ['已连接', 'ok'], offline: ['实例未运行', 'bad'], unknown: ['未知', ''], stopped: ['未连接', 'warn'] };
  const [text, tone] = map[item.state] ?? [item.state === 'reconnecting' ? '重连中' : `未连接（${item.state}）`, 'warn'];
  return h('span', {}, h('span', { class: `chip ${tone}` }, text),
    item.retryAt ? h('span', { class: 'muted' }, ` 下次重试 ${time(item.retryAt)}`) : null);
}
function updateDot(tone) {
  document.getElementById('instance-dot').className = `dot ${tone || ''}`;
}

// ---------------------------------------------------------------- Router conversation

async function renderConversation(seq, before = null, previous = []) {
  const data = await api(`${instancePath('conversation')}${before ? `?before=${before}` : ''}`);
  if (seq !== state.seq) return;
  const rounds = [...data.rounds, ...previous];
  const table = h('div', { class: 'conv' },
    h('div', { class: 'conv-head' }, h('span', {}, '收到的消息'), h('span'), h('span', {}, 'Router 的决定')));
  if (data.nextBefore) {
    table.append(h('div', { class: 'more' }, h('button', { class: 'btn small', onclick: () => renderConversation(seq, data.nextBefore, rounds) }, '加载更早的消息')));
  }
  let lastGroup = '';
  for (const round of rounds) {
    const group = `${round.chat}|${dayLabel(round.at)}`;
    if (group !== lastGroup) {
      const [name, kind] = chatTitle(round.from);
      table.append(h('div', { class: 'conv-group' }, h('b', {}, name), h('span', { class: 'muted' }, [kind, dayLabel(round.at)].filter(Boolean).join(' · '))));
      lastGroup = group;
    }
    table.append(roundView(round));
  }
  if (!rounds.length) table.append(h('div', { class: 'empty' }, '还没有收到消息。'));

  const ctx = data.context;
  const percent = ctx?.remaining != null ? Math.round((ctx.remaining / ctx.contextWindow) * 100) : null;
  const instance = state.instances.find((item) => item.id === state.instance);
  const fold = h('details', { class: 'panel fold' },
    h('summary', {}, '会话状态与上下文余量',
      h('span', { class: 'muted' }, [runtimeLabel(data.router?.runtime), percent != null ? `${percent}% 估算` : '暂无余量数据'].join(' · '))),
    h('div', { class: 'conv-foot' },
      h('div', {}, percent != null ? h('div', { class: 'gauge' }, ring(percent))
        : h('div', { class: 'panel-body muted' }, ctx ? `${runtimeLabel(ctx.runtime)} 没有上报上下文窗口，暂无余量数据。` : '暂无数据'),
      ctx ? h('div', { class: 'split' },
        h('div', {}, h('span', { class: 'stat-label' }, h('span', { class: 'dot' }), '上一轮输入'), h('b', { class: 'num' }, tokens(ctx.inputTokens))),
        h('div', {}, h('span', { class: 'stat-label' }, h('span', { class: 'dot info' }), '预计剩余'), h('b', { class: 'num' }, tokens(ctx.remaining)))) : null,
      ctx ? h('div', { class: 'muted', style: 'padding:0 17px 14px;font-size:12.5px' }, `${ctx.contextWindow ? `窗口 ${tokens(ctx.contextWindow)} tokens · ` : ''}${time(ctx.at)} 采样`) : null),
      h('div', {},
        kvRow('Router', runtimeLabel(data.router?.runtime)),
        kvRow('调度模式', SCHEDULER_TEXT[instance?.scheduler]?.[0] ?? instance?.scheduler ?? '—'),
        kvRow('会话 epoch', data.router?.epoch ?? '—'))));

  show(
    pageHead('Router 会话', [instanceName(), runtimeLabel(data.router?.runtime), `${rounds.length} 条消息`],
      h('button', { class: 'btn', onclick: () => render() }, '↻ 刷新')),
    h('section', { class: 'panel' }, table),
    fold);
  if (!before) window.scrollTo(0, document.body.scrollHeight);
}

function chatTitle(from) {
  const [kind, ...rest] = String(from || '').split(' · ');
  if (rest.length) return [rest.join(' · '), `${kind}群聊`];
  return [kind || '消息', ''];
}

const DECISION = {
  reply: ['✓', '直接回复', 'ok'],
  task: ['↗', '创建后台任务', 'info'],
  silent: ['○', '选择不回复', ''],
  reaction: ['☺', '用表情回应', ''],
  processing: ['◌', 'Router 正在处理', 'info'],
  missing: ['!', '缺少处理记录', 'warn'],
  none: ['–', '没有对外动作', ''],
};

function roundView(round) {
  const [icon, label, tone] = DECISION[round.decision] ?? DECISION.none;
  const said = round.replies.filter((reply) => !reply.reaction && reply.state !== 'silent');
  const reactions = round.replies.filter((reply) => reply.reaction);
  const silent = round.replies.find((reply) => reply.state === 'silent');
  const stateChip = round.decision === 'task'
    ? taskChip(round.tasks[0])
    : said.length ? h('span', { class: `chip ${said.every((reply) => reply.state === 'sent') ? 'ok' : 'warn'}` }, deliverySummary(said)) : null;
  const right = h('div', { class: 'decision' },
    h('div', { class: 'decision-head' },
      h('span', { class: `decision-icon ${tone}` }, icon), h('b', {}, label), stateChip,
      h('span', { class: 'when num' }, round.decision === 'processing' ? '' : time(said[0]?.at ?? silent?.at ?? reactions[0]?.at ?? round.at))),
    round.tasks.map((task) => h('button', { class: 'task-link', onclick: (event) => openTask(task.id, event.currentTarget) },
      h('div', {}, h('b', {}, task.title), h('div', { class: 'muted num', style: 'font-size:12px' }, `${task.id} · Worker · ${runtimeLabel(task.runtime)}`)),
      h('span', { class: 'muted' }, '›'))),
    said.map((reply) => h('div', { class: 'reply-box' }, longText(reply.text || '—'),
      said.length > 1 || reply.state !== 'sent' ? h('div', { class: `state ${reply.state}` }, DELIVERY_TEXT[reply.state] ?? reply.state) : null)),
    silent && round.decision === 'silent' ? h('div', { class: 'muted reason' }, silent.reason || '') : null,
    round.decision === 'processing' ? h('div', { class: 'muted reason' }, round.started ? '模型正在处理这一轮。' : '还没有处理结果。') : null,
    reactions.length ? h('div', { class: 'reaction' }, reactions.map((reply) => h('span', { class: 'chip' }, `表情 ${reply.reaction}`))) : null,
    round.steps.length || round.durationMs ? h('details', { class: 'exec' },
      h('summary', {}, h('span', { class: 'muted' }, [round.tools ? `${round.tools} 次工具调用` : '', duration(round.durationMs)].filter(Boolean).join(' · '))),
      h('div', { class: 'steps' }, round.steps.map((step) => h('span', { class: 'chip' }, step.label)))) : null);
  return h('div', { class: 'conv-row' },
    h('div', { class: 'incoming' },
      h('span', { class: 'when num' }, time(round.at)),
      h('div', { style: 'min-width:0' }, h('b', {}, round.sender || '—'), longText(round.text || `[${round.messageType || '消息'}]`, 280, 5))),
    h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'),
    right);
}

function taskChip(task) {
  if (!task) return null;
  const map = { running: ['执行中', 'info'], waiting: ['等待回复', 'warn'], done: ['结果已送达', 'ok'], failed: ['失败', 'bad'], blocked: ['受阻', 'warn'], stopped: ['已停止', ''], dropped: ['无需处理', ''] };
  const [text, tone] = map[task.status] ?? [task.status, ''];
  return h('span', { class: `chip ${tone}` }, text);
}

function deliverySummary(replies) {
  if (replies.every((reply) => reply.state === 'sent')) return '已送达';
  const pending = replies.find((reply) => reply.state !== 'sent');
  return DELIVERY_TEXT[pending.state] ?? pending.state;
}

// Long messages (cards, logs) fold to their first lines until asked.
function longText(text, limit = 480, lines = 8) {
  const head = text.split('\n').slice(0, lines).join('\n');
  const short = head.length > limit ? head.slice(0, limit) : head;
  const body = h('div', { class: 'bubble-body' }, short === text ? text : `${short}…`);
  if (short === text) return body;
  const toggle = h('button', { class: 'link-btn', onclick: () => {
    const open = toggle.dataset.open !== '1';
    body.textContent = open ? text : `${short}…`;
    toggle.dataset.open = open ? '1' : '';
    toggle.textContent = open ? '收起' : '展开全文';
  } }, '展开全文');
  return h('div', {}, body, toggle);
}

function ring(percent) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  const circle = (stroke, dash) => {
    const c = document.createElementNS(ns, 'circle');
    Object.entries({ cx: 60, cy: 60, r: 50, fill: 'none', stroke, 'stroke-width': 10, transform: 'rotate(-90 60 60)', 'stroke-dasharray': dash }).forEach(([k, v]) => c.setAttribute(k, v));
    return c;
  };
  const length = 2 * Math.PI * 50;
  svg.append(circle('#3a3a40', `${length} 0`), circle('#aab3d3', `${(length * percent) / 100} ${length}`));
  const text = (content, y, cls) => {
    const t = document.createElementNS(ns, 'text');
    Object.entries({ x: 60, y, 'text-anchor': 'middle', fill: '#ececef', class: cls }).forEach(([k, v]) => t.setAttribute(k, v));
    t.textContent = content;
    return t;
  };
  svg.append(text(`${percent}%`, 64, 'gauge-num'), text('预计剩余', 84, 'gauge-cap'));
  return svg;
}

// ---------------------------------------------------------------- Tasks

const BOARD = [
  ['running', '进行中', ['running', 'queued'], 'info'],
  ['waiting', '等待回复', ['waiting'], 'warn'],
  ['done', '已完成', ['done'], 'ok'],
  ['other', '其他已结束', ['blocked', 'failed', 'dropped', 'stopped'], 'bad'],
];

async function renderTasks(seq) {
  const data = await api(instancePath('tasks'));
  if (seq !== state.seq) return;
  if (!data.enabled && !data.tasks.length) {
    show(pageHead('Tasks', [instanceName()]), h('div', { class: 'note-box' }, '这个实例没有启用 Workers，Router 自己处理所有消息，没有后台任务。'));
    return;
  }
  const columns = BOARD.map(([key, label, statuses, tone]) => {
    const tasks = data.tasks.filter((task) => statuses.includes(task.status) || (key === 'running' && !TASK_STATUS[task.status]));
    if (key === 'other' && !tasks.length) return null;
    return h('section', { class: 'column', 'aria-label': label },
      h('div', { class: 'column-head' }, h('span', { class: `dot ${tone}` }), label, h('span', { class: 'count num' }, tasks.length)),
      columnCards(tasks, statuses.includes('done') || key === 'other' ? 8 : Infinity));
  }).filter(Boolean);
  const board = h('div', { class: 'board', style: `--cols:${columns.length}` }, columns);
  show(pageHead('Tasks', [instanceName(), `${data.tasks.length} 项近期任务`], h('button', { class: 'btn', onclick: () => render() }, '↻ 刷新')), board);
}

function columnCards(tasks, limit) {
  if (!tasks.length) return h('div', { class: 'empty' }, '暂无');
  const shown = tasks.slice(0, limit).map(taskCard);
  if (tasks.length <= limit) return shown;
  const more = h('button', { class: 'btn small', style: 'width:100%;justify-content:center', onclick: () => {
    more.replaceWith(...tasks.slice(limit).map(taskCard));
  } }, `再显示 ${tasks.length - limit} 项`);
  return [...shown, more];
}

function taskCard(task) {
  const [statusText] = TASK_STATUS[task.status] ?? [task.status];
  return h('button', { class: 'card', 'data-task': task.id, onclick: (event) => openTask(task.id, event.currentTarget) },
    h('div', { class: 'card-top' }, h('span', { class: 'num' }, task.id), h('span', { class: 'num' }, time(task.updatedAt))),
    h('div', { class: 'card-title' }, task.title),
    h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
      h('span', { class: 'chip' }, runtimeLabel(task.runtime)),
      ['blocked', 'failed', 'dropped', 'stopped'].includes(task.status) ? h('span', { class: 'chip' }, statusText) : null,
      task.requester ? h('span', { class: 'chip' }, task.requester) : null));
}

function openDrawer(title, body, returnFocus) {
  state.drawerReturn = returnFocus ?? null;
  for (const card of main.querySelectorAll('.card.selected')) card.classList.remove('selected');
  returnFocus?.classList?.add('selected');
  drawer.replaceChildren(
    h('div', { class: 'drawer-head' }, h('span', { id: 'drawer-title' }, title),
      h('button', { class: 'icon-btn', 'aria-label': '关闭', onclick: closeDrawer }, '✕')),
    body);
  drawer.hidden = false;
  backdrop.hidden = false;
  drawer.querySelector('.icon-btn').focus();
}

function closeDrawer() {
  if (drawer.hidden) return;
  drawer.hidden = true;
  backdrop.hidden = true;
  drawer.replaceChildren();
  const target = state.drawerReturn;
  state.drawerReturn = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

async function openTask(taskId, card) {
  const body = h('div', {}, h('div', { class: 'section' }, h('div', { class: 'skeleton' })));
  openDrawer('任务详情', body, card);
  const instance = state.instance;
  let task;
  try {
    task = await api(instancePath(`tasks/${taskId}`));
  } catch (error) {
    if (instance === state.instance && !drawer.hidden) body.replaceChildren(h('div', { class: 'section' }, h('div', { class: 'banner bad' }, errorText(error))));
    return;
  }
  if (instance !== state.instance || drawer.hidden) return;
  const [statusText, tone] = TASK_STATUS[task.status] ?? [task.status, ''];
  const overview = taskOverview(task);
  const sessionPane = h('div', {});
  const panes = { overview, session: sessionPane };
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const content = h('div', {}, overview);
  const select = (key) => {
    for (const tab of tabs.children) {
      const active = tab.dataset.key === key;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    content.replaceChildren(panes[key]);
    if (key === 'session' && !sessionPane.dataset.loaded) loadSession(task, sessionPane);
  };
  tabs.append(
    h('button', { class: 'tab active', role: 'tab', 'aria-selected': 'true', 'data-key': 'overview', onclick: () => select('overview') }, '概览'),
    h('button', { class: 'tab', role: 'tab', 'aria-selected': 'false', 'data-key': 'session', onclick: () => select('session') }, 'Session 对话'));
  body.replaceChildren(
    h('div', { class: 'drawer-title' }, h('h3', {}, task.title),
      h('div', { style: 'display:flex;gap:8px;align-items:center' }, h('span', { class: `chip ${tone}` }, statusText), h('span', { class: 'muted num' }, task.id),
        task.runtime ? h('span', { class: 'chip' }, runtimeLabel(task.runtime)) : null)),
    tabs, content);
}

// Input lines start with the daemon's [ … ] metadata; the console shows what was written.
function stripMeta(text) {
  return String(text ?? '').split('\n').map((line) => line.replace(/^\[[^\]]*\]\s*/, '')).join('\n').trim();
}

function taskOverview(task) {
  const result = task.finalReport?.draft || task.draft || task.summary;
  return h('div', {},
    h('div', { class: 'section' }, h('h4', {}, '任务请求'), h('p', {}, stripMeta(task.request) || task.title),
      task.requester ? h('div', { class: 'muted', style: 'margin-top:6px;font-size:12.5px' }, `来自 ${task.requester}${task.rounds.length > 1 ? ` · 第 ${task.rounds.length} 轮` : ''}`) : null),
    task.question && task.status === 'waiting' ? h('div', { class: 'section' }, h('h4', {}, '等待回复'), h('p', {}, task.question)) : null,
    h('div', { class: 'section' }, h('h4', {}, '执行时间线'),
      task.timeline.length ? h('ul', { class: 'timeline' }, task.timeline.map((step) => h('li', {},
        h('span', {}, step.label, step.detail ? h('span', { class: 'muted' }, ` · ${step.detail}`) : null), h('span', { class: 'when num' }, time(step.at)))))
        : h('div', { class: 'muted' }, '暂无记录的事件')),
    result ? h('div', { class: 'section' }, h('h4', {}, task.status === 'running' ? '最新进展' : '结果'), h('p', {}, result)) : null,
    task.artifacts.length ? h('div', { class: 'section' }, h('h4', {}, '产物'),
      task.artifacts.map((item) => h('div', { class: 'prose', style: 'margin:3px 0' },
        /^https:\/\//.test(item) ? h('a', { href: item, target: '_blank', rel: 'noreferrer noopener', style: 'text-decoration:underline' }, item) : item))) : null);
}

async function loadSession(task, pane) {
  pane.dataset.loaded = '1';
  pane.replaceChildren(h('div', { class: 'section' }, h('div', { class: 'skeleton' })));
  let data;
  try {
    data = await api(instancePath(`tasks/${task.id}/session`));
  } catch (error) {
    pane.replaceChildren(h('div', { class: 'section' }, h('div', { class: 'banner bad' }, errorText(error))));
    return;
  }
  const head = h('h4', { style: 'display:flex;gap:8px;align-items:center' }, 'Worker Session', h('span', { class: 'chip' }, runtimeLabel(data.runtime)));
  const notice = { none: '这个任务还没有 Worker 会话。', missing: '会话记录已被清理或不在本机。', unsupported: `暂不支持读取 ${runtimeLabel(data.runtime)} 的会话记录，或记录为空。` }[data.state];
  if (notice) {
    pane.replaceChildren(h('div', { class: 'section' }, head, h('div', { class: 'note-box' }, notice)));
    return;
  }
  const role = { input: '任务输入', worker: 'Worker', tool: '工具调用' };
  pane.replaceChildren(h('div', { class: 'section' }, head,
    h('div', { class: 'muted', style: 'font-size:12.5px;margin-bottom:10px' }, '最近的会话片段'),
    data.entries.map((entry) => h('div', { class: `msg ${entry.role === 'tool' ? 'tool' : ''}` },
      h('div', { class: 'msg-head' }, role[entry.role] ?? entry.role),
      h('div', { class: 'msg-body' }, entry.role === 'input' ? stripMeta(entry.text) : entry.text)))));
}

// ---------------------------------------------------------------- Runtime

async function renderRuntime(seq) {
  const data = await api(instancePath('runtime'));
  if (seq !== state.seq) return;
  const others = data.runtimes.filter((runtime) => !runtime.current);
  const scheduler = SCHEDULER_TEXT[data.scheduler] ?? [data.scheduler, ''];
  show(
    pageHead('Runtime 与设置', ['本机 Runtime', `${data.runtimes.length} 项`]),
    h('div', { class: 'grid-side', style: 'grid-template-columns:minmax(0,1fr) 262px' },
      h('div', {},
        h('section', { class: 'runtime-hero' }, logo(data.router.runtime),
          h('div', {}, h('div', { class: 'muted' }, '当前 Router'), h('div', { class: 'runtime-name' }, data.router.label ?? '未知'),
            h('div', { style: 'display:flex;gap:8px;margin-top:6px' }, h('span', { class: 'chip ok' }, h('span', { class: 'dot ok' }), '当前运行'),
              data.router.model ? h('span', { class: 'chip' }, data.router.model) : null,
              data.router.effort ? h('span', { class: 'chip' }, data.router.effort) : null))),
        h('div', { class: 'h3' }, '其他 Runtime'),
        h('div', { class: 'runtime-grid' }, others.map((runtime) => h('div', { class: 'runtime-card' },
          logo(runtime.id, 'sm'), h('div', { class: 'name' }, runtime.label),
          h('span', { class: `chip ${runtime.available ? 'ok' : ''}` }, runtime.available ? '可启动' : '不可启动'),
          h('div', { class: 'hint' }, runtime.available
            ? (runtime.model ? `上次使用模型 ${runtime.model}` : '程序已找到，登录状态需在切换时确认')
            : '本机没有检测到可执行文件或配置')))),
        h('div', { class: 'muted', style: 'margin-top:12px;font-size:12.5px' }, '“可启动”只说明本机找得到程序或配置，不代表已登录。切换 Router 请在私聊里发 /runtime。')),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, '生效设置'), h('span', { class: 'chip' }, '只读')),
        settingRow(h('span', { class: 'ico' }, '▥'), '调度模式', scheduler[0], scheduler[1]),
        data.worker ? settingRow(h('span', { class: `ico ${RUNTIME_BRAND.has(data.worker.runtime) ? 'brand-tile' : ''}` }, RUNTIME_BRAND.has(data.worker.runtime) ? h('img', { src: `/brand/${data.worker.runtime}.svg`, alt: '' }) : '⌘'),
          'Worker 默认 Runtime', data.worker.label ?? '—',
          data.worker.followsRouter ? '跟随 Router，用于未指定 Runtime 的新任务' : '用于未指定 Runtime 的新任务') : null,
        data.worker ? settingRow(h('span', { class: 'ico' }, '#'), 'Worker 槽位', `${data.worker.slots} 个`, `另有 ${data.worker.reservedSlots} 个跟进预留`) : null,
        settingRow(h('span', { class: 'ico' }, '◇'), '主渠道', CHANNEL_LABELS[data.channel] ?? data.channel, ''))));
}

function settingRow(icon, label, value, hint) {
  return h('div', { class: 'setting-row' }, icon,
    h('div', {}, h('div', { class: 'muted', style: 'font-size:12.5px' }, label), h('b', {}, value), hint ? h('div', { class: 'muted', style: 'font-size:12.5px' }, hint) : null));
}

// ---------------------------------------------------------------- Channels

async function renderChannels(seq) {
  const data = await api(instancePath('channels'));
  if (seq !== state.seq) return;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const hasLark = data.connectors.some((item) => item.id === 'lark');
  show(
    pageHead('渠道', [`${data.connectors.length} 个已配置渠道`, `${connected} 个已连接`],
      h('span', { class: 'muted', style: 'font-size:12.5px;align-self:center' }, '添加渠道：在终端运行 ovsa login')),
    data.reachable ? null : h('div', { class: 'banner bad' }, '实例没有响应 /health，下面的连接状态无法确认。'),
    h('div', { class: 'conn-row' }, data.connectors.map((item) => h('div', { class: `conn ${item.primary ? 'primary-conn' : ''}` },
      h('span', { class: 'logo sm' }, (CHANNEL_LABELS[item.id] ?? item.id).slice(0, 1)),
      h('div', { class: 'grow' }, h('b', {}, CHANNEL_LABELS[item.id] ?? item.id), h('span', { class: 'muted', style: 'font-size:12.5px' }, item.primary ? '主渠道' : '已配置'),
        item.error ? h('div', { class: 'muted', style: 'font-size:12px' }, item.error) : null),
      connectorChip(item)))),
    hasLark ? h('div', { class: 'grid-2', style: 'grid-template-columns:minmax(0,0.75fr) minmax(0,1.25fr)' },
      h('section', { class: 'panel' }, h('div', { class: 'profile-cover' }), h('div', { class: 'profile-avatar' }, (data.displayName || 'S').slice(0, 1)),
        h('div', { class: 'panel-body' }, h('div', { class: 'muted', style: 'font-size:12.5px' }, '飞书机器人'),
          h('div', { style: 'font-size:24px;font-weight:700;margin:2px 0 12px' }, data.displayName),
          h('a', { class: 'btn small', href: 'https://open.feishu.cn/app', target: '_blank', rel: 'noreferrer noopener' }, '在飞书开放平台管理 ↗'))),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, '收到过消息的群聊', h('span', { class: 'chip', style: 'margin-left:8px' }, data.chats.length))),
        data.chats.length ? h('div', { class: 'chat-grid' }, data.chats.map((chat) => h('div', { class: 'chat-tile' },
          h('div', { class: 'avatar' }, (chat.name || '群').slice(0, 1)), h('b', {}, chat.name || '未命名群聊'),
          h('div', { class: 'muted', style: 'font-size:12px' }, `最近 ${time(chat.updatedAt)}`))))
          : h('div', { class: 'empty' }, '还没有在群里收到过消息。'),
        h('div', { class: 'panel-foot' }, '按实例数据库里记录过的群聊展示，不含机器人已加入但从未收到消息的群。'))) : null);
}

// ---------------------------------------------------------------- OpenViking

async function renderOpenViking(seq) {
  const data = await api(instancePath('openviking'));
  if (seq !== state.seq) return;
  const conn = {
    ok: ['已连接', 'ok', '服务可达，身份校验通过'], unauthorized: ['未授权', 'bad', '服务可达，但身份校验没有通过'],
    unreachable: ['连接失败', 'bad', '无法连接 OpenViking 服务'], error: ['连接异常', 'warn', '服务可达，但状态检查失败'],
    not_configured: ['未配置', '', '这个实例没有可用的 OpenViking 配置'],
  }[data.state] ?? ['未知', '', ''];
  const results = h('div', {}, h('div', { class: 'empty' }, '输入关键词检索记忆与资源。'));
  const input = h('input', { type: 'search', placeholder: '搜索记忆和资源', 'aria-label': '搜索记忆和资源', maxlength: '500' });
  const search = async (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) return;
    const instance = state.instance;
    results.replaceChildren(h('div', { class: 'panel-body' }, h('div', { class: 'skeleton', style: 'height:60px' })));
    let found;
    try { found = await api(`${instancePath('openviking')}?q=${encodeURIComponent(query)}`); } catch (error) {
      if (instance === state.instance) results.replaceChildren(h('div', { class: 'panel-body' }, h('div', { class: 'banner bad' }, errorText(error))));
      return;
    }
    if (instance !== state.instance) return;
    if (found.state !== 'ok') { results.replaceChildren(h('div', { class: 'panel-body' }, h('div', { class: 'banner bad' }, '检索失败。'))); return; }
    results.replaceChildren(found.hits.length ? h('div', {}, found.hits.map((hit) => h('div', { class: 'hit' },
      h('div', { style: 'display:flex;gap:8px;align-items:center' }, h('span', { class: 'chip' }, { memory: '记忆', resource: '资源', skill: '技能' }[hit.type] ?? hit.type),
        h('span', { class: 'muted num', style: 'font-size:12px' }, hit.score.toFixed(2))),
      h('div', { class: 'hit-uri' }, hit.uri), hit.abstract ? h('div', { class: 'hit-abs' }, hit.abstract) : null)))
      : h('div', { class: 'empty' }, '没有找到结果。'));
  };
  const sync = data.sync;
  show(
    pageHead('OpenViking', [instanceName()]),
    h('div', { class: 'grid-side', style: 'grid-template-columns:minmax(0,1fr) 300px' },
      h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, '记忆检索')),
        h('form', { class: 'search', onsubmit: search }, input, h('button', { class: 'btn', type: 'submit', disabled: data.state === 'not_configured' }, '搜索')), results),
      h('div', {},
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, '连接'), h('span', { class: `chip ${conn[1]}` }, conn[0])),
          h('div', { class: 'panel-body muted' }, conn[2])),
        h('section', { class: 'panel', style: 'margin-top:14px' }, h('div', { class: 'panel-head' }, h('h2', {}, '会话同步')),
          sync ? [kvRow('会话 epoch', sync.epoch), kvRow('已同步到', sync.syncedSeq), kvRow('最新记录', sync.latestSeq ?? '—'),
            kvRow('待同步', sync.behind == null ? '暂无数据' : sync.behind === 0 ? h('span', { class: 'chip ok' }, '已追平') : `${sync.behind} 条`)]
            : h('div', { class: 'panel-body muted' }, '暂无数据')))));
}

// ---------------------------------------------------------------- Timers

function scheduleText(schedule) {
  const days = ['日', '一', '二', '三', '四', '五', '六'];
  if (schedule?.type === 'once') return '单次';
  if (schedule?.type === 'daily') return `每天 ${schedule.time ?? ''}`;
  if (schedule?.type === 'weekly') return `每周${(schedule.days ?? []).map((d) => days[d] ?? d).join('、')} ${schedule.time ?? ''}`;
  if (schedule?.type === 'interval') {
    const ms = Number(schedule.interval_ms ?? schedule.intervalMs);
    return ms >= 3_600_000 ? `每 ${Math.round(ms / 3_600_000)} 小时` : `每 ${Math.round(ms / 60_000)} 分钟`;
  }
  return schedule?.type ?? '—';
}

async function renderTimers(seq) {
  const data = await api(instancePath('timers'));
  if (seq !== state.seq) return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const banner = data.state === 'error' ? h('div', { class: 'banner bad' }, '读取定时任务失败。')
    : data.state === 'not_configured' ? h('div', { class: 'banner' }, '定时任务存在 OpenViking 里，但这个实例没有可用的 OpenViking 配置。') : null;
  show(
    pageHead('定时任务', [instanceName(), `时间以 ${zone} 显示`, data.storage === 'ov' ? '存于 OpenViking' : '存于实例数据库']),
    banner,
    h('section', { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', {}, '生效计划'), h('span', { class: 'muted num' }, `${data.timers.length} 项`)),
      data.timers.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, '任务'), h('th', {}, '计划'), h('th', {}, '下次触发'), h('th', {}, '操作'))),
        h('tbody', {}, data.timers.map((timer) => {
          const open = (event) => openTimer(timer, event.currentTarget.closest('tr'));
          return h('tr', { class: 'clickable', tabindex: '0', onclick: open, onkeydown: (event) => { if (event.key === 'Enter') open(event); } },
            h('td', { class: 'title' }, timer.title), h('td', {}, scheduleText(timer.schedule)),
            h('td', { class: 'num' }, time(timer.nextRunAt, { date: true })), h('td', {}, h('span', { class: 'row-link' }, '查看详情 ›')));
        }))) : h('div', { class: 'empty' }, '没有生效中的计划。'),
      h('div', { class: 'panel-foot' }, '创建和取消计划可在助手私聊中操作。')));
}

function openTimer(timer, row) {
  openDrawer('计划详情', h('div', {},
    h('div', { class: 'drawer-title' }, h('h3', {}, timer.title), h('span', { class: 'chip' }, scheduleText(timer.schedule))),
    h('div', { class: 'section', style: 'margin-top:14px' }, h('h4', {}, '任务指令'), h('p', {}, timer.text)),
    h('div', { class: 'section' }, h('h4', {}, '调度'),
      kv('规则', scheduleText(timer.schedule)), kv('时区', timer.timezone ?? '—'),
      kv('下次触发', time(timer.nextRunAt, { date: true })), kv('上次触发', time(timer.lastRunAt, { date: true })),
      kv('已触发', `${timer.runCount} 次${timer.maxRuns ? ` / 上限 ${timer.maxRuns}` : ''}`)),
    h('div', { class: 'section' }, h('h4', {}, '投递目标'),
      h('p', {}, timer.delivery.mode === 'chat' ? `${CHANNEL_LABELS[timer.delivery.source] ?? timer.delivery.source ?? ''} 会话 ${timer.delivery.chatId ?? ''}` : 'Owner 私聊'),
      h('div', { class: 'muted', style: 'font-size:12.5px;margin-top:6px' }, '触发后交给 SuperAgent 处理，是否发出消息以那一次的执行为准。'))), row);
}

// ---------------------------------------------------------------- Shell

const PAGES = {
  status: ['Status', renderStatus],
  conversation: ['Router 会话', renderConversation],
  tasks: ['Tasks', renderTasks],
  runtime: ['Runtime 与设置', renderRuntime],
  channels: ['渠道', renderChannels],
  openviking: ['OpenViking', renderOpenViking],
  timers: ['定时任务', renderTimers],
};

async function render() {
  const [title, renderer] = PAGES[state.page] ?? PAGES.status;
  const seq = ++state.seq;
  for (const link of document.querySelectorAll('#nav a')) link.classList.toggle('active', link.dataset.page === state.page);
  document.title = `${title} · SuperAgent 管理台`;
  if (!state.instance) {
    show(pageHead(title), h('div', { class: 'note-box' }, '还没有配置任何实例。在终端运行 ovsa setup。'));
    return;
  }
  if (!main.firstChild || main.dataset.page !== state.page) loading(title);
  main.dataset.page = state.page;
  try {
    await renderer(seq);
  } catch (error) {
    if (seq === state.seq) failed(title, error);
  }
}

function route() {
  const page = location.hash.replace(/^#\/?/, '').split('?')[0] || 'status';
  state.page = PAGES[page] ? page : 'status';
  closeDrawer();
  main.dataset.page = '';
  window.scrollTo(0, 0);
  render();
  clearInterval(state.timer);
  if (state.page === 'status') state.timer = setInterval(() => { if (!document.hidden && drawer.hidden) render(); }, 15_000);
}

picker.addEventListener('change', () => {
  state.instance = picker.value;
  localStorage.setItem('superagent-console-instance', state.instance);
  closeDrawer();
  main.dataset.page = '';
  render();
});
backdrop.addEventListener('click', closeDrawer);
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeDrawer(); });
window.addEventListener('hashchange', route);

(async () => {
  try {
    state.instances = (await api('/api/instances')).instances;
  } catch (error) {
    show(pageHead('SuperAgent 管理台'), h('div', { class: 'banner bad' }, errorText(error)));
    return;
  }
  const saved = localStorage.getItem('superagent-console-instance');
  state.instance = state.instances.find((item) => item.id === saved)?.id
    ?? state.instances.find((item) => item.isDefault)?.id ?? state.instances[0]?.id ?? null;
  picker.replaceChildren(...state.instances.map((item) => h('option', { value: item.id }, `${item.displayName} · ${item.id}`)));
  if (state.instance) picker.value = state.instance;
  route();
})();
