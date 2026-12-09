// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { language, t } from './i18n.js';
import { readableText } from './router-input.js';
import { timelineScroll } from './timeline-scroll.js';

const displayTime = (at, options) => new Date(at).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', options);
const chatKey = (connector, chat) => JSON.stringify([connector, chat]);
const topicLabelOf = (item) => item.preview || item.thread || t("主会话");

const DECISION_TYPES = {
  worker: () => t("交给 Worker"),
  delivered: () => t("投递结算"),
  silent: () => t("保持静默"),
  covered: () => t("合并结算"),
  held: () => t("监听暂留"),
  missing: () => t("缺少决策"),
  pending: () => t("已进 Router，未见决策"),
  unseen: () => t("未见 Router 处理"),
};

function decisionType(message) {
  if (message.workers?.length) return 'worker';
  if (message.coveredBy) return 'covered';
  if (message.missingDecision || message.ledger === 'missing') return 'missing';
  if (message.ledger === 'silent' || message.ledger === 'delivered') return message.ledger;
  if (message.listen === 'held' && !message.routerInput) return 'held';
  return message.routerInput ? 'pending' : 'unseen';
}

function decisionTone(kind) {
  if (kind === 'worker' || kind === 'pending') return 'info';
  if (kind === 'delivered') return 'ok';
  if (kind === 'missing') return 'warn';
  if (kind === 'held') return 'held';
  return '';
}

function decisionCapsuleLabel(message, formatDuration) {
  const kind = decisionType(message);
  if (kind === 'worker') return t("派发 {0}", message.workers.join('、'));
  if (kind === 'delivered') {
    const dur = message.durationMs ? formatDuration(message.durationMs) : '';
    return dur ? t("已回复 · {0}", dur) : t("已回复");
  }
  return DECISION_TYPES[kind]();
}

