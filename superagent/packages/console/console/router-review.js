// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { language, localized, t } from './i18n.js';
import { inputSections, readableText, routerInputView } from './router-input.js';
import { timelineScroll } from './timeline-scroll.js';
import {
  buildReviewIndex,
  readReviewForSeq,
  renderHighlightedJson,
  VERDICT_META,
} from './activity-inspector.js';
import {
  avatarInitial,
  avatarTone,
  classifyDecision,
  extractRecallHints,
  flowFingerprint,
  groupFeedEntries,
  scopesFingerprint,
  SESSION_POLL_MS,
} from './session-feed.js';
import { createSessionCanvas } from './session-canvas.js';

const displayTime = (at, options) => new Date(at).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', options);
const groupKey = (scope) => JSON.stringify([scope.connector, scope.chat]);
const topicName = (scope) => scope.threadPreview || scope.thread || t("主会话");

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  filter: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="10" y1="18" x2="14" y2="18"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>',
  arrowUp: '<path d="M12 19V5"/><path d="M5 12l7-7 7 7"/>',
  arrowDown: '<path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/>',
  chevronRight: '<path d="M9 18l6-6-6-6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  review: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  timeline: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1.2"/><circle cx="4" cy="12" r="1.2"/><circle cx="4" cy="18" r="1.2"/>',
  swimlane: '<line x1="3" y1="6" x2="21" y2="6"/><rect x="4" y="10" width="9" height="4" rx="1.5"/><rect x="11" y="16" width="9" height="4" rx="1.5"/>',
  canvas: '<rect x="3" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/><path d="M10 7h4M10 7c2 0 2 10 4 10"/>',
};

function icon(name, cls = 'conv-ico') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[name] || '';
  return svg;
}

function vikaMarkSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'conv-vika-mark');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<path d="M19 84H31L70 16.45H65.5ZM37 84 76 16.45V84Z"/>';
  return svg;
}

const DECISION_TYPES = {
  worker: () => t("关联 Worker"),
  silent: () => t("不回复"),
  delivered: () => t("已决定发送"),
  covered: () => t("与另一条消息一起处理"),
  held: () => t("监听暂留"),
  missing: () => t("缺少决策"),
  pending: () => t("已进入 Router，尚无决策记录"),
  unseen: () => t("未找到 Router 输入记录"),
};

const CASE_DECISIONS = localized(() => ({
  create: t("新建 Worker"),
  route: t("交给已有任务"),
  reopen: t("给已有任务开启新一轮"),
  silent: t("保持沉默（不回复）"),
  delivered: t("已决定发送"),
  missing: t("缺少决策"),
  unsettled: t("未找到处理结果"),
}));

const ROUND_END_LABELS = localized(() => ({
  done: t("Worker 本轮完成"),
  blocked: t("Worker 本轮受阻"),
  failed: t("Worker 本轮失败"),
  dropped: t("Worker 判定无需处理"),
  stopped: t("本轮已停止"),
}));

const OUTBOUND_STATES = localized(() => ({
  SENT: t("执行成功"),
  FAILED: t("执行失败"),
  PENDING: t("待处理"),
  UNCERTAIN: t("结果未知"),
}));

const SENT_MESSAGE_LABELS = localized(() => ({
  'message.reply': t("回复已发送"),
  'message.send': t("消息已发送"),
}));

const SECTION_LABELS = localized(() => ({
  input: t("输入正文"),
  message: t("收到的消息"),
  context: t("补充上下文"),
  preferences: t("附带偏好"),
  recall: t("自动召回"),
  handback: t("Worker 退回消息"),
  report: t("Worker 报告"),
}));

