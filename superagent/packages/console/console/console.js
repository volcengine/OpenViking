import { routerFeedback } from './router-feedback.js';
import { timelineScroll, timelineSnapshot } from './timeline-scroll.js';
import { routerReviewView } from './router-review.js';
import { createTraceDebug } from './trace-debug.js';
import { storage } from './storage.js';
import { localized, language, setLanguage, t } from './i18n.js';

// SuperAgent console: views over one instance at a time, and the setup that adds and changes them.
// Everything is built with DOM calls; no server text is ever parsed as HTML.

import { ConsoleError, createConsoleClient } from './client.js';
import { createServiceControl } from './service.js';
import { createSetupPage } from './setup.js';
import { createReviewCasePage, reviewLookup } from './review-cases.js';
import { inputSections, inputSummary, readableText, routerInputView } from './router-input.js';

const RUNTIME_BRANDS = new Map([
  ['codex', 'codex.png'],
  ['traex', 'traex.svg'],
  ['claude', 'claude.svg'],
  ['pi', 'pi.svg'],
  ['dsh', 'dsh.svg'],
  ['opencode', 'opencode.svg'],
  ['qoder', 'qoder.png'],
  ['agy', 'agy.svg'],
  ['copilot', 'copilot.svg'],
  ['droid', 'droid.svg'],
]);
const RUNTIME_LABELS = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', traex: 'TraeX', pi: 'Pi', durable: 'Durable', agy: 'Antigravity', dsh: 'DSH', qoder: 'Qoder', copilot: 'GitHub Copilot', droid: 'Factory Droid', volc: 'Ark' };
const CHANNEL_LABELS = localized(() => ({ lark: t("飞书"), weixin: t("微信"), telegram: 'Telegram', slack: 'Slack', qq: 'QQ', onebot: 'OneBot', dingtalk: t("钉钉"), email: t("邮件") }));
const SCHEDULER_TEXT = localized(() => ({
  workers: ['Workers', t("Router 受理，独立 Worker 执行")],
  inbox: ['Inbox', t("模型工作时新消息排队，在检查点读取")],
  legacy: ['Legacy', t("消息直接进入正在运行的回合")],
}));
const TASK_STATUS = localized(() => ({
  running: [t("进行中"), 'info'], waiting: [t("等待回复"), 'warn'], queued: [t("排队中"), ''],
  done: [t("已完成"), 'ok'], blocked: [t("受阻"), 'warn'], failed: [t("失败"), 'bad'], dropped: [t("无需处理"), ''], stopped: [t("已停止"), ''],
}));
const DELIVERY_TEXT = localized(() => ({ sent: t("✓ 已送达"), queued: t("排队发送中"), uncertain: t("发送结果不确定"), blocked: t("已拦截"), failed: t("发送失败"), silent: t("选择不回复") }));

const state = { instances: [], instance: null, page: 'status', path: [], drawerReturn: null, timer: null, seq: 0 };
const ROUTER_MODES = { activity: 'activity', conversation: 'conversation' };
const REMOTE_PAGES = new Set(['conversation', 'activity', 'tasks', 'logs', 'openviking', 'router-review']);
const sourceState = { id: '', options: [], request: 0, pending: false, error: null, activityOnly: false };
const sourceAllows = (page) => !sourceState.id || (sourceState.activityOnly ? page === 'activity' : REMOTE_PAGES.has(page));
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
  if (d.toDateString() === today.toDateString()) return t("今天");
  if (d.toDateString() === yesterday.toDateString()) return t("昨天");
  return t("{0} 月 {1} 日", d.getMonth() + 1, d.getDate());
}
function duration(ms) {
  if (!ms) return '';
  return ms < 60_000 ? t("{0} 秒", (ms / 1000).toFixed(1)) : t("{0} 分钟", Math.round(ms / 60_000));
}
function uptime(seconds) {
  if (seconds == null) return '—';
  if (seconds < 3600) return t("{0} 分钟", Math.floor(seconds / 60));
  if (seconds < 86400) return t("{0} 小时", Math.floor(seconds / 3600));
  return t("{0} 天 {1} 小时", Math.floor(seconds / 86400), Math.floor((seconds % 86400) / 3600));
}
function tokens(n) {
  if (n == null) return '—';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}
const runtimeLabel = (id) => (id ? RUNTIME_LABELS[id] ?? id : '—');

function logo(runtime, size = '') {
  const brand = RUNTIME_BRANDS.get(runtime);
  return h('span', { class: `logo ${size} ${brand ? 'brand-tile' : ''}` }, brand
    ? h('img', { src: `/brand/${brand}`, alt: '' })
    : runtimeLabel(runtime).slice(0, 1));
}

const CHANNEL_BRAND = new Set(['lark', 'weixin']);
// A mailbox Connector is `email-<name>`; the rest are named after their IM.
const channelType = (id) => (/^email-/.test(id) ? 'email' : id);
function channelLabel(id) {
  const type = channelType(id);
  const label = CHANNEL_LABELS[type] ?? id;
  return type === 'email' && id !== type ? `${label} · ${id.slice('email-'.length)}` : label;
}
function reviewChannelLabel(source, connector) {
  if (!connector || !source || source === channelType(connector)) return channelLabel(connector || source || '');
  return (CHANNEL_LABELS[source] ?? source) + ' · ' + connector;
}

function channelLogo(id, size = 'sm') {
  const type = channelType(id);
  return h('span', { class: `logo ${size} ${CHANNEL_BRAND.has(type) ? 'brand-tile channel-tile' : ''}` }, CHANNEL_BRAND.has(type)
    ? h('img', { src: `/brand/${type}.svg`, alt: '' })
    : channelLabel(id).slice(0, 1));
}

function runtimeIcon(runtime) {
  const brand = RUNTIME_BRANDS.get(runtime);
  if (!brand) return null;
  return h('span', { class: 'brand-ico', 'aria-hidden': 'true' }, h('img', { src: `/brand/${brand}`, alt: '' }));
}

function runtimeInline(runtime, suffix = null) {
  if (!runtime) return '—';
  const pair = h('span', { class: 'inline-brand-pair' }, runtimeIcon(runtime), h('span', {}, runtimeLabel(runtime)));
  return suffix ? h('span', { class: 'inline-brand' }, pair, suffix) : pair;
}

function modelInline(item, defaultLabel = t("Runtime 默认")) {
  const model = item?.model || '';
  const resolved = item?.resolvedModel || '';
  const followsRouter = item?.modelSource === 'router';
  if (model) {
    const parts = [h('span', { class: 'mono' }, model)];
    if (resolved && resolved !== model) parts.push(h('span', { class: 'muted mono' }, `(${resolved})`));
    if (followsRouter) parts.push(h('span', { class: 'chip' }, t("跟随 Router")));
    return parts.length === 1 ? parts[0] : h('span', { class: 'inline-value' }, ...parts);
  }
  if (resolved) {
    return h('span', { class: 'inline-value' }, h('span', { class: 'mono' }, resolved), h('span', { class: 'chip' }, defaultLabel));
  }
  return defaultLabel;
}

function effortInline(item, defaultLabel = t("默认")) {
  const effort = item?.effort || '';
  const fallback = item?.defaultEffort || '';
  const followsRouter = item?.effortSource === 'router';
  if (effort) {
    const chip = h('span', { class: 'chip' }, effort);
    return followsRouter ? h('span', { class: 'inline-value' }, chip, h('span', { class: 'chip' }, t("跟随 Router"))) : chip;
  }
  if (fallback) {
    return h('span', { class: 'inline-value' }, h('span', { class: 'chip' }, fallback), h('span', { class: 'muted' }, defaultLabel));
  }
  return h('span', { class: 'chip' }, defaultLabel);
}

function runtimeChip(runtime) {
  return h('span', { class: 'chip chip-brand' }, runtimeIcon(runtime), runtimeLabel(runtime));
}

function channelInline(id, text = CHANNEL_LABELS[id] ?? id) {
  return h('span', { class: 'inline-brand' },
    CHANNEL_BRAND.has(id) ? h('span', { class: 'brand-ico channel', 'aria-hidden': 'true' }, h('img', { src: `/brand/${id}.svg`, alt: '' })) : null,
    h('span', {}, text));
}

// A console opened to other machines asks for its API key once and keeps it here.
const KEY_STORE = 'superagent-console-key';
const apiKey = () => storage.getItem(KEY_STORE);
const client = createConsoleClient({ apiKey });
const activeClient = () => sourceState.id ? createConsoleClient({ apiKey, source: sourceState.id }) : client;
// The API of the instance the picker is on.
const api = () => activeClient().instance(state.instance);

function errorText(error) {
  const remote = {
    remote_config_invalid: t("远程来源配置无效，请检查本机的 console-sources.json。"),
    remote_source_not_found: t("这个远程来源已从本机配置移除。"),
    remote_host_key: t("SSH 主机密钥验证未通过，请在终端核对目标和跳板机的主机指纹。"),
    remote_ssh_kerberos: t("跳板机未接受 Kerberos 认证，请检查本机的企业登录凭证。"),
    remote_ssh_auth: t("SSH 认证未通过，请检查 Host 配置、PEM 文件权限和 ssh-agent。"),
    remote_ssh_network: t("无法连到 SSH 目标或跳板机，请检查 SSH 地址、端口和 ProxyJump 配置。"),
    remote_ssh_forwarding: t("SSH 服务拒绝了端口转发，请检查目标或跳板机是否允许此转发。"),
    remote_ssh_timeout: t("SSH 隧道建立超时，请检查目标和跳板机的连通状态。"),
    remote_ssh_missing: t("本机找不到 OpenSSH 客户端。"),
    remote_ssh_failed: t("无法建立 SSH 隧道，请在本机终端检查相同的 SSH Host。"),
    remote_ssh_platform: t("看板的自动 SSH 隧道目前支持 macOS 和 Linux。"),
    remote_console_unreachable: t("SSH 隧道已建立，远端管理台 API 未响应。请检查远端管理台端口。"),
    remote_console_auth: t("远端管理台需要有效的 API key，请检查本机来源配置。"),
    remote_console_invalid: t("远端端口没有返回可识别的 Vika 管理台 API 响应。"),
    remote_response_too_large: t("远端返回的数据超过单次读取上限。"),
    remote_review_unavailable: t("这台远端的管理台版本尚未提供评审用例接口。仍可浏览现有轨迹。"),
    remote_activity_only: t("这台远端的管理台只提供实时活动接口。"),
    remote_activity_focus_unavailable: t("远端只支持浏览实时轨迹和历史分页。"),
    invalid_remote_source: t("请填写有效的显示名称、SSH 别名和远端管理台端口。"),
  }[error?.code];
  if (typeof remote === 'string') return remote;
  if (error?.code === 'review_case_not_found') return t("当前实例找不到这条输入或任务轮次。");
  if (error?.code === 'network') return t("无法连接管理台服务，请确认 superagent-console 正在运行。");
  if (error?.status === 401) return t("API key 已失效，刷新页面重新输入。");
  if (error?.status === 403) return t("没有权限读取：这个管理台只接受本机访问。");
  if (error?.code === 'database_missing') return t("这个实例还没有数据库，可能还没启动过。");
  if (error?.code === 'database_unreadable') return t("读取实例数据库失败。");
  if (error?.code === 'instance_not_found') return t("实例不存在或已被移除。");
  if (error?.code === 'task_not_found') return t("任务不存在，或不属于当前实例。");
  if (error?.code === 'chat_not_found') return t("这个实例没有这个会话的记录。");
  if (error?.code === 'malformed') return t("响应缺少字段，无法展示。");
  return t("读取失败（{0} {1}）", error?.status || '', error?.code || '');
}

function pageHead(title, sub = [], actions = null) {
  if (sourceState.id) sub = [...sub, sourceState.options.find((item) => item.id === sourceState.id)?.label, t("远程只读")];
  return h('header', { class: 'page-head' },
    h('div', {}, h('h1', {}, title),
      h('div', { class: 'sub' }, sub.filter(Boolean).flatMap((item, index) => (index ? [h('span', { class: 'sep' }), item] : [item])))),
    actions);
}

function loading(title) {
  show(pageHead(title), h('div', { class: 'skeleton' }));
}

function failed(title, error) {
  show(pageHead(title, [], h('button', { class: 'btn', onclick: () => render() }, t("↻ 重试"))),
    h('div', { class: 'banner bad' }, errorText(error)));
}

function instanceName() {
  const item = state.instances.find((entry) => entry.id === state.instance);
  return item ? `${item.displayName} · ${item.id}` : state.instance;
}

// ---------------------------------------------------------------- Status

const ROUTER_STATE = localized(() => ({
  idle: ['✓', t("空闲"), t("当前没有正在处理的消息"), ''],
  working: ['◔', t("模型工作中"), t("正在处理消息"), 'working'],
  starting: ['◔', t("启动中"), t("实例正在启动"), 'working'],
  offline: ['!', t("Runtime 未连接"), t("实例进程没有响应 /health"), 'offline'],
  unknown: ['?', t("状态未知"), t("实例的 /health 没有给出可读的状态"), 'offline'],
}));
const HEALTH_FAILURE = localized(() => ({ network: t("无法连接实例的 /health"), unauthorized: t("实例的 /health 拒绝了读取"), malformed: t("实例的 /health 响应缺少字段") }));
// The last status each instance answered with, so a failed refresh keeps the
// page and says since when it is stale.
const lastStatus = new Map();

function validStatus(data) {
  return data && typeof data === 'object' && data.service && typeof data.service === 'object'
    && Array.isArray(data.connectors) && typeof data.routerState === 'string' && data.router && typeof data.router === 'object';
}
const SERVICE_STATE = localized(() => ({ ready: [t("就绪"), 'ok'], degraded: [t("部分渠道异常"), 'warn'], starting: [t("启动中"), 'info'], unhealthy: [t("不可用"), 'bad'] }));

async function renderStatus(seq) {
  const instance = state.instance;
  let data;
  let stale = null;
  try {
    data = await api().status();
    if (!validStatus(data)) throw new ConsoleError(200, 'malformed');
    lastStatus.set(instance, data);
  } catch (error) {
    if (seq !== state.seq) return;
    if (!lastStatus.has(instance)) throw error;
    data = lastStatus.get(instance);
    stale = error;
  }
  if (seq !== state.seq) return;
  const [icon, title, text, tone] = ROUTER_STATE[data.routerState] ?? ROUTER_STATE.idle;
  const heroText = data.queued > 0 ? t("{0} · {1} 条消息排队", text, data.queued) : text;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const service = data.service.failure === 'network' || !data.service.reachable ? [t("不可用"), 'bad']
    : data.service.failure ? [t("无法读取"), 'warn']
      : SERVICE_STATE[data.service.status] ?? [data.service.status ?? t("未知"), ''];
  updateDot(stale ? 'warn' : service[1]);

  const tasks = data.tasks;
  const taskPanel = tasks ? h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, t("后台任务")), h('a', { class: 'link', href: '#/tasks' }, t("查看后台任务 ›"))),
    h('div', { class: 'stat-row' },
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, h('span', { class: 'dot info' }), t("运行中")), h('div', { class: 'stat-value num' }, tasks.running)),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, h('span', { class: 'dot warn' }), t("等待回复")), h('div', { class: 'stat-value num' }, tasks.waiting))),
    tasks.slots ? h('div', { class: 'slots' },
      h('div', {}, h('b', {}, t("Worker 槽位")), h('div', { class: 'slot-bars' },
        Array.from({ length: tasks.slots.of }, (_, index) => h('i', { class: index < tasks.slots.used ? 'on' : '' })))),
      h('div', { class: 'meta num' }, h('b', {}, `${tasks.slots.used} / ${tasks.slots.of}`), t("跟进预留 {0} / {1}", tasks.slots.reserved, tasks.slots.reservedOf))) : null)
    : h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, t("后台任务"))),
      h('div', { class: 'panel-body muted' }, t("这个实例的调度模式是 {0}，没有启用 Workers。", data.instance.scheduler)));

  const worker = data.worker;
  const runtimePanel = h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, t("Runtime 与模型")), h('a', { class: 'link', href: '#/settings' }, t("查看设置 ›"))),
    h('div', { class: `kv-cols ${worker ? '' : 'single'}`.trim() },
      h('div', { class: 'kv-col' }, h('div', { class: 'kv-title' }, h('span', { class: 'ico router' }, svgIcon(ICON_ROUTER)), 'Router'),
        kv('Runtime', runtimeInline(data.router.runtime)),
        kv(t("模型"), modelInline(data.router, t("Runtime 默认"))),
        kv(t("推理档位"), effortInline(data.router, t("默认")))),
      worker ? h('div', { class: 'kv-col' }, h('div', { class: 'kv-title' }, h('span', { class: 'ico worker' }, svgIcon(ICON_WORKER)), t("Worker 默认")),
        kv('Runtime', runtimeInline(worker.runtime, worker.followsRouter ? h('span', { class: 'chip' }, t("跟随 Router")) : null)),
        kv(t("模型"), modelInline(worker, t("CLI 默认"))),
        kv(t("推理档位"), effortInline(worker, t("CLI 默认"))),
        worker.unavailable ? kv(t("状态"), h('span', { class: 'chip warn' }, t("暂不可用 · {0} 恢复", time(worker.unavailable.until, { date: true })))) : null) : null));

  show(
    pageHead(t("概览"), [instanceName(), stale ? t("最近一次成功更新 {0}", clock(data.generatedAt)) : t("{0} 更新", clock(data.generatedAt))],
      h('button', { class: 'btn', onclick: () => render() }, t("↻ 刷新"))),
    stale ? h('div', { class: 'banner warn' }, t("刷新失败：{0} 下面是 {1} 的数据。", errorText(stale), clock(data.generatedAt))) : null,
    h('section', { class: `hero ${tone}` },
      h('div', { class: 'hero-icon' }, icon),
      h('div', {}, h('div', { class: 'hero-label' }, t("Router 状态")), h('div', { class: 'hero-title' }, title), h('div', { class: 'hero-text' }, heroText)),
      h('a', { class: 'btn', href: '#/conversation' }, t("查看消息与决策 ›"))),
    h('div', { class: 'grid-2' }, taskPanel, runtimePanel),
    h('div', { class: 'grid-2' },
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, t("实例")), h('span', { class: `chip ${service[1]}` }, service[0])),
        kvRow(t("服务状态"), data.service.failure ? HEALTH_FAILURE[data.service.failure] ?? t("无法读取")
          : `${service[0]} · HTTP ${data.service.httpStatus}`),
        kvRow(t("持续运行"), uptime(data.service.uptimeSeconds)),
        serviceControl.panel(instance)),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, t("消息渠道")),
          h('a', { class: 'link', href: '#/channels' }, t("{0} / {1} 已连接 ›", connected, data.connectors.length))),
        data.connectors.map((item) => h('a', { class: 'list-row link-row', href: `#/channels/${encodeURIComponent(item.id)}` },
          h('span', { class: 'inline-brand' }, channelLogo(item.id, 'xs'),
            CHANNEL_LABELS[item.id] ?? item.id, item.primary ? h('span', { class: 'chip info' }, t("主渠道")) : null),
          connectorChip(item))))),
  );
}

