import { toolCallLabel } from './tool-operation.js';
import { createTraceDebug, isTurnActivity } from './trace-debug.js';
import { timelineScroll } from './timeline-scroll.js';
import { lazyDetails, rememberOpen } from './disclosure.js';
import { inputSections, inputSummary, messageMemoryExcerpts, readableText, routerInputView } from './router-input.js';
import { routerFeedback } from './router-feedback.js';
import { qualityView, ruleLabels } from './quality.js';
import { datePicker } from './quality-dates.js';
import { historyView } from './quality-history.js';
import { clearArkSession, modelSettings } from './quality-settings.js';
import { defaultDays, historyHref, historyRange, legacyQualityHref, pageRange, rangeFields, returnTaskHref, switchRange, withTask } from './quality-range.js';
import { routerReviewView } from './router-review.js';
import { createReviewCasePage, filteredReactionHint, reviewLookup } from './review-cases.js';
import { createTaskHistoryDrawer, shouldInterceptTaskHistoryClick } from './task-history-drawer.js';
import { createActivityInspector, renderHighlightedJson } from './activity-inspector.js';
import { clipPreviewText, parseInboundContent, resolveDecisionPresentation, splitReplySegments } from './activity-card.js';
import { formatTaskModelSummary, parseTaskInput, resolveTimelineStepMeta } from './task-detail.js';
import { avatarInitial } from './session-feed.js';
import { historyBannerTarget } from './conversation-history.js';
import { CONVERSATION_POLL_MS, createConversationAutoRefresh } from './conversation-refresh.js';
import { TASKS_POLL_MS, createTasksAutoRefresh } from './tasks-refresh.js';
import { renderSessionTranscript } from './session-transcript.js';
import { storage } from './storage.js';
import { effortLabel, effortSuffix, effortView, localized, language, setLanguage, t } from './i18n.js';
import { AVATAR_DECODE_WAIT_MS, AVATAR_WAIT_MS, createAvatarCache, waitBriefly } from './avatar-cache.js';

// SuperAgent console: views over one instance at a time, and the setup that adds and changes them.
// Everything is built with DOM calls; no server text is ever parsed as HTML.

import { ConsoleError, createConsoleClient } from './client.js';
import { h } from './dom.js';
import { CHANNEL_BRAND, CHANNEL_LABELS, channelCardHead, channelLabel, channelLogo, channelType, stateChip } from './channel-card.js';
import { settingsChannels } from './settings-channels.js';
import { workerProfilePanel, workerDefaultsRow, settingsRow } from './worker-profiles.js';
import { createServiceControl } from './service.js';
import { createSetupPage } from './setup.js';
import { createChannelAddPage } from './channel-add.js';
import { createInstanceNewPage } from './instance-new.js';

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
  ['deerflow', 'deerflow.svg'],
]);
const RUNTIME_LABELS = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', traex: 'TraeX', pi: 'Pi', durable: 'Durable', agy: 'Antigravity', dsh: 'DSH', qoder: 'Qoder', copilot: 'GitHub Copilot', droid: 'Factory Droid', deerflow: 'DeerFlow', volc: 'Ark' };

// The three modes are nested, not parallel: inbox queues a message that arrives while the
// model works; workers keeps that inbox and adds independent worker sessions for tasks.
// The labels are the config values (agents[].scheduler) so the console, the manifest and
// the docs name a mode the same way; what each one does goes in the description.
const SCHEDULER_TEXT = localized(() => ({
  workers: ['Workers', t("消息先进 Inbox 排队，再由独立 Worker 执行，只有这一档有后台任务")],
  inbox: ['Inbox', t("消息只排队，不派 Worker，由 Router 自己回答，没有后台任务")],
  legacy: ['Legacy', t("不排队也不派 Worker，消息直接进入正在运行的回合")],
}));
const schedulerLabel = (mode) => SCHEDULER_TEXT[mode]?.[0] ?? mode;
const TASK_STATUS = localized(() => ({
  running: [t("进行中"), 'info'], waiting: [t("等待回复"), 'warn'], queued: [t("排队中"), ''],
  done: [t("已完成"), 'ok'], blocked: [t("受阻"), 'warn'], failed: [t("失败"), 'bad'], dropped: [t("无需处理"), ''], stopped: [t("已停止"), ''],
}));
const DELIVERY_TEXT = localized(() => ({ sent: t("已发送"), queued: t("排队发送中"), uncertain: t("发送结果不确定"), blocked: t("已拦截"), failed: t("发送失败"), silent: t("不回复") }));

const state = { instances: [], instance: null, page: 'status', path: [], drawerReturn: null, timer: null, cleanup: null, seq: 0 };
function clearPageRefresh() {
  clearInterval(state.timer);
  state.timer = null;
  const cleanup = state.cleanup;
  state.cleanup = null;
  cleanup?.();
}
const REMOTE_PAGES = new Set(['activity', 'tasks', 'logs', 'openviking', 'router-review', 'task-history', 'quality']);
const sourceState = { id: '', options: [], request: 0, pending: false, error: null, activityOnly: false };
const supportsConversationView = () => !sourceState.id || !sourceState.activityOnly;
const sourceAllows = (page) => !sourceState.id || (sourceState.activityOnly ? page === 'activity' : REMOTE_PAGES.has(page));
const main = document.getElementById('main');
const picker = document.getElementById('instance');
const drawer = document.getElementById('drawer');
const backdrop = document.getElementById('drawer-backdrop');
const PAGE_FOOT_HINTS = localized(() => ({
  status: [t("点击卡片右上角链接进入对应管理页"), t("每 15 秒静默刷新")],
  tasks: [t("点击任意任务卡片展开右侧执行详情与产物"), t("每 60 秒静默刷新")],
  channels: [t("会话和消息数来自实例本地记录，只含机器人收到和发出的消息。"), t("点击渠道卡片查看会话目录")],
  openviking: [t("点击任意记录“查看详情”展开完整召回片段与输入证据"), t("OpenViking 实时同步")],
  activity: [t("点击卡片底栏“决策依据”或“执行轨迹”展开右侧审查抽屉"), t("实时同步")],
  'activity-events': [t("点击回合展开详细推理与工具调用步骤"), t("实时同步")],
}));

function resolveViewPage() {
  if (state.page === 'channels') {
    if (state.path[0] === 'new') return 'channels-new';
    if (state.path.length >= 2) return 'chat';
    if (state.path.length === 1) return 'channel-detail';
    return 'channels';
  }
  if (state.page === 'instances') return 'instances-new';
  return state.page || 'default';
}

function isPageHeadNode(node) {
  if (!(node instanceof Element)) return false;
  if (node.classList.contains('page-head')) return true;
  return node.tagName === 'DIV' && node.children.length === 1 && node.firstElementChild?.classList.contains('page-head');
}

function wrapWorkspace(viewPage, head, rest) {
  if (!head.classList.contains('page-head')) head.classList.add('page-head-slot');
  const footNote = rest.find((node) => node instanceof Element && node.classList.contains('foot-note'));
  const bodyNodes = rest.filter((node) => node !== footNote);
  const skipFoot = viewPage === 'logs' || viewPage === 'timers';
  const hasContent = bodyNodes.some((node) => node instanceof Element
    && !node.classList.contains('skeleton')
    && !node.classList.contains('banner')
    && !node.classList.contains('note-box'));
  const [leftDefault, rightDefault] = hasContent ? (PAGE_FOOT_HINTS[viewPage] ?? []) : [];
  const leftContent = footNote ? [...footNote.childNodes] : (leftDefault ? [leftDefault] : []);
  const foot = !skipFoot && (leftContent.length || rightDefault)
    ? h('footer', { class: 'page-workspace-foot' },
      h('span', { class: 'page-workspace-foot-left' }, ...leftContent),
      h('span', { class: 'page-workspace-foot-right num' }, rightDefault ?? ''))
    : null;
  const workspace = h('div', { class: 'page-workspace', 'data-view-page': viewPage || 'default' },
    h('div', { class: 'page-workspace-body' }, ...bodyNodes),
    foot);
  return [head, workspace];
}

const show = (...nodes) => {
  const flat = nodes.flat(Infinity).filter((node) => node != null && node !== false);
  const isConv = flat.some((node) => node instanceof Element && node.classList.contains('conv-workspace'));
  const isActivity = flat.length === 1 && flat[0] instanceof Element && flat[0].classList.contains('activity-shell');
  if (isConv || isActivity) {
    main.replaceChildren(...flat);
    return;
  }
  if (isPageHeadNode(flat[0])) {
    main.replaceChildren(...wrapWorkspace(resolveViewPage(), flat[0], flat.slice(1)));
    return;
  }
  main.replaceChildren(...flat);
};