const CHANNEL_BRANDS = new Set(['lark', 'weixin', 'email', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']);

function decisionTone(kind) {
  if (kind === 'worker' || kind === 'delivered') return 'info';
  if (kind === 'missing') return 'warn';
  return '';
}

function formatDirTime(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const now = new Date();
  const locale = language === 'zh' ? 'zh-CN' : 'en';
  if (date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate()) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
  }
  return date.toLocaleDateString(locale, { year: 'numeric', month: 'numeric', day: 'numeric' });
}

function formatClock(ms, withSeconds = false) {
  if (!ms) return '';
  const locale = language === 'zh' ? 'zh-CN' : 'en';
  return new Date(ms).toLocaleTimeString(locale, withSeconds
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatInstant(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', { hour12: false });
}

function formatDayDivider(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const md = displayTime(ms, { month: 'short', day: 'numeric' });
  if (d.toDateString() === today.toDateString()) return `${t("今天")} · ${md}`;
  if (d.toDateString() === yesterday.toDateString()) return `${t("昨天")} · ${md}`;
  if (d.getFullYear() === today.getFullYear()) return md;
  return displayTime(ms, { year: 'numeric', month: 'short', day: 'numeric' });
}

function oneLineText(text, limit = 72) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

function shortId(value) {
  const s = String(value ?? '');
  if (s.length <= 20) return s;
  return `${s.slice(0, 12)}…${s.slice(-6)}`;
}

function downloadJson(h, root, filename, payload) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const a = h('a', { href: url, download: filename });
  root.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function routingLabel(target, seq) {
  if (target.relation !== 'route') return CASE_DECISIONS[target.relation] || t("关联 Worker");
  const inputs = (target.inputs ?? []).filter((input) => input.seq === seq);
  if (inputs.some((input) => input.role === 'owner')) return t("交给已有任务处理");
  if (inputs.length && inputs.every((input) => input.role === 'context')) return t("给已有任务补充背景");
  return t("关联已有任务");
}

function buildCaseMilestones(result) {
  const { anchor, decisionPoint: point, router, targets } = result;
  const events = [{
    at: anchor.knownAt || anchor.at,
    label: anchor.knownAt ? t("实例收到消息") : t("消息创建"),
    desc: anchor.sender ? `${anchor.sender}${anchor.seq != null ? ` · #${anchor.seq}` : ''}` : (anchor.seq != null ? `#${anchor.seq}` : ''),
    state: '',
  }];

  const handbacks = (router?.actionEvidence ?? []).filter((ev) =>
    ev.kind === 'task.handed_back' && ev.inboundSeq === anchor.seq);
  const usedHandbacks = new Set();

  for (const target of targets ?? []) {
    const taskLabel = t("{0} · 第 {1} 轮", target.id, target.round);
    events.push({
      at: target.at,
      label: t("Router · {0}", routingLabel(target, anchor.seq)),
      desc: target.title ? `${taskLabel} · ${target.title}` : taskLabel,
      state: 'highlight',
    });
    for (const input of (target.inputs ?? []).filter((i) => i.seq === anchor.seq)) {
      if (input.handedBackAt) {
        const hb = handbacks.find((ev) => !usedHandbacks.has(ev.id) && ev.task === target.id);
        if (hb) usedHandbacks.add(hb.id);
        const reason = hb?.summary?.text?.replace(/^t\d+ handed back \d+:\s*/, '') || '';
        events.push({
          at: input.handedBackAt,
          label: t("Worker 退回消息"),
          desc: reason ? `${taskLabel} · ${reason}` : taskLabel,
          state: 'warn',
        });
      }
    }
    const endLabel = ROUND_END_LABELS[target.outcome];
    if (target.endedAt && endLabel) {
      events.push({
        at: target.endedAt,
        label: endLabel,
        desc: taskLabel,
        state: ['done', 'dropped'].includes(target.outcome) ? 'done' : 'warn',
      });
    }
  }

  if (point?.tool && !((targets?.length) && ['task_route', 'task_create'].includes(point.tool.tool))) {
    const toolLabels = {
      stay_silent: t("保持沉默（不回复）"),
      reply_message: t("回复消息"),
      send_message: t("发送消息"),
      notify_owner: t("通知负责人"),
      task_create: t("新建 Worker"),
      task_route: CASE_DECISIONS[point.selected] || t("路由到 Worker"),
    };
    events.push({
      at: point.tool.at,
      label: t("Router · {0}", toolLabels[point.tool.tool] || point.tool.tool),
      desc: point.tool.tool,
      state: 'highlight',
    });
  } else if (point?.ledger) {
    const { at, outcome, coveredBy } = point.ledger;
    if (coveredBy && outcome === 'delivered') {
      events.push({ at, label: t("Router 登记合并回复"), desc: '', state: 'highlight' });
    } else if (coveredBy && outcome === 'silent') {
      events.push({ at, label: t("Router 合并决定不回复"), desc: '', state: '' });
    } else if (outcome !== 'silent' || !(targets?.length)) {
      events.push({ at, label: CASE_DECISIONS[outcome] || outcome, desc: '', state: outcome === 'delivered' ? 'done' : '' });
    }
  }

  for (const record of router?.sideEffects ?? []) {
    const sentLabel = record.status === 'SENT' && SENT_MESSAGE_LABELS[record.action];
    events.push({
      at: record.at,
      label: sentLabel || t("外发 · {0}", OUTBOUND_STATES[record.status] || record.status),
      desc: record.content?.text ? oneLineText(record.content.text, 76) : '',
      state: record.status === 'SENT' ? 'done' : 'warn',
    });
  }

  return events.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
}

export function routerReviewView({
  h, instance, instanceId, sourceId, errorText, alive, createSelect,
  reviewLookup,
  initialScope, initialChannel = '', initialMessage, initialMode = 'timeline', initialFocusTask = null,
  onScopeChange, channelLabel,
  onOpenTask = null,
  activityInspector = null,
  buildTrace = null,
  shortTool = (name) => String(name ?? '').split('__').at(-1),
  duration = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : ''),
  tokens = (n) => (n == null ? '—' : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)),
  runtimeLabel = (id) => id || '—',
  deliveryText = {},
  channelType = (id) => (/^email-/.test(String(id ?? '')) ? 'email' : id),
  onCleanup = null,
  onLiveSync = null,
}) {
  const status = (className = '') => h('div', { class: 'muted review-status ' + className, role: 'status' });
  const select = (label, onChange, options = [], value, placeholder = label) => {
    const control = createSelect({ label, onChange, options, value, placeholder, className: 'select-sm' });
    control.setDisabled(true);
    return control;
  };
  const channel = select(t("选择渠道"), changeChannel);
  const topic = select(t("选择话题"), changeTopic);
  const filterOptions = [
    ['all', t("全部消息")],
    ['bot', t("只看 Bot")],
    ['unmarked', t("未标注")],
    ['worker', t("关联 Worker")],
  ];
  let messageFilterValue = 'all';

  const workspace = h('section', { class: 'panel conv-workspace', 'aria-label': t("会话") });

  // ==================== Column 1: Session List Pane ====================
  const dirSearch = h('input', {
    type: 'search',
    class: 'conv-dir-search',
    placeholder: t("搜索会话…"),
    'aria-label': t("搜索会话名称…"),
    oninput: () => {
      dirQuery = dirSearch.value.trim().toLowerCase();
      renderDirectory();
    },
  });
  const searchBox = h('div', { class: 'conv-search-box' }, icon('search', 'conv-search-ico'), dirSearch);
  const channelWrap = h('div', { class: 'conv-dir-channel', hidden: true }, channel.el);
  const searchRow = h('div', { class: 'conv-dir-search-row' }, searchBox, channelWrap);
  const typePills = h('div', { class: 'conv-dir-segment', role: 'tablist', 'aria-label': t("会话类型") });
  const dirList = h('div', { class: 'conv-dir-list', role: 'listbox', 'aria-label': t("会话列表") });
  const scopeStatus = status('conv-dir-status');
  const scopeMore = h('button', { type: 'button', class: 'conv-dir-more', hidden: true }, t("加载更多"));
  const dirPane = h('aside', { class: 'conv-dir', 'aria-label': t("会话列表") },
    h('div', { class: 'conv-dir-head' }, searchRow, typePills),
    dirList,
    h('div', { class: 'conv-dir-foot' }, scopeStatus, scopeMore));

  // ==================== Column 2: Message Stream Pane ====================
  const mainHeadAvatar = h('div', { class: 'conv-head-avatar' });
  const mainTitle = h('h2', { class: 'conv-main-title' }, t("会话"));
  const mainChannelPill = h('span', { class: 'conv-channel-pill', hidden: true });
  const mainMeta = h('div', { class: 'conv-main-meta' });

  const topicTrack = h('div', { class: 'conv-topic-track', role: 'tablist', 'aria-label': t("会话话题") });
  const topicWrap = h('div', { class: 'conv-topic-overflow', hidden: true }, topic.el);
  const topicStrip = h('div', { class: 'conv-topic-strip', hidden: true }, topicTrack, topicWrap);

  // Filter & Locate Popover (secondary debug/locate controls)
  const filterPanel = h('div', {
    id: 'review-flow-filters',
    class: 'conv-filter-popover',
    role: 'dialog',
    'aria-label': t("筛选与定位"),
    hidden: true,
  });
  const filterBadgeDot = h('span', { class: 'conv-btn-dot', hidden: true });
  const filterToggle = h('button', {
    type: 'button',
    class: 'conv-head-btn review-flow-filter-toggle',
    'aria-controls': filterPanel.id,
    'aria-expanded': 'false',
    onclick: (event) => {
      event.stopPropagation();
      setFiltersOpen(filterPanel.hidden);
    },
  }, icon('filter'), h('span', {}, t("筛选与定位")), filterBadgeDot);

  const viewToggle = h('div', {
    class: 'seg-pill conv-view-toggle',
    role: 'tablist',
    'aria-label': t("会话视图模式"),
  });

  const drawerToggle = h('button', {
    type: 'button',
    class: 'conv-head-btn conv-drawer-toggle',
    'aria-controls': 'router-review-details',
    'aria-expanded': 'false',
    onclick: () => toggleDrawerFromHeader(),
  }, icon('panel'), h('span', {}, t("决策审查")));

  const filterPillsWrap = h('div', { class: 'conv-pop-pills', role: 'group', 'aria-label': t("筛选已加载的消息") });
  const decision = select(t("定位决策类型"), changeDecision, [
    ['', t("选择决策类型")],
    ...Object.entries(DECISION_TYPES).map(([value, label]) => [value, label()]),
  ]);
  const previous = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const next = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const locator = h('div', { class: 'review-flow-locator', hidden: true },
    h('div', { class: 'conv-pop-label' }, t("按决策类型定位")),
    h('div', { class: 'conv-pop-locator-row' }, decision.el, previous, next));
  const messageFilterSection = h('div', { class: 'conv-pop-section', hidden: true },
    h('div', { class: 'conv-pop-label' }, t("消息筛选")),
    filterPillsWrap);
  const lookupNode = reviewLookup ? reviewLookup() : null;
  const lookupSection = lookupNode ? h('div', { class: 'conv-pop-section' },
    h('div', { class: 'conv-pop-label' }, t("按序号或任务 ID 直达")),
    lookupNode) : null;
  const chatIdChip = h('code', { class: 'conv-chat-id-chip', hidden: true });
  const copyChatIdBtn = h('button', {
    type: 'button',
    class: 'conv-copy-id-btn',
    hidden: true,
    onclick: async () => {
      if (!scope?.chat) return;
      try {
        await navigator.clipboard?.writeText(scope.chat);
        copyChatIdBtn.textContent = t("已复制");
        setTimeout(() => {
          if (copyChatIdBtn.isConnected) copyChatIdBtn.textContent = t("复制会话 ID");
        }, 1600);
      } catch {
        copyChatIdBtn.textContent = scope.chat;
      }
    },
  }, t("复制会话 ID"));
  const chatIdRow = h('div', { class: 'conv-pop-meta-row', hidden: true }, chatIdChip, copyChatIdBtn);

  filterPanel.append(messageFilterSection, locator, lookupSection, chatIdRow);

  const feedMoreLabel = t("加载更早消息");
  const feedMoreText = h('span', {}, feedMoreLabel);
  const feedMore = h('button', { type: 'button', class: 'conv-load-older-btn', hidden: true }, icon('arrowUp', 'conv-ico-xs'), feedMoreText);
  const loadOlderBar = h('div', { class: 'conv-load-older-bar', hidden: true }, feedMore);
  const feedError = status('review-flow-error');
  const locationStatus = status('review-location-status');
  const activeFilterTag = h('div', { class: 'conv-active-filter-tag', hidden: true });
  const feedbackBar = h('div', { class: 'review-flow-feedback' }, activeFilterTag, locationStatus, feedError);

  const feed = h('ol', { class: 'conv-feed-inner', 'aria-label': t("会话消息流") });
  const feedViewport = h('div', { class: 'conv-feed-scroll timeline-viewport' }, loadOlderBar, feed);
  const floatingLatest = h('button', {
    type: 'button',
    class: 'conv-floating-latest',
    hidden: true,
    onclick: () => jumpToLatest(),
  }, icon('arrowDown', 'conv-ico-xs'), h('span', {}, t("回到最新消息")));
  const streamFooterLeft = h('span', { class: 'conv-stream-foot-hint' }, t("只读回看视图 · 点击消息下方“查看决策”展开路由与执行详情"));
  const streamFooterRight = h('span', { class: 'conv-stream-foot-right num' });
  const streamFooter = h('footer', { class: 'conv-stream-foot' }, streamFooterLeft, streamFooterRight);
  const sessionCanvas = createSessionCanvas({
    h,
    createSelect,
    makeAvatar: (label, opts) => makeAvatar(label, opts),
    runtimeLabel,
    initialStyle: initialMode === 'causal' ? 'causal' : 'gantt',
    hideStyleSwitcher: true,
    onSelectMessage: (item) => openHandlerFor(item)(),
    onSelectTask: (taskId, triggerEl) => {
      if (onOpenTask) {
        hideReview(false);
        onOpenTask(taskId, triggerEl);
      } else {
        location.hash = `#/tasks/${encodeURIComponent(taskId)}`;
      }
    },
    onLoadOlder: () => {
      if (feedCursor && !locating) void loadMessages();
    },
  });
  const feedInner = h('div', { class: 'conv-feed-wrap' }, feedViewport, sessionCanvas.el, floatingLatest, streamFooter);

  // ==================== Column 3: Integrated Decision & Review Drawer ====================
  const scrim = h('div', { class: 'conv-review-scrim', hidden: true, onclick: () => hideReview(true) });
  const evidence = h('aside', {
    id: 'router-review-details',
    class: 'conv-review-drawer',
    role: 'region',
    'aria-label': t("决策与审查"),
    hidden: true,
  });
  const sideTitle = h('h2', { class: 'conv-drawer-title', tabindex: '-1' }, t("决策与审查"));
  const sideSubtitle = h('div', { class: 'conv-drawer-subtitle' });
  const sideStatus = h('div', { class: 'review-side-status', role: 'status' });
  const drawerPrev = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const drawerNext = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const drawerNav = h('div', { class: 'review-side-nav', hidden: true }, drawerPrev, drawerNext);
  const drawerReviewSlot = h('div', { class: 'conv-drawer-review-slot' });
  const closeReview = h('button', {
    type: 'button',
    class: 'conv-drawer-close',
    'aria-label': t("关闭审查"),
    title: t("关闭审查"),
    onclick: () => hideReview(true),
  }, icon('close'));
  const drawerTabsEl = h('div', { class: 'conv-drawer-tabs', role: 'tablist', 'aria-label': t("审查视图") });
  const sideContent = h('div', { class: 'conv-drawer-body', tabindex: '0' });
  const drawerFootEl = h('footer', { class: 'conv-drawer-foot' });
  evidence.append(
    h('header', { class: 'conv-drawer-head' },
      h('div', { class: 'conv-drawer-title-group' }, sideTitle, sideSubtitle),
      h('div', { class: 'conv-drawer-head-actions' }, drawerNav, drawerReviewSlot, closeReview)),
    sideStatus,
    drawerTabsEl,
    sideContent,
    drawerFootEl);

  const empty = (text) => h('li', { class: 'empty' }, text);

  // ==================== State ====================
  const groups = new Map();
  const channels = new Map();
  const catalogs = new Map();
  let selectedChannel = initialChannel;
  let typeFilter = 'all';
  let dirQuery = '';
  let scopedCatalog = false;
  const entries = new Map();
  const bySeq = new Map();
  const flowTasks = new Map();
  const discoveredPeerNames = new Map();
  let reviewIndex = buildReviewIndex(sourceId, instanceId);
  let scope, feedCursor;
  let focusMessage;
  let viewMode = (initialMode === 'causal' || initialMode === 'gantt')
    ? initialMode
    : initialMode === 'canvas'
      ? (sessionCanvas.getCanvasStyle() === 'causal' ? 'causal' : 'gantt')
      : 'timeline';
  const isCanvasMode = () => viewMode === 'gantt' || viewMode === 'causal';
  let focusTaskId = initialFocusTask || null;
  let generation = 0;
  let activeKey = null;
  let activeItem = null;
  let locatedKey = null;
  let locatorRun = 0;
  let locating = false;
  let loadedOlder = false;
  let isHistoricalJump = false;
  let scrolledAway = false;
  let lastFlowFp = '';
  let lastScopesFp = '';
  let lastSyncAt = null;
  let pollTimer = null;
  let pollInFlight = false;
  let disposed = false;

  // Drawer internal state
  let drawerTab = 'basis';
  let drawerGen = 0;
  let drawerCaseBefore = null;
  let drawerCaseAfter = null;
  let drawerBeforeEntries = [];
  let drawerBeforeNextOffset = null;
  let drawerLoadingOlderCtx = false;
  let drawerOlderCtxError = null;
  let drawerBeforeLoading = false;
  let drawerBeforeError = null;
  let drawerAfterLoading = false;
  let drawerTraceData = null;
  let drawerTraceLoading = false;
  let drawerTraceError = null;
  let drawerTraceFilter = 'all';

  const scroll = timelineScroll(feedViewport, {
    content: feed,
    loadOlder: () => { if (feedCursor && !locating) void loadMessages(); },
  });

  function updateFloatingLatest() {
    if (isCanvasMode()) {
      floatingLatest.hidden = true;
      return;
    }
    const distance = feedViewport.scrollHeight - feedViewport.scrollTop - feedViewport.clientHeight;
    scrolledAway = distance > 160;
    floatingLatest.hidden = !(isHistoricalJump || scrolledAway);
  }

  feedViewport.addEventListener('scroll', updateFloatingLatest, { passive: true });

  function jumpToLatest() {
    if (isHistoricalJump && scope) {
      chooseScope(scope, scope.view);
      return;
    }
    feedViewport.scrollTo?.({ top: feedViewport.scrollHeight, behavior: 'smooth' });
    if (!feedViewport.scrollTo) scroll.latest();
    scrolledAway = false;
    updateFloatingLatest();
  }

  // ==================== Global Event Listeners & Cleanup ====================
  function onDocumentKeydown(event) {
    if (!workspace.isConnected || disposed) {
      cleanup();
      return;
    }
    if (event.key === 'Escape') {
      if (!filterPanel.hidden) {
        event.preventDefault();
        setFiltersOpen(false);
        filterToggle.focus({ preventScroll: true });
      } else if (!evidence.hidden && !document.getElementById('review-modal')?.open) {
        event.preventDefault();
        hideReview(true);
      }
    }
  }

  function onDocumentClick(event) {
    if (!workspace.isConnected || disposed) {
      cleanup();
      return;
    }
    if (!filterPanel.hidden && !filterPanel.contains(event.target) && !filterToggle.contains(event.target)) {
      setFiltersOpen(false);
    }
  }

  function onVisibilityChange() {
    if (disposed || !workspace.isConnected) {
      cleanup();
      return;
    }
    if (!document.hidden) void silentRefresh();
  }

  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('visibilitychange', onVisibilityChange);

  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (pollTimer != null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    sessionCanvas.destroy();
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  onCleanup?.(cleanup);

  function setFiltersOpen(open) {
    filterPanel.hidden = !open;
    filterToggle.setAttribute('aria-expanded', String(open));
    filterToggle.classList.toggle('active', open);
  }

  function syncFilterIndicator() {
    const active = messageFilterValue !== 'all' || Boolean(decision.value);
    filterBadgeDot.hidden = !active;
    if (messageFilterValue !== 'all') {
      const label = filterOptions.find(([id]) => id === messageFilterValue)?.[1] || messageFilterValue;
      activeFilterTag.hidden = false;
      activeFilterTag.replaceChildren(
        h('span', {}, t("当前筛选：{0}", label)),
        h('button', {
          type: 'button',
          class: 'conv-clear-filter-btn',
          onclick: () => setMessageFilter('all'),
        }, t("清除筛选")));
    } else {
      activeFilterTag.hidden = true;
      activeFilterTag.replaceChildren();
    }
    filterPillsWrap.replaceChildren(...filterOptions.map(([id, label]) => h('button', {
      type: 'button',
      class: `conv-pop-pill${messageFilterValue === id ? ' active' : ''}`,
      'aria-pressed': String(messageFilterValue === id),
      onclick: () => setMessageFilter(id),
    }, label)));
  }

  function setMessageFilter(nextValue) {
    if (messageFilterValue === nextValue) return;
    messageFilterValue = nextValue;
    syncFilterIndicator();
    updateMainHeader();
    refreshReviewIndex();
    renderMessages();
    scroll.latest();
    updateFloatingLatest();
  }

  function refreshReviewIndex() {
    reviewIndex = buildReviewIndex(sourceId, instanceId);
  }

  const isBot = (item) => item.source === 'outbox';
  const isMarked = (item) => item?.seq != null && reviewIndex.has(item.seq);
  const reviewForSeq = (seq) => (seq != null ? reviewIndex.get(seq) ?? readReviewForSeq({ sourceId, instanceId, seq }) : null);
  const person = (item) => item?.sender ||
    (item?.senderId ? t("成员 · {0}", '…' + item.senderId.slice(-6)) : t("发言者未知"));
  const entryKey = (item) => item.source + ':' + (item.seq ?? item.id);

  function rowFor(key) {
    if (!key) return null;
    for (const el of feed.querySelectorAll('[data-entry-key]')) {
      if (el.dataset.entryKey === key) return el;
    }
    return Array.from(feed.children).find((row) => row.dataset.timelineKey === key) ?? null;
  }

  function clusterFootFor(key) {
    if (!key) return null;
    for (const el of feed.querySelectorAll('[data-cluster-primary-key]')) {
      if (el.dataset.clusterPrimaryKey === key) return el;
    }
    return null;
  }

  function applyRowSelection(key, selected) {
    const row = rowFor(key);
    if (row) {
      row.classList.toggle('review-flow-selected', selected);
      if (row.classList.contains('conv-agent-card')) {
        row.classList.toggle('selected', selected);
        row.closest('.conv-cluster-agent')?.classList.toggle('review-flow-selected', selected);
      }
      row.querySelectorAll('.conv-review-trigger').forEach((btn) => {
        btn.setAttribute('aria-expanded', String(selected));
        btn.classList.toggle('active', selected);
      });
    }
    const foot = clusterFootFor(key);
    if (foot) {
      foot.classList.toggle('selected', selected);
      foot.querySelectorAll('.conv-review-trigger').forEach((btn) => {
        btn.setAttribute('aria-expanded', String(selected));
        btn.classList.toggle('active', selected);
      });
    }
  }

  function selectRow(key) {
    applyRowSelection(activeKey, false);
    activeKey = key;
    applyRowSelection(activeKey, true);
    sessionCanvas.setSelection(activeKey, focusTaskId);
  }

  function setLocationStatus(text) {
    locationStatus.textContent = text;
    sideStatus.textContent = text;
  }

  function setLocatedRow(key) {
    const prev = rowFor(locatedKey);
    if (prev && (!focusMessage || prev.dataset.entryKey !== `connector_events:${focusMessage.seq}`)) {
      prev.classList.remove('review-flow-located');
    }
    locatedKey = key;
    rowFor(locatedKey)?.classList.add('review-flow-located');
  }

  function makeAvatar(label, { chatType = null, peerName = null, channelSource = null, seed = label, size = 'md', kind = null } = {}) {
    const initial = avatarInitial(label, { chatType, peerName });
    const tone = avatarTone(seed, kind || (chatType === 'p2p' ? 'p2p' : 'group'));
    const circle = h('div', { class: `conv-avatar-circle ${tone}` }, initial);
    let corner = null;
    if (channelSource) {
      const chType = channelType(channelSource);
      corner = h('span', { class: 'conv-channel-corner', title: channelLabel(channelSource, channelSource) },
        CHANNEL_BRANDS.has(chType)
          ? h('img', { src: `/brand/${chType}.svg`, alt: '' })
          : h('span', { class: 'conv-channel-corner-txt' }, channelLabel(channelSource, channelSource).slice(0, 1)));
    }
    return h('div', { class: `conv-avatar-wrap size-${size}`, 'aria-hidden': 'true' }, circle, corner);
  }

  // Build a compatible round object for activityInspector.openReviewModal
  function buildReviewRound(item) {
    const bot = isBot(item);
    const seq = bot ? item.inboundSeq : item.seq;
    if (seq == null) return null;
    const inbound = bot ? bySeq.get(seq) : item;
    const scopes = scope ? (groups.get(groupKey(scope)) ?? [scope]) : [];
    const rep = scopes.find((s) => s.name) ?? scopes[0] ?? scope;
    const source = rep?.source ?? (scope ? channels.get(scope.connector) : null) ?? scope?.connector ?? null;
    const workers = (inbound?.workers ?? []).map((id) => ({ id }));
    const kind = inbound ? classifyDecision(inbound) : 'delivered';
    const matchedOutbox = bot
      ? item
      : [...entries.values()].find((entry) => isBot(entry) && entry.inboundSeq === seq) ?? null;
    const decisionMap = {
      worker: 'task',
      silent: 'silent',
      delivered: matchedOutbox ? 'reply' : 'recorded',
      missing: 'missing',
      covered: 'covered',
      held: 'queued',
      pending: 'processing',
      unseen: 'unrecorded',
    };
    const replies = matchedOutbox
      ? [{
        state: matchedOutbox.status === 'UNCERTAIN' ? 'uncertain' : 'sent',
        action: 'message.reply',
        text: matchedOutbox.content?.text || '',
        at: matchedOutbox.at,
      }]
      : [];
    const chatName = rep ? displayChatName(rep, scopes) : null;
    return {
      seq,
      eventId: inbound?.eventId || `seq-${seq}`,
      sender: inbound ? person(inbound) : t("发言者未知"),
      text: inbound?.content?.text || '',
      messageType: inbound?.messageType || 'text',
      at: inbound?.at || item.at,
      source,
      sourceType: rep?.chatType || null,
      sourceName: rep?.chatType === 'p2p' ? null : chatName,
      group: chatName,
      chatType: rep?.chatType || null,
      threadId: scope?.view === 'thread' ? topicName(scope) : inbound?.threadId || null,
      decision: decisionMap[kind] || 'unrecorded',
      tasks: workers,
      replies,
    };
  }

  function openHumanReviewModal(item, triggerEl) {
    const round = buildReviewRound(item);
    if (!round) return;
    if (activityInspector?.openReviewModal) {
      const fromDrawer = Boolean(triggerEl && evidence.contains(triggerEl));
      const targetSeq = String(round.seq);
      const resolveFocus = () => {
        if (fromDrawer && !evidence.hidden) {
          const drawerBtn = drawerReviewSlot.querySelector(`[data-review-seq="${targetSeq}"]`);
          if (drawerBtn?.isConnected) return drawerBtn;
        }
        const feedBtn = feed.querySelector(`[data-review-seq="${targetSeq}"]`);
        if (feedBtn?.isConnected) return feedBtn;
        return triggerEl?.isConnected ? triggerEl : null;
      };
      activityInspector.openReviewModal({
        round,
        triggerEl,
        restoreFocus: resolveFocus,
        onSaved: () => {
          const position = scroll.capture();
          refreshReviewIndex();
          renderMessages();
          scroll.restore(position);
          if (!evidence.hidden && activeItem) renderDrawerHeader();
        },
        onOpenDrawer: (_targetRound, tab) => {
          drawerTab = tab || 'basis';
          openReview(item, { focusDetails: true, initialTab: drawerTab });
        },
      });
    } else {
      openReview(item, { focusDetails: true });
    }
  }

  function renderHumanReviewBtn(item, { compact = false } = {}) {
    const bot = isBot(item);
    const seq = bot ? item.inboundSeq : item.seq;
    if (seq == null) return null;
    const review = reviewForSeq(seq);
    const verdict = review?.decision ? VERDICT_META[review.decision] : null;
    if (verdict) {
      return h('button', {
        type: 'button',
        class: `conv-action-btn reviewed ${verdict.cls}${compact ? ' compact' : ''}`,
        'data-review-seq': String(seq),
        title: t("查看或修改人工评审"),
        'aria-label': t("消息 #{0} 评审：{1}", seq, verdict.label),
        onclick: (event) => {
          event.stopPropagation();
          openHumanReviewModal(item, event.currentTarget);
        },
      },
      h('span', { class: 'conv-verdict-mark', 'aria-hidden': 'true' }, verdict.icon),
      h('span', {}, t("已评审 · {0}", verdict.label)));
    }
    return h('button', {
      type: 'button',
      class: `conv-action-btn${compact ? ' compact' : ''}`,
      'data-review-seq': String(seq),
      title: t("对该决策发起人工评审"),
      'aria-label': t("评审消息 #{0}", seq),
      onclick: (event) => {
        event.stopPropagation();
        openHumanReviewModal(item, event.currentTarget);
      },
    }, icon('review', 'conv-ico-xs'), h('span', {}, t("人工评审")));
  }

  // ==================== Integrated 3-Tab Right Drawer ====================
  const DRAWER_TABS = localized(() => ([
    ['basis', t("决策依据")],
    ['trace', t("执行轨迹")],
    ['context', t("对话上下文")],
  ]));

  function resetDrawerData() {
    drawerGen += 1;
    drawerCaseBefore = null;
    drawerCaseAfter = null;
    drawerBeforeEntries = [];
    drawerBeforeNextOffset = null;
    drawerLoadingOlderCtx = false;
    drawerOlderCtxError = null;
    drawerBeforeLoading = false;
    drawerBeforeError = null;
    drawerAfterLoading = false;
    drawerTraceData = null;
    drawerTraceLoading = false;
    drawerTraceError = null;
    drawerTraceFilter = 'all';
  }

  function hideReview(restoreFocus = false) {
    if (evidence.hidden) return;
    drawerGen += 1;
    const trigger = clusterFootFor(activeKey)?.querySelector('.conv-review-trigger')
      ?? rowFor(activeKey)?.querySelector('.conv-review-trigger');
    selectRow(null);
    setLocatedRow(null);
    activeItem = null;
    setLocationStatus('');
    sideContent.replaceChildren();
    drawerFootEl.replaceChildren();
    evidence.hidden = true;
    scrim.hidden = true;
    workspace.classList.remove('has-review');
    drawerToggle.classList.remove('active');
    drawerToggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  function toggleDrawerFromHeader() {
    if (!evidence.hidden) {
      hideReview(false);
      return;
    }
    const list = [...entries.values()];
    const candidate = [...list].reverse().find((it) => !isBot(it)) || list.at(-1);
    if (candidate) openReview(candidate, { focusDetails: true });
  }

  function currentDrawerSeq() {
    if (!activeItem) return null;
    return isBot(activeItem) ? activeItem.inboundSeq : activeItem.seq;
  }

  function drawerDecisionSummary(item, reviewCase) {
    const bot = isBot(item);
    const seq = bot ? item.inboundSeq : item.seq;
    const inbound = bot ? bySeq.get(seq) : item;
    const targets = reviewCase?.targets ?? [];
    const workers = targets.length ? targets.map((tg) => tg.id) : (inbound?.workers ?? []);
    const selected = reviewCase?.decisionPoint?.selected;
    const kind = inbound ? classifyDecision(inbound) : (selected || 'delivered');
    let label = t("决策详情");
    let badgeTone = '';
    if (workers.length) {
      const rel = targets[0]?.relation;
      label = rel === 'create'
        ? t("新建任务 {0}", workers[0])
        : rel === 'reopen'
          ? t("重开任务 {0}", workers[0])
          : t("追加至任务 {0}", workers.join('、'));
      badgeTone = 'accent';
    } else if (selected === 'silent' || kind === 'silent') {
      label = t("保持沉默（不回复）");
      badgeTone = 'silent';
    } else if (selected === 'delivered' || kind === 'delivered' || bot) {
      label = t("已直接回复");
      badgeTone = 'ok';
    } else if (kind === 'missing') {
      label = t("缺少决策");
      badgeTone = 'warn';
    } else {
      label = (DECISION_TYPES[kind] && DECISION_TYPES[kind]()) || CASE_DECISIONS[selected] || t("决策详情");
    }
    return { label, badgeTone, workers, seq, inbound };
  }

  function renderDrawerHeader() {
    if (!activeItem) return;
    const { label, seq } = drawerDecisionSummary(activeItem, drawerCaseBefore);
    sideTitle.textContent = t("决策与审查");
    const ts = formatClock(activeItem.at);
    sideSubtitle.textContent = [ts, label].filter(Boolean).join(' · ');
    const reviewBtn = seq != null ? renderHumanReviewBtn(activeItem, { compact: true }) : null;
    if (reviewBtn) drawerReviewSlot.replaceChildren(reviewBtn);
    else drawerReviewSlot.replaceChildren();
  }

  function renderDrawerTabs() {
    const seq = currentDrawerSeq();
    drawerTabsEl.hidden = seq == null;
    if (seq == null) return;
    drawerTabsEl.replaceChildren(...DRAWER_TABS.map(([id, label], index) => h('button', {
      type: 'button',
      role: 'tab',
      'data-tab': id,
      'aria-selected': String(drawerTab === id),
      tabindex: drawerTab === id ? '0' : '-1',
      class: `conv-drawer-tab${drawerTab === id ? ' active' : ''}`,
      onclick: () => switchDrawerTab(id),
      onkeydown: (event) => {
        let nextIdx = null;
        if (event.key === 'ArrowRight') nextIdx = (index + 1) % DRAWER_TABS.length;
        else if (event.key === 'ArrowLeft') nextIdx = (index - 1 + DRAWER_TABS.length) % DRAWER_TABS.length;
        else if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = DRAWER_TABS.length - 1;
        if (nextIdx == null) return;
        event.preventDefault();
        switchDrawerTab(DRAWER_TABS[nextIdx][0]);
        drawerTabsEl.querySelector(`[data-tab="${DRAWER_TABS[nextIdx][0]}"]`)?.focus();
      },
    }, label)));
  }

  function renderDrawerFooter() {
    if (!activeItem) {
      drawerFootEl.replaceChildren();
      return;
    }
    const { workers, seq } = drawerDecisionSummary(activeItem, drawerCaseBefore);
    const left = workers.length
      ? h('span', { class: 'conv-drawer-foot-left' },
        h('span', {}, t("关联任务")),
        ...workers.map((id) => h('a', { class: 'conv-task-pill', href: `#/tasks/${encodeURIComponent(id)}` }, id)))
      : h('span', { class: 'conv-drawer-foot-left muted' }, t("本次未触发任务"));

    const exportBtn = drawerCaseBefore ? h('button', {
      type: 'button',
      class: 'conv-foot-link',
      onclick: () => {
        const stored = reviewForSeq(seq);
        const labels = stored ? {
          decision: stored.decision || '',
          expectedAction: stored.expectedAction || '',
          delegation: stored.delegation || '',
          note: stored.note || '',
        } : {};
        const payload = {
          version: 1,
          caseId: drawerCaseBefore.caseId,
          source: sourceId,
          modelInput: {
            status: 'review_only',
            cutoff: drawerCaseBefore.decisionPoint?.ts,
            anchor: drawerCaseBefore.anchor,
            observedRuntimeExcerpts: drawerCaseBefore.router?.observed,
            coverage: drawerCaseBefore.coverage,
          },
          review: {
            labels,
            decisionPoint: drawerCaseBefore.decisionPoint,
            scope: drawerCaseBefore.scope,
            localContextPage: drawerCaseBefore.localContext,
            actionEvidence: drawerCaseBefore.router?.actionEvidence,
            sideEffects: drawerCaseBefore.router?.sideEffects,
            memory: drawerCaseBefore.router?.memory,
            targets: drawerCaseBefore.targets,
            workerExcerpt: drawerCaseBefore.workerExcerpt,
          },
        };
        downloadJson(h, workspace, `vika-review-${seq}-review.json`, payload);
      },
    }, t("导出审阅包")) : null;

    const activityLink = seq != null
      ? h('a', { class: 'conv-foot-link', href: `#/activity/conversation/${seq}` }, t("在活动轨迹中查看 ›"))
      : null;

    drawerFootEl.replaceChildren(left, h('div', { class: 'conv-drawer-foot-right' }, exportBtn, activityLink));
  }

  async function ensureDrawerCaseBefore(seq, myGen) {
    if (drawerCaseBefore || drawerBeforeLoading) return;
    drawerBeforeLoading = true;
    drawerBeforeError = null;
    if (drawerTab === 'basis' || drawerTab === 'context') renderDrawerBody();
    try {
      const res = await instance.reviewCase({ seq, phase: 'before' });
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerCaseBefore = res;
      drawerBeforeEntries = [...(res?.localContext?.entries ?? [])];
      drawerBeforeNextOffset = res?.localContext?.nextOffset ?? null;
    } catch (err) {
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerBeforeError = err;
    } finally {
      if (myGen === drawerGen) {
        drawerBeforeLoading = false;
        if (!evidence.hidden) {
          renderDrawerHeader();
          renderDrawerBody();
          renderDrawerFooter();
        }
      }
    }
  }

  async function ensureDrawerCaseAfter(seq, myGen) {
    if (drawerCaseAfter || drawerAfterLoading) return;
    drawerAfterLoading = true;
    try {
      const res = await instance.reviewCase({ seq, phase: 'after' });
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerCaseAfter = res;
      if (drawerTab === 'context') renderDrawerBody({ preserveScroll: true });
    } catch {
      // Supplemental after-context is optional; keep before + anchor intact.
    } finally {
      if (myGen === drawerGen) drawerAfterLoading = false;
    }
  }

  async function loadOlderDrawerContext() {
    const seq = currentDrawerSeq();
    if (seq == null || drawerLoadingOlderCtx || drawerBeforeNextOffset == null) return;
    const myGen = drawerGen;
    const prevHeight = sideContent.scrollHeight;
    const prevTop = sideContent.scrollTop;
    drawerLoadingOlderCtx = true;
    drawerOlderCtxError = null;
    renderDrawerBody({ preserveScroll: true });
    try {
      const older = await instance.reviewCase({ seq, phase: 'before', offset: drawerBeforeNextOffset });
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerBeforeEntries = [...(older?.localContext?.entries ?? []), ...drawerBeforeEntries];
      drawerBeforeNextOffset = older?.localContext?.nextOffset ?? null;
    } catch (err) {
      if (myGen === drawerGen) drawerOlderCtxError = err;
    } finally {
      if (myGen === drawerGen) {
        drawerLoadingOlderCtx = false;
        if (!evidence.hidden && drawerTab === 'context') {
          renderDrawerBody({ preserveScroll: true });
          const delta = sideContent.scrollHeight - prevHeight;
          sideContent.scrollTop = Math.max(0, prevTop + delta);
        }
      }
    }
  }

  async function ensureDrawerTrace(seq, myGen) {
    if (drawerTraceData || drawerTraceLoading || !instance.activity) return;
    drawerTraceLoading = true;
    drawerTraceError = null;
    if (drawerTab === 'trace') renderDrawerBody();
    try {
      const page = await instance.activity({ seq });
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerTraceData = page;
    } catch (err) {
      if (!alive() || myGen !== drawerGen || evidence.hidden) return;
      drawerTraceError = err;
    } finally {
      if (myGen === drawerGen) {
        drawerTraceLoading = false;
        if (!evidence.hidden && drawerTab === 'trace') renderDrawerBody();
      }
    }
  }

  function loadDrawerForTab() {
    const seq = currentDrawerSeq();
    if (seq == null) return;
    const myGen = drawerGen;
    if (drawerTab === 'trace') {
      void ensureDrawerTrace(seq, myGen);
    } else if (drawerTab === 'context') {
      void ensureDrawerCaseBefore(seq, myGen);
      void ensureDrawerCaseAfter(seq, myGen);
    } else {
      void ensureDrawerCaseBefore(seq, myGen);
    }
  }

  function switchDrawerTab(tab) {
    if (drawerTab === tab) return;
    drawerTab = tab;
    renderDrawerTabs();
    renderDrawerBody();
    loadDrawerForTab();
  }

  function renderDrawerBasisTab(seq) {
    if (drawerBeforeLoading && !drawerCaseBefore) {
      return [h('div', { class: 'skeleton' })];
    }
    if (drawerBeforeError && !drawerCaseBefore) {
      return [h('div', { class: 'conv-summary-box' },
        h('div', { class: 'conv-summary-reason' }, errorText(drawerBeforeError)),
        h('button', {
          type: 'button',
          class: 'btn small',
          style: 'margin-top:8px',
          onclick: () => { drawerBeforeError = null; drawerCaseBefore = null; void ensureDrawerCaseBefore(seq, drawerGen); },
        }, t("重试")))];
    }
    if (!drawerCaseBefore) {
      return [h('div', { class: 'muted' }, t("未找到决策依据记录。"))];
    }

    const res = drawerCaseBefore;
    const { label, badgeTone } = drawerDecisionSummary(activeItem, res);
    const anchorText = res.anchor?.content?.text || t("无文本正文");
    const targetTitle = res.targets?.[0]?.title;
    const summaryText = res.targets?.[0]?.routingNote?.text
      || (targetTitle ? t("关联任务「{0}」 · 原始消息：{1}", targetTitle, oneLineText(anchorText, 120))
        : oneLineText(anchorText, 160));
    const decisionTime = res.decisionPoint?.ts ? formatClock(res.decisionPoint.ts, true) : formatClock(res.anchor?.at, true);

    const summaryBox = h('div', { class: 'conv-summary-box' },
      h('div', { class: 'conv-summary-head' },
        h('span', { class: `conv-decision-badge ${badgeTone}` }, label),
        h('span', { class: 'conv-summary-metrics num' }, decisionTime)),
      h('div', { class: 'conv-summary-reason' }, summaryText));

    // Processing timeline
    const milestones = buildCaseMilestones(res);
    const anchorDay = new Date(res.anchor?.knownAt || res.anchor?.at || 0).toDateString();
    const timelineSection = h('div', { class: 'conv-drawer-section' },
      h('div', { class: 'conv-drawer-section-title' },
        h('span', {}, t("处理时间线")),
        instance.activity ? h('button', {
          type: 'button',
          class: 'conv-foot-link',
          onclick: () => switchDrawerTab('trace'),
        }, t("查看执行轨迹 ›")) : null),
      h('div', { class: 'conv-tl-list' },
        milestones.map((ev) => {
          const tStr = ev.at
            ? (new Date(ev.at).toDateString() === anchorDay ? formatClock(ev.at, true) : formatInstant(ev.at))
            : '—';
          return h('div', { class: `conv-tl-item ${ev.state}` },
            h('span', { class: 'conv-tl-dot', 'aria-hidden': 'true' }),
            h('div', { class: 'conv-tl-top' },
              h('span', { class: 'conv-tl-label' }, ev.label),
              h('span', { class: 'conv-tl-time num' }, tStr)),
            ev.desc ? h('div', { class: 'conv-tl-desc' }, ev.desc) : null);
        })));

    // Matched preferences, memory & active tasks
    const recalls = extractRecallHints(res);
    const recallKindLabel = {
      task: t("任务"),
      preference: t("偏好"),
      memory: t("记忆"),
      'recall-marker': t("召回"),
    };
    const recallSection = h('div', { class: 'conv-drawer-section' },
      h('div', { class: 'conv-drawer-section-title' },
        h('span', {}, t("命中的偏好与上下文")),
        h('span', { class: 'num muted' }, t("{0} 项", recalls.length))),
      recalls.length
        ? h('div', { class: 'conv-recall-list' }, recalls.map((r) => h('div', { class: 'conv-recall-item', title: r.detail || r.name },
          h('div', { class: 'conv-recall-left' },
            h('span', { class: `conv-recall-kind kind-${r.kind}` }, recallKindLabel[r.kind] || r.kind),
            h('span', { class: 'conv-recall-name' }, r.kind === 'recall-marker' ? t("自动召回记忆片段") : r.name)),
          r.meta ? h('span', { class: 'conv-recall-meta num' }, r.meta) : null)))
        : h('div', { class: 'conv-empty-note' }, t("本轮未记录额外的偏好或任务召回线索。")));

    // Collapsible observed Router prompt fragments (for deep debugging)
    const observed = res.router?.observed ?? [];
    const promptDetails = observed.length ? h('details', { class: 'conv-debug-details' },
      h('summary', { class: 'conv-debug-summary' },
        h('span', {}, t("Router 读到的输入片段"), ' ', h('span', { class: 'num muted' }, `(${observed.length})`)),
        icon('chevronDown', 'conv-ico-xs')),
      h('div', { class: 'conv-debug-body' }, observed.map((rec) => {
        const isPrompt = ['agent.turn_started', 'agent.steered'].includes(rec.kind);
        const sections = isPrompt && rec.input?.text ? inputSections(rec.input.text) : null;
        return h('div', { class: 'conv-prompt-excerpt' },
          h('div', { class: 'conv-prompt-excerpt-head' },
            h('span', { class: 'chip' }, rec.tool || rec.kind),
            h('span', { class: 'num muted' }, `${t("活动 #")}${rec.id} · ${formatClock(rec.at, true)}`)),
          sections
            ? sections.map((sec) => {
              const cleaned = (sec.kind === 'preferences' || sec.kind === 'recall')
                ? sec.body.replace(/^<memory [^>]*>\s*$/gm, '').replace(/^<\/memory>\s*$/gm, '').trim()
                : sec.body;
              return h('details', { class: 'conv-nested-details' },
                h('summary', {}, SECTION_LABELS[sec.kind] || sec.kind),
                cleaned ? readableText(h, cleaned) : h('pre', { class: 'conv-code-block' }, sec.metadata || ''));
            })
            : (rec.output?.text
              ? renderHighlightedJson(h, rec.output.text)
              : rec.input?.text
                ? routerInputView(h, inputSections(rec.input.text), rec.input.text)
                : null));
      }))) : null;

    // Collapsible Worker round details
    const workerDetails = (res.targets?.length) ? h('details', { class: 'conv-debug-details' },
      h('summary', { class: 'conv-debug-summary' },
        h('span', {}, t("关联 Worker 轮次详情"), ' ', h('span', { class: 'num muted' }, `(${res.targets.length})`)),
        icon('chevronDown', 'conv-ico-xs')),
      h('div', { class: 'conv-debug-body' }, res.targets.map((tg) => h('div', { class: 'conv-prompt-excerpt' },
        h('div', { class: 'conv-prompt-excerpt-head' },
          h('a', { class: 'conv-task-pill', href: `#/tasks/${encodeURIComponent(tg.id)}` }, `${tg.id} · R${tg.round}`),
          h('span', { class: 'conv-worker-round-title' }, tg.title || tg.id)),
        tg.routingNote?.text ? h('p', { class: 'conv-tl-desc' }, tg.routingNote.text) : null,
        tg.reports?.length ? h('div', { class: 'conv-tl-desc' },
          t("已产出 {0} 条报告", tg.reports.length)) : null)))) : null;

    // Collapsible Debug Metadata (#seq / chat_id / event_id / turn_id) — collapsed by default!
    const debugRows = [
      ['seq', `#${res.anchor?.seq ?? seq}`],
      res.scope?.chatId ? ['chat_id', shortId(res.scope.chatId)] : null,
      res.anchor?.eventId ? ['event_id', shortId(res.anchor.eventId)] : null,
      res.decisionPoint?.turnId ? ['turn_id', shortId(res.decisionPoint.turnId)] : null,
    ].filter(Boolean);

    const debugDetails = h('details', { class: 'conv-debug-details' },
      h('summary', { class: 'conv-debug-summary' },
        h('span', {}, t("调试元信息"), ' ', h('span', { class: 'mono muted' }, `#${res.anchor?.seq ?? seq}`)),
        icon('chevronDown', 'conv-ico-xs')),
      h('div', { class: 'conv-debug-kv-list' }, debugRows.map(([k, v]) => h('div', { class: 'conv-debug-kv' },
        h('span', { class: 'conv-debug-k' }, k),
        h('span', { class: 'conv-debug-v mono' }, v)))));

    const truncationBar = (res.coverage?.truncatedEvidence || res.coverage?.promptClipped)
      ? h('div', { class: 'conv-empty-note' }, t("部分证据已截断，仅展示实例留存的决策前片段。"))
      : null;

    return [summaryBox, timelineSection, recallSection, promptDetails, workerDetails, debugDetails, truncationBar].filter(Boolean);
  }

  function renderDrawerTraceTab(seq) {
    if (!instance.activity || !buildTrace) {
      return [h('div', { class: 'conv-empty-note' }, t("当前视图不支持加载执行轨迹。"))];
    }
    if (drawerTraceLoading && !drawerTraceData) {
      return [h('div', { class: 'skeleton' })];
    }
    if (drawerTraceError) {
      return [h('div', { class: 'conv-summary-box' },
        h('div', { class: 'conv-summary-reason' }, errorText(drawerTraceError)),
        h('button', {
          type: 'button',
          class: 'btn small',
          style: 'margin-top:8px',
          onclick: () => { drawerTraceError = null; void ensureDrawerTrace(seq, drawerGen); },
        }, t("重试")))];
    }
    if (!drawerTraceData) {
      return [h('div', { class: 'conv-empty-note' }, t("暂无执行轨迹。"))];
    }

    const sorted = [...(drawerTraceData.activities ?? [])].sort((a, b) => a.id - b.id);
    const items = buildTrace(sorted);
    const turn = items.find((it) => it.type === 'turn' && (
      it.messages.some((row) => row.inboundSeq === seq) ||
      [it.start, it.end, ...it.steps.filter((s) => s.type === 'input').map((s) => s.row)]
        .some((row) => row && (row.inboundSeq === seq || (Array.isArray(row.detail?.inboundSeqs) && row.detail.inboundSeqs.includes(seq))))
    )) ?? items.find((it) => it.type === 'turn');

    if (!turn) {
      return [h('div', { class: 'conv-summary-box' },
        h('div', { class: 'conv-summary-reason' }, t("这条消息还没有对应的 Router 执行回合。")),
        h('a', { class: 'conv-foot-link', style: 'margin-top:8px;display:inline-flex', href: `#/activity/${seq}` }, t("在实时事件中打开 ›")))];
    }

    const meta = turn.meta || {};
    const toolSteps = turn.steps.filter((s) => s.type === 'tool');
    const turnDuration = duration(meta.durationMs ?? (turn.endAt && turn.at ? turn.endAt - turn.at : null));
    const tokenText = [
      meta.inputTokens != null ? tokens(meta.inputTokens) : null,
      meta.outputTokens != null ? tokens(meta.outputTokens) : null,
    ].filter(Boolean).join(' / ') || '—';
    const runtimeModelText = [runtimeLabel(meta.runtime), meta.model].filter((v) => v && v !== '—').join(' · ') || '—';

    const kpiBox = h('div', { class: 'conv-trace-kpis' },
      h('div', { class: 'conv-trace-kpi' },
        h('span', { class: 'conv-trace-kpi-k' }, t("Runtime / 模型")),
        h('span', { class: 'conv-trace-kpi-v', title: runtimeModelText }, runtimeModelText)),
      h('div', { class: 'conv-trace-kpi' },
        h('span', { class: 'conv-trace-kpi-k' }, t("工具与耗时")),
        h('span', { class: 'conv-trace-kpi-v num' }, [t("{0} 次", toolSteps.length), turnDuration].filter(Boolean).join(' · '))),
      h('div', { class: 'conv-trace-kpi' },
        h('span', { class: 'conv-trace-kpi-k' }, t("Token 用量")),
        h('span', { class: 'conv-trace-kpi-v num' }, tokenText)));

    const traceFilters = h('div', { class: 'conv-pop-pills', role: 'group', 'aria-label': t("筛选步骤") },
      [
        ['all', t("全部步骤")],
        ['tools', t("工具与投递")],
        ['thinking', t("思考过程")],
      ].map(([id, label]) => h('button', {
        type: 'button',
        class: `conv-pop-pill${drawerTraceFilter === id ? ' active' : ''}`,
        'aria-pressed': String(drawerTraceFilter === id),
        onclick: () => { drawerTraceFilter = id; renderDrawerBody({ preserveScroll: true }); },
      }, label)));

    const steps = turn.steps.filter((step) => {
      if (drawerTraceFilter === 'tools') return step.type === 'tool' || step.type === 'delivery';
      if (drawerTraceFilter === 'thinking') return step.type === 'think';
      return step.type === 'tool' || step.type === 'think' || step.type === 'delivery' || step.type === 'note';
    });

    const stepNodes = steps.length ? steps.map((step, idx) => {
      const ts = formatClock(step.row?.at ?? step.at, true);
      if (step.type === 'tool') {
        const name = shortTool(step.name);
        const stateText = step.running ? t("运行中") : step.failed ? t("失败") : t("成功");
        const stateCls = step.running ? 'info' : step.failed ? 'bad' : 'ok';
        return h('details', { class: 'conv-debug-details', open: idx === 0 || step.failed },
          h('summary', { class: 'conv-debug-summary' },
            h('span', { class: 'conv-trace-step-head' },
              h('span', { class: 'chip tool' }, name),
              h('span', { class: `chip ${stateCls}` }, stateText)),
            h('span', { class: 'num muted' }, [duration(step.durationMs), ts].filter(Boolean).join(' · '))),
          h('div', { class: 'conv-debug-body' },
            step.input ? [h('div', { class: 'conv-pop-label' }, t("输入参数")), renderHighlightedJson(h, step.input)] : null,
            step.output ? [h('div', { class: 'conv-pop-label', style: 'margin-top:8px' }, t("返回结果")), renderHighlightedJson(h, step.output)] : null,
            step.error ? h('pre', { class: 'conv-code-block' }, String(step.error)) : null));
      }
      if (step.type === 'think' || step.type === 'note') {
        return h('details', { class: 'conv-debug-details', open: step.type === 'think' },
          h('summary', { class: 'conv-debug-summary' },
            h('span', { class: 'conv-trace-step-head' },
              h('span', { class: 'chip' }, step.type === 'think' ? t("思考") : t("输出")),
              h('span', { class: 'conv-recall-name' }, oneLineText(step.text || '', 44))),
            h('span', { class: 'num muted' }, ts)),
          h('div', { class: 'conv-debug-body' },
            h('div', { class: 'conv-summary-reason' }, step.text || '—')));
      }
      if (step.type === 'delivery') {
        return h('div', { class: 'conv-summary-box' },
          h('div', { class: 'conv-summary-head' },
            h('span', { class: 'conv-decision-badge ok' }, step.mode || deliveryText[step.state] || t("外发")),
            h('span', { class: 'conv-summary-metrics num' }, ts)),
          h('div', { class: 'conv-summary-reason' }, step.text || deliveryText[step.state] || '—'));
      }
      return null;
    }).filter(Boolean) : [h('div', { class: 'conv-empty-note' }, t("当前筛选下没有匹配的步骤。"))];

    return [kpiBox, traceFilters, ...stepNodes];
  }

  function renderDrawerContextTab(seq) {
    if (drawerBeforeLoading && !drawerCaseBefore) {
      return [h('div', { class: 'skeleton' })];
    }
    if (drawerBeforeError && !drawerCaseBefore) {
      return [h('div', { class: 'conv-summary-box' },
        h('div', { class: 'conv-summary-reason' }, errorText(drawerBeforeError)),
        h('button', {
          type: 'button',
          class: 'btn small',
          style: 'margin-top:8px',
          onclick: () => { drawerBeforeError = null; drawerCaseBefore = null; void ensureDrawerCaseBefore(seq, drawerGen); },
        }, t("重试")))];
    }
    if (!drawerCaseBefore) {
      return [h('div', { class: 'conv-empty-note' }, t("暂无对话上下文记录。"))];
    }

    const seen = new Set();
    const stream = [];
    const pushRec = (record, isAnchor = false) => {
      const k = `${record.source}:${record.seq ?? record.id ?? record.messageId}`;
      if (seen.has(k)) return;
      seen.add(k);
      stream.push({ record, isAnchor });
    };
    for (const rec of drawerBeforeEntries) pushRec(rec, false);
    if (drawerCaseBefore.anchor) pushRec(drawerCaseBefore.anchor, true);
    for (const rec of drawerCaseAfter?.localContext?.entries ?? []) pushRec(rec, false);
    for (const se of drawerCaseBefore.router?.sideEffects ?? []) {
      if (se.status === 'SENT' && (se.action === 'message.reply' || se.action === 'message.send')) {
        pushRec(se, false);
      }
    }
    stream.sort((a, b) => (a.record.knownAt || a.record.at || 0) - (b.record.knownAt || b.record.at || 0));

    const headerRow = h('div', { class: 'conv-drawer-section-title' },
      h('span', {}, t("触发该决策的对话窗口")),
      drawerBeforeNextOffset != null ? h('button', {
        type: 'button',
        class: 'conv-foot-link',
        disabled: drawerLoadingOlderCtx,
        onclick: () => void loadOlderDrawerContext(),
      }, drawerLoadingOlderCtx ? t("加载中…") : t("↑ 加载更早")) : null);

    const cards = stream.length ? stream.map(({ record, isAnchor }) => {
      const botRec = record.source === 'outbox';
      const who = botRec ? t("Vika")
        : (isAnchor && bySeq.get(seq)?.sender) || record.sender || record.senderId || record.senderType || t("发言者未知");
      return h('div', { class: `conv-ctx-card${isAnchor ? ' is-anchor' : ''}${botRec ? ' is-bot' : ''}` },
        h('div', { class: 'conv-ctx-card-head' },
          h('span', { class: 'conv-ctx-who' }, who),
          h('span', { class: 'conv-ctx-time num' },
            formatClock(record.knownAt || record.at),
            isAnchor ? ` · ${t("当前锚点")}` : '')),
        h('div', { class: 'conv-ctx-body' }, record.content?.text || t("无文本正文")));
    }) : [h('div', { class: 'conv-empty-note' }, t("当前范围没有可展示的消息。"))];

    const olderErrorBanner = drawerOlderCtxError ? h('div', { class: 'conv-summary-box' },
      h('div', { class: 'conv-summary-reason' }, errorText(drawerOlderCtxError)),
      h('button', {
        type: 'button',
        class: 'btn small',
        style: 'margin-top:6px',
        onclick: () => void loadOlderDrawerContext(),
      }, t("重试"))) : null;

    return [headerRow, olderErrorBanner, h('div', { class: 'conv-ctx-list' }, ...cards)].filter(Boolean);
  }

  function renderDrawerBody({ preserveScroll = false } = {}) {
    if (!activeItem) return;
    if (!preserveScroll) sideContent.scrollTop = 0;
    const seq = currentDrawerSeq();
    if (seq == null) {
      sideContent.replaceChildren(
        h('div', { class: 'conv-summary-box' },
          h('div', { class: 'conv-summary-head' },
            h('span', { class: 'conv-decision-badge ok' }, t("Bot 回复")),
            h('span', { class: 'conv-summary-metrics num' }, formatClock(activeItem.at, true))),
          readableText(h, activeItem.content?.text || t("无文本正文"))),
        h('p', { class: 'conv-empty-note' }, t("这条回复没有关联到可审查的输入。")));
      return;
    }
    const content = drawerTab === 'trace'
      ? renderDrawerTraceTab(seq)
      : drawerTab === 'context'
        ? renderDrawerContextTab(seq)
        : renderDrawerBasisTab(seq);
    sideContent.replaceChildren(...content);
  }

  function openReview(item, { focusDetails = true, initialTab = null } = {}) {
    const key = entryKey(item);
    const sameItem = activeKey === key && !evidence.hidden;
    if (sameItem && (!initialTab || initialTab === drawerTab)) return;

    activeItem = item;
    if (initialTab) drawerTab = initialTab;
    else if (!sameItem) drawerTab = 'basis';

    if (!sameItem) resetDrawerData();

    setLocatedRow(key);
    selectRow(key);
    workspace.classList.add('has-review');
    scrim.hidden = false;
    evidence.hidden = false;
    drawerToggle.classList.add('active');
    drawerToggle.setAttribute('aria-expanded', 'true');

    renderDrawerHeader();
    renderDrawerTabs();
    renderDrawerBody();
    renderDrawerFooter();
    if (focusDetails) sideTitle.focus({ preventScroll: true });
    loadDrawerForTab();
  }

  // ==================== Message Stream Rendering ====================
  function openHandlerFor(item) {
    return () => {
      if (locating) {
        locatorRun += 1;
        locating = false;
        syncLocator();
      }
      setLocationStatus('');
      openReview(item);
    };
  }

  function renderUserCluster(unit) {
    const { items, senderName, senderId, startAt, endAt, summary } = unit;
    const isP2p = scope?.chatType === 'p2p';
    const avatar = makeAvatar(senderName, {
      chatType: isP2p ? 'p2p' : 'group',
      peerName: isP2p ? senderName : null,
      seed: senderId || senderName,
      size: 'sm',
      kind: isP2p ? 'owner' : 'peer',
    });

    const startClock = formatClock(startAt);
    const endClock = formatClock(endAt);
    const timeRange = startClock && endClock && startClock !== endClock
      ? `${startClock} – ${endClock}`
      : startClock;
    const hasTopic = scope?.view !== 'thread' && items.some((it) => it.threadId);

    const meta = h('div', { class: 'conv-msg-meta' },
      h('strong', { title: !items[0]?.sender ? senderId : null }, senderName),
      hasTopic ? h('span', { class: 'conv-role-tag' }, t("话题")) : null,
      h('time', { class: 'conv-msg-time num' }, timeRange));

    let prevMinute = startClock;
    const stack = h('div', { class: 'conv-bubble-stack' }, items.map((item, idx) => {
      const key = entryKey(item);
      const selected = key === activeKey;
      const located = key === locatedKey || item.seq === focusMessage?.seq;
      const clockText = formatClock(item.at);
      const showStep = idx > 0 && clockText !== prevMinute;
      prevMinute = clockText;
      const itemKind = classifyDecision(item);
      const isAnomalous = itemKind === 'missing';

      return h('div', {
        class: `conv-bubble-row${selected ? ' review-flow-selected' : ''}${located ? ' review-flow-located' : ''}`,
        'data-entry-key': key,
      },
      h('article', {
        class: `conv-bubble${isAnomalous ? ' is-warn' : ''}`,
        onclick: openHandlerFor(item),
      },
      readableText(h, item.content?.text || t("无文本正文")),
      item.content?.clipped ? h('p', { class: 'muted conv-clipped-note' }, t("显示内容已截断")) : null),
      h('span', { class: `conv-bubble-time num${showStep ? ' show-step' : ''}` }, clockText),
      h('button', {
        type: 'button',
        class: 'conv-bubble-inspect-btn conv-review-trigger',
        title: t("查看该条决策"),
        'aria-label': t("审查消息 #{0}", item.seq),
        'aria-expanded': String(selected),
        'aria-controls': 'router-review-details',
        onclick: openHandlerFor(item),
      }, icon('chevronRight', 'conv-ico-xs')));
    }));

    // Consolidated calm cluster footer (route strip OR silent row OR compact status strip)
    let clusterFoot = null;
    const primary = summary.primaryItem;
    const primaryKey = entryKey(primary);
    const primarySelected = activeKey === primaryKey && !evidence.hidden;

    if (summary.mode === 'route') {
      const taskLinks = summary.workers.map((id) => h('a', {
        class: 'conv-task-pill',
        href: `#/tasks/${encodeURIComponent(id)}`,
        onclick: (event) => event.stopPropagation(),
      }, id));
      const routed = summary.routedCount ?? summary.count;
      const labelText = summary.count <= 1
        ? t("已路由至任务")
        : routed === summary.count
          ? t("以上 {0} 条消息已合并路由至", summary.count)
          : routed > 1
            ? t("其中 {0} 条消息已合并路由至", routed)
            : t("其中 1 条消息已路由至任务");
      const anomalousNote = summary.anomalousItems.length
        ? h('span', { class: 'conv-route-warn' }, t("含 {0} 条缺少决策", summary.anomalousItems.length))
        : null;
      clusterFoot = h('div', {
        class: `conv-route-strip${primarySelected ? ' selected' : ''}`,
        'data-cluster-primary-key': primaryKey,
      },
      h('span', { class: 'conv-task-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'conv-route-text' }, labelText),
      ...taskLinks,
      anomalousNote,
      h('span', { class: 'conv-route-sep', 'aria-hidden': 'true' }, '·'),
      h('button', {
        type: 'button',
        class: `conv-route-detail-btn conv-review-trigger${primarySelected ? ' active' : ''}`,
        'aria-expanded': String(primarySelected),
        'aria-controls': 'router-review-details',
        onclick: openHandlerFor(primary),
      }, h('span', {}, t("查看路由详情")), icon('chevronRight', 'conv-ico-xs')),
      !summary.nextBotCoversCluster ? renderHumanReviewBtn(primary, { compact: true }) : null);
    } else if (summary.mode === 'silent') {
      clusterFoot = h('div', {
        class: `conv-silent-row${primarySelected ? ' selected' : ''}`,
        'data-cluster-primary-key': primaryKey,
      },
      h('div', { class: 'conv-silent-left' },
        h('span', { class: 'conv-silent-dot', 'aria-hidden': 'true' }),
        h('strong', {}, t("Vika 保持沉默")),
        h('span', { class: 'conv-silent-sep' }, '·'),
        h('span', {}, summary.count > 1 ? t("未回复本组 {0} 条消息", summary.count) : t("未回复"))),
      h('div', { class: 'conv-agent-actions' },
        h('button', {
          type: 'button',
          class: `conv-action-btn conv-review-trigger${primarySelected ? ' active' : ''}`,
          'aria-expanded': String(primarySelected),
          'aria-controls': 'router-review-details',
          onclick: openHandlerFor(primary),
        }, h('span', {}, t("查看决策")), icon('chevronRight', 'conv-ico-xs')),
        renderHumanReviewBtn(primary)));
    } else if (summary.mode === 'status') {
      const tone = decisionTone(summary.statusKind);
      const statusLabel = (DECISION_TYPES[summary.statusKind] && DECISION_TYPES[summary.statusKind]()) || summary.statusKind;
      clusterFoot = h('div', {
        class: `conv-route-strip tone-${tone || 'muted'}${primarySelected ? ' selected' : ''}`,
        'data-cluster-primary-key': primaryKey,
      },
      h('span', { class: `dot ${tone}`, 'aria-hidden': 'true' }),
      h('span', { class: 'conv-route-text' }, summary.count > 1 ? `${statusLabel} (${summary.count})` : statusLabel),
      h('span', { class: 'conv-route-sep', 'aria-hidden': 'true' }, '·'),
      h('button', {
        type: 'button',
        class: `conv-route-detail-btn conv-review-trigger${primarySelected ? ' active' : ''}`,
        'aria-expanded': String(primarySelected),
        'aria-controls': 'router-review-details',
        onclick: openHandlerFor(primary),
      }, h('span', {}, t("查看决策")), icon('chevronRight', 'conv-ico-xs')),
      renderHumanReviewBtn(primary, { compact: true }));
    }

    return h('li', {
      class: 'conv-cluster',
      'data-timeline-key': entryKey(items[0]),
    },
    avatar,
    h('div', { class: 'conv-msg-content' }, meta, stack, clusterFoot));
  }

  function renderAgentCard(unit) {
    const { item, directlyFollowsInbound } = unit;
    const key = entryKey(item);
    const input = item.inboundSeq;
    const linked = input != null ? bySeq.get(input) : null;
    const selected = key === activeKey && !evidence.hidden;
    const located = key === locatedKey;
    const clockText = formatClock(item.at);
    const workers = linked?.workers ?? [];

    const avatar = h('div', { class: 'conv-msg-avatar agent', 'aria-hidden': 'true' }, vikaMarkSvg());
    const meta = h('div', { class: 'conv-msg-meta' },
      h('strong', {}, t("Vika")),
      h('span', { class: 'conv-role-tag agent' }, 'Agent'),
      h('time', { class: 'conv-msg-time num' }, clockText),
      item.status === 'UNCERTAIN'
        ? h('span', { class: 'conv-delivery-warn' }, '⚠ ' + t("发送结果不确定"))
        : null);

    // Show quote bar only when replying to a non-adjacent earlier message (keeps 1:1 replies clean).
    const showQuote = !directlyFollowsInbound && (linked || input != null);
    const quote = showQuote
      ? (linked
        ? h('div', { class: 'conv-quote' },
          h('span', { class: 'conv-quote-author' }, t("回复 {0}", person(linked))),
          h('span', { class: 'conv-quote-text' }, oneLineText(linked.content?.text || t("无文本正文"), 76)))
        : h('div', { class: 'conv-quote' },
          h('span', { class: 'conv-quote-author' }, t("回复一条更早的消息"))))
      : null;

    const metaLeft = h('div', { class: 'conv-agent-meta-left' },
      ...workers.map((id) => h('a', {
        class: 'conv-status-pill running',
        href: `#/tasks/${encodeURIComponent(id)}`,
      }, h('span', { class: 'conv-task-dot mini', 'aria-hidden': 'true' }), t("关联 {0}", id))),
      !workers.length ? h('span', { class: `conv-status-pill ${item.status === 'UNCERTAIN' ? 'warn' : 'ok'}` },
        item.status === 'UNCERTAIN' ? t("发送结果不确定") : t("已发送")) : null);

    const actions = h('div', { class: 'conv-agent-actions' },
      h('button', {
        type: 'button',
        class: `conv-action-btn conv-review-trigger${selected ? ' active' : ''}`,
        'aria-expanded': String(selected),
        'aria-controls': 'router-review-details',
        'aria-label': input != null ? t("审查消息 #{0}", input) : t("查看 Bot 回复"),
        onclick: openHandlerFor(item),
      }, h('span', {}, input == null ? t("查看 Bot 回复") : t("查看决策")), icon('chevronRight', 'conv-ico-xs')),
      renderHumanReviewBtn(item));

    const card = h('article', {
      class: `conv-agent-card${selected ? ' selected' : ''}${located ? ' review-flow-located' : ''}`,
      'data-entry-key': key,
    },
    quote,
    h('div', { class: 'conv-agent-body' },
      readableText(h, item.content?.text || t("无文本正文")),
      item.content?.clipped ? h('p', { class: 'muted conv-clipped-note' }, t("显示内容已截断")) : null),
    h('div', { class: 'conv-agent-footer' }, metaLeft, actions));

    return h('li', {
      class: `conv-cluster conv-cluster-agent${selected ? ' review-flow-selected' : ''}${located ? ' review-flow-located' : ''}`,
      'data-timeline-key': key,
    },
    avatar,
    h('div', { class: 'conv-msg-content' }, meta, card));
  }

  function filteredEntries() {
    return [...entries.values()].filter((item) => {
      if (messageFilterValue === 'bot') return isBot(item);
      if (messageFilterValue === 'worker') return (isBot(item) ? bySeq.get(item.inboundSeq) : item)?.workers?.length > 0;
      if (messageFilterValue === 'unmarked') return isBot(item) || !isMarked(item);
      return true;
    });
  }

  function renderViewToggle() {
    const modes = [
      ['timeline', t("时间轴"), 'timeline'],
      ['causal', t("画布"), 'canvas'],
      ['gantt', t("泳道图"), 'swimlane'],
    ];
    viewToggle.replaceChildren(...modes.map(([id, label, icoName]) => h('button', {
      type: 'button',
      role: 'tab',
      class: `conv-view-btn${viewMode === id ? ' active' : ''}`,
      'aria-selected': String(viewMode === id),
      'data-view-mode': id,
      onclick: () => setViewMode(id),
    }, icon(icoName, 'conv-ico-xs'), h('span', {}, label))));
  }

  function syncViewModeDisplay({ resetFrame = false } = {}) {
    const isCanvas = isCanvasMode();
    if (isCanvas) {
      sessionCanvas.setCanvasStyle(viewMode);
    }
    feedViewport.hidden = isCanvas;
    sessionCanvas.setVisible(isCanvas);
    workspace.classList.toggle('is-canvas-mode', isCanvas);
    streamFooterLeft.textContent = viewMode === 'gantt'
      ? t("泳道图 · 上方为触发消息与 AI 汇回，下方为派生 Worker 执行泳道，点击任意气泡或泳道查看详情")
      : viewMode === 'causal'
        ? t("画布 · 拖拽平移，点击消息查看 Router 决策，点击 Worker 查看任务详情")
        : t("只读回看视图 · 点击消息下方“查看决策”展开路由与执行详情");
    renderViewToggle();
    if (isCanvas) {
      renderCanvas({ resetFrame });
    }
    updateFloatingLatest();
  }

  function setViewMode(nextMode) {
    const normalized = nextMode === 'causal'
      ? 'causal'
      : (nextMode === 'gantt' || nextMode === 'canvas')
        ? 'gantt'
        : 'timeline';
    if (viewMode === normalized) return;
    viewMode = normalized;
    onScopeChange?.(scope, selectedChannel, focusMessage, viewMode, focusTaskId);
    syncViewModeDisplay({ resetFrame: true });
    if (viewMode === 'timeline') {
      scroll.latest();
    }
  }

  function renderCanvas({ resetFrame = false } = {}) {
    const rows = filteredEntries();
    sessionCanvas.render({
      rows,
      tasks: flowTasks,
      person,
      isBot,
      dayOf: (at) => formatDayDivider(at),
      isP2p: scope?.chatType === 'p2p',
      activeKey,
      focusTaskId,
      hasOlder: feedCursor != null,
      loadingOlder: feedMore.disabled,
      emptyText: entries.size ? t("已加载消息中没有匹配项。") : t("暂无消息"),
      resetFrame,
    });
  }

  function renderMessages({ resetCanvasFrame = false } = {}) {
    const rows = filteredEntries();

    const units = groupFeedEntries(rows, {
      person,
      isBot,
      dayOf: (at) => formatDayDivider(at),
    });

    feed.replaceChildren(...units.map((unit) => {
      if (unit.kind === 'day') return h('li', { class: 'review-flow-day' }, h('span', {}, unit.day));
      if (unit.kind === 'bot') return renderAgentCard(unit);
      return renderUserCluster(unit);
    }));

    if (!rows.length) {
      feed.append(empty(entries.size ? t("已加载消息中没有匹配项。") : t("暂无消息")));
    }
    if (isCanvasMode()) {
      renderCanvas({ resetFrame: resetCanvasFrame });
    }
    updateStreamFooter();
  }

  function updateStreamFooter() {
    if (!scope) {
      streamFooterRight.textContent = '';
      return;
    }
    const latestEntry = [...entries.values()].at(-1);
    const activeTime = latestEntry?.at ? formatClock(latestEntry.at) : (lastSyncAt ? formatClock(lastSyncAt) : '');
    const parts = [
      scope.view === 'thread' ? t("正在查看话题") : (isHistoricalJump ? t("正在查看历史记录") : t("已定位到最新")),
      entries.size ? t("已加载 {0} 条", entries.size) : null,
      activeTime || null,
    ].filter(Boolean);
    streamFooterRight.textContent = parts.join(' · ');
  }

  function syncLocator() {
    decision.setDisabled(!entries.size || feedMore.disabled);
    drawerNav.hidden = !decision.value;
    previous.disabled = next.disabled = drawerPrev.disabled = drawerNext.disabled = !decision.value || locating || feedMore.disabled;
    syncFilterIndicator();
  }

  async function locate(direction, newest = false) {
    const type = decision.value;
    if (!type || !scope) return;
    const run = ++locatorRun;
    locating = true;
    syncLocator();
    setLocationStatus(t("正在查找同类决策…"));
    const selectMatch = () => {
      const all = [...entries.values()];
      const cursorKey = activeKey ?? locatedKey;
      const selectedAt = newest ? all.length : all.findIndex((item) => entryKey(item) === cursorKey);
      const hasSelection = selectedAt >= 0;
      const candidates = direction < 0 ? all.slice(0, hasSelection ? selectedAt : all.length).reverse()
        : all.slice(hasSelection ? selectedAt + 1 : 0);
      return candidates.find((item) => !isBot(item) && classifyDecision(item) === type);
    };
    try {
      let result = selectMatch();
      for (let page = 0; direction < 0 && !result && feedCursor && page < 5; page += 1) {
        const loaded = await loadMessages();
        if (!alive() || run !== locatorRun) return;
        if (!loaded) {
          setLocationStatus(t("查找中断，可以重试。"));
          return;
        }
        result = selectMatch();
      }
      if (!result) {
        setLocationStatus(direction < 0 && feedCursor
          ? t("已查找更早的消息，可以继续向前定位。") : t("这个方向没有更多同类决策。"));
        return;
      }
      if (messageFilterValue !== 'all') {
        messageFilterValue = 'all';
        syncFilterIndicator();
        updateMainHeader();
        renderMessages();
      }
      const resultKey = entryKey(result);
      setLocatedRow(resultKey);
      openReview(result, { focusDetails: false });
      const row = rowFor(resultKey);
      if (row) feedViewport.scrollTop += row.getBoundingClientRect().top - feedViewport.getBoundingClientRect().top - 24;
      setLocationStatus(t("已定位到消息 #{0}", result.seq));
    } finally {
      if (run === locatorRun) { locating = false; syncLocator(); }
    }
  }

  async function loadMessages() {
    if (!scope || feedMore.disabled) return;
    const token = generation;
    const cursor = feedCursor;
    const target = cursor == null ? focusMessage : null;
    if (cursor != null) loadedOlder = true;
    feedMore.disabled = true;
    feedMoreText.textContent = t("加载中…");
    if (isCanvasMode()) sessionCanvas.setOlderState(feedCursor != null, true);
    feedError.textContent = '';
    syncLocator();
    feed.setAttribute('aria-busy', 'true');
    try {
      const query = { connector: scope.connector, chat: scope.chat, scope: scope.view, thread: scope.thread };
      let page = await instance.reviewFlow({ ...query, cursor });
      if (!alive() || token !== generation) return;
      if (target && page.next && !page.entries.some((item) => !isBot(item) && item.seq === target.seq)) {
        page = await instance.reviewFlow({ ...query, cursor: `${target.at}:0:${target.seq + 1}` });
        if (!alive() || token !== generation) return;
        isHistoricalJump = true;
      }
      const position = scroll.capture();
      const older = new Map();
      for (const item of page.entries) {
        older.set(entryKey(item), item);
        if (!isBot(item)) {
          bySeq.set(item.seq, item);
          if (scope.chatType === 'p2p' && item.sender && !discoveredPeerNames.has(groupKey(scope))) {
            discoveredPeerNames.set(groupKey(scope), item.sender);
          }
        }
      }
      const current = [...entries];
      entries.clear();
      for (const [key, item] of [...older, ...current]) entries.set(key, item);
      if (page.tasks && typeof page.tasks === 'object') {
        for (const [id, task] of Object.entries(page.tasks)) flowTasks.set(id, task);
      }
      if (cursor == null) lastFlowFp = flowFingerprint(page.entries, page.tasks);
      lastSyncAt = Date.now();
      feedCursor = page.next;
      feedMore.disabled = false;
      feedMore.hidden = feedCursor == null;
      loadOlderBar.hidden = feedMore.hidden;
      feedMoreText.textContent = feedMoreLabel;
      refreshReviewIndex();
      renderMessages({ resetCanvasFrame: cursor == null });
      if (target && bySeq.has(target.seq)) {
        const targetEl = rowFor(entryKey(bySeq.get(target.seq)));
        if (targetEl) {
          feedViewport.scrollTop += targetEl.getBoundingClientRect().top - feedViewport.getBoundingClientRect().top - 24;
        }
        setLocationStatus(t("已定位到消息 #{0}", target.seq));
      } else if (cursor != null) {
        scroll.restore(position, { prepend: true });
      } else {
        scroll.latest();
      }
      if (target && !bySeq.has(target.seq)) setLocationStatus(t("会话中未找到消息 #{0}", target.seq));
      updateMainHeader();
      renderDirectory();
      updateFloatingLatest();
      onLiveSync?.(lastSyncAt);
      return true;
    } catch (err) {
      if (alive() && token === generation) {
        feedError.textContent = errorText(err);
        feedMore.hidden = false;
        loadOlderBar.hidden = false;
        feedMoreText.textContent = t("重试读取消息");
      }
    } finally {
      if (token === generation) {
        feedMore.disabled = false;
        if (isCanvasMode()) sessionCanvas.setOlderState(feedCursor != null, false);
        feed.removeAttribute('aria-busy');
        syncLocator();
      }
    }
  }

  // ==================== 60s Silent Auto-Refresh ====================
  function canAutoRefresh() {
    if (disposed || !alive() || !workspace.isConnected) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (!scope || loadedOlder || isHistoricalJump || locating || feedMore.disabled) return false;
    if (!evidence.hidden || !filterPanel.hidden) return false;
    if (document.getElementById('drawer') && !document.getElementById('drawer').hidden) return false;
    if (document.getElementById('review-modal')?.open) return false;
    if (document.getElementById('system-dialog')?.open) return false;
    return true;
  }

  async function silentRefresh() {
    if (pollInFlight || !canAutoRefresh()) return;
    pollInFlight = true;
    const token = generation;
    const currentScope = scope;
    try {
      const query = {
        connector: currentScope.connector,
        chat: currentScope.chat,
        scope: currentScope.view,
        thread: currentScope.thread,
      };
      const [flowPage, inboxPage] = await Promise.all([
        instance.reviewFlow(query),
        instance.reviewInbox({ connector: catalogKey() || undefined }).catch(() => null),
      ]);
      if (disposed || !alive() || token !== generation || !canAutoRefresh()) return;

      let dirChanged = false;
      if (inboxPage?.scopes) {
        const nextScopesFp = scopesFingerprint(inboxPage.scopes);
        if (nextScopesFp !== lastScopesFp) {
          lastScopesFp = nextScopesFp;
          if (Array.isArray(inboxPage.connectors)) {
            scopedCatalog = true;
            for (const { connector, source } of inboxPage.connectors) channels.set(connector, source);
          }
          for (const item of inboxPage.scopes) {
            channels.set(item.connector, item.source);
            const k = groupKey(item);
            if (!groups.has(k)) groups.set(k, []);
            const known = groups.get(k);
            const idx = known.findIndex(({ thread }) => thread === item.thread);
            if (idx < 0) known.push(item);
            else known[idx] = item;
          }
          dirChanged = true;
        }
      }

      const nextFp = flowFingerprint(flowPage.entries, flowPage.tasks);
      if (nextFp !== lastFlowFp) {
        lastFlowFp = nextFp;
        const position = scroll.capture();
        entries.clear();
        bySeq.clear();
        flowTasks.clear();
        for (const item of flowPage.entries) {
          entries.set(entryKey(item), item);
          if (!isBot(item)) {
            bySeq.set(item.seq, item);
            if (scope.chatType === 'p2p' && item.sender && !discoveredPeerNames.has(groupKey(scope))) {
              discoveredPeerNames.set(groupKey(scope), item.sender);
            }
          }
        }
        if (flowPage.tasks && typeof flowPage.tasks === 'object') {
          for (const [id, task] of Object.entries(flowPage.tasks)) flowTasks.set(id, task);
        }
        feedCursor = flowPage.next;
        feedMore.hidden = feedCursor == null;
        loadOlderBar.hidden = feedMore.hidden;
        refreshReviewIndex();
        renderMessages();
        scroll.restore(position);
        updateMainHeader();
        updateFloatingLatest();
      }
      if (dirChanged) renderScopeOptions();
      lastSyncAt = Date.now();
      updateStreamFooter();
      onLiveSync?.(lastSyncAt);
    } catch {
      // Silent background refresh fails softly; manual Refresh surfaces errors.
    } finally {
      pollInFlight = false;
    }
  }

  pollTimer = setInterval(() => { void silentRefresh(); }, SESSION_POLL_MS);

  // ==================== Directory, Topics & Scope Management ====================
  const visibleChannelGroups = () => [...groups]
    .filter(([, items]) => !selectedChannel || items[0].connector === selectedChannel)
    .sort((a, b) => {
      const aTime = Math.max(...a[1].map((s) => s.lastAt ?? 0));
      const bTime = Math.max(...b[1].map((s) => s.lastAt ?? 0));
      if (bTime !== aTime) return bTime - aTime;
      return Math.max(...b[1].map((s) => s.seq ?? 0)) - Math.max(...a[1].map((s) => s.seq ?? 0));
    });

  const catalogKey = () => (scopedCatalog ? selectedChannel : '');
  function catalogFor(key) {
    if (!catalogs.has(key)) catalogs.set(key, { next: undefined, reading: false, error: null });
    return catalogs.get(key);
  }

  function displayChatName(chat, scopes = [chat]) {
    const named = scopes.find((item) => item.name)?.name ?? chat.name;
    if (named) return named;
    const key = groupKey(chat);
    const peer = scopes.find((item) => item.peerName)?.peerName ?? chat.peerName ?? discoveredPeerNames.get(key);
    if (peer) return t("与 {0} 的私聊", peer);
    const source = chat.source ?? channels.get(chat.connector) ?? chat.connector;
    const ch = channelLabel(source, chat.connector).split(' · ')[0];
    const base = chat.chatType === 'group' ? t("{0}群聊", ch)
      : chat.chatType === 'p2p' ? t("{0}私聊", ch)
        : chat.chatType === 'doc_comment' ? t("云文档评论")
          : ch || chat.chat;
    const dupes = [...groups.values()].filter((items) => {
      const head = items.find((s) => s.name) ?? items[0];
      return !head.name && !head.peerName && !discoveredPeerNames.has(groupKey(head)) &&
        head.connector === chat.connector && head.chatType === chat.chatType;
    });
    return dupes.length > 1 ? `${base} · …${String(chat.chat).slice(-4)}` : base;
  }

  function chatTypeLabel(chat) {
    if (chat?.chatType === 'group') return t("群聊");
    if (chat?.chatType === 'p2p') return t("私聊");
    if (chat?.chatType === 'doc_comment') return t("云文档评论");
    return null;
  }

  function renderTopicStrip(scopes) {
    const threads = scopes
      .filter((item) => item.thread)
      .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));

    if (!scope || threads.length === 0) {
      topicStrip.hidden = true;
      topicTrack.replaceChildren();
      topicWrap.hidden = true;
      return;
    }

    const totalCount = scopes.reduce((sum, s) => sum + (s.count ?? 0), 0);
    const mainScope = scopes.find((s) => !s.thread);
    const maxInline = 5;
    let inlineThreads = threads.slice(0, maxInline);
    if (scope.view === 'thread' && scope.thread && !inlineThreads.some((item) => item.thread === scope.thread)) {
      const currentThread = threads.find((item) => item.thread === scope.thread);
      if (currentThread) inlineThreads = [...inlineThreads.slice(0, maxInline - 1), currentThread];
    }
    const overflowCount = Math.max(0, threads.length - inlineThreads.length);

    const chips = [
      h('span', { class: 'conv-topic-strip-label' }, t("话题")),
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(scope.view === 'all'),
        class: `conv-topic-chip${scope.view === 'all' ? ' active' : ''}`,
        onclick: () => changeTopic('all'),
      }, h('span', {}, t("全部消息")), totalCount ? h('span', { class: 'cnt num' }, totalCount) : null),
      ...(mainScope ? [h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(scope.view === 'main'),
        class: `conv-topic-chip${scope.view === 'main' ? ' active' : ''}`,
        onclick: () => changeTopic('main'),
      }, h('span', {}, t("主会话")), mainScope.count ? h('span', { class: 'cnt num' }, mainScope.count) : null)] : []),
      ...inlineThreads.map((item) => {
        const active = scope.view === 'thread' && scope.thread === item.thread;
        return h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': String(active),
          class: `conv-topic-chip${active ? ' active' : ''}`,
          title: topicName(item),
          onclick: () => changeTopic('thread:' + item.thread),
        },
        h('span', { class: 'conv-topic-chip-name' }, `# ${topicName(item)}`),
        item.count ? h('span', { class: 'cnt num' }, item.count) : null);
      }),
    ];

    topicWrap.hidden = overflowCount === 0;
    topicStrip.hidden = false;
    topicTrack.replaceChildren(...chips);
  }

  function updateMainHeader() {
    if (!scope) {
      mainHeadAvatar.replaceChildren();
      mainTitle.textContent = t("会话");
      mainChannelPill.hidden = true;
      mainChannelPill.textContent = '';
      mainMeta.textContent = '';
      topicStrip.hidden = true;
      topicWrap.hidden = true;
      chatIdChip.title = '';
      chatIdChip.hidden = true;
      copyChatIdBtn.hidden = true;
      chatIdRow.hidden = true;
      return;
    }
    const scopes = groups.get(groupKey(scope)) ?? [scope];
    const rep = scopes.find((item) => item.name) ?? scopes[0] ?? scope;
    const source = rep.source ?? channels.get(scope.connector) ?? scope.connector;
    const chName = channelLabel(source, scope.connector);
    const name = displayChatName(rep, scopes);
    const peer = scopes.find((item) => item.peerName)?.peerName ?? rep.peerName ?? discoveredPeerNames.get(groupKey(scope));
    const threads = scopes.filter((item) => item.thread);
    const latestAt = Math.max(...scopes.map((s) => s.lastAt ?? 0)) || null;
    const totalMessages = scopes.reduce((sum, s) => sum + (s.count ?? 0), 0);

    mainHeadAvatar.replaceChildren(makeAvatar(name, {
      chatType: rep.chatType,
      peerName: peer,
      seed: rep.chat,
      size: 'sm',
    }));
    mainTitle.textContent = name;
    const pillParts = [chName, chatTypeLabel(rep)].filter(Boolean);
    mainChannelPill.textContent = pillParts.join(' · ');
    mainChannelPill.hidden = !pillParts.length;

    const metaParts = [
      latestAt ? t("最近活跃 {0}", formatDirTime(latestAt)) : null,
      threads.length ? t("{0} 个活跃话题", threads.length) : null,
      entries.size ? t("已加载 {0} 条", entries.size) : (totalMessages ? t("共 {0} 条消息", totalMessages) : null),
    ].filter(Boolean);
    mainMeta.textContent = metaParts.join(' · ');

    chatIdChip.textContent = shortId(scope.chat);
    chatIdChip.title = scope.chat;
    chatIdChip.hidden = false;
    copyChatIdBtn.hidden = false;
    chatIdRow.hidden = false;

    renderTopicStrip(scopes);
    updateStreamFooter();
  }

  function renderDirectory() {
    const channelGroups = visibleChannelGroups();
    const groupCount = channelGroups.filter(([, scopes]) => scopes[0].chatType === 'group').length;
    const p2pCount = channelGroups.filter(([, scopes]) => scopes[0].chatType === 'p2p').length;
    const pills = [
      ['all', t("全部"), channelGroups.length],
      ...(groupCount ? [['group', t("群聊"), groupCount]] : []),
      ...(p2pCount ? [['p2p', t("私聊"), p2pCount]] : []),
    ];
    if (typeFilter !== 'all' && !pills.some(([id]) => id === typeFilter)) typeFilter = 'all';
    typePills.style.setProperty('--seg-cols', String(pills.length));
    typePills.replaceChildren(...pills.map(([id, label, n]) => h('button', {
      type: 'button',
      role: 'tab',
      class: `conv-seg-btn${typeFilter === id ? ' active' : ''}`,
      'aria-selected': String(typeFilter === id),
      onclick: () => { typeFilter = id; renderDirectory(); },
    }, h('span', {}, label), h('span', { class: 'conv-seg-count num' }, n))));

    const filtered = channelGroups.filter(([, scopes]) => {
      const rep = scopes.find((item) => item.name) ?? scopes[0];
      if (typeFilter === 'group' && rep.chatType !== 'group') return false;
      if (typeFilter === 'p2p' && rep.chatType !== 'p2p') return false;
      if (!dirQuery) return true;
      const name = displayChatName(rep, scopes).toLowerCase();
      const preview = (scopes.find((s) => s.lastPreview)?.lastPreview ?? '').toLowerCase();
      const source = rep.source ?? channels.get(rep.connector) ?? rep.connector;
      const ch = channelLabel(source, rep.connector).toLowerCase();
      return name.includes(dirQuery) || preview.includes(dirQuery) || ch.includes(dirQuery) || rep.chat.toLowerCase().includes(dirQuery);
    });

    const activeGroupKey = scope ? groupKey(scope) : '';
    dirList.replaceChildren(...filtered.map(([key, scopes]) => {
      const rep = scopes.reduce((best, cur) => {
        const curAt = cur.lastAt ?? 0;
        const bestAt = best.lastAt ?? 0;
        if (curAt !== bestAt) return curAt > bestAt ? cur : best;
        return (cur.seq ?? 0) > (best.seq ?? 0) ? cur : best;
      }, scopes[0]);
      const source = rep.source ?? channels.get(rep.connector) ?? rep.connector;
      const title = displayChatName(rep, scopes);
      const peer = scopes.find((item) => item.peerName)?.peerName ?? rep.peerName ?? discoveredPeerNames.get(key);
      const latestAt = Math.max(...scopes.map((s) => s.lastAt ?? 0)) || null;
      const totalCount = scopes.reduce((sum, s) => sum + (s.count ?? 0), 0);
      const preview = rep.lastPreview || (totalCount ? `${channelLabel(source, rep.connector)} · ${t("{0} 条消息", totalCount)}` : channelLabel(source, rep.connector));
      const topics = scopes.filter((s) => s.thread);
      const active = key === activeGroupKey;
      return h('button', {
        type: 'button',
        role: 'option',
        'aria-selected': String(active),
        class: `conv-dir-item${active ? ' active' : ''}`,
        title: `${title} (${rep.chat})`,
        onclick: () => chooseScope(scopes[0]),
      },
      makeAvatar(title, { chatType: rep.chatType, peerName: peer, channelSource: source, seed: rep.chat, size: 'md' }),
      h('div', { class: 'conv-dir-body' },
        h('div', { class: 'conv-dir-top' },
          h('strong', { class: 'conv-dir-name' }, title),
          latestAt ? h('time', { class: 'conv-dir-time num' }, formatDirTime(latestAt)) : null),
        h('div', { class: 'conv-dir-bottom' },
          h('span', { class: 'conv-dir-preview' }, preview),
          topics.length ? h('span', { class: 'conv-dir-topic-tag num' }, t("{0} 话题", topics.length)) : null)));
    }));
    if (!filtered.length) {
      dirList.append(h('div', { class: 'conv-dir-empty muted' },
        channelGroups.length ? t("没有匹配的会话") : t("暂无会话")));
    }

    const catalog = catalogFor(catalogKey());
    if (!catalog.reading && !catalog.error) {
      scopeStatus.textContent = channelGroups.length
        ? (filtered.length !== channelGroups.length
          ? t("已显示 {0} / {1} 个会话", filtered.length, channelGroups.length)
          : t("已显示 {0} 个会话", channelGroups.length))
        : '';
    }
  }

  function renderScopeOptions() {
    channel.setOptions([
      ['', t("全渠道")],
      ...[...channels].map(([id, source]) => [id, channelLabel(source, id)]),
    ], selectedChannel);
    channel.setDisabled(!channels.size);
    channelWrap.hidden = channels.size <= 1;

    const scopes = scope ? (groups.get(groupKey(scope)) ?? []) : [];
    const threads = scopes.filter((item) => item.thread);
    const topicValue = scope?.view === 'thread' ? 'thread:' + scope.thread : scope?.view ?? 'all';
    topic.setOptions([
      ['all', t("全部话题")],
      ['main', t("主会话")],
      ...threads.map((item) => ['thread:' + item.thread, topicName(item)]),
    ], topicValue);
    topic.setDisabled(!scope);

    renderDirectory();
    updateMainHeader();
  }

  function chooseScope(item, view = 'all', message = null, taskId = null) {
    setLocatedRow(null);
    hideReview();
    locatorRun += 1;
    locating = false;
    loadedOlder = false;
    isHistoricalJump = false;
    scrolledAway = false;
    decision.setValue('');
    setLocationStatus('');
    scope = item ? { ...item, view, thread: view === 'thread' ? item.thread : null } : null;
    focusMessage = scope ? message : null;
    focusTaskId = scope ? taskId : null;
    feedCursor = null;
    lastFlowFp = '';
    generation += 1;
    entries.clear();
    bySeq.clear();
    flowTasks.clear();
    messageFilterValue = 'all';
    syncLocator();
    renderScopeOptions();
    onScopeChange?.(scope, selectedChannel, focusMessage, viewMode, focusTaskId);
    messageFilterSection.hidden = !scope;
    locator.hidden = !scope;
    feedError.textContent = '';
    feedMore.hidden = true;
    loadOlderBar.hidden = true;
    floatingLatest.hidden = true;
    feedMore.disabled = false;
    feed.removeAttribute('aria-busy');
    if (scope) {
      feed.replaceChildren(empty(t("正在读取所选会话…")));
      if (isCanvasMode()) {
        sessionCanvas.render({ rows: [], tasks: flowTasks, person, isBot, dayOf: (at) => formatDayDivider(at), emptyText: t("正在读取所选会话…"), resetFrame: true });
      }
      void loadMessages();
    }
  }

  function renderCatalogStatus() {
    const catalog = catalogFor(catalogKey());
    if (catalog.reading) {
      scopeStatus.textContent = t("正在读取会话…");
    } else if (catalog.error) {
      scopeStatus.textContent = errorText(catalog.error);
    } else {
      const count = visibleChannelGroups().length;
      scopeStatus.textContent = count ? t("已显示 {0} 个会话", count) : '';
    }
    scopeMore.disabled = catalog.reading;
    scopeMore.hidden = catalog.next == null && !catalog.error;
    scopeMore.textContent = catalog.error ? t("重试读取会话") : t("加载更多");
    if (!scope && selectedChannel) {
      feed.replaceChildren(empty(catalog.reading ? t("正在读取会话…") :
        catalog.error ? errorText(catalog.error) : t("该渠道没有留存的会话。")));
    }
  }

  async function loadScopes(key = catalogKey()) {
    const catalog = catalogFor(key);
    if (catalog.reading || catalog.next === null) return;
    catalog.reading = true;
    catalog.error = null;
    renderCatalogStatus();
    try {
      const page = await instance.reviewInbox({ before: catalog.next, connector: key || undefined });
      if (!alive()) return;
      if (catalog.next == null) lastScopesFp = scopesFingerprint(page.scopes);
      if (Array.isArray(page.connectors)) {
        scopedCatalog = true;
        for (const { connector, source } of page.connectors) channels.set(connector, source);
      }
      for (const item of page.scopes) {
        channels.set(item.connector, item.source);
        const k = groupKey(item);
        if (!groups.has(k)) groups.set(k, []);
        const known = groups.get(k);
        const index = known.findIndex(({ thread }) => thread === item.thread);
        if (index < 0) known.push(item);
        else known[index] = item;
      }
      catalog.next = page.nextBefore ?? null;
      if (scope) {
        const known = groups.get(groupKey(scope));
        const prevChatType = scope.chatType;
        scope.name = known?.find((item) => item.name)?.name ?? scope.name;
        scope.chatType = known?.find((item) => item.chatType)?.chatType ?? scope.chatType;
        scope.peerName = known?.find((item) => item.peerName)?.peerName ?? scope.peerName;
        if (scope.thread) {
          scope.threadPreview = known?.find((item) => item.thread === scope.thread)?.threadPreview ?? scope.threadPreview;
        }
        if (!prevChatType && scope.chatType && entries.size) {
          if (scope.chatType === 'p2p' && !discoveredPeerNames.has(groupKey(scope))) {
            const firstInbound = [...entries.values()].find((item) => !isBot(item) && item.sender);
            if (firstInbound) discoveredPeerNames.set(groupKey(scope), firstInbound.sender);
          }
          const position = scroll.capture();
          renderMessages();
          scroll.restore(position);
        }
      }
      reconcileCatalog();
      if (key === '' && selectedChannel && scopedCatalog && catalogFor(selectedChannel).next === undefined) {
        void loadScopes(selectedChannel);
      }
    } catch (err) {
      if (alive()) catalog.error = err;
    } finally {
      catalog.reading = false;
      if (alive()) renderCatalogStatus();
    }
  }

  function reconcileCatalog() {
    const first = visibleChannelGroups()[0]?.[1]?.[0];
    if (!scope && first) chooseScope(first);
    else renderScopeOptions();
    if (!scope && !first && !selectedChannel) {
      feed.replaceChildren(empty(t("当前实例还没有留存的 IM 消息。")));
    }
  }

  function changeChannel(value) {
    selectedChannel = value;
    if (!scope || (selectedChannel && scope.connector !== selectedChannel)) {
      chooseScope(visibleChannelGroups()[0]?.[1][0]);
    } else {
      renderScopeOptions();
      onScopeChange?.(scope, selectedChannel, focusMessage, viewMode, focusTaskId);
    }
    renderCatalogStatus();
    if (scopedCatalog && selectedChannel && catalogFor(selectedChannel).next === undefined) void loadScopes();
  }

  function changeTopic(value) {
    const currentScopes = groups.get(groupKey(scope));
    if (!currentScopes) return;
    if (value.startsWith('thread:')) {
      const target = currentScopes.find(({ thread }) => thread === value.slice(7));
      if (target) chooseScope(target, 'thread');
    } else {
      chooseScope(currentScopes[0], value);
    }
  }

  function changeDecision(value) {
    syncFilterIndicator();
    if (value) void locate(-1, true);
    else {
      locatorRun += 1;
      locating = false;
      setLocatedRow(null);
      setLocationStatus('');
      syncLocator();
    }
  }

  feedMore.onclick = loadMessages;
  scopeMore.onclick = () => loadScopes();

  const mainHead = h('header', { class: 'conv-main-head' },
    h('div', { class: 'conv-main-head-left' },
      mainHeadAvatar,
      h('div', { class: 'conv-main-head-text' },
        h('div', { class: 'conv-main-title-row' }, mainTitle, mainChannelPill),
        mainMeta)),
    h('div', { class: 'conv-main-head-actions' }, viewToggle, filterToggle, drawerToggle, filterPanel));

  const mainPane = h('div', { class: 'conv-main' },
    mainHead,
    topicStrip,
    feedbackBar,
    feedInner);

  workspace.append(dirPane, mainPane, scrim, evidence);

  syncFilterIndicator();
  updateMainHeader();
  syncViewModeDisplay();

  if (initialChannel) channels.set(initialChannel, null);
  if (initialScope) {
    channels.set(initialScope.connector, null);
    groups.set(groupKey(initialScope), [initialScope]);
    chooseScope(initialScope, initialScope.view, initialMessage, initialFocusTask);
  } else if (selectedChannel) {
    chooseScope(null);
  } else {
    feed.append(empty(t("正在读取会话…")));
  }
  void loadScopes('');
  return workspace;
}
