// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Streamlined Swimlane Timeline with Direct Trigger-Message Derivation Lines:
//   - Pinned Track 0 (Router Spine): surfaces compact message bubbles for user
//     inputs that spawn or reopen Workers, while keeping non-dispatch messages
//     as quiet muted dots.
//   - Vertical Derivation & Return Overlay: draws crisp vertical drop-lines from
//     each triggering message directly into the Worker's R1/R2 start, and subtle
//     return lines back up to the Router reply point.
//   - Worker Swimlanes: one horizontal row per Worker showing true per-round
//     execution bars, dashed inter-round wait gaps, and teal follows connectors.

import { language, localized, t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const GANTT_GEOMETRY = Object.freeze({
  laneHeight: 64,
  routerHeaderHeight: 210,
  routerAxisY: 104,
  inSlotTops: [8, 37, 66],
  outSlotTops: [118, 147, 176],
  bubbleHeight: 24,
  minSpanMs: 60_000,
  padLeftRatio: 0.03,
  padRightRatio: 0.04,
  minBarPct: 0.6,
});

const TICK_STEPS_MS = [
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 3600_000,
  4 * 3600_000,
  6 * 3600_000,
  12 * 3600_000,
  24 * 3600_000,
];

const WORKER_STATUS_META = localized(() => ({
  running: { label: t("进行中"), tone: 'info' },
  waiting: { label: t("等待回复"), tone: 'warn' },
  done: { label: t("已完成"), tone: 'ok' },
  blocked: { label: t("受阻"), tone: 'bad' },
  failed: { label: t("失败"), tone: 'bad' },
  dropped: { label: t("无需处理"), tone: 'muted' },
  stopped: { label: t("已停止"), tone: 'muted' },
}));

function formatCanvasDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h${remMin}m` : `${hr}h`;
}

function formatClock(ms, withDate = false) {
  if (!ms) return '';
  const d = new Date(ms);
  const locale = language === 'zh' ? 'zh-CN' : 'en';
  if (withDate) {
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  }
  return d.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function clipBubble(text, max = 14) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

function estimateChipPx(taskId, bubbleText) {
  const measure = (str) => [...String(str || '')].reduce((sum, ch) => sum + (/[^\x00-\x7f]/.test(ch) ? 10.8 : 6.4), 0);
  const raw = 22 + measure(taskId) + measure(bubbleText);
  return Math.min(158, Math.max(66, Math.round(raw)));
}

function sameLocalDay(aMs, bMs) {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) el.setAttribute(k, String(v));
  }
  return el;
}

function normalizeWorkerRounds(worker, fallbackAt, nowMs) {
  const isLiveWorker = worker.status === 'running';
  const rawSpans = Array.isArray(worker.roundSpans) && worker.roundSpans.length
    ? [...worker.roundSpans].sort((a, b) => (a.round - b.round) || ((a.openedAt ?? 0) - (b.openedAt ?? 0)))
    : null;

  const out = [];
  if (rawSpans) {
    for (let i = 0; i < rawSpans.length; i += 1) {
      const s = rawSpans[i];
      const isLast = i === rawSpans.length - 1;
      const startMs = Number(s.openedAt) || Number(worker.createdAt) || fallbackAt;
      if (!startMs) continue;
      const isRunning = !s.endedAt && isLast && isLiveWorker;
      const rawEnd = s.endedAt
        ? Number(s.endedAt)
        : isRunning
          ? Math.max(startMs, nowMs)
          : (isLast && worker.endedAt ? Number(worker.endedAt) : Math.max(startMs, Number(worker.updatedAt) || startMs));
      const endMs = Math.max(startMs, rawEnd);
      out.push({
        round: Number(s.round) || (i + 1),
        originSeq: s.originSeq ?? null,
        startMs,
        endMs,
        durationMs: Math.max(0, endMs - startMs),
        outcome: s.outcome || (isRunning ? 'running' : worker.status || 'done'),
        isRunning,
      });
    }
  }

  if (!out.length) {
    const startMs = Number(worker.createdAt) || fallbackAt;
    if (!startMs) return [];
    const endMs = Math.max(
      startMs,
      Number(worker.endedAt) || (isLiveWorker ? nowMs : Number(worker.updatedAt) || startMs),
    );
    out.push({
      round: 1,
      originSeq: worker.originSeq ?? null,
      startMs,
      endMs,
      durationMs: Math.max(0, endMs - startMs),
      outcome: isLiveWorker ? 'running' : (worker.status || 'done'),
      isRunning: isLiveWorker,
    });
  }
  return out;
}

function computePeakConcurrency(intervals) {
  if (!intervals.length) return 0;
  const events = [];
  for (const seg of intervals) {
    if (seg.endMs <= seg.startMs) continue;
    events.push({ at: seg.startMs, delta: 1 });
    events.push({ at: seg.endMs, delta: -1 });
  }
  if (!events.length) return intervals.length ? 1 : 0;
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

/**
 * Pure model builder for the Streamlined Swimlane Timeline.
 * Connects triggering Router messages on Track 0 directly down to each Worker's
 * round start (`derivationLinks`) and back up to Router return replies (`returnLinks`).
 */
export function buildGanttModel(model, {
  nowMs = Date.now(),
  rangeMode = 'all',
  zoomLevel = 1,
} = {}) {
  const { trunkNodes = [], workers = [], edges = [] } = model || {};

  const rawMarkers = [];
  const nodeFirstAtByTask = new Map();
  const triggerTextByTask = new Map();

  for (const node of trunkNodes) {
    if (node.kind === 'day') continue;
    if (node.kind === 'silent-fold') {
      const at = Number(node.endAt || node.startAt);
      if (!at) continue;
      rawMarkers.push({
        id: node.id,
        at,
        kind: 'silent',
        count: node.count || 1,
        label: t("静默 · {0} 条", node.count || 1),
        preview: node.preview || '',
        taskIds: [],
        links: [],
        item: node.primaryItem,
        entryKey: node.entryKey,
      });
      continue;
    }
    if (node.kind === 'inbound') {
      const at = Number(node.startAt || node.endAt);
      if (!at) continue;
      const links = Array.isArray(node.workerLinks) ? node.workerLinks : [];
      const taskIds = links.map((l) => l.taskId);
      for (const l of links) {
        if (!nodeFirstAtByTask.has(l.taskId) || at < nodeFirstAtByTask.get(l.taskId)) {
          nodeFirstAtByTask.set(l.taskId, at);
        }
        if (l.relation === 'create' && node.preview && !triggerTextByTask.has(l.taskId)) {
          triggerTextByTask.set(l.taskId, node.preview);
        } else if (!triggerTextByTask.has(l.taskId) && node.preview) {
          triggerTextByTask.set(l.taskId, node.preview);
        }
      }
      const hasCreate = links.some((l) => l.relation === 'create');
      const kind = hasCreate
        ? 'fork'
        : links.length
          ? 'reopen'
          : node.decisionKind === 'silent'
            ? 'silent'
            : 'inbound';
      rawMarkers.push({
        id: node.id,
        at,
        kind,
        count: node.count || 1,
        label: node.senderName || '',
        preview: node.preview || '',
        bubble: (kind === 'fork' || kind === 'reopen') ? clipBubble(node.preview || node.senderName, 12) : '',
        taskIds,
        links,
        item: node.primaryItem,
        entryKey: node.entryKey,
      });
      continue;
    }
    if (node.kind === 'outbound') {
      const at = Number(node.at);
      if (!at) continue;
      const reportTasks = Array.isArray(node.reportTasks) ? node.reportTasks : [];
      const taskIds = reportTasks.map((r) => r.taskId);
      const kind = taskIds.length ? 'return' : 'reply';
      const cleanedReply = String(node.preview || '').replace(/^\[卡片\]\s*/, '').trim();
      rawMarkers.push({
        id: node.id,
        at,
        kind,
        count: 1,
        label: t("Vika"),
        preview: node.preview || '',
        bubble: clipBubble(cleanedReply || t("已回复"), 12),
        taskIds,
        reportTasks,
        item: node.item,
        entryKey: node.entryKey,
      });
    }
  }

  const rawLanes = [];
  let hasLiveWorker = false;
  for (const w of workers) {
    const rounds = normalizeWorkerRounds(w, nodeFirstAtByTask.get(w.taskId) || null, nowMs);
    if (!rounds.length) continue;
    if (w.status === 'running') hasLiveWorker = true;
    const waitSegments = [];
    let activeMs = 0;
    for (let i = 0; i < rounds.length; i += 1) {
      activeMs += rounds[i].durationMs;
      if (i > 0 && rounds[i].startMs > rounds[i - 1].endMs) {
        waitSegments.push({
          fromRound: rounds[i - 1].round,
          toRound: rounds[i].round,
          startMs: rounds[i - 1].endMs,
          endMs: rounds[i].startMs,
          durationMs: rounds[i].startMs - rounds[i - 1].endMs,
        });
      }
    }
    rawLanes.push({
      taskId: w.taskId,
      worker: w,
      triggerPreview: triggerTextByTask.get(w.taskId) || '',
      rounds,
      waitSegments,
      activeMs,
      firstStartMs: rounds[0].startMs,
      lastEndMs: rounds.at(-1).endMs,
      isLive: w.status === 'running' || w.status === 'waiting',
    });
  }

  rawLanes.sort((a, b) => a.firstStartMs - b.firstStartMs || a.taskId.localeCompare(b.taskId));

  let rawMin = Infinity;
  let rawMax = -Infinity;
  for (const m of rawMarkers) {
    if (m.at < rawMin) rawMin = m.at;
    if (m.at > rawMax) rawMax = m.at;
  }
  for (const lane of rawLanes) {
    if (lane.firstStartMs < rawMin) rawMin = lane.firstStartMs;
    if (lane.lastEndMs > rawMax) rawMax = lane.lastEndMs;
  }
  if (hasLiveWorker && nowMs > rawMax) rawMax = nowMs;

  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
    return {
      domainStart: 0,
      domainEnd: 0,
      spanMs: 0,
      ticks: [],
      routerMarkers: [],
      lanes: [],
      derivationLinks: [],
      returnLinks: [],
      followsEdges: [],
      nowPct: null,
      stats: {
        workerCount: 0,
        totalWorkerCount: rawLanes.length,
        roundCount: 0,
        liveCount: 0,
        peakConcurrency: 0,
        totalActiveMs: 0,
        dispatchCount: 0,
        markerCount: 0,
      },
    };
  }

  let viewMin = rawMin;
  const viewMax = rawMax;
  if (rangeMode === '6h') {
    viewMin = Math.max(rawMin, viewMax - 6 * 3600_000);
  } else if (rangeMode === '3h') {
    viewMin = Math.max(rawMin, viewMax - 3 * 3600_000);
  } else if (rangeMode === '1h') {
    viewMin = Math.max(rawMin, viewMax - 3600_000);
  }

  const baseSpan = Math.max(GANTT_GEOMETRY.minSpanMs, viewMax - viewMin);
  const domainStart = Math.round(viewMin - baseSpan * GANTT_GEOMETRY.padLeftRatio);
  const domainEnd = Math.round(viewMax + baseSpan * GANTT_GEOMETRY.padRightRatio);
  const spanMs = Math.max(1, domainEnd - domainStart);
  const toPct = (ms) => Math.max(0, Math.min(100, ((ms - domainStart) / spanMs) * 100));

  // Project visible lanes (calm semantic tones: violet for normal, blue for active/live)
  const lanes = [];
  const laneIndexByTask = new Map();
  const visibleRoundIntervals = [];
  let totalActiveMs = 0;
  let totalRounds = 0;
  let liveCount = 0;

  for (const raw of rawLanes) {
    if (raw.lastEndMs < domainStart || raw.firstStartMs > domainEnd) continue;
    const rounds = [];
    for (const r of raw.rounds) {
      if (r.endMs < domainStart || r.startMs > domainEnd) continue;
      const clippedStart = Math.max(domainStart, r.startMs);
      const clippedEnd = Math.min(domainEnd, r.endMs);
      const leftPct = toPct(clippedStart);
      const widthPct = Math.max(GANTT_GEOMETRY.minBarPct, toPct(clippedEnd) - leftPct);
      rounds.push({
        ...r,
        leftPct,
        widthPct,
      });
      visibleRoundIntervals.push({ startMs: clippedStart, endMs: Math.max(clippedStart + 1000, clippedEnd) });
    }
    if (!rounds.length) continue;

    const waitSegments = [];
    for (const wSeg of raw.waitSegments) {
      if (wSeg.endMs < domainStart || wSeg.startMs > domainEnd) continue;
      const leftPct = toPct(Math.max(domainStart, wSeg.startMs));
      const rightPct = toPct(Math.min(domainEnd, wSeg.endMs));
      if (rightPct - leftPct < 0.35) continue;
      waitSegments.push({ ...wSeg, leftPct, widthPct: rightPct - leftPct });
    }

    const laneIdx = lanes.length;
    laneIndexByTask.set(raw.taskId, laneIdx);
    totalActiveMs += raw.activeMs;
    totalRounds += rounds.length;
    if (raw.worker.status === 'running') liveCount += 1;

    lanes.push({
      index: laneIdx,
      taskId: raw.taskId,
      worker: raw.worker,
      triggerPreview: raw.triggerPreview,
      color: raw.worker.status === 'running' ? 'blue' : 'violet',
      rounds,
      waitSegments,
      activeMs: raw.activeMs,
      firstStartMs: raw.firstStartMs,
      lastEndMs: raw.lastEndMs,
      startPct: rounds[0].leftPct,
      endPct: Math.min(100, rounds.at(-1).leftPct + rounds.at(-1).widthPct),
      isLive: raw.isLive,
    });
  }

  // Project Router markers and compute strict interval-based non-overlapping bubble slots:
  //   - Upper zone (above axis): Inbound user trigger bubbles (`fork` / `reopen`) in 3 rows (closest to axis first)
  //   - Lower zone (below axis): Outbound AI reply bubbles (`return` prioritized, then `reply`) in 3 rows (closest to axis first)
  const routerMarkers = [];
  const inSlotCount = GANTT_GEOMETRY.inSlotTops.length;
  const outSlotCount = GANTT_GEOMETRY.outSlotTops.length;
  const inSlotIntervals = Array.from({ length: inSlotCount }, () => []);
  const outSlotIntervals = Array.from({ length: outSlotCount }, () => []);
  const refTrackPx = Math.max(560, 660 * Math.max(1, Number(zoomLevel) || 1));

  const placeBubble = (pct, tagText, bodyText, slotIntervals, preferBottomUp) => {
    const chipPx = estimateChipPx(tagText, bodyText);
    const wPct = (chipPx / refTrackPx) * 100 + 1.6;
    let align = 'center';
    let left;
    let right;
    if (pct < wPct / 2 + 1) {
      align = 'left';
      left = pct;
      right = pct + wPct;
    } else if (pct > 100 - wPct / 2 - 1) {
      align = 'right';
      left = pct - wPct;
      right = pct;
    } else {
      align = 'center';
      left = pct - wPct / 2;
      right = pct + wPct / 2;
    }
    const order = preferBottomUp
      ? Array.from({ length: slotIntervals.length }, (_, idx) => slotIntervals.length - 1 - idx)
      : Array.from({ length: slotIntervals.length }, (_, idx) => idx);
    for (const s of order) {
      const collides = slotIntervals[s].some((iv) => !(right <= iv.left || left >= iv.right));
      if (!collides) {
        slotIntervals[s].push({ left, right });
        return { slot: s, align };
      }
    }
    return { slot: -1, align };
  };

  for (const m of rawMarkers) {
    if (m.at < domainStart || m.at > domainEnd) continue;
    const pct = toPct(m.at);
    routerMarkers.push({
      ...m,
      pct,
      bubbleSide: null,
      bubbleSlot: -1,
      bubbleAlign: 'center',
      bubbleTag: '',
    });
  }

  // Pass 1: Place upper user trigger bubbles (`fork` / `reopen`)
  for (const m of routerMarkers) {
    if ((m.kind === 'fork' || m.kind === 'reopen') && m.bubble && m.taskIds.some((tid) => laneIndexByTask.has(tid))) {
      const tag = m.taskIds[0] || '';
      const placed = placeBubble(m.pct, tag, m.bubble, inSlotIntervals, true);
      if (placed.slot >= 0) {
        m.bubbleSide = 'in';
        m.bubbleSlot = placed.slot;
        m.bubbleAlign = placed.align;
        m.bubbleTag = tag;
      }
    }
  }

  // Pass 2: Place lower AI reply bubbles — Worker return replies first so closures always get top billing, then direct replies
  const replyCandidates = [
    ...routerMarkers.filter((m) => m.kind === 'return' && m.bubble && m.taskIds.some((tid) => laneIndexByTask.has(tid))),
    ...routerMarkers.filter((m) => m.kind === 'reply' && m.bubble),
  ];
  for (const m of replyCandidates) {
    const tag = m.kind === 'return' ? `✓ ${m.taskIds[0] || ''}` : t("AI");
    const placed = placeBubble(m.pct, tag, m.bubble, outSlotIntervals, false);
    if (placed.slot >= 0) {
      m.bubbleSide = 'out';
      m.bubbleSlot = placed.slot;
      m.bubbleAlign = placed.align;
      m.bubbleTag = tag;
    }
  }

  // Build direct vertical Derivation drop-lines (Router trigger -> Worker round start)
  // and Return rise-lines (Worker round end -> Router reply marker)
  const derivationLinks = [];
  const returnLinks = [];
  const seenDeriv = new Set();
  const seenRet = new Set();

  for (const m of routerMarkers) {
    if (m.kind === 'fork' || m.kind === 'reopen') {
      for (const link of m.links || []) {
        const laneIdx = laneIndexByTask.get(link.taskId);
        if (laneIdx == null) continue;
        const lane = lanes[laneIdx];
        const targetRound = lane.rounds.find((r) => r.round === link.round) || lane.rounds[0];
        if (!targetRound) continue;
        const dedupKey = `${link.taskId}:${targetRound.round}:${link.relation}`;
        if (seenDeriv.has(dedupKey)) continue;
        seenDeriv.add(dedupKey);
        derivationLinks.push({
          markerId: m.id,
          taskId: link.taskId,
          round: targetRound.round,
          relation: link.relation,
          laneIdx,
          fromPct: m.pct,
          toPct: targetRound.leftPct,
          preview: m.preview,
        });
      }
    } else if (m.kind === 'return') {
      for (const rep of m.reportTasks || []) {
        const laneIdx = laneIndexByTask.get(rep.taskId);
        if (laneIdx == null) continue;
        const lane = lanes[laneIdx];
        // A filtered-out round must not borrow another round's return line.
        const targetRound = lane.rounds.find((r) => r.round === rep.round);
        if (!targetRound) continue;
        const dedupKey = `${rep.taskId}:${targetRound.round}`;
        if (seenRet.has(dedupKey)) continue;
        seenRet.add(dedupKey);
        returnLinks.push({
          markerId: m.id,
          taskId: rep.taskId,
          round: targetRound.round,
          state: rep.state || 'done',
          laneIdx,
          fromPct: Math.min(100, targetRound.leftPct + targetRound.widthPct),
          toPct: m.pct,
        });
      }
    }
  }

  // Follows edges between visible lanes
  const followsEdges = [];
  for (const edge of edges) {
    if (edge.kind !== 'follows') continue;
    const fromIdx = laneIndexByTask.get(edge.parentTaskId);
    const toIdx = laneIndexByTask.get(edge.taskId);
    if (fromIdx == null || toIdx == null) continue;
    followsEdges.push({
      parentTaskId: edge.parentTaskId,
      taskId: edge.taskId,
      fromLaneIdx: fromIdx,
      toLaneIdx: toIdx,
      fromPct: lanes[fromIdx].endPct,
      toPct: lanes[toIdx].startPct,
    });
  }

  const nowPct = (nowMs >= domainStart && nowMs <= domainEnd && (hasLiveWorker || (nowMs - rawMax) < 20 * 60_000))
    ? toPct(nowMs)
    : null;

  const targetTicks = 7;
  let stepMs = TICK_STEPS_MS.at(-1);
  for (const candidate of TICK_STEPS_MS) {
    if (spanMs / candidate <= targetTicks + 2) {
      stepMs = candidate;
      break;
    }
  }
  const crossesDay = !sameLocalDay(domainStart, domainEnd);
  const firstTick = Math.ceil(domainStart / stepMs) * stepMs;
  const ticks = [];
  for (let at = firstTick; at <= domainEnd; at += stepMs) {
    const pct = toPct(at);
    if (pct < 2.5 || pct > 96.5) continue;
    if (nowPct != null && Math.abs(pct - nowPct) < 7.5) continue;
    ticks.push({ at, pct, label: formatClock(at, crossesDay) });
  }

  return {
    domainStart,
    domainEnd,
    spanMs,
    crossesDay,
    ticks,
    routerMarkers,
    lanes,
    derivationLinks,
    returnLinks,
    followsEdges,
    nowPct,
    stats: {
      workerCount: lanes.length,
      totalWorkerCount: rawLanes.length,
      roundCount: totalRounds,
      liveCount,
      peakConcurrency: computePeakConcurrency(visibleRoundIntervals),
      totalActiveMs,
      dispatchCount: derivationLinks.length,
      markerCount: routerMarkers.length,
    },
  };
}

function renderOverlaySvg(gantt, highlightedTaskId) {
  const laneCount = gantt.lanes.length;
  const height = Math.max(GANTT_GEOMETRY.laneHeight, laneCount * GANTT_GEOMETRY.laneHeight);
  const svg = svgEl('svg', {
    class: 'gantt-follows-svg',
    viewBox: `0 0 1000 ${height}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });

  // 1. Vertical derivation drop-lines from Track 0 trigger message down to Worker round start
  for (const d of gantt.derivationLinks) {
    const x1 = Number((d.fromPct * 10).toFixed(2));
    const x2 = Number((d.toPct * 10).toFixed(2));
    const targetY = d.laneIdx * GANTT_GEOMETRY.laneHeight + GANTT_GEOMETRY.laneHeight / 2 - 13;
    const dim = highlightedTaskId && highlightedTaskId !== d.taskId;
    const active = highlightedTaskId === d.taskId;
    const pathD = Math.abs(x2 - x1) < 3
      ? `M ${x1} 0 L ${x1} ${Math.max(2, targetY)}`
      : `M ${x1} 0 L ${x1} ${Math.max(4, targetY - 10)} L ${x2} ${Math.max(4, targetY - 10)} L ${x2} ${Math.max(4, targetY)}`;
    svg.append(svgEl('path', {
      d: pathD,
      'vector-effect': 'non-scaling-stroke',
      class: `gantt-deriv-path kind-${d.relation}${dim ? ' is-dim' : ''}${active ? ' is-active' : ''}`,
    }));
  }

  // 2. Subtle vertical return rise-lines from Worker round end back up to Track 0 reply
  for (const r of gantt.returnLinks) {
    const x1 = Number((r.fromPct * 10).toFixed(2));
    const x2 = Number((r.toPct * 10).toFixed(2));
    const startY = r.laneIdx * GANTT_GEOMETRY.laneHeight + GANTT_GEOMETRY.laneHeight / 2 - 13;
    const dim = highlightedTaskId && highlightedTaskId !== r.taskId;
    const active = highlightedTaskId === r.taskId;
    const pathD = Math.abs(x2 - x1) < 3
      ? `M ${x1} ${Math.max(2, startY)} L ${x1} 0`
      : `M ${x1} ${Math.max(2, startY)} L ${x1} ${Math.max(4, startY - 8)} L ${x2} ${Math.max(4, startY - 8)} L ${x2} 0`;
    svg.append(svgEl('path', {
      d: pathD,
      'vector-effect': 'non-scaling-stroke',
      class: `gantt-return-path${dim ? ' is-dim' : ''}${active ? ' is-active' : ''}`,
    }));
  }

  // 3. Follows handoff connectors between parent & child Worker lanes
  for (const f of gantt.followsEdges) {
    const x1 = Number((f.fromPct * 10).toFixed(2));
    const y1 = f.fromLaneIdx * GANTT_GEOMETRY.laneHeight + GANTT_GEOMETRY.laneHeight / 2;
    const x2 = Number((f.toPct * 10).toFixed(2));
    const y2 = f.toLaneIdx * GANTT_GEOMETRY.laneHeight + GANTT_GEOMETRY.laneHeight / 2;
    const dim = highlightedTaskId && highlightedTaskId !== f.taskId && highlightedTaskId !== f.parentTaskId;
    const active = highlightedTaskId && (highlightedTaskId === f.taskId || highlightedTaskId === f.parentTaskId);
    const midX = x2 > x1 + 6
      ? Number(((x1 + x2) / 2).toFixed(2))
      : Number(Math.max(4, x1 + 10).toFixed(2));
    const midY = Number(((y1 + y2) / 2).toFixed(2));
    const pathD = x2 >= x1
      ? `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`
      : `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${midY} L ${Math.max(4, x2 - 10)} ${midY} L ${Math.max(4, x2 - 10)} ${y2} L ${x2} ${y2}`;
    svg.append(svgEl('path', {
      d: pathD,
      'vector-effect': 'non-scaling-stroke',
      class: `gantt-follows-path${dim ? ' is-dim' : ''}${active ? ' is-active' : ''}`,
    }));
  }

  return svg;
}

