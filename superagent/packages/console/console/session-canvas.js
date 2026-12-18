// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Zero-dependency native canvas orchestrator for SuperAgent Console:
// builds the shared conversation + Worker topology model and switches cleanly
// between Direction 1 (High-Density Git Branch Rail) and Direction 2 (Swimlane
// Gantt Waterfall) with drawer integration.

import { t } from './i18n.js';
import { groupFeedEntries } from './session-feed.js';
import { createCausalCanvasView } from './canvas-causal.js';
import { createGanttView } from './canvas-gantt.js';
import { browserStorage } from './storage.js';

const CANVAS_STYLE_KEY = 'superagent-console-canvas-style-v2';
const canvasStore = browserStorage(() => globalThis.localStorage);

export const CANVAS_LAYOUT = Object.freeze({
  padX: 48,
  padTop: 44,
  padBottom: 84,
  trunkWidth: 332,
  trunkWorkerGap: 112,
  workerWidth: 312,
  workerLaneGap: 52,
  dayHeight: 28,
  dayGap: 14,
  silentFoldHeight: 46,
  silentFoldGap: 14,
  inboundHeight: 112,
  inboundRouteHeight: 132,
  outboundHeight: 112,
  outboundReportHeight: 130,
  trunkGap: 18,
  workerHeight: 134,
  workerGap: 24,
  maxWorkerLanes: 4,
  minScale: 0.42,
  maxScale: 1.6,
});

function cleanPreview(text, limit = 108) {
  const flat = String(text ?? '')
    .replace(/\[[^\]]*(?:image_key|file_key|audio_key|video_key)=[^\]]*\]/gi, `[${t("附件")}]`)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

export function formatCanvasDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h${remMin}m` : `${hr}h`;
}

function relationPriority(rel) {
  if (rel === 'create') return 3;
  if (rel === 'reopen') return 2;
  return 1;
}

function collectClusterWorkerLinks(items, tasksById) {
  const byTask = new Map();
  for (const item of items) {
    const rawLinks = Array.isArray(item.workerLinks) && item.workerLinks.length
      ? item.workerLinks
      : (Array.isArray(item.workers) ? item.workers.map((id) => {
        const meta = tasksById[id];
        const relation = meta?.originSeq != null && meta.originSeq === item.seq ? 'create' : 'route';
        return { id, relation, round: 1, role: 'owner', handedBack: false };
      }) : []);
    for (const link of rawLinks) {
      if (!link?.id) continue;
      const existing = byTask.get(link.id);
      if (!existing || relationPriority(link.relation) > relationPriority(existing.relation)) {
        byTask.set(link.id, {
          taskId: link.id,
          relation: link.relation || 'route',
          round: Number(link.round) || 1,
          role: link.role || 'owner',
          handedBack: Boolean(link.handedBack),
          seq: item.seq,
        });
      } else {
        if (link.round && link.round > existing.round) existing.round = Number(link.round);
        if (link.role === 'owner') existing.role = 'owner';
        if (link.handedBack) existing.handedBack = true;
      }
    }
  }
  return [...byTask.values()];
}

function isPureSilentCluster(unit, globalMode = false) {
  if (unit?.kind !== 'user-cluster') return false;
  if (unit.summary?.mode === 'silent') return true;
  if (globalMode && unit.summary?.mode === 'status' && unit.summary?.statusKind === 'covered') {
    return true;
  }
  return false;
}

function entryKey(item) {
  return item.source + ':' + (item.seq ?? item.id);
}

/**
 * Pure filter: narrows a session/activity entry stream down to a single Worker
 * task's complete causal story (triggering user inputs, covered context,
 * transitional ack replies, and Worker report returns).
 */
export function filterCanvasRowsByTask(rows, taskId, isBot = (item) => item?.source === 'outbox') {
  if (!taskId || !Array.isArray(rows) || !rows.length) return rows || [];
  const keptInboundSeqs = new Set();
  for (const item of rows) {
    if (isBot(item)) continue;
    const hasLink = Array.isArray(item.workerLinks) && item.workerLinks.some((l) => l?.id === taskId);
    const hasWorker = Array.isArray(item.workers) && item.workers.includes(taskId);
    if (hasLink || hasWorker) {
      if (item.seq != null) keptInboundSeqs.add(item.seq);
    }
  }
  // Also preserve any `covers` sibling messages explicitly covered by a kept trigger
  for (const item of rows) {
    if (isBot(item)) continue;
    if (item.coveredBySeq != null && keptInboundSeqs.has(item.coveredBySeq) && item.seq != null) {
      keptInboundSeqs.add(item.seq);
    }
  }

  const out = [];
  for (const item of rows) {
    if (isBot(item)) {
      const matchingReports = Array.isArray(item.reportTasks)
        ? item.reportTasks.filter((r) => r?.id === taskId)
        : [];
      if (matchingReports.length) {
        out.push({ ...item, reportTasks: matchingReports });
      } else if (
        item.inboundSeq != null
        && keptInboundSeqs.has(item.inboundSeq)
        && !(Array.isArray(item.reportTasks) && item.reportTasks.length)
      ) {
        out.push(item);
      }
      continue;
    }
    if (item.seq != null && keptInboundSeqs.has(item.seq)) {
      const matchingLinks = Array.isArray(item.workerLinks)
        ? item.workerLinks.filter((l) => l?.id === taskId)
        : [];
      const matchingWorkers = Array.isArray(item.workers)
        ? item.workers.filter((id) => id === taskId)
        : [];
      out.push({
        ...item,
        workerLinks: matchingLinks,
        workers: matchingWorkers,
      });
    }
  }
  return out;
}

/**
 * Pure adapter: converts global `#/activity` conversation rounds into a
 * chronological entry stream for `buildSessionCanvasModel` with source badges
 * and cross-session delivery metadata preserved.
 */
