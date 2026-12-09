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
  pending: () => t("已进 Router，未见决策"),
  unseen: () => t("未见 Router 处理"),
};

function decisionType(message) {
  if (message.workers.length) return 'worker';
  if (message.coveredBy) return 'covered';
  if (message.missingDecision || message.ledger === 'missing') return 'missing';
  if (message.ledger === 'silent' || message.ledger === 'delivered') return message.ledger;
  if (message.listen === 'held' && !message.routerInput) return 'held';
  return message.routerInput ? 'pending' : 'unseen';
}

function messageStatus(message) {
  const kind = decisionType(message);
  return kind === 'worker' ? t("关联 ") + message.workers.join('、') : DECISION_TYPES[kind]();
}

export function routerReviewView({
  h, instance, instanceId, sourceId, errorText, alive, reviewPage, createSelect,
  initialScope, initialChannel = '', initialMessage, onScopeChange, channelLabel,
}) {
  const status = (className = '') => h('div', { class: 'muted review-status ' + className, role: 'status' });
  const select = (label, onChange, options = [], value, placeholder = label) => {
    const control = createSelect({ label, onChange, options, value, placeholder, className: 'select-sm' });
    control.setDisabled(true);
    return control;
  };
  const channel = select(t("选择渠道"), changeChannel);
  const group = select(t("选择会话"), (key) => chooseScope(groups.get(key)?.[0]));
  const topic = select(t("选择话题"), changeTopic);
  const filter = select(t("筛选已加载的消息"), changeFilter, [
    ['all', t("全部消息")], ['bot', t("只看 Bot")], ['unmarked', t("未标注")], ['worker', t("关联 Worker")],
  ], 'all');
  const scopeStatus = status();
  const feedCount = status('review-flow-count');
  const feedError = status('review-flow-error');
  const scopeMore = h('button', { type: 'button', class: 'btn small', hidden: true }, t("加载更多会话和话题"));
  const feedMoreLabel = t("加载更早消息");
  const feedMore = h('button', { type: 'button', class: 'history-link', hidden: true }, feedMoreLabel);
  const feedLatest = h('button', { type: 'button', class: 'btn small', hidden: true,
    onclick: () => chooseScope(scope, scope.view) }, t("查看最新消息"));
  const feed = h('ol', { class: 'review-flow-feed', 'aria-label': t("会话消息流") });
  const empty = (text) => h('li', { class: 'empty' }, text);
  const layout = h('div', { class: 'review-flow-layout' });
  const evidence = h('aside', { id: 'router-review-details', class: 'panel review-side', 'aria-label': t("审查详情"), hidden: true });
  const sideContent = h('div', { class: 'review-side-content', tabindex: '0' });
  const sideTitle = h('h2', { tabindex: '-1' });
  const closeReview = h('button', { type: 'button', class: 'btn small', onclick: () => hideReview(true) }, t("关闭审查"));
  evidence.append(h('header', { class: 'review-side-head' }, sideTitle, closeReview), sideContent);
  const decision = select(t("定位决策类型"), changeDecision, [
    ['', t("选择决策类型")], ...Object.entries(DECISION_TYPES).map(([value, label]) => [value, label()]),
  ]);
  const previous = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(-1) }, t("上一条"));
  const next = h('button', { type: 'button', class: 'btn small', disabled: true, onclick: () => void locate(1) }, t("下一条"));
  const locationStatus = status('review-location-status');
  const filterKey = 'superagent-conversation-history-filters';
  const filterPanel = h('div', { id: 'review-flow-filters', class: 'review-flow-filter-panel', hidden: true });
  const filterToggle = h('button', {
    type: 'button', class: 'btn small review-flow-filter-toggle', 'aria-controls': filterPanel.id,
    'aria-expanded': 'false', onclick: () => setFiltersOpen(filterPanel.hidden),
  }, t("筛选"));
  const scopeSummary = h('span', { class: 'review-flow-scope-summary' });
  const messageFilter = h('div', { class: 'review-flow-field', hidden: true }, t("消息"), filter.el);
  const locator = h('div', { class: 'review-flow-locator', hidden: true }, decision.el, previous, next);
  const groups = new Map();
  const channels = new Map();
  const catalogs = new Map();
  let selectedChannel = initialChannel;
  let scopedCatalog = false;
  const entries = new Map();
  const bySeq = new Map();
  const marked = new Set();
  const prefix = 'vika-review:' + sourceId + ':' + instanceId + ':';
  let scope, feedCursor;
  let focusMessage;
  let generation = 0;
  let activeKey = null;
  let locatorRun = 0;
  let locating = false;
  const scroll = timelineScroll(feed, { loadOlder: () => { if (feedCursor && !locating) void loadMessages(); } });

  function setFiltersOpen(open, { remember = true } = {}) {
    const position = feed.isConnected ? scroll.capture() : null;
    filterPanel.hidden = !open;
    filterToggle.setAttribute('aria-expanded', String(open));
    layout.classList.toggle('has-open-filters', open);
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
    previous?.querySelector('button')?.setAttribute('aria-expanded', 'false');
    activeKey = key;
    const row = rowFor(activeKey);
    row?.classList.add('review-flow-selected');
    row?.querySelector('button')?.setAttribute('aria-expanded', 'true');
  }

  function hideReview(restoreFocus = false) {
    if (evidence.hidden) return;
    const position = scroll.capture();
    const trigger = rowFor(activeKey)?.querySelector('button');
    selectRow(null);
    locationStatus.textContent = '';
    sideContent.replaceChildren();
    evidence.hidden = true;
    layout.classList.remove('has-review');
    scroll.restore(position, { prepend: true });
    if (restoreFocus) {
      trigger?.focus({ preventScroll: true });
      if (matchMedia('(max-width: 1020px)').matches) trigger?.scrollIntoView({ block: 'nearest' });
    }
  }

  function openReview(item, { focusDetails = true } = {}) {
    const key = entryKey(item);
    if (activeKey === key) return;
    const position = scroll.capture();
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
    selectRow(key);
    layout.classList.add('has-review');
    evidence.hidden = false;
    sideContent.replaceChildren(body);
    sideContent.scrollTop = 0;
    scroll.restore(position, { prepend: true });
    if (focusDetails) {
      if (matchMedia('(max-width: 1020px)').matches) evidence.scrollIntoView({ block: 'start' });
      sideTitle.focus({ preventScroll: true });
    }
    if (input == null) {
      body.append(h('p', { class: 'muted' }, t("这条回复没有关联到可审查的输入。")));
      return;
    }
    body.append(reviewPage({
      identity: { kind: 'seq', value: input }, instance, sourceId, scopeLabel: scope.name || scope.chat,
      topicLabel: scope.view === 'thread' ? topicName(scope) : null,
      senderLabel: bySeq.has(input) ? person(bySeq.get(input)) : null,
      alive: () => alive() && activeKey === key && body.isConnected,
      onLabelChange: () => {
        readLabels();
        for (const entry of entries.values()) {
          if ((isBot(entry) ? entry.inboundSeq : entry.seq) === input) {
            rowFor(entryKey(entry))?.querySelector('.review-flow-mark')?.replaceChildren(
              isMarked(bySeq.get(input)) ? t("有标注") : '');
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
    const name = bot ? t("Vika Bot") : person(item);
    const input = bot ? item.inboundSeq : item.seq;
    const linked = bot ? bySeq.get(input) : null;
    const selected = entryKey(item) === activeKey;
    const kind = !bot && decisionType(item);
    const tone = kind === 'worker' ? 'info' : kind === 'missing' ? 'warn' : kind === 'delivered' ? 'ok' : '';
    return h('li', { class: 'review-flow-item' + (bot ? ' review-flow-item-bot' : '') +
      (selected ? ' review-flow-selected' : '') + (!bot && item.seq === focusMessage?.seq ? ' review-flow-located' : ''),
      'data-timeline-key': entryKey(item) },
      h('article', { class: 'review-flow-bubble' },
        h('header', {},
          bot ? h('span', { class: 'review-flow-avatar', 'aria-hidden': 'true' }, 'V') : null,
          h('strong', { title: !bot && !item.sender ? item.senderId : null }, name),
          h('time', { class: 'muted num' }, displayTime(item.at, { hour: '2-digit', minute: '2-digit' })),
          bot ? deliveryStatus(item) : null),
        linked ? h('p', { class: 'review-flow-reference' }, t("回复 {0} · #{1}", person(linked), input))
          : bot && input != null ? h('p', { class: 'review-flow-reference' }, t("关联消息 #{0}", input)) : null,
        readableText(h, item.content?.text || t("无文本正文")),
        item.content?.clipped && h('p', { class: 'muted review-flow-reference' }, t("显示内容已截断")),
        h('footer', {},
          !bot && h('span', { class: 'muted num' }, '#' + item.seq),
          !bot && h('span', { class: 'chip ' + tone, 'data-decision': kind }, messageStatus(item)),
          h('span', { class: 'review-flow-mark muted' }, isMarked(bySeq.get(input)) ? t("有标注") : ''),
          h('button', { class: 'btn small review-flow-action', type: 'button', 'aria-expanded': String(selected),
            'aria-controls': 'router-review-details',
            'aria-label': input != null ? t("审查消息 #{0}", input) : t("查看 Bot 回复"),
            onclick: () => {
              if (locating) {
                locatorRun += 1;
                locating = false;
                syncLocator();
              }
              locationStatus.textContent = '';
              openReview(item);
            } }, input == null ? t("查看 Bot 回复") : t("审查 ›")))));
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
    previous.disabled = next.disabled = !decision.value || locating || feedMore.disabled;
  }

  async function locate(direction, newest = false) {
    const type = decision.value;
    if (!type || !scope) return;
    const run = ++locatorRun;
    locating = true;
    syncLocator();
    locationStatus.textContent = t("正在查找同类决策…");
    const selectMatch = () => {
      const all = [...entries.values()];
      const selectedAt = newest ? all.length : all.findIndex((item) => entryKey(item) === activeKey);
      const hasSelection = selectedAt >= 0;
      const candidates = direction < 0 ? all.slice(0, hasSelection ? selectedAt : all.length).reverse()
        : all.slice(hasSelection ? selectedAt + 1 : 0);
      return candidates.find((item) => !isBot(item) && decisionType(item) === type);
    };
    try {
      let result = selectMatch();
      // Read a few earlier pages per click. A very large conversation should
      // yield control between searches instead of loading its whole history.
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
          ? t("已查找更早的消息，可以继续向前定位。") : t("这个方向没有更多同类决策。");
        return;
      }
      if (filter.value !== 'all') {
        filter.setValue('all');
        updateScopeSummary();
        renderMessages();
      }
      openReview(result, { focusDetails: false });
      const row = rowFor(entryKey(result));
      if (row) feed.scrollTop += row.getBoundingClientRect().top - feed.getBoundingClientRect().top - 12;
      locationStatus.textContent = t("已定位到消息 #{0}", result.seq);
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
        if (!isBot(item)) bySeq.set(item.seq, item);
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
        locationStatus.textContent = t("已定位到消息 #{0}", target.seq);
      } else if (cursor != null) scroll.restore(position, { prepend: true });
      else scroll.latest();
      if (target && !bySeq.has(target.seq)) locationStatus.textContent = t("会话中未找到消息 #{0}", target.seq);
      feedCount.textContent = t("已加载 ") + entries.size + t(" 条");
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

  const visibleGroups = () => [...groups].filter(([, items]) => !selectedChannel || items[0].connector === selectedChannel);
  const catalogKey = () => scopedCatalog ? selectedChannel : '';
  function catalogFor(key) {
    if (!catalogs.has(key)) catalogs.set(key, { next: undefined, reading: false, error: null });
    return catalogs.get(key);
  }

  function scopeName(chat) {
    return chat.name || [
      chat.chatType === 'group' ? t("群聊") : chat.chatType === 'p2p' ? t("私聊") : null, chat.chat,
    ].filter(Boolean).join(' · ');
  }

  function updateScopeSummary() {
    const connector = selectedChannel || scope?.connector;
    const channelName = connector ? channelLabel(channels.get(connector) ?? scope?.source, connector) : t("全部渠道");
    const currentGroup = scope && groups.get(groupKey(scope));
    const chatName = scope ? scopeName(currentGroup?.find((item) => item.name) ?? scope)
      : t("选择会话");
    const topicLabel = scope?.view && scope.view !== 'all' ? topic.label : null;
    const messageKind = scope && filter.value !== 'all' ? filter.label : null;
    const description = [channelName, chatName, topicLabel, messageKind].filter(Boolean).join(' · ');
    scopeSummary.textContent = description;
    scopeSummary.title = description;
  }

  function renderScopeOptions() {
    channel.setOptions([['', t("全部渠道")],
      ...[...channels].map(([id, source]) => [id, channelLabel(source, id)])], selectedChannel);
    channel.setDisabled(!channels.size);
    const choices = visibleGroups().map(([key, scopes]) => {
      const chat = scopes.find((item) => item.name) ?? scopes[0];
      const label = scopeName(chat);
      return [key, !selectedChannel ? channelLabel(chat.source, chat.connector) + ' · ' + label : label];
    });
    group.setOptions(choices, scope ? groupKey(scope) : '');
    group.setDisabled(!choices.length);
    const scopes = groups.get(group.value) ?? [];
    const topicValue = scope?.view === 'thread' ? 'thread:' + scope.thread : scope?.view ?? 'all';
    topic.setOptions([['all', t("全部话题")], ['main', t("主会话")],
      ...scopes.filter((item) => item.thread).map((item) => ['thread:' + item.thread, topicName(item)])], topicValue);
    topic.setDisabled(!scope);
    updateScopeSummary();
  }

  function chooseScope(item, view = 'all', message = null) {
    hideReview();
    locatorRun += 1;
    locating = false;
    decision.setValue('');
    locationStatus.textContent = '';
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
    scopeMore.textContent = catalog.error ? t("重试读取会话") : t("加载更多会话和话题");
    if (catalog.error && filterPanel.hidden) setFiltersOpen(true, { remember: false });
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
        scope.name = known.find((item) => item.name)?.name ?? scope.name;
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
    const first = visibleGroups()[0]?.[1]?.[0];
    if (!scope && first) chooseScope(first);
    else renderScopeOptions();
    if (!scope && !first && !selectedChannel) {
      feed.replaceChildren(empty(t("当前实例还没有留存的 IM 消息。")));
    }
  }

  function changeChannel(value) {
    selectedChannel = value;
    if (!scope || (selectedChannel && scope.connector !== selectedChannel)) {
      chooseScope(visibleGroups()[0]?.[1][0]);
    } else {
      renderScopeOptions();
      onScopeChange?.(scope, selectedChannel, focusMessage);
    }
    renderCatalogStatus();
    if (scopedCatalog && selectedChannel && catalogFor(selectedChannel).next === undefined) void loadScopes();
  }
  function changeTopic(value) {
    if (value.startsWith('thread:')) chooseScope(groups.get(group.value).find(({ thread }) => thread === value.slice(7)), 'thread');
    else chooseScope(groups.get(group.value)[0], value);
  }
  function changeFilter() {
    updateScopeSummary();
    readLabels();
    renderMessages();
    scroll.latest();
  }
  function changeDecision(value) {
    if (value) void locate(-1, true);
    else {
      locatorRun += 1;
      locating = false;
      locationStatus.textContent = '';
      syncLocator();
    }
  }
  feedMore.onclick = loadMessages;
  scopeMore.onclick = () => loadScopes();
  filterPanel.append(
    h('div', { class: 'review-flow-toolbar' },
      h('div', { class: 'review-flow-field' }, t("渠道"), channel.el),
      h('div', { class: 'review-flow-field' }, t("会话"), group.el),
      h('div', { class: 'review-flow-field' }, t("话题"), topic.el), messageFilter, scopeMore),
    scopeStatus);
  layout.append(h('section', { class: 'panel review-flow', 'aria-label': t("会话消息流") },
    h('div', { class: 'review-flow-controls' },
      h('div', { class: 'review-flow-range' }, filterToggle, scopeSummary, feedMore, feedLatest, feedCount), locator, filterPanel),
    h('div', { class: 'review-flow-feedback' }, locationStatus, feedError),
    feed), evidence);
  const preferredFilters = storage.getItem(filterKey);
  setFiltersOpen(preferredFilters === 'true', { remember: false });
  updateScopeSummary();
  if (initialChannel) channels.set(initialChannel, null);
  if (initialScope) {
    // Deep links may refer to a conversation or topic on a later catalog page.
    channels.set(initialScope.connector, null);
    groups.set(groupKey(initialScope), [initialScope]);
    chooseScope(initialScope, initialScope.view, initialMessage);
  } else if (selectedChannel) {
    chooseScope(null);
  } else {
    feed.append(empty(t("正在读取会话…")));
  }
  void loadScopes('');
  return layout;
}