function kv(label, value) {
  return h('div', { class: 'kv' }, h('span', {}, label), h('span', {}, value));
}
function kvRow(label, value) {
  return h('div', { class: 'list-row' }, h('span', { class: 'muted' }, label), h('span', {}, value));
}
function connectorChip(item) {
  const map = { connected: [t("已连接"), 'ok'], offline: [t("实例未运行"), 'bad'], unknown: [t("未知"), ''], stopped: [t("未连接"), 'warn'] };
  const [text, tone] = map[item.state] ?? [item.state === 'reconnecting' ? t("重连中") : t("未连接（{0}）", item.state), 'warn'];
  return h('span', {}, h('span', { class: `chip ${tone}` }, text),
    item.retryAt ? h('span', { class: 'muted' }, t(" 下次重试 {0}", time(item.retryAt))) : null);
}
function updateDot(tone) {
  document.getElementById('instance-dot').className = `dot ${tone || ''}`;
}

// ---------------------------------------------------------------- Router workspace

function routerHeader(mode, { summary = [], actions = null } = {}) {
  const modes = [['activity', t("实时事件")], ['conversation', t("消息与决策")]];
  const heading = pageHead(t("路由观测"), [instanceName(), ...summary], actions);
  const navigation = h('nav', { class: 'router-modes', 'aria-label': t("路由观测视图") },
    modes.filter(([page]) => sourceAllows(page)).map(([page, label]) => h('a', {
      href: page === 'conversation' && state.page === 'conversation' ? location.hash : '#/' + page,
      'aria-current': page === mode ? 'page' : null,
    }, label)));
  return h('div', { class: 'router-header' }, heading, navigation);
}

function routerTimelineActions(scroll, ...actions) {
  return h('div', { class: 'head-actions' }, actions,
    h('button', { type: 'button', class: 'btn', onclick: scroll.latest }, t("↓ 最新")),
    h('button', { type: 'button', class: 'btn', onclick: () => render() }, t("↻ 刷新")));
}

function routerTimelinePanel(list, { className = '', toolbar = null, notice = null } = {}) {
  return h('section', { class: ('panel router-timeline ' + className).trim() }, toolbar, notice, list);
}

function reviewHref(kind, value, round) {
  return '#/router-review/' + [kind, value, round].filter(Boolean).map(encodeURIComponent).join('/');
}

function readReviewSelection() {
  const query = new URLSearchParams(location.hash.split('?')[1]);
  const connector = query.get('connector');
  const chat = query.get('chat');
  const thread = query.get('thread') || null;
  const view = thread ? 'thread' : query.get('scope') === 'main' ? 'main' : 'all';
  return {
    initialScope: connector && chat ? { connector, chat, thread, view } : null,
    initialChannel: query.get('channel') || '',
  };
}

function writeReviewSelection(page, scope, channel) {
  const query = new URLSearchParams();
  if (scope) {
    query.set('connector', scope.connector);
    query.set('chat', scope.chat);
    if (scope.view === 'thread') query.set('thread', scope.thread);
    else if (scope.view === 'main') query.set('scope', 'main');
  }
  if (channel) query.set('channel', channel);
  const hash = '#/' + page + (query.size ? '?' + query : '');
  if (location.hash !== hash) history.replaceState(history.state, '', hash);
}

function conversationOverview(instance, alive) {
  const element = h('div');
  let controls;
  let loading = false;
  async function open() {
    if (controls) {
      controls.latest();
      return;
    }
    if (loading) return;
    loading = true;
    element.replaceChildren(h('div', { class: 'skeleton' }));
    try {
      const data = await instance.conversation();
      if (alive()) controls = drawConversationOverview(instance, data, alive, element);
    } catch (error) {
      if (!alive()) return;
      if (error?.status === 401) showLogin();
      else element.replaceChildren(h('div', { class: 'banner bad' }, errorText(error)),
        h('button', { type: 'button', class: 'btn', onclick: open }, t("↻ 重试")));
    } finally {
      loading = false;
    }
  }
  return { element, open, latest: () => controls?.latest() };
}

function renderConversation(seq) {
  const instance = api();
  const alive = () => seq === state.seq;
  const view = routerReviewView({
    h, instance, instanceId: state.instance, sourceId: sourceState.id || 'local', errorText, alive,
    reviewPage: renderReviewPage, createSelect, overview: conversationOverview(instance, alive),
    ...readReviewSelection(), channelLabel: reviewChannelLabel,
    onScopeChange: (scope, channel) => writeReviewSelection('conversation', scope, channel),
  });
  show(routerHeader('conversation', { actions: routerTimelineActions(view, reviewLookup(h, openReviewCase)) }), view.element);
}

function drawConversationOverview(conversation, data, alive, element) {
  const rounds = [...data.rounds];
  const current = data.currentEpoch;
  const historyBar = h('div', { class: 'history-bar', hidden: true });
  const table = h('div', { class: 'conv', 'aria-label': t("消息与决策") });
  const columns = h('div', { class: 'conv-head' }, h('span', {}, t("收到的消息")), h('span'), h('span', {}, t("Router 的决定")));
  let cursor = data.nextBefore;
  let reading = false;
  const more = h('button', { type: 'button', class: 'btn small history-action', onclick: loadOlder }, t("加载更早的记录"));
  const status = h('p', { class: 'muted', role: 'status', hidden: true });
  const count = h('span', { class: 'muted review-status', role: 'status' });
  const toolbar = h('div', { class: 'review-flow-history' }, more, count);
  const scroll = timelineScroll(table, { loadOlder });
  async function loadOlder() {
    if (!cursor || reading || !alive()) return;
    reading = true;
    more.disabled = true;
    try {
      const older = await conversation.conversation({ before: cursor });
      if (!alive()) return;
      const previous = scroll.capture();
      rounds.unshift(...older.rounds);
      cursor = older.nextBefore;
      status.hidden = true;
      drawRows();
      showHistoryRange();
      scroll.restore(previous, { prepend: true });
    } catch (error) {
      if (alive()) { status.hidden = false; status.textContent = errorText(error); }
    } finally {
      reading = false;
      more.disabled = false;
    }
  }
  function drawRows() {
    more.hidden = !cursor;
    count.textContent = t("{0} 条消息", rounds.length);
    table.replaceChildren(columns);
    let lastGroup = '';
    let lastEpoch;
    rounds.forEach((round, index) => {
      if (round.epoch != null && round.epoch !== lastEpoch && (lastEpoch !== undefined || round.epoch !== current)) {
        table.append(sessionDivider(round, rounds, current));
        lastGroup = '';
      }
      lastEpoch = round.epoch;
      const group = `${round.chat}|${dayLabel(round.at)}`;
      if (group !== lastGroup) {
        const [name, kind] = chatTitle(round);
        table.append(h('div', { class: 'conv-group' }, !sourceState.id && round.chatId && round.source
          ? h('a', { class: 'conv-chat-link', href: `#/channels/${encodeURIComponent(round.source)}/${encodeURIComponent(round.chatId)}`, title: t("查看这个会话的全部消息") }, h('b', {}, name), ' ›')
          : h('b', {}, name), h('span', { class: 'muted' }, [kind, dayLabel(round.at)].filter(Boolean).join(' · '))));
        lastGroup = group;
      }
      // Messages one decision settled are joined by a rail; the decision shows
      // on the last of them.
      const prev = rounds[index - 1];
      const next = rounds[index + 1];
      const joinsPrev = round.group && prev?.group === round.group && prev.chat === round.chat;
      const joinsNext = round.group && next?.group === round.group && next.chat === round.chat;
      const row = roundView(round, { joinsPrev, joinsNext });
      row.dataset.timelineKey = round.id;
      table.append(row);
    });
    if (!rounds.length) table.append(h('div', { class: 'empty' }, t("还没有收到消息。")));
  }
  drawRows();
  showHistoryRange();
  function showHistoryRange() {
    const history = current != null && rounds.some((round) => round.epoch != null && round.epoch < current);
    const oldest = rounds.find((round) => round.epoch != null);
    historyBar.hidden = !history;
    historyBar.replaceChildren(...(history ? [
      h('span', {}, h('b', {}, t("正在浏览历史会话")), h('span', { class: 'muted' },
        t(" · 最早到 {0} · {1}", time(oldest.at, { date: true }), runtimeLabel(oldest.runtime)))),
      h('button', { class: 'btn small', onclick: () => { main.dataset.page = ''; render(); } }, t("返回当前会话"))] : []));

  }

  const ctx = data.context;
  const percent = ctx?.remaining != null ? Math.round((ctx.remaining / ctx.contextWindow) * 100) : null;
  const instance = state.instances.find((item) => item.id === state.instance);
  const fold = h('details', { class: 'panel fold' },
    h('summary', {}, t("当前会话状态与上下文余量"),
      h('span', { class: 'muted' }, [runtimeLabel(data.router?.runtime), percent != null ? t("{0}% 估算", percent) : t("暂无余量数据")].join(' · '))),
    h('div', { class: 'conv-foot' },
      h('div', {}, percent != null ? h('div', { class: 'gauge' }, ring(percent))
        : h('div', { class: 'panel-body muted' }, ctx ? t("{0} 没有上报上下文窗口，暂无余量数据。", runtimeLabel(ctx.runtime)) : t("当前会话还没有采样，暂无数据。")),
      ctx ? h('div', { class: 'split' },
        h('div', {}, h('span', { class: 'stat-label' }, h('span', { class: 'dot' }), t("上一轮输入")), h('b', { class: 'num' }, tokens(ctx.inputTokens))),
        h('div', {}, h('span', { class: 'stat-label' }, h('span', { class: 'dot info' }), t("预计剩余")), h('b', { class: 'num' }, tokens(ctx.remaining)))) : null,
      ctx ? h('div', { class: 'muted conv-sample' }, t("{0}{1} 采样", ctx.contextWindow ? t("窗口 {0} tokens · ", tokens(ctx.contextWindow)) : '', time(ctx.at))) : null),
      h('div', {},
        kvRow('Router', runtimeInline(data.router?.runtime)),
        kvRow(t("调度模式"), h('span', { class: 'chip info' }, SCHEDULER_TEXT[instance?.scheduler]?.[0] ?? instance?.scheduler ?? '—')),
        kvRow(t("会话 epoch"), h('span', { class: 'num' }, current ?? '—')))));

  element.replaceChildren(historyBar, routerTimelinePanel(table, { toolbar, notice: status }), fold);
  requestAnimationFrame(() => { if (table.isConnected && !element.hidden) scroll.latest(); });
  return scroll;
}

function sessionDivider(round, rounds, current) {
  const same = rounds.filter((item) => item.epoch === round.epoch);
  const runtime = same.find((item) => item.runtime)?.runtime;
  const label = round.epoch === current ? t("当前会话") : t("历史会话");
  return h('div', { class: 'session-divider' },
    h('span', {}, `${label} · epoch ${round.epoch}`),
    h('span', { class: 'muted' }, [time(same[0].at, { date: true }), runtime ? runtimeLabel(runtime) : null].filter(Boolean).join(' · ')));
}

// A round's chat as [name, kind]: a group by its name, else what it is.
function chatTitle(round) {
  const channel = CHANNEL_LABELS[round.source] ?? round.source ?? '';
  if (round.sourceType === 'p2p') return [t("{0}私聊", channel), ''];
  if (round.sourceName) return [round.sourceName, t("{0}群聊", channel)];
  if (round.sourceType === 'group') return [t("{0}群聊", channel), ''];
  if (round.sourceType === 'timer') return [t("定时任务"), ''];
  return [channel || round.sourceType || t("消息"), ''];
}

const DECISION = localized(() => ({
  reply: ['✓', t("直接回复"), 'ok'],
  task: ['↗', t("创建后台任务"), 'info'],
  silent: ['○', t("保持静默"), ''],
  reaction: ['☺', t("用表情回应"), ''],
  processing: ['◌', t("Router 正在处理"), 'info'],
  queued: ['◌', t("排队中"), 'info'],
  covered: ['↳', t("与后面的消息一起处理"), ''],
  missing: ['!', t("本轮未表态"), 'warn'],
  unrecorded: ['?', t("缺少记录"), 'warn'],
}));

function roundView(round, { joinsPrev = false, joinsNext = false } = {}) {
  const [icon, label, tone] = DECISION[round.decision] ?? DECISION.unrecorded;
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
    round.decision === 'processing' ? h('div', { class: 'muted reason' }, round.started ? t("模型正在处理这一轮。") : t("还没有处理结果。")) : null,
    round.decision === 'queued' ? h('div', { class: 'muted reason' }, t("模型正在处理上一轮，这条消息在等下一个检查点。")) : null,
    round.decision === 'unrecorded' ? h('div', { class: 'muted reason' }, t("这一轮已结束，但没有找到投递或决定记录。")) : null,
    reactions.length ? h('div', { class: 'reaction' }, reactions.map((reply) => h('span', { class: 'chip' }, t("表情 {0}", reply.reaction)))) : null,
    (round.steps.length || round.durationMs) && !(joinsNext && round.decision === 'covered') ? h('details', { class: 'exec' },
      h('summary', { class: 'muted' },
        [round.tools ? t("{0} 次工具调用", round.tools) : '', duration(round.durationMs)].filter(Boolean).join(' · ') || t("过程")),
      h('div', { class: 'steps' }, round.steps.map((step) => h('span', { class: 'chip' }, step.label)))) : null,
    round.seq != null ? h('div', { class: 'router-row-links' },
      (round.started || round.steps.length || round.durationMs) ? h('a', { class: 'link', href: `#/activity/${round.seq}` }, t("查看事件 ›")) : null,
      h('a', { class: 'link', href: reviewHref('seq', round.seq) }, t("审查决策 ›"))) : null);
  const grouped = joinsPrev || joinsNext;
  return h('div', { class: `conv-row ${grouped ? 'grouped' : ''} ${joinsPrev ? 'join-prev' : ''} ${joinsNext ? 'join-next' : ''}`,
    title: grouped ? t("这几条消息由同一个决定处理") : null },
    h('div', { class: 'incoming' },
      h('span', { class: 'when num' }, time(round.at)),
      h('div', { style: 'min-width:0' }, h('b', {}, round.sender || '—'), longText(round.text || `[${round.messageType || t("消息")}]`, 280, 5))),
    h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'),
    right);
}

function taskChip(task) {
  if (!task) return null;
  const map = { running: [t("执行中"), 'info'], waiting: [t("等待回复"), 'warn'], done: [t("结果已送达"), 'ok'], failed: [t("失败"), 'bad'], blocked: [t("受阻"), 'warn'], stopped: [t("已停止"), ''], dropped: [t("无需处理"), ''] };
  const [text, tone] = map[task.status] ?? [task.status, ''];
  return h('span', { class: `chip ${tone}` }, text);
}

function deliverySummary(replies) {
  if (replies.every((reply) => reply.state === 'sent')) return t("已送达");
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
    toggle.textContent = open ? t("收起") : t("展开全文");
  } }, t("展开全文"));
  return h('div', {}, body, toggle);
}

function ring(percent) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  const circle = (cls, dash) => {
    const c = document.createElementNS(ns, 'circle');
    Object.entries({ cx: 60, cy: 60, r: 50, fill: 'none', class: cls, 'stroke-width': 10, 'stroke-linecap': 'round', transform: 'rotate(-90 60 60)', 'stroke-dasharray': dash }).forEach(([k, v]) => c.setAttribute(k, v));
    return c;
  };
  const length = 2 * Math.PI * 50;
  svg.append(circle('gauge-track', `${length} 0`), circle('gauge-arc', `${(length * percent) / 100} ${length}`));
  const text = (content, y, cls) => {
    const t = document.createElementNS(ns, 'text');
    Object.entries({ x: 60, y, 'text-anchor': 'middle', class: cls }).forEach(([k, v]) => t.setAttribute(k, v));
    t.textContent = content;
    return t;
  };
  svg.append(text(`${percent}%`, 64, 'gauge-num'), text(t("预计剩余"), 84, 'gauge-cap'));
  return svg;
}

// ---------------------------------------------------------------- Tasks

const BOARD = localized(() => ([
  ['running', t("进行中"), ['running', 'queued'], 'info'],
  ['waiting', t("等待回复"), ['waiting'], 'warn'],
  ['done', t("已完成"), ['done'], 'ok'],
  ['other', t("其他已结束"), ['blocked', 'failed', 'dropped', 'stopped'], 'bad'],
]));

async function renderTasks(seq) {
  const data = await api().tasks();
  if (seq !== state.seq) return;
  if (!data.enabled && !data.tasks.length) {
    show(pageHead(t("后台任务"), [instanceName()]), h('div', { class: 'note-box' }, t("这个实例没有启用 Workers，Router 自己处理所有消息，没有后台任务。")));
    return;
  }
  const columns = BOARD.map(([key, label, statuses, tone]) => {
    const tasks = data.tasks.filter((task) => statuses.includes(task.status) || (key === 'running' && !TASK_STATUS[task.status]));
    if (key === 'other' && !tasks.length) return null;
    return h('section', { class: `column ${tone}`, 'aria-label': label },
      h('div', { class: 'column-head' }, h('span', { class: 'dot' }), label, h('span', { class: `count num ${tasks.length ? '' : 'zero'}`.trim() }, tasks.length)),
      columnCards(tasks, statuses.includes('done') || key === 'other' ? 8 : Infinity));
  }).filter(Boolean);
  const board = h('div', { class: 'board', style: `--cols:${columns.length}` }, columns);
  show(pageHead(t("后台任务"), [instanceName(), t("{0} 项近期任务", data.tasks.length)], h('button', { class: 'btn', onclick: () => render() }, t("↻ 刷新"))), board);
}

function columnCards(tasks, limit) {
  if (!tasks.length) return h('div', { class: 'empty' }, t("暂无"));
  const shown = tasks.slice(0, limit).map(taskCard);
  if (tasks.length <= limit) return shown;
  const more = h('button', { class: 'btn small', style: 'width:100%;justify-content:center', onclick: () => {
    more.replaceWith(...tasks.slice(limit).map(taskCard));
  } }, t("再显示 {0} 项", tasks.length - limit));
  return [...shown, more];
}

function taskCard(task) {
  const [statusText, statusTone] = TASK_STATUS[task.status] ?? [task.status, ''];
  return h('button', { class: 'card', 'data-task': task.id, onclick: (event) => openTask(task.id, event.currentTarget) },
    h('div', { class: 'card-top' }, h('span', { class: 'num' }, task.id), h('span', { class: 'num' }, time(task.updatedAt))),
    h('div', { class: 'card-title' }, task.title),
    h('div', { class: 'card-tags' },
      ['blocked', 'failed', 'dropped', 'stopped'].includes(task.status) ? h('span', { class: `chip ${statusTone}` }, statusText) : null,
      runtimeChip(task.runtime),
      task.model ? h('span', { class: 'chip num' }, task.model) : null,
      task.effort ? h('span', { class: 'chip num' }, task.effort) : null,
      task.requester ? h('span', { class: 'chip' }, task.requester) : null));
}

function openDrawer(title, body, returnFocus, size = '') {
  state.drawerReturn = returnFocus ?? null;
  drawer.className = `drawer ${size}`;
  for (const card of main.querySelectorAll('.card.selected')) card.classList.remove('selected');
  returnFocus?.classList?.add('selected');
  drawer.replaceChildren(
    h('div', { class: 'drawer-head' }, h('span', { id: 'drawer-title' }, title),
      h('button', { class: 'icon-btn', 'aria-label': t("关闭"), onclick: closeDrawer }, '✕')),
    body);
  document.querySelector('.app').inert = true;
  drawer.hidden = false;
  backdrop.hidden = false;
  drawer.querySelector('.icon-btn').focus();
}