export function buildActivityCanvasEntries(rounds, {
  resolveSource = (round) => ({
    label: round.sourceName || (round.sourceType === 'p2p' ? t("私聊") : round.sourceType === 'timer' ? t("定时任务") : (round.source || t("消息"))),
    kind: round.sourceType === 'group' ? 'group' : round.sourceType === 'p2p' ? 'p2p' : round.sourceType === 'timer' ? 'timer' : 'other',
  }),
} = {}) {
  const entries = [];
  for (const round of rounds || []) {
    const seq = round.seq ?? round.id;
    const sourceBadge = resolveSource(round);
    const scopeKey = `${round.source || ''}|${round.chatId || round.chat || ''}|${round.sourceType || ''}`;
    const workerLinks = Array.isArray(round.workerLinks) && round.workerLinks.length
      ? round.workerLinks
      : (Array.isArray(round.tasks) ? round.tasks.map((tk) => ({
        id: tk.id,
        relation: tk.reopened ? 'reopen' : 'create',
        round: tk.reopened ? 2 : 1,
        role: 'owner',
        handedBack: false,
      })) : []);
    const workers = workerLinks.map((l) => l.id);
    const ledger = round.decision === 'silent'
      ? 'silent'
      : round.decision === 'reply' || round.decision === 'recorded' || round.decision === 'reaction'
        ? 'delivered'
        : round.decision === 'missing'
          ? 'missing'
          : round.outcome ?? null;

    const silentReason = Array.isArray(round.replies)
      ? (round.replies.find((r) => r?.state === 'silent' && r.reason)?.reason ?? null)
      : null;
    const covMatch = round.decision === 'covered' && typeof round.group === 'string'
      ? /^seq:(\d+)$/.exec(round.group)
      : null;
    const coveredBySeq = covMatch ? Number(covMatch[1]) : null;

    entries.push({
      source: 'connector_events',
      seq,
      at: round.at,
      senderId: `${scopeKey}:${round.sender || round.sourceType || 'unknown'}`,
      sender: round.sender || (round.sourceType === 'timer' ? t("定时任务") : null),
      threadId: scopeKey,
      chatId: round.chatId || round.chat || null,
      sourceBadge,
      decisionHint: round.decision === 'reaction' ? 'reaction' : null,
      ledger,
      coveredBy: round.decision === 'covered' ? (round.group || 'covered') : null,
      coveredBySeq,
      silentReason,
      missingDecision: round.decision === 'missing' || Boolean(round.missing),
      routerInput: round.decision !== 'unrecorded' && round.decision !== 'queued',
      listen: round.decision === 'queued' ? 'held' : null,
      workers,
      workerLinks,
      content: { text: round.text || '' },
      activityRound: round,
    });

    const replies = Array.isArray(round.replies) ? round.replies : [];
    for (let i = 0; i < replies.length; i += 1) {
      const reply = replies[i];
      if (!reply || reply.state === 'silent' || reply.reaction || reply.action === 'message.react') continue;
      if (!reply.text && !(reply.reportTasks?.length)) continue;
      entries.push({
        source: 'outbox',
        id: reply.outboxId ?? `act-reply:${seq}:${i}`,
        inboundSeq: seq,
        at: reply.at || round.at,
        status: reply.state === 'uncertain' ? 'UNCERTAIN' : reply.state === 'failed' ? 'FAILED' : 'SENT',
        content: { text: reply.text || '' },
        reportTasks: Array.isArray(reply.reportTasks) ? reply.reportTasks : [],
        sourceBadge,
        crossChat: reply.crossChat ?? null,
        activityRound: round,
      });
    }
  }

  entries.sort((a, b) => {
    const dt = (a.at || 0) - (b.at || 0);
    if (dt !== 0) return dt;
    if (a.source !== b.source) return a.source === 'connector_events' ? -1 : 1;
    return Number(a.seq ?? a.id ?? 0) - Number(b.seq ?? b.id ?? 0);
  });
  return entries;
}

/**
 * Pure graph builder: transforms session feed entries + task metadata into a
 * structured trunk + worker fan-out + follows + report return topology.
 */