function activeScrollContainer() {
  const body = main.querySelector('.page-workspace-body');
  if (body && typeof getComputedStyle === 'function') {
    const oy = getComputedStyle(body).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return body;
  }
  return null;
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

function reviewChannelLabel(source, connector) {
  if (!connector || !source || source === channelType(connector)) return channelLabel(connector || source || '');
  return (CHANNEL_LABELS[source] ?? source) + ' · ' + connector;
}

function runtimeIcon(runtime) {
  const brand = RUNTIME_BRANDS.get(runtime);
  if (!brand) return null;
  return h('span', { class: 'brand-ico', 'aria-hidden': 'true' }, h('img', { src: `/brand/${brand}`, alt: '' }));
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

const EFFORT_LEVEL_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const MODEL_EFFORT_SUFFIX = /^(.+)-(none|off|minimal|low|medium|high|xhigh|max|ultra)$/;

function splitModelEffort(modelId) {
  if (typeof modelId !== 'string' || !modelId) return null;
  const match = MODEL_EFFORT_SUFFIX.exec(modelId);
  return match ? { base: match[1], effort: match[2] } : null;
}

function inferredModelEffort(item) {
  if (!item) return '';
  if (item.effort) return item.effort;
  if (item.defaultEffort) return item.defaultEffort;
  if (item.runtime !== 'agy') return '';
  return splitModelEffort(item.model || item.resolvedModel)?.effort ?? '';
}

function modelEffortVariants(runtime, modelId, models = []) {
  if (runtime !== 'agy') return null;
  const parsed = splitModelEffort(modelId);
  if (!parsed) return null;
  const targets = new Map([[parsed.effort, modelId]]);
  for (const candidate of models) {
    const split = splitModelEffort(candidate);
    if (split && split.base === parsed.base) targets.set(split.effort, candidate);
  }
  const levels = EFFORT_LEVEL_ORDER.filter((level) => targets.has(level));
  return { active: parsed.effort, levels, targets };
}

function effortInline(item, defaultLabel = t("默认"), { compactFollow = false } = {}) {
  const modelEffort = item?.runtime === 'agy' ? splitModelEffort(item.model)?.effort : '';
  const effort = item?.effort || modelEffort;
  const fallback = inferredModelEffort(item);
  const followsRouter = (item?.effort ? item.effortSource : item?.modelSource) === 'router';
  if (effort) {
    const chip = h('span', { class: 'chip' }, effortView(effort));
    if (!followsRouter) return chip;
    return h('span', { class: 'inline-value' }, chip, compactFollow ? h('span', { class: 'muted' }, t("跟随")) : h('span', { class: 'chip' }, t("跟随 Router")));
  }
  if (fallback) {
    return h('span', { class: 'inline-value' }, h('span', { class: 'chip' }, effortView(fallback)), h('span', { class: 'muted' }, defaultLabel));
  }
  return h('span', { class: 'chip' }, defaultLabel);
}

function runtimeChip(runtime) {
  return h('span', { class: 'chip chip-brand' }, runtimeIcon(runtime), runtimeLabel(runtime));
}
function schedulerChip(mode) {
  const tone = mode === 'workers' ? ' info' : '';
  const desc = SCHEDULER_TEXT[mode]?.[1] || null;
  return h('span', { class: `chip${tone} conv-scheduler-chip`, title: desc }, schedulerLabel(mode));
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
  if (sourceState.id && state.page === 'quality' && error?.code === 'not_found') return t("该远端版本不支持质量分析，请更新远端控制台。");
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
    remote_review_unavailable: t("远端管理台暂不支持查看 IM 会话，仍可查看运行轨迹。"),
    remote_activity_only: t("这台远端的管理台只提供实时活动接口。"),
    remote_activity_focus_unavailable: t("远端只支持浏览实时轨迹和历史分页。"),
    invalid_remote_source: t("请填写有效的显示名称、SSH 别名和远端管理台端口。"),
  }[error?.code];
  if (typeof remote === 'string') return remote;
  if (error?.code === 'review_case_not_found') return t("当前实例中没有匹配的消息或任务轮次。请核对实例、消息序号或任务 ID。");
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

function pageHead(title, sub = [], actions = null, { badge = null } = {}) {
  const subs = [];
  if (badge) subs.push(badge);
  for (const item of sub) if (item) subs.push(item);
  if (sourceState.id) subs.push(sourceState.options.find((item) => item.id === sourceState.id)?.label ?? sourceState.id, t("远程只读"));
  const subEl = subs.length
    ? h('span', { class: 'conv-shell-subtitle' }, subs.flatMap((item, index) => (index ? [' · ', item] : [item])))
    : null;
  const rightEl = actions
    ? (actions instanceof Element && actions.classList.contains('head-actions')
      ? (() => { actions.classList.add('conv-shell-head-right'); return actions; })()
      : h('div', { class: 'head-actions conv-shell-head-right' }, actions))
    : null;
  return h('header', { class: 'page-head conv-shell-head' },
    h('div', { class: 'conv-shell-head-left' },
      h('h1', {}, title),
      subEl),
    rightEl);
}

function refreshButton(onclick) {
  return h('button', { class: 'conv-head-btn', type: 'button', onclick }, svgIcon(ICON_REFRESH, 'btn-icon'), h('span', {}, t("刷新")));
}

function updateWaitingBadge(count) {
  const badge = document.getElementById('nav-tasks-badge');
  if (!badge) return;
  const n = Number(count) || 0;
  badge.hidden = n <= 0;
  badge.textContent = n > 0 ? String(n) : '';
}

function loading(title) {
  if (state.page === 'activity' && !sourceState.pending && !sourceState.error && state.instance) {
    ensureActivityShell(title);
    return;
  }
  show(pageHead(title), h('div', { class: 'skeleton' }));
}

function failed(title, error) {
  if (state.page === 'activity' && !sourceState.pending && !sourceState.error && state.instance) {
    showActivity(title, [instanceName()],
      h('div', { class: 'head-actions' }, h('button', { class: 'btn', onclick: () => render() }, t("↻ 重试"))),
      h('div', { class: 'banner bad' }, errorText(error)));
    return;
  }
  show(pageHead(title, [], h('button', { class: 'btn', onclick: () => render() }, t("↻ 重试"))),
    h('div', { class: 'banner bad' }, errorText(error)));
}

function instanceName() {
  const item = state.instances.find((entry) => entry.id === state.instance);
  return item ? `${item.displayName} · ${item.id}` : state.instance;
}

// ---------------------------------------------------------------- Status

const ROUTER_STATE = localized(() => ({
  idle: ['check', t("空闲"), t("当前没有正在处理的消息"), 'ok'],
  working: ['activity', t("模型工作中"), t("正在处理消息"), 'working'],
  starting: ['activity', t("启动中"), t("实例正在启动"), 'working'],
  offline: ['alert', t("Runtime 未连接"), t("实例进程没有响应 /health"), 'offline'],
  unknown: ['alert', t("状态未知"), t("实例的 /health 没有给出可读的状态"), 'offline'],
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

function serviceState(service) {
  if (!service) return [t("无法读取"), 'warn'];
  return service.failure === 'network' || !service.reachable ? [t("不可用"), 'bad']
    : service.failure ? [t("无法读取"), 'warn']
      : SERVICE_STATE[service.status] ?? [service.status ?? t("未知"), ''];
}

function usageGroup({ runtime, status, totalTokens, primary, worker }, showSource) {
  const format = new Intl.NumberFormat(language).format;
  const label = t("本次启动用量");
  const title = h('h3', { class: 'kv-title' }, h('span', { class: 'ico usage-icon', 'aria-hidden': 'true' }),
    showSource ? `${label} · ${runtimeLabel(runtime)}` : label);
  if (totalTokens === null) {
    return h('section', { class: 'agent-usage kv-col' }, title,
      h('p', { class: 'usage-note muted' }, t("本次启动尚无可读取的用量记录。")));
  }
  const primaryTokens = primary.input + primary.output;
  const workerTokens = worker.input + worker.output;
  return h('section', { class: 'agent-usage kv-col' },
    h('div', { class: 'kv-col-head' }, title,
      h('span', { class: 'kv-title num' }, t("{0} Token", format(totalTokens)))),
    h('div', { class: 'kv-cols num' },
      h('div', {},
        kv(t("输入"), format(primary.input + worker.input)),
        kv(t("缓存命中"), format(primary.cachedInput + worker.cachedInput)),
        kv(t("输出"), format(primary.output + worker.output))),
      h('div', {},
        kv(t("请求次数"), format(primary.requests + worker.requests)),
        kv(t("主会话"), format(primaryTokens)),
        kv('Worker', format(workerTokens)))),
    status === 'partial' ? h('p', { class: 'usage-note muted' }, t("用量统计不完整，已显示可确认的用量。")) : null);
}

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
  const [iconKind, title, text, tone] = ROUTER_STATE[data.routerState] ?? ROUTER_STATE.idle;
  const heroText = data.queued > 0 ? t("{0} · {1} 条消息排队", text, data.queued) : text;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const service = serviceState(data.service);
  updateDot(stale ? 'warn' : service[1]);
  updateWaitingBadge(data.tasks?.waiting ?? 0);

  const ctx = data.context;
  const ctxPercent = ctx?.remaining != null && ctx?.contextWindow ? Math.round((ctx.remaining / ctx.contextWindow) * 100) : null;
  const ctxTone = ctxPercent != null ? (ctxPercent < 10 ? 'bad' : ctxPercent < 25 ? 'warn' : '') : '';
  const heroDotTone = tone === 'offline' ? 'bad' : tone === 'working' ? 'info' : 'ok';
  const heroSvg = iconKind === 'check' ? ICON_CHECK : iconKind === 'activity' ? ICON_ACTIVITY : ICON_ALERT;

  const tasks = data.tasks;
  const taskPanel = tasks ? h('section', { class: 'panel overview-card' },
    h('div', { class: 'panel-head' },
      h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon warn' }, svgIcon(ICON_TASKS)), h('h2', {}, t("后台任务"))),
      h('a', { class: 'link', href: '#/tasks' }, t("查看后台任务 ›"))),
    h('div', { class: 'overview-card-body' },
      h('div', { class: 'stat-row' },
        h('div', { class: 'stat' },
          h('div', { class: 'stat-top' },
            h('div', { class: 'stat-label' }, h('span', { class: 'dot ok' }), t("运行中")),
            h('span', { class: 'stat-hint' }, tasks.running ? t("执行中") : t("空闲"))),
          h('div', { class: 'stat-value num' }, tasks.running)),
        h('div', { class: 'stat' },
          h('div', { class: 'stat-top' },
            h('div', { class: 'stat-label' }, h('span', { class: 'dot warn' }), t("等待回复")),
            h('span', { class: `stat-hint ${tasks.waiting ? 'warn' : ''}`.trim() }, tasks.waiting ? t("需关注") : t("空闲"))),
          h('div', { class: `stat-value num ${tasks.waiting ? 'warn' : ''}`.trim() }, tasks.waiting))),
      tasks.waitingPreview ? h('button', {
        class: 'waiting-strip', type: 'button',
        onclick: (event) => openTask(tasks.waitingPreview.id, event.currentTarget),
      },
      h('span', { class: 'waiting-strip-id num' }, tasks.waitingPreview.id),
      h('span', { class: 'waiting-strip-title' }, tasks.waitingPreview.title),
      h('span', { class: 'waiting-strip-time num' }, time(tasks.waitingPreview.updatedAt, { date: true }))) : null),
    tasks.slots ? h('div', { class: 'slots' },
      h('div', { class: 'slots-left' }, h('span', {}, t("Worker 槽位")), h('div', { class: 'slot-bars' },
        Array.from({ length: tasks.slots.of }, (_, index) => h('i', { class: index < tasks.slots.used ? 'on' : '' })))),
      h('div', { class: 'meta num' }, h('b', {}, `${tasks.slots.used} / ${tasks.slots.of}`), h('span', {}, t("跟进预留 {0} / {1}", tasks.slots.reserved, tasks.slots.reservedOf)))) : null)
    : h('section', { class: 'panel overview-card' },
      h('div', { class: 'panel-head' }, h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon warn' }, svgIcon(ICON_TASKS)), h('h2', {}, t("后台任务")))),
      h('div', { class: 'panel-body muted' }, t("这个实例的调度模式是 {0}，没有启用 Workers。", data.instance.scheduler)));

  const { worker, agentInformation } = data;
  const runtime = data.router.runtime ?? agentInformation?.runtime;
  const usage = agentInformation?.usage ?? [];
  const coverage = !agentInformation ? t("当前实例未提供运行用量。")
    : !usage.some((entry) => entry.runtime === runtime) ? t("当前运行时未接入用量统计。") : null;
  const runtimePanel = h('section', { class: 'panel overview-card' },
    h('div', { class: 'panel-head' },
      h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon orange' }, svgIcon(ICON_CUBE)), h('h2', {}, t("Agent 信息"))),
      h('a', { class: 'link', href: '#/settings' }, t("查看设置 ›"))),
    h('div', { class: 'overview-card-body' },
      h('div', { class: `kv-cols ${worker ? '' : 'single'}`.trim() },
        h('div', { class: 'kv-col' },
          h('div', { class: 'kv-col-head' },
            h('div', { class: 'kv-title' }, h('span', { class: 'ico router' }, svgIcon(ICON_ROUTER)), 'Router'),
            h('span', { class: 'kv-role' }, t("主调度"))),
          kv('Runtime', runtimeChip(data.router.runtime)),
          kv(t("模型"), modelInline(data.router, t("默认"))),
          kv(t("推理档位"), effortInline(data.router, t("默认")))),
        worker ? h('div', { class: 'kv-col' },
          h('div', { class: 'kv-col-head' },
            h('div', { class: 'kv-title' }, h('span', { class: 'ico worker' }, svgIcon(ICON_WORKER)), t("Worker 默认")),
            h('span', { class: 'kv-role' }, t("执行器"))),
          kv('Runtime', h('span', { class: 'inline-value' }, runtimeChip(worker.runtime), worker.followsRouter ? h('span', { class: 'muted' }, t("跟随")) : null)),
          kv(t("模型"), modelInline(worker, 'CLI')),
          kv(t("推理档位"), effortInline(worker, 'CLI', { compactFollow: true })),
          worker.unavailable ? kv(t("状态"), h('span', { class: 'chip warn' }, t("暂不可用 · {0} 恢复", time(worker.unavailable.until, { date: true })))) : null) : null),
      coverage ? h('p', { class: 'kv-col usage-note muted' }, coverage) : null,
      usage.map((entry) => usageGroup(entry, usage.length > 1 || runtime !== entry.runtime))));

  const channelStatusMeta = (item) => {
    const map = { connected: [t("已连接"), 'ok'], offline: [t("实例未运行"), 'bad'], unknown: [t("未知"), 'muted'], stopped: [t("未连接"), 'warn'], reconnecting: [t("重连中"), 'warn'] };
    return map[item.state] ?? [t("未连接（{0}）", item.state), 'warn'];
  };

  show(
    pageHead(t("概览"), [instanceName(), stale ? t("最近一次成功更新 {0}", clock(data.generatedAt)) : t("{0} 更新", clock(data.generatedAt))],
      refreshButton(() => render())),
    stale ? h('div', { class: 'banner warn' }, t("刷新失败：{0} 下面是 {1} 的数据。", errorText(stale), clock(data.generatedAt))) : null,
    h('section', { class: `hero ${tone === 'working' || tone === 'offline' ? tone : ''} ${ctxPercent == null ? 'no-context' : ''}`.trim() },
      h('div', { class: 'hero-lead' },
        h('div', { class: 'hero-icon' }, svgIcon(heroSvg)),
        h('div', {},
          h('div', { class: 'hero-meta' }, t("Router 状态"), h('span', { class: `dot ${heroDotTone}` }),
            data.router.epoch ? h('span', { class: 'num' }, `Epoch ${data.router.epoch}`) : null),
          h('div', { class: 'hero-main' }, h('span', { class: 'hero-title' }, title), h('span', { class: 'hero-text' }, heroText)))),
      ctxPercent != null ? h('div', { class: 'hero-ctx' },
        h('div', { class: 'hero-ctx-head' },
          h('span', {}, t("上下文余量")),
          h('span', { class: 'num' }, h('b', {}, `${ctxPercent}%`), ' · ', t("{0} 剩余", tokens(ctx.remaining)))),
        h('div', { class: 'hero-ctx-bar', role: 'progressbar', 'aria-valuenow': String(ctxPercent), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': t("上下文余量") },
          h('div', { class: `hero-ctx-fill ${ctxTone}`.trim(), style: `width:${Math.max(0, Math.min(100, ctxPercent))}%` })),
        h('div', { class: 'hero-ctx-foot num' },
          h('span', {}, t("上一轮输入 {0}", tokens(ctx.inputTokens))),
          h('span', {}, t("窗口 {0}", tokens(ctx.contextWindow))))) : null,
      h('a', { class: 'btn', href: '#/activity' }, t("查看活动轨迹 ›"))),
    h('div', { class: 'grid-2' }, taskPanel, runtimePanel),
    h('div', { class: 'grid-2' },
      h('section', { class: 'panel overview-card' },
        h('div', { class: 'panel-head' },
          h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon' }, svgIcon(ICON_SERVER)), h('h2', {}, t("实例"))),
          h('span', { class: `chip ${service[1]}` }, h('span', { class: `dot ${service[1]}` }), service[0])),
        h('div', { class: 'overview-instance-rows' },
          kvRow(t("服务状态"), h('span', { class: 'inline-value' }, h('span', { class: `dot ${service[1]}` }),
            data.service.failure ? HEALTH_FAILURE[data.service.failure] ?? t("无法读取")
              : `${service[0]} · HTTP ${data.service.httpStatus}`)),
          kvRow(t("持续运行"), uptime(data.service.uptimeSeconds))),
        serviceControl.panel(instance)),
      h('section', { class: 'panel overview-card' },
        h('div', { class: 'panel-head' },
          h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon info' }, svgIcon(ICON_CHANNELS)), h('h2', {}, t("消息渠道"))),
          h('a', { class: 'link num', href: '#/channels' }, t("{0} / {1} 已连接 ›", connected, data.connectors.length))),
        h('div', { class: 'overview-card-body' },
          data.connectors.length ? h('div', { class: 'overview-channels-box' },
            data.connectors.map((item) => {
              const [statusLabel, statusTone] = channelStatusMeta(item);
              const sub = item.retryAt ? t("下次重试 {0}", time(item.retryAt))
                : item.account ? item.account
                  : item.primary ? t("主渠道 · {0}", channelLabel(item.id)) : t("附加渠道 · {0}", channelLabel(item.id));
              return h('a', { class: 'overview-ch-row', href: `#/channels/${encodeURIComponent(item.id)}` },
                channelLogo(item.id, 'sm'),
                h('div', { class: 'overview-ch-main' },
                  h('div', { class: 'overview-ch-title' },
                    h('span', {}, channelLabel(item.id)),
                    item.primary ? h('span', { class: 'chip' }, t("主渠道")) : null),
                  h('div', { class: 'overview-ch-sub' }, sub)),
                h('span', { class: `overview-ch-status ${statusTone}` },
                  h('span', { class: `dot ${statusTone === 'muted' ? '' : statusTone}`.trim() }),
                  statusLabel));
            })) : h('div', { class: 'empty' }, t("还没有配置消息渠道。"))),
        h('div', { class: 'panel-foot panel-foot-split' },
          h('span', {}, data.connectors.length && connected === data.connectors.length ? t("所有渠道连接正常") : t("{0} / {1} 已连接", connected, data.connectors.length)),
          h('span', { class: 'num' }, t("上次同步 {0}", clock(data.generatedAt)))))),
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

// ---------------------------------------------------------------- Router conversation

function reviewHref(kind, value, round) {
  return '#/task-history/' + [kind, value, round].filter(Boolean).map(encodeURIComponent).join('/');
}

// Activity ids and task ids are not message ids. Link each received
// message independently, including when several shared one Router turn.
function journeyHref(seq, at) {
  if (!sourceAllows('task-history') || !Number.isSafeInteger(seq) || seq<=0) return null;
  return at ? historyHref(defaultDays,{seq,at}) : reviewHref('seq',seq);
}

function journeyLink(seq,at,numbered=false) {
  const href=journeyHref(seq,at);
  return href && h('a',{class:'activity-journey',href,'data-message-seq':seq,
    'aria-label':t("打开消息 #{0} 的任务历程",seq),onclick:e=>{e.stopPropagation();interceptTaskHistoryLink(e);}},
    numbered ? '#'+seq+' · '+t("任务历程") : t("任务历程"),h('span',{'aria-hidden':'true'},' ↗'));
}

// Keep expand/collapse buttons outside the link, even on long messages.
function linkMessageBody(node,seq,at) {
  const href=journeyHref(seq,at);
  if (!href) return node;
  const text=node.matches('.bubble-body') ? node : node.querySelector('.bubble-body');
  if (!text) return node;
  const link=h('a',{class:'journey-message',href,title:t("打开消息 #{0} 的任务历程",seq)});
  if (node!==text) text.replaceWith(link);
  link.append(text);
  return node===text ? link : node;
}

function readReviewSelection() {
  const query = new URLSearchParams(location.hash.split('?')[1]);
  const connector = query.get('connector');
  const chat = query.get('chat');
  const thread = query.get('thread') || null;
  const view = thread ? 'thread' : query.get('scope') === 'main' ? 'main' : 'all';
  const message = query.get('message');
  const at = query.get('at');
  return {
    initialScope: connector && chat ? { connector, chat, thread, view } : null,
    initialChannel: query.get('channel') || '',
    initialMessage: connector && chat && /^[1-9]\d{0,15}$/.test(message || '') && /^[1-9]\d{0,15}$/.test(at || '')
      && Number.isSafeInteger(Number(message)) && Number.isSafeInteger(Number(at)) ? { seq: Number(message), at: Number(at) } : null,
  };
}

function reviewSelectionHref(scope, channel, message) {
  const query = new URLSearchParams();
  if (scope) {
    query.set('connector', scope.connector);
    query.set('chat', scope.chat);
    if (scope.view === 'thread') query.set('thread', scope.thread);
    else if (scope.view === 'main') query.set('scope', 'main');
  }
  if (channel) query.set('channel', channel);
  if (message) {
    query.set('message', message.seq);
    query.set('at', message.at);
  }
  return '#/router-review' + (query.size ? '?' + query : '');
}

function writeReviewSelection(scope, channel, message, task) {
  const hash = withTask(reviewSelectionHref(scope, channel, message), task);
  if (location.hash !== hash) history.replaceState(history.state, '', hash);
}

function conversationHref(messageSeq) {
  return messageSeq == null ? '#/activity' : `#/activity/conversation/${messageSeq}`;
}

function messageSeqFromPath(value) {
  return /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

async function renderConversation(seq) {
  const title = t("活动轨迹");
  const rawFocus = state.path[0] === 'conversation' ? state.path[1] : null;
  const focusSeq = messageSeqFromPath(rawFocus);
  const latestLink = () => h('a', { class: 'btn small', href: conversationHref() }, t("查看最新消息"));
  const apiInstance = api();
  let missingText;
  let detailsLink;
  let initialEtag = null;
  const data = rawFocus != null && focusSeq == null ? null : await (focusSeq == null
    ? apiInstance.conversationSnapshot().then((snapshot) => {
      initialEtag = snapshot.etag;
      return snapshot.data;
    })
    : apiInstance.conversation({ seq: focusSeq })
  ).catch((error) => {
    if (error.code === 'conversation_trace_unavailable') {
      missingText = t("消息 #{0} 仍有留存。用于定位的活动轨迹已不可用。", focusSeq);
      detailsLink = h('a', { class: 'btn small', href: reviewHref('seq', focusSeq) }, t("任务历程"));
    } else if (error.code === 'conversation_lookup_unavailable') {
      missingText = t("无法定位消息 #{0}。当前来源无法确认是否仍有留存。", focusSeq);
    } else throw error;
    return null;
  });
  if (seq !== state.seq) return;
  if (!data) {
    showActivity(title, [instanceName()], h('div', { class: 'head-actions' }, latestLink(), detailsLink),
      h('section', { class: 'panel empty', role: 'status' },
        missingText ?? (focusSeq == null ? t("消息序号无效。") : t("会话中未找到消息 #{0}", focusSeq))));
    return;
  }
  const rounds = [...data.rounds];
  let current = data.currentEpoch;
  activityInspector.invalidateCache();
  let filter = 'all';
  let sortDesc = true;
  let cursor = data.nextBefore;
  let loadedOlder = false;
  const expandedTexts = new Set();

  const summaryCard = h('section', { class: 'panel conv-summary' });
  const headMeta = h('span', { class: 'conv-head-meta' });
  function drawHeadMeta() {
    const parts = [h('span', {}, t("{0} 轮", rounds.length))];
    if (current != null) parts.push(h('span', { class: 'sep' }), h('span', { class: 'num' }, `Epoch ${current}`));
    headMeta.replaceChildren(...parts);
  }
  function drawSummary(snapshot) {
    const ctx = snapshot.context;
    const percent = ctx?.remaining != null && ctx?.contextWindow ? Math.round((ctx.remaining / ctx.contextWindow) * 100) : null;
    const instance = state.instances.find((item) => item.id === state.instance);
    const scheduler = instance?.scheduler ?? 'workers';
    drawHeadMeta();
    summaryCard.replaceChildren(
      h('div', { class: 'conv-summary-ctx' },
        percent != null ? h('div', { class: 'conv-ring' }, ring(percent)) : null,
        h('div', { class: 'conv-ctx-info' },
          percent != null ? [
            h('div', { class: 'conv-ctx-line' },
              h('b', {}, t("上下文余量")),
              h('span', { class: 'conv-ctx-rem num' }, t("{0} 剩余", tokens(ctx.remaining))),
              ctx.contextWindow ? h('span', { class: 'muted num' }, `· ${t("窗口 {0}", tokens(ctx.contextWindow))}`) : null),
            h('div', { class: 'conv-ctx-meta num' },
              h('span', {}, t("上一轮输入"), ' ', h('b', {}, tokens(ctx.inputTokens))),
              h('span', {}, t("{0} 采样", time(ctx.at)))),
          ] : [
            h('div', { class: 'conv-ctx-line' }, h('b', {}, t("上下文余量")), h('span', { class: 'muted' }, t("暂无余量数据"))),
            h('div', { class: 'conv-ctx-meta' }, ctx ? t("{0} 没有上报上下文窗口，暂无余量数据。", runtimeLabel(ctx.runtime)) : t("等待下一次上下文采样。")),
          ])),
      h('div', { class: 'conv-summary-div', 'aria-hidden': 'true' }),
      h('div', { class: 'conv-summary-meta' },
        h('div', { class: 'conv-summary-item' }, h('span', {}, 'Router'), runtimeChip(snapshot.router?.runtime),
          snapshot.currentEpoch != null ? h('span', { class: 'num' }, `Epoch ${snapshot.currentEpoch}`) : null),
        h('div', { class: 'conv-summary-item' }, h('span', {}, t("调度")),
          schedulerChip(scheduler))));
  }
  drawSummary(data);

  const tabs = h('div', { class: 'pill-tabs', role: 'tablist' });
  const sortBtn = h('button', { class: 'btn small', type: 'button', onclick: () => { sortDesc = !sortDesc; drawList(); } });
  const listWrap = h('div', { class: 'conv' });
  const history = h('div', {});
  const notice = h('div', { class: 'banner bad', role: 'status', hidden: true });
  const olderLabel = t("加载更早的消息");
  const olderButton = h('button', { class: 'history-link', type: 'button', onclick: loadOlder }, olderLabel);
  const olderWrap = h('div', { class: 'conv-more' }, olderButton);

  async function loadOlder() {
    if (!cursor || olderButton.disabled || seq !== state.seq) return;
    olderButton.disabled = true;
    olderButton.textContent = t("加载中…");
    notice.hidden = true;
    try {
      const page = await apiInstance.conversation({ before: cursor });
      if (seq !== state.seq) return;
      if (page.rounds.length) {
        rounds.unshift(...page.rounds);
        loadedOlder = true;
      }
      cursor = page.nextBefore;
      preserveScrollDuring(drawList);
    } catch (error) {
      if (seq !== state.seq) return;
      if (error?.status === 401) showLogin();
      else {
        notice.textContent = errorText(error);
        notice.hidden = false;
        notice.scrollIntoView?.({ block: 'nearest' });
      }
    } finally {
      olderButton.disabled = false;
      olderButton.textContent = olderLabel;
    }
  }

  function syncActiveRowState() {
    const activeDrawer = activityInspector.getActiveDrawer();
    const activeSeq = activeDrawer?.seq != null ? String(activeDrawer.seq) : null;
    for (const rowEl of listWrap.querySelectorAll('.conv-row[data-seq]')) {
      const isRowActive = activeSeq !== null && rowEl.dataset.seq === activeSeq;
      rowEl.classList.toggle('is-active', isRowActive);
      const basisBtn = rowEl.querySelector('.drawer-trigger[data-drawer-tab="basis"]');
      const traceBtn = rowEl.querySelector('.drawer-trigger[data-drawer-tab="trace"]');
      const isBasis = isRowActive && (activeDrawer.tab === 'basis' || activeDrawer.tab === 'context');
      const isTrace = isRowActive && activeDrawer.tab === 'trace';
      if (basisBtn) {
        basisBtn.classList.toggle('active', isBasis);
        basisBtn.setAttribute('aria-expanded', String(isBasis));
      }
      if (traceBtn) {
        traceBtn.classList.toggle('active', isTrace);
        traceBtn.setAttribute('aria-expanded', String(isTrace));
      }
    }
  }

  function drawList() {
    drawHeadMeta();
    const historyTarget = historyBannerTarget({ rounds, currentEpoch: current, loadedOlder });
    history.replaceChildren();
    if (focusSeq != null) {
      history.append(h('div', { class: 'history-bar' }, h('b', {}, t("已定位到消息 #{0}", focusSeq)), latestLink()));
    } else if (historyTarget) {
      history.append(h('div', { class: 'history-bar' },
        h('span', {}, h('b', {}, t("正在浏览历史会话")), h('span', { class: 'muted' },
          t(" · 最早到 {0} · {1}", time(historyTarget.at, { date: true }), runtimeLabel(historyTarget.runtime)))),
        h('button', { class: 'btn small', type: 'button', onclick: () => {
          main.dataset.page = '';
          const scroller = activeScrollContainer();
          if (scroller) scroller.scrollTop = 0;
          else window.scrollTo?.(0, 0);
          render();
        } }, t("返回当前会话"))));
    }
    const p2pCount = rounds.filter((r) => r.sourceType === 'p2p').length;
    const groupCount = rounds.filter((r) => r.sourceType === 'group').length;
    const filterItems = [
      ['all', t("全部"), rounds.length],
      ...(p2pCount ? [['p2p', t("私聊"), p2pCount]] : []),
      ...(groupCount ? [['group', t("群聊"), groupCount]] : []),
    ];
    tabs.replaceChildren(...filterItems.map(([key, label, n]) => h('button', {
      class: `pill-tab ${filter === key ? 'active' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(filter === key),
      onclick: () => { filter = key; drawList(); },
    }, label, h('span', { class: 'tab-count num' }, n))));
    sortBtn.textContent = sortDesc ? t("最新在前 ↓") : t("最早在前 ↑");
    olderButton.hidden = !cursor;
    olderButton.classList.toggle('is-down', sortDesc);

    const filtered = rounds.filter((round) => filter === 'all' || round.sourceType === filter);
    const ordered = sortDesc ? [...filtered].reverse() : filtered;
    const activeDrawer = activityInspector.getActiveDrawer();
    const nodes = [];
    let lastGroup = '';
    let lastEpoch;
    ordered.forEach((round, index) => {
      if (round.epoch != null && round.epoch !== lastEpoch && (lastEpoch !== undefined || round.epoch !== current)) {
        nodes.push(sessionDivider(round, rounds, current));
        lastGroup = '';
      }
      lastEpoch = round.epoch;
      const group = `${round.chat}|${dayLabel(round.at)}`;
      if (group !== lastGroup) {
        const [name, kind] = chatTitle(round);
        const ico = CHANNEL_BRAND.has(round.source) ? h('span', { class: 'brand-ico channel', 'aria-hidden': 'true' }, h('img', { src: `/brand/${round.source}.svg`, alt: '' })) : null;
        nodes.push(h('div', { class: 'conv-group' }, ico, sourceAllows('channels') && round.chatId && round.source
          ? h('a', { class: 'conv-chat-link', href: `#/channels/${encodeURIComponent(round.source)}/${encodeURIComponent(round.chatId)}`, title: t("查看这个会话的全部消息") }, h('b', {}, name), ' ›')
          : h('b', {}, name), h('span', { class: 'muted' }, [kind, dayLabel(round.at)].filter(Boolean).join(' · '))));
        lastGroup = group;
      }
      const prev = ordered[index - 1];
      const next = ordered[index + 1];
      const joinsPrev = round.group && prev?.group === round.group && prev.chat === round.chat;
      const joinsNext = round.group && next?.group === round.group && next.chat === round.chat;
      const openDrawerFor = (tab, triggerEl) => {
        activityInspector.openActivityDrawer({
          round,
          rounds: ordered.filter((item) => item.seq != null),
          initialTab: tab,
          triggerEl,
          onStateChange: () => { if (seq === state.seq) syncActiveRowState(); },
          onClose: () => { if (seq === state.seq) syncActiveRowState(); },
        });
        syncActiveRowState();
      };
      nodes.push(roundView(round, {
        joinsPrev,
        joinsNext,
        focused: focusSeq != null && round.seq === focusSeq,
        activeDrawer: activeDrawer?.seq === round.seq ? activeDrawer : null,
        expandedTexts,
        onOpenDrawer: openDrawerFor,
      }));
    });
    if (!ordered.length) nodes.push(h('div', { class: 'empty' }, t("还没有收到消息。")));
    if (cursor) {
      if (sortDesc) nodes.push(olderWrap);
      else nodes.unshift(olderWrap);
    }
    listWrap.replaceChildren(...nodes);
  }

  function preserveScrollDuring(updateFn) {
    const scroller = activeScrollContainer();
    const scrollTop = scroller ? scroller.scrollTop : (window.scrollY ?? 0);
    const viewportTop = scroller ? scroller.getBoundingClientRect().top : 0;
    let anchor = null;
    if (scrollTop > 8) {
      for (const rowEl of listWrap.querySelectorAll('.conv-row[data-seq]')) {
        const rect = rowEl.getBoundingClientRect();
        if (rect.bottom > viewportTop) {
          anchor = { seq: rowEl.dataset.seq, top: rect.top };
          break;
        }
      }
    }
    updateFn();
    if (anchor) {
      const nextRow = listWrap.querySelector(`.conv-row[data-seq="${anchor.seq}"]`);
      if (nextRow) {
        const delta = nextRow.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) {
          if (scroller) scroller.scrollTop += delta;
          else window.scrollBy?.(0, delta);
        }
        return;
      }
    }
    if (scrollTop > 0) {
      if (scroller) scroller.scrollTop = scrollTop;
      else window.scrollTo?.(0, scrollTop);
    }
  }

  drawList();
  showActivity(
    title,
    [instanceName(), headMeta],
    h('div', { class: 'head-actions' }, refreshButton(() => render())),
    history,
    summaryCard,
    h('section', { class: 'panel' },
      h('div', { class: 'conv-toolbar' },
        tabs,
        h('div', { class: 'conv-toolbar-right' }, sortBtn, h('span', { class: 'conv-dir-hint' }, t("左：入站消息 → 右：AI 决策与回复")))),
      notice, listWrap));
  if (focusSeq != null) {
    requestAnimationFrame(() => {
      if (seq !== state.seq) return;
      const row = listWrap.querySelector('.conv-row.focused');
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'start' });
    });
    return;
  }
  clearPageRefresh();
  const autoRefresh = createConversationAutoRefresh({
    intervalMs: CONVERSATION_POLL_MS,
    initialEtag,
    initialData: data,
    canPoll: () => seq === state.seq
      && !document.hidden
      && drawer.hidden
      && !settingsDialog?.open
      && !loadedOlder
      && !olderButton.disabled,
    fetchSnapshot: ({ ifNoneMatch }) => apiInstance.conversationSnapshot({ ifNoneMatch }),
    onUpdate: (nextData) => {
      if (seq !== state.seq) return;
      rounds.splice(0, rounds.length, ...nextData.rounds);
      current = nextData.currentEpoch;
      cursor = nextData.nextBefore;
      activityInspector.invalidateCache();
      notice.hidden = true;
      drawSummary(nextData);
      preserveScrollDuring(drawList);
    },
    onUnauthorized: () => showLogin(),
  });
  autoRefresh.start();
  state.cleanup = () => autoRefresh.stop();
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
  task: ['↗', t("交给 Worker"), 'task'],
  silent: ['○', t("不回复"), 'silent'],
  held: ['○', t("未唤醒"), 'silent'],
  reaction: ['☺', t("用表情回应"), 'reaction'],
  processing: ['◌', t("等待处理结果"), 'running'],
  queued: ['◌', t("排队中"), 'queued'],
  recorded: ['✉︎', t("已决定发送"), 'info'],
  covered: ['↳', t("合并处理"), 'covered'],
  missing: ['!', t("缺少决策记录"), 'warn'],
  unrecorded: ['?', t("缺少记录"), 'warn'],
}));

const DECISION_TAG_LABELS = localized(() => ({
  task: t("已派发"),
  processing: t("处理中"),
  pending: t("待处理"),
  queued: t("排队等待"),
  silent: t("已静默"),
  held: t("仅作上下文"),
  reaction: t("已回应"),
  covered: t("已合并"),
  recorded: t("已记录"),
  warn: t("待核查"),
}));

const DECISION_GLYPH = {
  check: '✓',
  dispatch: '↗',
  silent: '○',
  smile: '☺',
  spinner: '◌',
  clock: '◷',
  merge: '↳',
  send: '✉︎',
  error: '✕',
  warn: '!',
};

function roundDecisionMeta(round) {
  const [fallbackIcon, decisionLabel, baseTone] = DECISION[round.decision] ?? DECISION.unrecorded;
  const said = (round.replies || []).filter((reply) => !reply.reaction && reply.state !== 'silent');
  const label = round.decision === 'reply' && said.some((reply) => reply.action && reply.action !== 'message.reply')
    ? t("外发操作") : decisionLabel;
  const presentation = resolveDecisionPresentation(round);
  const icon = DECISION_GLYPH[presentation.iconKind] ?? fallbackIcon;
  return [icon, label, presentation.iconTone || baseTone];
}

function decisionIconSvg(kind) {
  if (kind === 'check') return ICON_CHECK;
  if (kind === 'dispatch') return ICON_DISPATCH;
  if (kind === 'silent') return ICON_SILENT;
  if (kind === 'smile') return ICON_SMILE;
  if (kind === 'clock') return ICON_CLOCK;
  if (kind === 'merge') return ICON_MERGE;
  if (kind === 'send') return ICON_SEND;
  if (kind === 'error') return ICON_X;
  return ICON_ALERT;
}

function renderDecisionIcon(presentation) {
  const cls = `decision-icon ${presentation.iconTone}`.trim();
  if (presentation.iconKind === 'spinner') {
    return h('span', { class: cls, 'aria-hidden': 'true' },
      h('span', { class: 'decision-spinner', 'aria-hidden': 'true' }));
  }
  return h('span', { class: cls, 'aria-hidden': 'true' },
    svgIcon(decisionIconSvg(presentation.iconKind), 'decision-ico'));
}

function renderDecisionChip(text, tone) {
  if (!text) return null;
  const isLive = tone === 'running';
  const hasDot = !isLive && tone && tone !== 'silent' && tone !== 'covered';
  return h('span', { class: `chip ${tone || ''}`.trim() },
    isLive ? h('span', { class: 'decision-live-dot', 'aria-hidden': 'true' }) : null,
    hasDot ? h('span', { class: 'decision-chip-dot', 'aria-hidden': 'true' }) : null,
    h('span', {}, text));
}

const MEDIA_BADGE_LABELS = localized(() => ({
  image: t("图片附件"),
  file: t("文件附件"),
  video: t("视频附件"),
  audio: t("语音附件"),
  sticker: t("表情附件"),
}));

function mediaBadgeIcon(kind) {
  if (kind === 'image') return ICON_IMAGE;
  if (kind === 'video') return ICON_VIDEO;
  if (kind === 'audio') return ICON_AUDIO;
  if (kind === 'sticker') return ICON_SMILE;
  return ICON_FILE;
}

function renderMediaPills(media) {
  return media.map(({ kind, count }) => {
    const baseLabel = MEDIA_BADGE_LABELS[kind] ?? MEDIA_BADGE_LABELS.file;
    const label = count > 1 ? `${baseLabel} ×${count}` : baseLabel;
    return h('span', { class: 'conv-media-pill' }, svgIcon(mediaBadgeIcon(kind), 'conv-media-ico'), h('span', {}, label));
  });
}

function renderInboundBody(round, { expandedTexts = null, roundKey = null } = {}) {
  const { media, text } = parseInboundContent(round.text, round.messageType);
  const buildPills = () => renderMediaPills(media);
  const displayText = text || (!media.length ? `[${round.messageType || t("消息")}]` : '');
  if (!displayText) {
    return h('div', { class: 'bubble-body' }, ...buildPills());
  }
  const preview = clipPreviewText(displayText, 280, 5);
  if (!preview.clipped) {
    return h('div', { class: 'bubble-body' }, ...buildPills(), displayText);
  }
  const expandKey = roundKey != null ? `in:${roundKey}` : null;
  const initialOpen = Boolean(expandedTexts && expandKey && expandedTexts.has(expandKey));
  const body = h('div', { class: 'bubble-body' });
  const paint = (open) => {
    body.replaceChildren(...buildPills(), open ? displayText : `${preview.text}…`);
  };
  paint(initialOpen);
  const toggle = h('button', {
    class: 'link-btn',
    type: 'button',
    'data-open': initialOpen ? '1' : '',
    onclick: () => {
      const open = toggle.dataset.open !== '1';
      paint(open);
      toggle.dataset.open = open ? '1' : '';
      toggle.textContent = open ? t("收起") : t("展开全文");
      if (expandedTexts && expandKey) {
        if (open) expandedTexts.add(expandKey);
        else expandedTexts.delete(expandKey);
      }
    },
  }, initialOpen ? t("收起") : t("展开全文"));
  return h('div', {}, body, toggle);
}

function paintFormattedReply(container, value, clipped = false) {
  const blocks = splitReplySegments(value);
  const nodes = blocks.map((block, index) => {
    const isLast = index === blocks.length - 1;
    if (block.type === 'fence') {
      return h('pre', { class: 'conv-reply-code' }, h('code', {}, block.value));
    }
    const inlineNodes = block.segments.map((seg) => (
      seg.type === 'code' ? h('code', { class: 'conv-inline-code' }, seg.value) : seg.value
    ));
    if (clipped && isLast) inlineNodes.push('…');
    return h('div', { class: 'conv-reply-prose' }, ...inlineNodes);
  });
  if (clipped && blocks.at(-1)?.type === 'fence') {
    nodes.push(h('div', { class: 'conv-reply-ellipsis' }, '…'));
  }
  container.replaceChildren(...nodes);
}

function renderReplyText(text, { expandedTexts = null, expandKey = null } = {}) {
  const preview = clipPreviewText(text, 480, 8);
  const body = h('div', { class: 'conv-reply-body' });
  if (!preview.clipped) {
    paintFormattedReply(body, text, false);
    return body;
  }
  const initialOpen = Boolean(expandedTexts && expandKey && expandedTexts.has(expandKey));
  paintFormattedReply(body, initialOpen ? text : preview.text, !initialOpen);
  const toggle = h('button', {
    class: 'link-btn',
    type: 'button',
    'data-open': initialOpen ? '1' : '',
    onclick: () => {
      const open = toggle.dataset.open !== '1';
      paintFormattedReply(body, open ? text : preview.text, !open);
      toggle.dataset.open = open ? '1' : '';
      toggle.textContent = open ? t("收起") : t("展开全文");
      if (expandedTexts && expandKey) {
        if (open) expandedTexts.add(expandKey);
        else expandedTexts.delete(expandKey);
      }
    },
  }, initialOpen ? t("收起") : t("展开全文"));
  return h('div', { class: 'conv-reply-wrap' }, body, toggle);
}

function renderScopeChip(round) {
  const label = round.sourceType === 'p2p' ? t("私聊")
    : round.sourceType === 'group' ? t("群聊")
      : round.sourceType === 'timer' ? t("定时任务")
        : '';
  if (!label) return null;
  const brand = CHANNEL_BRAND.has(round.source)
    ? h('span', { class: 'brand-ico channel conv-ch-ico', 'aria-hidden': 'true' }, h('img', { src: `/brand/${round.source}.svg`, alt: '' }))
    : null;
  return h('span', { class: 'conv-ch-chip' }, brand, h('span', {}, label));
}

function roundView(round, {
  joinsPrev = false, joinsNext = false, focused = false,
  activeDrawer = null, expandedTexts = null, onOpenDrawer = null,
} = {}) {
  const [, label] = roundDecisionMeta(round);
  const presentation = resolveDecisionPresentation(round);
  const said = round.replies.filter((reply) => !reply.reaction && reply.state !== 'silent');
  const reactions = round.replies.filter((reply) => reply.reaction);
  const silent = round.replies.find((reply) => reply.state === 'silent');
  const primaryTagLabel = presentation.tagKind ? DECISION_TAG_LABELS[presentation.tagKind] : null;
  const primaryTag = primaryTagLabel ? renderDecisionChip(primaryTagLabel, presentation.tagTone) : null;
  const deliveryChip = said.length
    ? renderDecisionChip(deliverySummary(said), presentation.deliveryTone || 'ok')
    : presentation.kind === 'reaction' && reactions.length && presentation.deliveryTone && presentation.deliveryTone !== 'ok'
      ? renderDecisionChip(deliverySummary(reactions), presentation.deliveryTone)
      : null;
  const actionAt = round.decidedAt ?? said[0]?.at ?? silent?.at ?? reactions[0]?.at;
  const roundKey = round.seq ?? round.id;

  const isSilentCard = presentation.isQuiet;
  const isCompactInlineCard = isSilentCard || presentation.kind === 'reaction';
  const answerTone = presentation.answerTone;

  const responseItems = said.map((reply, replyIndex) => {
    const action = DELIVERY_MODE[reply.action];
    const text = reply.action && reply.action !== 'message.reply' && action
      ? [action, reply.text].filter(Boolean).join(' · ') : reply.text || '—';
    const showStatus = said.length > 1 || reply.state !== 'sent';
    const compact = !text.includes('\n') && text.length <= 28 && showStatus;
    const expandKey = roundKey != null ? `reply:${roundKey}:${reply.outboxId ?? replyIndex}` : null;
    return compact
      ? h('div', { class: 'conv-reply-item conv-reply-item-inline' },
        renderReplyText(text, { expandedTexts, expandKey }),
        h('span', { class: `state ${reply.state}` }, DELIVERY_TEXT[reply.state] ?? reply.state))
      : h('div', { class: 'conv-reply-item' },
        renderReplyText(text, { expandedTexts, expandKey }),
        showStatus ? h('div', { class: `state ${reply.state}` }, DELIVERY_TEXT[reply.state] ?? reply.state) : null);
  });

  const statusText = silent && round.decision === 'silent' ? (silent.reason || t("判定无需回复，保持静默。"))
    : round.decision === 'processing' ? (round.started ? t("已记录模型输入，尚未找到本轮结束记录。") : t("还没有处理结果。"))
    : round.decision === 'queued' ? t("这条消息还在 Router 收件箱中排队。")
    : round.decision === 'unrecorded' ? t("这一轮已结束，但没有找到投递或决定记录。")
    : round.decision === 'covered' ? t("与相邻消息在同一决策中合并处理。")
    : (!responseItems.length && reactions.length
      ? reactions.map((reply) => [t("表情 {0}", reply.reaction), DELIVERY_TEXT[reply.state] ?? reply.state].join(' · ')).join(' · ')
      : null);

  const inlineSilentNote = isCompactInlineCard && statusText && !statusText.includes('\n') && statusText.length <= 64
    ? statusText : null;

  const responseStack = responseItems.length
    ? h('div', { class: 'ai-response-stack' }, ...responseItems)
    : (!inlineSilentNote && statusText
      ? h('div', { class: 'conv-status-note' }, statusText)
      : null);

  const execParts = [
    round.tools ? t("{0} 次工具调用", round.tools) : '',
    reactions.length && responseItems.length ? t("表情回应") : '',
  ].filter(Boolean);

  const isBasisActive = Boolean(activeDrawer && (activeDrawer.tab === 'basis' || activeDrawer.tab === 'context'));
  const isTraceActive = Boolean(activeDrawer && activeDrawer.tab === 'trace');
  const showDrawerTriggers = Boolean(round.seq != null && onOpenDrawer && !(joinsNext && round.decision === 'covered'));

  const footBar = (execParts.length || showDrawerTriggers)
    ? h('div', { class: 'decision-foot' },
      h('span', { class: 'exec-summary num' }, execParts.join(' · ')),
      showDrawerTriggers ? h('div', { class: 'conv-card-actions' },
        h('div', { class: 'drawer-triggers' },
          h('button', {
            type: 'button',
            class: `drawer-trigger${isBasisActive ? ' active' : ''}`,
            'data-drawer-tab': 'basis',
            'aria-expanded': String(isBasisActive),
            onclick: (event) => onOpenDrawer('basis', event.currentTarget),
          }, svgIcon(ICON_DOC, 'drawer-trigger-ico'), h('span', {}, t("决策依据 ›"))),
          h('button', {
            type: 'button',
            class: `drawer-trigger${isTraceActive ? ' active' : ''}`,
            'data-drawer-tab': 'trace',
            'aria-expanded': String(isTraceActive),
            onclick: (event) => onOpenDrawer('trace', event.currentTarget),
          }, svgIcon(ICON_ACTIVITY, 'drawer-trigger-ico'), h('span', {}, t("执行轨迹 ›"))))) : null)
    : null;

  const headTimeText = [
    actionAt ? time(actionAt) : '',
    round.durationMs ? duration(round.durationMs) : '',
  ].filter(Boolean).join(' · ');

  const hasAnswerBody = Boolean(round.tasks.length || responseStack);
  const isCompactCard = !hasAnswerBody;

  const right = h('div', { class: 'decision' },
    h('div', { class: `conv-answer-box ${answerTone} ${isCompactCard ? 'is-compact' : ''}`.trim(), 'data-decision-state': presentation.kind },
      h('div', { class: 'decision-head' },
        h('div', { class: 'decision-head-left' },
          renderDecisionIcon(presentation),
          h('b', { class: isSilentCard ? 'muted' : '' }, label),
          primaryTag,
          deliveryChip,
          inlineSilentNote ? h('span', { class: 'conv-silent-inline' }, `· ${inlineSilentNote}`) : null),
        headTimeText ? h('span', { class: 'when num' }, headTimeText) : null),
      round.tasks.map((task) => h('button', { class: 'task-link', type: 'button', onclick: (event) => openTask(task.id, event.currentTarget) },
        h('div', {}, h('b', {}, task.title), h('div', { class: 'task-link-meta num' }, [task.id, task.reopened === true ? t("给已有任务开启新一轮") : task.reopened === false ? t("新建 Worker") : null, runtimeLabel(task.runtime)].filter(Boolean).join(' · '))),
        taskChip(task), h('span', { class: 'muted' }, '›'))),
      responseStack));

  const senderLabel = round.sender || '—';
  const left = h('div', { class: 'incoming' },
    h('div', { class: 'incoming-head' },
      h('span', {
        class: `conv-avatar${round.sourceType === 'group' ? ' group-member' : ''}`,
        'aria-hidden': 'true',
      }, avatarInitial(senderLabel)),
      h('b', {}, senderLabel),
      renderScopeChip(round),
      round.at ? h('span', { class: 'conv-meta-sep', 'aria-hidden': 'true' }, '·') : null,
      round.at ? h('span', { class: 'when num' }, time(round.at)) : null,
      journeyLink(round.seq,round.at)),
    h('div', { class: 'incoming-body' }, linkMessageBody(renderInboundBody(round, { expandedTexts, roundKey }),round.seq,round.at)));

  const bridgeTone = presentation.bridgeTone ? ` ${presentation.bridgeTone}` : '';
  const bridge = h('div', { class: `conv-bridge${bridgeTone}`, 'aria-hidden': 'true' },
    h('span', { class: 'conv-bridge-icon' }, svgIcon(ICON_ARROW_RIGHT, 'conv-bridge-ico')));

  const grouped = joinsPrev || joinsNext;
  return h('article', {
    class: `conv-row ${isSilentCard ? 'is-silent' : ''} ${isCompactCard ? 'is-compact' : ''} ${presentation.isRunning ? 'is-running' : ''} ${grouped ? 'grouped' : ''} ${joinsPrev ? 'join-prev' : ''} ${joinsNext ? 'join-next' : ''} ${focused ? 'focused' : ''} ${activeDrawer ? 'is-active' : ''}`.trim(),
    'data-seq': round.seq != null ? String(round.seq) : null,
    'aria-current': focused ? 'location' : null,
    tabindex: focused ? '-1' : null,
    title: grouped ? t("这些消息在同一批输入或同一项决策中出现") : null,
  },
  h('div', { class: 'conv-pair-grid' }, left, bridge, right),
  footBar);
}

function taskChip(task) {
  const [text, tone] = TASK_STATUS[task.status] ?? [task.status, ''];
  return h('span', { class: `chip ${tone}` }, t("任务当前状态：{0}", text));
}

function deliverySummary(replies) {
  const state = replies[0].state;
  if (replies.every((reply) => reply.state === state)) return DELIVERY_TEXT[state] ?? state;
  return t("{0}/{1} 条已发送", replies.filter((reply) => reply.state === 'sent').length, replies.length);
}

// Long messages (cards, logs) fold to their first lines until asked.
function longText(text, limit = 480, lines = 8, { expanded = null, key = null } = {}) {
  const head = text.split('\n').slice(0, lines).join('\n');
  const short = head.length > limit ? head.slice(0, limit) : head;
  if (short === text) return h('div', { class: 'bubble-body' }, text);
  const initialOpen = Boolean(expanded && key && expanded.has(key));
  const body = h('div', { class: 'bubble-body' }, initialOpen ? text : `${short}…`);
  const toggle = h('button', {
    class: 'link-btn',
    type: 'button',
    'data-open': initialOpen ? '1' : '',
    onclick: () => {
      const open = toggle.dataset.open !== '1';
      body.textContent = open ? text : `${short}…`;
      toggle.dataset.open = open ? '1' : '';
      toggle.textContent = open ? t("收起") : t("展开全文");
      if (expanded && key) {
        if (open) expanded.add(key);
        else expanded.delete(key);
      }
    },
  }, initialOpen ? t("收起") : t("展开全文"));
  return h('div', {}, body, toggle);
}

function ring(percent) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  const circle = (cls, dash) => {
    const c = document.createElementNS(ns, 'circle');
    Object.entries({ cx: 50, cy: 50, r: 40, fill: 'none', class: cls, 'stroke-width': 9, 'stroke-linecap': 'round', transform: 'rotate(-90 50 50)', 'stroke-dasharray': dash }).forEach(([k, v]) => c.setAttribute(k, v));
    return c;
  };
  const length = 2 * Math.PI * 40;
  svg.append(circle('gauge-track', `${length} 0`), circle('gauge-arc', `${(length * percent) / 100} ${length}`));
  const label = document.createElementNS(ns, 'text');
  Object.entries({ x: 50, y: 57, 'text-anchor': 'middle', class: 'gauge-num num' }).forEach(([k, v]) => label.setAttribute(k, v));
  label.textContent = `${percent}%`;
  svg.append(label);
  return svg;
}

// ---------------------------------------------------------------- Tasks

const BOARD = localized(() => ([
  ['running', t("进行中"), ['running', 'queued'], 'info'],
  ['waiting', t("等待回复"), ['waiting'], 'warn'],
  ['done', t("已完成"), ['done'], 'ok'],
  ['other', t("其他已结束"), ['blocked', 'failed', 'dropped', 'stopped'], 'bad'],
]));

const LIVE_TASK_STATUSES = new Set(['running', 'waiting', 'queued']);
const isLiveTask = (task) => LIVE_TASK_STATUSES.has(task?.status);

const TASK_STOP_ERRORS = localized(() => ({
  api_key_required: t("配置管理台 API Key 后才能结束任务。"),
  task_already_ended: t("这个任务已经结束。"),
  tasks_disabled: t("这个实例没有启用后台任务。"),
  task_not_found: t("任务不存在，或不属于当前实例。"),
  router_unavailable: t("当前实例未运行或尚未升级，暂时无法结束任务。"),
}));

async function renderTasks(seq) {
  clearPageRefresh();
  const apiInstance = api();
  const data = await apiInstance.tasks();
  if (seq !== state.seq) return;
  let currentData = { ...data, tasks: Array.isArray(data?.tasks) ? data.tasks : [] };
  const waitingTotal = currentData.tasks.filter((task) => task.status === 'waiting').length;
  updateWaitingBadge(waitingTotal);
  if (!currentData.enabled && !currentData.tasks.length) {
    show(pageHead(t("后台任务"), [instanceName()]), h('div', { class: 'note-box' }, t("这个实例没有启用 Workers，Router 自己处理所有消息，没有后台任务。")));
    return;
  }

  let filter = 'all';
  let query = '';
  const expandedColumns = new Set();
  const countNode = h('span', {}, t("{0} 项近期任务", currentData.tasks.length));
  const tabs = h('div', { class: 'pill-tabs', role: 'tablist' });
  const search = h('input', {
    type: 'search', placeholder: t("搜索任务编号或标题…"), 'aria-label': t("搜索任务编号或标题…"),
    oninput: () => { query = search.value.trim().toLowerCase(); drawBoard(); },
  });
  const boardWrap = h('div', {});

  const bucketTasks = (source, key, statuses) => source.filter((task) => statuses.includes(task.status) || (key === 'running' && !TASK_STATUS[task.status]));

  function captureBoardFocus() {
    const active = document.activeElement;
    if (!(active instanceof Element)) return null;
    if (tabs.contains(active)) {
      const tabKey = active.closest('[data-tab-key]')?.dataset.tabKey;
      return tabKey ? { kind: 'tab', key: tabKey } : null;
    }
    if (!boardWrap.contains(active)) return null;
    const actionBtn = active.closest('.card-action-btn');
    if (actionBtn) {
      const taskId = actionBtn.closest('.card[data-task]')?.dataset.task;
      return taskId ? { kind: 'task-action', id: taskId } : null;
    }
    const card = active.closest('.card[data-task]');
    if (card) return { kind: 'task', id: card.dataset.task };
    const moreBtn = active.closest('.column-more-btn');
    if (moreBtn) {
      const colKey = moreBtn.closest('section.column[data-col-key]')?.dataset.colKey;
      return colKey ? { kind: 'col-more', key: colKey } : null;
    }
    return null;
  }

  function restoreBoardFocus(target) {
    if (!target) return;
    let el = null;
    if (target.kind === 'tab') {
      el = [...tabs.querySelectorAll('[data-tab-key]')].find((node) => node.dataset.tabKey === target.key);
    } else if (target.kind === 'task-action') {
      el = [...boardWrap.querySelectorAll('.card[data-task]')].find((node) => node.dataset.task === target.id)?.querySelector('.card-action-btn');
    } else if (target.kind === 'task') {
      el = [...boardWrap.querySelectorAll('.card[data-task]')].find((node) => node.dataset.task === target.id);
    } else if (target.kind === 'col-more') {
      el = [...boardWrap.querySelectorAll('section.column[data-col-key]')].find((node) => node.dataset.colKey === target.key)?.querySelector('.column-more-btn');
    }
    el?.focus?.({ preventScroll: true });
  }

  function drawBoard() {
    const focusTarget = captureBoardFocus();
    const prevBoard = boardWrap.querySelector('.board');
    const savedScrollLeft = prevBoard ? prevBoard.scrollLeft : 0;
    const savedScroll = new Map();
    for (const listEl of boardWrap.querySelectorAll('.column-list[data-col-key]')) {
      savedScroll.set(listEl.dataset.colKey, listEl.scrollTop);
    }
    const matched = query
      ? currentData.tasks.filter((task) => `${task.id} ${task.title} ${task.workerProfile ?? ''} ${task.requester ?? ''} ${runtimeLabel(task.runtime)} ${task.model ?? ''} ${task.question ?? ''} ${task.summary ?? ''}`.toLowerCase().includes(query))
      : currentData.tasks;
    const allCounts = Object.fromEntries(BOARD.map(([key, , statuses]) => [key, bucketTasks(currentData.tasks, key, statuses).length]));
    if (filter !== 'all' && filter !== 'done' && !allCounts[filter]) filter = 'all';
    const filterButtons = [
      ['all', null, t("全部看板 ({0})", currentData.tasks.length)],
      ...(allCounts.running ? [['running', 'info', t("进行中 ({0})", allCounts.running)]] : []),
      ...(allCounts.waiting ? [['waiting', 'warn', t("等待回复 ({0})", allCounts.waiting)]] : []),
      ['done', 'ok', t("已完成 ({0})", allCounts.done)],
      ...(allCounts.other ? [['other', 'bad', t("其他已结束 ({0})", allCounts.other)]] : []),
    ];
    tabs.replaceChildren(...filterButtons.map(([key, dotTone, label]) => h('button', {
      class: `pill-tab ${filter === key ? 'active' : ''}`, type: 'button', role: 'tab', 'data-tab-key': key, 'aria-selected': String(filter === key),
      onclick: () => { filter = key; drawBoard(); },
    }, dotTone ? h('span', { class: `dot ${dotTone}` }) : null, label)));

    const columns = BOARD.map(([key, label, statuses, tone]) => {
      if (filter !== 'all' && filter !== key) return null;
      const tasks = bucketTasks(matched, key, statuses);
      if (filter === 'all' && key === 'other' && !allCounts.other) return null;
      const subLabel = key === 'running' && currentData.slots ? t("{0}/{1} 槽位", currentData.slots.used, currentData.slots.of) : null;
      const limit = filter === 'all' && (key === 'done' || key === 'other') && !expandedColumns.has(key) ? 4 : Infinity;
      return h('section', { class: `column ${tone}`, 'data-col-key': key, 'aria-label': label },
        h('div', { class: 'column-head' },
          h('span', { class: 'column-pill' }, label),
          h('span', { class: `column-count num ${tasks.length ? '' : 'zero'}`.trim() }, tasks.length),
          subLabel ? h('span', { class: 'column-sub num' }, subLabel) : null),
        columnCards(tasks, key, limit, {
          filtered: Boolean(query),
          writable: Boolean(currentData.writable),
          onExpand: () => expandedColumns.add(key),
        }));
    }).filter(Boolean);
    const singleCol = filter !== 'all' && columns.length === 1;
    const nextBoard = h('div', { class: `board ${singleCol ? 'single-col' : ''}`.trim(), style: `--cols:${columns.length}` }, columns);
    boardWrap.replaceChildren(nextBoard);
    if (savedScrollLeft) nextBoard.scrollLeft = savedScrollLeft;
    for (const listEl of boardWrap.querySelectorAll('.column-list[data-col-key]')) {
      const top = savedScroll.get(listEl.dataset.colKey);
      if (top) listEl.scrollTop = top;
    }
    restoreBoardFocus(focusTarget);
  }

  drawBoard();
  show(
    pageHead(t("后台任务"), [instanceName(), countNode], refreshButton(() => render())),
    h('div', { class: 'filter-bar' }, tabs, h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, search)),
    boardWrap);

  const autoRefresh = createTasksAutoRefresh({
    intervalMs: TASKS_POLL_MS,
    initialData: currentData,
    canPoll: () => seq === state.seq
      && !document.hidden
      && drawer.hidden
      && !settingsDialog?.open,
    fetchSnapshot: () => apiInstance.tasks(),
    onUpdate: (nextData) => {
      if (seq !== state.seq) return;
      const nextTasks = Array.isArray(nextData?.tasks) ? nextData.tasks : [];
      const nextWaiting = nextTasks.filter((task) => task.status === 'waiting').length;
      updateWaitingBadge(nextWaiting);
      if (!nextData?.enabled && !nextTasks.length) {
        render();
        return;
      }
      currentData = { ...nextData, tasks: nextTasks };
      countNode.textContent = t("{0} 项近期任务", currentData.tasks.length);
      drawBoard();
    },
    onUnauthorized: () => { if (seq === state.seq) showLogin(); },
  });
  autoRefresh.start();
  state.cleanup = () => autoRefresh.stop();
}

function columnCards(tasks, key, limit, { filtered = false, writable = false, onExpand = null } = {}) {
  if (!tasks.length) {
    if (filtered) return h('div', { class: 'empty' }, t("没有匹配的任务"));
    if (key === 'running') {
      return h('div', { class: 'column-empty' },
        h('div', { class: 'column-empty-ico' }, svgIcon(ICON_BOLT)),
        h('b', {}, t("当前无运行中的任务")),
        h('span', {}, t("Worker 并发槽位空闲，派发新任务后将在此实时显示进度")));
    }
    return h('div', { class: 'empty' }, t("暂无"));
  }
  const list = h('div', { class: 'column-list', 'data-col-key': key },
    tasks.slice(0, limit).map((task) => taskCard(task, key, { writable })));
  if (tasks.length <= limit) return list;
  const foot = h('div', { class: 'column-foot' },
    h('button', { class: 'column-more-btn', type: 'button', onclick: () => {
      onExpand?.();
      list.append(...tasks.slice(limit).map((task) => taskCard(task, key, { writable })));
      foot.remove();
    } }, t("仅展示最近 {0} 条 · 共 {1} 项", limit, tasks.length)));
  return [list, foot];
}

function taskElapsed(task, now = Date.now()) {
  const start = task?.roundOpenedAt ?? task?.createdAt;
  const end = isLiveTask(task) ? now : (task?.endedAt ?? task?.updatedAt);
  if (start == null || end == null) return '';
  const ms = Math.max(0, end - start);
  if (ms < 60_000) return t("{0} 秒", Math.max(1, Math.round(ms / 1000)));
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return t("{0} 分钟", minutes);
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 48) return remMinutes ? t("{0} 小时 {1} 分", hours, remMinutes) : t("{0} 小时", hours);
  return t("{0} 天", Math.floor(hours / 24));
}