function closeDrawer() {
  if (drawer.hidden) return;
  document.querySelector('.app').inert = false;
  drawer.hidden = true;
  backdrop.hidden = true;
  drawer.replaceChildren();
  const target = state.drawerReturn;
  state.drawerReturn = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

async function openTask(taskId, card) {
  const body = h('div', {}, h('div', { class: 'section' }, h('div', { class: 'skeleton' })));
  openDrawer(t("任务详情"), body, card, 'wide');
  const instance = state.instance;
  let task;
  try {
    task = await api().task(taskId);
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
    h('button', { class: 'tab active', role: 'tab', 'aria-selected': 'true', 'data-key': 'overview', onclick: () => select('overview') }, t("概览")),
    h('button', { class: 'tab', role: 'tab', 'aria-selected': 'false', 'data-key': 'session', onclick: () => select('session') }, t("Session 对话")));
  body.replaceChildren(
    h('div', { class: 'drawer-title' }, h('h3', {}, task.title),
      h('div', { class: 'drawer-meta' }, h('span', { class: `chip ${tone}` }, statusText), h('span', { class: 'muted num' }, task.id),
        task.runtime ? runtimeChip(task.runtime) : null,
        task.model ? h('span', { class: 'chip num', title: t("模型") }, task.model) : null,
        task.effort ? h('span', { class: 'chip num', title: t("推理档位") }, task.effort) : null)),
    tabs, content);
}

// Input lines start with the daemon's [ … ] metadata; the console shows what was written.
function stripMeta(text) {
  return String(text ?? '').split('\n').map((line) => line.replace(/^\[[^\]]*\]\s*/, '')).join('\n').trim();
}

// A task reopened for a new round shows that round's request first; earlier
// ones fold below it.
function requestSection(task) {
  const asked = (task.inputs ?? []).filter((input) => input.role !== 'context');
  const last = task.rounds.at(-1);
  const current = last && task.rounds.length > 1 ? asked.filter((input) => input.at >= last.openedAt - 5_000) : [];
  const shown = current.length ? current : asked.slice(0, 1);
  const label = task.rounds.length > 1 ? t("第 {0} 轮的请求", task.rounds.length) : t("任务请求");
  const line = (input) => h('div', { class: 'request-line' }, h('span', { class: 'when num' }, time(input.at)), h('p', {}, stripMeta(input.text)));
  return h('div', { class: 'section' }, h('h4', {}, label),
    shown.length ? shown.map(line) : h('p', {}, stripMeta(task.request) || task.title),
    task.requester ? h('div', { class: 'muted meta-note' }, t("来自 {0}", last?.requester ?? task.requester)) : null,
    asked.length > shown.length ? h('details', { class: 'exec all-requests' },
      h('summary', {}, h('span', { class: 'muted' }, t("全部请求（{0} 条）", asked.length))), h('div', {}, asked.map(line))) : null);
}

const TIMELINE_TEXT = localized(() => ({
  'task.created': t("创建任务"),
  'task.turn_started': t("Worker 开始执行"),
  'task.turn_completed': t("Worker 完成一轮"),
  'task.reported': t("Worker 提交结果"),
  'task.reopened': t("任务重新打开"),
  'task.ended': t("任务结束"),
  'task.runtime_switched': t("切换 Worker Runtime"),
  'task.delivered': t("结果已送达"),
  'task.unrelayed': t("Router 未转发结果"),
}));