export function buildSessionCanvasModel(rows, tasksMap = {}, {
  person = (item) => item?.sender || item?.senderId || 'unknown',
  isBot = (item) => item?.source === 'outbox',
  dayOf = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : ''),
  foldSilent = true,
  globalMode = false,
  expandedSilentIds = new Set(),
} = {}) {
  const tasksById = tasksMap instanceof Map ? Object.fromEntries(tasksMap) : (tasksMap || {});
  const units = groupFeedEntries(rows || [], { person, isBot, dayOf });

  const trunkNodes = [];
  const workerMap = new Map();
  const edges = [];
  let silentFoldedMessages = 0;
  let silentFoldGroups = 0;
  let silentSeqCounter = 0;

  const ensureWorker = (taskId, trunkIdx) => {
    let record = workerMap.get(taskId);
    if (!record) {
      const meta = tasksById[taskId] || null;
      record = {
        id: `worker:${taskId}`,
        taskId,
        kind: 'worker',
        title: meta?.title || taskId,
        status: meta?.status || 'done',
        parentId: meta?.parentId || null,
        originSeq: meta?.originSeq ?? null,
        runtime: meta?.runtime || null,
        model: meta?.model || null,
        effort: meta?.effort || null,
        requester: meta?.requester || null,
        summary: meta?.summary || '',
        question: meta?.question || '',
        turns: Number(meta?.turns) || 0,
        rounds: Number(meta?.rounds) || 1,
        createdAt: meta?.createdAt ?? null,
        updatedAt: meta?.updatedAt ?? null,
        endedAt: meta?.endedAt ?? null,
        roundSpans: Array.isArray(meta?.roundSpans) ? meta.roundSpans : [],
        firstDispatchIdx: null,
        firstAnchorIdx: trunkIdx,
        lastAnchorIdx: trunkIdx,
        incomingEdgeIds: [],
        outgoingEdgeIds: [],
        followsEdgeIds: [],
      };
      workerMap.set(taskId, record);
    } else {
      record.firstAnchorIdx = Math.min(record.firstAnchorIdx, trunkIdx);
      record.lastAnchorIdx = Math.max(record.lastAnchorIdx, trunkIdx);
    }
    return record;
  };

  const pushInboundCluster = (clusterUnit) => {
    const primaryItem = clusterUnit.summary.primaryItem;
    const nodeIdx = trunkNodes.length;
    const nodeId = `in:${primaryItem.seq ?? nodeIdx}`;
    const workerLinks = collectClusterWorkerLinks(clusterUnit.items, tasksById);
    const hasReaction = clusterUnit.items.some((it) => it.decisionHint === 'reaction');
    const decisionKind = workerLinks.length
      ? 'worker'
      : hasReaction
        ? 'reaction'
        : clusterUnit.summary.statusKind;
    const firstNonEmpty = clusterUnit.items.find((it) => String(it.content?.text || '').trim()) || primaryItem;
    const sourceBadge = primaryItem.sourceBadge || clusterUnit.items[0]?.sourceBadge || null;
    const node = {
      id: nodeId,
      kind: 'inbound',
      entryKey: entryKey(primaryItem),
      entryKeys: clusterUnit.items.map(entryKey),
      unit: clusterUnit,
      items: clusterUnit.items,
      primaryItem,
      senderName: clusterUnit.senderName,
      senderId: clusterUnit.senderId,
      sourceBadge,
      count: clusterUnit.items.length,
      startAt: clusterUnit.startAt,
      endAt: clusterUnit.endAt,
      decisionKind,
      workerLinks,
      preview: cleanPreview(firstNonEmpty?.content?.text, 108),
      anomalousCount: clusterUnit.summary.anomalousItems?.length || 0,
    };
    trunkNodes.push(node);

    for (const link of workerLinks) {
      const worker = ensureWorker(link.taskId, nodeIdx);
      if (worker.firstDispatchIdx == null) worker.firstDispatchIdx = nodeIdx;
      const edgeId = `dispatch:${nodeId}->${worker.id}`;
      const edge = {
        id: edgeId,
        kind: 'dispatch',
        from: nodeId,
        to: worker.id,
        taskId: link.taskId,
        relation: link.relation,
        role: link.role,
        round: link.round,
        handedBack: link.handedBack,
      };
      edges.push(edge);
      worker.incomingEdgeIds.push(edgeId);
    }
  };

  let idx = 0;
  while (idx < units.length) {
    const unit = units[idx];
    if (unit.kind === 'day') {
      trunkNodes.push({
        id: `day:${unit.day}:${trunkNodes.length}`,
        kind: 'day',
        day: unit.day,
        at: unit.at,
      });
      idx += 1;
      continue;
    }

    // Fold runs of consecutive stay_silent user clusters into one compact capsule.
    if (foldSilent && isPureSilentCluster(unit, globalMode)) {
      const run = [unit];
      let next = idx + 1;
      while (next < units.length && isPureSilentCluster(units[next], globalMode)) {
        run.push(units[next]);
        next += 1;
      }
      const firstSeq = run[0].items[0]?.seq ?? silentSeqCounter++;
      const lastSeq = run.at(-1).items.at(-1)?.seq ?? firstSeq;
      const foldId = `silent:${firstSeq}-${lastSeq}`;
      if (!expandedSilentIds.has(foldId)) {
        const allItems = run.flatMap((u) => u.items);
        const senders = [...new Set(run.map((u) => u.senderName).filter(Boolean))];
        const sources = [...new Set(allItems.map((it) => it.sourceBadge?.label).filter(Boolean))];
        const primaryItem = run.at(-1).summary.primaryItem;
        silentFoldedMessages += allItems.length;
        silentFoldGroups += 1;
        trunkNodes.push({
          id: foldId,
          kind: 'silent-fold',
          clusters: run,
          items: allItems,
          primaryItem,
          entryKey: entryKey(primaryItem),
          senders,
          sources,
          count: allItems.length,
          startAt: run[0].startAt,
          endAt: run.at(-1).endAt,
          preview: cleanPreview(allItems.at(-1)?.content?.text, 64),
        });
      } else {
        for (const silentCluster of run) pushInboundCluster(silentCluster);
      }
      idx = next;
      continue;
    }

    if (unit.kind === 'user-cluster') {
      pushInboundCluster(unit);
      idx += 1;
      continue;
    }

    if (unit.kind === 'bot') {
      const item = unit.item;
      const nodeIdx = trunkNodes.length;
      const nodeId = `out:${item.id ?? nodeIdx}`;
      const reportTasks = Array.isArray(item.reportTasks)
        ? item.reportTasks.filter((r) => r?.id).map((r) => ({
          taskId: r.id,
          round: Number(r.round) || 1,
          state: r.state || 'done',
        }))
        : [];
      const replyKind = reportTasks.length
        ? 'report'
        : item.status === 'UNCERTAIN'
          ? 'uncertain'
          : 'reply';
      const node = {
        id: nodeId,
        kind: 'outbound',
        entryKey: entryKey(item),
        entryKeys: [entryKey(item)],
        item,
        at: item.at,
        inboundSeq: item.inboundSeq ?? null,
        status: item.status,
        replyKind,
        reportTasks,
        sourceBadge: item.sourceBadge || null,
        crossChat: item.crossChat || null,
        preview: cleanPreview(item.content?.text, 112),
      };
      trunkNodes.push(node);

      for (const rep of reportTasks) {
        const worker = ensureWorker(rep.taskId, nodeIdx);
        const edgeId = `return:${worker.id}->${nodeId}:${rep.round}`;
        const edge = {
          id: edgeId,
          kind: 'return',
          from: worker.id,
          to: nodeId,
          taskId: rep.taskId,
          round: rep.round,
          state: rep.state,
        };
        edges.push(edge);
        worker.outgoingEdgeIds.push(edgeId);
      }
      idx += 1;
      continue;
    }

    idx += 1;
  }

  // Spine edges along consecutive non-day trunk nodes.
  let prevSpine = null;
  for (const node of trunkNodes) {
    if (node.kind === 'day') continue;
    if (prevSpine) {
      edges.push({
        id: `spine:${prevSpine.id}->${node.id}`,
        kind: 'spine',
        from: prevSpine.id,
        to: node.id,
        muted: prevSpine.kind === 'silent-fold' || node.kind === 'silent-fold',
      });
    }
    prevSpine = node;
  }

  // `follows` edges between Workers present on the same canvas.
  const workers = [...workerMap.values()];
  for (const worker of workers) {
    if (worker.parentId && workerMap.has(worker.parentId)) {
      const parent = workerMap.get(worker.parentId);
      const edgeId = `follows:${parent.id}->${worker.id}`;
      edges.push({
        id: edgeId,
        kind: 'follows',
        from: parent.id,
        to: worker.id,
        parentTaskId: parent.taskId,
        taskId: worker.taskId,
      });
      parent.followsEdgeIds.push(edgeId);
      worker.followsEdgeIds.push(edgeId);
    }
  }

  return {
    trunkNodes,
    workers,
    edges,
    globalMode,
    stats: {
      messageCount: (rows || []).length,
      trunkCount: trunkNodes.filter((n) => n.kind !== 'day').length,
      workerCount: workers.length,
      silentFoldedMessages,
      silentFoldGroups,
      dispatchCount: edges.filter((e) => e.kind === 'dispatch').length,
      returnCount: edges.filter((e) => e.kind === 'return').length,
      followsCount: edges.filter((e) => e.kind === 'follows').length,
      crossChatCount: trunkNodes.filter((n) => n.kind === 'outbound' && n.crossChat).length,
    },
  };
}