function taskCard(task, key, { writable = false } = {}) {
  const [statusText, statusTone] = TASK_STATUS[task.status] ?? [task.status, ''];
  const excerpt = key === 'waiting' ? (task.question || task.summary) : task.summary;
  const hasQuickStop = key === 'waiting' && writable;
  const elapsed = taskElapsed(task);
  const elapsedTitle = elapsed ? (isLiveTask(task) ? t("已耗时 {0}", elapsed) : t("耗时 {0}", elapsed)) : '';

  const headNode = h('div', { class: 'card-head' },
    h('span', { class: 'card-id num' }, task.id),
    elapsed
      ? h('span', { class: 'card-duration num', title: elapsedTitle },
        svgIcon(ICON_CLOCK, 'card-duration-ico'),
        elapsed)
      : null);

  const pills = [];
  if (key === 'running' && task.status === 'queued') {
    pills.push(h('span', { class: 'card-pill info' }, statusText));
  } else if (key === 'other') {
    pills.push(h('span', { class: `card-pill ${statusTone || ''}`.trim() }, statusText));
  }
  if (task.workerProfile) {
    pills.push(h('span', { class: 'card-pill card-pill-model info', title: task.workerProfile }, 'Profile · ', task.workerProfile));
  }
  if (task.runtime) {
    pills.push(h('span', { class: 'card-pill card-pill-runtime' }, runtimeIcon(task.runtime), h('span', {}, runtimeLabel(task.runtime))));
  }
  if (task.model) {
    pills.push(h('span', { class: 'card-pill card-pill-model num', title: task.model }, task.model));
  }

  const personNode = task.requester
    ? h('span', { class: 'card-person' },
      svgIcon(ICON_USER, 'card-person-ico'),
      h('span', { class: 'card-person-name' }, task.requester))
    : null;
  const metaNode = h('div', { class: 'card-meta' },
    personNode,
    h('span', { class: 'card-time num' }, time(task.updatedAt, { date: true })));

  const noteTone = key === 'waiting' ? 'warn' : key === 'other' ? 'bad' : '';
  const noteNode = excerpt
    ? h('p', { class: `card-note ${noteTone}`.trim(), title: excerpt }, h('span', { class: 'card-note-text' }, excerpt))
    : null;

  const actionNode = hasQuickStop
    ? h('div', { class: 'card-actions-bar' },
      h('button', {
        class: 'card-action-btn danger', type: 'button',
        onclick: (event) => {
          event.stopPropagation();
          const cardEl = event.currentTarget.closest('.card');
          openTask(task.id, cardEl, { confirmStop: true });
        },
      }, t("结束任务")))
    : null;

  const children = [
    headNode,
    h('div', { class: 'card-title' }, task.title),
    pills.length ? h('div', { class: 'card-pills' }, ...pills) : null,
    metaNode,
    noteNode,
    actionNode,
  ];
  if (hasQuickStop) {
    return h('div', {
      class: 'card', role: 'button', tabindex: '0', 'data-task': task.id,
      onclick: (event) => openTask(task.id, event.currentTarget),
      onkeydown: (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openTask(task.id, event.currentTarget);
        }
      },
    }, ...children);
  }
  return h('button', { class: 'card', type: 'button', 'data-task': task.id, onclick: (event) => openTask(task.id, event.currentTarget) }, ...children);
}

let settingsModal = null;

