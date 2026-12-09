// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { language, t } from './i18n.js';
import { storage } from './storage.js';
import { readableText } from './router-input.js';
import { timelineScroll } from './timeline-scroll.js';

const displayTime = (at, options) => new Date(at).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', options);
const groupKey = (scope) => JSON.stringify([scope.connector, scope.chat]);
const topicName = (scope) => scope.threadPreview || scope.thread || t("主会话");

const DECISION_TYPES = {
  worker: () => t("交给 Worker"),
  silent: () => t("不回复"),
  delivered: () => t("已记录外发"),
  covered: () => t("与另一条消息一起处理"),
  held: () => t("监听暂留"),
  missing: () => t("缺少决策"),
  pending: () => t("待处理"),
  unseen: () => t("未进 Router"),
};

function decisionType(message) {
  if (message.workers.length) return 'worker';
  if (message.coveredBy) return 'covered';
  if (message.missingDecision || message.ledger === 'missing') return 'missing';
  if (message.ledger === 'silent' || message.ledger === 'delivered') return message.ledger;
  if (message.listen === 'held' && !message.routerInput) return 'held';
  return message.routerInput ? 'pending' : 'unseen';
}

function decisionPillLabel(message) {
  const kind = decisionType(message);
  if (kind === 'worker') return t("派发 {0}", message.workers.join('、'));
  if (kind === 'delivered') return t("已回复");
  if (kind === 'covered') return t("合并处理");
  return DECISION_TYPES[kind]();
}

