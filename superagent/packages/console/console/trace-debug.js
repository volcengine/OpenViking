// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { timelineScroll } from './timeline-scroll.js';

// An idle compaction is a session event. A partial page can also start
// with a compaction linked to an input from a turn on the previous page.
export function isTurnActivity({ kind, inboundSeq }, open) {
  if (!open && kind === 'agent.context_compacted') return inboundSeq != null;
  if (!open) return kind.startsWith('agent.') && kind !== 'agent.decision_missing';
  return kind.startsWith('agent.') || kind.startsWith('delivery.') || kind === 'inbox.delivered'
    || (kind.startsWith('task.') && inboundSeq != null);
}

// A receipt has its own outcome. It must never light up the timeline's
// answer indicator, which is reserved for delivery.sent.
export function deliveryState(row) {
  if (row.kind !== 'delivery.receipt') return row.kind.slice('delivery.'.length);
  if (row.status === 'SENT') return 'receipt';
  return row.status === 'FAILED' ? 'failed' : 'uncertain';
}

export function createTraceDebug({ h, clock, duration, locate }) {
  const timeline = h('section', { class: 'panel trace-debug-strip', 'aria-label': t("回合时间带") });
  const sidebar = h('aside', { class: 'panel trace-debug-side', 'aria-label': t("运行状态与系统事件") });
  const systemEvents = h('ol', {});
  const systemScroll = timelineScroll(systemEvents);
  const stamp = (at) => at == null ? '—' : clock(at);
  function renderTimeline(turns, issue) {
    const track = h('div', { class: 'trace-debug-track' });
    let previous = null;
    for (const turn of turns) {
      if (previous && turn.at - (previous.endAt ?? previous.at) > 120_000) {
        const gap = duration(turn.at - (previous.endAt ?? previous.at));
        track.append(h('span', { class: 'trace-debug-gap', title: t("空档 ") + gap }, '···'));
      }
      const sent = turn.steps.some((step) => step.type === 'delivery' && step.state === 'sent');
      const status = issue(turn) ? t("异常") : turn.end ? t("已结束") : turn.start ? t("尚未结束") : t("记录不全");
      track.append(h('button', { class: 'trace-debug-span', type: 'button',
        title: [stamp(turn.at), '#' + turn.firstId, status, turn.meta.runtime, turn.meta.model].filter(Boolean).join(' · '),
        'aria-label': t("跳到回合 #") + turn.firstId + ' ' + status, onclick: () => locate(turn.key) },
        h('i', { class: turn.messages.length ? 'in' : '' }),
        h('i', { class: 'turn ' + (issue(turn) ? 'issue' : turn.end ? 'done' : 'pending') }),
        h('i', { class: sent ? 'out' : '' })));
      previous = turn;
    }
    timeline.replaceChildren(
      h('div', { class: 'trace-debug-strip-title' }, h('strong', {}, t("回合时间带")), h('span', { class: 'muted' }, t("点击跳转"))),
      turns.length ? h('div', { class: 'trace-debug-strip-body' },
        h('div', { class: 'trace-debug-legend', 'aria-hidden': 'true' }, h('span', {}, t("收件")), h('span', {}, t("回合")), h('span', {}, t("送达"))),
        h('div', { class: 'trace-debug-axis' }, track, h('div', { class: 'trace-debug-axis-labels num muted' },
          stamp(turns[0].at), h('span', {}, stamp(turns.at(-1).at))))) : h('div', { class: 'muted' }, t("当前范围还没有 Router 回合。")));
  }
  function renderSide(turns, rows, live, issue) {
    const latest = turns.at(-1)?.meta;
    const counts = [
      [t("轨迹更新"), live ? t("实时") : t("已暂停")],
      [t("运行时"), [latest?.runtime, latest?.model].filter(Boolean).join(' · ') || '—'],
      [t("已加载范围"), stamp(rows[0]?.at) + ' – ' + stamp(rows.at(-1)?.at)],
      [t("输入 / 送达"), rows.filter((row) => row.kind === 'message.received').length + ' / ' +
        rows.filter((row) => row.kind === 'delivery.sent').length],
      [t("标记异常的回合"), turns.filter(issue).length],
    ];
    const events = rows.filter((row) => /^(system|connector)\./.test(row.kind)).slice(-30);
    const previous = systemScroll.capture();
    systemEvents.replaceChildren(...events.map((row) => h('li', { 'data-timeline-key': row.id },
      h('time', { class: 'muted num' }, stamp(row.at)), h('span', { class: 'muted' }, ' #' + row.id),
      h('strong', { class: /warn|error/.test(row.severity) ? 'trace-debug-warn' : '' }, row.title || row.kind),
      row.summary && h('p', {}, row.summary))));
    sidebar.replaceChildren(h('h2', {}, t("运行概览")),
      h('dl', {}, counts.flatMap(([name, value]) => [h('dt', {}, name), h('dd', { class: 'num' }, value)])),
      h('h2', {}, t("系统事件")),
      events.length ? systemEvents : h('p', { class: 'muted' }, t("当前范围没有系统事件。")));
    if (sidebar.isConnected) systemScroll.restore(previous);
    else requestAnimationFrame(() => { if (systemEvents.isConnected) systemScroll.latest(); });
  }
  return { timeline, sidebar, renderTimeline, renderSide };
}