export function conversationsView({
  h, instance, instanceId, sourceId, errorText, alive, reviewPage, renderTurnTrace,
  createSelect, channelLabel, channelLogo, formatTime, formatDuration, dayLabel,
  initial, onStateChange, onCountChange, lookupForm,
}) {
  const statusEl = (cls = '') => h('div', { class: `muted conv-status ${cls}`.trim(), role: 'status' });

  // ---- Left pane: Conversation Directory
  let dirConnector = initial?.channel || '';
  let dirType = '';
  let dirQuery = '';
  let dirOffset = 0;
  let dirNextOffset = null;
  let dirLoading = false;
  let dirSeq = 0;
  let dirItems = [];
  let dirConnectors = [];
  let dirTypeCounts = { all: 0, group: 0, p2p: 0, doc_comment: 0 };
  let searchTimer = null;

  const dirSearch = h('input', {
    type: 'search',
    class: 'conv-dir-search',
    placeholder: t("搜索会话名称或内容…"),
    'aria-label': t("搜索会话名称或内容…"),
    oninput: () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        dirQuery = dirSearch.value.trim();
        void loadDirectory({ reset: true });
      }, 180);
    },
  });
  const channelSelect = createSelect({
    label: t("筛选渠道"),
    className: 'select-sm',
    options: [['', t("全部渠道")]],
    value: dirConnector,
    onChange: (value) => {
      dirConnector = value;
      syncUrl();
      void loadDirectory({ reset: true });
    },
  });
  const channelWrap = h('div', { class: 'conv-dir-channel', hidden: true }, channelSelect.el);
  const typePills = h('div', { class: 'conv-type-pills', role: 'tablist', 'aria-label': t("会话类型") });
  const dirList = h('div', { class: 'conv-dir-list', role: 'list', 'aria-label': t("会话列表") });
  const dirStatus = statusEl('conv-dir-status');
  const dirMore = h('button', { type: 'button', class: 'btn small conv-dir-more', hidden: true, onclick: () => void loadDirectory({ reset: false }) }, t("加载更多会话"));

  const sidebar = h('aside', { class: 'conv-sidebar', 'aria-label': t("会话目录") },
    h('div', { class: 'conv-dir-head' },
      h('form', { class: 'conv-dir-search-wrap', onsubmit: (event) => event.preventDefault() }, dirSearch),
      channelWrap,
      typePills),
    dirStatus,
    dirList,
    dirMore);

  // ---- Center pane: IM Bubble Stream
  let currentChat = null; // { connector, source, chat, name, peer, chatType, received, sent, botName }
  let currentScope = 'all'; // 'all' | 'main' | 'thread'
  let currentThread = null;
  let chatThreads = [];
  let feedCursor = null;
  let feedHasNewer = false;
  let feedGen = 0;
  let feedLoading = false;
  let activeKey = null;
  let activeItem = null;
  let inspectorTab = 'review'; // 'review' | 'trace'
  let reviewToolsOpen = false;
  let pendingHighlightSeq = null;
  let pendingFocusInput = null;
  let pendingInspectorIdentity = null;
  let locatorRun = 0;
  let locating = false;

  const entries = new Map();
  const bySeq = new Map();
  const marked = new Set();
  const traceCache = new Map();
  const labelPrefix = `vika-review:${sourceId}:${instanceId}:`;

  function readLabels() {
    marked.clear();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(labelPrefix)) continue;
        const match = /^(\d+):[^:]+:[^:]+:[^:]+:(.+)$/.exec(key.slice(labelPrefix.length));
        if (!match) continue;
        try {
          const values = JSON.parse(localStorage.getItem(key));
          if (values && Object.values(values).some(Boolean)) marked.add(`${match[1]}:${match[2]}`);
        } catch {}
      }
    } catch {}
  }
  readLabels();

  const isMarked = (item) => Boolean(item && marked.has(`${item.seq}:${item.eventId}`));
  const isBot = (item) => item?.source === 'outbox';
  const entryKey = (item) => `${item.source}:${item.seq ?? item.id}`;
  const person = (item) => item?.sender || (item?.senderId ? t("成员 · {0}", `…${String(item.senderId).slice(-6)}`) : t("发言者未知"));

  const CHAT_TYPE_LABELS = { group: () => t("群聊"), p2p: () => t("私聊"), doc_comment: () => t("文档评论") };
  function chatDisplayName(item) {
    if (!item) return t("选择会话");
    if (item.name) return item.name;
    if (item.chatType === 'p2p') return item.peer ? t("与 {0} 的私聊", item.peer) : t("私聊");
    if (item.chatType === 'doc_comment') return t("文档 {0}…", String(item.chat).split(':').pop().slice(0, 10));
    return item.chat || t("未命名群聊");
  }

  const stageHead = h('div', { class: 'conv-stage-head' });
  const topicSelect = createSelect({
    label: t("选择话题"),
    className: 'select-sm',
    options: [['all', t("全部话题")], ['main', t("仅主会话")]],
    value: 'all',
    onChange: (value) => {
      if (!currentChat) return;
      if (value.startsWith('thread:')) {
        currentScope = 'thread';
        currentThread = value.slice(7);
      } else {
        currentScope = value;
        currentThread = null;
      }
      syncUrl();
      void reloadFlow();
    },
  });
  topicSelect.setDisabled(true);

  const msgFilter = createSelect({
    label: t("筛选消息"),
    className: 'select-sm',
    options: [
      ['all', t("全部消息")],
      ['bot', t("只看 Bot")],
      ['worker', t("关联 Worker")],
      ['unmarked', t("未标注")],
    ],
    value: 'all',
    onChange: () => {
      readLabels();
      renderMessages();
      scroll.latest();
    },
  });
  msgFilter.setDisabled(true);

  const decisionSelect = createSelect({
    label: t("定位决策类型"),
    className: 'select-sm',
    options: [['', t("定位决策…")], ...Object.entries(DECISION_TYPES).map(([value, fn]) => [value, fn()])],
    value: '',
    onChange: (value) => {
      if (value) void locate(-1, true);
      else {
        locatorRun += 1;
        locating = false;
        locationStatus.textContent = '';
        syncLocator();
      }
    },
  });
  decisionSelect.setDisabled(true);

  const prevBtn = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const nextBtn = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const feedMoreBtn = h('button', { type: 'button', class: 'btn small conv-load-older-btn', onclick: () => void loadMessages() }, t("加载更早消息"));
  const feedMoreWrap = h('div', { class: 'conv-load-older', hidden: true }, feedMoreBtn);
  const feedCount = h('span', { class: 'muted num conv-feed-count' });
  const stageChatId = h('span', { class: 'version-pill small-id conv-stage-id', hidden: true });
  const locationStatus = statusEl('conv-location-status');
  const feedError = statusEl('conv-feed-error');
  const jumpLatestBar = h('div', { class: 'conv-jump-latest', hidden: true },
    h('span', { class: 'muted' }, t("当前定位到历史消息")),
    h('button', { type: 'button', class: 'btn small', onclick: () => { feedHasNewer = false; void reloadFlow(); } }, t("回到最新 ↓")));

  const feed = h('ol', { class: 'conv-stream timeline-viewport', 'aria-label': t("会话消息流") });
  const scroll = timelineScroll(feed, { loadOlder: () => { if (feedCursor && !locating && !feedLoading) void loadMessages(); } });

  const topicWrap = h('div', { class: 'conv-head-topic', hidden: true }, topicSelect.el);
  const stageBar = h('div', { class: 'conv-stage-bar', hidden: true },
    h('div', { class: 'conv-stage-bar-group' }, msgFilter.el, decisionSelect.el, prevBtn, nextBtn),
    lookupForm ? h('div', { class: 'conv-stage-bar-lookup' }, lookupForm) : null,
    h('div', { class: 'conv-stage-meta' }, stageChatId, feedCount));

  const stage = h('section', { class: 'conv-stage', 'aria-label': t("会话消息流") },
    stageHead,
    stageBar,
    jumpLatestBar,
    h('div', { class: 'conv-stage-feedback' }, locationStatus, feedError),
    feedMoreWrap,
    feed);

  // ---- Right pane: On-demand Dual-Tab Slide-Over Inspector Drawer
  const inspectorTitle = h('h2', { tabindex: '-1' }, t("审查与轨迹"));
  const inspectorSub = h('span', { class: 'muted num conv-inspector-sub' });
  const closeInspectorBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': t("关闭抽屉"), onclick: () => hideInspector(true) }, '✕');
  const tabReviewBtn = h('button', {
    type: 'button', class: 'tab active', role: 'tab', 'aria-selected': 'true',
    onclick: () => switchInspectorTab('review'),
  }, t("决策与审阅"));
  const tabTraceBtn = h('button', {
    type: 'button', class: 'tab', role: 'tab', 'aria-selected': 'false',
    onclick: () => switchInspectorTab('trace'),
  }, t("执行轨迹"));
  const inspectorTabs = h('div', { class: 'tabs conv-inspector-tabs', role: 'tablist' }, tabReviewBtn, tabTraceBtn);
  const reviewSlot = h('div', { class: 'conv-inspector-pane' });
  const traceSlot = h('div', { class: 'conv-inspector-pane', hidden: true });
  const inspectorBody = h('div', { class: 'conv-inspector-body', tabindex: '0' }, reviewSlot, traceSlot);
  const inspectorScrim = h('div', { class: 'conv-scrim', hidden: true, onclick: () => hideInspector(true) });
  const inspector = h('aside', { id: 'conv-inspector', class: 'conv-inspector', 'aria-label': t("决策与执行轨迹"), hidden: true },
    h('header', { class: 'conv-inspector-head' },
      h('div', { class: 'conv-inspector-title-wrap' }, inspectorTitle, inspectorSub),
      closeInspectorBtn),
    inspectorTabs,
    inspectorBody);

  const root = h('div', { class: 'panel conv-workbench' }, sidebar, stage, inspectorScrim, inspector);
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !inspector.hidden) {
      event.stopPropagation();
      hideInspector(true);
    }
  });

  function syncUrl() {
    const params = {};
    if (currentChat) {
      params.connector = currentChat.connector;
      params.chat = currentChat.chat;
      if (currentScope === 'thread' && currentThread) params.thread = currentThread;
      else if (currentScope === 'main') params.scope = 'main';
    }
    if (dirConnector) params.channel = dirConnector;
    if (!inspector.hidden) {
      const seq = activeItem ? (isBot(activeItem) ? activeItem.inboundSeq : activeItem.seq) : pendingInspectorIdentity?.kind === 'seq' ? pendingInspectorIdentity.value : null;
      if (seq != null) params.seq = String(seq);
      else if (pendingInspectorIdentity?.kind === 'task') params.task = pendingInspectorIdentity.value;
      if (inspectorTab === 'trace') params.tab = 'trace';
    }
    onStateChange?.(params);
  }

  function rowFor(key) {
    return key && Array.from(feed.children).find((node) => node.dataset.timelineKey === key);
  }

  function selectRow(key) {
    const prev = rowFor(activeKey);
    prev?.classList.remove('conv-bubble-selected');
    prev?.querySelector('.decision-capsule, .conv-review-btn')?.setAttribute('aria-expanded', 'false');
    activeKey = key;
    const next = rowFor(activeKey);
    next?.classList.add('conv-bubble-selected');
    next?.querySelector('.decision-capsule, .conv-review-btn')?.setAttribute('aria-expanded', 'true');
  }

  function renderStageHead() {
    if (!currentChat) {
      stageHead.replaceChildren(
        h('div', { class: 'conv-stage-head-main' }, h('strong', {}, t("选择一个会话查看完整聊天记录与决策"))));
      return;
    }
    const mobileBack = h('button', {
      type: 'button', class: 'btn small conv-mobile-back',
      onclick: () => root.classList.remove('mobile-stage'),
    }, t("‹ 会话列表"));
    const typeLabel = CHAT_TYPE_LABELS[currentChat.chatType]?.() ?? t("会话");
    const toolsBtn = h('button', {
      type: 'button',
      class: `btn small conv-tools-toggle ${reviewToolsOpen ? 'active-toggle' : ''}`.trim(),
      'aria-expanded': String(reviewToolsOpen),
      onclick: () => {
        reviewToolsOpen = !reviewToolsOpen;
        stageBar.hidden = !reviewToolsOpen;
        root.classList.toggle('review-tools-open', reviewToolsOpen);
        renderStageHead();
      },
    }, t("筛选与定位"));

    const totalMsgs = (currentChat.received ?? 0) + (currentChat.sent ?? 0);
    const subtitleParts = [
      channelLabel(currentChat.source, currentChat.connector),
      typeLabel,
      totalMsgs > 0 ? t("{0} 条消息", totalMsgs) : null,
    ].filter(Boolean);
    stageChatId.textContent = currentChat.chat || '';
    stageChatId.title = currentChat.chat || '';
    stageChatId.hidden = !currentChat.chat;

    stageHead.replaceChildren(
      h('div', { class: 'conv-stage-head-main' },
        mobileBack,
        channelLogo(currentChat.source || currentChat.connector, 'sm'),
        h('div', { class: 'conv-stage-title-wrap' },
          h('strong', { class: 'conv-stage-title', title: `${chatDisplayName(currentChat)}${currentChat.chat ? ` (${currentChat.chat})` : ''}` }, chatDisplayName(currentChat)),
          h('div', { class: 'conv-stage-sub muted num' }, subtitleParts.join(' · ')))),
      h('div', { class: 'conv-stage-head-actions' }, topicWrap, toolsBtn));
  }

  function renderDirectory() {
    // Channel select
    if (dirConnectors.length > 1 || dirConnector) {
      channelWrap.hidden = false;
      channelSelect.setOptions([
        ['', t("全部渠道")],
        ...dirConnectors.map((c) => [c.connector, `${channelLabel(c.source, c.connector)} (${c.count})`]),
      ], dirConnector);
    } else {
      channelWrap.hidden = true;
    }

    // Type pills
    const pillSpecs = [
      ['', t("全部"), dirTypeCounts.all],
      ...(dirTypeCounts.group ? [['group', t("群聊"), dirTypeCounts.group]] : []),
      ...(dirTypeCounts.p2p ? [['p2p', t("私聊"), dirTypeCounts.p2p]] : []),
      ...(dirTypeCounts.doc_comment ? [['doc_comment', t("文档"), dirTypeCounts.doc_comment]] : []),
    ];
    typePills.replaceChildren(...pillSpecs.map(([value, label, n]) => h('button', {
      type: 'button',
      class: `conv-type-pill ${dirType === value ? 'active' : ''}`.trim(),
      role: 'tab',
      'aria-selected': String(dirType === value),
      onclick: () => {
        if (dirType === value) return;
        dirType = value;
        void loadDirectory({ reset: true });
      },
    }, label, h('span', { class: 'num' }, n))));

    const selectedKey = currentChat ? chatKey(currentChat.connector, currentChat.chat) : null;
    if (!dirItems.length) {
      dirList.replaceChildren(h('div', { class: 'empty' }, dirLoading ? t("正在读取会话…") : dirQuery ? t("没有匹配的会话。") : t("还没有留存的会话记录。")));
    } else {
      dirList.replaceChildren(...dirItems.map((item) => {
        const key = chatKey(item.connector, item.chat);
        const active = key === selectedKey;
        const name = chatDisplayName(item);
        const totalMsgs = (item.received ?? 0) + (item.sent ?? 0);
        return h('button', {
          type: 'button',
          role: 'listitem',
          class: `conv-dir-item ${active ? 'active' : ''}`.trim(),
          'aria-current': active ? 'true' : null,
          onclick: () => {
            root.classList.add('mobile-stage');
            void selectChat(item);
          },
        },
        h('div', { class: 'conv-dir-avatar' }, channelLogo(item.source || item.connector, 'xs')),
        h('div', { class: 'conv-dir-main' },
          h('div', { class: 'conv-dir-top' },
            h('strong', { class: 'conv-dir-name', title: name }, name),
            h('time', { class: 'conv-dir-time num' }, item.lastAt ? formatTime(item.lastAt) : '')),
          h('div', { class: 'conv-dir-preview' },
            item.preview || t("（无文本）")),
          (item.chatType === 'doc_comment' || item.threadCount > 0 || item.missingCount > 0) ? h('div', { class: 'conv-dir-badges' },
            item.chatType === 'doc_comment' ? h('span', { class: 'conv-mini-tag' }, t("文档")) : null,
            item.threadCount > 0 ? h('span', { class: 'conv-mini-tag num' }, t("{0} 话题", item.threadCount)) : null,
            item.missingCount > 0 ? h('span', { class: 'conv-mini-tag warn num' }, t("缺决 {0}", item.missingCount)) : null) : null));
      }));
    }
    dirMore.hidden = dirNextOffset == null;
    dirMore.disabled = dirLoading;
    dirMore.textContent = dirLoading ? t("加载中…") : t("加载更多会话");
  }

  async function loadDirectory({ reset = false } = {}) {
    const token = ++dirSeq;
    if (reset) {
      dirOffset = 0;
      dirNextOffset = null;
    }
    dirLoading = true;
    dirStatus.textContent = '';
    renderDirectory();
    try {
      const page = await instance.conversations({
        connector: dirConnector || undefined,
        type: dirType || undefined,
        q: dirQuery || undefined,
        offset: dirOffset || undefined,
      });
      if (!alive() || token !== dirSeq) return;
      dirConnectors = page.connectors ?? [];
      dirTypeCounts = page.typeCounts ?? { all: 0, group: 0, p2p: 0, doc_comment: 0 };
      dirItems = reset ? (page.conversations ?? []) : [...dirItems, ...(page.conversations ?? [])];
      dirNextOffset = page.nextOffset ?? null;
      dirOffset = dirItems.length;
      onCountChange?.(page.total ?? dirItems.length);
      if (!currentChat && dirItems.length && !pendingInspectorIdentity) {
        void selectChat(dirItems[0]);
      } else {
        renderDirectory();
      }
    } catch (err) {
      if (!alive() || token !== dirSeq) return;
      dirStatus.textContent = errorText(err);
      dirStatus.classList.add('bad');
    } finally {
      if (alive() && token === dirSeq) {
        dirLoading = false;
        renderDirectory();
      }
    }
  }

  function renderTopicOptions() {
    const value = currentScope === 'thread' && currentThread ? `thread:${currentThread}` : currentScope;
    const hasThreads = chatThreads.length > 0 || currentScope !== 'all';
    topicWrap.hidden = !hasThreads;
    const options = [
      ['all', t("全部话题")],
      ['main', t("仅主会话")],
      ...chatThreads.map((item) => [`thread:${item.thread}`, `${topicLabelOf(item)} (${item.count})`]),
    ];
    if (currentScope === 'thread' && currentThread && !chatThreads.some((item) => item.thread === currentThread)) {
      options.push([`thread:${currentThread}`, currentThread]);
    }
    topicSelect.setOptions(options, value);
    topicSelect.setDisabled(!currentChat || !hasThreads);
  }

  function syncLocator() {
    decisionSelect.setDisabled(!entries.size || feedLoading);
    prevBtn.disabled = nextBtn.disabled = !decisionSelect.value || locating || feedLoading;
  }

  function deliveryChip(item) {
    const uncertain = item.status === 'UNCERTAIN';
    return h('span', { class: `chip ${uncertain ? 'warn' : 'ok'}` },
      uncertain ? t("发送结果不确定") : t("已送达"));
  }

  function bubbleNode(item) {
    const bot = isBot(item);
    const key = entryKey(item);
    const selected = key === activeKey;
    const inputSeq = bot ? item.inboundSeq : item.seq;
    const linked = bot && inputSeq != null ? bySeq.get(inputSeq) : null;
    const botLabel = currentChat?.botName || 'Vika';
    const name = bot ? botLabel : person(item);

    if (bot) {
      const linkedExcerpt = linked?.content?.text
        ? String(linked.content.text).replace(/\s+/g, ' ').trim().slice(0, 44)
        : '';
      return h('li', {
        class: `conv-bubble-row bot ${selected ? 'conv-bubble-selected' : ''} ${item.recalled ? 'recalled' : ''}`.trim(),
        'data-timeline-key': key,
      },
      h('div', { class: 'conv-msg bot' },
        h('div', { class: 'conv-msg-meta' },
          item.recalled ? h('span', { class: 'chip' }, t("已撤回")) : null,
          item.status === 'UNCERTAIN' ? h('span', { class: 'chip warn' }, t("发送结果不确定"))
            : h('span', { class: 'conv-sent-mark', title: t("已送达") }, '✓'),
          h('time', { class: 'muted num' }, displayTime(item.at, { hour: '2-digit', minute: '2-digit' })),
          h('strong', {}, name),
          h('span', { class: 'conv-bot-avatar', 'aria-hidden': 'true' }, botLabel.slice(0, 1))),
        h('article', { class: 'conv-bubble bot' },
          linked ? h('button', {
            type: 'button', class: 'conv-reply-ref',
            onclick: () => focusSeqInFeed(inputSeq, { open: true }),
          }, h('span', { class: 'conv-reply-who' }, t("回复 {0}", person(linked))),
          linkedExcerpt ? h('span', { class: 'conv-reply-snippet' }, linkedExcerpt) : null)
            : inputSeq != null ? h('button', {
              type: 'button', class: 'conv-reply-ref',
              onclick: () => openInspectorForItem(item, { tab: 'review', focus: true }),
            }, t("关联消息 #{0}", inputSeq)) : null,
          readableText(h, item.content?.text || t("无文本正文")),
          item.content?.clipped ? h('p', { class: 'muted conv-clipped-note' }, t("显示内容已截断")) : null),
        h('div', { class: 'conv-msg-actions' },
          h('span', { class: 'conv-mark-tag muted' }, isMarked(bySeq.get(inputSeq)) ? t("有标注") : ''),
          h('button', {
            type: 'button',
            class: 'conv-review-btn',
            'aria-expanded': String(selected),
            'aria-controls': 'conv-inspector',
            onclick: () => openInspectorForItem(item, { tab: 'review', focus: true }),
          }, inputSeq != null ? t("查看决策与轨迹 ›") : t("查看回复 ›")))));
    }

    const kind = decisionType(item);
    const tone = decisionTone(kind);
    const isOtherBot = item.senderType === 'app' || item.senderType === 'bot';
    return h('li', {
      class: `conv-bubble-row in ${selected ? 'conv-bubble-selected' : ''}`.trim(),
      'data-timeline-key': key,
      'data-seq': String(item.seq),
    },
    h('div', { class: 'conv-msg in' },
      h('div', { class: 'conv-msg-meta' },
        h('strong', { title: !item.sender ? item.senderId : null }, name),
        isOtherBot ? h('span', { class: 'chip' }, t("机器人")) : null,
        h('time', { class: 'muted num' }, displayTime(item.at, { hour: '2-digit', minute: '2-digit' })),
        h('span', { class: 'faint num conv-seq-tag' }, `#${item.seq}`),
        item.threadId && currentScope === 'all' ? h('button', {
          type: 'button', class: 'chip conv-thread-chip', title: t("只看这个话题"),
          onclick: () => {
            currentScope = 'thread';
            currentThread = item.threadId;
            syncUrl();
            void reloadFlow();
          },
        }, t("话题")) : null),
      h('article', { class: 'conv-bubble in' },
        readableText(h, item.content?.text || t("无文本正文")),
        item.content?.clipped ? h('p', { class: 'muted conv-clipped-note' }, t("显示内容已截断")) : null,
        item.reactions?.length ? h('div', { class: 'conv-reactions' },
          item.reactions.map((emoji) => h('span', { class: 'chip' }, t("{0} 回应 {1}", botLabel, emoji)))) : null),
      h('div', { class: 'conv-msg-actions' },
        h('button', {
          type: 'button',
          class: `decision-capsule ${tone}`.trim(),
          'data-decision': kind,
          'aria-expanded': String(selected),
          'aria-controls': 'conv-inspector',
          'aria-label': t("审查消息 #{0}", item.seq),
          onclick: () => {
            if (locating) {
              locatorRun += 1;
              locating = false;
              syncLocator();
            }
            locationStatus.textContent = '';
            openInspectorForItem(item, { tab: 'review', focus: true });
          },
        },
        h('span', { class: `dot ${tone === 'held' ? '' : tone}`.trim(), 'aria-hidden': 'true' }),
        h('span', {}, decisionCapsuleLabel(item, formatDuration)),
        h('span', { class: 'decision-capsule-caret', 'aria-hidden': 'true' }, '›')),
        h('span', { class: 'conv-mark-tag muted' }, isMarked(item) ? t("有标注") : ''))));
  }

  function renderMessages() {
    const rows = [...entries.values()].filter((item) => {
      if (msgFilter.value === 'bot') return isBot(item);
      if (msgFilter.value === 'worker') return (isBot(item) ? bySeq.get(item.inboundSeq) : item)?.workers?.length > 0;
      if (msgFilter.value === 'unmarked') return isBot(item) || !isMarked(item);
      return true;
    });
    let prevDay = '';
    feed.replaceChildren(...rows.flatMap((item) => {
      const day = dayLabel(item.at);
      const divider = day !== prevDay ? h('li', { class: 'review-flow-day' }, h('span', {}, day)) : null;
      prevDay = day;
      return divider ? [divider, bubbleNode(item)] : [bubbleNode(item)];
    }));
    if (!rows.length) {
      feed.append(h('li', { class: 'empty' }, entries.size ? t("已加载消息中没有匹配项。") : t("暂无消息")));
    }
    jumpLatestBar.hidden = !feedHasNewer;
  }

  function focusSeqInFeed(seq, { open = false, tab = 'review', inputId = null } = {}) {
    const item = bySeq.get(seq);
    if (!item) return false;
    const key = entryKey(item);
    if (open) openInspectorForItem(item, { tab, focus: false, inputId });
    else selectRow(key);
    const row = rowFor(key);
    if (row) {
      const top = row.getBoundingClientRect().top - feed.getBoundingClientRect().top;
      feed.scrollTop += top - Math.max(24, Math.floor(feed.clientHeight * 0.25));
      row.classList.add('conv-bubble-flash');
      setTimeout(() => row.classList.remove('conv-bubble-flash'), 1600);
    }
    return true;
  }

  // ---- Inspector Drawer (Tab 1: Decision & Review | Tab 2: Lazy-loaded Execution Trace)
  let currentTraceSeq = null;
  let currentTraceInput = null;
  let traceLoadedFor = null;
  let traceGen = 0;

  function syncTabButtons() {
    const isReview = inspectorTab === 'review';
    tabReviewBtn.classList.toggle('active', isReview);
    tabReviewBtn.setAttribute('aria-selected', String(isReview));
    tabTraceBtn.classList.toggle('active', !isReview);
    tabTraceBtn.setAttribute('aria-selected', String(!isReview));
    reviewSlot.hidden = !isReview;
    traceSlot.hidden = isReview;
  }

  function switchInspectorTab(tab, { inputId = null } = {}) {
    inspectorTab = tab;
    if (inputId != null) currentTraceInput = inputId;
    syncTabButtons();
    syncUrl();
    if (tab === 'trace') void ensureTraceLoaded();
  }

  async function ensureTraceLoaded() {
    if (currentTraceSeq == null && currentTraceInput == null) {
      traceSlot.replaceChildren(h('div', { class: 'empty' }, t("这条回复没有关联到可查看轨迹的输入消息。")));
      return;
    }
    const cacheKey = `${currentTraceSeq ?? ''}:${currentTraceInput ?? ''}`;
    if (traceLoadedFor === cacheKey) return;
    const token = ++traceGen;
    traceSlot.replaceChildren(h('div', { class: 'conv-trace-loading' }, h('div', { class: 'skeleton' })));
    try {
      let page = traceCache.get(cacheKey);
      if (!page) {
        page = await instance.activity({ seq: currentTraceSeq ?? undefined, input: currentTraceInput ?? undefined });
        traceCache.set(cacheKey, page);
      }
      if (!alive() || token !== traceGen || inspector.hidden) return;
      traceLoadedFor = cacheKey;
      const node = renderTurnTrace(page, { seq: currentTraceSeq, input: currentTraceInput });
      traceSlot.replaceChildren(node);
      if (currentTraceInput != null) {
        const target = traceSlot.querySelector(`[data-input-id="${currentTraceInput}"]`);
        if (target) {
          target.classList.add('trace-step-target');
          target.scrollIntoView({ block: 'nearest' });
        }
      }
    } catch (err) {
      if (!alive() || token !== traceGen) return;
      traceSlot.replaceChildren(
        h('div', { class: 'banner bad' }, errorText(err)),
        h('button', { type: 'button', class: 'btn small', style: 'margin-top:8px', onclick: () => { traceLoadedFor = null; void ensureTraceLoaded(); } }, t("重试")));
    }
  }

  function hideInspector(restoreFocus = false) {
    if (inspector.hidden) return;
    const position = scroll.capture();
    const trigger = rowFor(activeKey)?.querySelector('.decision-capsule, .conv-review-btn');
    selectRow(null);
    activeItem = null;
    pendingInspectorIdentity = null;
    currentTraceSeq = null;
    currentTraceInput = null;
    traceLoadedFor = null;
    reviewSlot.replaceChildren();
    traceSlot.replaceChildren();
    inspector.hidden = true;
    inspectorScrim.hidden = true;
    root.classList.remove('has-inspector');
    renderStageHead();
    scroll.restore(position, { prepend: true });
    syncUrl();
    if (restoreFocus && trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }

  function openInspectorForItem(item, { tab = 'review', focus = true, inputId = null, taskOverride = null } = {}) {
    const key = entryKey(item);
    const bot = isBot(item);
    const inputSeq = bot ? item.inboundSeq : item.seq;
    const sameItem = activeKey === key && !inspector.hidden && !taskOverride;
    if (sameItem) {
      switchInspectorTab(tab, { inputId });
      return;
    }
    const position = scroll.capture();
    activeItem = item;
    pendingInspectorIdentity = null;
    currentTraceSeq = inputSeq ?? null;
    currentTraceInput = inputId ?? null;
    traceLoadedFor = null;
    inspectorTab = tab;

    selectRow(key);
    const sender = !bot ? person(item) : (inputSeq != null && bySeq.has(inputSeq) ? person(bySeq.get(inputSeq)) : null);
    inspectorTitle.textContent = sender ? t("{0} 的消息", sender) : t("Bot 回复");
    inspectorSub.textContent = inputSeq != null ? `#${inputSeq}` : '';
    root.classList.add('has-inspector');
    inspectorScrim.hidden = false;
    inspector.hidden = false;
    renderStageHead();
    syncTabButtons();

    const body = h('div', { class: 'review-side-body' });
    if (bot) {
      const label = h('span', { class: 'review-reply-label' },
        h('strong', {}, currentChat?.botName || t("Bot 回复")),
        deliveryChip(item),
        h('time', { class: 'muted num' }, displayTime(item.at, { hour: '2-digit', minute: '2-digit' })));
      body.append(h('details', { class: 'review-flow-reply', open: inputSeq == null },
        h('summary', {}, label), readableText(h, item.content?.text || t("无文本正文"))));
    }
    reviewSlot.replaceChildren(body);
    traceSlot.replaceChildren();
    inspectorBody.scrollTop = 0;
    scroll.restore(position, { prepend: true });
    syncUrl();

    if (focus) {
      if (matchMedia('(max-width: 1120px)').matches) inspector.scrollIntoView({ block: 'start' });
      inspectorTitle.focus({ preventScroll: true });
    }

    if (inputSeq == null && !taskOverride) {
      body.append(h('p', { class: 'muted' }, t("这条回复没有关联到可审查的输入。")));
    } else {
      const identity = taskOverride ?? { kind: 'seq', value: inputSeq };
      body.append(reviewPage({
        identity,
        instance,
        sourceId,
        scopeLabel: currentChat ? chatDisplayName(currentChat) : null,
        topicLabel: currentScope === 'thread' && currentThread
          ? (chatThreads.find((th) => th.thread === currentThread)?.preview || currentThread) : null,
        senderLabel: bySeq.has(inputSeq) ? person(bySeq.get(inputSeq)) : null,
        alive: () => alive() && activeKey === key && body.isConnected,
        onOpenTrace: () => switchInspectorTab('trace'),
        onLabelChange: () => {
          readLabels();
          for (const entry of entries.values()) {
            if ((isBot(entry) ? entry.inboundSeq : entry.seq) === inputSeq) {
              rowFor(entryKey(entry))?.querySelector('.conv-mark-tag')?.replaceChildren(
                isMarked(bySeq.get(inputSeq)) ? t("有标注") : '');
            }
          }
        },
      }));
    }

    if (tab === 'trace') void ensureTraceLoaded();
  }

  function openInspectorStandalone(identity, { tab = 'review', inputId = null } = {}) {
    activeItem = null;
    selectRow(null);
    pendingInspectorIdentity = identity;
    currentTraceSeq = identity.kind === 'seq' ? Number(identity.value) : null;
    currentTraceInput = inputId ?? null;
    traceLoadedFor = null;
    inspectorTab = tab;

    inspectorTitle.textContent = identity.kind === 'task' ? t("任务 {0}", identity.value) : t("消息 #{0}", identity.value);
    inspectorSub.textContent = identity.kind === 'task' ? '' : `#${identity.value}`;
    root.classList.add('has-inspector');
    inspectorScrim.hidden = false;
    inspector.hidden = false;
    renderStageHead();
    syncTabButtons();

    const body = h('div', { class: 'review-side-body' });
    reviewSlot.replaceChildren(body);
    traceSlot.replaceChildren();
    inspectorBody.scrollTop = 0;

    body.append(reviewPage({
      identity,
      instance,
      sourceId,
      alive: () => alive() && body.isConnected,
      onOpenTrace: (resolvedSeq) => {
        if (resolvedSeq != null) currentTraceSeq = resolvedSeq;
        switchInspectorTab('trace');
      },
      onResolved: (result) => {
        if (result?.anchor?.seq != null) currentTraceSeq = result.anchor.seq;
      },
    }));
    if (tab === 'trace') void ensureTraceLoaded();
  }

  async function locate(direction, newest = false) {
    const type = decisionSelect.value;
    if (!type || !currentChat) return;
    const run = ++locatorRun;
    locating = true;
    syncLocator();
    locationStatus.textContent = t("正在查找同类决策…");
    const selectMatch = () => {
      const all = [...entries.values()];
      const selectedAt = newest ? all.length : all.findIndex((item) => entryKey(item) === activeKey);
      const hasSelection = selectedAt >= 0;
      const candidates = direction < 0
        ? all.slice(0, hasSelection ? selectedAt : all.length).reverse()
        : all.slice(hasSelection ? selectedAt + 1 : 0);
      return candidates.find((item) => !isBot(item) && decisionType(item) === type);
    };
    try {
      let result = selectMatch();
      for (let page = 0; direction < 0 && !result && feedCursor && page < 5; page += 1) {
        const loaded = await loadMessages();
        if (!alive() || run !== locatorRun) return;
        if (!loaded) {
          locationStatus.textContent = t("查找中断，可以重试。");
          return;
        }
        result = selectMatch();
      }
      if (!result) {
        locationStatus.textContent = direction < 0 && feedCursor
          ? t("已查找更早的消息，可以继续向前定位。")
          : t("这个方向没有更多同类决策。");
        return;
      }
      if (msgFilter.value !== 'all') {
        msgFilter.setValue('all');
        renderMessages();
      }
      openInspectorForItem(result, { tab: 'review', focus: false });
      focusSeqInFeed(result.seq, { open: false });
      locationStatus.textContent = t("已定位到消息 #{0}", result.seq);
    } finally {
      if (run === locatorRun) {
        locating = false;
        syncLocator();
      }
    }
  }

  async function loadMessages({ aroundSeq = null } = {}) {
    if (!currentChat || feedLoading) return false;
    const token = feedGen;
    const cursor = aroundSeq != null ? null : feedCursor;
    feedLoading = true;
    feedMoreBtn.disabled = true;
    feedMoreBtn.textContent = t("加载中…");
    feedError.textContent = '';
    syncLocator();
    feed.setAttribute('aria-busy', 'true');
    if (!entries.size) feedCount.textContent = t("正在读取消息…");
    try {
      const page = await instance.reviewFlow({
        connector: currentChat.connector,
        chat: currentChat.chat,
        scope: currentScope,
        thread: currentScope === 'thread' ? currentThread : undefined,
        cursor: cursor ?? undefined,
        aroundSeq: aroundSeq ?? undefined,
      });
      if (!alive() || token !== feedGen) return false;
      if (page.chatInfo) {
        currentChat = { ...currentChat, ...page.chatInfo };
        renderStageHead();
      }
      if (Array.isArray(page.threads)) {
        chatThreads = page.threads;
        renderTopicOptions();
      }
      const position = scroll.capture();
      const older = new Map();
      for (const item of page.entries) {
        older.set(entryKey(item), item);
        if (!isBot(item)) bySeq.set(item.seq, item);
      }
      const existing = [...entries];
      entries.clear();
      for (const [k, v] of [...older, ...existing]) entries.set(k, v);
      feedCursor = page.next ?? null;
      if (aroundSeq != null) feedHasNewer = Boolean(page.hasNewer);
      feedMoreWrap.hidden = feedCursor == null;
      feedMoreBtn.textContent = t("加载更早消息");
      renderMessages();
      feedCount.textContent = t("已加载 {0} 条", entries.size);

      if (pendingHighlightSeq != null) {
        const targetSeq = pendingHighlightSeq;
        const targetInput = pendingFocusInput;
        const targetTask = pendingInspectorIdentity?.kind === 'task' ? pendingInspectorIdentity : null;
        pendingHighlightSeq = null;
        pendingFocusInput = null;
        pendingInspectorIdentity = null;
        const found = bySeq.get(targetSeq);
        if (found) {
          openInspectorForItem(found, { tab: inspectorTab, focus: false, inputId: targetInput, taskOverride: targetTask });
          focusSeqInFeed(targetSeq, { open: false });
        } else {
          openInspectorStandalone(targetTask ?? { kind: 'seq', value: targetSeq }, { tab: inspectorTab, inputId: targetInput });
          scroll.latest();
        }
      } else if (cursor != null) {
        scroll.restore(position, { prepend: true });
      } else {
        scroll.latest();
      }
      return true;
    } catch (err) {
      if (alive() && token === feedGen) {
        if (!entries.size) feedCount.textContent = '';
        feedError.textContent = errorText(err);
        feedMoreWrap.hidden = false;
        feedMoreBtn.textContent = t("重试读取消息");
      }
      return false;
    } finally {
      if (token === feedGen) {
        feedLoading = false;
        feedMoreBtn.disabled = false;
        feed.removeAttribute('aria-busy');
        syncLocator();
      }
    }
  }

  async function reloadFlow({ aroundSeq = null } = {}) {
    if (!aroundSeq) hideInspector(false);
    locatorRun += 1;
    locating = false;
    decisionSelect.setValue('');
    locationStatus.textContent = '';
    feedCursor = null;
    feedHasNewer = false;
    feedGen += 1;
    feedLoading = false;
    entries.clear();
    bySeq.clear();
    msgFilter.setValue('all');
    msgFilter.setDisabled(!currentChat);
    feedCount.textContent = '';
    feedError.textContent = '';
    feedMoreWrap.hidden = true;
    jumpLatestBar.hidden = true;
    renderTopicOptions();
    renderStageHead();
    if (currentChat) {
      feed.replaceChildren(h('li', { class: 'empty' }, t("正在读取消息…")));
      await loadMessages({ aroundSeq });
    }
  }

  async function selectChat(chat, { scope = 'all', thread = null, aroundSeq = null, keepInspector = false } = {}) {
    currentChat = { ...chat };
    currentScope = thread ? 'thread' : scope;
    currentThread = thread || null;
    chatThreads = [];
    if (!keepInspector) hideInspector(false);
    renderDirectory();
    syncUrl();
    await reloadFlow({ aroundSeq });
  }

  async function lookupTarget(kind, value, { round = null, tab = 'review', inputId = null } = {}) {
    locationStatus.textContent = t("正在定位目标…");
    try {
      const identity = kind === 'task' ? { task: value, round: round || undefined } : { seq: Number(value) };
      const result = await instance.reviewCase(identity);
      if (!alive()) return;
      locationStatus.textContent = '';
      inspectorTab = tab;
      if (result.scope?.chatId && (result.scope.connector || result.scope.source)) {
        const connector = result.scope.connector || result.scope.source;
        const chatId = result.scope.chatId;
        const seq = result.anchor?.seq ?? (kind === 'seq' ? Number(value) : null);
        pendingHighlightSeq = seq;
        pendingFocusInput = inputId;
        pendingInspectorIdentity = kind === 'task' ? { kind: 'task', value, round } : null;
        root.classList.add('mobile-stage');
        const existing = dirItems.find((item) => item.connector === connector && item.chat === chatId);
        await selectChat(existing ?? {
          connector,
          source: result.scope.source || connector,
          chat: chatId,
          name: result.scope.name ?? null,
          chatType: null,
        }, { scope: 'all', aroundSeq: seq, keepInspector: true });
      } else {
        openInspectorStandalone(kind === 'task' ? { kind: 'task', value, round } : { kind: 'seq', value: Number(value) }, { tab, inputId });
      }
    } catch (err) {
      if (!alive()) return;
      locationStatus.textContent = errorText(err);
    }
  }

  // ---- Initialization from URL params
  renderStageHead();
  renderDirectory();
  if (initial?.task) {
    void loadDirectory({ reset: true });
    void lookupTarget('task', initial.task, { round: initial.round, tab: initial.tab || 'review', inputId: initial.input });
  } else if (initial?.connector && initial?.chat) {
    if (initial.seq) {
      inspectorTab = initial.tab || 'review';
      pendingHighlightSeq = initial.seq;
      pendingFocusInput = initial.input ?? null;
    }
    root.classList.add('mobile-stage');
    void selectChat({
      connector: initial.connector,
      source: initial.connector,
      chat: initial.chat,
      name: null,
      chatType: null,
    }, {
      scope: initial.scope || 'all',
      thread: initial.thread || null,
      aroundSeq: initial.seq || null,
      keepInspector: Boolean(initial.seq),
    });
    void loadDirectory({ reset: true });
  } else if (initial?.seq) {
    void loadDirectory({ reset: true });
    void lookupTarget('seq', initial.seq, { tab: initial.tab || 'review', inputId: initial.input });
  } else {
    feed.replaceChildren(h('li', { class: 'empty' }, t("正在读取会话…")));
    void loadDirectory({ reset: true });
  }

  return { el: root, lookup: lookupTarget };
}
