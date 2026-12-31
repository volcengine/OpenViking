// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { defaultDays, historyRange, pageRange, rangeFields } from './quality-range.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  expand: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
};

function iconSvg(name, cls = 'act-ico') {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('class', cls);
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = ICONS[name] || '';
  return el;
}

export function parseTaskHistoryHref(href) {
  if (typeof href !== 'string' || !href.startsWith('#/task-history')) return null;
  const [rawPath, rawQuery = ''] = href.slice(2).split('?');
  const segments = rawPath.split('/').filter(Boolean);
  if (segments[0] !== 'task-history') return null;
  const rest = segments.slice(1).map((part) => {
    try { return decodeURIComponent(part); } catch { return ''; }
  }).filter(Boolean);
  const [kind = '', value = '', round = ''] = rest;
  return {
    href,
    path: rest,
    kind,
    value,
    round,
    query: new URLSearchParams(rawQuery),
  };
}

export function taskHistoryTargetBadge(parsed) {
  if (!parsed) return '';
  const { kind, value, round, query } = parsed;
  if (kind === 'task' && value) {
    return round ? t("{0} · 第 {1} 轮", value, round) : value;
  }
  if (kind === 'seq' && value) return `#${value}`;
  const seq = query?.get('seq')?.split(',')[0] || query?.get('message');
  if (seq && /^[1-9]\d{0,15}$/.test(seq)) return `#${seq}`;
  return '';
}