/**
 * Creates the streamlined Swimlane Timeline view with trigger message bubbles
 * on Track 0 and vertical derivation/return lines connecting Router -> Worker.
 */
export function createGanttView({
  h,
  runtimeLabel = (id) => id || '—',
  onSelectMessage,
  onSelectTask,
  onLoadOlder,
  onFilterTask,
}) {
  const root = h('div', { class: 'gantt-view', role: 'region', 'aria-label': t("泳道甘特时间线视图") });
  const topBar = h('div', { class: 'gantt-bar' });
  const barHint = h('div', { class: 'gantt-hint' }, t("来源消息 → 垂直派生 → 泳道执行 → 汇回主干"));
  const controlsWrap = h('div', { class: 'gantt-controls' });

  const rangeGroup = h('div', { class: 'gantt-seg', role: 'group', 'aria-label': t("时间跨度") });
  const zoomGroup = h('div', { class: 'gantt-seg', role: 'group', 'aria-label': t("时间轴缩放") });
  const loadOlderBtn = h('button', {
    type: 'button',
    class: 'gantt-older-btn',
    hidden: true,
    onclick: () => onLoadOlder?.(),
  }, t("↑ 加载更早消息"));

  controlsWrap.append(loadOlderBtn, rangeGroup, zoomGroup);
  topBar.append(barHint, controlsWrap);

  const scrollWrap = h('div', { class: 'gantt-scroll' });
  const tooltipEl = h('div', { class: 'gantt-tooltip', hidden: true, role: 'status' });
  const emptyEl = h('div', { class: 'conv-canvas-empty', hidden: true });
  root.append(topBar, scrollWrap, tooltipEl, emptyEl);

  let rangeMode = 'all';
  let zoomLevel = 1;
  let lastRenderArgs = null;
  let olderHasMore = false;
  let olderLoading = false;
  let currentGantt = null;
  let hoveredTaskId = null;
  let selectedTaskId = null;

  const RANGE_OPTIONS = [
    { id: 'all', label: () => t("全部") },
    { id: '6h', label: () => t("近 6h") },
    { id: '3h', label: () => t("近 3h") },
    { id: '1h', label: () => t("近 1h") },
  ];

  const ZOOM_OPTIONS = [
    { val: 1, label: '1×' },
    { val: 1.6, label: '1.6×' },
    { val: 2.5, label: '2.5×' },
  ];

  function rebuildControlGroups() {
    rangeGroup.replaceChildren(...RANGE_OPTIONS.map((opt) => h('button', {
      type: 'button',
      class: `gantt-seg-btn${rangeMode === opt.id ? ' active' : ''}`,
      'aria-pressed': String(rangeMode === opt.id),
      'data-gantt-range': opt.id,
      onclick: () => {
        if (rangeMode === opt.id) return;
        rangeMode = opt.id;
        rebuildControlGroups();
        if (lastRenderArgs) render({ ...lastRenderArgs, hasOlder: olderHasMore, loadingOlder: olderLoading, scrollToBottom: false });
      },
    }, opt.label())));

    zoomGroup.replaceChildren(...ZOOM_OPTIONS.map((opt) => h('button', {
      type: 'button',
      class: `gantt-seg-btn num${zoomLevel === opt.val ? ' active' : ''}`,
      'aria-pressed': String(zoomLevel === opt.val),
      'data-gantt-zoom': String(opt.val),
      onclick: () => {
        if (zoomLevel === opt.val) return;
        zoomLevel = opt.val;
        rebuildControlGroups();
        if (lastRenderArgs) render({ ...lastRenderArgs, hasOlder: olderHasMore, loadingOlder: olderLoading, scrollToBottom: false });
      },
    }, opt.label)));
  }

  rebuildControlGroups();

  function activeTaskHighlight() {
    return hoveredTaskId || selectedTaskId || null;
  }

  function showTooltip(event, title, detail, sub = '') {
    tooltipEl.replaceChildren(
      h('div', { class: 'gantt-tip-title' }, title),
      detail ? h('div', { class: 'gantt-tip-detail num' }, detail) : null,
      sub ? h('div', { class: 'gantt-tip-sub' }, sub) : null,
    );
    tooltipEl.hidden = false;
    positionTooltip(event);
  }

  function positionTooltip(event) {
    if (tooltipEl.hidden) return;
    const rect = root.getBoundingClientRect();
    const tipW = tooltipEl.offsetWidth || 220;
    const tipH = tooltipEl.offsetHeight || 64;
    let left = event.clientX - rect.left + 14;
    let top = event.clientY - rect.top - tipH - 12;
    if (left + tipW > rect.width - 12) left = Math.max(12, event.clientX - rect.left - tipW - 14);
    if (top < 8) top = Math.min(rect.height - tipH - 8, event.clientY - rect.top + 16);
    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  }

  function hideTooltip() {
    tooltipEl.hidden = true;
  }

  function applyHighlight() {
    if (!currentGantt) return;
    const hl = activeTaskHighlight();
    for (const laneEl of scrollWrap.querySelectorAll('.gantt-row.is-lane[data-task-id]')) {
      const tid = laneEl.dataset.taskId;
      laneEl.classList.toggle('is-active', hl === tid);
      laneEl.classList.toggle('is-dim', Boolean(hl && hl !== tid));
    }
    for (const mkEl of scrollWrap.querySelectorAll('.gantt-marker[data-marker-tasks], .gantt-trigger-chip[data-marker-tasks], .gantt-trigger-stem[data-marker-tasks]')) {
      const tasks = mkEl.dataset.markerTasks ? mkEl.dataset.markerTasks.split(',') : [];
      mkEl.classList.toggle('is-hl', Boolean(hl && tasks.includes(hl)));
      mkEl.classList.toggle('is-dim', Boolean(hl && !tasks.includes(hl)));
    }
    const prevSvg = scrollWrap.querySelector('.gantt-follows-svg');
    if (prevSvg) {
      prevSvg.replaceWith(renderOverlaySvg(currentGantt, hl));
    }
  }

  function renderGridLines(ticks, nowPct) {
    const els = ticks.map((tk) => h('span', {
      class: 'gantt-gridline',
      style: `left:${tk.pct.toFixed(3)}%;`,
      'aria-hidden': 'true',
    }));
    if (nowPct != null) {
      els.push(h('span', {
        class: 'gantt-now-line',
        style: `left:${nowPct.toFixed(3)}%;`,
        'aria-hidden': 'true',
      }));
    }
    return els;
  }

  function render(args) {
    lastRenderArgs = args;
    const {
      model,
      focusTaskId = null,
      hasOlder = false,
      loadingOlder = false,
      emptyText = t("暂无消息"),
      scrollToBottom = false,
      resetRange = false,
      filteredTaskId = null,
    } = args;

    if (resetRange && rangeMode !== 'all') {
      rangeMode = 'all';
      rebuildControlGroups();
    }

    if (focusTaskId !== undefined) selectedTaskId = focusTaskId;
    setOlderState(hasOlder, loadingOlder);

    if (!model || !model.trunkNodes.length) {
      currentGantt = null;
      scrollWrap.replaceChildren();
      scrollWrap.hidden = true;
      topBar.hidden = true;
      emptyEl.hidden = false;
      emptyEl.textContent = emptyText;
      return;
    }

    const gantt = buildGanttModel(model, { rangeMode, zoomLevel });
    currentGantt = gantt;

    if (!gantt.lanes.length && !gantt.routerMarkers.length) {
      scrollWrap.replaceChildren();
      scrollWrap.hidden = true;
      topBar.hidden = false;
      emptyEl.hidden = false;
      emptyEl.textContent = t("所选时间范围内暂无活动");
      return;
    }

    emptyEl.hidden = true;
    topBar.hidden = false;
    scrollWrap.hidden = false;

    const { stats, ticks, routerMarkers, lanes, nowPct } = gantt;
    const canvas = h('div', {
      class: `gantt-canvas${zoomLevel > 1 ? ' is-zoomed' : ''}`,
      style: `--gantt-zoom:${zoomLevel};`,
    });

    // 1. Sticky Time Ruler Row
    const rulerTrack = h('div', { class: 'gantt-track-col gantt-ruler-track' },
      ...ticks.map((tk) => h('span', {
        class: 'gantt-tick num',
        style: `left:${tk.pct.toFixed(3)}%;`,
      }, tk.label)),
      nowPct != null ? h('span', {
        class: 'gantt-now-badge',
        style: `left:${nowPct.toFixed(3)}%;`,
      }, t("现在")) : null,
    );
    const rulerRow = h('div', { class: 'gantt-row is-ruler' },
      h('div', { class: 'gantt-label-col gantt-ruler-corner' },
        h('span', { class: 'gantt-corner-title' }, t("泳道 / Worker")),
        h('span', { class: 'gantt-corner-sub' }, t("按派发先后"))),
      rulerTrack,
    );

    // 2. Sticky Track 0: Router Spine with explicit trigger message bubbles
    const routerTrackChildren = [
      ...renderGridLines(ticks, nowPct),
      h('span', { class: 'gantt-router-axis', 'aria-hidden': 'true' }),
    ];

    for (const m of routerMarkers) {
      const mkTitle = m.kind === 'fork'
        ? t("派生 {0}", m.taskIds.join(', '))
        : m.kind === 'reopen'
          ? t("追加/重开 {0}", m.taskIds.join(', '))
          : m.kind === 'return'
            ? t("汇回 {0}", m.taskIds.join(', '))
            : m.kind === 'reply'
              ? t("Vika 直接回复")
              : m.label;

      const onEnter = (event) => {
        if (m.taskIds.length === 1) {
          hoveredTaskId = m.taskIds[0];
          applyHighlight();
        }
        showTooltip(
          event,
          `${formatClock(m.at)} · ${mkTitle}`,
          m.label && m.label !== mkTitle ? m.label : '',
          m.preview || '',
        );
      };
      const onLeave = () => {
        hideTooltip();
        if (hoveredTaskId) {
          hoveredTaskId = null;
          applyHighlight();
        }
      };

      // Upper user trigger bubble (above axis) or lower AI reply bubble (below axis) + crisp anchor stem
      if (m.bubbleSlot >= 0 && m.bubble && m.bubbleSide) {
        const alignClass = m.bubbleAlign === 'right' ? ' is-right' : m.bubbleAlign === 'left' ? ' is-left' : '';
        const isOut = m.bubbleSide === 'out';
        const slotTop = isOut
          ? (GANTT_GEOMETRY.outSlotTops[m.bubbleSlot] ?? 118)
          : (GANTT_GEOMETRY.inSlotTops[m.bubbleSlot] ?? 8);
        const axisY = GANTT_GEOMETRY.routerAxisY;
        const stemTop = isOut ? axisY : (slotTop + GANTT_GEOMETRY.bubbleHeight);
        const stemHeight = isOut ? Math.max(2, slotTop - axisY) : Math.max(2, axisY - stemTop);

        routerTrackChildren.push(h('span', {
          class: `gantt-trigger-stem side-${m.bubbleSide} kind-${m.kind}`,
          style: `left:${m.pct.toFixed(3)}%;top:${stemTop}px;height:${stemHeight}px;`,
          'data-marker-tasks': m.taskIds.join(','),
          'aria-hidden': 'true',
        }));

        // Continue vertical derivation line cleanly below axis to meet the SVG drop-line into Worker lanes
        if (m.bubbleSide === 'in') {
          const dropH = Math.max(2, GANTT_GEOMETRY.routerHeaderHeight - axisY);
          routerTrackChildren.push(h('span', {
            class: `gantt-trigger-stem side-in-drop kind-${m.kind}`,
            style: `left:${m.pct.toFixed(3)}%;top:${axisY}px;height:${dropH}px;`,
            'data-marker-tasks': m.taskIds.join(','),
            'aria-hidden': 'true',
          }));
        }

        // For Worker return bubbles, also drop a subtle tail below the bubble to meet the green return line from the Worker swimlane
        if (m.kind === 'return') {
          const tailTop = slotTop + GANTT_GEOMETRY.bubbleHeight;
          const tailH = Math.max(2, GANTT_GEOMETRY.routerHeaderHeight - tailTop);
          routerTrackChildren.push(h('span', {
            class: 'gantt-trigger-stem side-return-tail kind-return',
            style: `left:${m.pct.toFixed(3)}%;top:${tailTop}px;height:${tailH}px;`,
            'data-marker-tasks': m.taskIds.join(','),
            'aria-hidden': 'true',
          }));
        }

        routerTrackChildren.push(h('button', {
          type: 'button',
          class: `gantt-trigger-chip side-${m.bubbleSide} kind-${m.kind} slot-${m.bubbleSlot}${alignClass}`,
          style: `left:${m.pct.toFixed(3)}%;top:${slotTop}px;`,
          'data-marker-tasks': m.taskIds.join(','),
          onmouseenter: onEnter,
          onmousemove: positionTooltip,
          onmouseleave: onLeave,
          onclick: () => onSelectMessage?.(m.item),
        },
        h('span', { class: 'gantt-trigger-task num' }, m.bubbleTag),
        h('span', { class: 'gantt-trigger-text' }, m.bubble)));
      }

      routerTrackChildren.push(h('button', {
        type: 'button',
        class: `gantt-marker kind-${m.kind}`,
        style: `left:${m.pct.toFixed(3)}%;`,
        'data-marker-tasks': m.taskIds.join(','),
        'aria-label': `${formatClock(m.at)} ${mkTitle}`,
        onmouseenter: onEnter,
        onmousemove: positionTooltip,
        onmouseleave: onLeave,
        onclick: () => onSelectMessage?.(m.item),
      }));
    }

    const replyBubbleCount = routerMarkers.filter((m) => m.bubbleSide === 'out').length;
    const routerRow = h('div', { class: 'gantt-row is-router is-with-bubbles is-split' },
      h('div', { class: 'gantt-label-col gantt-router-label is-split' },
        h('div', { class: 'gantt-router-zone is-in' },
          h('span', { class: 'gantt-zone-dot is-in', 'aria-hidden': 'true' }),
          h('span', { class: 'gantt-zone-title' }, t("用户消息 · 触发派发"))),
        h('div', { class: 'gantt-router-mid' },
          h('span', { class: 'gantt-router-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'gantt-router-mid-name' }, t("Router 主干")),
          h('span', { class: 'gantt-router-meta num' },
            t("{0} 派发 · {1} 回复", stats.dispatchCount, replyBubbleCount))),
        h('div', { class: 'gantt-router-zone is-out' },
          h('span', { class: 'gantt-zone-dot is-out', 'aria-hidden': 'true' }),
          h('span', { class: 'gantt-zone-title' }, t("AI 回复 · Worker 汇回")))),
      h('div', { class: 'gantt-track-col gantt-router-track' }, ...routerTrackChildren),
    );

    // 3. Worker Swimlanes + Vertical Derivation/Return/Follows SVG Overlay
    const hl = activeTaskHighlight();
    const lanesBody = h('div', { class: 'gantt-lanes-body' });

    if (lanes.length) {
      lanesBody.append(renderOverlaySvg(gantt, hl));

      for (const lane of lanes) {
        const w = lane.worker;
        const statusMeta = WORKER_STATUS_META[w.status] || WORKER_STATUS_META.done;
        const activeDur = formatCanvasDuration(lane.activeMs);
        const roundText = lane.rounds.length > 1
          ? t("{0} 轮", lane.rounds.length)
          : (w.turns ? t("{0} 回合", w.turns) : t("1 轮"));
        const subText = lane.triggerPreview
          ? t("触发：“{0}” · {1}", clipBubble(lane.triggerPreview, 16), activeDur || roundText)
          : [roundText, activeDur ? t("活跃 {0}", activeDur) : '', w.runtime ? runtimeLabel(w.runtime) : ''].filter(Boolean).join(' · ');

        const isSoloFiltered = Boolean(filteredTaskId && filteredTaskId === lane.taskId);
        const soloBtn = onFilterTask
          ? h('span', {
            role: 'button',
            tabindex: '0',
            class: `gantt-lane-solo${isSoloFiltered ? ' is-active' : ''}`,
            title: isSoloFiltered ? t("显示全部任务") : t("只看 {0}", lane.taskId),
            onclick: (event) => {
              event.stopPropagation();
              onFilterTask(isSoloFiltered ? null : lane.taskId);
            },
            onkeydown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                onFilterTask(isSoloFiltered ? null : lane.taskId);
              }
            },
          }, isSoloFiltered ? t("显示全部") : t("只看"))
          : null;

        const labelBtn = h('button', {
          type: 'button',
          class: `gantt-label-col gantt-lane-label gantt-tone-${lane.color}`,
          onclick: (event) => {
            selectedTaskId = lane.taskId;
            applyHighlight();
            onSelectTask?.(lane.taskId, event.currentTarget);
          },
          onmouseenter: () => { hoveredTaskId = lane.taskId; applyHighlight(); },
          onmouseleave: () => { if (hoveredTaskId === lane.taskId) { hoveredTaskId = null; applyHighlight(); } },
        },
        h('span', { class: 'gantt-lane-accent', 'aria-hidden': 'true' }),
        h('div', { class: 'gantt-lane-info' },
          h('div', { class: 'gantt-lane-top' },
            h('span', { class: 'gantt-lane-id num' }, lane.taskId),
            h('span', { class: `gantt-lane-status tone-${statusMeta.tone}` },
              h('span', { class: 'gantt-status-dot', 'aria-hidden': 'true' }),
              statusMeta.label),
            w.parentId ? h('span', { class: 'gantt-lane-follows num' }, `↳ ${w.parentId}`) : null,
            soloBtn),
          h('div', { class: 'gantt-lane-title', title: w.title }, w.title),
          h('div', { class: 'gantt-lane-sub num', title: lane.triggerPreview || '' }, subText)));

        const trackChildren = [...renderGridLines(ticks, nowPct)];

        for (const wSeg of lane.waitSegments) {
          const waitDur = formatCanvasDuration(wSeg.durationMs);
          trackChildren.push(h('div', {
            class: `gantt-wait-bar gantt-tone-${lane.color}`,
            style: `left:${wSeg.leftPct.toFixed(3)}%;width:${wSeg.widthPct.toFixed(3)}%;`,
            onmouseenter: (event) => {
              hoveredTaskId = lane.taskId;
              applyHighlight();
              showTooltip(
                event,
                `${lane.taskId} · ${t("等待间隔")}`,
                `${formatClock(wSeg.startMs)} → ${formatClock(wSeg.endMs)} (${waitDur})`,
                t("R{0} 结束至 R{1} 重开", wSeg.fromRound, wSeg.toRound),
              );
            },
            onmousemove: positionTooltip,
            onmouseleave: () => {
              hideTooltip();
              if (hoveredTaskId === lane.taskId) { hoveredTaskId = null; applyHighlight(); }
            },
          }, wSeg.widthPct >= 6 ? h('span', { class: 'gantt-wait-label num' }, waitDur) : null));
        }

        for (const r of lane.rounds) {
          const durStr = formatCanvasDuration(r.durationMs);
          const minShortPct = r.isRunning ? 6.5 : 5.2;
          const barLabel = r.widthPct >= 9.5
            ? (r.isRunning ? `R${r.round} · ${t("进行中")}` : `R${r.round} · ${durStr}`)
            : r.widthPct >= minShortPct
              ? `R${r.round}`
              : '';
          const stateClass = r.isRunning
            ? ' is-running'
            : (r.outcome === 'failed' || r.outcome === 'blocked')
              ? ' is-bad'
              : (r.outcome === 'needs_user' || r.outcome === 'waiting')
                ? ' is-warn'
                : '';

          trackChildren.push(h('button', {
            type: 'button',
            class: `gantt-round-bar gantt-tone-${lane.color}${stateClass}`,
            style: `left:${r.leftPct.toFixed(3)}%;width:${r.widthPct.toFixed(3)}%;`,
            'aria-label': `${lane.taskId} R${r.round} ${formatClock(r.startMs)}-${formatClock(r.endMs)} ${durStr}`,
            onmouseenter: (event) => {
              hoveredTaskId = lane.taskId;
              applyHighlight();
              showTooltip(
                event,
                `${lane.taskId} · R${r.round}${r.isRunning ? ` (${t("进行中")})` : ''}`,
                `${formatClock(r.startMs)} → ${r.isRunning ? t("现在") : formatClock(r.endMs)} · ${durStr}`,
                lane.triggerPreview ? `${t("来源")}：${lane.triggerPreview}` : w.title,
              );
            },
            onmousemove: positionTooltip,
            onmouseleave: () => {
              hideTooltip();
              if (hoveredTaskId === lane.taskId) { hoveredTaskId = null; applyHighlight(); }
            },
            onclick: (event) => {
              selectedTaskId = lane.taskId;
              applyHighlight();
              onSelectTask?.(lane.taskId, event.currentTarget);
            },
          },
          barLabel ? h('span', { class: 'gantt-round-text num' }, barLabel) : null,
          r.isRunning ? h('span', { class: 'gantt-round-pulse', 'aria-hidden': 'true' }) : null));
        }

        const trackCol = h('div', { class: 'gantt-track-col gantt-lane-track' }, ...trackChildren);
        lanesBody.append(h('div', {
          class: `gantt-row is-lane${hl === lane.taskId ? ' is-active' : ''}${hl && hl !== lane.taskId ? ' is-dim' : ''}`,
          'data-task-id': lane.taskId,
          style: `height:${GANTT_GEOMETRY.laneHeight}px;`,
        }, labelBtn, trackCol));
      }
    } else {
      lanesBody.append(h('div', { class: 'gantt-no-workers' }, t("当前窗口内暂无派生 Worker，上方仅显示 Router 主干动态")));
    }

    canvas.append(rulerRow, routerRow, lanesBody);
    scrollWrap.replaceChildren(canvas);

    if (scrollToBottom) {
      requestAnimationFrame(() => {
        scrollWrap.scrollTop = scrollWrap.scrollHeight;
      });
    }
  }

  function setSelection(_activeKey, focusTaskId) {
    if (focusTaskId !== undefined) selectedTaskId = focusTaskId;
    applyHighlight();
  }

  function setOlderState(hasOlder, loadingOlder) {
    olderHasMore = Boolean(hasOlder);
    olderLoading = Boolean(loadingOlder);
    if (lastRenderArgs) {
      lastRenderArgs.hasOlder = olderHasMore;
      lastRenderArgs.loadingOlder = olderLoading;
    }
    loadOlderBtn.hidden = !olderHasMore;
    loadOlderBtn.disabled = olderLoading;
    loadOlderBtn.textContent = olderLoading ? t("加载中…") : t("↑ 加载更早消息");
  }

  function destroy() {
    lastRenderArgs = null;
    currentGantt = null;
  }

  return {
    el: root,
    render,
    setSelection,
    setOlderState,
    destroy,
  };
}