function taskOverview(task) {
  const result = task.finalReport?.draft || task.draft || task.summary;
  return h('div', {},
    requestSection(task),
    h('a', { class: 'btn small', href: reviewHref('task', task.id, task.rounds.at(-1)?.round) }, t("查看 Router 决策证据")),
    task.question && task.status === 'waiting' ? h('div', { class: 'section' }, h('h4', {}, t("等待回复")), h('p', {}, task.question)) : null,
    h('div', { class: 'section' }, h('h4', {}, t("执行时间线")),
      task.timeline.length ? h('ul', { class: 'timeline' }, task.timeline.map((step) => h('li', {},
        h('span', {}, TIMELINE_TEXT[step.kind] ?? step.kind, step.detail ? h('span', { class: 'muted' }, ` · ${step.detail}`) : null), h('span', { class: 'when num' }, time(step.at)))))
        : h('div', { class: 'muted' }, t("暂无记录的事件"))),
    result ? h('div', { class: 'section' }, h('h4', {}, task.status === 'running' ? t("最新进展") : t("结果")), h('p', {}, result)) : null,
    task.artifacts.length ? h('div', { class: 'section' }, h('h4', {}, t("产物")),
      task.artifacts.map((item) => h('div', { class: 'prose', style: 'margin:3px 0' },
        /^https:\/\//.test(item) ? h('a', { href: item, target: '_blank', rel: 'noreferrer noopener', style: 'text-decoration:underline' }, item) : item))) : null);
}

async function loadSession(task, pane) {
  pane.dataset.loaded = '1';
  pane.replaceChildren(h('div', { class: 'section' }, h('div', { class: 'skeleton' })));
  let data;
  try {
    data = await api().taskSession(task.id);
  } catch (error) {
    pane.replaceChildren(h('div', { class: 'section' }, h('div', { class: 'banner bad' }, errorText(error))));
    return;
  }
  const head = h('h4', { class: 'drawer-meta' }, 'Worker Session', runtimeChip(data.runtime));
  const notice = { none: t("这个任务还没有 Worker 会话。"), missing: t("会话记录已被清理或不在本机。"), unsupported: t("暂不支持读取 {0} 的会话记录，或记录为空。", runtimeLabel(data.runtime)) }[data.state];
  if (notice) {
    pane.replaceChildren(h('div', { class: 'section' }, head, h('div', { class: 'note-box' }, notice)));
    return;
  }
  const role = { input: t("任务输入"), worker: 'Worker', tool: t("工具调用") };
  pane.replaceChildren(h('div', { class: 'section' }, head,
    h('div', { class: 'muted meta-note' }, t("最近的会话片段")),
    timelineSnapshot(h('div', { class: 'worker-session-timeline' },
      data.entries.map((entry) => h('div', { class: `msg ${entry.role === 'tool' ? 'tool' : ''}` },
      h('div', { class: 'msg-head' }, role[entry.role] ?? entry.role),
      h('div', { class: 'msg-body' }, entry.role === 'input' ? stripMeta(entry.text) : entry.text)))))));
}

// ---------------------------------------------------------------- Instance settings

const OV_CONNECTION = localized(() => ({
  ok: [t("检查通过"), 'ok', t("服务可达，身份校验通过")], unauthorized: [t("未授权"), 'bad', t("服务可达，但身份校验没有通过")],
  unreachable: [t("连接失败"), 'bad', t("无法连接 OpenViking 服务")], error: [t("连接异常"), 'warn', t("服务可达，但状态检查失败")],
  not_configured: [t("未配置"), '', t("这个实例没有可用的 OpenViking 配置")],
}));

const ROUTER_SETTING_ERRORS = localized(() => ({
  api_key_required: t("配置管理台 API Key 后才能修改。"),
  router_settings_changed: t("设置已在别处变更。请关闭抽屉后按最新值重试。"),
  router_unavailable: t("当前实例尚未提供 Router 控制。请确认实例已启动并已升级。"),
  router_result_unknown: t("暂未收到应用结果。请关闭抽屉后核对当前设置再重试。"),
  router_config_not_saved: t("没有保存调度模式。请检查实例配置或稍后重试。"),
  runtime_unavailable: t("这个 Runtime 当前无法启动。"),
  control_unavailable: t("当前管理台无法启动实例重启任务。"),
  busy: t("有实例操作正在运行，请稍后重试。"),
}));

// Short lists use the setup wizard's radio cards. Longer catalogues share the
// console picker's trigger and menu styling and keep the selection in the form.
function routerChoiceField(label, options, initial, onChange) {
  const dropdown = options.length > 4;
  const field = h('fieldset', { class: 'router-choice-field' }, h('legend', {}, label));
  if (!options.length) {
    field.append(h('p', { class: 'muted' }, t("当前 Runtime 未提供可选模型。")));
    return field;
  }
  const group = h('div', { class: dropdown ? 'instance-menu router-choice-menu' : 'setup-options',
    role: dropdown ? 'listbox' : 'radiogroup', 'aria-label': label, id: 'router-choice-group', hidden: dropdown });
  const selected = options.find(([id]) => id === initial);
  const caption = h('span', { class: 'instance-name' }, selected?.[1] || initial || t("请选择"));
  const trigger = h('button', { class: 'instance-trigger', type: 'button', 'aria-expanded': 'false',
    'aria-haspopup': 'listbox', 'aria-label': label, 'aria-controls': group.id, onclick: () => setOpen(group.hidden) }, caption, chevronIcon());
  let cursor = Math.max(0, options.indexOf(selected));
  const selection = dropdown ? 'aria-selected' : 'aria-checked';
  const buttons = options.map(([id, name, hint], index) => h('button', {
    type: 'button', class: dropdown ? 'instance-option' : 'setup-option', role: dropdown ? 'option' : 'radio', [selection]: String(id === initial),
    tabindex: index === cursor ? '0' : '-1', onclick: () => choose(index),
  }, dropdown ? null : h('span', { class: 'setup-mark' }),
    h('span', { class: 'setup-option-text' }, h('b', {}, name), hint && h('small', {}, hint)),
    dropdown ? checkMark() : null));
  group.append(...buttons);
  function focusOption(index) {
    buttons[cursor].tabIndex = -1;
    cursor = index;
    buttons[index].tabIndex = 0;
    buttons[index].focus();
  }
  function setOpen(open) {
    group.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) focusOption(Math.max(0, buttons.findIndex((b) => b.getAttribute(selection) === 'true')));
  }
  function choose(index) {
    focusOption(index);
    buttons.forEach((button, i) => button.setAttribute(selection, String(i === index)));
    caption.textContent = options[index][1];
    onChange(options[index][0]);
    if (dropdown) { setOpen(false); trigger.focus(); }
  }
  group.addEventListener('keydown', (event) => {
    if (dropdown && event.key === 'Escape') {
      event.stopPropagation();
      setOpen(false);
      trigger.focus();
      return;
    }
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (cursor + step + buttons.length) % buttons.length;
    if (dropdown) focusOption(next); else choose(next);
  });
  if (dropdown) {
    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
    });
    field.addEventListener('focusout', (event) => {
      if (!field.contains(event.relatedTarget)) setOpen(false);
    });
    field.append(trigger);
  }
  field.append(group);
  return field;
}

function routerSettingsPanel(data, initialRouter, client, onChange) {
  const fallback = { writable: false, restartAvailable: false, configuredScheduler: data.scheduler, live: null };
  let current = fallback;
  const actions = {};
  const values = {};
  const status = h('div', { class: 'panel-foot', role: 'status' }, t("正在检查 Router 控制…"));
  const row = (key, label, button) => {
    values[key] = h('span', { class: 'router-setting-value' });
    actions[key] = h('button', { class: 'btn small', type: 'button', 'aria-label': button,
      'aria-haspopup': 'dialog', disabled: true, hidden: true, onclick: () => edit(key, button) }, t("修改"));
    return kvRow(label, [values[key], actions[key]]);
  };
  const panel = h('section', { class: 'panel router-settings-panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, t("Router 设置"))),
    h('div', { class: 'router-settings' },
      row('runtime', 'Runtime', t("修改 Router Runtime")), row('model', t("模型"), t("修改 Router 模型")),
      row('effort', t("推理档位"), t("修改 Router 推理档位")), row('scheduler', t("调度模式"), t("切换 Router 调度模式"))),
    status);
  const schedulerLabel = (mode) => SCHEDULER_TEXT[mode]?.[0] ?? mode;

  function draw() {
    const { live, writable, restartAvailable, configuredScheduler } = current;
    const shown = live ?? initialRouter;
    values.runtime.replaceChildren(runtimeInline(shown.runtime));
    values.model.replaceChildren(modelInline(shown, t("Runtime 默认")));
    values.effort.replaceChildren(effortInline(shown, t("默认")));
    values.scheduler.replaceChildren(h('span', { class: 'chip info' }, schedulerLabel(live?.scheduler ?? configuredScheduler)));
    if (live && live.scheduler !== configuredScheduler) {
      values.scheduler.append(' ', h('span', { class: 'chip warn' }, t("待生效：{0}", schedulerLabel(configuredScheduler))));
    }
    const available = {
      runtime: Boolean(live?.runtimes.length),
      model: Boolean(live?.models.length),
      effort: Boolean(live?.efforts.length),
      scheduler: restartAvailable,
    };
    for (const [key, button] of Object.entries(actions)) {
      button.hidden = button.disabled = !writable || !available[key];
    }
    onChange(shown, live?.scheduler ?? configuredScheduler);
  }

  async function refresh() {
    try {
      current = await client.routerControls();
      draw();
      status.textContent = !current.writable ? t("配置管理台 API Key 后可修改 Router 设置。")
        : !current.live ? t("暂时无法读取运行中的 Router。请确认实例已启动并已升级。")
          : t("模型和推理档位从下一轮生效。切换 Runtime 或调度模式会影响当前会话。");
    } catch (error) {
      status.textContent = errorText(error);
    }
  }

  function edit(key, title) {
    const live = current.live;
    let options, initial, hint, label;
    if (key === 'runtime') {
      label = t("目标 Runtime");
      options = live.runtimes.map((id) => [id, runtimeLabel(id)]);
      initial = live.runtime;
      hint = t("切换会开启该 Runtime 的会话，并尝试从 OpenViking 接续历史。正在处理的消息会按现有切换规则接续。");
    } else if (key === 'model') {
      label = t("目标模型");
      options = live.models.map((id) => [
        id,
        id,
        !live.model && id === live.resolvedModel ? t("当前默认")
          : live.model && live.resolvedModel && live.resolvedModel !== live.model && id === live.resolvedModel ? t("当前实际模型") : '',
      ]);
      initial = live.model || '';
      hint = t("适用于 {0}。新模型从下一轮生效，保留会话上下文。", runtimeLabel(live.runtime));
    } else if (key === 'effort') {
      label = t("目标推理档位");
      options = live.efforts.map((value) => [value, value, !live.effort && value === live.defaultEffort ? t("当前默认") : '']);
      initial = live.effort || '';
      hint = t("档位选项来自当前模型。保存后从下一轮生效。");
    } else {
      label = t("目标调度模式");
      options = Object.entries(SCHEDULER_TEXT).map(([id, [name, description]]) => [id, name, description]);
      initial = current.configuredScheduler;
      hint = t("切换模式会重启当前实例。离开 Workers 后，后台任务会暂停调度。");
    }
    const expected = current.configuredScheduler;
    const feedback = h('p', { class: 'router-change-feedback', role: 'status' });
    let value = options.some(([id]) => id === initial) ? initial : '';
    const choice = routerChoiceField(label, options, initial, (id) => { value = id; describe(); });
    const submit = h('button', { class: 'btn primary', type: 'submit' }, key === 'scheduler' ? t("保存并重启") : t("应用"));
    const form = h('form', { class: 'section router-change', onsubmit: apply },
      choice, h('p', { class: 'muted router-change-hint' }, hint),
      h('div', { class: 'router-change-actions' }, submit, h('button', { class: 'btn', type: 'button', onclick: closeDrawer }, t("关闭"))), feedback);
    const pendingRestart = live && live.scheduler !== initial;
    const canRetryRestart = key === 'scheduler' && pendingRestart;
    function describe() {
      submit.disabled = !value || (value === initial && !canRetryRestart);
    }
    describe();
    openDrawer(title, form, actions[key], 'medium');

    async function apply(event) {
      event.preventDefault();
      if (submit.disabled || !value) return;
      submit.disabled = choice.disabled = true;
      feedback.className = 'router-change-feedback';
      feedback.textContent = key === 'scheduler' ? t("正在保存配置并启动重启…") : t("正在应用…");
      try {
        if (key === 'scheduler') {
          const { job } = await client.updateScheduler({ scheduler: value, expected });
          current = { ...current, configuredScheduler: value };
          draw();
          feedback.textContent = t("配置已保存，正在重启实例…");
          await followRestart(job.id, form, feedback);
        } else {
          const live = current.live;
          const result = await client.updateRouter({ command: key, value, generation: live.generation, revision: live.revision });
          current = { ...current, live: result.settings };
          draw();
          feedback.classList.add(result.ok ? 'ok' : 'bad');
          feedback.textContent = routerFeedback(key, value, result);
          // A failed switch moves the revision too, so only `stale` means
          // someone else changed the settings: that one keeps the form closed
          // (the drawer was drawn from the old values). Any other failure keeps
          // its own reason, and a retry goes out on the settings just returned.
          if (!result.ok && result.code !== 'stale') {
            choice.disabled = false;
            describe();
          }
        }
      } catch (error) {
        feedback.classList.add('bad');
        feedback.textContent = ROUTER_SETTING_ERRORS[error.code] ?? errorText(error);
        if (form.isConnected) void refresh();
      }
    }
  }

  async function followRestart(id, form, feedback) {
    for (let step = 0; step < 120 && form.isConnected; step++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!form.isConnected) return;
      let data;
      try { data = await client.service.read(); } catch { continue; }
      if (data.job?.id !== id || data.job.status === 'running') continue;
      const succeeded = data.job.status === 'succeeded';
      feedback.classList.add(succeeded ? 'ok' : 'bad');
      feedback.textContent = succeeded ? t("实例已重启。") : t("配置已保存，但实例重启失败。请在概览查看任务结果和实例日志。");
      if (succeeded && form.isConnected) void refresh();
      return;
    }
    if (form.isConnected) feedback.textContent = t("配置已保存。请到概览查看重启进度。");
  }

  draw();
  void refresh();
  return panel;
}

async function renderSettings(seq) {
  // The page reads three views; one failing leaves its card saying so.
  const client = api();
  const [settings, status, ov] = await Promise.allSettled([
    client.runtime(), client.status(), client.openviking()]);
  if (seq !== state.seq) return;
  if (settings.status === 'rejected') {
    show(pageHead(t("实例设置"), []),
      h('div', { class: 'banner bad' }, errorText(settings.reason)));
    return;
  }
  const data = settings.value;
  const statusData = status.status === 'fulfilled' ? status.value : null;
  const initialRouter = statusData?.router ?? data.router;
  const workerBase = statusData?.worker ?? data.worker;
  const basics = data.basics;
  const unread = h('span', { class: 'muted' }, t("暂无数据"));
  const primary = statusData ? statusData.connectors.find((item) => item.primary) : null;
  const conn = ov.status === 'fulfilled' ? OV_CONNECTION[ov.value.state] ?? [t("未知"), '', ''] : null;
  const soul = { openviking: t("Soul 存于 OpenViking"), file: t("Soul 存于本地文件"), default: t("默认 Soul") }[basics.soul.kind];
  const card = (title, link, ...rows) => h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, title), link), rows);
  const runtimeList = h('div', { class: 'runtime-check' });
  const workerBody = h('div');
  const workerPanel = h('section', { class: 'panel worker-settings-panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, t("Worker 默认")), h('a', { class: 'link', href: '#/tasks' }, t("查看任务 ›"))),
    workerBody);
  function resolveWorker(routerState) {
    if (!workerBase) return null;
    const runtime = workerBase.followsRouter ? routerState.runtime : workerBase.runtime;
    const sameAsBase = runtime === workerBase.runtime;
    const sameAsRouter = Boolean(runtime && routerState.runtime === runtime);
    const saved = data.runtimes.find((item) => item.id === runtime);
    const ownModel = saved?.workerModel || (sameAsBase && workerBase.modelSource === 'set' ? workerBase.model : null);
    const ownEffort = saved?.workerEffort || (sameAsBase && workerBase.effortSource === 'set' ? workerBase.effort : null);
    const routerModel = sameAsRouter && routerState.model && routerState.model !== runtime ? routerState.model : null;
    const routerEffort = sameAsRouter ? (routerState.effort || null) : null;
    const model = ownModel || routerModel || null;
    const effort = ownEffort || routerEffort || null;
    const modelSource = ownModel ? 'set' : routerModel ? 'router' : 'default';
    const effortSource = ownEffort ? 'set' : routerEffort ? 'router' : 'default';
    const sameModel = sameAsRouter && (modelSource !== 'set' || model === routerState.model || model === routerState.resolvedModel);
    return {
      ...workerBase,
      runtime,
      model,
      resolvedModel: sameAsRouter && modelSource !== 'set' ? (routerState.resolvedModel || null) : null,
      modelSource,
      effort,
      defaultEffort: sameModel && effortSource !== 'set' ? (routerState.defaultEffort || null) : null,
      effortSource,
    };
  }
  function syncRelated(routerState, mode) {
    const runtimeId = routerState.runtime;
    runtimeList.replaceChildren(...data.runtimes.map((runtime) => h('div', { class: 'item' },
      logo(runtime.id, 'xs'), h('b', {}, runtimeLabel(runtime.id)),
      runtime.id === runtimeId ? h('span', { class: 'chip ok' }, t("当前 Router"))
        : h('span', { class: `chip ${runtime.available ? 'info' : ''}` }, runtime.available ? t("可启动") : t("不可启动")))));
    if (mode !== 'workers') {
      workerBody.className = 'panel-body muted';
      workerBody.replaceChildren(t("当前调度模式未启用 Workers。"));
      return;
    }
    const worker = resolveWorker(routerState);
    if (!worker) {
      workerBody.className = 'panel-body muted';
      workerBody.replaceChildren(t("请刷新查看 Worker 配置。"));
      return;
    }
    workerBody.className = 'worker-settings';
    workerBody.replaceChildren(
      kvRow('Runtime', runtimeInline(worker.runtime, worker.followsRouter ? h('span', { class: 'chip' }, t("跟随 Router")) : null)),
      kvRow(t("模型"), modelInline(worker, t("CLI 默认"))),
      kvRow(t("推理档位"), effortInline(worker, t("CLI 默认"))));
  }
  show(
    pageHead(t("实例设置"), [basics.displayName, h('span', { class: 'num' }, basics.id)]),
    routerSettingsPanel(data, initialRouter, client, syncRelated),
    workerPanel,
    h('div', { class: 'settings-grid' },
      card(t("基本信息"), null,
        kvRow(t("显示名称"), basics.displayName),
        kvRow(t("角色"), h('span', { title: basics.soul.uri ?? '' }, soul)),
        kvRow(t("工作区"), basics.defaultWorkspace ? t("实例默认工作区") : h('span', { class: 'mono' }, basics.workspace ?? '—'))),
      card('OpenViking', h('a', { class: 'link', href: '#/openviking' }, t("查看记忆 ›")),
        kvRow(t("连接来源"), basics.ov === 'local' ? h('span', { class: 'chip' }, t("本机 OpenViking")) : basics.ov === 'remote' ? h('span', { class: 'chip info' }, t("远程 OpenViking")) : unread),
        kvRow(t("连接状态"), conn ? h('span', { class: `chip ${conn[1]}`, title: conn[2] }, conn[0]) : unread)),
      card(t("消息渠道"), h('a', { class: 'link', href: '#/channels' }, t("查看渠道 ›")),
        kvRow(t("主渠道"), h('span', { class: 'inline-brand' }, channelLogo(data.channel, 'xs'), CHANNEL_LABELS[data.channel] ?? data.channel)),
        kvRow(t("连接状态"), primary ? connectorChip(primary) : unread),
        data.connectors.length > 1 ? kvRow(t("其他渠道"), data.connectors.filter((id) => id !== data.channel).map((id) => CHANNEL_LABELS[id] ?? id).join(t('、'))) : null)),
    h('section', { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', {}, t("本机 Runtime 检测"))),
      runtimeList,
      h('div', { class: 'panel-foot' }, t("“可启动”只说明本机找得到程序或配置，不代表已登录。"))));
}

// ---------------------------------------------------------------- Channels
// Three levels: every channel as a card, one channel's chats, one chat's messages.

async function renderChannels(seq) {
  const [source, chat] = state.path;
  if (chat) return renderChat(seq, source, chat);
  if (source) return renderChannel(seq, source);
  return renderChannelList(seq);
}

const CONNECTOR_STATE = localized(() => ({ connected: [t("已连接"), 'ok'], offline: [t("实例未运行"), 'bad'], unknown: [t("未知"), ''], stopped: [t("未连接"), 'warn'], reconnecting: [t("重连中"), 'warn'] }));
function stateChip(item) {
  const [text, tone] = CONNECTOR_STATE[item?.state] ?? [t("未连接（{0}）", item?.state ?? t("未知")), 'warn'];
  return h('span', { class: `chip ${tone}` }, text);
}

function chatsBySource(chats, source) {
  return chats.filter((chat) => (chat.source ?? 'lark') === source);
}

async function renderChannelList(seq) {
  const [channels, chats] = await Promise.allSettled([api().channels(), api().chats()]);
  if (seq !== state.seq) return;
  if (channels.status === 'rejected') throw channels.reason;
  const data = channels.value;
  const sources = chats.status === 'fulfilled' ? chats.value.sources ?? {} : null;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const stat = (label, value) => h('div', { class: 'ch-stat' }, h('span', { class: 'num' }, value ?? '—'), h('small', {}, label));
  const heads = new Map();
  show(
    pageHead(t("消息渠道"), [instanceName(), t("{0} 个渠道", data.connectors.length), t("{0} 个已连接", connected)],
      h('button', { class: 'btn', onclick: (event) => openAddChannel(event.currentTarget) }, t("＋ 添加渠道"))),
    data.reachable && !data.failure ? null : h('div', { class: 'banner bad' }, t("实例的 /health 读不到，下面的连接状态无法确认。")),
    chats.status === 'rejected' ? h('div', { class: 'banner warn' }, t("会话统计读取失败：{0}", errorText(chats.reason))) : null,
    h('div', { class: 'channel-grid' }, data.connectors.map((item) => {
      const stats = sources?.[item.id];
      const head = h('div', { class: 'channel-card-head' });
      heads.set(item.id, head);
      return h('a', { class: `channel-card ${item.primary ? 'primary' : ''}`, href: `#/channels/${encodeURIComponent(item.id)}` },
        head,
        item.retryAt ? h('div', { class: 'muted small-line' }, t("下次重试 {0}", time(item.retryAt))) : null,
        h('div', { class: 'ch-stats' },
          stat(t("群聊"), sources ? stats?.groups ?? 0 : null), stat(t("私聊"), sources ? stats?.direct ?? 0 : null),
          stats?.documents ? stat(t("文档评论"), stats.documents) : null,
          stat(t("近 7 天消息"), sources ? stats?.week ?? 0 : null)),
        h('div', { class: 'channel-card-foot' },
          h('span', { class: 'muted' }, stats?.lastAt ? t("最近活跃 {0}", time(stats.lastAt)) : t("还没有消息记录")),
          h('span', { class: 'link' }, t("查看会话 ›"))));
    })),
    h('div', { class: 'muted foot-note' }, t("会话和消息数来自实例本地记录，只含机器人收到和发出的消息。")));
  const drawHeads = (lark) => {
    for (const item of data.connectors) {
      heads.get(item.id).replaceChildren(...channelCardHead(item, data.displayName, channelType(item.id) === 'lark' ? lark : null));
    }
  };
  drawHeads(null);
  if (!data.connectors.some((item) => item.id === 'lark')) return;
  let lark = null;
  try { lark = await api().lark(); } catch { return; }
  if (seq !== state.seq) return;
  drawHeads(lark);
}

// Which bot a channel card stands for: its avatar and name on the platform where
// the platform tells us (Lark), the instance's name elsewhere, with the channel as
// a badge and the account the Connector reported at check.
function channelCardHead(item, displayName, lark) {
  const bot = lark?.bot ?? null;
  const name = bot?.name || displayName || channelLabel(item.id);
  // Only Lark tells us the bot's own name; elsewhere this is the instance's.
  const named = bot?.name ? '' : t("平台未提供机器人名称，这里显示实例名");
  const initial = name.slice(0, 1);
  const avatar = bot?.avatar ? avatarImg(null, h('span', {}, initial)) : h('span', {}, initial);
  const role = item.primary ? t("主渠道") : t("附加渠道");
  return [
    h('span', { class: 'bot-avatar' }, avatar, h('span', { class: 'bot-badge', title: channelLabel(item.id) }, channelLogo(item.id, 'xs'))),
    h('div', { class: 'grow' },
      h('b', { title: named || name }, name),
      h('div', { class: 'muted', title: item.primary ? t("owner 私聊走这里") : '' }, `${channelLabel(item.id)} · ${role}`),
      item.account && !bot?.name ? h('div', { class: 'muted mono-line', title: item.account }, item.account) : null),
    stateChip(item),
  ];
}

const CHAT_TYPES = localized(() => ({ group: t("群聊"), p2p: t("私聊"), doc_comment: t("文档评论") }));
const CHAT_FILTERS = localized(() => ([['all', t("全部")], ['group', t("群聊")], ['p2p', t("私聊")], ['doc_comment', t("文档评论")]]));

function chatName(chat) {
  if (chat.name) return chat.name;
  if (chat.type === 'p2p') return chat.peer ? t("与 {0} 的私聊", chat.peer) : t("私聊");
  if (chat.type === 'doc_comment') return t("文档 {0}…", String(chat.id).split(':').pop().slice(0, 10));
  return t("未命名群聊");
}

function chatAvatar(chat, larkChat) {
  const letter = chat.type === 'doc_comment' ? t("文") : (chat.peer || chat.name || chatName(chat)).slice(0, 1);
  return h('span', { class: `chat-avatar ${chat.type ?? ''}` }, larkChat?.avatar
    ? avatarImg(chat.id, letter) : letter);
}

async function renderChannel(seq, source) {
  const [channels, chats] = await Promise.allSettled([api().channels(), api().chats()]);
  if (seq !== state.seq) return;
  if (channels.status === 'rejected') throw channels.reason;
  const connector = channels.value.connectors.find((item) => item.id === source);
  const label = CHANNEL_LABELS[source] ?? source;
  if (!connector) {
    show(pageHead(label, [instanceName()], h('a', { class: 'btn', href: '#/channels' }, t("‹ 全部渠道"))),
      h('div', { class: 'note-box' }, t("这个实例没有配置这个渠道。")));
    return;
  }
  const local = chats.status === 'fulfilled' ? chatsBySource(chats.value.chats, source) : [];
  let lark = null;
  let filter = 'all';
  let query = '';
  const profile = h('div', {});
  const tabs = h('div', { class: 'tabs flush', role: 'tablist' });
  const list = h('div', { class: 'chat-list' });
  const foot = h('div', { class: 'panel-foot' });
  const search = h('input', { type: 'search', placeholder: t("搜索会话名称"), 'aria-label': t("搜索会话名称"), oninput: () => { query = search.value.trim().toLowerCase(); draw(); } });

  // Local chats first; groups the bot is in but never heard from come after.
  const merged = () => {
    const rows = local.map((chat) => ({ ...chat }));
    const larkChats = new Map((lark?.chats?.state === 'ok' ? lark.chats.items : []).map((chat) => [chat.id, chat]));
    for (const row of rows) {
      const joined = larkChats.get(row.id);
      if (joined) row.name = joined.name ?? row.name;
    }
    const seen = new Set(rows.map((row) => row.id));
    for (const chat of larkChats.values()) {
      if (!seen.has(chat.id)) rows.push({ id: chat.id, type: 'group', name: chat.name, received: 0, sent: 0, lastAt: null, preview: '', joinedOnly: true });
    }
    return { rows, larkChats };
  };

  function draw() {
    const { rows, larkChats } = merged();
    const count = (key) => (key === 'all' ? rows.length : rows.filter((row) => row.type === key).length);
    tabs.replaceChildren(...CHAT_FILTERS.filter(([key]) => key === 'all' || count(key)).map(([key, text]) => h('button', {
      class: `tab ${filter === key ? 'active' : ''}`, role: 'tab', 'aria-selected': String(filter === key),
      onclick: () => { filter = key; draw(); } }, text, h('span', { class: 'tab-count num' }, count(key)))));
    const shown = rows.filter((row) => (filter === 'all' || row.type === filter) && (!query || chatName(row).toLowerCase().includes(query)));
    list.replaceChildren(...(shown.length ? shown.map((chat) => h('a', { class: 'chat-row', href: `#/channels/${encodeURIComponent(source)}/${encodeURIComponent(chat.id)}` },
      chatAvatar(chat, larkChats.get(chat.id)),
      h('div', { class: 'chat-main' },
        h('div', { class: 'chat-line' }, h('b', {}, chatName(chat)), h('span', { class: 'chip' }, CHAT_TYPES[chat.type] ?? t("会话")),
          chat.joinedOnly ? null : larkChats.size && chat.type === 'group' && !larkChats.has(chat.id) && lark?.chats?.hasMore === false
            ? h('span', { class: 'chip', title: t("机器人当前的群列表里没有这个群") }, t("已不在群")) : null),
        h('div', { class: 'chat-preview' }, chat.joinedOnly ? t("已加入，还没有收到消息")
          : [chat.previewFromBot ? `${lark?.bot?.name ?? channels.value.displayName}：` : '', chat.preview || t("（无文本）")].join(''))),
      h('div', { class: 'chat-meta' }, h('span', { class: 'num' }, chat.lastAt ? time(chat.lastAt) : ''),
        h('span', { class: 'muted num' }, chat.joinedOnly ? '' : t("{0} 条", chat.received + chat.sent)))))
      : [h('div', { class: 'empty' }, query ? t("没有匹配的会话。") : t("这个渠道还没有会话记录。"))]));
    foot.textContent = source === 'lark'
      ? (lark?.chats?.state === 'ok' ? t("群名和“已加入”来自飞书（机器人身份，{0} 查询）；消息数来自本地记录。", clock(lark.checkedAt)) : t("消息数来自本地记录，只含机器人收到和发出的消息。"))
      : t("消息数来自本地记录，只含机器人收到和发出的消息。");
  }

  function drawProfile() {
    const bot = lark?.bot;
    const name = bot?.name ?? channels.value.displayName;
    const initial = (name || 'S').slice(0, 1);
    const larkProblem = lark && !lark.error && lark.chats?.state && lark.chats.state !== 'ok' ? LARK_READ[lark.chats.state] ?? LARK_READ.failed : lark?.error ? errorText(lark.error) : null;
    profile.replaceChildren(h('section', { class: 'panel profile-strip' },
      h('div', { class: 'profile-avatar' }, source === 'lark' && bot?.avatar ? avatarImg(null, initial) : channelLogo(source, 'md')),
      h('div', { class: 'grow' },
        h('div', { class: 'muted small-line' }, source === 'lark' ? t("飞书机器人") : t("{0} 账号", label)),
        h('div', { class: 'profile-name' }, source === 'lark' ? name : label),
        h('div', { class: 'profile-tags' }, stateChip(connector), connector.primary ? h('span', { class: 'chip info' }, t("主渠道")) : null,
          connector.retryAt ? h('span', { class: 'muted' }, t("下次重试 {0}", time(connector.retryAt))) : null)),
      source === 'lark' ? h('a', { class: 'btn small', href: 'https://open.feishu.cn/app', target: '_blank', rel: 'noreferrer noopener' }, t("在飞书管理名称和图标 ↗")) : null),
    ...(larkProblem ? [h('div', { class: 'banner warn', style: 'margin-top:12px' }, t("飞书群列表：{0}", larkProblem))] : []));
  }

  show(
    pageHead(label, [h('a', { class: 'crumb', href: '#/channels' }, t("消息渠道")), label, instanceName()],
      h('a', { class: 'btn', href: '#/channels' }, t("‹ 全部渠道"))),
    chats.status === 'rejected' ? h('div', { class: 'banner bad' }, t("会话读取失败：{0}", errorText(chats.reason))) : null,
    profile,
    h('section', { class: 'panel panel-gap' },
      h('div', { class: 'log-bar' }, tabs, h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, search)),
      list, foot));
  drawProfile();
  draw();
  if (source !== 'lark') return;
  try { lark = await api().lark(); } catch (error) { lark = { error }; }
  if (seq !== state.seq) return;
  drawProfile();
  draw();
}

const LARK_READ = localized(() => ({
  forbidden: t("机器人没有读取群列表的权限，请在飞书开放平台给应用开通 im:chat:readonly 并发布。"),
  failed: t("查询飞书失败，稍后刷新重试。"),
  unknown: t("这个实例没有配置 lark-cli profile，读不到机器人资料。"),
}));

// The Lark bot's avatar, or a group's. Each is fetched once per page load.
const avatars = new Map();
function avatarImg(chatId, fallback) {
  const key = `${state.instance}/${chatId ?? ''}`;
  if (!avatars.has(key)) avatars.set(key, api().larkAvatar(chatId).then((blob) => URL.createObjectURL(blob)));
  const img = h('img', { alt: '' });
  avatars.get(key).then((src) => { img.src = src; }, () => img.replaceWith(fallback));
  return img;
}

async function renderChat(seq, source, chatId) {
  const instance = api();
  const data = await instance.chat(chatId);
  if (seq !== state.seq) return;
  const messages = [...data.messages];
  const label = CHANNEL_LABELS[source] ?? source;
  const name = chatName(data);
  const thread = h('div', { class: 'thread' });
  let cursor = data.nextBefore;
  let reading = false;
  const more = h('button', { type: 'button', class: 'btn small history-action', onclick: loadOlder }, t("加载更早的记录"));
  const status = h('p', { class: 'muted', role: 'status', hidden: true });
  const scroll = timelineScroll(thread, { loadOlder });
  async function loadOlder() {
    if (!cursor || reading || seq !== state.seq) return;
    reading = true;
    more.disabled = true;
    try {
      const older = await instance.chat(chatId, { before: cursor });
      if (seq !== state.seq) return;
      const previous = scroll.capture();
      messages.unshift(...older.messages);
      cursor = older.nextBefore;
      status.hidden = true;
      drawRows();
      scroll.restore(previous, { prepend: true });
    } catch (error) {
      if (seq === state.seq) { status.hidden = false; status.textContent = errorText(error); }
    } finally {
      reading = false;
      more.disabled = false;
    }
  }
  function drawRows() {
    more.hidden = !cursor;
    thread.replaceChildren(h('div', { class: 'more', hidden: !cursor }, more), status);
    let lastDay = '';
    for (const message of messages) {
      const day = dayLabel(message.at);
      if (day !== lastDay) { thread.append(h('div', { class: 'day-sep' }, h('span', {}, day))); lastDay = day; }
      const row = messageView(message, data.botName, source);
      row.dataset.timelineKey = message.id;
      thread.append(row);
    }
    if (!messages.length) thread.append(h('div', { class: 'empty' }, t("还没有消息记录。")));
  }
  drawRows();
  show(
    pageHead(name, [h('a', { class: 'crumb', href: '#/channels' }, t("消息渠道")),
      h('a', { class: 'crumb', href: `#/channels/${encodeURIComponent(source)}` }, label), CHAT_TYPES[data.type] ?? t("会话")],
    h('div', { class: 'head-actions' },
      h('button', { class: 'btn', onclick: () => render() }, t("↻ 刷新")),
      h('a', { class: 'btn', href: `#/channels/${encodeURIComponent(source)}` }, t("‹ 返回{0}", label)))),
    h('div', { class: 'grid-side chat-layout' },
      h('section', { class: 'panel' }, thread),
      h('aside', {},
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, t("会话信息"))),
          kvRow(t("类型"), CHAT_TYPES[data.type] ?? '—'),
          data.type === 'p2p' && data.peer ? kvRow(t("对方"), data.peer) : null,
          kvRow(t("收到的消息"), h('span', { class: 'num' }, t("{0} 条", data.received))),
          kvRow(t("会话 ID"), h('span', { class: 'mono small-id', title: data.id }, data.id)),
          h('div', { class: 'panel-foot' }, t("只含机器人收到和发出的消息，来自实例本地记录。机器人加入前或没收到的消息不在这里。"))))));
  scroll.latest();
}