export function shouldInterceptTaskHistoryClick(event, anchor, { currentPage } = {}) {
  if (!event || event.defaultPrevented || !anchor) return false;
  if (typeof event.button === 'number' && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  if (currentPage === 'task-history') return false;
  const href = anchor.getAttribute?.('href') ?? '';
  if (!href.startsWith('#/task-history')) return false;
  if (anchor.dataset?.taskHistoryFullpage === '1') return false;
  if (anchor.target && anchor.target !== '_self') return false;
  if (anchor.hasAttribute?.('download')) return false;
  return true;
}

export function createTaskHistoryDrawer({
  h,
  api,
  getInstanceId,
  getSourceId,
  time,
  errorText,
  reviewSelectionHref,
  renderReviewPage,
  historyView,
  agentName,
  ruleLabels,
  datePicker,
  openRawDrawer,
  closeRawDrawer,
  onStudyListChanged,
}) {
  let drawerGen = 0;
  let activeCleanup = null;
  let studyDirty = false;

  function open(href, triggerEl = null) {
    const parsedInitial = parseTaskHistoryHref(href);
    if (!parsedInitial) return false;

    const myOpenInstance = getInstanceId();
    const myOpenSource = getSourceId();
    const sameContext = () => getInstanceId() === myOpenInstance && getSourceId() === myOpenSource;

    const targetChip = h('span', { class: 'chip num th-drawer-target', hidden: true });
    const modeChip = h('span', { class: 'chip th-drawer-mode', hidden: true }, t("已有记录"));
    const originalLink = h('a', {
      class: 'btn small ghost th-drawer-link',
      href: '#/router-review',
      onclick: () => {
        if (originalLink.getAttribute('href') === location.hash) closeRawDrawer();
      },
    }, t("原会话"));
    const fullPageLink = h('a', {
      class: 'btn small th-drawer-fullpage',
      href: parsedInitial.href,
      'data-task-history-fullpage': '1',
      title: t("在新视图中全屏查看"),
    }, iconSvg('expand', 'th-drawer-ico'), h('span', {}, t("全屏展开")));
    const closeBtn = h('button', {
      type: 'button',
      class: 'icon-btn th-drawer-close',
      'aria-label': t("关闭"),
      onclick: closeRawDrawer,
    }, iconSvg('close', 'act-ico'));

    const head = h('header', { class: 'th-drawer-head' },
      h('div', { class: 'th-drawer-head-left' },
        h('h2', { id: 'drawer-title' }, t("任务历程")),
        targetChip,
        modeChip),
      h('div', { class: 'th-drawer-head-right' },
        originalLink,
        fullPageLink,
        closeBtn));

    const toolbar = h('div', { class: 'th-drawer-bar', hidden: true });
    const body = h('div', { class: 'th-drawer-body' });
    const shell = h('div', { class: 'th-drawer-shell' }, head, toolbar, body);

    studyDirty = false;
    activeCleanup = null;

    openRawDrawer(t("任务历程"), shell, triggerEl, 'wide th-drawer', {
      customHeader: true,
      onClose: () => {
        drawerGen += 1;
        activeCleanup?.();
        activeCleanup = null;
        if (studyDirty) {
          studyDirty = false;
          onStudyListChanged?.();
        }
      },
    });

    const restoreDrawerFocus = (hadFocus) => {
      if (hadFocus && !shell.contains(document.activeElement)) {
        closeBtn.focus({ preventScroll: true });
      }
    };

    function syncTarget(nextHref) {
      const parsed = parseTaskHistoryHref(nextHref);
      if (parsed) fullPageLink.href = parsed.href;
      const badge = taskHistoryTargetBadge(parsed);
      targetChip.textContent = badge;
      targetChip.hidden = !badge;
    }

    let currentQuery = new URLSearchParams(parsedInitial.query);

    async function loadTarget(nextHref) {
      const parsed = parseTaskHistoryHref(nextHref);
      if (!parsed) return;
      const myGen = ++drawerGen;
      const alive = () => myGen === drawerGen && shell.isConnected && sameContext();
      activeCleanup?.();
      activeCleanup = null;

      const hadFocus = shell.contains(document.activeElement) || document.activeElement === document.body;
      currentQuery = new URLSearchParams(parsed.query);
      syncTarget(parsed.href);
      modeChip.hidden = true;
      toolbar.hidden = true;
      toolbar.replaceChildren();
      originalLink.href = '#/router-review';
      body.replaceChildren(h('div', { class: 'th-drawer-loading' }, h('div', { class: 'skeleton' })));
      body.scrollTop = 0;

      const instance = api();
      const client = instance.analysis?.history;
      const { kind, value, round } = parsed;
      const query = new URLSearchParams(parsed.query);
      const identity = kind ? { kind, value, round: round ? Number(round) : undefined }
        : query.has('seq') ? { kind: 'seq', value: query.get('seq') } : null;

      const showError = (message) => {
        modeChip.hidden = true;
        toolbar.hidden = true;
        toolbar.replaceChildren();
        body.replaceChildren(h('div', { class: 'th-drawer-empty' },
          h('div', { class: 'panel qa-run-body', role: 'alert' }, message)));
        restoreDrawerFocus(hadFocus);
      };

      const showRecords = (result) => {
        modeChip.hidden = false;
        toolbar.hidden = true;
        toolbar.replaceChildren();
        if (!identity) {
          body.replaceChildren(h('div', { class: 'th-drawer-empty' },
            h('div', { class: 'panel qa-run-body', role: 'status' },
              h('p', {}, t("此来源仅支持查看决策记录。请从活动轨迹、会话或质量分析中选择具体消息。")))));
          restoreDrawerFocus(hadFocus);
          return;
        }
        const record = renderReviewPage({
          instance,
          identity,
          alive,
          initialResult: result,
          onLoad: ({ scope, anchor }) => {
            if (!alive()) return;
            if (anchor?.seq) {
              targetChip.textContent = `#${anchor.seq}`;
              targetChip.hidden = false;
            }
            if (scope.connector && scope.chatId && anchor.at) {
              originalLink.href = reviewSelectionHref({
                connector: scope.connector,
                chat: scope.chatId,
                thread: scope.threadId,
                view: scope.threadId ? 'thread' : 'all',
              }, '', anchor);
            }
          },
        });
        body.replaceChildren(h('div', { class: 'th-drawer-records' }, record));
        restoreDrawerFocus(hadFocus);
      };

      let result;
      if (client && kind && value) {
        const lookup = kind === 'task' ? { task: value, round: identity.round } : { seq: value };
        try { result = await instance.reviewCase({ ...lookup, phase: 'before' }); }
        catch { /* The evidence reader reports missing or invalid identities. */ }
        if (!alive()) return;
        const origin = result?.anchor;
        if (origin?.seq) {
          query.set('seq', origin.seq);
          if (origin.knownAt) query.set('at', origin.knownAt);
          if (kind === 'task') {
            query.set('worker', value);
            const selected = round || result.selectedTask?.round;
            if (selected) query.set('round', selected);
            query.set('evidence', origin.seq);
          }
          currentQuery = new URLSearchParams(query);
        }
      }

      if (!client || (kind && !result?.anchor)) {
        showRecords(result);
        return;
      }

      let range = pageRange(query);
      if (!range) {
        showError(t("日期范围无效，请检查开始日期和结束日期。"));
        return;
      }

      let initial;
      try {
        initial = await client({ action: 'list', ...rangeFields(range) });
        if (!alive()) return;
        if (query.has('at') && query.has('seq') && !query.has('days') && !query.has('from')) {
          range = historyRange(Number(query.get('at')), initial.window);
          if (range !== defaultDays) initial = await client({ action: 'list', ...rangeFields(range) });
        }
      } catch (err) {
        if (!alive()) return;
        if ([403, 404, 405].includes(err?.status)) {
          showRecords(result);
          return;
        }
        showError(errorText(err));
        return;
      }
      if (!alive()) return;

      const actions = h('div', { class: 'th-page-actions' });
      const view = historyView({
        h,
        initial,
        range,
        time,
        query,
        names: ruleLabels(),
        client,
        isCurrent: alive,
        reviewSelectionHref,
        agentName,
        actions,
        embedded: true,
        onUrlChange: (updatedHref) => {
          if (!alive()) return;
          const nextParsed = parseTaskHistoryHref(updatedHref);
          if (nextParsed) currentQuery = new URLSearchParams(nextParsed.query);
          syncTarget(updatedHref);
        },
        onNavigate: (targetHref) => {
          if (alive()) void loadTarget(targetHref);
        },
        onStudyChanged: () => {
          studyDirty = true;
        },
        onCleanup: (fn) => {
          activeCleanup = fn;
        },
        renderEvidence: (input, options) => renderReviewPage({
          instance,
          identity: { kind: 'seq', value: input },
          ...options,
          initialResult: result?.anchor?.seq === input && (!options.identity || options.identity.value === value) ? result : null,
        }),
        loadSamples: () => instance.quality(range),
        onAnchor: (anchorHref) => {
          if (alive()) originalLink.href = anchorHref;
        },
      });
      actions.append(datePicker(h, range, initial.window, {
        historyPage: true,
        popoverId: 'th-drawer-dates',
        currentQuery: () => currentQuery,
        onSelect: (nextRangeHref) => {
          if (alive()) void loadTarget(nextRangeHref);
        },
      }));
      toolbar.replaceChildren(actions);
      toolbar.hidden = false;
      body.replaceChildren(h('div', { class: 'qa num th-drawer-qa' }, view));
      restoreDrawerFocus(hadFocus);
    }

    body.addEventListener('click', (event) => {
      const anchor = event.target?.closest?.('a[href^="#/task-history"]');
      if (!shouldInterceptTaskHistoryClick(event, anchor, { currentPage: '' })) return;
      event.preventDefault();
      event.stopPropagation();
      void loadTarget(anchor.getAttribute('href'));
    });

    void loadTarget(parsedInitial.href);
    return true;
  }

  return { open };
}