function estimateTrunkHeight(node, globalMode = false) {
  if (node.kind === 'day') return CANVAS_LAYOUT.dayHeight;
  if (node.kind === 'silent-fold') return CANVAS_LAYOUT.silentFoldHeight;
  const sourceExtra = globalMode && node.sourceBadge ? 24 : 0;
  if (node.kind === 'inbound') {
    return (node.workerLinks.length ? CANVAS_LAYOUT.inboundRouteHeight : CANVAS_LAYOUT.inboundHeight) + sourceExtra;
  }
  return (node.reportTasks.length || node.crossChat ? CANVAS_LAYOUT.outboundReportHeight : CANVAS_LAYOUT.outboundHeight) + sourceExtra;
}

function gapAfterTrunk(node) {
  if (node.kind === 'day') return CANVAS_LAYOUT.dayGap;
  if (node.kind === 'silent-fold') return CANVAS_LAYOUT.silentFoldGap;
  return CANVAS_LAYOUT.trunkGap;
}

/**
 * Deterministic coordinate layout for trunk nodes, Worker swimlanes, and Bezier
 * edge geometries (retained as pure geometry helper).
 */
export function layoutSessionCanvas(model, measuredHeights = null) {
  const { trunkNodes, workers, edges } = model;
  const boxes = new Map();

  let cursorY = CANVAS_LAYOUT.padTop;
  for (let i = 0; i < trunkNodes.length; i += 1) {
    const node = trunkNodes[i];
    const h = measuredHeights?.get(node.id) || estimateTrunkHeight(node, Boolean(model.globalMode));
    const w = CANVAS_LAYOUT.trunkWidth;
    const x = CANVAS_LAYOUT.padX;
    boxes.set(node.id, { id: node.id, x, y: cursorY, w, h, index: i, lane: -1 });
    cursorY += h + gapAfterTrunk(node);
  }
  const trunkBottom = Math.max(cursorY, CANVAS_LAYOUT.padTop + 120);

  const workerBaseX = CANVAS_LAYOUT.padX + CANVAS_LAYOUT.trunkWidth + CANVAS_LAYOUT.trunkWorkerGap;
  const laneStride = CANVAS_LAYOUT.workerWidth + CANVAS_LAYOUT.workerLaneGap;
  const sortedWorkers = [...workers].sort((a, b) => {
    const aIdx = a.firstDispatchIdx ?? a.firstAnchorIdx;
    const bIdx = b.firstDispatchIdx ?? b.firstAnchorIdx;
    if (aIdx !== bIdx) return aIdx - bIdx;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.taskId.localeCompare(b.taskId);
  });

  const laneBottoms = [];
  let maxWorkerRight = workerBaseX;
  let maxBottom = trunkBottom;

  for (const worker of sortedWorkers) {
    const firstNode = trunkNodes[worker.firstDispatchIdx ?? worker.firstAnchorIdx];
    const lastNode = trunkNodes[worker.lastAnchorIdx];
    const firstBox = firstNode ? boxes.get(firstNode.id) : null;
    const lastBox = lastNode ? boxes.get(lastNode.id) : null;
    const h = measuredHeights?.get(worker.id) || CANVAS_LAYOUT.workerHeight;
    let idealY = CANVAS_LAYOUT.padTop;
    if (firstBox && lastBox && lastBox !== firstBox) {
      const weight = worker.status === 'running' ? 0.88 : 0.5;
      const targetY = firstBox.y + (lastBox.y - firstBox.y) * weight;
      idealY = Math.max(CANVAS_LAYOUT.padTop, Math.round(targetY + (firstBox.h - h) * 0.25));
    } else if (firstBox) {
      idealY = Math.max(CANVAS_LAYOUT.padTop, Math.round(firstBox.y + (firstBox.h - h) * 0.25));
    }

    let chosenLane = -1;
    const parentBox = worker.parentId ? boxes.get(`worker:${worker.parentId}`) : null;
    if (parentBox) {
      const followMinY = parentBox.y + parentBox.h + CANVAS_LAYOUT.workerGap + 18;
      idealY = Math.max(idealY, followMinY);
      if ((laneBottoms[parentBox.lane] ?? -Infinity) + CANVAS_LAYOUT.workerGap <= idealY) {
        chosenLane = parentBox.lane;
      }
    }

    if (chosenLane < 0) {
      for (let lane = 0; lane < laneBottoms.length; lane += 1) {
        if (laneBottoms[lane] + CANVAS_LAYOUT.workerGap <= idealY) {
          chosenLane = lane;
          break;
        }
      }
    }

    let placedY = idealY;
    if (chosenLane < 0) {
      if (laneBottoms.length < CANVAS_LAYOUT.maxWorkerLanes) {
        chosenLane = laneBottoms.length;
      } else {
        chosenLane = 0;
        for (let lane = 1; lane < laneBottoms.length; lane += 1) {
          if (laneBottoms[lane] < laneBottoms[chosenLane]) chosenLane = lane;
        }
        placedY = Math.max(idealY, laneBottoms[chosenLane] + CANVAS_LAYOUT.workerGap);
      }
    }

    const x = workerBaseX + chosenLane * laneStride;
    boxes.set(worker.id, { id: worker.id, x, y: placedY, w: CANVAS_LAYOUT.workerWidth, h, lane: chosenLane });
    laneBottoms[chosenLane] = placedY + h;
    maxWorkerRight = Math.max(maxWorkerRight, x + CANVAS_LAYOUT.workerWidth);
    maxBottom = Math.max(maxBottom, placedY + h);
  }

  const outCounts = new Map();
  const inCounts = new Map();
  for (const edge of edges) {
    if (edge.kind === 'dispatch' || edge.kind === 'return') {
      outCounts.set(`${edge.kind}:${edge.from}`, (outCounts.get(`${edge.kind}:${edge.from}`) || 0) + 1);
      inCounts.set(`${edge.kind}:${edge.to}`, (inCounts.get(`${edge.kind}:${edge.to}`) || 0) + 1);
    }
  }
  const outSeen = new Map();
  const inSeen = new Map();
  const nextSlot = (map, counts, key) => {
    const idxSlot = map.get(key) || 0;
    map.set(key, idxSlot + 1);
    const total = counts.get(key) || 1;
    return { index: idxSlot, total };
  };

  const edgePaths = [];
  for (const edge of edges) {
    const from = boxes.get(edge.from);
    const to = boxes.get(edge.to);
    if (!from || !to) continue;

    if (edge.kind === 'spine') {
      const x = Math.round(from.x + from.w / 2);
      const y1 = from.y + from.h;
      const y2 = to.y;
      if (y2 <= y1) continue;
      edgePaths.push({
        edge,
        d: `M ${x} ${y1} L ${x} ${y2}`,
        labelPos: null,
      });
      continue;
    }

    if (edge.kind === 'dispatch') {
      const oSlot = nextSlot(outSeen, outCounts, `dispatch:${edge.from}`);
      const iSlot = nextSlot(inSeen, inCounts, `dispatch:${edge.to}`);
      const x1 = from.x + from.w;
      const y1 = Math.round(from.y + from.h * (0.34 + 0.32 * ((oSlot.index + 0.5) / oSlot.total)));
      const x2 = to.x;
      const y2 = Math.round(to.y + to.h * (0.20 + 0.28 * ((iSlot.index + 0.5) / iSlot.total)));
      const spanX = Math.max(52, (x2 - x1) * 0.48);
      const cx1 = Math.round(x1 + spanX);
      const cx2 = Math.round(x2 - spanX);
      const labelPos = evalCubicBezier(x1, y1, cx1, y1, cx2, y2, x2, y2, 0.46);
      edgePaths.push({
        edge,
        d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`,
        labelPos,
      });
      continue;
    }

    if (edge.kind === 'return') {
      const oSlot = nextSlot(outSeen, outCounts, `return:${edge.from}`);
      const iSlot = nextSlot(inSeen, inCounts, `return:${edge.to}`);
      const x1 = from.x;
      const y1 = Math.round(from.y + from.h * (0.66 + 0.22 * ((oSlot.index + 0.5) / oSlot.total)));
      const x2 = to.x + to.w;
      const y2 = Math.round(to.y + to.h * (0.42 + 0.26 * ((iSlot.index + 0.5) / iSlot.total)));
      const spanX = Math.max(56, Math.abs(x1 - x2) * 0.50);
      const cx1 = Math.round(x1 - spanX);
      const cx2 = Math.round(x2 + spanX);
      const labelPos = evalCubicBezier(x1, y1, cx1, y1, cx2, y2, x2, y2, 0.52);
      edgePaths.push({
        edge,
        d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`,
        labelPos,
      });
      continue;
    }

    if (edge.kind === 'follows') {
      if (from.lane === to.lane && to.y >= from.y + from.h) {
        const x = Math.round(from.x + from.w / 2);
        const y1 = from.y + from.h;
        const y2 = to.y;
        const midY = Math.round((y1 + y2) / 2);
        edgePaths.push({
          edge,
          d: `M ${x} ${y1} L ${x} ${y2}`,
          labelPos: { x, y: midY },
        });
      } else {
        const x1 = from.x + from.w;
        const y1 = Math.round(from.y + from.h * 0.55);
        const x2 = to.x + to.w / 2;
        const y2 = to.y;
        const cx1 = Math.round(x1 + 36);
        const cy2 = Math.round(y2 - 36);
        const labelPos = evalCubicBezier(x1, y1, cx1, y1, x2, cy2, x2, y2, 0.5);
        edgePaths.push({
          edge,
          d: `M ${x1} ${y1} C ${cx1} ${y1}, ${x2} ${cy2}, ${x2} ${y2}`,
          labelPos,
        });
      }
    }
  }

  const width = Math.max(
    CANVAS_LAYOUT.padX * 2 + CANVAS_LAYOUT.trunkWidth,
    workers.length ? maxWorkerRight + CANVAS_LAYOUT.padX : CANVAS_LAYOUT.padX * 2 + CANVAS_LAYOUT.trunkWidth,
  );
  const height = maxBottom + CANVAS_LAYOUT.padBottom;

  return {
    boxes,
    edgePaths,
    width,
    height,
    laneCount: laneBottoms.length,
  };
}