function messageView(message, botName, source) {
  if (message.from === 'bot') {
    return h('div', { class: `bubble-row out ${message.recalled ? 'recalled' : ''}` },
      h('div', { class: 'bubble-wrap' },
        h('div', { class: 'bubble-meta' }, h('b', {}, botName), h('span', { class: 'num' }, time(message.at)),
          message.uncertain ? h('span', { class: 'chip warn' }, t("发送结果不确定")) : null,
          message.recalled ? h('span', { class: 'chip' }, t("已撤回")) : null),
        h('div', { class: 'msg-bubble' }, longText(message.text || '—', 600, 10))),
      h('span', { class: 'chat-avatar bot' }, source === 'lark'
        ? avatarImg(null, (botName || 'S').slice(0, 1)) : (botName || 'S').slice(0, 1)));
  }
  const sender = message.sender ?? (message.from === 'other-bot' ? t("其他机器人") : t("成员 {0}", message.senderId ?? '').trim());
  return h('div', { class: 'bubble-row in' },
    h('span', { class: `chat-avatar ${message.from === 'other-bot' ? 'other-bot' : ''}` }, sender.slice(0, 1)),
    h('div', { class: 'bubble-wrap' },
      h('div', { class: 'bubble-meta' }, h('b', {}, sender), message.from === 'other-bot' ? h('span', { class: 'chip' }, t("机器人")) : null,
        h('span', { class: 'num' }, time(message.at)), message.thread ? h('span', { class: 'chip' }, t("话题")) : null),
      h('div', { class: 'msg-bubble' }, longText(message.text || '—', 600, 10)),
      message.reactions.length ? h('div', { class: 'bubble-reactions' }, message.reactions.map((emoji) => h('span', { class: 'chip' }, t("{0} 回应 {1}", botName, emoji)))) : null));
}

function openAddChannel(button) {

  openDrawer(t("添加渠道"), h('div', {},
    h('div', { class: 'section' }, h('h4', {}, t("在实例管理里接入")),
      h('ol', { class: 'steps-list' },
        h('li', {}, t("打开实例管理，选择修改这个实例。")),
        h('li', {}, t("在“接入的 IM”里勾选要加的渠道（飞书、微信、Slack、钉钉等）。")),
        h('li', {}, t("保存后按提示完成授权：飞书扫码创建或绑定应用，微信扫码登录，其他渠道粘贴 token。")),
        h('li', {}, t("向导会重启实例，新渠道连上后会出现在这一页。"))),
      h('a', { class: 'btn primary', href: '#/setup', style: 'margin-top:12px' }, t("打开实例管理"))),
    h('div', { class: 'section' }, h('h4', {}, t("说明")),
      h('p', { class: 'muted' }, t("实例管理运行的就是 "), h('code', {}, 'ovsa setup'), t("，在终端里运行它效果相同。")))), button, 'medium');
}

// ---------------------------------------------------------------- OpenViking

// The memory page: what the instance stored in OpenViking (the mirrored
// conversation, mail, meeting notes), where its persona comes from, and the
// memory the daemon attached to each of the latest lines.
const count = (value, unit) => (value == null ? t("读取不到") : `${Number(value).toLocaleString(language)} ${unit}`);
const RECALL_STATE = localized(() => ({
  hits: [t("有命中"), 'ok'],
  none: [t("无命中"), '', t("已执行自动召回，未返回匹配结果。")],
  off: [t("未执行召回"), '', t("这条消息未执行自动召回。")],
  timeout: [t("召回超时"), 'warn', t("自动召回超时，未取得结果。")],
  failed: [t("召回失败"), 'bad', t("自动召回请求失败，未取得结果。")],
}));
const MEMORY_CHAT = localized(() => ({ p2p: t("私聊"), group: t("群聊"), doc_comment: t("文档评论") }));

function memoryChat(row) {
  return row.chatName || MEMORY_CHAT[row.chatType] || CHANNEL_LABELS[row.source] || row.source || t("未知会话");
}

function memoryRecallChip(row) {
  const [label, tone] = RECALL_STATE[row.search] ?? RECALL_STATE.off;
  const text = row.hits.length ? t("命中 {0} 条", row.hits.length) : label;
  return h('span', { class: `chip ${tone}` }, text);
}

function memoryUri(uri) {
  const code = h('code', { class: 'attached-uri' }, uri);
  return h('div', { class: 'memory-uri' }, code, h('button', {
    class: 'btn small', type: 'button', onclick: async (event) => {
      const button = event.currentTarget;
      try {
        await navigator.clipboard.writeText(uri);
        button.textContent = t("已复制");
      } catch {
        if (!code.isConnected) return;
        const range = document.createRange();
        range.selectNodeContents(code);
        document.getSelection().removeAllRanges();
        document.getSelection().addRange(range);
        button.textContent = t("已选中 URI");
      }
    },
  }, t("复制 URI")));
}

function preferenceFileCount(files) {
  return files === 1 ? t("1 份") : t("{0} 份", files.toLocaleString(language));
}

function openMemoryRecord(row, button) {
  const hits = row.hits.map((hit) => h('div', { class: 'memory-hit' },
    h('div', { class: 'memory-hit-meta' },
      hit.category ? h('span', { class: 'chip' }, hit.category) : null,
      h('span', { class: 'muted' }, t("相关度 {0}", hit.score.toFixed(2)))),
    memoryUri(hit.uri)));
  openDrawer(t("消息记忆详情"), h('div', {},
    h('div', { class: 'drawer-title' }, h('h3', {}, row.from ? `${row.from} · ${memoryChat(row)}` : memoryChat(row)),
      h('div', { class: 'muted' }, [time(row.at, { date: true }), CHANNEL_LABELS[row.source] || row.source].filter(Boolean).join(' · '))),
    h('div', { class: 'section' }, h('h4', {}, t("本条消息附带的偏好文件")),
      kv(t("实例所有者的偏好"), preferenceFileCount(row.ownerFiles)), kv(t("消息发送者的偏好"), preferenceFileCount(row.senderFiles))),
    h('div', { class: 'section' }, h('h4', {}, t("自动召回")), memoryRecallChip(row),
      hits.length ? hits : h('p', { class: 'muted' }, RECALL_STATE[row.search]?.[2] ?? t("没有可显示的命中项。")))),
  button, 'medium');
}

function memoryInputUrl(row) {
  return '#/activity' + (row.seq == null ? '' : '/' + row.seq) + '?input=' + row.id;
}

function memoryInputEvidence(evidence) {
  if (!evidence?.inspected) return null;
  const client = api();
  function showExcerpt(row, button) {
    const body = h('div', { class: 'section memory-excerpt-body' });
    const link = h('a', { class: 'btn small', href: memoryInputUrl(row) }, t("定位原始输入"));
    openDrawer(t("Router 输入中的记忆"), h('div', {},
      h('div', { class: 'section memory-excerpt-meta' },
        h('span', { class: 'num' }, '#' + row.id), h('time', {}, time(row.at, { date: true })), link), body), button, 'medium');
    void loadMemoryDetails(body, () => client.memoryInput(row.id), ({ excerpts }) => excerpts.map((item) =>
      h('section', { class: 'memory-input-excerpt' },
        h('header', {}, h('h4', {}, item.kind === 'recall' ? t("自动召回块") : item.who === 'sender'
          ? t("消息发送者的偏好") : t("实例所有者的偏好"))),
        item.clipped && h('p', { class: 'memory-excerpt-note' }, t("仅显示留存的部分正文。")),
        item.uri && memoryUri(item.uri),
        item.text ? [readableText(h, item.text),
          h('details', { class: 'prompt-raw' }, h('summary', {}, t("原始片段")), h('pre', { class: 'memory-preview' }, item.text))]
          : h('p', { class: 'muted' }, t("这条轨迹没有保留记忆正文。")))));
  }

  return h('section', { class: 'memory-input-evidence', 'aria-label': t("Router 输入中的记忆") },
    h('div', { class: 'memory-input-overview' },
      h('h3', {}, t("Router 输入中的记忆")),
      h('span', { class: 'memory-input-count num' }, t("最近 {0} 条输入中有 {1} 条带记忆", evidence.inspected, evidence.matched))),
    evidence.records.length ? h('ol', { class: 'memory-input-list', tabindex: '0', 'aria-label': t("Router 输入中的记忆") },
      evidence.records.map((row) => h('li', { class: 'memory-input-row' },
        h('div', { class: 'memory-input-main' },
          h('div', { class: 'memory-input-byline' },
            h('time', { class: 'num' }, time(row.at, { date: true })),
            h('span', { class: 'muted num' }, '#' + row.id),
            row.preferences && h('span', { class: 'chip info' }, row.preview?.who === 'owner'
              ? t("实例所有者的偏好") : row.preview?.who === 'sender' ? t("消息发送者的偏好") : t("偏好块")),
            row.recall && h('span', { class: 'chip ok' }, t("自动召回块"))),
          row.preview?.title && h('strong', { class: 'memory-input-subject' }, row.preview.title),
          h('p', { class: 'memory-input-snippet' }, row.preview?.text || t("这条轨迹没有可显示的正文摘要。"))),
        h('div', { class: 'memory-input-actions' },
          h('button', { class: 'btn small memory-input-action', type: 'button', 'aria-haspopup': 'dialog',
            'aria-label': t("查看 #{0} 的记忆片段", row.id),
            onclick: (event) => showExcerpt(row, event.currentTarget) }, t("查看详情 ›")),
          h('a', { class: 'memory-link', href: memoryInputUrl(row) }, t("定位原始输入"))))))
      : h('p', { class: 'muted memory-input-empty' }, t("这一范围内没有留存的记忆片段。")));
}

function memoryRecordTable(records) {
  const input = h('input', { type: 'search', placeholder: t("搜索发送人或会话"), 'aria-label': t("搜索发送人或会话") });
  const select = (label, all, options) => createSelect({
    label,
    options: [['', all], ...options],
    onChange: refresh,
  });
  const chat = select(t("会话类型"), t("全部会话"), Object.entries(MEMORY_CHAT));
  const recall = select(t("召回状态"), t("全部召回状态"), Object.entries(RECALL_STATE).map(([key, [label]]) => [key, label]));
  const resultCount = h('span', { class: 'memory-result-count muted num', 'aria-live': 'polite' });
  const tbody = h('tbody');
  const table = h('div', { class: 'table-scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, [t("消息"), t("本条消息附带的偏好文件"), t("自动召回"), t("操作")].map((title) => h('th', { scope: 'col' }, title)))), tbody));
  const empty = h('div', { class: 'empty' }, t("没有符合筛选条件的记录。"));
  const reset = h('button', { class: 'btn small', type: 'button', onclick: () => {
    input.value = '';
    chat.setValue('');
    recall.setValue('');
    refresh();
    input.focus();
  } }, t("清除筛选"));

  function refresh() {
    const query = input.value.trim().toLowerCase();
    const filtered = records.filter((row) => (!chat.value || row.chatType === chat.value)
      && (!recall.value || row.search === recall.value)
      && `${row.from ?? ''} ${memoryChat(row)}`.toLowerCase().includes(query));
    tbody.replaceChildren(...filtered.map((row) => h('tr', {},
      h('td', { class: 'memory-record-source' },
        h('strong', {}, row.from || t("未知发送者")), ' ', h('span', { class: 'muted num' }, time(row.at)),
        h('small', { class: 'muted' }, [...new Set([CHANNEL_LABELS[row.source] || row.source, MEMORY_CHAT[row.chatType], memoryChat(row)].filter(Boolean))].join(' · '))),
      h('td', {}, t("实例所有者的偏好 · {0}", preferenceFileCount(row.ownerFiles)), h('small', { class: 'muted' }, t("消息发送者的偏好 · {0}", preferenceFileCount(row.senderFiles)))),
      h('td', {}, memoryRecallChip(row)),
      h('td', {}, h('button', { class: 'memory-link', type: 'button', 'aria-haspopup': 'dialog',
        'aria-label': t("查看 {0} {1} 的记忆详情", row.from || memoryChat(row), time(row.at)),
        onclick: (event) => openMemoryRecord(row, event.currentTarget) }, t("查看详情 ›"))))));
    table.hidden = !filtered.length;
    empty.hidden = Boolean(filtered.length);
    reset.hidden = !(query || chat.value || recall.value);
    resultCount.textContent = t("{0} / {1} 条", filtered.length, records.length);
  }

  input.addEventListener('input', refresh);
  refresh();
  return [h('div', { class: 'memory-filters' }, input, chat.el, recall.el, reset, resultCount), table, empty,
    h('div', { class: 'panel-foot' }, t("最多展示最近 50 条记忆附带记录。"))];
}

function memoryPreview(data) {
  if (data.state !== 'ok') return h('p', { class: 'muted' }, {
    missing: t("未找到可预览的内容。"), not_configured: t("这个实例未配置 OpenViking。"), unavailable: t("暂时无法读取内容，请稍后重试。"),
  }[data.state]);
  return [
    data.uri ? memoryUri(data.uri) : null,
    data.text.trim() ? h('pre', { class: 'memory-preview' }, data.text)
      : h('p', { class: 'muted' }, data.truncated ? t("预览范围内没有正文。") : t("文件为空。")),
    data.truncated ? h('p', { class: 'muted' }, t("正文较长，此处只展示开头。")) : null,
  ];
}

async function loadMemoryDetails(target, read, render) {
  target.replaceChildren(h('p', { class: 'muted', role: 'status' }, t("正在读取…")));
  try {
    const data = await read();
    if (target.isConnected) target.replaceChildren(...[render(data)].flat().filter(Boolean));
    return data.state === 'ok';
  } catch (error) {
    if (target.isConnected) target.replaceChildren(h('p', { class: 'muted' }, errorText(error)));
    return false;
  }
}

function memoryArchiveItem(client, kind, entry) {
  const content = h('div', { class: 'memory-archive-content' });
  let loaded = false;
  let pending = false;
  const title = h('summary', {}, entry.title, h('span', { class: 'muted num' }, time(entry.at, { date: true })));
  return h('details', {
    class: 'memory-archive-item', ontoggle: async (event) => {
      if (!event.currentTarget.open || loaded || pending) return;
      pending = true;
      loaded = await loadMemoryDetails(content, () => client.memoryArchive(kind, entry.id), memoryPreview);
      pending = false;
    },
  }, title, content);
}

function openMemoryArchive(kind, title, button) {
  const client = api();
  const body = h('div', { class: 'section' });
  openDrawer(title, body, button, 'medium');
  void loadMemoryDetails(body, () => client.memoryArchive(kind), ({ state, entries }) => {
    if (state === 'not_configured') return h('p', { class: 'muted' }, t("这个实例未配置 OpenViking。"));
    if (state !== 'ok') return h('p', { class: 'muted' }, t("暂时无法读取归档，请稍后重试。"));
    if (!entries.length) return h('p', { class: 'muted' }, t("还没有归档{0}。", title));
    return [h('h4', {}, t("最近归档（最多 10 项）")), ...entries.map((entry) => memoryArchiveItem(client, kind, entry))];
  });
}

async function renderOpenViking(seq) {
  const data = await api().openviking();
  if (seq !== state.seq) return;
  const conn = {
    ok: [t("已连接"), 'ok', ''], unauthorized: [t("未授权"), 'bad', t("OpenViking 服务可达，但身份校验没有通过。")],
    unreachable: [t("连接失败"), 'bad', t("无法连接 OpenViking 服务，下面是本机留下的记录。")], error: [t("连接异常"), 'warn', t("OpenViking 服务可达，但状态检查失败。")],
    not_configured: [t("未配置"), '', t("这个实例没有可用的 OpenViking 配置。")],
  }[data.state] ?? [t("未知"), '', ''];
  const { sync, stored, soul } = data;
  const lastStored = stored ? Math.max(stored.mail?.lastAt ?? 0, stored.meetings?.lastAt ?? 0) : 0;
  const panel = (title, action, ...rows) => h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, title), action), rows);
  const link = (label, handler, attrs = {}) => h('button', {
    class: 'memory-link', type: 'button', 'aria-haspopup': 'dialog', onclick: (event) => handler(event.currentTarget), ...attrs,
  }, label);
  const syncFields = () => sync ? [
    kvRow(t("已同步"), h('span', { class: 'num' }, count(sync.synced, t("条消息")))),
    kvRow(t("其中已归档"), h('span', { class: 'num' }, count(sync.archived, t("条")))),
    kvRow(t("本地待同步"), h('span', { class: 'num' }, count(sync.pending, t("条")))),
  ] : h('div', { class: 'panel-body muted' }, t("还没有同步记录"));
  const showSync = (button) => openDrawer(t("会话同步"), h('div', { class: 'section' }, syncFields(),
    sync ? kvRow(t("上次归档"), sync.archivedAt ? time(sync.archivedAt, { date: true }) : t("暂无时间记录")) : null), button);
  const soulSource = () => soul.uri ? h('code', { class: 'attached-uri' }, soul.uri) : t("默认位置");
  const soulStatus = soul.kind === 'default' ? t("未确认") : soul.readable === true ? t("可读取") : soul.readable === false ? t("读取不到") : t("未确认");
  const showSoul = (button) => {
    const client = api();
    const content = h('div', { class: 'section' });
    openDrawer(t("人设"), h('div', {}, h('div', { class: 'section' },
      kv(t("来源"), soulSource()), kv(t("修改生效"), t("新会话或重启后"))), content), button, 'medium');
    void loadMemoryDetails(content, client.memorySoul, memoryPreview);
  };
  const archiveRow = (kind, title, unit) => kvRow(title, link(`${count(stored?.[kind]?.count, unit)} ›`,
    (button) => openMemoryArchive(kind, title, button), { 'aria-label': t("浏览{0}，{1}", title, count(stored?.[kind]?.count, unit)) }));

  show(
    pageHead(t("记忆"), [t("{0} 从 OpenViking 取了什么、存了什么", instanceName())], h('span', { class: `chip ${conn[1]}` }, conn[0])),
    conn[2] ? h('div', { class: `banner ${conn[1] === 'bad' ? 'bad' : ''}` }, conn[2]) : null,
    h('div', { class: 'memory-cards' },
      panel(t("会话同步"), link(t("查看状态 ›"), showSync), syncFields()),
      panel(t("已存进 OpenViking"), null, stored ? [
        archiveRow('meetings', t("会议纪要"), t("篇")), archiveRow('mail', t("邮件"), t("封")),
        kvRow(t("最近归档"), h('span', { class: 'num' }, time(lastStored))),
      ] : h('div', { class: 'panel-body muted' }, t("没有可用的 OpenViking 配置"))),
      panel(t("人设"), link(t("查看人设 ›"), showSoul), kvRow(t("来源"), soulSource()),
        kvRow(t("状态"), h('span', { class: `chip ${soulStatus === t("可读取") ? 'ok' : ''}` }, soulStatus)), kvRow(t("修改生效"), t("新会话或重启后")))),
    h('section', { class: 'panel memory-attached', 'aria-labelledby': 'memory-attached-title' },
      h('div', { class: 'memory-attached-head' },
        h('h2', { id: 'memory-attached-title' }, t("附给模型的记忆")),
        h('p', { class: 'muted' }, data.attached.length
          ? t("查看附带明细，以及 Router 输入中实际保留的记忆正文。")
          : t("未找到逐消息的记忆附带明细，偏好文件数和召回状态未知。"))),
      memoryInputEvidence(data.inputMemory), data.attached.length ? memoryRecordTable(data.attached) : null));
}