function decisionTone(kind) {
  if (kind === 'worker') return 'info';
  if (kind === 'delivered') return 'ok';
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

function oneLineText(text, limit = 56) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

export function routerReviewView({
  h, instance, instanceId, sourceId, errorText, alive, reviewPage, createSelect,
  channelLogo, reviewLookup,
  initialScope, initialChannel = '', initialMessage, onScopeChange, channelLabel,
}) {
  const status = (className = '') => h('div', { class: 'muted review-status ' + className, role: 'status' });
  const select = (label, onChange, options = [], value, placeholder = label) => {
    const control = createSelect({ label, onChange, options, value, placeholder, className: 'select-sm' });
    control.setDisabled(true);
    return control;
  };
  const channel = select(t("选择渠道"), changeChannel);
  const topic = select(t("选择话题"), changeTopic);
  const filter = select(t("筛选已加载的消息"), changeFilter, [
    ['all', t("全部消息")], ['bot', t("只看 Bot")], ['unmarked', t("未标注")], ['worker', t("关联 Worker")],
  ], 'all');

  const workspace = h('section', { class: 'panel conv-workspace', 'aria-label': t("会话") });
  const dirSearch = h('input', {
    type: 'search',
    class: 'conv-dir-search',
    placeholder: t("搜索会话名称…"),
    'aria-label': t("搜索会话名称…"),
    oninput: () => {
      dirQuery = dirSearch.value.trim().toLowerCase();
      renderDirectory();
    },
  });
  const channelWrap = h('div', { class: 'conv-dir-channel', hidden: true }, channel.el);
  const typePills = h('div', { class: 'pill-tabs conv-dir-types', role: 'tablist', 'aria-label': t("会话类型") });
  const dirList = h('div', { class: 'conv-dir-list', role: 'listbox', 'aria-label': t("会话列表") });
  const scopeStatus = status('conv-dir-status');
  const scopeMore = h('button', { type: 'button', class: 'btn small conv-dir-more', hidden: true }, t("加载更多会话"));
  const dirPane = h('aside', { class: 'conv-dir', 'aria-label': t("会话列表") },
    h('div', { class: 'conv-dir-head' }, dirSearch, channelWrap, typePills),
    dirList,
    h('div', { class: 'conv-dir-foot' }, scopeStatus, scopeMore));

  const mainHeadIcon = h('span', { class: 'conv-main-icon' });
  const mainTitle = h('h2', { class: 'conv-main-title' }, t("会话"));
  const mainMeta = h('div', { class: 'conv-main-meta' });
  const topicWrap = h('div', { class: 'conv-main-topic', hidden: true }, topic.el);

  const filterKey = 'superagent-conversations-tools-open';
  const filterPanel = h('div', { id: 'review-flow-filters', class: 'conv-tools-bar', hidden: true });
  const filterToggle = h('button', {
    type: 'button', class: 'btn small review-flow-filter-toggle', 'aria-controls': filterPanel.id,
    'aria-expanded': 'false', onclick: () => setFiltersOpen(filterPanel.hidden),
  }, t("筛选与定位"));

  const feedMoreLabel = t("加载更早消息");
  const feedMore = h('button', { type: 'button', class: 'history-link conv-feed-more', hidden: true }, feedMoreLabel);
  const feedLatest = h('button', { type: 'button', class: 'btn small', hidden: true,
    onclick: () => chooseScope(scope, scope.view) }, t("查看最新消息"));
  const feedCount = status('review-flow-count');
  const feedError = status('review-flow-error');
  const locationStatus = status('review-location-status');
  const feed = h('ol', { class: 'conv-feed timeline-viewport', 'aria-label': t("会话消息流") });
  const feedInner = h('div', { class: 'conv-feed-wrap' },
    h('div', { class: 'conv-feed-top' }, feedMore, feedLatest),
    feed);

  const decision = select(t("定位决策类型"), changeDecision, [
    ['', t("选择决策类型")], ...Object.entries(DECISION_TYPES).map(([value, label]) => [value, label()]),
  ]);
  const previous = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const next = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const locator = h('div', { class: 'review-flow-locator', hidden: true }, decision.el, previous, next);
  const messageFilter = h('div', { class: 'conv-tool-group', hidden: true },
    h('span', { class: 'conv-tool-label' }, t("消息")), filter.el);
  const chatIdChip = h('code', { class: 'conv-chat-id-chip', hidden: true });
  const lookupNode = reviewLookup ? reviewLookup() : null;

  const scrim = h('div', { class: 'conv-review-scrim', hidden: true, onclick: () => hideReview(true) });
  const evidence = h('aside', {
    id: 'router-review-details',
    class: 'conv-review-drawer',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-label': t("审查详情"),
    hidden: true,
  });
  const sideContent = h('div', { class: 'review-side-content', tabindex: '0' });
  const sideTitle = h('h2', { tabindex: '-1' });
  const sideStatus = h('div', { class: 'review-side-status', role: 'status' });
  const drawerPrev = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const drawerNext = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const drawerNav = h('div', { class: 'review-side-nav', hidden: true }, drawerPrev, drawerNext);
  const closeReview = h('button', {
    type: 'button',
    class: 'icon-btn',
    'aria-label': t("关闭审查"),
    title: t("关闭审查"),
    onclick: () => hideReview(true),
  }, '×');
  evidence.append(
    h('header', { class: 'review-side-head' }, sideTitle, h('div', { class: 'review-side-actions' }, drawerNav, closeReview)),
    sideStatus,
    sideContent);

  const empty = (text) => h('li', { class: 'empty' }, text);

  const groups = new Map();
  const channels = new Map();
  const catalogs = new Map();
  let selectedChannel = initialChannel;
  let typeFilter = 'all';
  let dirQuery = '';
  let scopedCatalog = false;
  const entries = new Map();
  const bySeq = new Map();
  const discoveredPeerNames = new Map();
  const marked = new Set();
  const prefix = 'vika-review:' + sourceId + ':' + instanceId + ':';
  let scope, feedCursor;
  let focusMessage;
  let generation = 0;
  let activeKey = null;
  let locatedKey = null;
  let locatorRun = 0;
  let locating = false;
  const scroll = timelineScroll(feed, { loadOlder: () => { if (feedCursor && !locating) void loadMessages(); } });

  function onEscapeKey(event) {
    if (!evidence.isConnected) {
      document.removeEventListener('keydown', onEscapeKey);
      return;
    }
    if (event.key === 'Escape' && !evidence.hidden) {
      event.preventDefault();
      hideReview(true);
    }
  }

  function setFiltersOpen(open, { remember = true } = {}) {
    const position = feed.isConnected ? scroll.capture() : null;
    filterPanel.hidden = !open;
    filterToggle.setAttribute('aria-expanded', String(open));
    workspace.classList.toggle('has-open-filters', open);
    if (remember) storage.setItem(filterKey, String(open));
    if (position) scroll.restore(position);
  }

  function readLabels() {
    marked.clear();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        // A settlement annotation for a Worker task belongs to the retired view.
        const match = /^(\d+):(?:routing:t\d+:\d+|decision:-:-):(.+)$/.exec(key.slice(prefix.length));
        if (!match) continue;
        try {
          const values = JSON.parse(localStorage.getItem(key));
          if (values && Object.values(values).some(Boolean)) marked.add(match[1] + ':' + match[2]);
        } catch {}
      }
    } catch {}
  }
  readLabels();
  const isMarked = (item) => marked.has(item?.seq + ':' + item?.eventId);
  const isBot = (item) => item.source === 'outbox';
  const person = (item) => item?.sender ||
    (item?.senderId ? t("成员 · {0}", '…' + item.senderId.slice(-6)) : t("发言者未知"));
  const entryKey = (item) => item.source + ':' + (item.seq ?? item.id);

  function rowFor(key) {
    return key && Array.from(feed.children).find((row) => row.dataset.timelineKey === key);
  }

  function selectRow(key) {
    const previous = rowFor(activeKey);
    previous?.classList.remove('review-flow-selected');
    previous?.querySelector('.conv-review-trigger')?.setAttribute('aria-expanded', 'false');
    activeKey = key;
    const row = rowFor(activeKey);
    row?.classList.add('review-flow-selected');
    row?.querySelector('.conv-review-trigger')?.setAttribute('aria-expanded', 'true');
  }

  function setLocationStatus(text) {
    locationStatus.textContent = text;
    sideStatus.textContent = text;
  }

  function setLocatedRow(key) {
    const prev = rowFor(locatedKey);
    if (prev && (!focusMessage || prev.dataset.timelineKey !== `connector_events:${focusMessage.seq}`)) {
      prev.classList.remove('review-flow-located');
    }
    locatedKey = key;
    rowFor(locatedKey)?.classList.add('review-flow-located');
  }

  function hideReview(restoreFocus = false) {
    if (evidence.hidden) return;
    document.removeEventListener('keydown', onEscapeKey);
    const trigger = rowFor(activeKey)?.querySelector('.conv-review-trigger');
    selectRow(null);
    setLocationStatus('');
    sideContent.replaceChildren();
    evidence.hidden = true;
    scrim.hidden = true;
    workspace.classList.remove('has-review');
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  function openReview(item, { focusDetails = true } = {}) {
    const key = entryKey(item);
    if (activeKey === key && !evidence.hidden) return;
    const bot = isBot(item);
    const input = bot ? item.inboundSeq : item.seq;
    const body = h('div', { class: 'review-side-body' });
    if (bot) {
      const label = h('span', { class: 'review-reply-label' },
        h('strong', {}, t("Bot 回复")), deliveryStatus(item),
        h('time', { class: 'muted num' }, displayTime(item.at, { hour: '2-digit', minute: '2-digit' })));
      const text = readableText(h, item.content?.text || t("无文本正文"));
      body.append(h('details', { class: 'review-flow-reply', open: input == null },
        h('summary', {}, label), text));
    }
    sideTitle.textContent = input == null ? t("Bot 回复") : t("审查消息 #{0}", input);
    setLocatedRow(key);
    selectRow(key);
    workspace.classList.add('has-review');
    scrim.hidden = false;
    evidence.hidden = false;
    document.addEventListener('keydown', onEscapeKey);
    sideContent.replaceChildren(body);
    sideContent.scrollTop = 0;
    if (focusDetails) sideTitle.focus({ preventScroll: true });
    if (input == null) {
      body.append(h('p', { class: 'muted' }, t("这条回复没有关联到可审查的输入。")));
      return;
    }
    body.append(reviewPage({
      identity: { kind: 'seq', value: input },
      instance,
      sourceId,
      scopeLabel: scope ? displayChatName(scope, groups.get(groupKey(scope)) ?? [scope]) : null,
      topicLabel: scope?.view === 'thread' ? topicName(scope) : null,
      senderLabel: bySeq.has(input) ? person(bySeq.get(input)) : null,
      alive: () => alive() && activeKey === key && body.isConnected,
      onLabelChange: () => {
        readLabels();
        for (const entry of entries.values()) {
          if ((isBot(entry) ? entry.inboundSeq : entry.seq) === input) {
            rowFor(entryKey(entry))?.querySelector('.conv-marked-tag')?.replaceChildren(
              isMarked(bySeq.get(input)) ? t("已标注") : '');
          }
        }
      },
    }));
  }

  function deliveryStatus(item) {
    const uncertain = item.status === 'UNCERTAIN';
    return h('span', { class: 'chip ' + (uncertain ? 'warn' : 'ok') },
      uncertain ? t("发送结果不确定") : t("已送达"));
  }

  function bubble(item) {
    const bot = isBot(item);
    const name = bot ? t("Vika") : person(item);
    const input = bot ? item.inboundSeq : item.seq;
    const linked = bot ? bySeq.get(input) : null;
    const selected = entryKey(item) === activeKey;
    const located = entryKey(item) === locatedKey || (!bot && item.seq === focusMessage?.seq);
    const kind = !bot ? decisionType(item) : null;
    const tone = kind ? decisionTone(kind) : '';
    const clockText = displayTime(item.at, { hour: '2-digit', minute: '2-digit', hour12: false });

    const openHandler = () => {
      if (locating) {
        locatorRun += 1;
        locating = false;
        syncLocator();
      }
      setLocationStatus('');
      openReview(item);
    };

    const meta = bot
      ? h('div', { class: 'conv-msg-meta bot' },
        item.status === 'UNCERTAIN'
          ? h('span', { class: 'conv-delivery-warn' }, '⚠ ' + t("发送结果不确定"))
          : h('span', { class: 'conv-delivery-ok', title: t("已送达") }, '✓'),
        h('time', { class: 'muted num' }, clockText),
        h('strong', {}, name),
        h('span', { class: 'review-flow-avatar', 'aria-hidden': 'true' }, 'V'))
      : h('div', { class: 'conv-msg-meta' },
        h('strong', { title: !item.sender ? item.senderId : null }, name),
        h('time', { class: 'muted num' }, clockText),
        item.threadId && scope?.view !== 'thread' ? h('span', { class: 'chip conv-topic-pill' }, t("话题")) : null);

    const quote = linked
      ? h('div', { class: 'conv-quote' },
        h('span', { class: 'conv-quote-author' }, t("回复 {0}", person(linked))),
        h('span', { class: 'conv-quote-text' }, oneLineText(linked.content?.text || t("无文本正文"), 76)))
      : bot && input != null
        ? h('div', { class: 'conv-quote' }, h('span', { class: 'conv-quote-author' }, t("回复一条更早的消息")))
        : null;

    const bubbleNode = h('article', { class: 'conv-bubble' + (bot ? ' bot' : '') },
      quote,
      readableText(h, item.content?.text || t("无文本正文")),
      item.content?.clipped && h('p', { class: 'muted conv-clipped-note' }, t("显示内容已截断")));

    const foot = bot
      ? h('div', { class: 'conv-msg-foot bot' },
        h('button', {
          type: 'button',
          class: 'conv-review-trigger conv-review-link',
          'aria-expanded': String(selected),
          'aria-controls': 'router-review-details',
          'aria-label': input != null ? t("审查消息 #{0}", input) : t("查看 Bot 回复"),
          onclick: openHandler,
        }, input == null ? t("查看 Bot 回复") : t("查看决策与审查 ›")))
      : h('div', { class: 'conv-msg-foot' },
        h('button', {
          type: 'button',
          class: 'conv-review-trigger conv-decision-pill ' + tone,
          'data-decision': kind,
          'aria-expanded': String(selected),
          'aria-controls': 'router-review-details',
          'aria-label': t("审查消息 #{0}", input),
          onclick: openHandler,
        },
        h('span', { class: 'dot ' + tone }),
        h('span', {}, decisionPillLabel(item)),
        h('span', { class: 'conv-pill-chevron', 'aria-hidden': 'true' }, '›')),
        h('span', { class: 'conv-marked-tag muted' }, isMarked(item) ? t("已标注") : ''));

    return h('li', {
      class: 'review-flow-item' + (bot ? ' review-flow-item-bot' : '') +
        (selected ? ' review-flow-selected' : '') + (located ? ' review-flow-located' : ''),
      'data-timeline-key': entryKey(item),
    }, meta, bubbleNode, foot);
  }

  function renderMessages() {
    const rows = [...entries.values()].filter((item) => {
      if (filter.value === 'bot') return isBot(item);
      if (filter.value === 'worker') return (isBot(item) ? bySeq.get(item.inboundSeq) : item)?.workers.length > 0;
      if (filter.value === 'unmarked') return isBot(item) || !isMarked(item);
      return true;
    });
    let previousDay;
    feed.replaceChildren(...rows.flatMap((item) => {
      const day = displayTime(item.at, { year: 'numeric', month: 'short', day: 'numeric' });
      const divider = day !== previousDay ? h('li', { class: 'review-flow-day' }, h('span', {}, day)) : null;
      previousDay = day;
      return divider ? [divider, bubble(item)] : [bubble(item)];
    }));
    if (!rows.length) feed.append(empty(entries.size ? t("已加载消息中没有匹配项。") : t("暂无消息")));
  }

  function syncLocator() {
    decision.setDisabled(!entries.size || feedMore.disabled);
    drawerNav.hidden = !decision.value;
    previous.disabled = next.disabled = drawerPrev.disabled = drawerNext.disabled = !decision.value || locating || feedMore.disabled;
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
      return candidates.find((item) => !isBot(item) && decisionType(item) === type);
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
      if (filter.value !== 'all') {
        filter.setValue('all');
        updateMainHeader();
        renderMessages();
      }
      const resultKey = entryKey(result);
      setLocatedRow(resultKey);
      openReview(result, { focusDetails: false });
      const row = rowFor(resultKey);
      if (row) feed.scrollTop += row.getBoundingClientRect().top - feed.getBoundingClientRect().top - 16;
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
    feedMore.disabled = true;
    feedMore.textContent = t("加载中…");
    feedError.textContent = '';
    syncLocator();
    feed.setAttribute('aria-busy', 'true');
    if (!entries.size) feedCount.textContent = t("正在读取消息…");
    try {
      const query = { connector: scope.connector, chat: scope.chat, scope: scope.view, thread: scope.thread };
      let page = await instance.reviewFlow({ ...query, cursor });
      if (!alive() || token !== generation) return;
      if (target && page.next && !page.entries.some((item) => !isBot(item) && item.seq === target.seq)) {
        // The cursor is exclusive. Start just after this incoming message.
        page = await instance.reviewFlow({ ...query, cursor: `${target.at}:0:${target.seq + 1}` });
        if (!alive() || token !== generation) return;
        feedLatest.hidden = false;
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
      feedCursor = page.next;
      feedMore.hidden = feedCursor == null;
      feedMore.textContent = feedMoreLabel;
      renderMessages();
      if (target && bySeq.has(target.seq)) {
        scroll.restore({ key: entryKey(bySeq.get(target.seq)), offset: 12 });
        setLocationStatus(t("已定位到消息 #{0}", target.seq));
      } else if (cursor != null) scroll.restore(position, { prepend: true });
      else scroll.latest();
      if (target && !bySeq.has(target.seq)) setLocationStatus(t("会话中未找到消息 #{0}", target.seq));
      feedCount.textContent = t("已加载 ") + entries.size + t(" 条");
      updateMainHeader();
      renderDirectory();
      return true;
    } catch (err) {
      if (alive() && token === generation) {
        if (!entries.size) feedCount.textContent = '';
        feedError.textContent = errorText(err);
        feedMore.hidden = false;
        feedMore.textContent = t("重试读取消息");
      }
    } finally {
      if (token === generation) {
        feedMore.disabled = false;
        feed.removeAttribute('aria-busy');
        syncLocator();
      }
    }
  }

  const visibleChannelGroups = () => [...groups]
    .filter(([, items]) => !selectedChannel || items[0].connector === selectedChannel)
    .sort((a, b) => {
      const aTime = Math.max(...a[1].map((s) => s.lastAt ?? 0));
      const bTime = Math.max(...b[1].map((s) => s.lastAt ?? 0));
      if (bTime !== aTime) return bTime - aTime;
      return Math.max(...b[1].map((s) => s.seq ?? 0)) - Math.max(...a[1].map((s) => s.seq ?? 0));
    });

  const catalogKey = () => scopedCatalog ? selectedChannel : '';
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

  function updateMainHeader() {
    if (!scope) {
      mainHeadIcon.replaceChildren();
      mainTitle.textContent = t("会话");
      mainMeta.textContent = '';
      topicWrap.hidden = true;
      chatIdChip.title = '';
      chatIdChip.hidden = true;
      return;
    }
    const scopes = groups.get(groupKey(scope)) ?? [scope];
    const rep = scopes.find((item) => item.name) ?? scopes[0] ?? scope;
    const source = rep.source ?? channels.get(scope.connector) ?? scope.connector;
    const chName = channelLabel(source, scope.connector);
    const name = displayChatName(rep, scopes);
    mainHeadIcon.replaceChildren(channelLogo ? channelLogo(source, 'sm') : null);
    mainTitle.textContent = name;
    const metaParts = [
      chName,
      chatTypeLabel(rep),
      scope.view === 'thread' ? topicName(scope) : null,
      entries.size ? t("已加载 {0} 条", entries.size) : null,
      filter.value !== 'all' ? filter.label : null,
    ].filter(Boolean);
    mainMeta.textContent = metaParts.join(' · ');
    chatIdChip.textContent = scope.chat;
    chatIdChip.title = scope.chat;
    chatIdChip.hidden = false;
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
    typePills.replaceChildren(...pills.map(([id, label, n]) => h('button', {
      type: 'button',
      role: 'tab',
      class: `pill-tab ${typeFilter === id ? 'active' : ''}`,
      'aria-selected': String(typeFilter === id),
      onclick: () => { typeFilter = id; renderDirectory(); },
    }, label, h('span', { class: 'tab-count num' }, n))));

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
      channelLogo ? channelLogo(source, 'sm') : null,
      h('div', { class: 'conv-dir-body' },
        h('div', { class: 'conv-dir-top' },
          h('strong', { class: 'conv-dir-name' }, title),
          latestAt ? h('time', { class: 'conv-dir-time num' }, formatDirTime(latestAt)) : null),
        h('div', { class: 'conv-dir-preview' }, preview),
        topics.length ? h('div', { class: 'conv-dir-badges' },
          h('span', { class: 'chip conv-dir-topic-badge' }, t("{0} 话题", topics.length))) : null));
    }));
    if (!filtered.length) {
      dirList.append(h('div', { class: 'conv-dir-empty muted' },
        channelGroups.length ? t("没有匹配的会话") : t("暂无会话")));
    }
  }

  function renderScopeOptions() {
    channel.setOptions([['', t("全部渠道")],
      ...[...channels].map(([id, source]) => [id, channelLabel(source, id)])], selectedChannel);
    channel.setDisabled(!channels.size);
    channelWrap.hidden = channels.size <= 1;

    const scopes = scope ? (groups.get(groupKey(scope)) ?? []) : [];
    const threads = scopes.filter((item) => item.thread);
    const topicValue = scope?.view === 'thread' ? 'thread:' + scope.thread : scope?.view ?? 'all';
    topic.setOptions([['all', t("全部话题")], ['main', t("主会话")],
      ...threads.map((item) => ['thread:' + item.thread, topicName(item)])], topicValue);
    topic.setDisabled(!scope);
    topicWrap.hidden = !scope || threads.length === 0;

    renderDirectory();
    updateMainHeader();
  }

  function chooseScope(item, view = 'all', message = null) {
    setLocatedRow(null);
    hideReview();
    locatorRun += 1;
    locating = false;
    decision.setValue('');
    setLocationStatus('');
    scope = item ? { ...item, view, thread: view === 'thread' ? item.thread : null } : null;
    focusMessage = scope ? message : null;
    feedCursor = null;
    generation += 1;
    entries.clear();
    bySeq.clear();
    syncLocator();
    filter.setValue('all');
    renderScopeOptions();
    onScopeChange?.(scope, selectedChannel, focusMessage);
    filter.setDisabled(!scope);
    messageFilter.hidden = !scope;
    locator.hidden = !scope;
    feedCount.textContent = '';
    feedError.textContent = '';
    feedMore.hidden = true;
    feedLatest.hidden = true;
    feedMore.disabled = false;
    feed.removeAttribute('aria-busy');
    if (scope) {
      feed.replaceChildren(empty(t("正在读取所选会话…")));
      void loadMessages();
    }
  }

  function renderCatalogStatus() {
    const catalog = catalogFor(catalogKey());
    scopeStatus.textContent = catalog.reading ? t("正在读取会话…") : catalog.error ? errorText(catalog.error) : '';
    scopeMore.disabled = catalog.reading;
    scopeMore.hidden = catalog.next == null && !catalog.error;
    scopeMore.textContent = catalog.error ? t("重试读取会话") : t("加载更多会话");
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
      if (Array.isArray(page.connectors)) {
        scopedCatalog = true;
        for (const { connector, source } of page.connectors) channels.set(connector, source);
      }
      for (const item of page.scopes) {
        channels.set(item.connector, item.source);
        const key = groupKey(item);
        if (!groups.has(key)) groups.set(key, []);
        const known = groups.get(key);
        const index = known.findIndex(({ thread }) => thread === item.thread);
        if (index < 0) known.push(item);
        else known[index] = item;
      }
      catalog.next = page.nextBefore ?? null;
      if (scope) {
        const known = groups.get(groupKey(scope));
        scope.name = known?.find((item) => item.name)?.name ?? scope.name;
        scope.chatType = known?.find((item) => item.chatType)?.chatType ?? scope.chatType;
        scope.peerName = known?.find((item) => item.peerName)?.peerName ?? scope.peerName;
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
      onScopeChange?.(scope, selectedChannel, focusMessage);
    }
    renderCatalogStatus();
    if (scopedCatalog && selectedChannel && catalogFor(selectedChannel).next === undefined) void loadScopes();
  }

  function changeTopic(value) {
    const currentScopes = groups.get(groupKey(scope));
    if (!currentScopes) return;
    if (value.startsWith('thread:')) chooseScope(currentScopes.find(({ thread }) => thread === value.slice(7)), 'thread');
    else chooseScope(currentScopes[0], value);
  }

  function changeFilter() {
    updateMainHeader();
    readLabels();
    renderMessages();
    scroll.latest();
  }

  function changeDecision(value) {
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

  filterPanel.append(
    h('div', { class: 'conv-tools-row' },
      messageFilter,
      locator,
      lookupNode,
      chatIdChip));

  const mainHead = h('header', { class: 'conv-main-head' },
    h('div', { class: 'conv-main-head-left' },
      mainHeadIcon,
      h('div', { class: 'conv-main-head-text' }, mainTitle, mainMeta)),
    h('div', { class: 'conv-main-head-actions' }, topicWrap, filterToggle));

  const mainPane = h('div', { class: 'conv-main' },
    mainHead,
    filterPanel,
    h('div', { class: 'review-flow-feedback' }, locationStatus, feedError),
    feedInner);

  workspace.append(dirPane, mainPane, scrim, evidence);

  const preferredFilters = storage.getItem(filterKey);
  setFiltersOpen(preferredFilters === 'true', { remember: false });
  updateMainHeader();

  if (initialChannel) channels.set(initialChannel, null);
  if (initialScope) {
    channels.set(initialScope.connector, null);
    groups.set(groupKey(initialScope), [initialScope]);
    chooseScope(initialScope, initialScope.view, initialMessage);
  } else if (selectedChannel) {
    chooseScope(null);
  } else {
    feed.append(empty(t("正在读取会话…")));
  }
  void loadScopes('');
  return workspace;
}