function evalCubicBezier(x0, y0, x1, y1, x2, y2, x3, y3, tVal) {
  const u = 1 - tVal;
  const tt = tVal * tVal;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * tVal;
  return {
    x: Math.round(uuu * x0 + 3 * uu * tVal * x1 + 3 * u * tt * x2 + ttt * x3),
    y: Math.round(uuu * y0 + 3 * uu * tVal * y1 + 3 * u * tt * y2 + ttt * y3),
  };
}

function readHashCanvasStyle() {
  try {
    const hash = String(globalThis.location?.hash || '');
    const qIdx = hash.indexOf('?');
    if (qIdx < 0) return null;
    const params = new URLSearchParams(hash.slice(qIdx + 1));
    const val = params.get('style');
    return val === 'causal' || val === 'gantt' ? val : null;
  } catch {
    return null;
  }
}

function readInitialCanvasStyle() {
  const fromHash = readHashCanvasStyle();
  if (fromHash) return fromHash;
  const stored = canvasStore.getItem(CANVAS_STYLE_KEY);
  return stored === 'causal' ? 'causal' : 'gantt';
}

/**
 * Creates the interactive canvas stage for `#/router-review` and `#/activity/canvas`:
 *   - Default (`causal`): 3-column User-Spine + Rightward Causal Canvas
 *   - Secondary (`gantt`): Streamlined Swimlane Timeline with trigger-message derivation lines
 */