function openSettingsModal(title, body, trigger, kind, { dirty = () => false, busy = () => false } = {}) {
  const closeButton = h('button', { type: 'button', class: 'icon-btn', 'aria-label': t("关闭"), onclick: dismiss }, '✕');
  const modal = h('dialog', { class: 'settings-modal ' + kind, 'aria-labelledby': 'settings-modal-title' },
    h('header', { class: 'settings-modal-head' }, h('h2', { id: 'settings-modal-title' }, title), closeButton), body);
  let closing;
  function close() {
    if (settingsModal?.modal !== modal || closing) return closing;
    window.removeEventListener('beforeunload', beforeUnload);
    closeOpenSelects();
    modal.querySelector(':popover-open')?.hidePopover();
    modal.classList.add('leaving');
    // Retain native focus containment until both the surface and scrim fade out.
    closing = Promise.allSettled(modal.getAnimations().map((motion) => motion.finished)).then(() => {
      if (settingsModal?.modal === modal) settingsModal = null;
      modal.close();
      modal.remove();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
    return closing;
  }
  function dismiss() {
    if (closing) return true;
    if (busy() || (dirty() && !window.confirm(t("放弃本次编辑吗？")))) return false;
    close();
    return true;
  }
  function beforeUnload(event) {
    if (dirty() || busy()) {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  modal.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  const outside = (event) => {
    const rect = modal.getBoundingClientRect();
    return event.target === modal && (event.clientX < rect.left || event.clientX > rect.right
      || event.clientY < rect.top || event.clientY > rect.bottom);
  };
  let fromBackdrop = false;
  modal.addEventListener('pointerdown', (event) => { fromBackdrop = outside(event); });
  modal.addEventListener('click', (event) => {
    if (fromBackdrop && outside(event)) dismiss();
    fromBackdrop = false;
  });
  settingsModal = { modal, close, dismiss };
  document.body.append(modal);
  modal.showModal();
  window.addEventListener('beforeunload', beforeUnload);
  return settingsModal;
}

function openDrawer(title, body, returnFocus, size = '', { customHeader = false, onClose = null } = {}) {
  const previousClose = state.drawerOnClose;
  state.drawerOnClose = null;
  if (!drawer.hidden && previousClose) previousClose();
  state.drawerReturn = returnFocus ?? null;
  state.drawerOnClose = onClose;
  drawer.className = `drawer ${size}`.trim();
  for (const card of main.querySelectorAll('.card.selected')) card.classList.remove('selected');
  returnFocus?.classList?.add('selected');
  if (customHeader) {
    drawer.replaceChildren(body);
  } else {
    drawer.replaceChildren(
      h('div', { class: 'drawer-head' }, h('span', { id: 'drawer-title' }, title),
        h('button', { class: 'icon-btn', 'aria-label': t("关闭"), onclick: closeDrawer }, '✕')),
      body);
  }
  document.querySelector('.app').inert = true;
  drawer.hidden = false;
  backdrop.hidden = false;
  drawer.querySelector('.icon-btn')?.focus();
}

function closeDrawer() {
  if (drawer.hidden) return;
  document.querySelector('.app').inert = false;
  drawer.hidden = true;
  drawer.className = 'drawer';
  backdrop.hidden = true;
  drawer.replaceChildren();
  for (const card of main.querySelectorAll('.card.selected')) card.classList.remove('selected');
  const onClose = state.drawerOnClose;
  state.drawerOnClose = null;
  onClose?.();
  const target = state.drawerReturn;
  state.drawerReturn = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

async function openTask(taskId, card, { confirmStop = false } = {}) {
  const closeBtn = h('button', {
    class: 'icon-btn task-drawer-close',
    type: 'button',
    'aria-label': t("关闭"),
    onclick: closeDrawer,
  }, svgIcon(ICON_X, 'act-ico'));
  const headId = h('span', { class: 'task-drawer-id num' }, taskId);
  const headStatusSlot = h('span', { class: 'task-drawer-head-slot' });
  const headActionSlot = h('span', { class: 'task-drawer-head-slot' });
  const head = h('div', { class: 'task-drawer-head' },
    h('div', { class: 'task-drawer-head-left' },
      h('h2', { id: 'drawer-title' }, t("任务详情")),
      headId,
      headStatusSlot),
    h('div', { class: 'task-drawer-head-right' },
      headActionSlot,
      closeBtn));
  const contentSlot = h('div', { class: 'task-drawer-content' },
    h('div', { class: 'task-drawer-body' },
      h('div', { class: 'task-card' }, h('div', { class: 'skeleton' }))));
  const shell = h('div', { class: 'task-drawer-shell' }, head, contentSlot);
  openDrawer(t("任务详情"), shell, card, 'wide task-drawer', { customHeader: true });
  const instance = state.instance;
  const source = sourceState.id;
  const sameInstance = () => instance === state.instance && source === sourceState.id;
  const restoreDrawerFocus = (hadFocus) => {
    if (hadFocus && !shell.contains(document.activeElement)) {
      closeBtn.focus({ preventScroll: true });
    }
  };
  async function drawTask(initialConfirm = false, notice = null) {
    let task;
    try {
      task = await api().task(taskId);
    } catch (error) {
      if (sameInstance() && shell.isConnected) {
        const hadFocus = shell.contains(document.activeElement) || document.activeElement === document.body;
        headStatusSlot.replaceChildren();
        headActionSlot.replaceChildren();
        contentSlot.replaceChildren(
          h('div', { class: 'task-drawer-body' },
            notice ? h('div', { class: 'task-stop-note ok', role: 'status' }, notice) : null,
            h('div', { class: 'banner bad' }, errorText(error))));
        restoreDrawerFocus(hadFocus);
      }
      return;
    }
    if (!sameInstance() || !shell.isConnected) return;
    const hadFocus = shell.contains(document.activeElement) || document.activeElement === document.body;
    const [statusText, tone] = TASK_STATUS[task.status] ?? [task.status, ''];
    const live = isLiveTask(task);
    const local = !sourceState.id;
    const canStop = local && live && Boolean(task.writable);
    const taskEffort = task.effort || inferredModelEffort(task);
    const modelMeta = formatTaskModelSummary(task.model, taskEffort);
    let confirming = Boolean(initialConfirm && canStop);
    let stopping = false;
    let stopError = '';
    const stopArea = h('div', { class: 'task-stop-area' });

    const triggerStopBtn = local && live ? h('button', {
      class: 'btn small danger', type: 'button',
      disabled: !canStop,
      title: canStop ? t("结束这个任务") : t("配置管理台 API Key 后可在页面结束任务，或在私聊发送 /tasks stop {0}", task.id),
      onclick: () => {
        if (!canStop || stopping) return;
        stopError = '';
        confirming = !confirming;
        drawStopArea();
        if (confirming) stopArea.querySelector('[data-confirm-stop]')?.focus();
      },
    }, t("结束任务")) : null;

    async function runStop() {
      if (!canStop || stopping) return;
      stopping = true;
      stopError = '';
      drawStopArea();
      let result = t("已结束任务。请求人不会自动收到通知，未读的追加消息已交回 Router。");
      try {
        await api().stopTask(task.id, {});
      } catch (error) {
        if (error?.code !== 'task_already_ended') {
          if (!sameInstance() || !shell.isConnected) return;
          stopping = false;
          stopError = TASK_STOP_ERRORS[error?.code] ?? errorText(error);
          drawStopArea();
          return;
        }
        result = TASK_STOP_ERRORS.task_already_ended;
      }
      if (!sameInstance()) return;
      if (state.page === 'tasks' || state.page === 'status') void render();
      if (!shell.isConnected) return;
      confirming = false;
      triggerStopBtn.disabled = true;
      drawStopArea();
      await drawTask(false, result);
    }

    function drawStopArea() {
      const nodes = [];
      if (notice) nodes.push(h('div', { class: 'task-stop-note ok', role: 'status' }, notice));
      if (confirming && canStop) {
        nodes.push(h('div', { class: 'task-stop-confirm' },
          h('p', {}, t("结束后任务会移入“已停止”，不会自动通知请求人；Worker 还没读到的追加消息会交回 Router。")),
          h('div', { class: 'service-confirm-actions' },
            h('button', { class: 'btn small', type: 'button', disabled: stopping, onclick: () => { confirming = false; stopError = ''; drawStopArea(); triggerStopBtn?.focus(); } }, t("取消")),
            h('button', { class: 'btn small danger', type: 'button', disabled: stopping, 'data-confirm-stop': '1', onclick: runStop }, stopping ? t("正在结束…") : t("确认结束")))));
      } else if (local && live && !canStop) {
        nodes.push(h('div', { class: 'muted small-line' }, t("只读模式：配置 API Key 后可在此结束，或在私聊发送 "), h('span', { class: 'mono' }, `/tasks stop ${task.id}`), t("。")));
      }
      if (stopError) nodes.push(h('div', { class: 'banner bad', role: 'status' }, stopError));
      stopArea.replaceChildren(...nodes);
      stopArea.hidden = nodes.length === 0;
    }

    const overview = taskOverview(task);
    const sessionPane = h('div', { class: 'task-session-pane' });
    const panes = { overview, session: sessionPane };
    const tabs = h('div', { class: 'task-drawer-tabs', role: 'tablist', 'aria-label': t("任务详情") });
    const scrollBody = h('div', { class: 'task-drawer-body' }, overview);
    const select = (key) => {
      for (const tab of tabs.children) {
        const active = tab.dataset.key === key;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      }
      scrollBody.replaceChildren(panes[key]);
      scrollBody.scrollTop = 0;
      if (key === 'session' && !sessionPane.dataset.loaded) loadSession(task, sessionPane);
    };
    tabs.append(
      h('button', { class: 'task-drawer-tab active', type: 'button', role: 'tab', 'aria-selected': 'true', 'data-key': 'overview', onclick: () => select('overview') },
        svgIcon(ICON_DOC, 'act-tab-ico'), h('span', {}, t("概览"))),
      h('button', { class: 'task-drawer-tab', type: 'button', role: 'tab', 'aria-selected': 'false', 'data-key': 'session', onclick: () => select('session') },
        svgIcon(ICON_CHAT, 'act-tab-ico'), h('span', {}, t("Session 对话"))));
    drawStopArea();
    const drawerElapsed = taskElapsed(task);
    const roundCount = Array.isArray(task.rounds) ? task.rounds.length : 0;
    const footMetaParts = [];
    if (roundCount > 1) footMetaParts.push(t("共 {0} 轮", roundCount));
    if (task.updatedAt) footMetaParts.push(t("更新于 {0}", time(task.updatedAt, { date: true })));
    else if (task.createdAt) footMetaParts.push(t("创建于 {0}", time(task.createdAt, { date: true })));

    const metaItems = [];
    if (drawerElapsed) {
      metaItems.push(h('span', { class: 'task-meta-item num', title: live ? t("已耗时 {0}", drawerElapsed) : t("耗时 {0}", drawerElapsed) },
        svgIcon(ICON_CLOCK, 'task-meta-ico'), h('span', {}, drawerElapsed)));
    }
    if (task.requester) {
      metaItems.push(h('span', { class: 'task-meta-item' },
        svgIcon(ICON_USER, 'task-meta-ico'), h('span', {}, task.requester)));
    }
    if (task.workerProfile) {
      metaItems.push(h('span', { class: 'chip info profile-chip' }, 'Profile · ', task.workerProfile));
    }
    if (task.runtime) {
      metaItems.push(runtimeChip(task.runtime));
    }
    if (modelMeta) {
      const modelTitle = modelMeta.hasEffort && task.model ? `${t("模型")} · ${t("推理档位")}: ${effortLabel(taskEffort)}` : (task.model ? t("模型") : t("推理档位"));
      // Preserve de-duplication when the model ID already contains the level.
      const suffix = modelMeta.hasEffort ? effortSuffix(taskEffort) : '';
      metaItems.push(h('span', { class: 'task-model-pill num', title: modelTitle }, effortView(taskEffort, modelMeta.label + suffix)));
    }

    const showEvidenceLink = !sourceState.activityOnly;
    const showFooter = footMetaParts.length > 0 || showEvidenceLink;

    headId.textContent = task.id;
    headStatusSlot.replaceChildren(
      h('span', { class: `chip task-status-chip ${tone}`.trim() },
        h('span', { class: 'task-status-dot', 'aria-hidden': 'true' }),
        statusText));
    headActionSlot.replaceChildren(...(triggerStopBtn ? [triggerStopBtn] : []));

    contentSlot.replaceChildren(
      h('div', { class: 'task-drawer-hero' },
        h('h3', { class: 'task-drawer-title' }, task.title),
        metaItems.length ? h('div', { class: 'task-drawer-meta' }, ...metaItems) : null,
        stopArea),
      tabs,
      scrollBody,
      showFooter
        ? h('div', { class: 'task-drawer-foot' },
          h('div', { class: 'task-drawer-foot-meta num' }, footMetaParts.join(' · ')),
          showEvidenceLink
            ? h('div', { class: 'task-drawer-foot-actions' },
              h('a', { class: 'btn small task-evidence-link', href: reviewHref('task', task.id) },
                svgIcon(ICON_ROUTER, 'task-foot-ico'),
                h('span', {}, t("任务历程")),
                h('span', { class: 'task-link-arrow', 'aria-hidden': 'true' }, '›')))
            : null)
        : null);
    if (confirming) stopArea.querySelector('[data-confirm-stop]')?.focus();
    else restoreDrawerFocus(hadFocus);
  }
  await drawTask(confirmStop);
}

function renderTaskInputContent(rawText, fallbackText = '') {
  const { media, text } = parseTaskInput(rawText);
  const displayText = text || (!media.length ? fallbackText : '');
  return h('div', { class: 'task-request-content' },
    media.length ? h('div', { class: 'task-media-row' }, ...renderMediaPills(media)) : null,
    displayText ? h('p', { class: 'task-request-text' }, displayText) : null);
}

// A task reopened for a new round shows that round's request first; earlier
// ones fold below it.
function requestSection(task) {
  const asked = (task.inputs ?? []).filter((input) => input.role !== 'context');
  const last = task.rounds.at(-1);
  const current = last ? asked.filter((input) => input.round === last.round) : [];
  const shown = current.length ? current : asked.slice(0, 1);
  const label = current.length ? t("第 {0} 轮的请求", last.round) : t("任务请求");
  const requester = current.length ? last.requester : task.rounds.length <= 1 ? task.requester : null;
  const singleShown = shown.length === 1;
  const headMetaParts = [];
  if (requester) headMetaParts.push(t("来自 {0}", requester));
  if (singleShown && shown[0].at) headMetaParts.push(time(shown[0].at));

  const renderInputRow = (input, { showRound = false, showTime = true } = {}) => {
    const isNote = input.role === 'note';
    const showMeta = isNote || (showRound && input.round != null) || (showTime && input.at);
    return h('div', { class: 'task-request-item' },
      showMeta ? h('div', { class: 'task-request-item-meta' },
        isNote ? h('span', { class: 'task-round-badge is-note' }, t("Agent 备注")) : null,
        showRound && input.round != null ? h('span', { class: 'task-round-badge num' }, t("第 {0} 轮", input.round)) : null,
        showTime && input.at ? h('span', { class: 'task-request-when num' }, time(input.at)) : null) : null,
      renderTaskInputContent(input.text, task.title));
  };

  return h('section', { class: 'task-card task-request-card' },
    h('div', { class: 'task-card-head' },
      h('h4', {}, label),
      headMetaParts.length ? h('span', { class: 'task-card-meta num' }, headMetaParts.join(' · ')) : null),
    h('div', { class: 'task-request-list' },
      shown.length
        ? shown.map((input) => renderInputRow(input, { showRound: false, showTime: !singleShown }))
        : h('div', { class: 'task-request-item' }, renderTaskInputContent(task.request, task.title))),
    asked.length > shown.length ? h('details', { class: 'task-all-requests' },
      h('summary', {},
        h('span', { class: 'task-disclosure-caret', 'aria-hidden': 'true' }, '▸'),
        h('span', {}, t("全部请求（{0} 条）", asked.length))),
      h('div', { class: 'task-all-requests-list' },
        asked.map((input) => renderInputRow(input, { showRound: task.rounds.length > 1, showTime: true })))) : null);
}

const REPORT_DETAIL_META = localized(() => ({
  done: [t("已完成"), 'ok'],
  needs_user: [t("等待回复"), 'warn'],
  blocked: [t("受阻"), 'warn'],
  failed: [t("失败"), 'bad'],
  dropped: [t("无需处理"), ''],
  progress: [t("进展报告"), 'info'],
}));

const TIMELINE_TEXT = localized(() => ({
  'task.created': t("创建任务"),
  'task.turn_started': t("Worker 开始执行"),
  'task.turn_completed': t("Worker 完成一轮"),
  'task.reported': t("Worker 提交结果"),
  'task.reopened': t("给已有任务开启新一轮"),
  'task.ended': t("任务结束"),
  'task.runtime_switched': t("切换 Worker Runtime"),
  // Older Console servers called every settled report "delivered".
  'task.delivered': t("Router 已处理报告"),
  'task.report_settled': t("Router 已处理报告"),
  'task.report_silent': t("Router 决定不转发报告"),
  'task.report_handed_back': t("本轮输入已全部退回"),
  'task.report_sent': t("报告已发送"),
  'task.report_failed': t("报告发送失败"),
  'task.report_uncertain': t("报告发送结果不确定"),
  'task.report_queued': t("报告已加入发送队列"),
  'task.unrelayed': t("Router 未转发结果"),
}));

function renderTaskProseCard(text) {
  const body = h('div', { class: 'task-prose-body' });
  paintFormattedReply(body, text, false);
  return body;
}

function taskOverview(task) {
  const result = task.finalReport?.draft || task.draft || task.summary;
  const isRunning = task.status === 'running';
  const timelineSteps = Array.isArray(task.timeline) ? task.timeline : [];
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];

  return h('div', { class: 'task-overview' },
    task.question && task.status === 'waiting'
      ? h('section', { class: 'task-card is-waiting' },
        h('div', { class: 'task-card-head' },
          h('h4', {}, svgIcon(ICON_ALERT, 'task-card-ico'), h('span', {}, t("等待回复")))),
        renderTaskProseCard(task.question))
      : null,
    requestSection(task),
    result
      ? h('section', { class: 'task-card task-result-card' },
        h('div', { class: 'task-card-head' },
          h('h4', {}, isRunning ? t("最新进展") : t("结果")),
          task.finalReport?.at ? h('span', { class: 'task-card-meta num' }, time(task.finalReport.at)) : null),
        renderTaskProseCard(result))
      : null,
    h('section', { class: 'task-card task-timeline-card' },
      h('div', { class: 'task-card-head' },
        h('h4', {}, t("执行时间线")),
        timelineSteps.length ? h('span', { class: 'task-card-meta num' }, String(timelineSteps.length)) : null),
      timelineSteps.length
        ? h('ul', { class: 'task-timeline' }, timelineSteps.map((step, index) => {
          const { tone, detailState, active } = resolveTimelineStepMeta(step, {
            isLatest: index === timelineSteps.length - 1,
            isRunning,
          });
          const mappedDetail = detailState ? REPORT_DETAIL_META[detailState] : null;
          return h('li', { class: `task-timeline-item tone-${tone} ${active ? 'is-active' : ''}`.trim() },
            h('span', { class: 'task-timeline-main' },
              h('span', { class: 'task-timeline-label' }, TIMELINE_TEXT[step.kind] ?? step.kind),
              mappedDetail
                ? h('span', { class: `task-step-badge ${mappedDetail[1]}`.trim() }, mappedDetail[0])
                : (step.detail ? h('span', { class: 'task-timeline-detail muted' }, `· ${step.detail}`) : null)),
            h('span', { class: 'task-timeline-when num' }, time(step.at)));
        }))
        : h('div', { class: 'muted small-line' }, t("暂无记录的事件"))),
    artifacts.length
      ? h('section', { class: 'task-card task-artifacts-card' },
        h('div', { class: 'task-card-head' },
          h('h4', {}, t("产物")),
          h('span', { class: 'task-card-meta num' }, String(artifacts.length))),
        h('ul', { class: 'task-artifact-list' }, artifacts.map((item) => {
          const isUrl = /^https:\/\//.test(item);
          return h('li', { class: 'task-artifact-item' },
            svgIcon(isUrl ? ICON_DISPATCH : ICON_FILE, 'task-artifact-ico'),
            isUrl
              ? h('a', { class: 'task-artifact-link', href: item, target: '_blank', rel: 'noreferrer noopener' }, item)
              : h('span', { class: 'task-artifact-path mono' }, item));
        })))
      : null);
}

async function loadSession(task, pane) {
  pane.dataset.loaded = '1';
  pane.replaceChildren(h('div', { class: 'task-card' }, h('div', { class: 'skeleton' })));
  const instance = api();
  let data;
  try {
    data = await instance.taskSession(task.id);
  } catch (error) {
    delete pane.dataset.loaded;
    pane.replaceChildren(
      h('div', { class: 'banner bad' }, errorText(error)),
      h('div', { class: 'task-session-retry' },
        h('button', { class: 'btn small', type: 'button', onclick: () => loadSession(task, pane) },
          svgIcon(ICON_REFRESH, 'task-foot-ico'),
          h('span', {}, t("重试")))));
    return;
  }
  const head = h('div', { class: 'task-session-head' },
    h('div', { class: 'task-session-head-left' },
      h('h4', {}, 'Worker Session'),
      runtimeChip(data.runtime)),
    h('button', { class: 'btn small', type: 'button', onclick: () => loadSession(task, pane) },
      svgIcon(ICON_REFRESH, 'task-foot-ico'),
      h('span', {}, t("刷新"))));
  const notice = { none: t("这个任务还没有 Worker 会话。"), missing: t("会话记录已被清理或不在本机。"), unsupported: t("暂不支持读取 {0} 的会话记录，或记录为空。", runtimeLabel(data.runtime)) }[data.state];
  if (notice) {
    pane.replaceChildren(head, h('div', { class: 'note-box' }, notice));
    return;
  }
  pane.replaceChildren(head, renderSessionTranscript(h, data, {
    task, renderHighlightedJson, errorText,
    fetchOlder: (before) => instance.taskSession(task.id, { before }),
  }));
}

// ---------------------------------------------------------------- Instance settings

const OV_CONNECTION = localized(() => ({
  ok: [t("检查通过"), 'ok', t("服务可达，身份校验通过")], unauthorized: [t("未授权"), 'bad', t("服务可达，但身份校验没有通过")],
  unreachable: [t("连接失败"), 'bad', t("无法连接 OpenViking 服务")], error: [t("连接异常"), 'warn', t("服务可达，但状态检查失败")],
  not_configured: [t("未配置"), '', t("这个实例没有可用的 OpenViking 配置")],
}));

const ROUTER_SETTING_ERRORS = localized(() => ({
  api_key_required: t("配置管理台 API Key 后才能修改。"),
  router_settings_changed: t("设置已在别处变更。请核对最新设置后重试。"),
  router_unavailable: t("当前实例尚未提供 Router 控制。请确认实例已启动并已升级。"),
  router_result_unknown: t("暂未收到应用结果。请核对当前设置后再试。"),
  router_config_not_saved: t("没有保存调度模式。请检查实例配置或稍后重试。"),
  runtime_unavailable: t("这个 Runtime 当前无法启动。"),
  control_unavailable: t("当前管理台无法启动实例重启任务。"),
  busy: t("有实例操作正在运行，请稍后重试。"),
}));

// A wheel can move a new row under a stationary mouse. Only follow those
// pointer crossings during wheel input, never during keyboard scrolling.
function trackOptionPointer(list, activate) {
  let wheeling = false;
  function point(event) {
    const item = event.target.closest('[role=option]');
    if (event.pointerType === 'touch' || item?.parentElement !== list || item.matches('.active, [aria-disabled=true]')) return;
    activate(Array.prototype.indexOf.call(list.children, item));
  }
  list.addEventListener('pointermove', point);
  list.addEventListener('wheel', () => { wheeling = true; }, { passive: true });
  list.addEventListener('pointerover', (event) => { if (wheeling) point(event); });
  const stopWheel = () => { wheeling = false; };
  list.addEventListener('pointerleave', stopWheel);
  list.parentElement.addEventListener('keydown', stopWheel, true);
  list.parentElement.addEventListener('input', stopWheel, true);
}

// The backdrop lives in the scrollport. Never move a hit target or scroll
// the menu when the pointer crosses a partially visible row.
function highlightOption(list, item, pointer = false) {
  const previous = list.querySelector('.active');
  previous?.classList.remove('active');
  if (!item) {
    list.classList.remove('option-highlight');
    return;
  }
  item.classList.add('active');
  if (!pointer) item.scrollIntoView({ block: 'nearest' });
  // Snap after filtering or a keyboard jump past the visible rows.
  if (!previous || previous.offsetTop < list.scrollTop || previous.offsetTop >= list.scrollTop + list.clientHeight) {
    list.classList.remove('option-highlight');
  }
  if (!item.offsetHeight) return;
  list.style.setProperty('--option-y', item.offsetTop + 'px');
  list.style.setProperty('--option-height', item.offsetHeight + 'px');
  list.classList.add('option-highlight');
}

// Keep the search draft separate from the daemon's acknowledged selection.
function modelPickerControl(apply, owner = 'router') {
  const worker = owner === 'worker';
  const draft = owner === 'draft';
  const label = draft ? t("模型") : worker ? t("修改 Worker 默认模型") : t("修改 Router 模型");
  const prefix = owner + '-model-';
  const caption = h('span', { class: 'router-setting-value' });
  const trigger = h('button', {
    class: 'settings-model-btn ' + prefix + 'btn', type: 'button', disabled: true, 'aria-label': label,
    'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': prefix + 'options',
    popovertarget: prefix + 'menu',
  }, caption);
  const list = h('div', { id: prefix + 'options', role: 'listbox', 'aria-label': label });
  const search = h('input', {
    type: 'search', role: 'combobox', 'aria-autocomplete': 'list', 'aria-controls': list.id, 'aria-expanded': 'true',
    'aria-label': t("搜索模型"), placeholder: draft ? t("搜索或输入模型 ID") : t("搜索模型"),
    maxlength: draft ? 100 : null, autocomplete: 'off', spellcheck: 'false',
  });
  const empty = h('div', { class: 'muted', role: 'status' });
  const menu = h('div', { id: prefix + 'menu', class: 'settings-model-menu ' + prefix + 'menu', popover: 'auto' },
    search, list, empty, h('small', { class: 'muted' }, draft ? t("选择后点击「保存」生效。") : worker ? t("选中后自动保存，新任务生效。") : t("选中后自动保存，从下一轮生效。")));
  let snapshot;
  let matches = [];
  let active = -1;
  let keyboardIndex = -1;
  trackOptionPointer(list, (index) => highlight(index, true));
  list.addEventListener('pointerleave', () => {
    if (menu.matches(':popover-open') && active !== keyboardIndex) highlight(keyboardIndex, true);
  });

  function highlight(index, pointer = false) {
    if (!pointer) keyboardIndex = index;
    active = index;
    const item = list.children[index];
    highlightOption(list, item, pointer);
    if (!item) return search.removeAttribute('aria-activedescendant');
    search.setAttribute('aria-activedescendant', item.id);
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    const models = snapshot.models ?? [];
    const name = (id) => id || snapshot.inherited;
    matches = models.filter((id) => name(id).toLowerCase().includes(query));
    const custom = draft && query && !models.includes(search.value.trim()) ? search.value.trim() : '';
    if (custom) matches.push(custom);
    list.replaceChildren(...matches.map((id, index) => {
      const hint = custom && id === custom ? t("自定义模型") : id === snapshot.resolvedModel && id !== snapshot.model
        ? snapshot.model ? t("当前实际模型") : t("当前默认") : '';
      return h('div', {
        class: 'select-option', role: 'option', id: list.id + '-' + index,
        'aria-selected': String(id === snapshot.model), onclick: () => choose(id),
      }, h('span', { class: id ? 'mono' : '' }, name(id)), hint && h('small', { class: 'muted' }, hint), checkMark());
    }));
    list.hidden = !matches.length;
    empty.hidden = !!matches.length;
    empty.textContent = models.length ? t("未找到匹配的模型") : t("当前 Runtime 未提供可选模型。");
    highlight(matches.length ? Math.max(0, matches.indexOf(snapshot.model)) : -1);
  }

  async function choose(id) {
    if (id == null || !menu.matches(':popover-open') || trigger.disabled) return;
    menu.hidePopover();
    if (id !== snapshot.model) await apply('model', id);
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
  }

  function position() {
    const rect = trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const above = rect.top - (viewport?.offsetTop ?? 0) - 12;
    const below = (viewport?.height ?? innerHeight) + (viewport?.offsetTop ?? 0) - rect.bottom - 12;
    const up = below < 310 && above > below;
    menu.style.maxHeight = Math.max(0, up ? above : below) + 'px';
    const bounds = draft && trigger.closest('dialog').getBoundingClientRect();
    // A stable scrollbar gutter can be included in the viewport width.
    const left = viewport?.offsetLeft ?? 0;
    const edge = Math.min(document.documentElement.getBoundingClientRect().right, left + (viewport?.width ?? innerWidth));
    const right = Math.min(edge - 8, draft ? bounds.right - 12 : Infinity);
    if (draft) menu.style.width = Math.min(bounds.width - 24, Math.max(264, rect.width)) + 'px';
    menu.style.maxWidth = Math.max(0, edge - left - 16) + 'px';
    menu.style.left = Math.max(left + 8, Math.min(rect.left, right - menu.offsetWidth)) + 'px';
    menu.style.top = up ? 'auto' : rect.bottom + 5 + 'px';
    menu.style.bottom = up ? innerHeight - rect.top + 5 + 'px' : 'auto';
    menu.dataset.side = up ? 'above' : 'below';
  }

  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      trigger.click();
    }
  });
  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    search.value = '';
    delete menu.dataset.side;
    // Populate before the popover is interactive, including after a runtime switch.
    filter();
  });
  menu.addEventListener('toggle', () => {
    const open = menu.matches(':popover-open');
    trigger.setAttribute('aria-expanded', String(open));
    if (!open || !menu.isConnected) return;
    position();
    highlight(active);
    search.focus({ preventScroll: true });
    const events = new AbortController();
    const opts = { signal: events.signal };
    window.addEventListener('resize', position, opts);
    window.visualViewport?.addEventListener('resize', position, opts);
    document.addEventListener('scroll', (event) => {
      if (menu.contains(event.target)) return;
      if (draft) position();
      else menu.hidePopover();
    }, { ...opts, capture: true });
    menu.addEventListener('beforetoggle', () => events.abort(), { once: true });
  });
  search.addEventListener('input', filter);
  search.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Tab') { menu.hidePopover(); trigger.focus(); return; }
    if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') { menu.hidePopover(); trigger.focus(); }
    else if (event.key === 'Enter') void choose(matches[active]);
    else if (matches.length) highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
  });
  return {
    nodes: [trigger, menu],
    sync(shown, editable, content) {
      snapshot = shown;
      if (menu.matches(':popover-open')) {
        if (draft) filter();
        else menu.hidePopover();
      }
      caption.replaceChildren(content ?? modelInline(shown, t("Runtime 默认")));
      trigger.setAttribute('aria-description', caption.textContent);
      trigger.disabled = !editable;
    },
  };
}

