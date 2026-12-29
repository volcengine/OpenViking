// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { resolveDeliveryTone } from './activity-card.js';
import { language, localized, t } from './i18n.js';
import { inputSections, isMemorySection, readableText, routerInputView, visibleBody } from './router-input.js';
import { lazyDetails } from './disclosure.js';

const CACHE_LIMIT = 64;

const DRAWER_TABS = localized(() => ([
  { id: 'context', label: t("对话上下文"), hint: t("人视角的真实聊天记录"), icon: 'chat' },
  { id: 'basis', label: t("决策依据"), hint: t("节点时序与喂给 AI 的原料"), icon: 'doc' },
  { id: 'trace', label: t("执行轨迹"), hint: t("思考、工具 JSON 与 Token"), icon: 'pulse' },
]));

const DECISIONS = localized(() => ({
  create: t("新建 Worker"), route: t("交给已有任务"), reopen: t("给已有任务开启新一轮"),
  silent: t("不回复"), delivered: t("已决定发送"), missing: t("缺少决策"),
  unsettled: t("未找到处理结果"),
}));

const ROUND_END_LABELS = localized(() => ({
  done: t("Worker 本轮完成"), blocked: t("Worker 本轮受阻"), failed: t("Worker 本轮失败"),
  dropped: t("Worker 判定无需处理"), stopped: t("本轮已停止"),
}));

const OUTBOUND_STATES = localized(() => ({
  SENT: t("执行成功"), FAILED: t("执行失败"), PENDING: t("待处理"), UNCERTAIN: t("结果未知"),
}));

const OUTBOUND_ACTIONS = localized(() => ({
  'message.send': t("发送消息"), 'message.reply': t("回复消息"), 'message.react': t("表情"),
  'message.retract': t("撤回"), 'message.reaction.delete': t("移除表情"),
}));

const SENT_MESSAGE_LABELS = localized(() => ({
  'message.reply': t("回复已发送"), 'message.send': t("消息已发送"),
}));

const REPORT_STATES = localized(() => ({
  progress: t("进展报告"), done: t("完成报告"), needs_user: t("需要用户补充"),
  blocked: t("受阻"), dropped: t("Worker 判定无需处理"), failed: t("失败"),
}));

const PROMPT_KIND_LABELS = localized(() => ({
  'agent.turn_started': t("回合输入"), 'agent.steered': t("追加输入"),
  'agent.tool_called': t("调用工具"), 'agent.tool_completed': t("工具返回"),
  'agent.tool': t("工具返回"), 'task.handed_back': t("Worker 退回消息"),
  'memory.attached': t("附加记忆"),
}));

const SECTION_LABELS = localized(() => ({
  input: t("输入正文"), message: t("收到的消息"), context: t("补充上下文"),
  preferences: t("附带偏好"), recall: t("自动召回"),
  handback: t("Worker 退回消息"), report: t("Worker 报告"),
}));

const INPUT_ROLES = localized(() => ({
  owner: t("需处理的消息"),
  context: t("背景资料"),
}));

const ICONS = {
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  pulse: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
};

const SVG_NS = 'http://www.w3.org/2000/svg';
function iconSvg(name, cls = 'act-ico') {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('class', cls);
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = ICONS[name] || '';
  return el;
}

const instant = (ms) => ms ? new Date(ms).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', { hour12: false }) : '—';
const clockTime = (ms) => ms ? new Date(ms).toLocaleTimeString(language === 'zh' ? 'zh-CN' : 'en', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}) : '—';

export function renderHighlightedJson(h, raw) {
  let formatted = '';
  let isJson = false;
  if (typeof raw === 'string') {
    try {
      formatted = JSON.stringify(JSON.parse(raw), null, 2);
      isJson = true;
    } catch {
      formatted = raw;
    }
  } else if (raw != null) {
    try {
      formatted = JSON.stringify(raw, null, 2);
      isJson = true;
    } catch {
      formatted = String(raw);
    }
  }
  const pre = h('pre', { class: 'act-json-block' });
  // Keep large arguments readable without a DOM node for every JSON token.
  if (!isJson || formatted.length > 64 * 1024) {
    pre.textContent = formatted;
    return pre;
  }
  const tokenRegex = /("(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  for (const match of formatted.matchAll(tokenRegex)) {
    const idx = match.index;
    if (idx > last) pre.append(document.createTextNode(formatted.slice(last, idx)));
    const token = match[0];
    let cls = 'jn';
    if (token.startsWith('"')) cls = token.endsWith(':') ? 'jk' : 'js';
    else if (token === 'true' || token === 'false') cls = 'jb';
    else if (token === 'null') cls = 'jnull';
    pre.append(h('span', { class: cls }, token));
    last = idx + token.length;
  }
  if (last < formatted.length) pre.append(document.createTextNode(formatted.slice(last)));
  return pre;
}

function routingLabel(target, seq) {
  if (target.relation !== 'route') return DECISIONS[target.relation] || t("关联 Worker");
  const inputs = target.inputs.filter((input) => input.seq === seq);
  if (inputs.some((input) => input.role === 'owner')) return t("交给已有任务处理");
  if (inputs.length && inputs.every((input) => input.role === 'context')) return t("给已有任务补充背景");
  return t("关联已有任务");
}