export function createSessionCanvas({
  h,
  createSelect,
  makeAvatar,
  runtimeLabel = (id) => id || '—',
  initialStyle = null,
  hideStyleSwitcher = false,
  hideStyleBar = false,
  onSelectMessage,
  onSelectTask,
  onLoadOlder,
  onExpandChange,
}) {
  const stage = h('div', {
    class: 'conv-canvas-stage',
    role: 'region',
    'aria-label': t("会话拓扑画布"),
    hidden: true,
  });

  let canvasStyle = (initialStyle === 'gantt' || initialStyle === 'causal')
    ? initialStyle
    : readInitialCanvasStyle();
  let currentModel = null;
  let fullWorkers = [];
  let fullWorkersById = new Map();
  let selectedTaskFilter = null;
  let lastTaskFilterOptsKey = '';
  let ganttNeedsRangeReset = false;
  let currentActiveKey = null;
  let currentFocusTaskId = null;
  let foldSilent = true;
  const expandedSilentIds = new Set();
  let lastRenderArgs = null;
  let olderHasMore = false;
  let olderLoading = false;
  let needsInitialFrame = true;

  const causalBtn = h('button', {
    type: 'button',
    class: 'conv-style-btn',
    'data-canvas-style': 'causal',
    onclick: () => setCanvasStyle('causal'),
  }, t("画布"));

  const ganttBtn = h('button', {
    type: 'button',
    class: 'conv-style-btn',
    'data-canvas-style': 'gantt',
    onclick: () => setCanvasStyle('gantt'),
  }, t("泳道图"));

  const styleSwitcher = h('div', {
    class: 'conv-style-seg',
    role: 'group',
    'aria-label': t("画布布局模式"),
  }, causalBtn, ganttBtn);

  function taskStatusMeta(status) {
    if (status === 'running') return { tone: 'info', label: t("进行中") };
    if (status === 'waiting') return { tone: 'warn', label: t("等待回复") };
    if (status === 'done') return { tone: 'ok', label: t("已完成") };
    if (status === 'blocked') return { tone: 'bad', label: t("受阻") };
    if (status === 'failed') return { tone: 'bad', label: t("失败") };
    return { tone: '', label: t("已结束") };
  }

  const taskFilterControl = createSelect
    ? createSelect({
      label: t("按任务筛选画布"),
      options: [['', t("全部任务 ({0})", 0)]],
      value: '',
      className: 'select-sm conv-task-filter-select',
      iconFor: (taskId) => {
        if (!taskId) return null;
        const w = fullWorkersById.get(taskId);
        const { tone } = taskStatusMeta(w?.status);
        return h('span', { class: tone ? `dot ${tone}` : 'dot', 'aria-hidden': 'true' });
      },
      onChange: (val) => setTaskFilter(val || null),
    })
    : null;
  const taskFilterEl = taskFilterControl
    ? taskFilterControl.el
    : h('div', { class: 'ui-select select-sm conv-task-filter-select', hidden: true });
  taskFilterEl.hidden = true;

  const taskFilterClear = h('button', {
    type: 'button',
    class: 'conv-task-filter-clear num',
    hidden: true,
    title: t("清除任务筛选，显示全部"),
    onclick: () => setTaskFilter(null),
  });

  const styleSummary = h('span', { class: 'conv-style-summary num' });

  const styleBar = hideStyleBar
    ? null
    : h('div', { class: 'conv-canvas-stylebar' },
      h('div', { class: 'conv-style-left' }, hideStyleSwitcher ? null : styleSwitcher, taskFilterEl, taskFilterClear),
      styleSummary);

  const causalView = createCausalCanvasView({
    h,
    makeAvatar,
    runtimeLabel,
    onSelectMessage,
    onSelectTask,
    onLoadOlder,
    onToggleSilentFold: () => {
      if (foldSilent && expandedSilentIds.size === 0) {
        foldSilent = false;
      } else {
        foldSilent = true;
        expandedSilentIds.clear();
      }
      if (lastRenderArgs) render({ ...lastRenderArgs, resetFrame: false });
    },
    onExpandSilentId: (id) => {
      expandedSilentIds.add(id);
      onExpandChange?.();
      if (lastRenderArgs) render({ ...lastRenderArgs, resetFrame: false });
    },
  });

  const ganttView = createGanttView({
    h,
    runtimeLabel,
    onSelectMessage,
    onSelectTask,
    onLoadOlder,
    onFilterTask: (taskId) => setTaskFilter(taskId),
  });

  const bodyWrap = h('div', { class: 'conv-canvas-body' }, causalView.el, ganttView.el);
  if (styleBar) stage.append(styleBar, bodyWrap);
  else stage.append(bodyWrap);

  function syncStyleUI() {
    stage.dataset.canvasStyle = canvasStyle;
    causalBtn.classList.toggle('active', canvasStyle === 'causal');
    causalBtn.setAttribute('aria-pressed', String(canvasStyle === 'causal'));
    ganttBtn.classList.toggle('active', canvasStyle === 'gantt');
    ganttBtn.setAttribute('aria-pressed', String(canvasStyle === 'gantt'));
    causalView.el.hidden = canvasStyle !== 'causal';
    ganttView.el.hidden = canvasStyle !== 'gantt';
  }

  function syncTaskFilterUI() {
    if (!fullWorkers.length || !taskFilterControl) {
      taskFilterEl.hidden = true;
      taskFilterClear.hidden = true;
      return;
    }
    taskFilterEl.hidden = false;
    const sorted = [...fullWorkers].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    fullWorkersById = new Map(sorted.map((w) => [w.taskId, w]));

    const optsKey = sorted.map((w) => `${w.taskId}:${w.status}:${w.rounds}:${w.title}`).join('|');
    const desiredVal = selectedTaskFilter || '';
    if (optsKey !== lastTaskFilterOptsKey) {
      lastTaskFilterOptsKey = optsKey;
      const opts = [
        ['', t("全部任务 ({0})", sorted.length)],
        ...sorted.map((w) => {
          const title = cleanPreview(w.title, 36);
          const meta = taskStatusMeta(w.status);
          const roundCount = Math.max(1, Number(w.rounds) || (w.roundSpans?.length || 1));
          const roundHint = roundCount > 1 ? t("{0} 轮", roundCount) : t("1 轮");
          const hint = [meta.label, roundHint].filter(Boolean).join(' · ');
          const label = [w.taskId, title].filter(Boolean).join(' · ');
          return [w.taskId, label, { hint }];
        }),
      ];
      taskFilterControl.setOptions(opts, desiredVal);
    } else if (taskFilterControl.value !== desiredVal) {
      taskFilterControl.setValue(desiredVal);
    }

    taskFilterEl.classList.toggle('is-filtered', Boolean(selectedTaskFilter));

    if (selectedTaskFilter) {
      taskFilterClear.hidden = false;
      taskFilterClear.textContent = t("只看 {0} ×", selectedTaskFilter);
    } else {
      taskFilterClear.hidden = true;
    }
  }

  function setTaskFilter(taskId) {
    const next = taskId ? String(taskId) : null;
    if (selectedTaskFilter === next) return;
    selectedTaskFilter = next;
    if (lastRenderArgs) {
      render({ ...lastRenderArgs, resetFrame: false, _filterChanged: true });
    }
  }

  function activeFilteredRows() {
    const args = lastRenderArgs || {};
    const rows = args.rows || [];
    if (!selectedTaskFilter) return rows;
    return filterCanvasRowsByTask(rows, selectedTaskFilter, args.isBot);
  }

  function renderSubView(resetView = false, resetGanttRange = false) {
    const args = lastRenderArgs || {};
    const filteredRows = activeFilteredRows();
    if (canvasStyle === 'causal') {
      causalView.render({
        rows: filteredRows,
        tasks: args.tasks || {},
        person: args.person,
        isBot: args.isBot,
        dayOf: args.dayOf,
        isP2p: Boolean(args.isP2p),
        globalMode: Boolean(args.globalMode),
        activeKey: currentActiveKey,
        focusTaskId: currentFocusTaskId,
        hasOlder: olderHasMore,
        loadingOlder: olderLoading,
        foldSilent,
        expandedSilentIds,
        emptyText: selectedTaskFilter
          ? t("已加载范围内暂无 {0} 的相关消息，可点击上方“加载更早消息”", selectedTaskFilter)
          : (args.emptyText || t("暂无消息")),
        resetFrame: resetView,
      });
    } else {
      const doResetRange = Boolean(resetGanttRange || ganttNeedsRangeReset);
      if (doResetRange) ganttNeedsRangeReset = false;
      ganttView.render({
        model: currentModel,
        focusTaskId: currentFocusTaskId,
        hasOlder: olderHasMore,
        loadingOlder: olderLoading,
        emptyText: selectedTaskFilter
          ? t("已加载范围内暂无 {0} 的相关记录，可点击上方“加载更早消息”", selectedTaskFilter)
          : (args.emptyText || t("暂无消息")),
        scrollToBottom: resetView,
        resetRange: doResetRange,
        filteredTaskId: selectedTaskFilter,
      });
    }
  }

  function setCanvasStyle(nextStyle) {
    const normalized = nextStyle === 'gantt' ? 'gantt' : 'causal';
    if (canvasStyle === normalized) {
      syncStyleUI();
      return;
    }
    canvasStyle = normalized;
    canvasStore.setItem(CANVAS_STYLE_KEY, canvasStyle);
    syncStyleUI();
    renderSubView(true, false);
    if (!stage.hidden && canvasStyle === 'causal') causalView.onShow();
  }

  syncStyleUI();

  function render(args) {
    lastRenderArgs = args;
    const {
      rows = [],
      tasks = {},
      person,
      isBot,
      dayOf,
      globalMode = false,
      activeKey = null,
      focusTaskId = null,
      hasOlder = false,
      loadingOlder = false,
      resetFrame = false,
      _filterChanged = false,
    } = args;

    const hashStyle = readHashCanvasStyle();
    if (hashStyle && hashStyle !== canvasStyle) {
      canvasStyle = hashStyle;
    }

    currentActiveKey = activeKey;
    if (focusTaskId !== undefined) currentFocusTaskId = focusTaskId;
    if (resetFrame) {
      needsInitialFrame = true;
      expandedSilentIds.clear();
    }

    const fullModel = rows.length
      ? buildSessionCanvasModel(rows, tasks, {
        person,
        isBot,
        dayOf,
        foldSilent,
        globalMode,
        expandedSilentIds,
      })
      : null;

    fullWorkers = fullModel?.workers || [];
    if (selectedTaskFilter && !fullWorkers.some((w) => w.taskId === selectedTaskFilter)) {
      selectedTaskFilter = null;
      ganttNeedsRangeReset = true;
    }
    if (_filterChanged) {
      ganttNeedsRangeReset = true;
    }

    const filteredRows = selectedTaskFilter
      ? filterCanvasRowsByTask(rows, selectedTaskFilter, isBot)
      : rows;

    currentModel = selectedTaskFilter
      ? (filteredRows.length
        ? buildSessionCanvasModel(filteredRows, tasks, {
          person,
          isBot,
          dayOf,
          foldSilent: false,
          globalMode,
          expandedSilentIds,
        })
        : null)
      : fullModel;

    syncTaskFilterUI();

    if (currentModel) {
      const s = currentModel.stats;
      if (selectedTaskFilter) {
        styleSummary.textContent = t("已筛选 {0} · {1} 条关联记录", selectedTaskFilter, s.messageCount);
      } else {
        styleSummary.textContent = globalMode
          ? (s.workerCount
            ? t("全局画布 · {0} 条动态 · {1} 个 Worker", s.messageCount, s.workerCount)
            : t("全局画布 · {0} 条动态", s.messageCount))
          : (s.workerCount
            ? t("会话画布 · {0} 条消息 · {1} 个 Worker", s.messageCount, s.workerCount)
            : t("会话画布 · {0} 条消息", s.messageCount));
      }
    } else {
      styleSummary.textContent = '';
    }

    setOlderState(hasOlder, loadingOlder);
    syncStyleUI();
    const shouldReset = (needsInitialFrame || _filterChanged) && !stage.hidden;
    if (needsInitialFrame && !stage.hidden) needsInitialFrame = false;
    renderSubView(shouldReset, Boolean(_filterChanged));
  }

  function setSelection(activeKey, focusTaskId = currentFocusTaskId) {
    currentActiveKey = activeKey;
    currentFocusTaskId = focusTaskId;
    causalView.setSelection(activeKey, focusTaskId);
    ganttView.setSelection(activeKey, focusTaskId);
  }

  function setVisible(visible) {
    stage.hidden = !visible;
    if (visible && lastRenderArgs) {
      const shouldReset = needsInitialFrame;
      if (shouldReset) needsInitialFrame = false;
      renderSubView(shouldReset);
      if (canvasStyle === 'causal') causalView.onShow();
    }
  }

  function setOlderState(hasOlder, loadingOlder) {
    olderHasMore = Boolean(hasOlder);
    olderLoading = Boolean(loadingOlder);
    causalView.setOlderState(olderHasMore, olderLoading);
    ganttView.setOlderState(olderHasMore, olderLoading);
  }

  function destroy() {
    causalView.destroy();
    ganttView.destroy();
  }

  return {
    el: stage,
    taskFilterEl,
    taskFilterClearEl: taskFilterClear,
    summaryEl: styleSummary,
    render,
    setVisible,
    setSelection,
    setOlderState,
    setCanvasStyle,
    getCanvasStyle: () => canvasStyle,
    setTaskFilter,
    getTaskFilter: () => selectedTaskFilter,
    fitToView: () => { if (canvasStyle === 'causal') causalView.fitToView(); },
    focusLatest: () => {
      if (canvasStyle === 'causal') causalView.focusLatest();
      else renderSubView(true);
    },
    focusTask: (taskId) => {
      if (selectedTaskFilter && selectedTaskFilter !== taskId) {
        setTaskFilter(null);
      }
      currentFocusTaskId = taskId;
      causalView.setSelection(currentActiveKey, taskId);
      ganttView.setSelection(currentActiveKey, taskId);
      return canvasStyle === 'causal' ? causalView.focusTask(taskId) : true;
    },
    destroy,
  };
}