// ---------------------------------------------------------------- Timers

function scheduleText(schedule) {
  const days = [t("日"), t("一"), t("二"), t("三"), t("四"), t("五"), t("六")];
  if (schedule?.type === 'once') return t("单次");
  if (schedule?.type === 'daily') return t("每天 {0}", schedule.time ?? '');
  if (schedule?.type === 'weekly') return t("每周{0} {1}", (schedule.days ?? []).map((d) => days[d] ?? d).join(t('、')), schedule.time ?? '');
  if (schedule?.type === 'interval') {
    const ms = Number(schedule.interval_ms ?? schedule.intervalMs);
    return ms >= 3_600_000 ? t("每 {0} 小时", Math.round(ms / 3_600_000)) : t("每 {0} 分钟", Math.round(ms / 60_000));
  }
  return schedule?.type ?? '—';
}

async function renderTimers(seq) {
  const data = await api().timers();
  if (seq !== state.seq) return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const banner = data.state === 'error' ? h('div', { class: 'banner bad' }, t("读取定时任务失败。"))
    : data.state === 'not_configured' ? h('div', { class: 'banner' }, t("定时任务存在 OpenViking 里，但这个实例没有可用的 OpenViking 配置。")) : null;
  show(
    pageHead(t("定时任务"), [instanceName(), t("时间以 {0} 显示", zone), data.storage === 'ov' ? t("存于 OpenViking") : t("存于实例数据库")],
      h('button', { class: 'btn', onclick: () => render() }, t("↻ 刷新"))),
    banner,
    h('section', { class: 'panel timers-panel' },
      h('div', { class: 'panel-head' }, h('h2', {}, t("生效计划")), h('span', { class: 'muted num' }, t("{0} 项", data.timers.length))),
      data.timers.length ? h('div', { class: 'table-scroll' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, t("任务")), h('th', {}, t("计划")), h('th', {}, t("投递到")), h('th', {}, t("下次触发")), h('th', {}, t("操作")))),
        h('tbody', {}, data.timers.map((timer) => {
          const open = (event) => openTimer(timer, event.currentTarget.closest('tr'));
          return h('tr', { class: 'clickable', tabindex: '0', onclick: open, onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(event); } } },
            h('td', { class: 'title' }, timer.title),
            h('td', {}, h('span', { class: 'chip' }, scheduleText(timer.schedule))),
            h('td', { class: 'muted' }, deliveryBadge(timer.delivery)),
            h('td', { class: 'num' }, time(timer.nextRunAt, { date: true })),
            h('td', {}, h('span', { class: 'row-link' }, t("查看详情 ›"))));
        })))) : h('div', { class: 'empty' }, t("没有生效中的计划。")),
      h('div', { class: 'panel-foot' }, t("创建和取消计划可在助手私聊中操作。"))));
}

function deliveryText(delivery) {
  if (delivery.mode !== 'chat') return t("Owner 私聊");
  const name = delivery.chatName ?? (delivery.chatType === 'p2p' ? t("私聊") : t("未命名会话"));
  return `${CHANNEL_LABELS[delivery.source] ?? delivery.source ?? ''} · ${name}`;
}

function deliveryBadge(delivery) {
  if (delivery.mode !== 'chat') return h('span', { class: 'chip' }, t("Owner 私聊"));
  const name = delivery.chatName ?? (delivery.chatType === 'p2p' ? t("私聊") : t("未命名会话"));
  return channelInline(delivery.source, `${CHANNEL_LABELS[delivery.source] ?? delivery.source ?? ''} · ${name}`);
}

function openTimer(timer, row) {
  openDrawer(t("计划详情"), h('div', {},
    h('div', { class: 'drawer-title' }, h('h3', {}, timer.title), h('span', { class: 'chip' }, scheduleText(timer.schedule))),
    h('div', { class: 'section section-gap' }, h('h4', {}, t("任务指令")), h('p', {}, timer.text)),
    h('div', { class: 'section' }, h('h4', {}, t("调度")),
      kv(t("规则"), h('span', { class: 'chip' }, scheduleText(timer.schedule))), kv(t("时区"), timer.timezone ?? '—'),
      kv(t("下次触发"), time(timer.nextRunAt, { date: true })), kv(t("上次触发"), time(timer.lastRunAt, { date: true })),
      kv(t("已触发"), t("{0} 次{1}", timer.runCount, timer.maxRuns ? t(" / 上限 {0}", timer.maxRuns) : ''))),
    h('div', { class: 'section' }, h('h4', {}, t("投递目标")),
      h('p', {}, deliveryBadge(timer.delivery)),
      timer.delivery.mode === 'chat' && timer.delivery.chatId ? h('a', { class: 'memory-link block-link',
        href: `#/channels/${encodeURIComponent(timer.delivery.source ?? 'lark')}/${encodeURIComponent(timer.delivery.chatId)}` }, t("打开这个会话 ›")) : null,
      h('div', { class: 'muted meta-note' }, t("触发后交给 SuperAgent 处理，是否发出消息以那一次的执行为准。")))), row, 'medium');
}

// ---------------------------------------------------------------- Activity trace

// What the router did, turn by turn: the messages it took up, its thinking,
// every tool call with input and output, and what it delivered. Rows come
// from the daemon's activities journal; a turn is the rows between
// agent.turn_started and agent.turn_completed.
const ACTIVITY_POLL_MS = 1_000;
const ACTIVITY_MAX_ROWS = 4_000;
const ACTIVITY_FILTERS = localized(() => ([['all', t("全部")], ['turns', t("只看回合")], ['issues', t("只看异常")]]));
const DELIVERY_MODE = localized(() => ({ 'message.send': t("发送"), 'message.reply': t("回复"), 'message.react': t("表情"), 'message.retract': t("撤回"), 'message.reaction.delete': t("移除表情") }));
const EVENT_TITLE = localized(() => ({ 'task.created': t("创建后台任务"), 'task.reopened': t("任务进入新一轮"), 'task.handed_back': t("任务交回 Router"), 'task.ended': t("任务结束"), 'task.runtime_switched': t("任务切换 runtime") }));
const LOOSE_TAG = localized(() => ({ message: [t("收到"), 'info'], task: [t("任务"), ''], timer: [t("定时"), ''], system: [t("系统"), ''], delivery: [t("投递"), ''], inbox: [t("收件"), ''], command: [t("命令"), ''], connector: [t("渠道"), ''] }));