function buildMilestoneTimeline(result) {
  const { anchor, decisionPoint: point, router, targets } = result;
  const events = [{
    at: anchor.knownAt || anchor.at,
    label: anchor.knownAt ? t("实例收到消息") : t("消息创建"),
    note: anchor.seq != null ? `#${anchor.seq}` : null,
    tone: '',
  }];
  const add = (at, label, note = null, tone = '') => events.push({ at, label, note, tone });
  const handbacks = (router.actionEvidence ?? []).filter((ev) =>
    ev.kind === 'task.handed_back' && ev.inboundSeq === anchor.seq);
  const usedHandbacks = new Set();
  for (const target of targets) {
    const taskNote = t("{0} · 第 {1} 轮", target.id, target.round);
    add(target.at, t("Router · {0}", routingLabel(target, anchor.seq)),
      target.title ? `${taskNote} · ${target.title}` : taskNote, 'router');
    const taskHandbacks = handbacks.filter((ev) => ev.task === target.id && (ev.round == null || ev.round === target.round));
    for (const input of target.inputs.filter((i) => i.seq === anchor.seq)) {
      if (input.handedBackAt) {
        const hb = taskHandbacks[0];
        if (hb) usedHandbacks.add(hb.id);
        const reason = hb?.summary?.text?.replace(/^t\d+ handed back \d+:\s*/, '');
        add(input.handedBackAt, t("Worker 退回消息"), reason ? `${taskNote} · ${reason}` : taskNote, 'warn');
      }
    }
    const endLabel = ROUND_END_LABELS[target.outcome];
    if (target.endedAt && endLabel) {
      add(target.endedAt, endLabel, taskNote, ['done', 'dropped'].includes(target.outcome) ? 'sent' : 'warn');
    }
  }
  for (const hb of handbacks) {
    if (!usedHandbacks.has(hb.id)) {
      const reason = hb.summary?.text?.replace(/^t\d+ handed back \d+:\s*/, '');
      add(hb.at, t("Worker 退回消息"), [hb.task, reason].filter(Boolean).join(' · ') || null, 'warn');
    }
  }
  if (point.tool && !(targets.length && ['task_route', 'task_create', 'task'].includes(point.tool.tool))
      && !(point.tool.tool === 'stay_silent' && point.ledger?.outcome === 'silent')) {
    const toolLabels = {
      stay_silent: t("不回复"), reply_message: t("回复消息"), send_message: t("发送消息"),
      notify_owner: t("通知负责人"), task_create: t("新建 Worker"),
      task_route: DECISIONS[point.selected] || t("路由到 Worker"),
      task: point.selected === 'create' ? t("新建 Worker") : (DECISIONS[point.selected] || t("路由到 Worker")),
    };
    add(point.tool.at, t("Router · {0}", toolLabels[point.tool.tool] || point.tool.tool), point.tool.tool, 'router');
  }
  if (point.ledger) {
    const { at, outcome, coveredBy } = point.ledger;
    if (coveredBy && outcome === 'delivered') add(at, t("Router 登记合并回复"), null, 'router');
    else if (coveredBy && outcome === 'silent') add(at, t("Router 合并决定不回复"), null, '');
    else if (coveredBy) add(at, t("与另一条消息一起处理"), DECISIONS[outcome] || outcome, '');
    else if (outcome !== 'silent' || !targets.length) add(at, DECISIONS[outcome] || outcome, null, outcome === 'delivered' ? 'router' : '');
  }
  for (const record of router.sideEffects) {
    const action = OUTBOUND_ACTIONS[record.action];
    const sentMessage = record.status === 'SENT' && SENT_MESSAGE_LABELS[record.action];
    const note = [sentMessage ? null : action, record.id != null ? t("发送记录 #{0}", record.id) : null].filter(Boolean).join(' · ');
    add(record.at, sentMessage || t("外发 · {0}", OUTBOUND_STATES[record.status] || record.status),
      note || null, record.status === 'SENT' ? 'sent' : 'warn');
  }
  return events.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
}