function schedulerChoiceField(label, options, initial, onChange, note) {
  const group = h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': label });
  let cursor = Math.max(0, options.findIndex(([id]) => id === initial));
  const buttons = options.map(([id, name, hint], index) => h('button', {
    type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(id === initial),
    tabindex: index === cursor ? '0' : '-1', onclick: () => choose(index),
  }, h('span', { class: 'setup-mark' }),
    h('span', { class: 'setup-option-text' }, h('b', {}, name), h('small', {}, hint))));
  group.append(...buttons);
  function choose(index) {
    buttons[cursor].tabIndex = -1;
    cursor = index;
    buttons[index].tabIndex = 0;
    buttons[index].focus();
    buttons.forEach((button, i) => button.setAttribute('aria-checked', String(i === index)));
    onChange(options[index][0]);
  }
  group.addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    choose(event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (cursor + step + buttons.length) % buttons.length);
  });
  return h('fieldset', { class: 'router-choice-field' }, h('legend', {}, label),
    h('p', { class: 'router-change-note muted' }, note), group);
}

async function followRestart(client, id, form, feedback, refresh) {
  for (let step = 0; step < 120 && form.isConnected; step++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!form.isConnected) return;
    let data;
    try { data = await client.service.read(); } catch { continue; }
    if (data.job?.id !== id || data.job.status === 'running') continue;
    const succeeded = data.job.status === 'succeeded';
    feedback.classList.add(succeeded ? 'ok' : 'bad');
    feedback.textContent = succeeded ? t("实例已重启。") : t("配置已保存，但实例重启失败。请在概览查看任务结果和实例日志。");
    if (succeeded && form.isConnected) void refresh?.();
    return;
  }
  if (form.isConnected) feedback.textContent = t("配置已保存。请到概览查看重启进度。");
}