const shortTool = (name) => String(name || t("工具")).replace(/^mcp__.+?__/, '');
function oneLine(text, limit = 140) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
function pretty(text) {
  if (typeof text !== 'string') return text == null ? '' : JSON.stringify(text, null, 2);
  if (!/^[[{]/.test(text.trim())) return text;
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
function toolPreview(input) {
  let parsed = null;
  try { parsed = typeof input === 'string' && input.startsWith('{') ? JSON.parse(input) : null; } catch {}
  if (!parsed) return oneLine(input);
  const primary = parsed.command ?? parsed.cmd ?? parsed.query ?? parsed.uri ?? parsed.text ?? parsed.markdown ?? parsed.file_path ?? parsed.prompt ?? parsed.description;
  if (primary !== undefined) return oneLine(Array.isArray(primary) ? primary.join(' ') : primary);
  return oneLine(Object.entries(parsed).filter(([, value]) => typeof value !== 'object').map(([key, value]) => `${key}=${value}`).join(' '));
}

function buildTrace(rows) {
  const items = [];
  let open = null;
  let tools = new Map();
  const startTurn = (row, implicit) => {
    open = { type: 'turn', key: `t${row.id}`, start: implicit ? null : row, end: null, firstId: row.id, lastId: row.id,
      at: row.at, endAt: null, messages: [], steps: [], meta: { ...(implicit ? {} : row.detail) }, chat: null };
    tools = new Map();
    items.push(open);
  };
  const noteChat = (turn, row) => {
    if (!turn.chat && (row.chatId || row.sourceName)) turn.chat = { id: row.chatId, source: row.source, name: row.sourceName, type: row.sourceType };
  };
  const pendingMessages = new Map();
  for (const row of rows) {
    const { kind } = row;
    if (kind === 'message.received') {
      const item = { type: 'loose', key: `r${row.id}`, row, firstId: row.id, lastId: row.id };
      pendingMessages.set(row.inboundSeq, item);
      items.push(item);
      continue;
    }
    if (kind === 'agent.turn_started') {
      startTurn(row, false);
      for (const seq of Array.isArray(row.detail.inboundSeqs) ? row.detail.inboundSeqs : [row.inboundSeq]) {
        const message = pendingMessages.get(seq);
        if (message && !message.claimed) { message.claimed = true; open.messages.push(message.row); noteChat(open, message.row); }
      }
      noteChat(open, row);
      if (row.detail.input) open.steps.push({ type: 'input', key: `in${row.id}`, row, text: row.detail.input });
      continue;
    }
    const turnRow = kind.startsWith('agent.') || (open && (kind.startsWith('delivery.') || kind === 'inbox.delivered'
      || (kind.startsWith('task.') && row.inboundSeq != null)));
    if (!turnRow || kind === 'agent.decision_missing' && !open) {
      items.push({ type: 'loose', key: `r${row.id}`, row, firstId: row.id, lastId: row.id });
      continue;
    }
    if (!open) startTurn(row, true);
    open.lastId = row.id;
    noteChat(open, row);
    if (kind === 'agent.turn_completed') {
      for (const step of open.steps) if (step.type === 'tool' && step.running) Object.assign(step, { running: false, failed: true, error: row.summary || t("回合结束时没有收到工具结果") });
      open.end = row;
      open.endAt = row.at;
      Object.assign(open.meta, row.detail);
      open = null;
      continue;
    }
    if (kind === 'agent.steered') {
      for (const seq of Array.isArray(row.detail.inboundSeqs) ? row.detail.inboundSeqs : [row.inboundSeq]) {
        const message = pendingMessages.get(seq);
        if (message && !message.claimed) { message.claimed = true; open.messages.push(message.row); }
      }
      open.steps.push({ type: 'input', key: `in${row.id}`, row, text: row.detail.input || row.summary, steered: true });
      continue;
    }
    if (kind === 'agent.tool_called' || kind === 'agent.tool_completed' || kind === 'agent.tool') {
      const id = row.detail.toolId;
      let tool = id != null ? tools.get(id) : null;
      if (!tool || kind === 'agent.tool_called') {
        tool = { type: 'tool', key: `tool${id ?? row.id}`, row, at: row.at, name: row.detail.toolName || row.summary, input: row.detail.input, running: kind === 'agent.tool_called' };
        if (id != null) tools.set(id, tool);
        open.steps.push(tool);
      }
      if (kind !== 'agent.tool_called') {
        Object.assign(tool, { running: false, failed: row.status === 'FAILED', output: row.detail.output ?? tool.output,
          error: row.detail.error ?? tool.error, input: tool.input ?? row.detail.input,
          durationMs: row.detail.durationMs ?? row.at - tool.at, exitCode: row.detail.exitCode });
      }
      continue;
    }
    if (kind === 'agent.thinking') {
      if (row.detail.thinking || row.summary) open.steps.push({ type: 'think', key: `th${row.id}`, row, text: row.detail.thinking || row.summary });
      continue;
    }
    if (kind === 'agent.note') {
      if (!/^(DELIVERED|NO_DELIVERY)$/.test(String(row.summary).trim())) open.steps.push({ type: 'note', key: `n${row.id}`, row, text: row.summary });
      continue;
    }
    if (kind === 'delivery.queued' || kind === 'inbox.delivered') continue;
    if (kind.startsWith('delivery.')) {
      open.steps.push({ type: 'delivery', key: `d${row.id}`, row, mode: kind === 'delivery.silent' ? t("不回复") : DELIVERY_MODE[row.detail.action] ?? t("投递"),
        text: row.summary, state: kind.slice('delivery.'.length) });
      continue;
    }
    open.steps.push({ type: 'event', key: `e${row.id}`, row });
  }
  // Messages a turn took up show inside it, not again on their own.
  return items.filter((item) => !(item.type === 'loose' && item.claimed));
}

function turnIssue(turn) {
  return turn.end?.status === 'failed' || turn.steps.some((step) => step.failed
    || (step.type === 'delivery' && ['uncertain', 'blocked', 'failed'].includes(step.state))
    || (step.type === 'event' && /warn|error/.test(step.row.severity)));
}
function looseIssue(item) {
  return /warn|error/.test(item.row.severity) || /fail|uncertain|blocked|missing/.test(item.row.kind);
}

function traceDetails(key, openKeys, summary, ...body) {
  const el = h('details', { class: 'trace-step-body' }, h('summary', {}, summary), ...body);
  el.open = openKeys.has(key);
  el.addEventListener('toggle', () => { if (el.open) openKeys.add(key); else openKeys.delete(key); });
  return el;
}

function stepView(step, openKeys) {
  const at = h('span', { class: 'when num' }, clock(step.row?.at ?? step.at));
  if (step.type === 'tool') {
    const name = shortTool(step.name);
    const status = step.running ? h('span', { class: 'chip info' }, t("运行中"))
      : step.failed ? h('span', { class: 'chip bad' }, step.exitCode != null ? `exit ${step.exitCode}` : t("失败"))
        : h('span', { class: 'muted num' }, duration(step.durationMs));
    const body = [
      step.input ? h('div', { class: 'trace-io' }, h('span', { class: 'trace-io-label' }, t("输入")), h('pre', {}, pretty(step.input))) : null,
      step.output ? h('div', { class: 'trace-io' }, h('span', { class: 'trace-io-label' }, t("输出")), h('pre', {}, pretty(step.output))) : null,
      step.error ? h('div', { class: 'trace-io bad' }, h('span', { class: 'trace-io-label' }, t("错误")), h('pre', {}, String(step.error))) : null,
    ].filter(Boolean);
    const head = h('span', { class: 'trace-head' }, h('span', { class: 'trace-tag tool' }, t("工具")), h('b', { class: 'trace-name' }, name),
      h('span', { class: 'trace-preview' }, toolPreview(step.input)), status);
    return h('div', { class: `trace-step ${step.failed ? 'failed' : ''}` }, at,
      body.length ? traceDetails(step.key, openKeys, head, ...body) : h('div', { class: 'trace-step-body flat' }, head));
  }
  if (step.type === 'delivery') {
    const tone = step.state === 'sent' ? 'ok' : step.state === 'silent' ? '' : 'warn';
    return h('div', { class: 'trace-step delivery' }, at, h('div', { class: 'trace-step-body flat' },
      h('span', { class: 'trace-head' }, h('span', { class: `trace-tag out ${tone}` }, step.mode),
        step.state !== 'sent' && step.state !== 'silent' ? h('span', { class: 'chip warn' }, DELIVERY_TEXT[step.state] ?? step.state) : null),
      step.text ? h('div', { class: 'trace-text' }, longText(step.text, 600, 10)) : null));
  }
  if (step.type === 'think' || step.type === 'input' || step.type === 'note') {
    const [label, cls] = step.type === 'think' ? [t("思考"), 'think'] : step.type === 'note' ? [t("输出"), 'note'] : [step.steered ? t("追加输入") : t("模型输入"), 'input'];
    const parts = step.type === 'input' ? inputSections(step.text) : null;
    const summary = parts ? inputSummary(parts) : step.text;
    return h('div', { class: `trace-step ${cls}`, 'data-input-id': parts ? step.row.id : null }, at, traceDetails(step.key, openKeys,
      h('span', { class: 'trace-head' }, h('span', { class: `trace-tag ${cls}` }, label), h('span', { class: 'trace-preview' }, oneLine(summary, 160))),
      parts ? routerInputView(h, parts, step.text) : h('pre', {}, step.text)));
  }
  const row = step.row;
  return h('div', { class: 'trace-step event' }, at, traceDetails(step.key, openKeys,
    h('span', { class: 'trace-head' }, h('span', { class: `trace-tag ${/warn|error/.test(row.severity) ? 'warn' : ''}` },
      EVENT_TITLE[row.kind] ?? row.title ?? row.kind), h('span', { class: 'trace-preview' }, oneLine(row.summary, 200))),
    h('pre', {}, pretty(row))));
}

function chatLabel(chat) {
  if (!chat) return 'Router';
  if (chat.name) return chat.name;
  return { p2p: t("私聊"), group: t("群聊"), timer: t("定时任务") }[chat.type] ?? t("会话");
}

function turnView(turn, openKeys, { focus = false } = {}) {
  const meta = turn.meta;
  const tools = turn.steps.filter((step) => step.type === 'tool').length;
  const running = !turn.end && Boolean(turn.start);
  const failed = turn.end?.status === 'failed';
  const issue = turnIssue(turn);
  const usage = [meta.inputTokens != null ? t("输入 {0}", tokens(meta.inputTokens)) : null,
    meta.cachedInputTokens ? t("缓存 {0}", tokens(meta.cachedInputTokens)) : null,
    meta.outputTokens != null ? t("输出 {0}", tokens(meta.outputTokens)) : null].filter(Boolean).join(' · ');
  const chat = turn.chat;
  const seq = turn.messages.at(-1)?.inboundSeq ?? turn.start?.inboundSeq ?? null;
  const head = h('div', { class: 'trace-turn-head' },
    h('span', { class: 'trace-debug-id num', title: t("回合首条活动 ID") }, '#' + turn.firstId),
    h('span', { class: 'when num' }, time(turn.at)),
    !sourceState.id && chat?.id && chat.source ? h('a', { class: 'trace-chat', href: `#/channels/${encodeURIComponent(chat.source)}/${encodeURIComponent(chat.id)}`, title: t("查看这个会话的消息") }, chatLabel(chat))
      : h('b', { class: 'trace-chat' }, chatLabel(chat)),
    h('span', { class: 'muted' }, [meta.runtime && runtimeLabel(meta.runtime), meta.model, meta.effort].filter(Boolean).join(' · ')),
    h('span', { class: 'grow' }),
    tools ? h('span', { class: 'muted num' }, t("{0} 次工具", tools)) : null,
    usage ? h('span', { class: 'muted num' }, usage) : null,
    meta.contextWindow != null ? h('span', { class: 'muted num' }, t("窗口 ") + tokens(meta.contextWindow)) : null,
    Number.isFinite(meta.costUsd) ? h('span', { class: 'muted num' }, '$' + meta.costUsd.toFixed(4)) : null,
    running ? h('span', { class: 'chip info' }, h('span', { class: 'spin' }), t("进行中"))
      : !turn.end ? h('span', { class: 'chip' }, t("记录不全"))
      : h('span', { class: `chip ${failed ? 'bad' : issue ? 'warn' : 'ok'}` }, failed ? t("失败") : `${issue ? t("有异常 · ") : ''}${duration(meta.durationMs ?? (turn.endAt - turn.at))}`),
    !focus && !sourceState.activityOnly && seq != null ? h('a', { class: 'trace-focus', href: `#/activity/${seq}`, title: t("单独查看这一轮") }, '↗') : null);
  const messages = turn.messages.map((row) => h('div', { class: 'trace-msg' },
    h('span', { class: 'when num' }, clock(row.at)), h('span', { class: 'trace-tag in' }, t("收到")), h('div', { class: 'trace-text' }, longText(row.summary || '', 400, 6))));
  const input = turn.steps.filter((step) => step.type === 'input');
  const isOutput = (step) => step.type === 'delivery' ||
    (step.type === 'tool' && /^(reply_message|send_message|message_reply|message_send|stay_silent)$/.test(shortTool(step.name)));
  const output = turn.steps.filter(isOutput);
  const process = turn.steps.filter((step) => step.type !== 'input' && !isOutput(step));
  const group = (label, tone, children) => h('section', { class: 'trace-debug-group ' + tone },
    h('h3', {}, label), children);
  const metadata = traceDetails('meta-' + turn.key, openKeys,
    h('span', { class: 'trace-meta-label' }, t("回合元数据")),
    h('pre', {}, pretty({ firstId: turn.firstId, lastId: turn.lastId, inboundSeq: seq,
      status: turn.end?.status, start: turn.start?.detail, end: turn.end?.detail })));
  metadata.classList.add('trace-turn-meta');
  return h('section', { class: `trace-turn ${running ? 'running' : ''} ${issue ? 'issue' : ''}`, 'data-key': turn.key, 'data-timeline-key': turn.key },
    head,
    !turn.start ? h('div', { class: 'muted trace-partial' }, t("这一轮的开头不在已加载的范围里。")) : null,
    group(t("输入"), 'in', messages.length || input.length ? [messages, input.map((step) => stepView(step, openKeys))]
      : h('p', { class: 'muted' }, t("没有记录输入"))),
    process.length ? group(t("过程"), 'process', process.map((step) => stepView(step, openKeys))) : null,
    group(t("输出与投递"), 'out', output.length ? output.map((step) => stepView(step, openKeys))
      : h('p', { class: 'muted' }, running ? t("等待结果…") : t("没有记录投递结果"))),
    metadata);
}

function looseView(item, openKeys) {
  const row = item.row;
  const [label, tone] = row.kind === 'message.received' ? LOOSE_TAG.message
    : row.kind.startsWith('message.') ? [t("忽略"), ''] : LOOSE_TAG[row.category] ?? LOOSE_TAG[row.kind.split('.')[0]] ?? [row.category || t("事件"), ''];
  const warn = looseIssue(item);
  return h('div', { class: `trace-loose ${warn ? 'issue' : ''}`, 'data-timeline-key': item.key },
    h('span', { class: 'when num' }, time(row.at)),
    h('span', { class: `trace-tag ${warn ? 'warn' : tone}` }, label),
    h('b', {}, row.kind === 'message.received' ? chatLabel({ name: row.sourceName, type: row.sourceType }) : EVENT_TITLE[row.kind] ?? row.title),
    traceDetails('raw-' + row.id, openKeys,
      h('span', { class: 'trace-preview' }, oneLine(row.summary, 220) || row.kind), h('pre', {}, pretty(row))));
}

async function renderActivity(seq) {
  const focusSeq = state.path[0] && /^\d+$/.test(state.path[0]) ? Number(state.path[0]) : null;
  const rawInput = new URLSearchParams(location.hash.split('?')[1]).get('input');
  const focusInput = /^[1-9]\d{0,15}$/.test(rawInput ?? '') && Number.isSafeInteger(Number(rawInput)) ? Number(rawInput) : null;
  const focused = focusSeq != null || focusInput != null;
  const instance = api();
  const first = await instance.activity({ seq: focusSeq, input: focusInput });
  if (seq !== state.seq) return;
  const rows = new Map(first.activities.map((row) => [row.id, row]));
  const openKeys = new Set(focusInput == null ? [] : [`in${focusInput}`]);
  let nextBefore = first.nextBefore;
  let filter = 'all';
  let live = !focused;
  let loadingOlder = false;
  let polling = false;
  const maxId = () => Math.max(0, ...rows.keys());

  const list = h('div', { class: 'trace-list', 'aria-label': t("实时事件") });
  const scroll = timelineScroll(list, { loadOlder });
  const debug = createTraceDebug({ h, clock, duration, locate: (key) => {
    let target = list.querySelector(`[data-key="${key}"]`);
    if (!target) {
      filter = 'all';
      draw();
      target = list.querySelector(`[data-key="${key}"]`);
    }
    if (target) list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
  } });
  const layout = h('div', { class: 'trace-debug-layout' });
  const tabs = h('div', { class: 'tabs flush', role: 'tablist' });
  const filterTabs = ACTIVITY_FILTERS.map(([id, label]) => {
    const count = h('span', { class: 'tab-count num' });
    const tab = h('button', { type: 'button', class: 'tab', role: 'tab',
      onclick: () => { filter = id; draw(); } }, label, count);
    tabs.append(tab);
    return { id, tab, count };
  });
  const sub = h('span', {});
  const more = h('button', { type: 'button', class: 'btn small history-action', onclick: loadOlder });
  const liveButton = h('button', { class: 'btn', onclick: () => { live = !live; draw(); } });
  const notice = h('div', { class: 'banner warn', role: 'status', hidden: true });

  function draw({ prepend = false } = {}) {
    const previous = scroll.capture();
    const sorted = [...rows.values()].sort((a, b) => a.id - b.id);
    const items = buildTrace(sorted);
    const visible = items.filter((item) => filter === 'all' ? true
      : filter === 'turns' ? item.type === 'turn'
        : item.type === 'turn' ? turnIssue(item) : looseIssue(item));
    if (focused) {
      const exact = focusInput == null ? null : items.find((item) => item.type === 'turn' &&
        item.steps.some((step) => step.type === 'input' && step.row.id === focusInput));
      const turn = exact ?? (focusSeq == null ? null : items.find((item) => item.type === 'turn' && (
        item.messages.some((row) => row.inboundSeq === focusSeq) ||
        [item.start, item.end, ...item.steps.filter((step) => step.type === 'input').map((step) => step.row)]
          .some((row) => row && (row.inboundSeq === focusSeq || (Array.isArray(row.detail.inboundSeqs) && row.detail.inboundSeqs.includes(focusSeq)))))));
      list.replaceChildren(turn ? turnView(turn, openKeys, { focus: true })
        : h('div', { class: 'empty' }, first.focus?.truncated ? t("当前轨迹片段中没有找到关联回合。") : first.focus?.missing ? t("没有找到这条消息的处理记录。") : t("这条消息还没有进入 Router 的回合。")));
    } else {
      const ordered = visible;
      list.replaceChildren(...(ordered.length ? ordered.map((item) => item.type === 'turn' ? turnView(item, openKeys) : looseView(item, openKeys))
        : [h('div', { class: 'empty' }, filter === 'turns' ? t("已加载的范围里没有 Router 回合。") : filter === 'issues' ? t("已加载的范围里没有异常。") : t("还没有活动记录。"))]));
    }
    const turns = items.filter((item) => item.type === 'turn');
    if (!focused) debug.renderTimeline(turns, turnIssue);
    debug.renderSide(turns, sorted, live, turnIssue);
    for (const { id, tab, count } of filterTabs) {
      tab.classList.toggle('active', filter === id);
      tab.setAttribute('aria-selected', String(filter === id));
      count.textContent = id === 'all' ? items.length : id === 'turns' ? turns.length
        : items.filter((item) => item.type === 'turn' ? turnIssue(item) : looseIssue(item)).length;
    }
    sub.textContent = t("{0} 轮 · {1} 条记录{2}", turns.length, rows.size, rows.size ? t(" · 最早 {0}", time(Math.min(...[...rows.values()].map((row) => row.at)), { date: true })) : '');
    liveButton.replaceChildren(live ? h('span', { class: 'dot ok' }) : h('span', { class: 'dot' }), live ? t(" 实时更新中") : t(" 已暂停"));
    liveButton.setAttribute('aria-pressed', String(live));
    more.hidden = !nextBefore || focused;
    more.disabled = loadingOlder;
    more.textContent = loadingOlder ? t("加载中…") : t("加载更早的记录");
    if (list.isConnected) scroll.restore(previous, { prepend });
  }

  async function loadOlder() {
    if (!nextBefore || loadingOlder || focused || seq !== state.seq) return;
    loadingOlder = true;
    draw();
    try {
      const page = await instance.activity({ before: nextBefore });
      if (seq !== state.seq) return;
      for (const row of page.activities) rows.set(row.id, row);
      nextBefore = page.nextBefore;
      notice.hidden = true;
    } catch (error) {
      if (seq === state.seq) {
        notice.textContent = t("历史记录读取失败。") + errorText(error);
        notice.hidden = false;
      }
    } finally {
      loadingOlder = false;
      if (seq === state.seq) draw({ prepend: true });
    }
  }

  draw();
  show(
    routerHeader('activity', {
      summary: [focused ? t("单轮轨迹") : null, sub],
      actions: focused ? h('div', { class: 'head-actions' },
        focusSeq && !sourceState.activityOnly ? h('a', { class: 'btn small', href: reviewHref('seq', focusSeq) }, t("查看 Router 决策证据")) : null,
        h('a', { class: 'btn', href: '#/activity' }, t("‹ 全部轨迹"))) : routerTimelineActions(scroll, liveButton),
    }),
    focused ? null : debug.timeline,
    layout);
  layout.append(routerTimelinePanel(list, {
    className: 'trace-panel', toolbar: focused ? null : h('div', { class: 'trace-toolbar' }, tabs, more), notice,
  }), debug.sidebar);
  if (!focused) scroll.latest();

  if (focused) {
    if (focusInput != null) {
      const target = list.querySelector(`[data-input-id="${focusInput}"]`);
      if (target) {
        target.classList.add('trace-step-target');
        target.querySelector('summary')?.focus({ preventScroll: true });
        list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
      } else {
        notice.textContent = t("当前轨迹里找不到所选的模型输入。");
        notice.hidden = false;
      }
    }
    return;
  }
  clearInterval(state.timer);
  const timer = setInterval(async () => {
    if (seq !== state.seq) { clearInterval(timer); return; }
    if (!live || polling || document.hidden || !drawer.hidden) return;
    polling = true;
    try {
      const page = await instance.activity({ after: maxId() || undefined });
      if (seq !== state.seq) return;
      notice.hidden = true;
      if (!page.activities.length) return;
      for (const row of page.activities) rows.set(row.id, row);
      // Keep memory bounded on a page left open for hours.
      if (rows.size > ACTIVITY_MAX_ROWS && scroll.capture().pinned && !loadingOlder) {
        const drop = [...rows.keys()].sort((a, b) => a - b).slice(0, rows.size - ACTIVITY_MAX_ROWS);
        for (const id of drop) rows.delete(id);
        nextBefore = Math.min(...rows.keys());
      }
      draw();
    } catch (error) {
      if (seq === state.seq) {
        notice.textContent = t("实时更新暂时中断，正在重试。") + errorText(error);
        notice.hidden = false;
      }
    } finally { polling = false; }
  }, ACTIVITY_POLL_MS);
  state.timer = timer;
}

function openReviewCase(kind, value, round) {
  location.hash = reviewHref(kind, value, round);
}
const renderReviewPage = createReviewCasePage({ h, errorText, select: openReviewCase, channelLabel: reviewChannelLabel, createSelect });

function renderRouterReview(seq) {
  const instance = api();
  const sourceId = sourceState.id || 'local';
  const alive = () => seq === state.seq;
  const [kind, value, round] = state.path;
  const detail = Boolean(kind || value);
  const header = pageHead(t("会话回看"), [
    instanceName(), detail ? t("评审用例") : t("浏览 IM 群聊、私聊和话题，按消息查看 Router 的判断和 Worker 去向。"),
  ], reviewLookup(h, openReviewCase, value));
  if (detail) {
    show(header, h('a', { class: 'link router-back', href: '#/router-review' }, t("‹ 返回会话回看")),
      renderReviewPage({ identity: { kind, value, round: round ? Number(round) : undefined },
        instance, sourceId, alive }));
    return;
  }
  show(header, routerReviewView({
    h, instance, instanceId: state.instance, sourceId, errorText, alive, reviewPage: renderReviewPage, createSelect,
    ...readReviewSelection(), channelLabel: reviewChannelLabel,
    onScopeChange: (scope, channel) => writeReviewSelection('router-review', scope, channel),
  }).element);
}

// ---------------------------------------------------------------- Shell

function preferenceChoices(name, label, options, current, onChange) {
  return h('div', { class: 'preference-choices', role: 'radiogroup', 'aria-label': label },
    options.map(([value, text]) => h('label', {},
      h('input', { type: 'radio', name, value, checked: value === current, onchange: () => onChange(value) }),
      h('span', {}, text))));
}

function languagePicker(onChange) {
  return preferenceChoices('language', t("界面语言"), [['zh', '简体中文'], ['en', 'English']], language, onChange);
}

const settingsDialog = document.getElementById('system-dialog');
const settingsTrigger = document.querySelector('.system-link');
function openSystemSettings() {
  if (settingsDialog.open || document.querySelector('.app').classList.contains('locked')) return;
  renderSystemSettings();
  settingsDialog.showModal();
}

function renderSystemSettings() {
  const changeLanguage = (next) => {
    setLanguage(next);
    labelShell();
    if (document.querySelector('#source-picker .select-trigger')) renderSourcePicker();
    renderPicker();
    if (state.page === 'setup' && setupPage.relabel()) {
      document.title = t("{0} · SuperAgent 管理台", PAGES.setup[0]);
    } else {
      clearInterval(state.timer);
      render();
      if (state.page === 'status') startStatusRefresh();
    }
    renderSystemSettings();
    settingsDialog.querySelector('input[name="language"]:checked').focus();
  };
  const themeLabel = t("外观");
  const themes = preferenceChoices('theme', themeLabel,
    [['system', t("跟随系统")], ['light', t("浅色")], ['dark', t("深色")]], document.documentElement.dataset.theme,
    (value) => {
      document.documentElement.dataset.theme = value;
      storage.setItem('superagent-console-theme', value);
      window.dispatchEvent(new Event('console-theme-change'));
    });
  const signOut = storage.getItem(KEY_STORE) ? h('button', { type: 'button', class: 'btn', onclick: () => {
    storage.removeItem(KEY_STORE);
    location.reload();
  } }, t("退出登录")) : null;
  settingsDialog.replaceChildren(
    h('header', { class: 'settings-dialog-head' },
      h('h2', { id: 'system-title' }, t("系统设置")),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': t("关闭"), onclick: () => settingsDialog.close() }, '×')),
    h('div', { class: 'preferences' },
      kvRow(t("界面语言"), languagePicker(changeLanguage)), kvRow(themeLabel, themes)),
    ...(signOut ? [h('footer', { class: 'settings-dialog-foot' }, signOut)] : []));
}

settingsTrigger.addEventListener('click', openSystemSettings);
settingsDialog.addEventListener('click', (event) => {
  if (event.target !== settingsDialog) return;
  const rect = settingsDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) settingsDialog.close();
});
settingsDialog.addEventListener('close', () => {
  if (!document.querySelector('.app').classList.contains('locked')) settingsTrigger.focus({ preventScroll: true });
});

const PAGES = localized(() => ({
  status: [t("概览"), renderStatus],
  conversation: [t("路由观测"), renderConversation],
  activity: [t("路由观测"), renderActivity],
  'router-review': [t("会话回看"), renderRouterReview],
  tasks: [t("后台任务"), renderTasks],
  channels: [t("消息渠道"), renderChannels],
  timers: [t("定时任务"), renderTimers],
  openviking: [t("记忆"), renderOpenViking],
  logs: [t("实例日志"), (seq) => serviceControl.renderLogs(seq, state.instance, api().logs)],
  settings: [t("实例设置"), renderSettings],
  setup: [t("实例管理"), () => setupPage.render()],
}));

// After a setup ended: the instances as they are now, on the one it added if it added one.
async function reloadInstances() {
  if (sourceState.id) return;
  const request = sourceState.request;
  const before = new Set(state.instances.map((item) => item.id));
  try {
    const { instances } = await client.instances();
    if (request !== sourceState.request) return;
    state.instances = instances;
  } catch { return; }
  const added = state.instances.find((item) => !before.has(item.id));
  if (added || !state.instances.some((item) => item.id === state.instance)) {
    state.instance = (added ?? state.instances.find((item) => item.isDefault) ?? state.instances[0])?.id ?? null;
    if (state.instance) storage.setItem('superagent-console-instance', state.instance);
  }
  renderPicker();
}
const setupPage = createSetupPage({ h, client, show, pageHead, errorText, onInstancesChanged: reloadInstances });
// Start, stop, restart, upgrade and the log of an instance. When a job it followed has ended, the overview reads again.
const serviceControl = createServiceControl({ h, client, show, pageHead, errorText, time, clock, kvRow, instanceName,
  instances: () => state.instances, alive: (seq) => seq === state.seq,
  onSettled: () => { if (state.page === 'status' && drawer.hidden) render(); }, onUnauthorized: () => showLogin() });

async function render() {
  const [title, renderer] = PAGES[state.page] ?? PAGES.status;
  const seq = ++state.seq;
  for (const link of document.querySelectorAll('.sidebar a[data-page]')) {
    link.hidden = !sourceAllows(link.dataset.page);
    const current = link.dataset.page === (ROUTER_MODES[state.page] ? 'activity' : state.page);
    if (current && !link.classList.contains('active') && matchMedia('(max-width: 760px)').matches) {
      requestAnimationFrame(() => {
        if (link.getAttribute('aria-current') !== 'page') return;
        const nav = link.parentElement;
        const item = link.getBoundingClientRect();
        const bar = nav.getBoundingClientRect();
        if (item.right > bar.right) nav.scrollLeft += item.right - bar.right;
        else if (item.left < bar.left) nav.scrollLeft += item.left - bar.left;
      });
    }
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
  document.title = t("{0} · SuperAgent 管理台", title);
  if (sourceState.pending) { loading(t("正在连接数据来源")); return; }
  if (sourceState.error) {
    show(pageHead(t("无法连接数据来源"), [], h('button', { class: 'btn', onclick: () => changeSource(sourceState.id) }, t("重试"))),
      h('div', { class: 'banner bad' }, errorText(sourceState.error)));
    return;
  }
  if (!state.instance && state.page !== 'setup') {
    show(pageHead(title), h('div', { class: 'note-box' }, t("当前来源没有可读的实例。"), !sourceState.id &&
      h('a', { class: 'link', href: '#/setup' }, t("新建一个 ›"))));
    return;
  }
  const view = [state.page, ...state.path].join('/');
  const routerMode = ROUTER_MODES[state.page];
  if (!main.firstChild || main.dataset.page !== view) {
    if (routerMode) show(routerHeader(routerMode), h('div', { class: 'skeleton' }));
    else loading(title);
  }
  main.dataset.page = view;
  try {
    await renderer(seq);
  } catch (error) {
    if (seq !== state.seq) return;
    if (error?.status === 401) showLogin();
    else if (routerMode) {
      show(routerHeader(routerMode, {
        actions: h('button', { type: 'button', class: 'btn', onclick: () => render() }, t("↻ 重试")),
      }), h('div', { class: 'banner bad' }, errorText(error)));
    } else failed(title, error);
  }
}

function route() {
  const [hashPath, query] = location.hash.replace(/^#\/?/, '').split('?');
  let [page = 'activity', ...rest] = hashPath.split('/').filter(Boolean);
  if (page === 'traces') {
    [page, rest] = rest[0] === 'review' ? ['router-review', rest.slice(1)] : ['activity', []];
    history.replaceState(history.state, '', '#/' + [page, ...rest].join('/') + (query ? '?' + query : ''));
  }
  if (page === 'system') {
    history.replaceState(history.state, '', '#/status');
    route();
    openSystemSettings();
    return;
  }
  if (settingsDialog.open) settingsDialog.close();
  if (page === 'runtime') { location.replace('#/settings'); return; }
  if (!sourceAllows(page)) { location.replace('#/activity'); return; }
  state.page = PAGES[page] ? page : 'status';
  state.path = state.page === page ? rest.map((part) => { try { return decodeURIComponent(part); } catch { return ''; } }).filter(Boolean) : [];
  closeDrawer();
  setupPage.leave();
  main.dataset.page = '';
  main.scrollTop = 0;
  window.scrollTo(0, 0);
  render();
  clearInterval(state.timer);
  if (state.page === 'status') startStatusRefresh();
}

function startStatusRefresh() {
  state.timer = setInterval(() => { if (!document.hidden && drawer.hidden) render(); }, 15_000);
}

// ---------------------------------------------------------------- instance picker
// A button and a listbox in the console's own style. The active option follows the pointer and
// the arrow keys; Enter, Space or a click picks it, Escape or a click elsewhere closes the menu.
const pickerMenu = document.getElementById('instance-menu');
const pickerOptions = () => [...pickerMenu.children];
const SVG = 'http://www.w3.org/2000/svg';
function checkMark() {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.append(document.createElementNS(SVG, 'path'));
  el.firstChild.setAttribute('d', 'm5 12.5 4.5 4.5L19 7.5');
  return el;
}
function svgIcon(paths) {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = paths;
  return el;
}

const ICON_ROUTER = '<circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M8.2 12H11a2.5 2.5 0 0 0 2.5-2.5v-1A2.5 2.5 0 0 1 15.8 6M8.2 12H11a2.5 2.5 0 0 1 2.5 2.5v1A2.5 2.5 0 0 0 15.8 18"/>';
const ICON_WORKER = '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx=".8"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>';

function chevronIcon() {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('class', 'select-caret');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.append(document.createElementNS(SVG, 'path'));
  el.firstChild.setAttribute('d', 'm7 10 5 5 5-5');
  return el;
}

let selectSeq = 0;
function createSelect({ label, options, value = options[0]?.[0] ?? '', onChange, className = '', iconFor, placeholder }) {
  const id = `ui-select-${++selectSeq}`;
  let current = value;
  const caption = h('span', { class: 'select-value' });
  const trigger = h('button', {
    type: 'button', class: 'select-trigger', 'aria-haspopup': 'listbox',
    'aria-expanded': 'false', 'aria-controls': `${id}-menu`, 'aria-label': label,
  }, caption, chevronIcon());
  const menu = h('ul', {
    class: 'select-menu', id: `${id}-menu`, role: 'listbox', 'aria-label': label, tabindex: '-1', hidden: true,
  });
  const el = h('div', { class: `ui-select ${className}`.trim() }, trigger, menu);
  let items = [];

  const activeIndex = () => items.findIndex((item) => item.classList.contains('active'));
  function setActive(index) {
    if (!items.length) return;
    const at = (index + items.length) % items.length;
    items.forEach((item, i) => item.classList.toggle('active', i === at));
    menu.setAttribute('aria-activedescendant', items[at].id);
    items[at].scrollIntoView({ block: 'nearest' });
  }
  const selected = () => options.find(([v]) => v === current);
  const selectedLabel = () => selected()?.[1] ?? placeholder ?? options[0]?.[1] ?? '';
  function sync() {
    const match = selected() ?? (placeholder === undefined ? options[0] : null);
    const text = selectedLabel();
    caption.replaceChildren(...[match && iconFor?.(match[0]), document.createTextNode(text)].filter(Boolean));
    caption.title = text;
    items.forEach((item, i) => item.setAttribute('aria-selected', String(options[i][0] === current)));
  }
  function open() {
    if (!menu.hidden || trigger.disabled || !items.length) return;
    closeOpenSelects(el);
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    setActive(Math.max(0, options.findIndex(([v]) => v === current)));
    menu.focus();
  }
  function close({ focus = false } = {}) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  function choose(next) {
    const changed = next !== current;
    current = next;
    sync();
    close({ focus: true });
    if (changed) onChange?.(current);
  }
  function setValue(next) {
    current = next;
    sync();
  }

  function setOptions(next, nextValue = current) {
    const active = options[activeIndex()]?.[0];
    options = next;
    current = nextValue;
    items = options.map(([optValue, text], index) => h('li', {
      class: 'select-option', role: 'option', id: `${id}-opt-${index}`, title: text,
      onclick: () => choose(optValue),
      onpointermove: () => { if (activeIndex() !== index) setActive(index); },
    }, h('b', {}, iconFor?.(optValue), text), checkMark()));
    menu.replaceChildren(...items);
    sync();
    if (menu.hidden) return;
    if (items.length) setActive(Math.max(0, options.findIndex(([v]) => v === (active ?? current))));
    else close({ focus: true });
  }
  function setDisabled(value) {
    if (value) close({ focus: true });
    trigger.disabled = value;
  }

  el._closeSelect = close;
  setOptions(options);
  trigger.addEventListener('click', () => (menu.hidden ? open() : close()));
  trigger.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open();
  });
  menu.addEventListener('keydown', (event) => {
    const keys = {
      ArrowDown: () => setActive(activeIndex() + 1),
      ArrowUp: () => setActive(activeIndex() - 1),
      Home: () => setActive(0),
      End: () => setActive(-1),
      Enter: () => items[activeIndex()]?.click(),
      ' ': () => items[activeIndex()]?.click(),
      Escape: () => close({ focus: true }),
      Tab: () => close(),
    };
    const act = keys[event.key];
    if (!act) return;
    if (event.key !== 'Tab') event.preventDefault();
    event.stopPropagation();
    act();
  });

  return { el, get value() { return current; }, get label() { return selectedLabel(); }, setValue, setOptions, setDisabled };
}

function closeOpenSelects(except) {
  for (const node of document.querySelectorAll('.ui-select')) {
    if (node !== except) node._closeSelect?.();
  }
}

function setActiveOption(index) {
  const options = pickerOptions();
  if (!options.length) return;
  const at = (index + options.length) % options.length;
  options.forEach((option, i) => option.classList.toggle('active', i === at));
  pickerMenu.setAttribute('aria-activedescendant', options[at].id);
  options[at].scrollIntoView({ block: 'nearest' });
}
const activeOption = () => pickerOptions().findIndex((option) => option.classList.contains('active'));

function openPicker() {
  if (!pickerMenu.hidden || picker.disabled) return;
  closeOpenSelects();
  pickerMenu.hidden = false;
  picker.setAttribute('aria-expanded', 'true');
  setActiveOption(Math.max(0, state.instances.findIndex((item) => item.id === state.instance)));
  pickerMenu.focus();
}
function closePicker({ focus = false } = {}) {
  if (pickerMenu.hidden) return;
  pickerMenu.hidden = true;
  picker.setAttribute('aria-expanded', 'false');
  if (focus) picker.focus();
}
function pickInstance(id) {
  closePicker({ focus: true });
  if (id === state.instance) return;
  state.instance = id;
  storage.setItem(instanceStore(), id);
  renderPicker();
  updateDot('');
  closeDrawer();
  main.dataset.page = '';
  render();
}
function renderPicker() {
  const current = state.instances.find((item) => item.id === state.instance);
  document.getElementById('instance-name').textContent = current ? `${current.displayName} · ${current.id}` : t("没有实例");
  picker.disabled = Boolean(sourceState.id) && state.instances.length === 0;
  pickerMenu.replaceChildren(...state.instances.map((item, index) => h('li', {
    class: 'instance-option', role: 'option', id: `instance-option-${index}`, 'aria-selected': String(item.id === state.instance),
    onclick: () => pickInstance(item.id), onpointermove: () => { if (activeOption() !== index) setActiveOption(index); },
  }, h('b', {}, switchIcon('instance'), item.displayName), h('small', {}, item.id), checkMark())),
  ...(!sourceState.id ? [h('li', { class: 'instance-option instance-manage', role: 'option', id: 'instance-option-manage', 'aria-selected': 'false',
    onclick: () => { closePicker({ focus: true }); location.hash = '#/setup'; },
    onpointermove: () => { if (activeOption() !== state.instances.length) setActiveOption(state.instances.length); },
  }, h('b', {}, t("新建或管理实例…")))] : []));
}

picker.addEventListener('click', () => (pickerMenu.hidden ? openPicker() : closePicker()));
picker.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  openPicker();
});
pickerMenu.addEventListener('keydown', (event) => {
  const keys = { ArrowDown: () => setActiveOption(activeOption() + 1), ArrowUp: () => setActiveOption(activeOption() - 1),
    Home: () => setActiveOption(0), End: () => setActiveOption(-1),
    Enter: () => pickerOptions()[activeOption()]?.click(), ' ': () => pickerOptions()[activeOption()]?.click(),
    Escape: () => closePicker({ focus: true }), Tab: () => closePicker() };
  const act = keys[event.key];
  if (!act) return;
  if (event.key !== 'Tab') event.preventDefault();
  event.stopPropagation();
  act();
});
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest?.('#instance-picker')) closePicker();
  closeOpenSelects(event.target.closest?.('.ui-select'));
});
const DRAWER_FOCUSABLE = 'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function drawerFocusables() {
  return [...drawer.querySelectorAll(DRAWER_FOCUSABLE)].filter((el) => {
    if (el.closest('[hidden], [inert]')) return false;
    const closed = el.closest('details:not([open])');
    if (closed && el.closest('summary')?.parentElement !== closed) return false;
    return getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
  });
}