function downloadRouterInput(result, sourceId) {
  const payload = {
    version: 1,
    caseId: result.caseId,
    source: sourceId || 'local',
    modelInput: {
      cutoff: result.decisionPoint.ts,
      anchor: result.anchor,
      observedRuntimeExcerpts: result.router.observed,
      coverage: result.coverage,
    },
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.download = `vika-router-${result.anchor.seq}-input.json`;
  const url = URL.createObjectURL(blob);
  try {
    a.href = url;
    document.body.append(a);
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
}

function showConsoleToast(message, tone = 'ok') {
  const el = document.getElementById('console-toast');
  if (!el) return;
  clearTimeout(el._timer);
  clearTimeout(el._hideTimer);
  el.dataset.tone = tone;
  el.replaceChildren();
  const dot = document.createElement('span');
  dot.className = `dot ${tone}`;
  const text = document.createElement('span');
  text.textContent = message;
  el.append(dot, text);
  el.hidden = false;
  try { if (!el.matches(':popover-open')) el.showPopover?.(); } catch {}
  el.classList.add('show');
  el._timer = setTimeout(() => {
    el.classList.remove('show');
    el._hideTimer = setTimeout(() => {
      try { if (el.matches(':popover-open')) el.hidePopover?.(); } catch {}
      el.hidden = true;
    }, 180);
  }, 2600);
}

function roundScopePath(round, channelLabel) {
  const ch = channelLabel ? channelLabel(round.source, round.source) : (round.source || '');
  const target = round.sourceType === 'p2p' ? t("私聊")
    : round.sourceName || (round.sourceType === 'group' ? t("群聊") : round.sourceType || '');
  return [ch, target].filter(Boolean).join(' › ');
}

function roundExecSummary(round, duration) {
  const reactions = (round.replies || []).filter((r) => r.reaction);
  return [
    round.tools ? t("{0} 次工具调用", round.tools) : '',
    round.durationMs ? duration(round.durationMs) : '',
    reactions.length ? t("表情回应") : '',
  ].filter(Boolean).join(' · ');
}

export function createActivityInspector({
  h, api, getInstanceId, getSourceId, errorText, duration, tokens, runtimeLabel,
  channelLabel, buildTrace, shortTool, deliveryText, deliverySummary,
  decisionMeta, openRawDrawer, closeRawDrawer,
}) {
  const reviewCaseCache = new Map();
  let activeDrawer = null;

  function cacheGet(key) {
    if (!reviewCaseCache.has(key)) return undefined;
    const value = reviewCaseCache.get(key);
    reviewCaseCache.delete(key);
    reviewCaseCache.set(key, value);
    return value;
  }

  function cacheSet(key, value) {
    if (reviewCaseCache.has(key)) reviewCaseCache.delete(key);
    reviewCaseCache.set(key, value);
    if (reviewCaseCache.size > CACHE_LIMIT) {
      const oldest = reviewCaseCache.keys().next().value;
      if (oldest !== undefined) reviewCaseCache.delete(oldest);
    }
  }

  function invalidateCache() {
    reviewCaseCache.clear();
  }

  async function fetchReviewCase(instance, seq, phase = 'before', offset = 0) {
    const key = `${getSourceId()}:${getInstanceId()}:${seq}:${phase}:${offset}`;
    if (offset === 0) {
      const cached = cacheGet(key);
      if (cached) return cached;
    }
    const result = await instance.reviewCase({ seq, phase, offset: offset || undefined });
    if (offset === 0) cacheSet(key, result);
    return result;
  }

  function openActivityDrawer({
    round, rounds, initialTab = 'basis', triggerEl = null,
    onStateChange, onClose,
  }) {
    if (!round || round.seq == null) return;

    const instance = api();
    const sourceId = getSourceId();
    let currentRound = round;
    let currentTab = initialTab;
    let traceFilter = 'all';

    // Separate generation counters so fast tab switches never lock another tab's loading state.
    let roundGen = 0;
    let beforeGen = 0;
    let afterGen = 0;
    let olderGen = 0;
    let traceGen = 0;

    let caseBefore = null;
    let caseAfter = null;
    let beforeError = null;
    let beforeLoading = false;
    let afterLoading = false;
    let beforeEntries = [];
    let beforeNextOffset = null;
    let loadingOlderContext = false;
    let traceData = null;
    let traceError = null;
    let traceLoading = false;

    const shell = h('div', { class: 'act-drawer-shell' });
    const headEl = h('header', { class: 'act-drawer-head' });
    const contextStripEl = h('div', { class: 'act-drawer-context' });
    const tabsEl = h('nav', { class: 'act-drawer-tabs', role: 'tablist', 'aria-label': t("详情视图") });
    const bodyEl = h('div', { class: 'act-drawer-body' });
    shell.append(headEl, contextStripEl, tabsEl, bodyEl);

    activeDrawer = { get seq() { return currentRound.seq; }, get tab() { return currentTab; } };

    openRawDrawer('', shell, triggerEl, 'wide act-drawer', {
      customHeader: true,
      onClose: () => {
        roundGen += 1;
        activeDrawer = null;
        onClose?.();
      },
    });

    function resetRoundData() {
      roundGen += 1;
      beforeGen += 1;
      afterGen += 1;
      olderGen += 1;
      traceGen += 1;
      caseBefore = null;
      caseAfter = null;
      beforeError = null;
      beforeLoading = false;
      afterLoading = false;
      beforeEntries = [];
      beforeNextOffset = null;
      loadingOlderContext = false;
      traceData = null;
      traceError = null;
      traceLoading = false;
      traceFilter = 'all';
    }

    async function ensureReviewCaseBefore() {
      if (caseBefore || beforeLoading) return;
      const myRound = roundGen;
      const myGen = ++beforeGen;
      beforeLoading = true;
      beforeError = null;
      if (currentTab === 'context' || currentTab === 'basis') renderBody();
      try {
        const before = await fetchReviewCase(instance, currentRound.seq, 'before', 0);
        if (myRound !== roundGen || myGen !== beforeGen || !shell.isConnected) return;
        caseBefore = before;
        beforeEntries = [...(before?.localContext?.entries ?? [])];
        beforeNextOffset = before?.localContext?.nextOffset ?? null;
      } catch (err) {
        if (myRound !== roundGen || myGen !== beforeGen || !shell.isConnected) return;
        beforeError = err;
      } finally {
        if (myRound === roundGen && myGen === beforeGen) {
          beforeLoading = false;
          if (shell.isConnected) {
            renderHeader();
            if (currentTab === 'context' || currentTab === 'basis') renderBody();
          }
        }
      }
    }

    async function ensureReviewCaseAfter() {
      if (caseAfter || afterLoading) return;
      const myRound = roundGen;
      const myGen = ++afterGen;
      afterLoading = true;
      try {
        const after = await fetchReviewCase(instance, currentRound.seq, 'after', 0);
        if (myRound !== roundGen || myGen !== afterGen || !shell.isConnected) return;
        caseAfter = after;
      } catch {
        // After-context is supplemental for Tab 1; keep before + anchor + sideEffects intact.
      } finally {
        if (myRound === roundGen && myGen === afterGen) {
          afterLoading = false;
          if (shell.isConnected && currentTab === 'context') renderBody({ preserveScroll: true });
        }
      }
    }

    async function loadOlderContext() {
      if (loadingOlderContext || beforeNextOffset == null || !caseBefore) return;
      const myRound = roundGen;
      const myGen = ++olderGen;
      const prevHeight = bodyEl.scrollHeight;
      const prevTop = bodyEl.scrollTop;
      loadingOlderContext = true;
      if (currentTab === 'context') renderBody({ preserveScroll: true });
      try {
        const older = await instance.reviewCase({ seq: currentRound.seq, phase: 'before', offset: beforeNextOffset });
        if (myRound !== roundGen || myGen !== olderGen || !shell.isConnected) return;
        beforeEntries = [...(older.localContext?.entries ?? []), ...beforeEntries];
        beforeNextOffset = older.localContext?.nextOffset ?? null;
      } catch (err) {
        if (myRound === roundGen && myGen === olderGen) showConsoleToast(errorText(err), 'bad');
      } finally {
        if (myRound === roundGen && myGen === olderGen) {
          loadingOlderContext = false;
          if (shell.isConnected && currentTab === 'context') {
            renderBody({ preserveScroll: true });
            const delta = bodyEl.scrollHeight - prevHeight;
            bodyEl.scrollTop = Math.max(0, prevTop + delta);
          }
        }
      }
    }

    async function ensureTrace() {
      if (traceData || traceLoading) return;
      const myRound = roundGen;
      const myGen = ++traceGen;
      traceLoading = true;
      traceError = null;
      if (currentTab === 'trace') renderBody();
      try {
        const page = await instance.activity({ seq: currentRound.seq });
        if (myRound !== roundGen || myGen !== traceGen || !shell.isConnected) return;
        traceData = page;
      } catch (err) {
        if (myRound !== roundGen || myGen !== traceGen || !shell.isConnected) return;
        traceError = err;
      } finally {
        if (myRound === roundGen && myGen === traceGen) {
          traceLoading = false;
          if (shell.isConnected && currentTab === 'trace') renderBody();
        }
      }
    }

    function selectRound(nextRound, focusStep = null) {
      if (!nextRound || nextRound.seq === currentRound.seq) return;
      currentRound = nextRound;
      resetRoundData();
      renderAll();
      if (focusStep) headEl.querySelector(`[data-step="${focusStep}"]`)?.focus({ preventScroll: true });
      loadForTab();
      onStateChange?.();
    }

    function switchTab(tab) {
      if (currentTab === tab) return;
      currentTab = tab;
      renderTabs();
      renderBody();
      loadForTab();
      onStateChange?.();
    }

    function loadForTab() {
      if (currentTab === 'trace') {
        void ensureTrace();
      } else if (currentTab === 'context') {
        void ensureReviewCaseBefore();
        void ensureReviewCaseAfter();
      } else {
        void ensureReviewCaseBefore();
      }
    }

    function renderHeader() {
      const [decIcon, decLabel, decTone] = decisionMeta(currentRound);
      const replies = currentRound.replies || [];
      const said = replies.filter((r) => !r.reaction && r.state !== 'silent');
      const reactions = replies.filter((r) => r.reaction);
      const deliveryReplies = said.length ? said : (currentRound.decision === 'reaction' ? reactions : []);
      const deliveryTone = resolveDeliveryTone(deliveryReplies);
      const deliveryChip = said.length
        ? h('span', { class: `chip ${deliveryTone || 'warn'}` }, deliverySummary(said))
        : currentRound.decision === 'reaction' && reactions.length && deliveryTone && deliveryTone !== 'ok'
          ? h('span', { class: `chip ${deliveryTone}` }, deliverySummary(reactions))
          : currentRound.decision === 'silent'
            ? h('span', { class: 'chip silent' }, t("已静默"))
            : null;
      const workerId = currentRound.tasks?.[0]?.id ?? caseBefore?.targets?.[0]?.id;
      const idx = rounds.findIndex((r) => r.seq === currentRound.seq);

      const left = h('div', { class: 'act-drawer-head-left' },
        h('h2', { id: 'drawer-title', class: 'num' }, t("消息 #{0}", currentRound.seq)),
        h('span', { class: `chip ${decTone}` }, `${decIcon} ${decLabel}${workerId ? ` · ${workerId}` : ''}`),
        deliveryChip);

      const stepper = h('div', { class: 'act-turn-nav', 'aria-label': t("切换上下条消息") },
        h('button', {
          type: 'button', 'data-step': 'prev', title: t("上一条消息"), 'aria-label': t("上一条消息"),
          disabled: idx <= 0,
          onclick: () => { if (idx > 0) selectRound(rounds[idx - 1], 'prev'); },
        }, iconSvg('up')),
        h('button', {
          type: 'button', 'data-step': 'next', title: t("下一条消息"), 'aria-label': t("下一条消息"),
          disabled: idx < 0 || idx >= rounds.length - 1,
          onclick: () => { if (idx >= 0 && idx < rounds.length - 1) selectRound(rounds[idx + 1], 'next'); },
        }, iconSvg('down')));

      const closeBtn = h('button', {
        type: 'button', class: 'icon-btn act-drawer-close', 'aria-label': t("关闭"),
        onclick: closeRawDrawer,
      }, iconSvg('close'));

      headEl.replaceChildren(left, h('div', { class: 'act-drawer-head-right' }, stepper, closeBtn));
    }

    function renderContextStrip() {
      const scopeText = roundScopePath(currentRound, channelLabel);
      const execText = roundExecSummary(currentRound, duration);
      const bodyText = currentRound.text || `[${currentRound.messageType || t("消息")}]`;
      const metaLeft = [currentRound.sender || t("发言者未知"), scopeText].filter(Boolean).join(' · ');
      const metaRight = [instant(currentRound.at), execText].filter(Boolean).join(' · ');

      contextStripEl.replaceChildren(
        h('div', { class: 'act-drawer-ctx-meta' },
          h('span', {}, metaLeft),
          h('span', { class: 'num' }, metaRight)),
        h('details', { class: 'act-drawer-quote' },
          h('summary', {},
            h('span', { class: 'act-drawer-quote-label' }, t("原始消息")),
            h('span', { class: 'act-drawer-quote-text' }, bodyText.replace(/\s+/g, ' ').trim())),
          h('div', { class: 'act-drawer-quote-full' }, bodyText)));
    }

    function renderTabs() {
      const activeMeta = DRAWER_TABS.find((tab) => tab.id === currentTab);
      const tabButtons = DRAWER_TABS.map((tab, index) => h('button', {
        type: 'button',
        role: 'tab',
        'data-tab': tab.id,
        'aria-selected': String(tab.id === currentTab),
        tabindex: tab.id === currentTab ? '0' : '-1',
        class: `act-drawer-tab${tab.id === currentTab ? ' active' : ''}`,
        onclick: () => switchTab(tab.id),
        onkeydown: (event) => {
          const order = DRAWER_TABS.map((item) => item.id);
          let nextIdx = null;
          if (event.key === 'ArrowRight') nextIdx = (index + 1) % order.length;
          else if (event.key === 'ArrowLeft') nextIdx = (index - 1 + order.length) % order.length;
          else if (event.key === 'Home') nextIdx = 0;
          else if (event.key === 'End') nextIdx = order.length - 1;
          if (nextIdx == null) return;
          event.preventDefault();
          switchTab(order[nextIdx]);
          tabsEl.querySelector(`[data-tab="${order[nextIdx]}"]`)?.focus();
        },
      }, iconSvg(tab.icon, 'act-tab-ico'), h('span', {}, tab.label)));

      tabsEl.replaceChildren(...tabButtons,
        activeMeta ? h('span', { class: 'act-tab-hint' }, activeMeta.hint) : null);
    }

    function renderContextTab() {
      if (beforeLoading && !caseBefore) {
        return [h('div', { class: 'skeleton' })];
      }
      if (beforeError) {
        return [h('section', { class: 'act-ev-card' },
          h('div', { class: 'act-ev-card-head' }, h('h3', {}, t("无法加载对话上下文"))),
          h('p', { class: 'act-ev-note' }, errorText(beforeError)),
          h('button', { type: 'button', class: 'btn small', style: 'margin-top:10px', onclick: () => { beforeError = null; void ensureReviewCaseBefore(); void ensureReviewCaseAfter(); } }, t("重试")))];
      }
      if (!caseBefore) return [h('div', { class: 'empty' }, t("暂无对话上下文记录。"))];

      const seen = new Set();
      const stream = [];
      const pushRecord = (record, isAnchor = false) => {
        const key = `${record.source}:${record.seq ?? record.id ?? record.messageId}`;
        if (seen.has(key)) return;
        seen.add(key);
        stream.push({ record, isAnchor });
      };
      for (const rec of beforeEntries) pushRecord(rec, false);
      pushRecord(caseBefore.anchor, true);
      for (const rec of (caseAfter?.localContext?.entries ?? [])) pushRecord(rec, false);
      for (const se of (caseBefore.router?.sideEffects ?? [])) {
        if (se.status === 'SENT' && (se.action === 'message.reply' || se.action === 'message.send')) {
          pushRecord(se, false);
        }
      }
      stream.sort((a, b) => (a.record.knownAt || a.record.at || 0) - (b.record.knownAt || b.record.at || 0));

      const loadMoreBtn = beforeNextOffset != null
        ? h('button', {
          type: 'button', class: 'btn small', disabled: loadingOlderContext,
          onclick: loadOlderContext,
        }, loadingOlderContext ? t("加载中…") : t("↑ 加载更早"))
        : null;

      return [h('section', { class: 'act-ev-card' },
        h('div', { class: 'act-ctx-bar' },
          h('div', {},
            h('h3', { style: 'margin:0; font-size:var(--type-label); font-weight:600;' }, t("真实聊天记录流")),
            h('p', { class: 'act-ev-note', style: 'margin-top:2px;' },
              caseBefore.scope?.kind === 'event'
                ? t("这条输入没有关联 IM 会话。")
                : t("还原群聊/私聊中真实发生的前后对话（含未触发 Router 的旁听消息），已高亮当前锚点 #{0}。", currentRound.seq))),
          loadMoreBtn),
        h('div', { class: 'act-chat-stream' },
          stream.length ? stream.map(({ record, isAnchor }) => {
            const isBot = record.source === 'outbox';
            const isHeld = record.listen === 'held';
            const who = isBot ? t("Vika 外发")
              : (isAnchor && currentRound.sender) || record.sender || record.senderId || record.senderType || t("发言者未知");
            const ts = clockTime(record.knownAt || record.at);
            return h('div', {
              class: `act-chat-msg${isBot ? ' is-bot' : ''}${isAnchor ? ' is-anchor' : ''}${isHeld ? ' is-held' : ''}`,
            },
            h('div', { class: 'act-chat-msg-head' },
              h('b', {}, who),
              h('time', { class: 'num', title: instant(record.knownAt || record.at) }, ts),
              record.seq != null ? h('span', { class: 'act-mono-id num' }, `#${record.seq}`) : null,
              isAnchor ? h('span', { class: 'chip info' }, t("当前消息")) : null,
              isHeld ? h('span', { class: 'chip' }, t("未唤醒 Router")) : null,
              isBot ? h('span', { class: 'chip ok' }, t("已送达")) : null),
            h('div', { class: 'act-chat-msg-body' }, record.content?.text || t("无文本正文")),
            record.content?.clipped ? h('p', { class: 'act-ev-note', style: 'margin-top:4px;' }, t("显示内容已截断")) : null);
          }) : h('p', { class: 'act-ev-note' }, t("当前范围没有可展示的消息。"))))];
    }

    function renderBasisTab() {
      if (beforeLoading && !caseBefore) {
        return [h('div', { class: 'skeleton' })];
      }
      if (beforeError) {
        return [h('section', { class: 'act-ev-card' },
          h('div', { class: 'act-ev-card-head' }, h('h3', {}, t("无法加载决策依据"))),
          h('p', { class: 'act-ev-note' }, errorText(beforeError)),
          h('button', { type: 'button', class: 'btn small', style: 'margin-top:10px', onclick: () => { beforeError = null; void ensureReviewCaseBefore(); } }, t("重试")))];
      }
      if (!caseBefore) return [h('div', { class: 'empty' }, t("未找到决策依据记录。"))];

      const result = caseBefore;
      const nodes = [];

      // 1. Compact Processing Milestones Timeline
      const milestones = buildMilestoneTimeline(result);
      const anchorDate = new Date(result.anchor.knownAt || result.anchor.at).toDateString();
      nodes.push(h('section', { class: 'act-ev-card' },
        h('div', { class: 'act-ev-card-head' },
          h('h3', {}, t("处理节点时间线")),
          h('button', {
            type: 'button', class: 'act-inline-link',
            onclick: () => switchTab('trace'),
          }, t("看详细工具调用 ›"))),
        h('ol', { class: 'act-compact-timeline' },
          milestones.map((ev) => {
            const stamp = ev.at
              ? (new Date(ev.at).toDateString() === anchorDate ? clockTime(ev.at) : instant(ev.at))
              : '—';
            return h('li', { 'data-tone': ev.tone || '' },
              h('span', { class: 'act-ct-time num', title: ev.at ? instant(ev.at) : '' }, stamp),
              h('div', { class: 'act-ct-node' },
                h('span', { class: 'act-ct-title' }, ev.label),
                ev.note ? h('span', { class: 'act-ct-note' }, ev.note) : null));
          }))));

      // 2. Truncation Notice Bar
      if (result.coverage?.truncatedEvidence || result.coverage?.promptClipped) {
        nodes.push(h('div', { class: 'act-notice-bar', role: 'status' },
          h('span', { 'aria-hidden': 'true' }, '⚠'),
          h('span', {}, t("部分证据已截断。下方仅展示实例留存的决策前片段与偏好块，不含完整系统提示词。"))));
      }

      // 3. Active Worker Tasks before decision
      const prompts = (result.router?.observed ?? []).filter((r) => ['agent.turn_started', 'agent.steered'].includes(r.kind));
      const taskHints = prompts.flatMap((record) => (record.input?.text || '').split(/\r?\n/).flatMap((line) => {
        const match = /^\[daemon tasks\] near this input: (.+)$/.exec(line);
        return match ? [{ text: match[1], at: record.at }] : [];
      }));
      const taskLookups = (result.router?.observed ?? []).filter((r) => r.tool === 'task_list' && r.output?.text);
      const totalWorkerItems = taskHints.length + taskLookups.length;

      nodes.push(h('section', { class: 'act-ev-card' },
        h('div', { class: 'act-ev-card-head' },
          h('h3', {}, t("决策前活跃的 Worker 任务")),
          h('span', { class: 'chip num' }, t("{0} 项", totalWorkerItems))),
        totalWorkerItems > 0 ? h('div', { class: 'act-worker-hints' },
          ...taskHints.map((item) => h('div', { class: 'act-worker-hint-item' },
            h('div', { class: 'act-worker-hint-text' }, item.text),
            h('span', { class: 'muted num', style: 'font-size:var(--type-meta); flex:none;' }, clockTime(item.at)))),
          ...taskLookups.map((item) => h('details', { class: 'act-prompt-block' },
            h('summary', {}, h('span', {}, `${item.tool} · ${t("活动 #")}${item.id}`), h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
            h('div', { class: 'act-prompt-content' }, renderHighlightedJson(h, item.output.text)))))
          : h('p', { class: 'act-ev-note' }, t("决策时没有其他进行中的关联 Worker 任务。"))));

      // 4. Structured Preferences, Memory & Prompt Fragments fed to AI
      const observed = result.router?.observed ?? [];
      const memoryRows = result.router?.memory ?? [];
      nodes.push(h('section', { class: 'act-ev-card' },
        h('div', { class: 'act-ev-card-head' },
          h('h3', {}, t("喂给 AI 的偏好、记忆与输入片段")),
          h('button', { type: 'button', class: 'act-inline-link', onclick: () => {
            try {
              downloadRouterInput(result, sourceId);
              showConsoleToast(t("已导出消息 #{0} 的输入 JSON", result.anchor.seq));
            } catch (err) {
              showConsoleToast(errorText(err), 'bad');
            }
          } }, t("导出输入 JSON"))),
        h('p', { class: 'act-ev-note' }, t("用来排查“AI 当时有没有漏看偏好、记忆或上下文”，按来源结构化拆块展示。")),
        observed.length ? observed.map((record) => {
          const isPrompt = ['agent.turn_started', 'agent.steered'].includes(record.kind);
          const sections = isPrompt && record.input?.text ? inputSections(record.input.text) : null;
          return h('div', { class: 'act-fragment-item' },
            h('div', { class: 'act-fragment-head' },
              h('span', { class: 'chip info' }, PROMPT_KIND_LABELS[record.kind] || record.kind),
              h('span', { class: 'act-mono-id num' }, `${t("活动 #")}${record.id}`),
              h('span', { class: 'chip num' }, instant(record.at)),
              record.tool ? h('span', { class: 'chip tool' }, record.tool) : null,
              record.memoryMarkers?.preferences ? h('span', { class: 'chip' }, t("含偏好块")) : null,
              record.memoryMarkers?.recall ? h('span', { class: 'chip' }, t("含自动召回")) : null,
              (record.input?.clipped || record.output?.clipped) ? h('span', { class: 'chip warn' }, t("有截断")) : null),
            h('div', { class: 'act-fragment-body' },
              sections ? [
                ...sections.map((sec, idx) => lazyDetails(h, {
                  class: 'act-prompt-block', 'data-kind': sec.kind, open: idx === 0 && !isMemorySection(sec),
                }, h('summary', {},
                  h('span', {}, SECTION_LABELS[sec.kind] || sec.kind),
                  h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                () => {
                  const body = visibleBody(sec);
                  return h('div', { class: 'act-prompt-content' },
                    body ? readableText(h, body) : h('pre', {}, sec.metadata || ''));
                })),
                lazyDetails(h, { class: 'act-prompt-block' },
                  h('summary', {}, h('span', {}, t("原始输入")), h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                  () => h('div', { class: 'act-prompt-content' }, h('pre', {}, record.input.text))),
              ] : [
                record.summary?.text ? h('p', { class: 'act-ev-note' }, record.summary.text) : null,
                record.input?.text ? lazyDetails(h, { class: 'act-prompt-block' },
                  h('summary', {}, h('span', {}, t("记录的输入")), h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                  () => h('div', { class: 'act-prompt-content' }, renderHighlightedJson(h, record.input.text))) : null,
                record.output?.text ? h('details', { class: 'act-prompt-block', open: true },
                  h('summary', {}, h('span', {}, t("记录的工具返回")), h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                  h('div', { class: 'act-prompt-content' }, renderHighlightedJson(h, record.output.text))) : null,
              ]));
        }) : h('p', { class: 'act-ev-note', style: 'margin-top:8px;' }, t("未找到决策前的 Router 输入片段。")),
        memoryRows.length ? h('details', { class: 'act-prompt-block', style: 'margin-top:10px;' },
          h('summary', {}, h('span', {}, `${t("关联记忆记录")} (${memoryRows.length})`), h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
          h('div', { class: 'act-prompt-content' },
            memoryRows.map((m) => h('div', { style: 'margin-bottom:8px;' },
              h('div', { class: 'muted num', style: 'font-size:var(--type-meta);' }, `${t("活动 #")}${m.id} · ${instant(m.at)}`),
              m.summary?.text ? h('p', { style: 'margin:4px 0 0;' }, m.summary.text) : null)))) : null));

      // 5. Optional collapsible Worker round details (keeps task_inputs, reports, and workerExcerpt parity)
      if (result.targets?.length || result.workerExcerpt) {
        nodes.push(h('details', { class: 'act-ev-card act-ev-collapsible' },
          h('summary', {},
            h('span', {}, t("关联 Worker 轮次详情")),
            h('span', { class: 'chip num' }, t("{0} 项", result.targets?.length ?? 0))),
          h('div', { class: 'act-worker-rounds-body' },
            ...(result.targets ?? []).map((target) => h('div', { class: 'act-fragment-item' },
              h('div', { class: 'act-fragment-head' },
                h('span', { class: 'chip info num' }, `${target.id} · R${target.round}`),
                h('strong', { style: 'font-size:var(--type-meta);' }, target.title),
                target.outcome ? h('span', { class: 'chip' }, ROUND_END_LABELS[target.outcome] || target.outcome) : null),
              h('div', { class: 'act-fragment-body' },
                target.routingNote?.text ? h('p', { class: 'act-ev-note' }, t("{0}：{1}", t("路由备注"), target.routingNote.text)) : null,
                target.inputs?.length ? h('details', { class: 'act-prompt-block' },
                  h('summary', {},
                    h('span', {}, `${t("该轮的任务输入记录")} (${target.inputs.length})`),
                    h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                  h('div', { class: 'act-prompt-content' },
                    target.inputs.map((inp) => h('div', { style: 'margin-bottom:8px;' },
                      h('div', { class: 'muted num', style: 'font-size:var(--type-meta);' },
                        [`task_inputs #${inp.id}`, INPUT_ROLES[inp.role] || inp.role,
                          inp.seq != null ? `#${inp.seq}` : null,
                          inp.handedBackAt ? t("已退回") : inp.deliveredAt ? t("已确认") : inp.seenAt ? t("已读取") : null]
                          .filter(Boolean).join(' · ')),
                      inp.content?.text ? h('pre', { style: 'margin-top:4px;' }, inp.content.text) : null)))) : null,
                target.reports?.length ? target.reports.map((rep) => h('details', { class: 'act-prompt-block' },
                  h('summary', {},
                    h('span', {}, `${REPORT_STATES[rep.state] || rep.state} · ${clockTime(rep.at)}`),
                    h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
                  h('div', { class: 'act-prompt-content' },
                    rep.summary?.text ? h('p', {}, rep.summary.text) : null,
                    rep.draft?.text ? h('pre', {}, rep.draft.text) : null,
                    rep.question?.text ? h('p', {}, rep.question.text) : null))) : h('p', { class: 'act-ev-note' }, t("没有观测到该轮报告。"))))),
            result.workerExcerpt ? h('details', { class: 'act-prompt-block' },
              h('summary', {},
                h('span', {}, t("原生 Worker 会话片段")),
                h('span', { class: 'act-expand-hint' }, t("展开 / 收起"))),
              h('div', { class: 'act-prompt-content' },
                (result.workerExcerpt.entries ?? []).map((entry) => h('div', { style: 'margin-bottom:8px;' },
                  h('span', { class: 'chip', style: 'margin-bottom:4px;' }, entry.role),
                  entry.content?.text ? h('pre', {}, entry.content.text) : null)))) : null)));
      }

      return nodes;
    }

    function renderTraceTab() {
      if (traceLoading && !traceData) {
        return [h('div', { class: 'skeleton' })];
      }
      if (traceError) {
        return [h('section', { class: 'act-ev-card' },
          h('div', { class: 'act-ev-card-head' }, h('h3', {}, t("无法加载执行轨迹"))),
          h('p', { class: 'act-ev-note' }, errorText(traceError)),
          h('button', { type: 'button', class: 'btn small', style: 'margin-top:10px', onclick: () => { traceError = null; void ensureTrace(); } }, t("重试")))];
      }
      if (!traceData) return [h('div', { class: 'empty' }, t("暂无执行轨迹。"))];

      const sorted = [...(traceData.activities ?? [])].sort((a, b) => a.id - b.id);
      const items = buildTrace(sorted);
      const seq = currentRound.seq;
      const turn = items.find((item) => item.type === 'turn' && (
        item.messages.some((row) => row.inboundSeq === seq) ||
        [item.start, item.end, ...item.steps.filter((s) => s.type === 'input').map((s) => s.row)]
          .some((row) => row && (row.inboundSeq === seq || (Array.isArray(row.detail?.inboundSeqs) && row.detail.inboundSeqs.includes(seq))))
      )) ?? items.find((item) => item.type === 'turn');

      if (!turn) {
        return [h('section', { class: 'act-ev-card' },
          h('div', { class: 'act-ev-card-head' }, h('h3', {}, t("暂无对应 Router 回合"))),
          h('p', { class: 'act-ev-note' }, traceData.focus?.truncated
            ? t("当前轨迹片段中没有找到关联回合。")
            : traceData.focus?.missing ? t("没有找到这条消息的处理记录。") : t("这条消息还没有进入 Router 的回合。")),
          h('div', { style: 'margin-top:10px;' },
            h('a', { class: 'act-inline-link', href: `#/activity/${seq}`, onclick: closeRawDrawer }, t("在实时事件中打开 ›"))))];
      }

      const meta = turn.meta || {};
      const toolsCount = turn.steps.filter((s) => s.type === 'tool').length;
      const turnDuration = duration(meta.durationMs ?? (turn.endAt && turn.at ? turn.endAt - turn.at : currentRound.durationMs));
      const tokenText = [
        meta.inputTokens != null ? tokens(meta.inputTokens) : null,
        meta.outputTokens != null ? tokens(meta.outputTokens) : null,
      ].filter(Boolean).join(' / ') || '—';
      const statusText = !turn.end ? (turn.start ? t("尚未结束") : t("记录不全"))
        : turn.end.status === 'failed' ? t("失败") : t("已完成");
      const statusTone = !turn.end ? 'warn' : turn.end.status === 'failed' ? 'bad' : 'ok';
      const costText = Number.isFinite(meta.costUsd) ? `$${meta.costUsd.toFixed(4)}` : '';
      const runtimeModelText = [runtimeLabel(meta.runtime || currentRound.runtime), meta.model].filter((v) => v && v !== '—').join(' · ') || '—';

      const kpiGrid = h('div', { class: 'act-trace-kpis' },
        h('div', { class: 'act-trace-kpi' },
          h('div', { class: 'act-trace-kpi-label' }, t("Runtime / 模型")),
          h('div', { class: 'act-trace-kpi-val', title: runtimeModelText }, runtimeModelText)),
        h('div', { class: 'act-trace-kpi' },
          h('div', { class: 'act-trace-kpi-label' }, t("工具调用与耗时")),
          h('div', { class: 'act-trace-kpi-val num' }, [t("{0} 次", toolsCount), turnDuration].filter(Boolean).join(' · '))),
        h('div', { class: 'act-trace-kpi' },
          h('div', { class: 'act-trace-kpi-label' }, t("Token 用量")),
          h('div', { class: 'act-trace-kpi-val num' }, tokenText)),
        h('div', { class: 'act-trace-kpi' },
          h('div', { class: 'act-trace-kpi-label' }, t("预估费用 / 状态")),
          h('div', { class: 'act-trace-kpi-val num' },
            costText ? `${costText} · ` : '',
            h('span', { class: `tone-${statusTone}` }, statusText))));

      const isStartInput = (s) => s.type === 'input' && !s.steered;
      const isOutputStep = (s) => s.type === 'delivery' ||
        (s.type === 'tool' && /^(reply_message|send_message|message_reply|message_send|stay_silent)$/.test(shortTool(s.name)));

      const allSteps = [
        ...turn.messages.map((row) => ({ phase: 'input', type: 'message', row, at: row.at })),
        ...turn.steps.map((step) => ({
          phase: isStartInput(step) ? 'input' : isOutputStep(step) ? 'output' : 'process',
          ...step,
        })),
      ];
      const filteredSteps = allSteps.filter((step) => {
        if (traceFilter === 'tools') return step.type === 'tool' || step.type === 'delivery';
        if (traceFilter === 'thinking') return step.type === 'think';
        return true;
      });

      const filterRow = h('div', { class: 'act-trace-filter-row' },
        h('div', { class: 'pill-tabs', role: 'tablist', 'aria-label': t("筛选步骤") },
          [
            ['all', t("全部步骤"), allSteps.length],
            ['tools', t("工具与投递"), null],
            ['thinking', t("思考过程"), null],
          ].map(([id, label, cnt]) => h('button', {
            type: 'button', role: 'tab', 'aria-selected': String(traceFilter === id),
            class: `pill-tab${traceFilter === id ? ' active' : ''}`,
            onclick: () => { traceFilter = id; renderBody(); },
          }, label, cnt != null ? h('span', { class: 'tab-count num' }, cnt) : null))),
        h('div', { class: 'act-trace-filter-actions' },
          h('button', {
            type: 'button', class: 'btn small ghost',
            onclick: () => {
              const els = bodyEl.querySelectorAll('details.act-trace-step');
              const anyClosed = Array.from(els).some((el) => !el.open);
              els.forEach((el) => { el.open = anyClosed; });
            },
          }, t("全部展开 / 收起"))));

      const renderStep = (step, toolIndex) => {
        const atStr = clockTime(step.row?.at ?? step.at);
        if (step.type === 'message') {
          const rowSeq = step.row?.inboundSeq;
          const matchedRound = rowSeq != null ? rounds.find((r) => r.seq === rowSeq) : null;
          const label = matchedRound?.sender
            || (rowSeq != null ? t("消息 #{0}", rowSeq) : (step.row?.sourceName || t("发言者未知")));
          const preview = step.row?.summary || matchedRound?.text || '';
          return h('div', { class: 'act-trace-step flat' },
            h('div', { class: 'act-trace-step-flat' },
              h('span', { class: 'chip info' }, t("收到")),
              h('b', { style: 'font-size:var(--type-label); flex:none;' }, label),
              h('span', { class: 'act-trace-preview' }, preview),
              h('span', { class: 'act-trace-step-right num' }, atStr)));
        }
        if (step.type === 'input') {
          return lazyDetails(h, { class: 'act-trace-step' },
            h('summary', {},
              h('span', { class: 'chip' }, step.steered ? t("追加输入") : t("模型输入")),
              h('span', { class: 'act-trace-title' }, `${t("活动 #")}${step.row.id}`),
              h('span', { class: 'act-trace-step-right num' }, atStr)),
            () => h('div', { class: 'act-trace-step-body' }, routerInputView(h, inputSections(step.text), step.text)));
        }
        if (step.type === 'think') {
          const firstLine = String(step.text || '').split('\n')[0].slice(0, 72);
          return h('details', { class: 'act-trace-step', open: true },
            h('summary', {},
              h('span', { class: 'chip' }, t("思考")),
              h('span', { class: 'act-trace-title' }, firstLine || t("思考过程")),
              h('span', { class: 'act-trace-step-right num' }, atStr)),
            h('div', { class: 'act-trace-step-body' },
              h('div', { class: 'act-trace-prose' }, step.text)));
        }
        if (step.type === 'note') {
          const firstLine = String(step.text || '').split('\n')[0].slice(0, 72);
          return h('details', { class: 'act-trace-step' },
            h('summary', {},
              h('span', { class: 'chip' }, t("输出")),
              h('span', { class: 'act-trace-title' }, firstLine || t("输出")),
              h('span', { class: 'act-trace-step-right num' }, atStr)),
            h('div', { class: 'act-trace-step-body' },
              h('div', { class: 'act-trace-prose' }, step.text)));
        }
        if (step.type === 'tool') {
          const name = shortTool(step.name, step.input);
          const chipTone = step.running ? 'info' : step.missingResult ? 'warn' : step.failed ? 'bad' : 'ok';
          const chipLabel = step.running ? t("运行中") : step.missingResult ? t("未找到工具返回")
            : step.failed ? (step.exitCode ? `exit ${step.exitCode}` : t("失败")) : t("成功");
          const dur = duration(step.durationMs);
          return h('details', { class: 'act-trace-step', open: toolIndex === 0 || step.failed },
            h('summary', {},
              h('span', { class: 'chip tool' }, name),
              h('span', { class: `chip ${chipTone}` }, chipLabel),
              h('span', { class: 'act-trace-preview' }, t("工具调用参数与返回")),
              h('span', { class: 'act-trace-step-right num' }, [dur, atStr].filter(Boolean).join(' · '))),
            h('div', { class: 'act-trace-step-body' },
              step.input ? [h('div', { class: 'act-io-label' }, t("输入参数")), renderHighlightedJson(h, step.input)] : null,
              step.output ? [h('div', { class: 'act-io-label', style: step.input ? 'margin-top:10px;' : '' }, t("返回结果")), renderHighlightedJson(h, step.output)] : null,
              step.error ? [h('div', { class: 'act-io-label tone-bad', style: 'margin-top:10px;' }, t("错误")), h('pre', { class: 'act-json-block' }, String(step.error))] : null));
        }
        if (step.type === 'delivery') {
          const tone = step.state === 'sent' || step.state === 'silent' ? 'ok' : 'warn';
          return h('details', { class: 'act-trace-step', open: true },
            h('summary', {},
              h('span', { class: `chip ${tone}` }, step.mode || t("外发")),
              h('span', { class: 'act-trace-title' }, step.state === 'sent' ? t("已成功送达") : (deliveryText[step.state] ?? step.state)),
              h('span', { class: 'act-trace-step-right num' }, atStr)),
            h('div', { class: 'act-trace-step-body' },
              h('div', { class: 'act-trace-prose' }, step.text || '—')));
        }
        return h('details', { class: 'act-trace-step' },
          h('summary', {},
            h('span', { class: 'chip' }, step.text || step.row?.title || step.row?.kind || t("事件")),
            h('span', { class: 'act-trace-preview' }, step.row?.summary || ''),
            h('span', { class: 'act-trace-step-right num' }, atStr)),
          h('div', { class: 'act-trace-step-body' }, renderHighlightedJson(h, step.row)));
      };

      const renderPhase = (phaseId, label) => {
        const list = filteredSteps.filter((s) => s.phase === phaseId);
        if (!list.length) return null;
        let toolIdx = 0;
        return h('div', { class: 'act-trace-phase' },
          h('div', { class: 'act-trace-phase-title' }, label),
          ...list.map((s) => renderStep(s, s.type === 'tool' ? toolIdx++ : -1)));
      };

      const metaCard = h('details', { class: 'act-trace-step' },
        h('summary', {},
          h('span', { class: 'chip' }, t("元数据")),
          h('span', { class: 'act-trace-preview' }, t("回合原始元数据（firstId / lastId / epoch）")),
          h('a', {
            class: 'act-inline-link',
            style: 'margin-left:auto;',
            href: `#/activity/${seq}`,
            onclick: (e) => { e.stopPropagation(); closeRawDrawer(); },
          }, t("在实时事件中打开 ›"))),
        h('div', { class: 'act-trace-step-body' },
          renderHighlightedJson(h, {
            firstId: turn.firstId, lastId: turn.lastId, inboundSeq: seq,
            epoch: currentRound.epoch ?? null, status: turn.end?.status ?? null,
            start: turn.start?.detail ?? null, end: turn.end?.detail ?? null,
          })));

      return [
        kpiGrid,
        filterRow,
        renderPhase('input', t("输入")),
        renderPhase('process', t("思考与工具过程")),
        renderPhase('output', t("输出与投递")),
        filteredSteps.length === 0 ? h('div', { class: 'empty' }, t("当前筛选下没有匹配的步骤。")) : null,
        metaCard,
      ].filter(Boolean);
    }

    function renderBody({ preserveScroll = false } = {}) {
      if (!preserveScroll) bodyEl.scrollTop = 0;
      const content = currentTab === 'context' ? renderContextTab()
        : currentTab === 'basis' ? renderBasisTab()
        : renderTraceTab();
      bodyEl.replaceChildren(...content);
    }

    function renderAll() {
      renderHeader();
      renderContextStrip();
      renderTabs();
      renderBody();
    }

    renderAll();
    loadForTab();
  }

  return {
    openActivityDrawer,
    invalidateCache,
    getActiveDrawer: () => activeDrawer,
  };
}