function routerSettingsPanel(data, initialRouter, client, onChange, firstRequest) {
  const fallback = { writable: false, restartAvailable: false, configuredScheduler: data.scheduler, live: null };
  let current = fallback;
  let busy = false;
  let syncSeq = 0;
  const headSub = h('span', { class: 'router-head-sub', role: 'status' });
  const runtimePicker = createSelect({ label: 'Router Runtime', options: [], iconFor: runtimeIcon,
    onChange: id => quickApply('runtime', id) });
  const effortGroup = h('div', { class: 'settings-effort' });
  const schedulerGroup = h('div', { class: 'router-pill-wrap', role: 'group', 'aria-label': t("调度模式") });
  const modelPicker = modelPickerControl(quickApply);
  const status = h('div', { class: 'router-inline-status', role: 'status' });
  let checking = true;

  const schedulerNote = h('span', { class: 'scheduler-note muted' });
  const panel = h('div', {},
    h('div', { class: 'settings-scheduler' },
      h('h2', {}, t("调度模式")), schedulerGroup, schedulerNote,
      h('a', { class: 'link', href: '#/tasks' }, t("查看任务 ›"))),
    h('div', { class: 'settings-columns', 'aria-hidden': 'true' },
      [t("运行设置"), 'Runtime', t("模型"), t("推理档位")].map((name) => h('span', {}, name))),
    settingsRow(h('div', { class: 'router-row-title' }, h('h2', {}, t("Router 设置")), headSub),
      runtimePicker.el, modelPicker.nodes, effortGroup),
    status);

  async function quickApply(key, value) {
    const live = current.live;
    if (!current.writable || !live || busy) return;
    const seq = ++syncSeq;
    busy = true;
    status.className = 'router-inline-status';
    status.textContent = t("正在应用…");
    draw();
    let failed = false;
    try {
      const result = await client.updateRouter({ command: key, value, generation: live.generation, revision: live.revision });
      if (seq !== syncSeq) return;
      current = { ...current, live: result.settings };
      status.className = `router-inline-status ${result.ok ? 'ok' : 'bad'}`;
      status.textContent = routerFeedback(key, value, result);
    } catch (error) {
      if (seq !== syncSeq) return;
      failed = true;
      status.className = 'router-inline-status bad';
      status.textContent = ROUTER_SETTING_ERRORS[error.code] ?? errorText(error);
    } finally {
      busy = false;
      draw();
    }
    if (failed) void refresh({ preserveStatus: true });
  }

  function draw(initialWorker) {
    const { live, writable, restartAvailable, configuredScheduler } = current;
    const shown = live ?? initialRouter;
    const canEdit = Boolean(writable && live && !busy);
    const readOnly = current !== fallback && !writable;
    headSub.textContent = checking ? t("正在检查 Router 控制…")
      : writable && live ? t("选择后自动保存") : readOnly ? t("只读") : '';

    const runtimeIds = live?.runtimes?.length
      ? live.runtimes
      : [...new Set([shown.runtime, ...data.runtimes.filter((item) => item.available).map((item) => item.id)].filter(Boolean))];
    runtimePicker.setOptions(runtimeIds.map(id => [id, runtimeLabel(id)]), shown.runtime);
    runtimePicker.setDisabled(!canEdit);

    const activeEffort = shown.effort || shown.defaultEffort || '';
    const suffixVariants = !live?.efforts?.length
      ? modelEffortVariants(shown.runtime, shown.model || shown.resolvedModel, live?.models ?? [])
      : null;
    if (live?.efforts?.length || activeEffort || suffixVariants) {
      // Some CLIs encode effort in the model ID. Preserve that command and
      // allow pinning the displayed default when no explicit effort is set.
      const variants = activeEffort ? null : suffixVariants;
      const levels = variants?.levels ?? (live?.efforts?.length ? live.efforts : [activeEffort]);
      const effort = createSelect({
        label: t("推理档位"), value: variants?.active ?? (shown.effort || ''), placeholder: effortLabel(activeEffort),
        renderLabel: (text, level) => effortView(level || activeEffort, text),
        options: levels.map(level => {
          const target = variants?.targets.get(level);
          return [level, effortLabel(level), { hint: target, disabled: !!variants && !target }];
        }),
        onChange: level => variants ? quickApply('model', variants.targets.get(level)) : quickApply('effort', level),
      });
      effort.setDisabled(!canEdit);
      effortGroup.replaceChildren(effort.el);
    } else {
      effortGroup.replaceChildren(h('span', { class: 'muted' }, '—'));
    }

    const activeScheduler = live?.scheduler ?? configuredScheduler;
    // Widest first: Workers contains Inbox, so the row reads as a range rather than
    // three equal alternatives.
    schedulerNote.textContent = SCHEDULER_TEXT[activeScheduler]?.[1] ?? '';
    const schedulerChoices = activeScheduler === 'legacy' || configuredScheduler === 'legacy'
      ? ['workers', 'inbox', 'legacy']
      : ['workers', 'inbox'];
    schedulerGroup.replaceChildren(...schedulerChoices.map((mode) => {
      const active = mode === activeScheduler;
      return h('button', {
        type: 'button',
        class: `router-pill ${active ? 'active info' : ''}`.trim(),
        'aria-pressed': String(active),
        'aria-haspopup': 'dialog',
        title: SCHEDULER_TEXT[mode]?.[1],
        disabled: !writable || !restartAvailable || busy,
        onclick: (event) => editScheduler(mode, event.currentTarget),
      }, schedulerLabel(mode));
    }));
    if (live && live.scheduler !== configuredScheduler) {
      schedulerGroup.append(h('span', { class: 'chip warn' }, t("待生效：{0}", schedulerLabel(configuredScheduler))));
    }

    modelPicker.sync(shown, canEdit);
    // Share the existing access notice with Workers instead of inserting a row between controls.
    onChange(shown, activeScheduler, busy, initialWorker, readOnly);
  }

  async function refresh({ preserveStatus = false, initial } = {}) {
    const seq = ++syncSeq;
    try {
      const next = await (initial ?? client.routerControls());
      if (seq !== syncSeq || !panel.isConnected) return;
      checking = false;
      current = next;
      // The bundled row belongs to this read only, never to a later Router edit.
      const { initialWorker, ...live } = next.live ?? {};
      if (initialWorker) current = { ...next, live };
      draw(initial ? (next.writable && initialWorker) || null : undefined);
      const sharedAccess = (current.live?.scheduler ?? current.configuredScheduler) === 'workers';
      const unavailable = !current.writable ? (sharedAccess ? '' : t("要修改 Router 设置，请在运行管理台的机器上执行 ovsa console auth，再用 API key 登录。启用后，管理台会隐藏 SSH 远程来源。"))
        : !current.live ? t("暂时无法读取运行中的 Router。请确认实例已启动并已升级。")
          : '';
      if (!preserveStatus || unavailable) {
        status.className = 'router-inline-status';
        status.textContent = unavailable;
      }
    } catch (error) {
      if (seq !== syncSeq || !panel.isConnected) return;
      checking = false;
      if (initial) draw(null);
      if (!preserveStatus) {
        status.className = 'router-inline-status bad';
        status.textContent = errorText(error);
      }
    }
  }

  function editScheduler(preset, triggerEl) {
    const title = t("切换 Router 调度模式");
    const label = t("目标调度模式");
    const options = Object.entries(SCHEDULER_TEXT).map(([id, [name, description]]) => [id, name, description]);
    const initial = current.configuredScheduler;
    const hint = t("切换会重启当前实例。Inbox 和 Legacy 都没有后台任务，切回 Workers 才能继续调度。");
    const feedback = h('p', { class: 'router-change-feedback', role: 'status' });
    const startValue = preset && options.some(([id]) => id === preset) ? preset : initial;
    let value = options.some(([id]) => id === startValue) ? startValue : '';
    const choice = schedulerChoiceField(label, options, startValue, (id) => { value = id; describe(); }, hint);
    const submit = h('button', { class: 'btn primary', type: 'submit' }, t("保存并重启"));
    const form = h('form', { class: 'router-change', onsubmit: apply },
      h('div', { class: 'scheduler-body' }, choice),
      feedback, h('div', { class: 'router-change-actions worker-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => modal.dismiss() }, t("关闭")), submit));
    const canRetryRestart = current.live && current.live.scheduler !== initial;
    function describe() {
      submit.disabled = !value || (value === initial && !canRetryRestart);
    }
    describe();
    const modal = openSettingsModal(title, form, triggerEl, 'scheduler-modal');

    async function apply(event) {
      event.preventDefault();
      if (submit.disabled || !value) return;
      submit.disabled = choice.disabled = true;
      feedback.className = 'router-change-feedback';
      feedback.textContent = t("正在保存配置并启动重启…");
      try {
        const { job } = await client.updateScheduler({ scheduler: value, expected: initial });
        syncSeq++;
        current = { ...current, configuredScheduler: value };
        draw();
        feedback.textContent = t("配置已保存，正在重启实例…");
        await followRestart(client, job.id, form, feedback, refresh);
      } catch (error) {
        feedback.classList.add('bad');
        feedback.textContent = ROUTER_SETTING_ERRORS[error.code] ?? errorText(error);
        if (form.isConnected) void refresh({ preserveStatus: true });
      }
    }
  }

  draw();
  void refresh({ initial: firstRequest });
  function updateFallback(router) {
    if (current.live || busy) return;
    initialRouter = router;
    draw();
  }
  return { panel, updateFallback };
}

// Scope reading positions to the current instance list, without persisting profile data.
const workerPositions = new WeakMap();
const runtimeExpansion = new WeakMap();

async function renderSettings(seq) {
  const client = api();
  const instance = state.instances.find((item) => item.id === state.instance);
  const unread = () => h('span', { class: 'muted' }, t("暂无数据"));
  // Size neutral placeholders from the translated labels, never from a prior visit.
  const pending = (size, style = 'chip') => h('span', { class: style + ' settings-pending',
    role: 'status', 'aria-label': t("检测中…"), 'data-size': size });
  const service = pending(t("就绪"));
  const connection = pending(t("检查通过"));
  connection.append(h('span', {}, t("检测中…")));
  const source = pending(t("本机"), 'muted');
  const primaryStatus = h('span', {}, pending(t("已连接")));
  const channel = instance?.channel ? channelInline(instance.channel) : h('span', {});
  const fact = (label, ...values) => h('div', { class: 'settings-fact' }, h('span', { class: 'muted' }, label), values);
  const links = h('div', { class: 'panel-head-links' },
    h('a', { class: 'link', href: '#/openviking' }, t("记忆 ›")),
    h('a', { class: 'link', href: '#/channels' }, t("渠道 ›")));
  const summary = h('section', { class: 'settings-summary', 'aria-label': t("基本信息") },
    h('div', { class: 'settings-line', role: 'group', 'aria-label': t("记忆与消息渠道") },
      fact('SuperAgent', service), fact('OpenViking', source, connection), fact(t("主渠道"), channel, primaryStatus), links));
  const paths = h('div', { id: 'instance-paths', class: 'settings-line', hidden: true });
  const details = disclosure(t("实例详情"), paths);
  details.disabled = true;
  links.append(details);
  summary.append(paths);
  const placeholder = h('div', { class: 'skeleton' });
  const flow = h('div', { class: 'settings-flow' }, summary, placeholder);
  show(pageHead(t("实例设置"), [], h('a', { class: 'btn', href: '#/setup',
    title: t("点“修改实例”或在终端运行 ovsa setup 修改实例配置。") }, t("修改实例")), { badge: instanceName() }), flow);

  // Paint each independent result as it arrives. Never reuse stale editable controls.
  const active = () => seq === state.seq && flow.isConnected;
  // Start independent reads together. The page may close, or runtime may fail,
  // before the panels attach their own error handlers to these promises.
  const firstRouter = client.routerControls({ settings: 1 });
  const firstProfiles = instance?.scheduler === 'workers' ? client.workerProfiles() : null;
  firstRouter.catch(() => {});
  firstProfiles?.catch(() => {});
  let statusData;
  const statusRequest = client.status().catch(() => null).then(status => {
    if (!active()) return;
    statusData = status;
    if (status?.tasks) updateWaitingBadge(status.tasks.waiting);
    const [label, tone] = serviceState(status?.service);
    service.removeAttribute('aria-label');
    service.removeAttribute('data-size');
    service.className = 'chip ' + tone;
    service.title = t("服务状态");
    service.textContent = label;
  });
  client.openviking({ view: 'connection' }).catch(() => null).then(ov => {
    if (!active()) return;
    const conn = ov && (OV_CONNECTION[ov.state] ?? [t("未知"), '', '']);
    connection.replaceWith(conn ? h('span', { class: 'chip ' + conn[1], title: conn[2] }, conn[0]) : unread());
  });
  let data;
  try { data = await client.runtime({ defer: 1 }); }
  catch (error) {
    if (!active()) return;
    details.remove();
    source.remove();
    channel.remove();
    primaryStatus.replaceWith(unread());
    placeholder.replaceWith(h('div', { class: 'banner bad' }, errorText(error)));
    return;
  }
  if (!active()) return;
  const initialRouter = statusData?.router ?? data.router;
  let workerBase = statusData?.worker ?? data.worker;
  const basics = data.basics;
  const ovSource = basics.ov === 'local' ? t("本机") : basics.ov === 'remote' ? t("远程") : '';
  if (ovSource) source.replaceWith(h('span', {}, ovSource));
  else source.remove();
  if (data.channel !== instance?.channel) channel.replaceWith(channelInline(data.channel));
  const soul = { openviking: t("Soul 存于 OpenViking"), file: t("Soul 存于本地文件"), default: t("默认 Soul") }[basics.soul.kind];
  const runtimeList = h('div', { class: 'runtime-check' });
  const runtimeAlert = h('span', { class: 'chip warn', role: 'status', hidden: true });
  const runtimeCount = document.createTextNode('');
  let detectionFailed = false;
  const profiles = workerProfilePanel({ client, data, firstProfiles, position: workerPositions.get(instance), runtimeLabel, runtimeChip, runtimeIcon, openSettingsModal,
    createSelect, createPicker: modelPickerControl,
    render, errors: ROUTER_SETTING_ERRORS, errorText, onSettings: syncDefaults });
  let stopSizing;
  state.cleanup = () => {
    stopSizing?.();
    const position = profiles.readingPosition();
    if (instance && position) workerPositions.set(instance, position);
  };
  const defaults = workerDefaultsRow({ client, data, createSelect, runtimeLabel, runtimeIcon, runtimeChip, onDefaults: showDefaults, modelInline, effortInline, createPicker: modelPickerControl,
    editDefaults: profiles.editDefaults, errors: ROUTER_SETTING_ERRORS, errorText });
  let workerView, latestRouter;
  let waitingForRouter = true;
  let firstWorker;
  function showDefaults(next) {
    profiles.showDefaults(next);
    warnUnavailable(next.router.runtime, next.runtime || next.router.runtime);
  }
  function warnUnavailable(router, worker) {
    if (data.availabilityPending) return;
    const missing = [...new Set([router, worker])].filter(id =>
      id && !data.runtimes.some(item => item.id === id && item.available));
    runtimeAlert.hidden = !missing.length;
    runtimeAlert.textContent = missing.length ? t("{0}（不可启动）", missing.map(runtimeLabel).join(' / ')) : '';
  }
  function syncDefaults(updated, expected) {
    if (updated && defaults.acceptSlots(updated, expected)) return;
    const { router, busy } = workerView;
    const settings = busy || waitingForRouter ? null : profiles.settings;
    const bundle = settings && firstWorker;
    if (settings || busy || !router) firstWorker = null;
    defaults.sync(router && resolveWorker(router), router, settings, bundle);
  }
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
  function syncRelated(routerState, mode, busy, initialWorker, readOnly) {
    if (initialWorker !== undefined) {
      waitingForRouter = false;
      firstWorker = initialWorker;
    }
    latestRouter = routerState;
    workerView = { router: mode === 'workers' ? routerState : null, busy };
    drawAvailability(routerState);
    profiles.sync(mode, resolveWorker(routerState)?.runtime, routerState, readOnly);
    syncDefaults();
  }
  function drawAvailability(routerState) {
    // Give automatic sizing the full grid even while availability is in flight.
    const pending = data.availabilityPending;
    if (!pending) runtimeCount.textContent = t("{0} / {1} 可用", data.runtimes.filter(item => item.available).length, data.runtimes.length);
    const runtimeId = routerState.runtime;
    warnUnavailable(runtimeId, workerView.router && resolveWorker(routerState)?.runtime);
    runtimeList.replaceChildren(...data.runtimes.map(({ id, available }) => {
      const state = detectionFailed ? t("暂无数据") : pending ? t("检测中…") : available ? t("可启动") : t("不可启动");
      const active = id === runtimeId;
      return h('div', { class: pending ? 'runtime-pending' : 'runtime-item' + (available ? ' available' : ''), title: state },
        logo(id, 'xs'), h('span', { class: 'runtime-check-name' }, runtimeLabel(id)),
        h('span', { class: 'runtime-health' }, h('span', { class: 'runtime-state', 'aria-hidden': 'true' }),
          state, active && h('span', { class: 'chip info' }, t("当前"))));
    }));
  }

  function disclosure(label, content) {
    return h('button', { type: 'button', class: 'link settings-toggle', 'aria-controls': content.id,
      'aria-expanded': 'false', onclick(event) {
        content.hidden = !content.hidden;
        event.currentTarget.setAttribute('aria-expanded', String(!content.hidden));
      } }, label, chevronIcon());
  }
  paths.append(
    fact(t("显示名称"), h('b', {}, basics.displayName)),
    fact(t("角色"), soul, basics.soul.uri && h('span', { class: 'mono' }, basics.soul.uri)),
    fact(t("工作区"), basics.defaultWorkspace ? t("实例默认工作区") : h('span', { class: 'mono' }, basics.workspace ?? '—')));
  details.disabled = false;

  const checks = h('div', { id: 'runtime-checks', hidden: true },
    h('div', { class: 'runtime-help muted' }, t("“可启动”只说明本机找得到程序或配置，不代表已登录。")),
    runtimeList);
  const runtimePanel = h('section', { class: 'runtime-summary' },
    h('div', { class: 'runtime-heading' },
      h('h2', {}, t("本机 Runtime 检测")),
      h('span', { class: 'muted num inline-value' }, runtimeCount),
      runtimeAlert,
      disclosure(t("详情"), checks)),
    checks);

  const router = routerSettingsPanel(data, initialRouter, client, syncRelated, firstRouter);
  if (data.availabilityPending) {
    runtimeCount.textContent = t("检测中…");
    // A late PATH check may update the list, never the editable settings or focus.
    client.runtime({ flags: 1 }).then(result => {
      if (!active()) return;
      if (!Array.isArray(result.runtimes)) throw new ConsoleError(200, 'malformed');
      const flags = new Map(result.runtimes.map(item => [item?.id, item?.available]));
      if (data.runtimes.some(item => typeof flags.get(item.id) !== 'boolean')) {
        throw new ConsoleError(200, 'malformed');
      }
      data.runtimes = data.runtimes.map(item => ({ ...item, available: flags.get(item.id) }));
      data.availabilityPending = false;
      drawAvailability(latestRouter);
      profiles.refreshAvailability();
      defaults.refreshAvailability();
    }).catch(error => {
      if (!active()) return;
      detectionFailed = true;
      drawAvailability(latestRouter);
      runtimeCount.textContent = t("暂无数据");
      runtimeAlert.hidden = false;
      runtimeAlert.textContent = errorText(error);
    });
  }
  const execution = h('section', { class: 'settings-execution', 'aria-label': t("运行设置") }, router.panel, defaults.panel);
  placeholder.replaceWith(execution, profiles.panel, runtimePanel);
  stopSizing = sizeRuntimeChecks(instance, flow, summary, execution, profiles.panel, checks);
  statusRequest.then(async () => {
    if (!active()) return;
    if (statusData?.worker) workerBase = statusData.worker;
    if (statusData?.router && statusData.router !== initialRouter) router.updateFallback(statusData.router);
    const channelData = statusData ?? await client.channels().catch(() => null);
    if (!active()) return;
    const { primary, others } = settingsChannels(data, channelData);
    primaryStatus.replaceWith(primary?.state ? connectorChip(primary) : unread());
    if (others.length) links.before(fact(t("其他渠道"), h('div', { class: 'settings-channels' },
      others.map((item) => h('span', { class: 'inline-value' },
        channelInline(channelType(item.id), channelLabel(item.id)),
        item.state ? connectorChip(item) : null)))));
  });
}

// Reserve reading space for the selected profile. A deliberate choice wins until
// the instance list is replaced; automatic sizing is local to the live page.
function sizeRuntimeChecks(instance, flow, summary, execution, profiles, checks) {
  const viewport = flow.closest('.page-workspace-body');
  const toggle = flow.querySelector('[aria-controls="runtime-checks"]');
  const heading = toggle.parentElement;
  const runtimePanel = checks.parentElement;
  let frame;
  function setOpen(open) {
    checks.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }
  function fit() {
    if (!flow.isConnected) return stop();
    if (runtimeExpansion.has(instance)) return;
    const reader = profiles.hidden ? null : profiles.querySelector('.role-instruction-scroll');
    const loading = !profiles.hidden && !profiles.querySelector(':scope > :not(.role-access)');
    // Measure the actual rows (including wrapped labels) before the next paint.
    checks.hidden = false;
    const fits = viewport.scrollHeight <= viewport.clientHeight + 1;
    // While roles load, allow for the role header, description and model rows.
    // As soon as the reader exists its actual height is authoritative.
    const minReader = 260;
    const spare = profiles.clientHeight - minReader;
    // Until the selected role arrives, the description and skills may add several
    // lines. In that band leave the boundary unpainted, not a guessed open state.
    const pendingRole = loading && fits;
    const uncertain = pendingRole && spare >= 180 && spare < 360;
    runtimePanel.classList.toggle('runtime-sizing', uncertain);
    // Read-only profiles have no instruction reader. Keep the same space for their list.
    const readOnly = !profiles.hidden && !reader && profiles.querySelector('.role-view');
    const room = pendingRole || readOnly ? spare >= 360 : !reader || reader.clientHeight >= minReader;
    setOpen(fits && room);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(fit);
  }
  const resize = new ResizeObserver(schedule);
  const changes = new MutationObserver(() => {
    if (runtimePanel.classList.contains('runtime-sizing')) fit();
    else schedule();
  });
  function stop() {
    cancelAnimationFrame(frame);
    resize.disconnect();
    changes.disconnect();
  }
  toggle.addEventListener('click', () => {
    runtimePanel.classList.remove('runtime-sizing');
    if (instance) runtimeExpansion.set(instance, !checks.hidden);
    stop();
  });
  if (runtimeExpansion.has(instance)) setOpen(runtimeExpansion.get(instance));
  else {
    for (const el of [viewport, summary, execution, profiles, heading]) resize.observe(el);
    changes.observe(profiles, { childList: true, subtree: true });
    changes.observe(checks, { childList: true, subtree: true });
    fit();
  }
  return stop;
}

// ---------------------------------------------------------------- Channels
// Three levels: every channel as a card, one channel's chats, one chat's messages.

async function renderChannels(seq) {
  const [source, chat] = state.path;
  if (source === 'new' && !chat) return channelAddPage.render();
  if (chat) return renderChat(seq, source, chat);
  if (source) return renderChannel(seq, source);
  return renderChannelList(seq);
}

function chatsBySource(chats, source) {
  return chats.filter((chat) => (chat.source ?? 'lark') === source);
}

async function renderChannelList(seq) {
  const cacheKey = larkCacheKey();
  const knownConnectors = state.instances.find((entry) => entry.id === state.instance)?.connectors;
  const mayHaveLark = !Array.isArray(knownConnectors) || knownConnectors.some((id) => channelType(id) === 'lark');
  const startLarkRead = () => {
    const p = api().lark().then((profile) => {
      larkCache.setProfile(cacheKey, profile);
      return profile;
    });
    p.catch(() => {});
    return p;
  };
  let larkPromise = mayHaveLark ? startLarkRead() : null;
  const [channels, chats] = await Promise.allSettled([api().channels(), api().chats()]);
  if (seq !== state.seq) return;
  if (channels.status === 'rejected') throw channels.reason;
  const data = channels.value;
  const hasLark = data.connectors.some((item) => channelType(item.id) === 'lark');
  let lark = hasLark ? larkCache.getProfile(cacheKey) : null;
  let larkSettled = !hasLark;
  if (hasLark) {
    if (!larkPromise) larkPromise = startLarkRead();
    const resolved = await waitBriefly(larkPromise.then(
      (profile) => ({ ok: true, profile }),
      () => ({ ok: false, profile: null }),
    ));
    if (seq !== state.seq) return;
    if (resolved) {
      larkSettled = true;
      if (resolved.ok) lark = resolved.profile;
    }
    if (lark?.bot?.avatar && !larkCache.hasFreshAvatar(avatarCacheKey(null))) {
      await waitBriefly(preloadAvatar(null), AVATAR_DECODE_WAIT_MS);
      if (seq !== state.seq) return;
    }
  }
  const sources = chats.status === 'fulfilled' ? chats.value.sources ?? {} : null;
  const connected = data.connectors.filter((item) => item.state === 'connected').length;
  const stat = (label, value) => h('div', { class: 'ch-stat' }, h('small', {}, label), h('span', { class: 'num' }, value ?? '—'));
  const heads = new Map();
  show(
    pageHead(t("消息渠道"), [instanceName(), t("{0} 个渠道", data.connectors.length), t("{0} 个已连接", connected)],
      h('a', { class: 'btn primary', href: '#/channels/new' }, svgIcon(ICON_PLUS, 'btn-icon'), t("添加渠道"))),
    data.reachable && !data.failure ? null : h('div', { class: 'banner bad' }, t("实例的 /health 读不到，下面的连接状态无法确认。")),
    chats.status === 'rejected' ? h('div', { class: 'banner warn' }, t("会话统计读取失败：{0}", errorText(chats.reason))) : null,
    h('div', { class: 'channel-grid' }, data.connectors.map((item) => {
      const stats = sources?.[item.id];
      const head = h('div', { class: 'channel-card-head' },
        ...channelCardHead(item, data.displayName, channelType(item.id) === 'lark' ? lark : null, avatarImg));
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
  if (!hasLark || larkSettled) return;
  let fresh = null;
  try { fresh = await larkPromise; } catch { return; }
  if (seq !== state.seq) return;
  if (fresh?.bot?.avatar && !larkCache.hasFreshAvatar(avatarCacheKey(null))) {
    await waitBriefly(preloadAvatar(null), AVATAR_DECODE_WAIT_MS);
    if (seq !== state.seq) return;
  }
  for (const item of data.connectors) {
    if (channelType(item.id) !== 'lark') continue;
    heads.get(item.id)?.replaceChildren(...channelCardHead(item, data.displayName, fresh, avatarImg));
  }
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
  const cacheKey = larkCacheKey();
  const isLark = source === 'lark';
  const larkPromise = isLark
    ? api().lark().then((profile) => {
      larkCache.setProfile(cacheKey, profile);
      return profile;
    })
    : null;
  larkPromise?.catch(() => {});
  const [channels, chats] = await Promise.allSettled([api().channels(), api().chats()]);
  if (seq !== state.seq) return;
  if (channels.status === 'rejected') throw channels.reason;
  const connector = channels.value.connectors.find((item) => item.id === source);
  const label = channelLabel(source);
  if (!connector) {
    show(pageHead(label, [instanceName()], h('a', { class: 'btn', href: '#/channels' }, t("‹ 全部渠道"))),
      h('div', { class: 'note-box' }, t("这个实例没有配置这个渠道。")));
    return;
  }
  const local = chats.status === 'fulfilled' ? chatsBySource(chats.value.chats, source) : [];
  let lark = isLark ? larkCache.getProfile(cacheKey) : null;
  let larkSettled = !isLark;
  if (isLark) {
    const resolved = await waitBriefly(larkPromise.then(
      (profile) => ({ ok: true, profile }),
      (error) => ({ ok: false, error }),
    ));
    if (seq !== state.seq) return;
    if (resolved) {
      larkSettled = true;
      lark = resolved.ok ? resolved.profile : { error: resolved.error };
    }
    if (lark?.bot?.avatar && !larkCache.hasFreshAvatar(avatarCacheKey(null))) {
      await waitBriefly(preloadAvatar(null), AVATAR_DECODE_WAIT_MS);
      if (seq !== state.seq) return;
    }
  }
  let filter = 'all';
  let query = '';
  const profile = h('div', {});
  const tabs = h('div', { class: 'pill-tabs', role: 'tablist' });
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
      class: `pill-tab ${filter === key ? 'active' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(filter === key),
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
      h('div', { class: 'panel-toolbar' }, tabs, h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, search)),
      list, foot));
  drawProfile();
  draw();
  if (!isLark || larkSettled) return;
  try { lark = await larkPromise; } catch (error) { lark = { error }; }
  if (seq !== state.seq) return;
  if (lark?.bot?.avatar && !larkCache.hasFreshAvatar(avatarCacheKey(null))) {
    await waitBriefly(preloadAvatar(null), AVATAR_DECODE_WAIT_MS);
    if (seq !== state.seq) return;
  }
  drawProfile();
  draw();
}

const LARK_READ = localized(() => ({
  forbidden: t("机器人没有读取群列表的权限，请在飞书开放平台给应用开通 im:chat:readonly 并发布。"),
  failed: t("查询飞书失败，稍后刷新重试。"),
  unknown: t("这个实例没有配置 lark-cli profile，读不到机器人资料。"),
}));

// Cached Lark profiles and decoded avatar blob URLs (TTL-bounded) so refreshes
// paint directly with the ready bitmap instead of flashing blank <img> frames.
function decodeImageSrc(src) {
  if (typeof Image === 'undefined') return Promise.resolve();
  const probe = new Image();
  probe.src = src;
  return typeof probe.decode === 'function' ? probe.decode().catch(() => {}) : Promise.resolve();
}

const larkCache = createAvatarCache({ decode: decodeImageSrc });

function larkCacheKey() {
  return `${sourceState.id ?? ''}/${state.instance ?? ''}`;
}

function avatarCacheKey(chatId) {
  return `${sourceState.id ?? ''}/${state.instance ?? ''}/${chatId ?? ''}`;
}

function preloadAvatar(chatId) {
  return larkCache.preload(avatarCacheKey(chatId), () => api().larkAvatar(chatId));
}

function avatarImg(chatId, fallback) {
  const cached = larkCache.getAvatar(avatarCacheKey(chatId));
  if (cached) {
    const img = h('img', { alt: '', src: cached.src });
    if (!cached.fresh) {
      preloadAvatar(chatId).then((src) => {
        if (img.isConnected && src && img.src !== src) img.src = src;
      }, () => {});
    }
    return img;
  }
  const placeholder = fallback instanceof Node ? fallback : h('span', {}, fallback);
  preloadAvatar(chatId).then((src) => {
    if (!placeholder.isConnected) return;
    placeholder.replaceWith(h('img', { alt: '', src }));
  }, () => {});
  return placeholder;
}

async function renderChat(seq, source, chatId, before = null, previous = []) {
  const data = await api().chat(chatId, { before });
  if (seq !== state.seq) return;
  const messages = [...data.messages, ...previous];
  const label = CHANNEL_LABELS[source] ?? source;
  const name = chatName(data);
  const thread = h('div', { class: 'thread' });
  if (data.nextBefore) {
    thread.append(h('div', { class: 'more' }, h('button', { class: 'btn small', onclick: () => {
      const keep = thread.scrollHeight - thread.scrollTop;
      renderChat(seq, source, chatId, data.nextBefore, messages).then(() => {
        const next = main.querySelector('.thread');
        if (next) next.scrollTop = next.scrollHeight - keep;
      });
    } }, t("加载更早的消息"))));
  }
  let lastDay = '';
  for (const message of messages) {
    const day = dayLabel(message.at);
    if (day !== lastDay) { thread.append(h('div', { class: 'day-sep' }, h('span', {}, day))); lastDay = day; }
    thread.append(messageView(message, data.botName, source));
  }
  if (!messages.length) thread.append(h('div', { class: 'empty' }, t("还没有消息记录。")));
  show(
    pageHead(name, [h('a', { class: 'crumb', href: '#/channels' }, t("消息渠道")),
      h('a', { class: 'crumb', href: `#/channels/${encodeURIComponent(source)}` }, label), CHAT_TYPES[data.type] ?? t("会话")],
    h('div', { class: 'head-actions' },
      refreshButton(() => render()),
      h('a', { class: 'btn', href: `#/channels/${encodeURIComponent(source)}` }, t("‹ 返回{0}", label)))),
    h('div', { class: 'grid-side chat-layout' },
      h('section', { class: 'panel' }, thread),
      h('aside', {},
        h('section', { class: 'panel overview-card' },
          h('div', { class: 'panel-head' },
            h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon info' }, svgIcon(ICON_CHAT)), h('h2', {}, t("会话信息")))),
          h('div', { class: 'memory-card-box' },
            kvRow(t("类型"), CHAT_TYPES[data.type] ?? '—'),
            data.type === 'p2p' && data.peer ? kvRow(t("对方"), data.peer) : null,
            kvRow(t("收到的消息"), h('span', { class: 'num' }, t("{0} 条", data.received))),
            kvRow(t("会话 ID"), h('span', { class: 'version-pill small-id', title: data.id }, data.id))),
          h('div', { class: 'panel-foot' }, t("只含机器人收到和发出的消息，来自实例本地记录。机器人加入前或没收到的消息不在这里。"))))));
  if (!before) thread.scrollTop = thread.scrollHeight;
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

// ---------------------------------------------------------------- OpenViking

// The memory page: what the instance stored in OpenViking (the mirrored
// conversation, mail, meeting notes), where its persona comes from, and the
// memory the daemon attached to each of the latest lines.
const count = (value, unit) => (value == null ? t("读取不到") : `${Number(value).toLocaleString(language)} ${unit}`);
const RECALL_STATE = localized(() => ({
  unknown: [t("未记录召回状态"), '', t("记录中缺少自动召回状态。")],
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
  const [label, tone] = RECALL_STATE[row.search] ?? RECALL_STATE.unknown;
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

function memoryExcerpt(item) {
  return h('section', { class: 'memory-input-excerpt' },
    h('header', {}, h('h4', {}, item.kind === 'recall' ? t("自动召回块") : item.who === 'sender'
      ? t("消息发送者的偏好") : t("实例所有者的偏好"))),
    item.clipped && h('p', { class: 'memory-excerpt-note' }, t("仅显示留存的部分正文。")),
    item.uri && memoryUri(item.uri),
    item.text ? [readableText(h, item.text),
      h('details', { class: 'prompt-raw' }, h('summary', {}, t("原始片段")), h('pre', { class: 'memory-preview' }, item.text))]
      : h('p', { class: 'muted' }, t("这条轨迹没有保留记忆正文。")));
}

function openMemoryRecord(row, button) {
  const hits = row.hits.map((hit) => h('div', { class: 'memory-hit' },
    h('div', { class: 'memory-hit-meta' },
      hit.category ? h('span', { class: 'chip' }, hit.category) : null,
      h('span', { class: 'muted' }, t("相关度 {0}", hit.score.toFixed(2)))),
    memoryUri(hit.uri)));
  const excerpts = h('div', { class: 'memory-excerpt-body' });
  const canLocate = row.seq != null;
  openDrawer(t("消息记忆详情"), h('div', {},
    h('div', { class: 'drawer-title' }, h('h3', {}, row.from ? `${row.from} · ${memoryChat(row)}` : memoryChat(row)),
      h('div', { class: 'muted' }, [time(row.at, { date: true }), CHANNEL_LABELS[row.source] || row.source].filter(Boolean).join(' · '))),
    h('div', { class: 'section' }, h('h4', {}, t("本条消息附带的偏好文件")),
      kv(t("实例所有者的偏好"), preferenceFileCount(row.ownerFiles)), kv(t("消息发送者的偏好"), preferenceFileCount(row.senderFiles))),
    h('div', { class: 'section' }, h('h4', {}, t("自动召回")), memoryRecallChip(row),
      hits.length ? hits : h('p', { class: 'muted' }, RECALL_STATE[row.search]?.[2] ?? t("没有可显示的命中项。"))),
    canLocate && h('div', { class: 'section' },
      h('div', { class: 'memory-excerpt-meta' }, h('h4', {}, t("留存的记忆正文")),
        h('a', { class: 'btn small', href: reviewHref('seq', row.seq) }, t("任务历程"))),
      excerpts)),
  button, 'medium');
  if (!canLocate) return;
  const client = api();
  void loadMemoryDetails(excerpts, () => client.reviewCase({ seq: row.seq }), ({ anchor, router }) => {
    const inputs = router.observed.flatMap((record) => {
      if (!['agent.turn_started', 'agent.steered'].includes(record.kind) || !record.input?.text) return [];
      const blocks = messageMemoryExcerpts(record.input.text, anchor);
      return blocks.length ? [{ record, blocks }] : [];
    });
    if (!inputs.length) return h('p', { class: 'muted' }, t("这条轨迹没有保留记忆正文。"));
    const hasSenderText = inputs.some(({ blocks }) => blocks.some((item) => item.kind === 'preferences' && item.who === 'sender' && item.text));
    return [
      row.senderFiles > 0 && !hasSenderText && h('p', { class: 'muted' }, t("这条轨迹没有留存发送者偏好的正文。")),
      ...inputs.flatMap(({ record, blocks }) => [
        h('div', { class: 'memory-excerpt-meta' },
          h('a', { class: 'btn small', href: memoryInputUrl({ seq: row.seq, id: record.id }) }, t("定位原始输入"))),
        ...blocks.map(memoryExcerpt),
      ]),
    ];
  });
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
    void loadMemoryDetails(body, () => client.memoryInput(row.id), ({ excerpts }) => excerpts.map(memoryExcerpt));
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
  if (!records.length) return h('div', { class: 'empty' }, t("暂时没有记忆附带记录。"));
  const input = h('input', { type: 'search', placeholder: t("搜索发送人或会话"), 'aria-label': t("搜索发送人或会话") });
  const select = (label, all, options) => createSelect({
    label,
    className: 'select-sm',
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

// Fewer pending lines are the few seconds before the next idle sync.
const SYNC_BACKLOG_ROWS = 100;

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
  const panel = (icon, tone, title, action, ...rows) => {
    const content = rows.flat().filter(Boolean);
    const body = content.length && content.every((node) => node.classList?.contains('list-row'))
      ? h('div', { class: 'memory-card-box' }, content)
      : content;
    return h('section', { class: 'panel overview-card' },
      h('div', { class: 'panel-head' },
        h('div', { class: 'panel-head-title' }, h('span', { class: `panel-icon ${tone}`.trim() }, svgIcon(icon)), h('h2', {}, title)),
        action),
      body);
  };
  const link = (label, handler, attrs = {}) => h('button', {
    class: 'memory-link', type: 'button', 'aria-haspopup': 'dialog', onclick: (event) => handler(event.currentTarget), ...attrs,
  }, label);
  const syncFields = () => sync ? [
    kvRow(t("已同步"), h('span', { class: 'num' }, count(sync.synced, t("条消息")))),
    kvRow(t("其中已归档"), h('span', { class: 'num' }, count(sync.archived, t("条")))),
    kvRow(t("本地待同步"), h('span', { class: 'num' }, count(sync.pending, t("条")))),
  ] : h('div', { class: 'panel-body muted' }, t("还没有同步记录"));
  const showSync = (button) => openDrawer(t("会话同步"), h('div', { class: 'section' }, syncFields(),
    sync?.skipped ? kvRow(t("换库前的对话（没有补进新库）"), h('span', { class: 'num' }, count(sync.skipped, t("条")))) : null,
    sync ? kvRow(t("上次归档"), sync.archivedAt ? time(sync.archivedAt, { date: true }) : t("暂无时间记录")) : null), button);
  // A backlog being written to OV (after a switch that takes the history
  // along, or an outage): new lines queue behind it, so their memory waits too.
  const backlog = sync?.pending >= SYNC_BACKLOG_ROWS
    ? h('div', { class: 'banner' }, t("OV 同步中，还差 {0} 条。补完之前，新消息的记忆也会晚到；对话本身不受影响。", Number(sync.pending).toLocaleString(language)))
    : null;
  const soulSource = () => soul.uri ? h('code', { class: 'version-pill' }, soul.uri) : t("默认位置");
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
    pageHead(t("记忆"), [t("{0} 从 OpenViking 取了什么、存了什么", instanceName())],
      h('span', { class: `chip ${conn[1]}` }, h('span', { class: `dot ${conn[1]}`.trim() }), conn[0])),
    conn[2] ? h('div', { class: `banner ${conn[1] === 'bad' ? 'bad' : ''}` }, conn[2]) : null,
    backlog,
    h('div', { class: 'memory-cards' },
      panel(ICON_SYNC, 'info', t("会话同步"), link(t("查看状态 ›"), showSync), syncFields()),
      panel(ICON_DATABASE, 'ok', t("已存进 OpenViking"), null, stored ? [
        archiveRow('meetings', t("会议纪要"), t("篇")), archiveRow('mail', t("邮件"), t("封")),
        kvRow(t("最近归档"), h('span', { class: 'num' }, time(lastStored))),
      ] : h('div', { class: 'panel-body muted' }, t("没有可用的 OpenViking 配置"))),
      panel(ICON_SPARK, 'orange', t("人设"), link(t("查看人设 ›"), showSoul), kvRow(t("来源"), soulSource()),
        kvRow(t("状态"), h('span', { class: `chip ${soulStatus === t("可读取") ? 'ok' : ''}` }, soulStatus === t("可读取") ? h('span', { class: 'dot ok' }) : null, soulStatus)), kvRow(t("修改生效"), t("新会话或重启后")))),
    h('section', { class: 'panel memory-attached', 'aria-labelledby': 'memory-attached-title' },
      h('div', { class: 'memory-attached-head' },
        h('div', { class: 'panel-head-title' },
          h('span', { class: 'panel-icon' }, svgIcon(ICON_LAYERS)),
          h('div', {},
            h('h2', { id: 'memory-attached-title' }, t("附给模型的记忆")),
            h('p', { class: 'muted' }, t("查看每条消息附带的偏好文件数和自动召回结果。"))))),
      memoryRecordTable(data.attached), memoryInputEvidence(data.inputMemory)));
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
  let query = '';
  const tbody = h('tbody');
  const emptyFiltered = h('div', { class: 'empty', hidden: true }, t("没有匹配的计划。"));
  const tableWrap = h('div', { class: 'table-scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, t("任务")), h('th', {}, t("计划")), h('th', {}, t("投递到")), h('th', {}, t("下次触发")), h('th', {}, t("操作")))),
    tbody));
  const search = h('input', {
    type: 'search', placeholder: t("筛选计划名称或目标…"), 'aria-label': t("筛选计划名称或目标…"),
    oninput: () => { query = search.value.trim().toLowerCase(); drawRows(); },
  });

  function drawRows() {
    const shown = data.timers.filter((timer) => !query
      || `${timer.title} ${timer.text ?? ''} ${deliveryText(timer.delivery)}`.toLowerCase().includes(query));
    tbody.replaceChildren(...shown.map((timer) => {
      const open = (event) => openTimer(timer, event.currentTarget.closest('tr'));
      return h('tr', { class: 'clickable', tabindex: '0', onclick: open, onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(event); } } },
        h('td', { class: 'title' }, timer.title, timer.text ? h('span', { class: 'timer-title-sub' }, timer.text) : null),
        h('td', {}, h('span', { class: 'chip' }, scheduleText(timer.schedule))),
        h('td', { class: 'muted' }, deliveryBadge(timer.delivery)),
        h('td', { class: 'num' }, time(timer.nextRunAt, { date: true })),
        h('td', {}, h('span', { class: 'row-link' }, t("查看详情 ›"))));
    }));
    tableWrap.hidden = !shown.length;
    emptyFiltered.hidden = Boolean(shown.length);
  }
  if (data.timers.length) drawRows();

  show(
    pageHead(t("定时任务"), [instanceName(), t("时间以 {0} 显示", zone), data.storage === 'ov' ? t("存于 OpenViking") : t("存于实例数据库")],
      refreshButton(() => render())),
    banner,
    h('section', { class: 'panel timers-panel' },
      h('div', { class: 'panel-head' },
        h('div', { class: 'panel-head-title' }, h('span', { class: 'panel-icon info' }, svgIcon(ICON_CLOCK)), h('h2', {}, t("生效计划")),
          h('span', { class: 'chip num' }, t("{0} 项", data.timers.length))),
        data.timers.length ? h('div', { class: 'timers-head-right' },
          h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, search)) : null),
      data.timers.length ? [tableWrap, emptyFiltered]
        : h('div', { class: 'panel-body' },
          h('div', { class: 'column-empty' },
            h('div', { class: 'column-empty-ico' }, svgIcon(ICON_CLOCK)),
            h('b', {}, t("没有生效中的计划。")),
            h('span', {}, t("创建和取消计划可在助手私聊中操作。")))),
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
const ACTIVITY_POLL_MS = 2_000;
const ACTIVITY_MAX_ROWS = 4_000;
const ACTIVITY_FILTERS = localized(() => ([['all', t("全部")], ['turns', t("只看回合")], ['issues', t("只看异常")]]));
const DELIVERY_MODE = localized(() => ({ 'message.send': t("发送"), 'message.reply': t("回复"), 'message.react': t("表情"), 'message.retract': t("撤回"), 'message.reaction.delete': t("移除表情") }));
const EVENT_TITLE = localized(() => ({ 'agent.context_compacted': t("上下文已压缩"), 'task.created': t("新建 Worker"), 'task.reopened': t("给已有任务开启新一轮"), 'task.handed_back': t("Worker 退回消息"), 'task.ended': t("任务结束"), 'task.runtime_switched': t("任务切换 runtime") }));
const LOOSE_TAG = localized(() => ({ message: [t("收到"), 'info'], task: [t("任务"), ''], timer: [t("定时"), ''], system: [t("系统"), ''], delivery: [t("投递"), ''], inbox: [t("收件"), ''], command: [t("命令"), ''], connector: [t("渠道"), ''] }));

const shortTool = (name, input) => toolCallLabel(name, input) || t("工具");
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
  // A later receipt replaces the queued row for that outbox item, even across turn boundaries.
  const deliveryResults = new Map();
  for (const row of rows) {
    if (row.outboxId != null && /^delivery\.(sent|uncertain|blocked|failed)$/.test(row.kind)) {
      deliveryResults.set(row.outboxId, row.id);
    }
  }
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
    if (kind === 'delivery.queued' && deliveryResults.get(row.outboxId) > row.id) continue;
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
    if (!isTurnActivity(row, open)) {
      items.push({ type: 'loose', key: `r${row.id}`, row, firstId: row.id, lastId: row.id });
      continue;
    }
    if (!open) startTurn(row, true);
    open.lastId = row.id;
    noteChat(open, row);
    if (kind === 'agent.turn_completed') {
      for (const step of open.steps) if (step.type === 'tool' && step.running) Object.assign(step, { running: false, missingResult: true });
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
        Object.assign(tool, { running: false, failed: ['FAILED', 'ERROR'].includes(row.status) || Boolean(row.detail.error) || (Number.isInteger(row.detail.exitCode) && row.detail.exitCode !== 0), output: row.detail.output ?? tool.output,
          error: row.detail.error ?? tool.error, input: tool.input ?? row.detail.input,
          durationMs: row.detail.durationMs ?? (tool.row.kind === 'agent.tool_called' ? row.at - tool.at : null), exitCode: row.detail.exitCode });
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
    if (kind === 'inbox.delivered') continue;
    if (kind.startsWith('delivery.')) {
      open.steps.push({ type: 'delivery', key: `d${row.id}`, row, mode: kind === 'delivery.silent' ? t("不回复") : DELIVERY_MODE[row.detail.action] ?? t("投递"),
        text: row.summary, state: kind.slice('delivery.'.length) });
      continue;
    }
    open.steps.push({ type: 'event', key: `e${row.id}`, row, text: EVENT_TITLE[kind] ?? row.title });
  }
  // Messages a turn took up show inside it, not again on their own.
  return items.filter((item) => !(item.type === 'loose' && item.claimed));
}

function turnIssue(turn) {
  return turn.end?.status === 'failed' || turn.steps.some((step) => step.failed || step.missingResult
    || (step.type === 'delivery' && ['uncertain', 'blocked', 'failed'].includes(step.state))
    || (step.type === 'event' && /warn|error/.test(step.row.severity)));
}
function looseIssue(item) {
  return /warn|error/.test(item.row.severity) || /fail|uncertain|blocked|missing/.test(item.row.kind);
}

function traceDetails(key, openKeys, summary, render) {
  return lazyDetails(h, { class: 'trace-step-body', ...rememberOpen(openKeys, key) }, h('summary', {}, summary), render);
}

function stepView(step, openKeys) {
  const at = h('span', { class: 'when num' }, clock(step.row?.at ?? step.at));
  if (step.type === 'tool') {
    const name = shortTool(step.name, step.input);
    const status = step.running ? h('span', { class: 'chip info' }, t("运行中"))
      : step.missingResult ? h('span', { class: 'chip warn' }, t("未找到工具返回"))
      : step.failed ? h('span', { class: 'chip bad' }, step.exitCode ? `exit ${step.exitCode}` : t("失败"))
        : h('span', { class: 'muted num' }, duration(step.durationMs));
    const body = () => [
      step.input ? h('div', { class: 'trace-io' }, h('span', { class: 'trace-io-label' }, t("输入")), h('pre', {}, pretty(step.input))) : null,
      step.output ? h('div', { class: 'trace-io' }, h('span', { class: 'trace-io-label' }, t("输出")), h('pre', {}, pretty(step.output))) : null,
      step.error ? h('div', { class: 'trace-io bad' }, h('span', { class: 'trace-io-label' }, t("错误")), h('pre', {}, String(step.error))) : null,
    ].filter(Boolean);
    const head = h('span', { class: 'trace-head' }, h('span', { class: 'trace-tag tool' }, t("工具")), h('b', { class: 'trace-name' }, name),
      h('span', { class: 'trace-preview' }, toolPreview(step.input)), status);
    return h('div', { class: `trace-step ${step.failed ? 'failed' : ''}`, 'data-event-id': step.row.id }, at,
      (step.input || step.output || step.error) ? traceDetails(step.key, openKeys, head, body) : h('div', { class: 'trace-step-body flat' }, head));
  }
  if (step.type === 'delivery') {
    const tone = step.state === 'sent' ? 'ok' : step.state === 'silent' ? 'ok' : 'warn';
    const inline = step.text && !step.text.includes('\n') && step.text.length <= 160;
    return h('div', { class: 'trace-step delivery' }, at, h('div', { class: 'trace-step-body flat' },
      h('span', { class: 'trace-head' }, h('span', { class: `trace-tag out ${tone}` }, step.mode),
        step.state !== 'silent' ? h('span', { class: `chip ${tone}` }, step.state === 'sent' ? t("执行成功") : DELIVERY_TEXT[step.state] ?? step.state) : null,
        inline ? h('span', { class: 'trace-preview' }, step.text) : null),
      step.text && !inline ? h('div', { class: 'trace-text' }, longText(step.text, 600, 10)) : null));
  }
  if (step.type === 'think' || step.type === 'input' || step.type === 'note') {
    const parts = step.type === 'input' ? inputSections(step.text) : null;
    const handback = step.steered && parts?.some(({ kind }) => kind === 'handback');
    const [label, cls] = step.type === 'think' ? [t("思考"), 'think'] : step.type === 'note' ? [t("输出"), 'note']
      : [handback ? t("模型收到退回消息") : step.steered ? t("追加输入") : t("模型输入"), 'input'];
    const summary = parts ? inputSummary(parts) : step.text;
    return h('div', { class: `trace-step ${cls}`, 'data-event-id': step.row.id, 'data-input-id': parts ? step.row.id : null }, at, traceDetails(step.key, openKeys,
      h('span', { class: 'trace-head' }, h('span', { class: `trace-tag ${handback ? 'info' : cls}` }, label), h('span', { class: 'trace-preview' }, oneLine(summary, 160))),
      () => parts ? routerInputView(h, parts, step.text, openKeys, step.key) : h('pre', {}, step.text)));
  }
  const row = step.row;
  return h('div', { class: 'trace-step event' }, at, traceDetails(step.key, openKeys,
    h('span', { class: 'trace-head' }, h('span', { class: `trace-tag ${/warn|error/.test(row.severity) ? 'warn' : ''}` },
      step.text ?? row.kind), h('span', { class: 'trace-preview' }, oneLine(row.summary, 200))),
    () => h('pre', {}, pretty(row))));
}

function chatLabel(chat) {
  if (!chat) return 'Router';
  if (chat.name) return chat.name;
  return { p2p: t("私聊"), group: t("群聊"), timer: t("定时任务") }[chat.type] ?? t("会话");
}

function turnView(turn, openKeys, { focus = false, defaultOpen = false } = {}) {
  const meta = turn.meta;
  const tools = turn.steps.filter((step) => step.type === 'tool').length;
  const awaitingEnd = !turn.end && Boolean(turn.start);
  const failed = turn.end?.status === 'failed';
  const issue = turnIssue(turn);
  const usage = [meta.inputTokens != null ? t("输入 {0}", tokens(meta.inputTokens)) : null,
    meta.cachedInputTokens ? t("缓存 {0}", tokens(meta.cachedInputTokens)) : null,
    meta.outputTokens != null ? t("输出 {0}", tokens(meta.outputTokens)) : null].filter(Boolean).join(' · ');
  const chat = turn.chat;
  const seq = turn.messages.at(-1)?.inboundSeq ?? turn.start?.inboundSeq ?? null;
  const channelIco = chat?.source && CHANNEL_BRAND.has(chat.source)
    ? h('span', { class: 'brand-ico channel', 'aria-hidden': 'true' }, h('img', { src: `/brand/${chat.source}.svg`, alt: '' })) : null;
  const runtimeMeta = [runtimeLabel(meta.runtime), meta.model, effortLabel(meta.effort)].filter((v) => v && v !== '—').join(' · ');
  const summary = h('summary', { class: 'trace-turn-head' },
    h('span', { class: 'trace-turn-caret', 'aria-hidden': 'true' }, '▸'),
    h('span', { class: 'trace-debug-id num', title: t("回合首条活动 ID") }, '#' + turn.firstId),
    h('span', { class: 'when num' }, time(turn.at)),
    channelIco,
    sourceAllows('channels') && chat?.id && chat.source ? h('a', { class: 'trace-chat', href: `#/channels/${encodeURIComponent(chat.source)}/${encodeURIComponent(chat.id)}`, title: t("查看这个会话的消息"), onclick: (e) => e.stopPropagation() }, chatLabel(chat))
      : h('b', { class: 'trace-chat' }, chatLabel(chat)),
    runtimeMeta ? h('span', { class: 'trace-meta-pill' }, effortView(meta.effort, runtimeMeta)) : null,
    h('span', { class: 'grow' }),
    tools ? h('span', { class: 'muted num' }, t("{0} 次工具", tools)) : null,
    tools && usage ? h('span', { class: 'faint', 'aria-hidden': 'true' }, '·') : null,
    usage ? h('span', { class: 'muted num' }, usage) : null,
    meta.contextWindow != null ? h('span', { class: 'muted num' }, t("窗口 ") + tokens(meta.contextWindow)) : null,
    Number.isFinite(meta.costUsd) ? h('span', { class: 'muted num' }, '$' + meta.costUsd.toFixed(4)) : null,
    awaitingEnd ? h('span', { class: 'chip' }, t("尚未结束"))
      : !turn.end ? h('span', { class: 'chip' }, t("记录不全"))
      : h('span', { class: `chip ${failed ? 'bad' : issue ? 'warn' : 'ok'}` }, failed ? t("失败") : `${issue ? t("有异常 · ") : ''}${duration(meta.durationMs ?? (turn.endAt - turn.at))}`),
    !focus && !sourceState.activityOnly && seq != null ? h('a', { class: 'trace-focus', href: `#/activity/${seq}`, title: t("单独查看这一轮"), onclick: (e) => e.stopPropagation() }, '↗') : null);
  const turnKey = `turn:${turn.key}`;
  const isOpen = focus || awaitingEnd ? !openKeys.has(`closed:${turnKey}`) : (openKeys.has(turnKey) || (defaultOpen && !openKeys.has(`closed:${turnKey}`)));
  return lazyDetails(h, {
    class: `trace-turn ${awaitingEnd ? 'running' : ''} ${issue ? 'issue' : ''}`.trim(), 'data-key': turn.key, 'data-timeline-key': turn.key,
    open: isOpen,
    ontoggle: ({ currentTarget }) => {
      if (currentTarget.open) { openKeys.add(turnKey); openKeys.delete(`closed:${turnKey}`); }
      else { openKeys.delete(turnKey); openKeys.add(`closed:${turnKey}`); }
    },
  }, summary, () => turnBody(turn, openKeys, seq, awaitingEnd));
}

function turnBody(turn, openKeys, seq, awaitingEnd) {
  const messages = turn.messages.map((row) => h('div', { class: 'trace-msg' },
    h('span', { class: 'when num' }, clock(row.at)), h('span', { class: 'trace-tag in' }, t("收到")),
    h('div', { class: 'trace-text trace-incoming' },
      linkMessageBody(longText(row.summary || '', 400, 6),row.inboundSeq,row.at), journeyLink(row.inboundSeq,row.at,true))));
  // The receive event may be outside the current page of activities.
  const seen=new Set(turn.messages.map(row=>row.inboundSeq));
  for (const row of [turn.start,...turn.steps.filter(step=>step.type==='input').map(step=>step.row)]) {
    if (!row) continue;
    for (const id of Array.isArray(row.detail?.inboundSeqs) ? row.detail.inboundSeqs : [row.inboundSeq]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const link=journeyLink(id,null,true);
      if (link) messages.push(h('div',{class:'trace-msg'},h('span',{class:'when num'},clock(row.at)),
        h('span',{class:'trace-tag in'},t("输入")),link));
    }
  }
  const isStartInput = (step) => step.type === 'input' && !step.steered;
  const input = turn.steps.filter(isStartInput);
  const isOutput = (step) => step.type === 'delivery' ||
    (step.type === 'tool' && /^(reply_message|send_message|message_reply|message_send|stay_silent)$/.test(shortTool(step.name)));
  const output = turn.steps.filter(isOutput);
  const process = turn.steps.filter((step) => !isStartInput(step) && !isOutput(step));
  const startInputs = [...messages, ...input.map((step) => stepView(step, openKeys))];
  const group = (label, tone, children) => h('section', { class: 'trace-debug-group ' + tone },
    h('h3', {}, label), children);
  const metadata = traceDetails('meta-' + turn.key, openKeys,
    h('span', { class: 'trace-meta-label' }, t("回合元数据")),
    () => h('pre', {}, pretty({ firstId: turn.firstId, lastId: turn.lastId, inboundSeq: seq,
      status: turn.end?.status, start: turn.start?.detail, end: turn.end?.detail })));
  metadata.classList.add('trace-turn-meta');
  return h('div', { class: 'trace-turn-body' },
    turn.implicit || !turn.start ? h('div', { class: 'muted trace-partial' }, t("这一轮的开头不在已加载的范围里。")) : null,
    (startInputs.length || !process.some((step) => step.steered)) ? group(t("输入"), 'in', startInputs.length ? startInputs
      : h('p', { class: 'muted' }, t("没有记录输入"))) : null,
    process.length ? group(t("过程"), 'process', process.map((step) => stepView(step, openKeys))) : null,
    group(t("输出与投递"), 'out', output.length ? output.map((step) => stepView(step, openKeys))
      : h('p', { class: 'muted' }, awaitingEnd ? t("等待结果…") : t("没有记录投递结果"))),
    metadata);
}

function isIgnoredLoose(item) {
  return item.type === 'loose' && item.row.kind.startsWith('message.') && item.row.kind !== 'message.received';
}

function looseView(item, openKeys) {
  const row = item.row;
  const ignored = isIgnoredLoose(item);
  const reaction = row.kind === 'message.ignored' && filteredReactionHint(row.detail);
  const delivered = row.kind.startsWith('delivery.');
  const [label, tone] = row.kind === 'message.received' ? LOOSE_TAG.message
    : ignored ? [t("忽略"), 'ignored']
      : delivered ? [t("投递"), 'ok']
        : LOOSE_TAG[row.category] ?? LOOSE_TAG[row.kind.split('.')[0]] ?? [row.category || t("事件"), ''];
  const warn = looseIssue(item);
  return h('div', { class: `trace-loose ${warn ? 'issue' : ''} ${ignored ? 'ignored' : ''} ${delivered ? 'delivered' : ''}`.trim(), 'data-timeline-key': item.key },
    h('span', { class: 'when num' }, time(row.at)),
    h('span', { class: `trace-tag ${warn ? 'warn' : tone}` }, label),
    h('b', {}, row.kind === 'message.received' ? chatLabel({ name: row.sourceName, type: row.sourceType }) : reaction ? t("表情已过滤") : EVENT_TITLE[row.kind] ?? row.title),
    row.kind.startsWith('message.') && !reaction && journeyHref(row.inboundSeq,row.at) ?
      h('div',{class:'trace-text trace-incoming'},
        linkMessageBody(longText(row.summary || row.kind,220,3),row.inboundSeq,row.at),
        journeyLink(row.inboundSeq,row.at,true),
        traceDetails('raw-' + row.id, openKeys, t("原始记录"), () => h('pre', {}, pretty(row)))) :
    traceDetails('raw-' + row.id, openKeys, h('span', { class: 'trace-preview' }, reaction || oneLine(row.summary, 220) || row.kind),
      () => [reaction && row.inboundSeq && h('a', { class: 'link', href: reviewHref('seq', row.inboundSeq) }, t("查看表情详情")),
        h('pre', {}, pretty(row))]));
}

function isActivityEventsView() {
  if (!supportsConversationView()) return true;
  const sub = state.path[0];
  if (sub === 'events') return true;
  if (sub === 'conversation') return false;
  if (sub && /^\d+$/.test(sub)) return true;
  const rawInput = new URLSearchParams(location.hash.split('?')[1]).get('input');
  return /^[1-9]\d{0,15}$/.test(rawInput ?? '');
}

function syncActivityTabs(nav) {
  if (!nav) return;
  const events = isActivityEventsView();
  const selected = events ? 'events' : 'messages';
  const focusSeq = messageSeqFromPath(state.path[events ? 0 : 1]);
  for (const link of nav.querySelectorAll('a[data-activity-tab]')) {
    const active = link.dataset.activityTab === selected;
    link.href = link.dataset.activityTab === 'messages' ? conversationHref(focusSeq)
      : focusSeq == null ? '#/activity/events' : `#/activity/${focusSeq}`;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function activityViewSwitch() {
  if (!supportsConversationView()) return null;
  const nav = h('nav', { class: 'seg-pill activity-views', 'aria-label': t("活动轨迹视图") },
    [['messages', t("消息与决策")], ['events', t("实时事件")]]
      .map(([id, label]) => h('a', {
        'data-activity-tab': id,
        'data-label': label,
      }, label)));
  syncActivityTabs(nav);
  return nav;
}

function ensureActivityShell(title) {
  const existing = main.querySelector('[data-activity-shell]');
  const wantTabs = supportsConversationView();
  if (existing &&
      existing.dataset.lang === language &&
      existing.dataset.instance === (state.instance ?? '') &&
      existing.dataset.source === (sourceState.id ?? '') &&
      Boolean(existing.querySelector('.activity-views')) === wantTabs) {
    const heading = existing.querySelector('.page-head h1');
    if (heading && heading.textContent !== title) heading.textContent = title;
    syncActivityTabs(existing.querySelector('.activity-views'));
    const body = existing.querySelector('.activity-body');
    body.setAttribute('aria-busy', 'true');
    clearTimeout(existing._busyTimer);
    existing._busyTimer = setTimeout(() => {
      if (body.isConnected && body.getAttribute('aria-busy') === 'true') body.classList.add('is-loading');
    }, 120);
    return existing;
  }
  const head = pageHead(title, [instanceName()], h('div', { class: 'head-actions' }));
  const tabs = activityViewSwitch();
  const body = h('div', { class: 'activity-body' }, h('div', { class: 'skeleton' }));
  const [footLeft, footRight] = PAGE_FOOT_HINTS[isActivityEventsView() ? 'activity-events' : 'activity'];
  const workspace = h('div', { class: 'page-workspace', 'data-view-page': 'activity' },
    tabs ? h('div', { class: 'activity-workspace-bar' }, tabs) : null,
    h('div', { class: 'page-workspace-body' }, body),
    h('footer', { class: 'page-workspace-foot' },
      h('span', { class: 'page-workspace-foot-left' }, footLeft),
      h('span', { class: 'page-workspace-foot-right num' }, footRight)));
  const shell = h('div', {
    class: 'activity-shell',
    'data-activity-shell': '',
    'data-lang': language,
    'data-instance': state.instance ?? '',
    'data-source': sourceState.id ?? '',
  }, head, workspace);
  show(shell);
  return shell;
}

function showActivity(title, sub, actions, ...nodes) {
  const shell = ensureActivityShell(title);
  clearTimeout(shell._busyTimer);
  const head = shell.querySelector('.page-head');
  if (head) head.replaceWith(pageHead(title, sub, actions));
  syncActivityTabs(shell.querySelector('.activity-views'));
  const [footLeft, footRight] = PAGE_FOOT_HINTS[isActivityEventsView() ? 'activity-events' : 'activity'];
  const leftEl = shell.querySelector('.page-workspace-foot-left');
  const rightEl = shell.querySelector('.page-workspace-foot-right');
  if (leftEl) leftEl.textContent = footLeft;
  if (rightEl) rightEl.textContent = footRight;
  const body = shell.querySelector('.activity-body');
  body.removeAttribute('aria-busy');
  body.classList.remove('is-loading');
  body.replaceChildren(...nodes.flat(Infinity).filter((node) => node != null && node !== false));
}

function renderActivity(seq) {
  return isActivityEventsView()
    ? renderActivityEvents(seq)
    : renderConversation(seq);
}

async function renderActivityEvents(seq) {
  const focusSeq = !sourceState.activityOnly && state.path[0] && /^\d+$/.test(state.path[0]) ? Number(state.path[0]) : null;
  const rawInput = sourceState.activityOnly ? null : new URLSearchParams(location.hash.split('?')[1]).get('input');
  const focusInput = /^[1-9]\d{0,15}$/.test(rawInput ?? '') && Number.isSafeInteger(Number(rawInput)) ? Number(rawInput) : null;
  const focusEvent = focusSeq && !focusInput ? messageSeqFromPath(new URLSearchParams(location.hash.split('?')[1]).get('event')) : null;
  const targetId = focusInput ?? focusEvent;
  const focused = focusSeq != null || focusInput != null;
  const instance = api();
  const first = await instance.activity({ seq: focusSeq, input: focusInput });
  if (seq !== state.seq) return;
  const rows = new Map(first.activities.map((row) => [row.id, row]));
  const openKeys = new Set(focusInput == null ? [] : [`in${focusInput}`]);
  let nextBefore = first.nextBefore;
  let filter = 'all';
  let hideIgnored = false;
  let query = '';
  let live = !focused;
  let loadingOlder = false;
  let polling = false;
  const maxId = () => Math.max(0, ...rows.keys());

  const list = h('div', { class: 'trace-list', 'aria-label': t("实时事件") });
  const scroll = timelineScroll(list, { loadOlder, preserveDetails: true });
  const hideBtn = h('button', { class: 'btn small', type: 'button', onclick: () => { hideIgnored = !hideIgnored; draw(); } }, t("隐藏忽略项"));
  const search = h('input', { type: 'search', placeholder: t("筛选命令、群聊或事件…"),
    'aria-label': t("筛选命令、群聊或事件…"),
    oninput: () => { query = search.value.trim().toLowerCase(); draw(); },
  });

  function itemMatchesQuery(item) {
    if (!query) return true;
    if (item.type === 'loose') {
      const row = item.row;
      return [EVENT_TITLE[row.kind], row.title, row.summary, row.sourceName, row.kind].join(' ').toLowerCase().includes(query);
    }
    return [chatLabel(item.chat), item.meta.runtime, item.meta.model, ...item.messages.map((row) => row.summary),
      ...item.steps.flatMap((step) => [step.name, step.text, step.input])].join(' ').toLowerCase().includes(query);
  }

  const debug = createTraceDebug({ h, clock, duration, locate: (key) => {
    let target = list.querySelector(`[data-key="${key}"]`);
    if (!target) {
      filter = 'all';
      hideIgnored = false;
      search.value = query = '';
      draw();
      target = list.querySelector(`[data-key="${key}"]`);
    }
    if (target) {
      target.open = true;
      target.querySelector('summary')?.focus({ preventScroll: true });
      list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
    }
  } });
  const layout = h('div', { class: 'trace-debug-layout' });
  const tabs = h('div', { class: 'pill-tabs', role: 'tablist' });
  const filterTabs = ACTIVITY_FILTERS.map(([id, label]) => {
    const count = h('span', { class: 'tab-count num' });
    const tab = h('button', { type: 'button', class: 'pill-tab', role: 'tab',
      onclick: () => { filter = id; draw(); } }, label, count);
    tabs.append(tab);
    return { id, tab, count };
  });
  const sub = h('span', {});
  const more = h('button', { type: 'button', class: 'history-link', onclick: loadOlder });
  const liveButton = h('button', { class: 'btn', onclick: () => { live = !live; draw(); } });
  const notice = h('div', { class: 'banner warn', role: 'status', hidden: true });

  function draw({ prepend = false } = {}) {
    const previous = scroll.capture();
    const sorted = [...rows.values()].sort((a, b) => a.id - b.id);
    const items = buildTrace(sorted);
    const visible = items.filter((item) => {
      if (hideIgnored && isIgnoredLoose(item)) return false;
      if (filter === 'turns' && item.type !== 'turn') return false;
      if (filter === 'issues' && !(item.type === 'turn' ? turnIssue(item) : looseIssue(item))) return false;
      return itemMatchesQuery(item);
    });
    hideBtn.classList.toggle('active-toggle', hideIgnored);
    hideBtn.setAttribute('aria-pressed', String(hideIgnored));
    if (focused) {
      const exact = targetId == null ? null : items.find((item) => item.type === 'turn' &&
        item.steps.some((step) => step.row.id === targetId && (focusInput == null || step.type === 'input')));
      const turn = exact ?? (focusSeq == null ? null : items.find((item) => item.type === 'turn' && (
        item.messages.some((row) => row.inboundSeq === focusSeq) ||
        [item.start, item.end, ...item.steps.filter((step) => step.type === 'input').map((step) => step.row)]
          .some((row) => row && (row.inboundSeq === focusSeq || (Array.isArray(row.detail.inboundSeqs) && row.detail.inboundSeqs.includes(focusSeq)))))));
      const ignored = !turn && targetId == null && focusSeq != null &&
        items.find((item) => isIgnoredLoose(item) && item.row.inboundSeq === focusSeq);
      list.replaceChildren(turn ? turnView(turn, openKeys, { focus: true }) : ignored ? looseView(ignored, openKeys)
        : h('div', { class: 'empty' }, first.focus?.truncated ? t("当前轨迹片段中没有找到关联回合。") : first.focus?.missing ? t("没有找到这条消息的处理记录。") : t("这条消息还没有进入 Router 的回合。")));
    } else {
      const latestTurn = visible.findLast((item) => item.type === 'turn');
      list.replaceChildren(...(visible.length ? visible.map((item) => item.type === 'turn' ? turnView(item, openKeys, { defaultOpen: item === latestTurn }) : looseView(item, openKeys))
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
    more.disabled = true;
    more.textContent = t("加载中…");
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
  showActivity(
    focused ? t("单轮轨迹") : t("活动轨迹"),
    [instanceName(), sub],
    h('div', { class: 'head-actions' },
      focused ? h('a', { class: 'btn', href: '#/activity/events' }, t("‹ 全部轨迹")) : liveButton,
      focusSeq && !sourceState.activityOnly ? h('a', { class: 'btn', href: reviewHref('seq', focusSeq) }, t("任务历程")) : null,
      focused ? null : h('button', { class: 'btn', type: 'button', onclick: scroll.latest }, t("↓ 最新")),
      focused ? null : refreshButton(() => render())),
    focused ? null : debug.timeline,
    layout);
  layout.append(h('section', { class: 'panel trace-panel' },
    focused ? null : h('div', { class: 'trace-toolbar' }, tabs,
      h('div', { class: 'trace-toolbar-right' }, more, hideBtn,
        h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, search))),
    notice, list), debug.sidebar);
  if (!focused) scroll.latest();

  if (focused) {
    if (targetId != null) {
      const target = list.querySelector(focusInput ? `[data-input-id="${focusInput}"]` : `[data-event-id="${focusEvent}"]`);
      if (target) {
        target.classList.add('trace-step-target');
        const disclosure = target.querySelector('details');
        if (disclosure) disclosure.open = true;
        target.querySelector('summary')?.focus({ preventScroll: true });
        list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
      } else {
        notice.textContent = focusInput ? t("当前轨迹里找不到所选的模型输入。") : t("当前轨迹片段中未找到所选活动。");
        notice.hidden = false;
      }
    }
    return;
  }
  clearPageRefresh();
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
  const href = reviewHref(kind, value, round);
  if (state.page !== 'task-history') {
    const active = document.activeElement instanceof Element ? document.activeElement : null;
    const trigger = active && drawer.contains(active) ? state.drawerReturn : active;
    if (taskHistoryDrawer.open(href, trigger)) return;
  }
  location.hash = href;
}
const renderReviewPage = createReviewCasePage({ h, errorText, select: openReviewCase, channelLabel: reviewChannelLabel });
const taskHistoryDrawer = createTaskHistoryDrawer({
  h,
  api,
  getInstanceId: () => state.instance,
  getSourceId: () => sourceState.id || 'local',
  time,
  errorText,
  reviewSelectionHref,
  renderReviewPage,
  historyView,
  ruleLabels,
  datePicker,
  openRawDrawer: openDrawer,
  closeRawDrawer: closeDrawer,
  onStudyListChanged: () => {
    if (state.page === 'quality') void render();
  },
});
const activityInspector = createActivityInspector({
  h,
  api,
  getInstanceId: () => state.instance,
  getSourceId: () => sourceState.id || 'local',
  errorText,
  duration,
  tokens,
  runtimeLabel,
  channelLabel: reviewChannelLabel,
  buildTrace,
  shortTool,
  deliveryText: DELIVERY_TEXT,
  deliverySummary,
  decisionMeta: roundDecisionMeta,
  openRawDrawer: openDrawer,
  closeRawDrawer: closeDrawer,
});

async function renderTaskHistory(seq) {
  const instance=api();
  const alive=()=>state.seq===seq;
  const query=new URLSearchParams(location.hash.split('?')[1]);
  const [kind,value,round]=state.path;
  const client=instance.analysis?.history;
  const back=h('a',{class:'qa-link th-original',href:'#/router-review'},t("原会话"));
  const empty=message=>show(pageHead(t("任务历程"),[instanceName()],back),
    h('div',{class:'panel qa-run-body',role:'alert'},message));
  const identity=kind ? {kind,value,round:round?Number(round):undefined} :
    query.has('seq') ? {kind:'seq',value:query.get('seq')} : null;
  let result;
  if (client && kind && value) {
    const lookup=kind==='task' ? {task:value,round:identity.round} : {seq:value};
    try { result=await instance.reviewCase({...lookup,phase:'before'}); }
    catch { /* The evidence reader reports missing or invalid identities. */ }
    if (!alive()) return;
    const origin=result?.anchor;
    if (origin?.seq) {
      query.set('seq',origin.seq);
      if (origin.knownAt) query.set('at',origin.knownAt);
      if (kind==='task') {
        query.set('worker',value);
        const selected=round || result.selectedTask?.round;
        if (selected) query.set('round',selected);
        query.set('evidence',origin.seq);
      }
    }
  }
  function showRecords() {
    if (!identity) {
      return show(
        pageHead(t("任务历程"), [instanceName()], back),
        h('div', { class: 'panel qa-run-body th-fallback-empty', role: 'status' },
          h('p', {}, t("此来源仅支持查看决策记录。请从活动轨迹、会话或质量分析中选择具体消息，在右侧抽屉查看其任务历程。")),
          h('div', { class: 'qa-flex' },
            h('a', { class: 'btn small primary', href: '#/activity' }, t("前往活动轨迹")),
            h('a', { class: 'btn small', href: '#/quality' }, t("前往质量分析")))));
    }
    const record=renderReviewPage({instance,identity,alive,initialResult:result,onLoad:({scope,anchor})=>{
      if (scope.connector && scope.chatId && anchor.at) back.href=reviewSelectionHref({
        connector:scope.connector,chat:scope.chatId,thread:scope.threadId,view:scope.threadId?'thread':'all',
      },'',anchor);
    }});
    show(pageHead(t("任务历程"),[instanceName(),t("已有记录")],back),record);
  }
  if (!client || kind && !result?.anchor) return showRecords();
  let range = pageRange(query);
  if (!range) return empty(t("日期范围无效，请检查开始日期和结束日期。"));
  let initial;
  try {
    initial = await client({action:'list', ...rangeFields(range)});
    if (!alive()) return;
    if (query.has('at') && query.has('seq') && !query.has('days') && !query.has('from')) {
      range = historyRange(Number(query.get('at')),initial.window);
      if (range !== defaultDays) initial = await client({action:'list', ...rangeFields(range)});
    }
  } catch (err) {
    if (!alive()) return;
    // Shared listeners and older Consoles still allow reading decision records.
    if ([403,404,405].includes(err.status)) return showRecords();
    return empty(errorText(err));
  }
  if (!alive()) return;
  const actions=h('div',{class:'th-page-actions'},back);
  const view=historyView({
    h,initial,range,time,query,names:ruleLabels(),client,isCurrent:alive,reviewSelectionHref,actions,
    renderEvidence:(input,options)=>renderReviewPage({
      instance,identity:{kind:'seq',value:input},...options,
      initialResult:result?.anchor?.seq===input && (!options.identity || options.identity.value===value) ? result : null,
    }),
    loadSamples:()=>instance.quality(range),
    onAnchor:href=>{ back.href=href; },
  });
  actions.append(datePicker(h,range,initial.window,true));
  show(pageHead(t("任务历程"),[instanceName()],actions),h('div',{class:'qa num'},view));
}

async function renderRouterReview(seq) {
  const instance=api();
  const alive=()=>seq===state.seq;
  const selection=readReviewSelection();
  const returnTask=returnTaskHref(new URLSearchParams(location.hash.split('?')[1]));
  const fromTask=item=>item && item.seq===selection.initialMessage?.seq ? returnTask : null;
  clearPageRefresh();
  const syncMeta = h('span', { class: 'conv-sync-meta', title: t("每 60 秒静默同步最新消息") },
    h('span', { class: 'conv-sync-dot', 'aria-hidden': 'true' }),
    h('span', {}, t("实时同步")));
  const header = h('header', { class: 'page-head conv-shell-head' },
    h('div', { class: 'conv-shell-head-left' },
      h('h1', {}, t("会话")),
      h('span', { class: 'conv-shell-subtitle' },
        [
          instanceName(),
          t("按群聊和私聊查看消息流与决策"),
          sourceState.id ? (sourceState.options.find((item) => item.id === sourceState.id)?.label ?? sourceState.id) : null,
          sourceState.id ? t("远程只读") : null,
        ].filter(Boolean).join(' · '))),
    h('div', { class: 'head-actions conv-shell-head-right' },
      syncMeta,
      h('button', { class: 'conv-head-btn', type: 'button', onclick: () => render() },
        svgIcon(ICON_REFRESH, 'btn-icon'), h('span', {}, t("刷新")))));
  show(header, routerReviewView({
    h, instance, sourceId: sourceState.id || 'local', errorText, alive, createSelect,
    taskLink:item=>item && (fromTask(item) || journeyHref(item.seq,item.knownAt)),
    reviewLookup:()=>reviewLookup(h,openReviewCase),
    ...selection,channelLabel:reviewChannelLabel,
    onScopeChange:(scope,channel,message)=>writeReviewSelection(scope,channel,message,fromTask(message)),
    buildTrace,
    shortTool,
    duration,
    tokens,
    runtimeLabel,
    deliveryText: DELIVERY_TEXT,
    channelType,
    onCleanup: (fn) => { state.cleanup = fn; },
    onLiveSync: (at) => {
      if (!at) return;
      const synced = new Date(at).toLocaleTimeString(language === 'zh' ? 'zh-CN' : 'en', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
      syncMeta.title = t("每 60 秒静默同步 · 最近同步 {0}", synced);
    },
  }));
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

function consoleAuthOffHint() {
  return t("要关闭 API key 登录并恢复本机只读访问，请在运行管理台的机器上执行 ovsa console auth --off。");
}

function renderSystemSettings() {
  const changeLanguage = (next) => {
    setLanguage(next);
    labelShell();
    if (document.querySelector('#source-picker .select-trigger')) renderSourcePicker();
    renderPicker();
    if (state.page === 'setup' && setupPage.relabel()) {
      document.title = t("{0} · SuperAgent 管理台", PAGES.setup[0]);
    } else if (state.page === 'channels' && state.path[0] === 'new' && channelAddPage.relabel()) {
      document.title = t("{0} · SuperAgent 管理台", t("添加渠道"));
    } else if (state.page === 'instances' && instanceNewPage.relabel()) {
      document.title = t("{0} · SuperAgent 管理台", PAGES.instances[0]);
    } else {
      clearPageRefresh();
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
    });
  const signOut = storage.getItem(KEY_STORE) ? h('button', { type: 'button', class: 'btn', onclick: () => {
    clearArkSession();
    storage.removeItem(KEY_STORE);
    location.reload();
  } }, t("退出登录")) : null;
  settingsDialog.replaceChildren(
    h('header', { class: 'settings-dialog-head' },
      h('div', { class: 'settings-dialog-title-wrap' },
        h('h2', { id: 'system-title' }, t("系统设置")),
        h('span', { class: 'settings-dialog-sub' }, t("仅保存在当前浏览器 · 修改后立即生效"))),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': t("关闭"), onclick: () => settingsDialog.close() }, '×')),
    h('div', { class: 'preferences' },
      kvRow(t("界面语言"), languagePicker(changeLanguage)), kvRow(themeLabel, themes)),
    ...(['localhost','127.0.0.1','[::1]'].includes(location.hostname)
      ? [h('div', {class:'qa-run qa-system-model'}, modelSettings({h}).panel)] : []),
    h('footer', { class: 'settings-dialog-foot' },
      signOut,
      h('p', { class: 'muted' }, signOut
        ? [t("退出登录会清除此浏览器保存的 key。"), ' ', consoleAuthOffHint()]
        : t("当前为本机免密访问模式 · 按 Esc 或点击遮罩关闭弹窗。"))));
}

settingsTrigger.addEventListener('click', openSystemSettings);
settingsDialog.addEventListener('click', (event) => {
  if (event.target !== settingsDialog) return;
  const rect = settingsDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) settingsDialog.close();
});
settingsDialog.addEventListener('close', () => {
  if (settingsDialog.open) return;
  settingsDialog.replaceChildren();
  if (!document.querySelector('.app').classList.contains('locked')) settingsTrigger.focus({ preventScroll: true });
});

const PAGES = localized(() => ({
  status: [t("概览"), renderStatus],
  activity: [t("活动轨迹"), renderActivity],
  tasks: [t("后台任务"), renderTasks],
  'router-review': [t("会话"), renderRouterReview],
  'task-history': [t("任务历程"), renderTaskHistory],
  quality: [t("质量分析"), async (seq) => {
    const query = new URLSearchParams(location.hash.split('?')[1]);
    const range = pageRange(query);
    const invalid = message => show(pageHead(t("质量分析"),[instanceName()]),
      h('div',{class:'panel qa-run-body',role:'alert'},message,
        h('a',{class:'qa-link',href:switchRange(defaultDays,query)},t("查看最近 {0} 天",defaultDays))));
    if (!range) return invalid(t("日期范围无效，请检查开始日期和结束日期。"));
    const instance = api();
    const historyClient = instance.analysis?.history;
    const [data, savedAnalyses] = await Promise.all([
      instance.quality(range),
      historyClient
        ? historyClient({ action: 'list', ...rangeFields(range) }).catch((err) => (
          [403, 404, 405].includes(err?.status) ? null : { error: err }
        ))
        : Promise.resolve(null),
    ]);
    if (seq !== state.seq) return;
    if (typeof range === 'object' && !Number.isFinite(data.availableEnd)) {
      return invalid(t("当前实例的控制台版本不支持自定义日期。"));
    }
    show(qualityView({ h, pageHead, instanceName: instanceName(), reviewSelectionHref, time, duration,
      data, query, range, savedAnalyses, errorText }));
  }],
  channels: [t("消息渠道"), renderChannels],
  timers: [t("定时任务"), renderTimers],
  openviking: [t("记忆"), renderOpenViking],
  logs: [t("实例日志"), (seq) => serviceControl.renderLogs(seq, state.instance, api().logs)],
  settings: [t("实例设置"), renderSettings],
  instances: [t("新建实例"), () => instanceNewPage.render()],
  setup: [t("实例管理"), () => setupPage.render()],
}));

// After a setup ended: the instances as they are now, on the one it added if it added one.
async function reloadInstances(preferredId = null) {
  if (sourceState.id) return;
  const request = sourceState.request;
  const before = new Set(state.instances.map((item) => item.id));
  try {
    const { instances } = await client.instances();
    if (request !== sourceState.request) return;
    state.instances = instances;
  } catch { return; }
  const preferred = preferredId ? state.instances.find((item) => item.id === preferredId) : null;
  const added = preferred ?? state.instances.find((item) => !before.has(item.id));
  if (added || !state.instances.some((item) => item.id === state.instance)) {
    state.instance = (added ?? state.instances.find((item) => item.isDefault) ?? state.instances[0])?.id ?? null;
    if (state.instance) storage.setItem('superagent-console-instance', state.instance);
  }
  renderPicker();
}
const setupPage = createSetupPage({ h, client, show, pageHead, errorText, onInstancesChanged: reloadInstances });
const channelAddPage = createChannelAddPage({
  h, api, show, pageHead, errorText, instanceName, createSelect, channelLogo, onInstancesChanged: reloadInstances,
});
const instanceNewPage = createInstanceNewPage({
  h, client, show, pageHead, errorText, createSelect, channelLogo, runtimeIcon, onInstancesChanged: reloadInstances,
});
// Start, stop, restart, upgrade and the log of an instance. When a job it followed has ended, the overview reads again.
const serviceControl = createServiceControl({ h, client, show, pageHead, refreshButton, errorText, time, clock, kvRow, instanceName,
  instances: () => state.instances, alive: (seq) => seq === state.seq,
  onSettled: () => { if (state.page === 'status' && drawer.hidden) render(); }, onUnauthorized: () => showLogin() });

async function render() {
  const [title, renderer] = PAGES[state.page] ?? PAGES.status;
  const seq = ++state.seq;
  for (const link of document.querySelectorAll('.sidebar a[data-page]')) {
    link.hidden = !sourceAllows(link.dataset.page);
    const current = link.dataset.page === state.page;
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
  for (const group of document.querySelectorAll('.nav-group')) {
    let link = group.nextElementSibling;
    while (link?.matches('a[hidden]')) link = link.nextElementSibling;
    group.hidden = !link?.matches('a');
  }
  document.title = t("{0} · SuperAgent 管理台", title);
  if (sourceState.pending) { loading(t("正在连接数据来源")); return; }
  if (sourceState.error) {
    show(pageHead(t("无法连接数据来源"), [], h('button', { class: 'btn', onclick: () => changeSource(sourceState.id) }, t("重试"))),
      h('div', { class: 'banner bad' }, errorText(sourceState.error)));
    return;
  }
  if (sourceState.id && !state.instance) {
    show(pageHead(title), h('div', { class: 'note-box' }, t("当前来源没有可读的实例。")));
    return;
  }
  if (!state.instance && state.page !== 'setup' && state.page !== 'instances') {
    show(pageHead(title), h('div', { class: 'note-box' }, t("还没有配置任何实例。"),
      h('a', { class: 'link', href: '#/instances/new' }, t("新建一个 ›")), t(" 或在终端运行 ovsa setup。")));
    return;
  }
  const view = [state.page, ...state.path].join('/');
  if (!main.firstChild || main.dataset.page !== view) loading(title);
  main.dataset.page = view;
  try {
    await renderer(seq);
  } catch (error) {
    if (seq !== state.seq) return;
    if (error?.status === 401) showLogin();
    else failed(title, error);
  }
}

function route() {
  if (settingsModal && !settingsModal.dismiss()) {
    history.replaceState(history.state, '', '#/settings');
    return;
  }
  const [page = 'status', ...rest] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
  const query = new URLSearchParams(location.hash.split('?')[1]);
  if (page === 'router-review' && rest.length) {
    history.replaceState(history.state,'',location.hash.replace('#/router-review/','#/task-history/'));
    return route();
  }
  if (page === 'quality' || page === 'router-review' && query.get('view')==='history') {
    const target = legacyQualityHref(query);
    if (target) { history.replaceState(history.state, '', target); return route(); }
  }
  if (page === 'system') {
    history.replaceState(history.state, '', '#/status');
    route();
    openSystemSettings();
    return;
  }
  if (settingsDialog.open) settingsDialog.close();
  if (page === 'runtime') { location.replace('#/settings'); return; }
  if (page === 'conversation') { location.replace(conversationHref(messageSeqFromPath(rest[0]))); return; }
  state.page = PAGES[page] ? page : 'status';
  state.path = state.page === page ? rest.map((part) => { try { return decodeURIComponent(part); } catch { return ''; } }).filter(Boolean) : [];
  if (!sourceAllows(state.page) ||
    (state.page === 'activity' && state.path[0] === 'conversation' && !supportsConversationView())) {
    location.replace('#/activity');
    return;
  }
  closeDrawer();
  setupPage.leave();
  channelAddPage.leave();
  instanceNewPage.leave();
  main.dataset.page = '';
  window.scrollTo(0, 0);
  clearPageRefresh();
  render();
  if (state.page === 'status') startStatusRefresh();
}

function startStatusRefresh() {
  clearPageRefresh();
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
function svgIcon(paths, cls = '') {
  const el = document.createElementNS(SVG, 'svg');
  if (cls) el.setAttribute('class', cls);
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = paths;
  return el;
}

const ICON_ROUTER = '<circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M8.2 12H11a2.5 2.5 0 0 0 2.5-2.5v-1A2.5 2.5 0 0 1 15.8 6M8.2 12H11a2.5 2.5 0 0 1 2.5 2.5v1A2.5 2.5 0 0 0 15.8 18"/>';
const ICON_WORKER = '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx=".8"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>';
const ICON_CHECK = '<path d="m5 12.5 4.5 4.5L19 7.5"/>';
const ICON_ACTIVITY = '<path d="M3 12h4l3-8 4 16 3-8h4"/>';
const ICON_ALERT = '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/>';
const ICON_TASKS = '<rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="M9 3v18M15 3v18"/>';
const ICON_CUBE = '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="M12 12 20 7.5M12 12v9M12 12 4 7.5"/>';
const ICON_SERVER = '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>';
const ICON_CHANNELS = '<path d="M4.9 19.1a10 10 0 0 1 0-14.2M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M19.1 4.9a10 10 0 0 1 0 14.2"/><circle cx="12" cy="12" r="2"/>';
const ICON_REFRESH = '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>';
const ICON_BOLT = '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>';
const ICON_PLUS = '<path d="M12 5v14M5 12h14"/>';
const ICON_CHAT = '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 8h8M8 12h5"/>';
const ICON_USER = '<circle cx="12" cy="8.5" r="3.5"/><path d="M5.5 19.5a6.5 6.5 0 0 1 13 0"/>';
const ICON_CLOCK = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
const ICON_SYNC = '<path d="M21 12a9 9 0 0 0-15.5-6.3L3 8M3 3v5h5M3 12a9 9 0 0 0 15.5 6.3L21 16M21 21v-5h-5"/>';
const ICON_DATABASE = '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>';
const ICON_SPARK = '<path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z"/>';
const ICON_LAYERS = '<path d="m12 2 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>';
const ICON_DOC = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>';
const ICON_ARROW_RIGHT = '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>';
const ICON_IMAGE = '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>';
const ICON_FILE = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>';
const ICON_VIDEO = '<rect x="2.5" y="5" width="14" height="14" rx="2"/><path d="m16.5 10 5-3v10l-5-3z"/>';
const ICON_AUDIO = '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/>';
const ICON_SMILE = '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5s1.3 2 3.5 2 3.5-2 3.5-2"/><path d="M9 9.5h.01M15 9.5h.01"/>';
const ICON_DISPATCH = '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>';
const ICON_SILENT = '<circle cx="12" cy="12" r="8.5"/><path d="m6.5 6.5 11 11"/>';
const ICON_MERGE = '<path d="M6 5v6a4 4 0 0 0 4 4h8"/><path d="m14 11 4 4-4 4"/>';
const ICON_SEND = '<path d="M21 3 10 14"/><path d="m21 3-7 18-4-7-7-4 18-7Z"/>';
const ICON_X = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';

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
function createSelect({ label, options, value = options[0]?.[0] ?? '', onChange, className = '', iconFor, placeholder, renderLabel }) {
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
  const isDisabled = (index) => Boolean(options[index]?.[2]?.disabled);
  function setActive(index, step = 1, pointer = false) {
    if (!items.length) return;
    let at = ((index % items.length) + items.length) % items.length;
    for (let tried = 0; tried < items.length && isDisabled(at); tried += 1) {
      at = ((at + step) % items.length + items.length) % items.length;
    }
    if (isDisabled(at)) return;
    highlightOption(menu, items[at], pointer);
    menu.setAttribute('aria-activedescendant', items[at].id);
  }
  const selected = () => options.find(([v]) => v === current);
  const selectedLabel = () => selected()?.[1] ?? placeholder ?? options[0]?.[1] ?? '';
  function sync() {
    const match = selected() ?? (placeholder === undefined ? options[0] : null);
    const text = selectedLabel();
    caption.replaceChildren(...[match && iconFor?.(match[0]), renderLabel?.(text, current) ?? document.createTextNode(text)].filter(Boolean));
    caption.title = text;
    items.forEach((item, i) => item.setAttribute('aria-selected', String(options[i][0] === current)));
  }
  function open() {
    if (!menu.hidden || trigger.matches(':disabled') || !items.length) return;
    closeOpenSelects(el);
    menu.hidden = false;
    if (el.closest('.settings-modal, .settings-execution')) {
      // Keep the menu above scrolling panels and within its dialog, if any.
      menu.popover = 'manual';
      menu.showPopover();
      const position = () => {
        const rect = trigger.getBoundingClientRect();
        const bounds = el.closest('dialog, .settings-flow').getBoundingClientRect();
        if (rect.bottom <= Math.max(0, bounds.top) || rect.top >= Math.min(innerHeight, bounds.bottom)) return close();
        const viewport = window.visualViewport;
        const top = viewport?.offsetTop ?? 0;
        const below = (viewport?.height ?? innerHeight) + top - rect.bottom - 14;
        const above = rect.top - top - 14;
        const up = below < Math.min(320, menu.scrollHeight) && above > below;
        menu.style.width = Math.min(bounds.width - 24, Math.max(rect.width, 202)) + 'px';
        menu.style.maxHeight = Math.max(0, Math.min(320, up ? above : below)) + 'px';
        menu.style.left = Math.max(8, Math.min(rect.left, bounds.right - menu.offsetWidth - 12)) + 'px';
        menu.style.top = up ? 'auto' : rect.bottom + 5 + 'px';
        menu.style.bottom = up ? innerHeight - rect.top + 5 + 'px' : 'auto';
        menu.dataset.side = up ? 'above' : 'below';
      };
      position();
      const events = new AbortController();
      const opts = { signal: events.signal };
      window.addEventListener('resize', position, opts);
      window.visualViewport?.addEventListener('resize', position, opts);
      document.addEventListener('scroll', (event) => {
        if (!menu.contains(event.target)) position();
      }, { ...opts, capture: true });
      menu.addEventListener('beforetoggle', () => events.abort(), { once: true });
    }
    trigger.setAttribute('aria-expanded', 'true');
    setActive(Math.max(0, options.findIndex(([v]) => v === current)));
    menu.focus({ preventScroll: true });
  }
  function close({ focus = false } = {}) {
    if (menu.hidden) return;
    if (menu.matches(':popover-open')) menu.hidePopover();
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
    items = options.map(([optValue, text, meta], index) => {
      const disabled = Boolean(meta?.disabled);
      const hint = meta?.hint || '';
      return h('li', {
        class: `select-option ${disabled ? 'disabled' : ''}`.trim(),
        role: 'option',
        id: `${id}-opt-${index}`,
        title: hint ? `${text} · ${hint}` : text,
        ...(disabled ? { 'aria-disabled': 'true' } : {}),
        onclick: () => { if (!disabled) choose(optValue); },
      },
      h('div', { class: 'select-option-body' },
        h('b', {}, iconFor?.(optValue), renderLabel?.(text, optValue) ?? text),
        hint ? h('small', { class: 'select-option-hint' }, hint) : null),
      checkMark());
    });
    menu.classList.remove('option-highlight');
    menu.replaceChildren(...items);
    sync();
    if (menu.hidden) return;
    if (items.length) setActive(Math.max(0, options.findIndex(([v, , meta]) => v === (active ?? current) && !meta?.disabled)));
    else close({ focus: true });
  }
  function setDisabled(value) {
    if (value) close({ focus: true });
    trigger.disabled = value;
  }

  trackOptionPointer(menu, (index) => setActive(index, 1, true));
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
      ArrowDown: () => setActive(activeIndex() + 1, 1),
      ArrowUp: () => setActive(activeIndex() - 1, -1),
      Home: () => setActive(0, 1),
      End: () => setActive(items.length - 1, -1),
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

  return { el, trigger, get value() { return current; }, get label() { return selectedLabel(); }, setValue, setOptions, setDisabled };
}

function closeOpenSelects(except) {
  for (const node of document.querySelectorAll('.ui-select')) {
    if (node !== except) node._closeSelect?.();
  }
}

function setActiveOption(index, pointer = false) {
  const options = pickerOptions();
  if (!options.length) return;
  const at = (index + options.length) % options.length;
  highlightOption(pickerMenu, options[at], pointer);
  pickerMenu.setAttribute('aria-activedescendant', options[at].id);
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
  updateWaitingBadge(0);
  closeDrawer();
  activityInspector.invalidateCache();
  clearPageRefresh();
  main.dataset.page = '';
  render();
}
function renderPicker() {
  const current = state.instances.find((item) => item.id === state.instance);
  document.getElementById('instance-name').textContent = current ? `${current.displayName} · ${current.id}` : t("没有实例");
  picker.disabled = Boolean(sourceState.id) && state.instances.length === 0;
  pickerMenu.classList.remove('option-highlight');
  pickerMenu.replaceChildren(...state.instances.map((item, index) => h('li', {
    class: 'instance-option', role: 'option', id: `instance-option-${index}`, 'aria-selected': String(item.id === state.instance),
    onclick: () => pickInstance(item.id),
  }, h('b', {}, item.displayName), h('small', {}, item.id), checkMark())),
  ...(!sourceState.id ? [
    h('li', { class: 'instance-option instance-manage', role: 'option', id: 'instance-option-new', 'aria-selected': 'false',
      onclick: () => { closePicker({ focus: true }); location.hash = '#/instances/new'; },
    }, h('b', {}, t("+ 新建实例"))),
    h('li', { class: 'instance-option instance-manage-sub', role: 'option', id: 'instance-option-manage', 'aria-selected': 'false',
      onclick: () => { closePicker({ focus: true }); location.hash = '#/setup'; },
    }, h('b', {}, t("管理或删除实例…"))),
  ] : []));
}

trackOptionPointer(pickerMenu, (index) => setActiveOption(index, true));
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
const KBD_NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
const setKeyboardNav = (active) => document.documentElement.classList.toggle('kbd-nav', active);
document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (KBD_NAV_KEYS.has(event.key)) setKeyboardNav(true);
}, true);
for (const type of ['pointerdown', 'mousedown', 'touchstart']) {
  document.addEventListener(type, () => setKeyboardNav(false), true);
}
window.addEventListener('blur', () => setKeyboardNav(false));
document.addEventListener('visibilitychange', () => { if (document.hidden) setKeyboardNav(false); });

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

function interceptTaskHistoryLink(event) {
  const anchor = event.target?.closest?.('a[href^="#/task-history"]');
  if (!shouldInterceptTaskHistoryClick(event, anchor, { currentPage: state.page })) return;
  event.preventDefault();
  const returnFocus = drawer.contains(anchor) ? state.drawerReturn : anchor;
  taskHistoryDrawer.open(anchor.getAttribute('href'), returnFocus);
}
main.addEventListener('click', interceptTaskHistoryLink);
drawer.addEventListener('click', interceptTaskHistoryLink);

function trapDrawerFocus(event) {
  if (drawer.hidden || event.key !== 'Tab' || drawer.querySelector('dialog[open]')) return;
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
  if (event.key === 'Escape') {
    if (!drawer.querySelector('dialog[open]') && !settingsDialog.open) closeDrawer();
  } else trapDrawerFocus(event);
});
window.addEventListener('hashchange', route);

// The key form, in place of the page. A key that was saved and is refused has
// been replaced on the server.
function showLogin(refused = Boolean(storage.getItem(KEY_STORE)), draftKey = '') {
  settingsModal?.close();
  clearArkSession();
  if (settingsDialog.open) settingsDialog.close();
  state.seq += 1;
  clearPageRefresh();
  closeDrawer();
  document.querySelector('.app').classList.add('locked');
  main.dataset.page = '';
  const input = h('input', { type: 'password', name: 'key', autocomplete: 'current-password', required: true, 'aria-label': 'API key', placeholder: 'API key' });
  input.value = draftKey;
  const button = h('button', { class: 'btn primary', type: 'submit' }, t("进入"));
  const note = h('div', { class: 'login-note', role: 'alert' }, refused ? t("这个 key 不对，或已经在服务器上换过。") : '');
  const brandClone = document.querySelector('.brand-mark')?.cloneNode(true);
  show(h('form', { class: 'login panel', onsubmit: async (event) => {
    event.preventDefault();
    button.disabled = true;
    storage.setItem(KEY_STORE, input.value.trim());
    await start();
  } },
  brandClone ? h('div', { class: 'login-brand' }, brandClone, h('span', { class: 'brand-text' }, h('b', {}, 'SuperAgent'), h('small', {}, 'OpenViking'))) : null,
  h('h1', {}, t("SuperAgent 管理台")),
  h('p', { class: 'muted' }, t("这个管理台开启了远程访问，需要 API key。在运行 SuperAgent 的机器上执行 "), h('span', { class: 'mono' }, 'ovsa console auth --show'), t(" 查看。")),
  h('div', { class: 'login-row' }, input, button), note,
  h('p', { class: 'muted login-recovery' }, consoleAuthOffHint()),
  languagePicker((next) => {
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
    add: '<path d="M12 5v14M5 12h14"/>',
  };
  return svgIcon(paths[type], 'switch-icon');
}

function renderSourcePicker(picker = document.getElementById('source-picker')) {
  const control = createSelect({ label: t("数据来源"), value: sourceState.id,
    className: 'select-sm select-up',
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
  activityInspector.invalidateCache();
  updateWaitingBadge(0);
  updateDot('');
  renderPicker();
  if (resetRoute) {
    const page = state.page === 'activity' && isActivityEventsView() && !sourceState.activityOnly ? 'activity/events'
      : sourceAllows(state.page) ? state.page : id ? 'activity' : 'status';
    history.replaceState(history.state, '', '#/' + page);
  }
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

const NAV_GROUPS = localized(() => ({
  use: t("使用"),
  routing: t("调度与渠道"),
  instance: t("实例"),
}));

function labelShell() {
  settingsTrigger.querySelector('span').textContent = t("系统设置");
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  document.title = t("SuperAgent 管理台");
  document.querySelector('.brand').setAttribute('aria-label', document.title);
  for (const group of document.querySelectorAll('.sidebar .nav-group[data-nav-group]')) {
    group.textContent = NAV_GROUPS[group.dataset.navGroup] ?? group.textContent;
  }
  for (const link of document.querySelectorAll('.sidebar a[data-page]')) {
    const label = link.querySelector('.nav-label') ?? link.querySelector('span');
    if (label) label.textContent = PAGES[link.dataset.page][0];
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