function trapDrawerFocus(event) {
  if (drawer.hidden || event.key !== 'Tab') return;
  const focusables = drawerFocusables();
  if (!focusables.length) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!drawer.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

backdrop.addEventListener('click', closeDrawer);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeDrawer();
  else trapDrawerFocus(event);
});
window.addEventListener('hashchange', route);

// The key form, in place of the page. A key that was saved and is refused has
// been replaced on the server.
function showLogin(refused = Boolean(storage.getItem(KEY_STORE)), draftKey = '') {
  if (settingsDialog.open) settingsDialog.close();
  state.seq += 1;
  clearInterval(state.timer);
  closeDrawer();
  document.querySelector('.app').classList.add('locked');
  main.dataset.page = '';
  const input = h('input', { type: 'password', name: 'key', autocomplete: 'current-password', required: true, 'aria-label': 'API key', placeholder: 'API key' });
  input.value = draftKey;
  const button = h('button', { class: 'btn primary', type: 'submit' }, t("进入"));
  const note = h('div', { class: 'login-note', role: 'alert' }, refused ? t("这个 key 不对，或已经在服务器上换过。") : '');
  show(h('form', { class: 'login panel', onsubmit: async (event) => {
    event.preventDefault();
    button.disabled = true;
    storage.setItem(KEY_STORE, input.value.trim());
    await start();
  } },
  h('h1', {}, t("SuperAgent 管理台")),
  h('p', { class: 'muted' }, t("这个管理台开启了远程访问，需要 API key。在运行 SuperAgent 的机器上执行 "), h('span', { class: 'mono' }, 'ovsa console auth --show'), t(" 查看。")),
  h('div', { class: 'login-row' }, input, button), note, languagePicker((next) => {
    const draftKey = input.value;
    setLanguage(next);
    labelShell();
    showLogin(refused, draftKey);
  })));
  input.focus();
}

async function start() {
  try {
    state.instances = (await client.instances()).instances;
  } catch (error) {
    if (error?.status === 401) showLogin();
    else show(pageHead(t("SuperAgent 管理台")), h('div', { class: 'banner bad' }, errorText(error)));
    return;
  }
  document.querySelector('.app').classList.remove('locked');
  selectPersistedInstance();
  renderPicker();
  await loadSources();
  const savedSource = storage.getItem(SOURCE_STORE);
  if (sourceState.id) return;
  if (savedSource && sourceState.options.some(({ id }) => id === savedSource)) {
    await changeSource(savedSource, { resetRoute: false });
  } else route();
}

const SOURCE_STORE = 'superagent-console-source';
const instanceStore = () => 'superagent-console-instance' + (sourceState.id ? ':' + sourceState.id : '');

function selectPersistedInstance() {
  const saved = storage.getItem(instanceStore());
  state.instance = state.instances.find((item) => item.id === saved)?.id
    ?? state.instances.find((item) => item.isDefault)?.id ?? state.instances[0]?.id ?? null;
}

async function loadSources() {
  const picker = document.getElementById('source-picker');
  try {
    sourceState.options = (await client.sources()).sources;
    renderSourcePicker(picker);
  } catch (error) {
    if (error?.status === 403) return;
    picker.hidden = false;
    picker.replaceChildren(h('div', {},
      h('p', { class: 'muted', role: 'status' }, errorText(error)),
      h('button', { class: 'btn small', type: 'button', onclick: loadSources }, t("重试读取来源"))));
  }
}

function switchIcon(type) {
  const paths = {
    local: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4m-4 0h8"/>',
    remote: '<path d="M6 18a4 4 0 0 1-.8-7.9A6.5 6.5 0 0 1 18 9a4.5 4.5 0 0 1-.5 9H6Z"/>',
    instance: '<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
  };
  const node = svgIcon(paths[type]);
  node.setAttribute('class', 'switch-icon');
  return node;
}

function renderSourcePicker(picker = document.getElementById('source-picker')) {
  const control = createSelect({ label: t("数据来源"), value: sourceState.id,
    options: [['', t("本机")], ...sourceState.options.map(({ id, label }) => [id, label])],
    onChange: changeSource, iconFor: (id) => switchIcon(id ? 'remote' : 'local') });
  const manage = h('button', { type: 'button', class: 'icon-btn sources-manage', 'aria-label': t("管理远程来源"),
    title: t("管理远程来源"), onclick: () => openSourceManager(manage) }, switchIcon('add'));
  if (state.drawerReturn?.classList.contains('sources-manage')) state.drawerReturn = manage;
  picker.hidden = false;
  picker.replaceChildren(control.el, manage);
}

function openSourceManager(trigger) {
  const list = h('div', { class: 'source-list' });
  const status = h('p', { role: 'status', class: 'muted' });
  function listSources() {
    list.replaceChildren(...sourceState.options.map(({ id, label }) => {
      const remove = h('button', { type: 'button', class: 'btn small', onclick: () => {
        actions.replaceChildren(h('button', { type: 'button', class: 'btn small danger', onclick: async (event) => {
          event.currentTarget.disabled = true;
          try {
            sourceState.options = (await client.deleteSource(id)).sources;
            renderSourcePicker();
            if (sourceState.id === id) await changeSource('');
            else { listSources(); status.textContent = t("已移除本机连接。"); }
          } catch (err) { status.textContent = errorText(err); listSources(); }
        } }, t("确认移除")), h('button', { type: 'button', class: 'btn small', onclick: listSources }, t("取消")));
        actions.firstChild.focus();
      } }, t("移除"));
      const actions = h('div', { class: 'source-row-actions' }, remove);
      return h('div', { class: 'source-row' }, h('span', {}, switchIcon('remote'), label), actions);
    }));
  }
  const label = h('input', { required: true, maxlength: '80', autocomplete: 'off', placeholder: t("例如 测试机") });
  const sshHost = h('input', { required: true, maxlength: '253', autocomplete: 'off', placeholder: 'vika-staging' });
  const port = h('input', { type: 'number', min: '1', max: '65535', required: true, value: '3737' });
  const submit = h('button', { type: 'submit', class: 'btn primary' }, t("添加来源"));
  const form = h('form', { class: 'source-form', onsubmit: async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const saved = await client.addSource({ label: label.value, sshHost: sshHost.value, port: Number(port.value) });
      sourceState.options = saved.sources;
      renderSourcePicker();
      listSources();
      form.reset();
      status.textContent = t("已添加。可从数据来源切换。");
    } catch (err) { status.textContent = errorText(err); }
    finally { submit.disabled = false; }
  } }, h('label', {}, t("显示名称"), label), h('label', {}, t("SSH Host 别名"), sshHost), h('label', {}, t("远端管理台端口"), port), submit);
  listSources();
  openDrawer(t("远程来源"), h('div', { class: 'section' }, list, h('h3', {}, t("添加远程来源")),
    h('p', { class: 'muted' }, t("使用本机 SSH 配置中的 Host 别名。PEM 与 ProxyJump 由 OpenSSH 读取。")), form, status), trigger);
}

async function changeSource(id, { resetRoute = true } = {}) {
  const request = ++sourceState.request;
  sourceState.id = id;
  sourceState.pending = true;
  sourceState.error = null;
  sourceState.activityOnly = false;
  state.instances = [];
  state.instance = null;
  closePicker();
  updateDot('');
  renderPicker();
  if (resetRoute && location.hash !== '#/activity') history.replaceState(history.state, '', '#/activity');
  route();
  try {
    const { instances, activityOnly } = await activeClient().instances();
    if (request !== sourceState.request) return;
    state.instances = instances;
    sourceState.activityOnly = activityOnly === true;
    storage.setItem(SOURCE_STORE, id);
    selectPersistedInstance();
  } catch (error) {
    if (request !== sourceState.request) return;
    sourceState.error = error;
  } finally {
    if (request === sourceState.request) {
      sourceState.pending = false;
      renderSourcePicker();
      renderPicker();
      route();
    }
  }
}

function labelShell() {
  settingsTrigger.querySelector('span').textContent = t("系统设置");
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  document.title = t("SuperAgent 管理台");
  document.querySelector('.brand').setAttribute('aria-label', document.title);
  for (const link of document.querySelectorAll('.sidebar a[data-page]')) {
    link.querySelector('span').textContent = PAGES[link.dataset.page][0];
  }
  for (const node of [picker, pickerMenu]) node.setAttribute('aria-label', t("实例"));
}
labelShell();
window.addEventListener('console-theme-change', () => {
  if (settingsDialog.open) {
    for (const option of settingsDialog.querySelectorAll('input[name="theme"]')) {
      option.checked = option.value === document.documentElement.dataset.theme;
    }
  }
});

start();
