// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// User-Spine + Rightward Causal Flow Canvas for SuperAgent Console:
//   Col 0 (Left Spine):  Pure user messages & external events (with covers & silent folding)
//   Col 1 (Decision):    Rightward AI decision per input — Direct Reply, Silent capsule,
//                        Reaction capsule, or per-round Worker card (+ compact ack strip)
//   Col 2 (Closure):     Worker final report reply card aligned on the same horizontal row
//   Cross-row rails:     Subtle dashed vertical continuity lines linking same-task rounds
//                        (R1 -> R2 -> R3) and follows chains without flying curves.

import { language, localized, t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const CAUSAL_LAYOUT = Object.freeze({
  padX: 48,
  padTop: 88,
  padBottom: 88,
  col0W: 304,
  gap01: 118,
  col1W: 326,
  gap12: 96,
  col2W: 312,
  dayHeight: 28,
  dayGap: 14,
  rowGap: 22,
  silentRowGap: 12,
  stackGap: 10,
  inputCardH: 96,
  compactInputH: 74,
  silentFoldH: 46,
  replyCardH: 98,
  ackCardH: 66,
  workerCardH: 128,
  capsuleH: 46,
  minScale: 0.4,
  maxScale: 1.55,
});

const WORKER_STATUS_META = localized(() => ({
  running: { label: t("进行中"), tone: 'info' },
  waiting: { label: t("等待回复"), tone: 'warn' },
  done: { label: t("已完成"), tone: 'ok' },
  blocked: { label: t("受阻"), tone: 'bad' },
  failed: { label: t("失败"), tone: 'bad' },
  dropped: { label: t("无需处理"), tone: 'muted' },
  stopped: { label: t("已停止"), tone: 'muted' },
}));

const SOURCE_KIND_LABELS = localized(() => ({
  group: t("群聊"),
  p2p: t("私聊"),
  timer: t("定时"),
  other: t("渠道"),
}));

function formatClock(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleTimeString(language === 'zh' ? 'zh-CN' : 'en', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h${remMin}m` : `${hr}h`;
}

function cleanText(text, limit = 108) {
  const flat = String(text ?? '')
    .replace(/\[[^\]]*(?:image_key|file_key|audio_key|video_key)=[^\]]*\]/gi, `[${t("附件")}]`)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

function shortSilentReason(raw) {
  const s = cleanText(raw, 44);
  if (!s) return t("无需回复");
  return s;
}

function entryKey(item) {
  return item.source + ':' + (item.seq ?? item.id);
}

function relationPriority(rel) {
  if (rel === 'create') return 3;
  if (rel === 'reopen') return 2;
  return 1;
}

function extractWorkerLinks(items, tasksById) {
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

function resolveCoveredTargetSeq(item, inboundSeqSet) {
  if (item.coveredBySeq != null && inboundSeqSet.has(item.coveredBySeq)) {
    return item.coveredBySeq;
  }
  if (typeof item.coveredBy === 'string') {
    const m = /^seq:(\d+)$/.exec(item.coveredBy);
    if (m) {
      const target = Number(m[1]);
      if (inboundSeqSet.has(target) && target !== item.seq) return target;
    }
  }
  return null;
}

function isPureSilentInbound(item, links, directReplies) {
  if (links.length > 0 || directReplies.length > 0) return false;
  if (item.decisionHint === 'reaction') return false;
  if (item.ledger === 'silent') return true;
  return false;
}

function findRoundSpan(meta, round) {
  const spans = Array.isArray(meta?.roundSpans) ? meta.roundSpans : [];
  return spans.find((s) => Number(s.round) === Number(round)) || null;
}

/**
 * Pure causal graph builder:
 * Separates user inputs (Col 0) from AI decisions / Worker rounds (Col 1) and
 * Worker final report replies (Col 2), handles many-to-one `covers` batches,
 * consecutive silent folding, per-round Worker nodes with vertical continuity
 * chains, and `follows` task handoffs.
 */
export function buildCausalCanvasModel(rows, tasksMap = {}, {
  person = (item) => item?.sender || item?.senderId || 'unknown',
  isBot = (item) => item?.source === 'outbox',
  dayOf = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : ''),
  foldSilent = true,
  globalMode = false,
  expandedSilentIds = new Set(),
} = {}) {
  const tasksById = tasksMap instanceof Map ? Object.fromEntries(tasksMap) : (tasksMap || {});
  const allRows = [...(rows || [])].sort((a, b) => {
    const dt = (a.at || 0) - (b.at || 0);
    if (dt !== 0) return dt;
    const aBot = isBot(a) ? 1 : 0;
    const bBot = isBot(b) ? 1 : 0;
    if (aBot !== bBot) return aBot - bBot;
    return Number(a.seq ?? a.id ?? 0) - Number(b.seq ?? b.id ?? 0);
  });

  const inbounds = [];
  const outbounds = [];
  for (const item of allRows) {
    if (isBot(item)) outbounds.push(item);
    else inbounds.push(item);
  }

  const inboundSeqSet = new Set(inbounds.map((it) => it.seq).filter((s) => s != null));

  // Partition outbound replies into:
  //   1. Worker report returns (keyed by taskId:round and taskId fallback)
  //   2. Direct / ack replies bound to inboundSeq
  //   3. Unmatched standalone replies (fallback proximity or proactive)
  const reportByTaskRound = new Map();
  const reportByTask = new Map();
  const directByInboundSeq = new Map();
  const matchedOutboxIds = new Set();

  for (const out of outbounds) {
    const outKey = entryKey(out);
    const reports = Array.isArray(out.reportTasks) ? out.reportTasks.filter((r) => r?.id) : [];
    if (reports.length) {
      for (const rep of reports) {
        const round = Number(rep.round) || 1;
        const trKey = `${rep.id}:${round}`;
        if (!reportByTaskRound.has(trKey)) reportByTaskRound.set(trKey, []);
        reportByTaskRound.get(trKey).push({ item: out, rep, outKey });
        if (!reportByTask.has(rep.id)) reportByTask.set(rep.id, []);
        reportByTask.get(rep.id).push({ item: out, rep, outKey });
      }
      continue;
    }
    if (out.inboundSeq != null && inboundSeqSet.has(out.inboundSeq)) {
      if (!directByInboundSeq.has(out.inboundSeq)) directByInboundSeq.set(out.inboundSeq, []);
      directByInboundSeq.get(out.inboundSeq).push({ item: out, outKey });
      matchedOutboxIds.add(outKey);
    }
  }

  // Build `covers` batch groups: map target anchor seq -> list of covered inbound items
  const coveredChildrenByTarget = new Map();
  const coveredSeqSet = new Set();
  for (const item of inbounds) {
    const targetSeq = resolveCoveredTargetSeq(item, inboundSeqSet);
    if (targetSeq != null) {
      if (!coveredChildrenByTarget.has(targetSeq)) coveredChildrenByTarget.set(targetSeq, []);
      coveredChildrenByTarget.get(targetSeq).push(item);
      coveredSeqSet.add(item.seq);
    }
  }

  // Assemble chronological base events (each anchor inbound + its covered siblings)
  const rawUnits = [];
  for (const item of inbounds) {
    if (coveredSeqSet.has(item.seq)) continue;
    const coveredSiblings = coveredChildrenByTarget.get(item.seq) || [];
    const groupItems = [...coveredSiblings, item].sort((a, b) => (a.at || 0) - (b.at || 0) || (a.seq ?? 0) - (b.seq ?? 0));
    const links = extractWorkerLinks(groupItems, tasksById);
    const directReplies = [];
    for (const gi of groupItems) {
      const list = directByInboundSeq.get(gi.seq) || [];
      for (const rec of list) {
        if (!directReplies.some((r) => r.outKey === rec.outKey)) directReplies.push(rec);
      }
    }
    const pureSilent = groupItems.every((gi) => isPureSilentInbound(gi, links, directReplies));
    const silentReason = item.silentReason
      || groupItems.find((gi) => gi.silentReason)?.silentReason
      || null;
    rawUnits.push({
      kind: 'input-group',
      anchor: item,
      items: groupItems,
      isCoveredBatch: coveredSiblings.length > 0,
      at: groupItems[0].at || item.at,
      endAt: groupItems.at(-1).at || item.at,
      links,
      directReplies,
      pureSilent,
      silentReason,
    });
  }

  // Merge rapid consecutive pure-silent messages when foldSilent is active
  const causalRows = [];
  const edges = [];
  const workerRoundNodesByTask = new Map();
  const workerRoundNodeByKey = new Map();
  const allWorkerTaskIds = new Set();
  const usedReportOutKeys = new Set();
  let silentFoldedMessages = 0;
  let silentFoldGroups = 0;
  let lastDay = null;
  let rowCounter = 0;

  const pushDayIfNeeded = (ms) => {
    const day = dayOf(ms);
    if (day && day !== lastDay) {
      lastDay = day;
      causalRows.push({
        id: `day:${day}:${causalRows.length}`,
        kind: 'day',
        day,
        at: ms,
      });
    }
  };

  const makeInputCard = (item, compact = false, coveredRole = false) => ({
    id: `in:${item.seq ?? rowCounter++}`,
    kind: 'input',
    compact,
    coveredRole,
    entryKey: entryKey(item),
    entryKeys: [entryKey(item)],
    item,
    senderName: person(item),
    senderId: item.senderId || person(item),
    sourceBadge: item.sourceBadge || null,
    at: item.at,
    preview: cleanText(item.content?.text, compact ? 76 : 108),
  });

  const pushActiveUnit = (unit) => {
    pushDayIfNeeded(unit.at);
    const rIdx = causalRows.length;
    const rowId = `row:${unit.anchor.seq ?? rIdx}`;

    // Col 0: user input card(s). If `covers` batch has <= 4 items, show each card so
    // many-to-one arrows visibly converge onto the single Col 1 decision!
    const col0 = [];
    if (unit.isCoveredBatch) {
      const visibleItems = unit.items.slice(0, 4);
      const hiddenCount = unit.items.length - visibleItems.length;
      for (let i = 0; i < visibleItems.length; i += 1) {
        const it = visibleItems[i];
        const card = makeInputCard(it, true, it.seq !== unit.anchor.seq);
        if (i === visibleItems.length - 1 && hiddenCount > 0) {
          card.extraCount = hiddenCount;
        }
        col0.push(card);
      }
    } else {
      const card = makeInputCard(unit.anchor, unit.pureSilent, false);
      col0.push(card);
    }

    const col1 = [];
    const col2 = [];
    const rowTaskIds = new Set();

    if (unit.links.length > 0) {
      // Optional immediate ack reply sits cleanly as a compact strip in Col 1 above the Worker(s)
      for (const rec of unit.directReplies) {
        const ackId = `ack:${rec.outKey}`;
        col1.push({
          id: ackId,
          kind: 'ack',
          entryKey: rec.outKey,
          item: rec.item,
          at: rec.item.at,
          preview: cleanText(rec.item.content?.text, 78),
          crossChat: rec.item.crossChat || null,
        });
        for (const inCard of col0) {
          edges.push({
            id: `e:${inCard.id}->${ackId}`,
            kind: 'ack',
            from: inCard.id,
            to: ackId,
            label: '',
            rowId,
          });
        }
      }

      // Per-round Worker node(s) in Col 1 + their Col 2 report return card(s).
      // Deduplicate by (taskId, round): subsequent follow-ups in the same round converge onto
      // the single existing round card instead of repeating identical Worker cards.
      for (const link of unit.links) {
        const trKey = `${link.taskId}:${link.round}`;
        const existingWr = workerRoundNodeByKey.get(trKey);
        if (existingWr) {
          existingWr.followUpCount = (existingWr.followUpCount || 0) + 1;
          rowTaskIds.add(link.taskId);
          allWorkerTaskIds.add(link.taskId);
          // If this follow-up had no immediate ack card in Col 1, show a slim reference capsule
          if (!unit.directReplies.length) {
            const refId = `wref:${link.taskId}:r${link.round}:${rIdx}`;
            col1.push({
              id: refId,
              kind: 'worker-followup-ref',
              taskId: link.taskId,
              round: link.round,
              targetWorkerId: existingWr.id,
              rowId,
            });
            for (const inCard of col0) {
              edges.push({
                id: `e:${inCard.id}->${refId}`,
                kind: 'dispatch',
                relation: 'route',
                role: link.role,
                from: inCard.id,
                to: refId,
                taskId: link.taskId,
                label: t("追加 {0}", link.taskId),
                rowId,
              });
            }
          } else {
            for (const inCard of col0) {
              edges.push({
                id: `e:${inCard.id}->${existingWr.id}:${rIdx}`,
                kind: 'followup-link',
                relation: 'route',
                role: link.role,
                from: inCard.id,
                to: existingWr.id,
                taskId: link.taskId,
                label: t("追加 {0} R{1}", link.taskId, link.round),
                rowId,
              });
            }
          }
          continue;
        }

        const meta = tasksById[link.taskId] || null;
        const roundSpan = findRoundSpan(meta, link.round);
        const nowMs = Date.now();
        let roundDurMs = 0;
        let roundStatus = meta?.status || 'done';
        if (roundSpan?.openedAt) {
          const isThisRoundRunning = !roundSpan.endedAt && meta?.status === 'running';
          const endMs = roundSpan.endedAt || (isThisRoundRunning ? nowMs : roundSpan.openedAt);
          roundDurMs = Math.max(0, endMs - roundSpan.openedAt);
          roundStatus = isThisRoundRunning
            ? 'running'
            : (roundSpan.outcome || (roundSpan.endedAt ? 'done' : meta?.status || 'done'));
        } else if (meta?.createdAt) {
          const endMs = meta.endedAt || (meta.status === 'running' ? nowMs : meta.updatedAt) || meta.createdAt;
          roundDurMs = Math.max(0, endMs - meta.createdAt);
        }

        const wrId = `wr:${link.taskId}:r${link.round}:${rIdx}`;
        const wrNode = {
          id: wrId,
          kind: 'worker-round',
          taskId: link.taskId,
          round: link.round,
          relation: link.relation,
          role: link.role,
          title: meta?.title || link.taskId,
          status: roundStatus,
          taskStatus: meta?.status || 'done',
          totalRounds: Number(meta?.rounds) || link.round,
          turns: Number(meta?.turns) || 0,
          parentId: meta?.parentId || null,
          runtime: meta?.runtime || null,
          summary: meta?.summary || '',
          question: meta?.question || '',
          durationMs: roundDurMs,
          openedAt: roundSpan?.openedAt ?? meta?.createdAt ?? unit.at,
          endedAt: roundSpan?.endedAt ?? meta?.endedAt ?? null,
          followUpCount: 0,
          rowId,
        };
        col1.push(wrNode);
        workerRoundNodeByKey.set(trKey, wrNode);
        rowTaskIds.add(link.taskId);
        allWorkerTaskIds.add(link.taskId);

        if (!workerRoundNodesByTask.has(link.taskId)) workerRoundNodesByTask.set(link.taskId, []);
        workerRoundNodesByTask.get(link.taskId).push(wrNode);

        for (const inCard of col0) {
          const isAnchor = inCard.item.seq === unit.anchor.seq;
          const label = !isAnchor && unit.isCoveredBatch
            ? t("合并")
            : link.relation === 'create'
              ? t("派生 {0}", link.taskId)
              : link.relation === 'reopen'
                ? t("重开 {0} R{1}", link.taskId, link.round)
                : link.role === 'context'
                  ? t("补充背景")
                  : t("追加 {0}", link.taskId);
          edges.push({
            id: `e:${inCard.id}->${wrId}`,
            kind: 'dispatch',
            relation: link.relation,
            role: link.role,
            from: inCard.id,
            to: wrId,
            taskId: link.taskId,
            label,
            rowId,
          });
        }

        // Attach matching Col 2 report return reply(s) for this (taskId, round)
        const matchedReports = (reportByTaskRound.get(trKey) || []).filter((r) => !usedReportOutKeys.has(r.outKey));
        for (const rec of matchedReports) {
          usedReportOutKeys.add(rec.outKey);
          matchedOutboxIds.add(rec.outKey);
          const retId = `ret:${rec.outKey}:${link.taskId}`;
          col2.push({
            id: retId,
            kind: 'return-reply',
            entryKey: rec.outKey,
            item: rec.item,
            taskId: link.taskId,
            round: link.round,
            state: rec.rep.state || 'done',
            at: rec.item.at,
            preview: cleanText(rec.item.content?.text, 118),
            crossChat: rec.item.crossChat || null,
            sourceBadge: rec.item.sourceBadge || null,
            parentWorkerId: wrId,
            rowId,
          });
          const retLabel = rec.rep.state === 'needs_user' || rec.rep.state === 'waiting'
            ? t("提问汇回")
            : (rec.rep.state === 'failed' || rec.rep.state === 'blocked')
              ? t("异常汇回")
              : link.round > 1
                ? t("R{0} 汇回", link.round)
                : t("结单汇回");
          edges.push({
            id: `e:${wrId}->${retId}`,
            kind: 'return',
            state: rec.rep.state || 'done',
            from: wrId,
            to: retId,
            taskId: link.taskId,
            label: retLabel,
            rowId,
          });
        }
      }
    } else if (unit.directReplies.length > 0) {
      for (const rec of unit.directReplies) {
        const repId = `rep:${rec.outKey}`;
        const replyKind = rec.item.status === 'UNCERTAIN' ? 'uncertain' : 'reply';
        col1.push({
          id: repId,
          kind: 'direct-reply',
          replyKind,
          entryKey: rec.outKey,
          item: rec.item,
          at: rec.item.at,
          preview: cleanText(rec.item.content?.text, 118),
          crossChat: rec.item.crossChat || null,
          sourceBadge: rec.item.sourceBadge || null,
          rowId,
        });
        for (const inCard of col0) {
          const isAnchor = inCard.item.seq === unit.anchor.seq;
          edges.push({
            id: `e:${inCard.id}->${repId}`,
            kind: 'reply',
            from: inCard.id,
            to: repId,
            label: !isAnchor && unit.isCoveredBatch ? t("合并") : t("Router 回复"),
            rowId,
          });
        }
      }
    } else if (unit.anchor.decisionHint === 'reaction') {
      const reactId = `react:${unit.anchor.seq ?? rIdx}`;
      col1.push({
        id: reactId,
        kind: 'reaction',
        entryKey: entryKey(unit.anchor),
        item: unit.anchor,
        at: unit.anchor.at,
        rowId,
      });
      for (const inCard of col0) {
        edges.push({
          id: `e:${inCard.id}->${reactId}`,
          kind: 'reaction',
          from: inCard.id,
          to: reactId,
          label: t("回应"),
          rowId,
        });
      }
    } else if (unit.pureSilent) {
      const silId = `sil-dec:${unit.anchor.seq ?? rIdx}`;
      col1.push({
        id: silId,
        kind: 'silent-decision',
        entryKey: entryKey(unit.anchor),
        item: unit.anchor,
        reason: shortSilentReason(unit.silentReason),
        fullReason: unit.silentReason || '',
        count: unit.items.length,
        rowId,
      });
      for (const inCard of col0) {
        edges.push({
          id: `e:${inCard.id}->${silId}`,
          kind: 'silent',
          from: inCard.id,
          to: silId,
          label: unit.isCoveredBatch ? t("合并静默") : '',
          rowId,
        });
      }
    } else {
      const statusKind = unit.anchor.missingDecision
        ? 'missing'
        : unit.anchor.listen === 'held'
          ? 'held'
          : unit.anchor.routerInput
            ? 'pending'
            : 'unseen';
      const stId = `st:${unit.anchor.seq ?? rIdx}`;
      col1.push({
        id: stId,
        kind: 'status-decision',
        statusKind,
        entryKey: entryKey(unit.anchor),
        item: unit.anchor,
        rowId,
      });
      for (const inCard of col0) {
        edges.push({
          id: `e:${inCard.id}->${stId}`,
          kind: 'status',
          from: inCard.id,
          to: stId,
          label: '',
          rowId,
        });
      }
    }

    causalRows.push({
      id: rowId,
      kind: unit.pureSilent && !unit.isCoveredBatch ? 'silent-row' : 'causal-row',
      at: unit.at,
      col0,
      col1,
      col2,
      taskIds: [...rowTaskIds],
    });
  };

  let idx = 0;
  while (idx < rawUnits.length) {
    const u = rawUnits[idx];
    // Fold runs of >= 2 consecutive pure-silent units into a compact row (1 silent unit stays expanded so "不回复" is visibly a right node!)
    if (foldSilent && u.pureSilent) {
      let next = idx + 1;
      const run = [u];
      while (next < rawUnits.length && rawUnits[next].pureSilent && dayOf(rawUnits[next].at) === dayOf(u.at)) {
        run.push(rawUnits[next]);
        next += 1;
      }
      if (run.length >= 2) {
        const allItems = run.flatMap((r) => r.items);
        const firstSeq = allItems[0]?.seq ?? idx;
        const lastSeq = allItems.at(-1)?.seq ?? firstSeq;
        const foldId = `csilent:${firstSeq}-${lastSeq}`;
        if (!expandedSilentIds.has(foldId)) {
          pushDayIfNeeded(run[0].at);
          silentFoldedMessages += allItems.length;
          silentFoldGroups += 1;
          const senders = [...new Set(allItems.map((it) => person(it)).filter(Boolean))];
          const sources = [...new Set(allItems.map((it) => it.sourceBadge?.label).filter(Boolean))];
          const primaryItem = allItems.at(-1);
          const col0Id = `${foldId}:in`;
          const col1Id = `${foldId}:dec`;
          causalRows.push({
            id: foldId,
            kind: 'silent-fold-row',
            at: run[0].at,
            col0: [{
              id: col0Id,
              kind: 'silent-fold',
              foldId,
              items: allItems,
              primaryItem,
              entryKey: entryKey(primaryItem),
              senders,
              sources,
              count: allItems.length,
              startAt: run[0].at,
              endAt: run.at(-1).endAt,
            }],
            col1: [{
              id: col1Id,
              kind: 'silent-decision',
              entryKey: entryKey(primaryItem),
              item: primaryItem,
              reason: t("全部静默 · {0} 条未触发回复", allItems.length),
              fullReason: '',
              count: allItems.length,
              rowId: foldId,
            }],
            col2: [],
            taskIds: [],
          });
          edges.push({
            id: `e:${col0Id}->${col1Id}`,
            kind: 'silent',
            from: col0Id,
            to: col1Id,
            label: '',
            rowId: foldId,
          });
          idx = next;
          continue;
        }
        // Expanded: render each unit individually
        for (const itemUnit of run) pushActiveUnit(itemUnit);
        idx = next;
        continue;
      }
    }

    pushActiveUnit(u);
    idx += 1;
  }

  // Handle any orphan report replies whose triggering inbound message is on an older unloaded page:
  // insert in chronological order so older reports appear at the top (never after newer rounds).
  for (const out of outbounds) {
    const outKey = entryKey(out);
    if (matchedOutboxIds.has(outKey) || usedReportOutKeys.has(outKey)) continue;
    const reports = Array.isArray(out.reportTasks) ? out.reportTasks.filter((r) => r?.id) : [];
    if (reports.length) {
      const rep = reports[0];
      const meta = tasksById[rep.id] || null;
      const rIdx = causalRows.length;
      const rowId = `row:orphan:${outKey}`;
      const col0Id = `trig:${outKey}`;
      const wrId = `wr:${rep.id}:r${rep.round || 1}:${rIdx}`;
      const retId = `ret:${outKey}:${rep.id}`;
      const wrNode = {
        id: wrId,
        kind: 'worker-round',
        taskId: rep.id,
        round: Number(rep.round) || 1,
        relation: 'report-only',
        role: 'owner',
        title: meta?.title || rep.id,
        status: rep.state || meta?.status || 'done',
        taskStatus: meta?.status || 'done',
        totalRounds: Number(meta?.rounds) || 1,
        turns: Number(meta?.turns) || 0,
        parentId: meta?.parentId || null,
        runtime: meta?.runtime || null,
        summary: meta?.summary || '',
        question: meta?.question || '',
        durationMs: 0,
        openedAt: meta?.createdAt ?? out.at,
        endedAt: meta?.endedAt ?? out.at,
        at: out.at,
        rowId,
      };
      allWorkerTaskIds.add(rep.id);
      if (!workerRoundNodesByTask.has(rep.id)) workerRoundNodesByTask.set(rep.id, []);
      workerRoundNodesByTask.get(rep.id).push(wrNode);
      const orphanRow = {
        id: rowId,
        kind: 'causal-row',
        at: out.at || 0,
        col0: [{
          id: col0Id,
          kind: 'external-trigger',
          entryKey: outKey,
          item: out,
          label: t("历史任务汇回"),
          sub: t("派发消息位于更早历史中"),
          at: out.at,
        }],
        col1: [wrNode],
        col2: [{
          id: retId,
          kind: 'return-reply',
          entryKey: outKey,
          item: out,
          taskId: rep.id,
          round: Number(rep.round) || 1,
          state: rep.state || 'done',
          at: out.at,
          preview: cleanText(out.content?.text, 118),
          crossChat: out.crossChat || null,
          sourceBadge: out.sourceBadge || null,
          parentWorkerId: wrId,
          rowId,
        }],
        taskIds: [rep.id],
      };
      // Insert right before the first non-day row whose timestamp is strictly newer
      const insertAt = causalRows.findIndex((r) => r.kind !== 'day' && (r.at || 0) > (orphanRow.at || 0));
      if (insertAt >= 0) causalRows.splice(insertAt, 0, orphanRow);
      else causalRows.push(orphanRow);
      edges.push(
        { id: `e:${col0Id}->${wrId}`, kind: 'dispatch', relation: 'route', from: col0Id, to: wrId, taskId: rep.id, label: t("延续"), rowId },
        { id: `e:${wrId}->${retId}`, kind: 'return', state: rep.state || 'done', from: wrId, to: retId, taskId: rep.id, label: t("结单汇回"), rowId },
      );
      usedReportOutKeys.add(outKey);
      matchedOutboxIds.add(outKey);
    }
  }

  // Re-index workerRoundNodesByTask in final row display order so round-chain arrows always flow top-to-bottom.
  workerRoundNodesByTask.clear();
  for (const row of causalRows) {
    if (row.kind === 'day') continue;
    for (const node of row.col1 || []) {
      if (node.kind !== 'worker-round') continue;
      if (!workerRoundNodesByTask.has(node.taskId)) workerRoundNodesByTask.set(node.taskId, []);
      workerRoundNodesByTask.get(node.taskId).push(node);
    }
  }

  // Spine edges connecting consecutive Col 0 rows vertically
  let prevSpineCardId = null;
  let prevWasSilent = false;
  for (const row of causalRows) {
    if (row.kind === 'day' || !row.col0.length) continue;
    const firstCard = row.col0[0];
    const lastCard = row.col0.at(-1);
    const isSil = row.kind === 'silent-fold-row' || row.kind === 'silent-row';
    if (prevSpineCardId) {
      edges.push({
        id: `spine:${prevSpineCardId}->${firstCard.id}`,
        kind: 'spine',
        from: prevSpineCardId,
        to: firstCard.id,
        muted: prevWasSilent || isSil,
      });
    }
    // Internal vertical spine inside a `covers` multi-input batch
    for (let i = 1; i < row.col0.length; i += 1) {
      edges.push({
        id: `spine:${row.col0[i - 1].id}->${row.col0[i].id}`,
        kind: 'spine',
        from: row.col0[i - 1].id,
        to: row.col0[i].id,
        muted: false,
      });
    }
    prevSpineCardId = lastCard.id;
    prevWasSilent = isSil;
  }

  // Vertical same-task multi-round continuity edges (`R1 -> R2 -> R3`)
  const roundChains = [];
  for (const [taskId, nodes] of workerRoundNodesByTask.entries()) {
    if (nodes.length < 2) continue;
    for (let i = 1; i < nodes.length; i += 1) {
      const fromNode = nodes[i - 1];
      const toNode = nodes[i];
      const edge = {
        id: `rchain:${fromNode.id}->${toNode.id}`,
        kind: 'round-chain',
        from: fromNode.id,
        to: toNode.id,
        taskId,
        fromRound: fromNode.round,
        toRound: toNode.round,
        label: fromNode.round !== toNode.round
          ? `R${fromNode.round}→R${toNode.round}`
          : t("同轮追加"),
      };
      edges.push(edge);
      roundChains.push(edge);
    }
  }

  // `follows` task handoff edges between Workers present on the canvas
  const followsEdges = [];
  for (const [taskId, nodes] of workerRoundNodesByTask.entries()) {
    const firstChild = nodes[0];
    if (!firstChild?.parentId) continue;
    const parentNodes = workerRoundNodesByTask.get(firstChild.parentId);
    if (!parentNodes?.length) continue;
    const lastParent = parentNodes.at(-1);
    const edge = {
      id: `follows:${lastParent.id}->${firstChild.id}`,
      kind: 'follows',
      from: lastParent.id,
      to: firstChild.id,
      parentTaskId: firstChild.parentId,
      taskId,
      label: t("承接 {0}", firstChild.parentId),
    };
    edges.push(edge);
    followsEdges.push(edge);
  }

  const hasCol2 = causalRows.some((r) => r.kind !== 'day' && r.col2.length > 0);
  const inputCount = inbounds.length;

  return {
    rows: causalRows,
    edges,
    workerTaskIds: [...allWorkerTaskIds],
    hasCol2,
    globalMode,
    stats: {
      inputCount,
      messageCount: allRows.length,
      rowCount: causalRows.filter((r) => r.kind !== 'day').length,
      workerCount: allWorkerTaskIds.size,
      workerRoundCount: [...workerRoundNodesByTask.values()].reduce((acc, arr) => acc + arr.length, 0),
      roundChainCount: roundChains.length,
      followsCount: followsEdges.length,
      returnCount: edges.filter((e) => e.kind === 'return').length,
      silentFoldedMessages,
      silentFoldGroups,
    },
  };
}

function estimateNodeHeight(node, globalMode = false) {
  const sourceExtra = globalMode && node.sourceBadge ? 22 : 0;
  switch (node.kind) {
    case 'silent-fold': return CAUSAL_LAYOUT.silentFoldH;
    case 'silent-decision':
    case 'reaction':
    case 'worker-followup-ref':
    case 'status-decision': return CAUSAL_LAYOUT.capsuleH;
    case 'ack': return CAUSAL_LAYOUT.ackCardH;
    case 'worker-round': return CAUSAL_LAYOUT.workerCardH;
    case 'direct-reply':
    case 'return-reply': return CAUSAL_LAYOUT.replyCardH + sourceExtra;
    case 'external-trigger': return 64;
    case 'input': return (node.compact ? CAUSAL_LAYOUT.compactInputH : CAUSAL_LAYOUT.inputCardH) + sourceExtra;
    default: return 84;
  }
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

/**
 * Deterministic 3-column layout engine for the Causal Canvas.
 * Accepts optional `measuredHeights` map to keep SVG connectors pixel-locked.
 */
export function layoutCausalCanvas(model, measuredHeights = null) {
  const { rows = [], edges = [], hasCol2 = false, globalMode = false } = model || {};
  const col0X = CAUSAL_LAYOUT.padX;
  const col1X = col0X + CAUSAL_LAYOUT.col0W + CAUSAL_LAYOUT.gap01;
  const col2X = col1X + CAUSAL_LAYOUT.col1W + CAUSAL_LAYOUT.gap12;

  const boxes = new Map();
  const rowIndexByNodeId = new Map();
  let cursorY = CAUSAL_LAYOUT.padTop;

  const stackHeight = (nodes) => {
    if (!nodes.length) return 0;
    let total = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      total += measuredHeights?.get(nodes[i].id) || estimateNodeHeight(nodes[i], globalMode);
      if (i > 0) total += CAUSAL_LAYOUT.stackGap;
    }
    return total;
  };

  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx];
    if (row.kind === 'day') {
      const totalW = hasCol2
        ? (col2X + CAUSAL_LAYOUT.col2W - col0X)
        : (col1X + CAUSAL_LAYOUT.col1W - col0X);
      boxes.set(row.id, {
        id: row.id,
        x: col0X,
        y: cursorY,
        w: totalW,
        h: CAUSAL_LAYOUT.dayHeight,
        col: -1,
        rowIdx: rIdx,
      });
      cursorY += CAUSAL_LAYOUT.dayHeight + CAUSAL_LAYOUT.dayGap;
      continue;
    }

    const h0 = stackHeight(row.col0);
    const h1 = stackHeight(row.col1);
    const h2 = stackHeight(row.col2);
    const bandH = Math.max(h0, h1, h2, 46);

    const placeStack = (nodes, x, w, col) => {
      const sh = stackHeight(nodes);
      let y = cursorY + Math.round((bandH - sh) / 2);
      for (const node of nodes) {
        const h = measuredHeights?.get(node.id) || estimateNodeHeight(node, globalMode);
        boxes.set(node.id, { id: node.id, x, y, w, h, col, rowIdx: rIdx });
        rowIndexByNodeId.set(node.id, rIdx);
        y += h + CAUSAL_LAYOUT.stackGap;
      }
    };

    placeStack(row.col0, col0X, CAUSAL_LAYOUT.col0W, 0);
    placeStack(row.col1, col1X, CAUSAL_LAYOUT.col1W, 1);

    // Align Col 2 return cards directly next to their parent Col 1 Worker card when possible
    if (row.col2.length) {
      let minNextY = cursorY;
      for (const node of row.col2) {
        const h = measuredHeights?.get(node.id) || estimateNodeHeight(node, globalMode);
        const parentBox = node.parentWorkerId ? boxes.get(node.parentWorkerId) : null;
        const idealY = parentBox ? Math.round(parentBox.y + (parentBox.h - h) / 2) : cursorY;
        const y = Math.max(minNextY, idealY);
        boxes.set(node.id, { id: node.id, x: col2X, y, w: CAUSAL_LAYOUT.col2W, h, col: 2, rowIdx: rIdx });
        rowIndexByNodeId.set(node.id, rIdx);
        minNextY = y + h + CAUSAL_LAYOUT.stackGap;
      }
      const actualMaxBottom = Math.max(
        cursorY + bandH,
        ...row.col2.map((n) => {
          const b = boxes.get(n.id);
          return b ? b.y + b.h : 0;
        }),
      );
      const gap = row.kind === 'silent-fold-row' || row.kind === 'silent-row'
        ? CAUSAL_LAYOUT.silentRowGap
        : CAUSAL_LAYOUT.rowGap;
      cursorY = actualMaxBottom + gap;
    } else {
      const gap = row.kind === 'silent-fold-row' || row.kind === 'silent-row'
        ? CAUSAL_LAYOUT.silentRowGap
        : CAUSAL_LAYOUT.rowGap;
      cursorY += bandH + gap;
    }
  }

  // Route vertical continuity edges (`round-chain` & `follows`) cleanly:
  // If no other Col 1 card sits between `from` and `to`, draw straight bottom-to-top;
  // otherwise route smoothly along a dedicated gutter slot just left of Col 1.
  const col1Boxes = [...boxes.values()].filter((b) => b.col === 1);
  let gutterSlotCounter = 0;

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
      edgePaths.push({ edge, d: `M ${x} ${y1} L ${x} ${y2}`, labelPos: null });
      continue;
    }

    if (edge.kind === 'round-chain' || edge.kind === 'follows') {
      const yTop = from.y + from.h;
      const yBot = to.y;
      const obstructed = col1Boxes.some((b) =>
        b.id !== from.id && b.id !== to.id && b.y < yBot - 4 && (b.y + b.h) > yTop + 4);
      if (!obstructed && yBot > yTop + 4) {
        const x = Math.round(from.x + from.w * (edge.kind === 'follows' ? 0.62 : 0.38));
        const midY = Math.round((yTop + yBot) / 2);
        edgePaths.push({
          edge,
          d: `M ${x} ${yTop} L ${x} ${yBot}`,
          labelPos: { x, y: midY },
        });
      } else {
        const slot = gutterSlotCounter % 3;
        gutterSlotCounter += 1;
        const railX = col1X - 28 - slot * 14;
        const x1 = from.x;
        const y1 = Math.round(from.y + from.h * 0.80);
        const x2 = to.x;
        const y2 = Math.round(to.y + to.h * 0.20);
        const r = 8;
        const dirY = y2 >= y1 ? 1 : -1;
        const d = `M ${x1} ${y1} L ${railX + r} ${y1} Q ${railX} ${y1}, ${railX} ${y1 + dirY * r} L ${railX} ${y2 - dirY * r} Q ${railX} ${y2}, ${railX + r} ${y2} L ${x2} ${y2}`;
        edgePaths.push({
          edge,
          d,
          labelPos: { x: railX, y: Math.round(y2 - 22) },
        });
      }
      continue;
    }

    if (edge.kind === 'followup-link') {
      const slot = gutterSlotCounter % 3;
      gutterSlotCounter += 1;
      const railX = col1X - 24 - slot * 12;
      const x1 = from.x + from.w;
      const y1 = Math.round(from.y + from.h * 0.58);
      const x2 = to.x;
      const y2 = Math.round(to.y + to.h * 0.72);
      const r = 8;
      const dirY = y2 >= y1 ? 1 : -1;
      const d = Math.abs(y2 - y1) < 20
        ? `M ${x1} ${y1} L ${x2} ${y2}`
        : `M ${x1} ${y1} L ${railX - r} ${y1} Q ${railX} ${y1}, ${railX} ${y1 + dirY * r} L ${railX} ${y2 - dirY * r} Q ${railX} ${y2}, ${railX + r} ${y2} L ${x2} ${y2}`;
      edgePaths.push({
        edge,
        d,
        labelPos: { x: Math.round((x1 + railX) / 2), y: y1 },
      });
      continue;
    }

    // Horizontal causal edges (Col 0 -> Col 1, Col 1 -> Col 2)
    const x1 = from.x + from.w;
    const y1 = Math.round(from.y + from.h / 2);
    const x2 = to.x;
    const y2 = Math.round(to.y + to.h / 2);
    const dx = Math.max(36, Math.round((x2 - x1) * 0.48));
    const cx1 = x1 + dx;
    const cx2 = x2 - dx;
    const labelPos = edge.label ? evalCubicBezier(x1, y1, cx1, y1, cx2, y2, x2, y2, 0.5) : null;
    edgePaths.push({
      edge,
      d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`,
      labelPos,
    });
  }

  const width = hasCol2
    ? col2X + CAUSAL_LAYOUT.col2W + CAUSAL_LAYOUT.padX
    : col1X + CAUSAL_LAYOUT.col1W + CAUSAL_LAYOUT.padX;
  const height = Math.max(cursorY + CAUSAL_LAYOUT.padBottom, 240);

  return {
    boxes,
    edgePaths,
    width,
    height,
    columns: {
      col0X,
      col0W: CAUSAL_LAYOUT.col0W,
      col1X,
      col1W: CAUSAL_LAYOUT.col1W,
      col2X,
      col2W: CAUSAL_LAYOUT.col2W,
      hasCol2,
    },
  };
}

function edgeStyleMeta(edge) {
  switch (edge.kind) {
    case 'dispatch':
      return {
        tone: edge.relation === 'create' ? 'violet' : 'blue',
        dashed: edge.role === 'context',
        arrow: true,
      };
    case 'return':
      return {
        tone: (edge.state === 'needs_user' || edge.state === 'waiting')
          ? 'amber'
          : (edge.state === 'failed' || edge.state === 'blocked')
            ? 'red'
            : 'green',
        dashed: false,
        arrow: true,
      };
    case 'reply':
      return { tone: 'green', dashed: false, arrow: true };
    case 'ack':
      return { tone: 'blue', dashed: true, arrow: true };
    case 'reaction':
      return { tone: 'teal', dashed: false, arrow: true };
    case 'silent':
      return { tone: 'muted', dashed: true, arrow: false };
    case 'followup-link':
      return { tone: 'blue', dashed: true, arrow: true };
    case 'round-chain':
      return { tone: 'violet', dashed: true, arrow: true };
    case 'follows':
      return { tone: 'teal', dashed: true, arrow: true };
    default:
      return { tone: 'muted', dashed: Boolean(edge.muted), arrow: false };
  }
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) el.setAttribute(k, String(v));
  }
  return el;
}

function makeControlIcon(pathD) {
  const svg = svgEl('svg', { class: 'conv-canvas-ctrl-ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.innerHTML = pathD;
  return svg;
}

function makeVikaMiniMark() {
  const svg = svgEl('svg', { class: 'conv-vika-mark', viewBox: '0 0 100 100', 'aria-hidden': 'true' });
  svg.innerHTML = '<path d="M19 84H31L70 16.45H65.5ZM37 84 76 16.45V84Z"/>';
  return svg;
}

/**
 * Interactive dot-grid pan/zoom renderer for the 3-column Causal Flow Canvas.
 */
export function createCausalCanvasView({
  h,
  makeAvatar,
  runtimeLabel = (id) => id || '—',
  onSelectMessage,
  onSelectTask,
  onLoadOlder,
  onToggleSilentFold,
  onExpandSilentId,
}) {
  const root = h('div', {
    class: 'causal-stage',
    role: 'region',
    'aria-label': t("因果拓扑画布视图"),
  });

  const viewport = h('div', { class: 'conv-canvas-viewport causal-viewport' });
  const edgesSvg = svgEl('svg', { class: 'conv-canvas-edges', 'aria-hidden': 'true' });
  const headersLayer = h('div', { class: 'causal-col-headers' });
  const nodesLayer = h('div', { class: 'conv-canvas-nodes' });

  const loadOlderBtn = h('button', {
    type: 'button',
    class: 'conv-canvas-load-older',
    hidden: true,
    onclick: () => onLoadOlder?.(),
  }, makeControlIcon('<path d="M12 19V5"/><path d="M5 12l7-7 7 7"/>'), h('span', {}, t("加载更早消息")));
  const loadOlderWrap = h('div', { class: 'conv-canvas-load-older-wrap causal-load-older-wrap', hidden: true }, loadOlderBtn);

  viewport.append(edgesSvg, headersLayer, loadOlderWrap, nodesLayer);

  const zoomReadout = h('button', {
    type: 'button',
    class: 'conv-canvas-zoom-pct num',
    'data-canvas-action': 'reset',
    title: t("重置缩放到 100%"),
    'aria-label': t("重置缩放到 100%"),
    onclick: () => resetZoom(),
  }, '100%');

  const controls = h('div', { class: 'conv-canvas-controls', role: 'toolbar', 'aria-label': t("画布缩放与视图控制") },
    h('button', {
      type: 'button',
      class: 'conv-canvas-ctrl-btn',
      'data-canvas-action': 'zoom-in',
      title: t("放大画布"),
      'aria-label': t("放大画布"),
      onclick: () => zoomBy(1.18),
    }, makeControlIcon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>')),
    zoomReadout,
    h('button', {
      type: 'button',
      class: 'conv-canvas-ctrl-btn',
      'data-canvas-action': 'zoom-out',
      title: t("缩小画布"),
      'aria-label': t("缩小画布"),
      onclick: () => zoomBy(1 / 1.18),
    }, makeControlIcon('<line x1="5" y1="12" x2="19" y2="12"/>')),
    h('span', { class: 'conv-canvas-ctrl-sep', 'aria-hidden': 'true' }),
    h('button', {
      type: 'button',
      class: 'conv-canvas-ctrl-btn',
      'data-canvas-action': 'fit',
      title: t("适应画布"),
      'aria-label': t("适应画布"),
      onclick: () => fitToView(),
    }, makeControlIcon('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>')),
    h('button', {
      type: 'button',
      class: 'conv-canvas-ctrl-btn',
      'data-canvas-action': 'latest',
      title: t("定位最新消息"),
      'aria-label': t("定位最新消息"),
      onclick: () => focusLatest(),
    }, makeControlIcon('<path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/>')));

  const legend = h('div', { class: 'conv-canvas-legend' });
  const emptyOverlay = h('div', { class: 'conv-canvas-empty', hidden: true });
  root.append(viewport, controls, legend, emptyOverlay);

  let tx = 0;
  let ty = 0;
  let scale = 1;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigTx = 0;
  let dragOrigTy = 0;
  let dragPointerId = null;

  let currentModel = null;
  let currentLayout = null;
  let currentActiveKey = null;
  let currentFocusTaskId = null;
  let hoveredRowId = null;
  let hoveredTaskId = null;
  let needsInitialFrame = true;
  let measureRaf = null;
  let disposed = false;

  function applyTransform() {
    viewport.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0) scale(${scale})`;
    const gridSize = Math.max(12, Math.round(22 * scale));
    root.style.backgroundSize = `${gridSize}px ${gridSize}px`;
    root.style.backgroundPosition = `${Math.round(tx)}px ${Math.round(ty)}px`;
    zoomReadout.textContent = `${Math.round(scale * 100)}%`;
  }

  function clampScale(next) {
    return Math.min(CAUSAL_LAYOUT.maxScale, Math.max(CAUSAL_LAYOUT.minScale, next));
  }

  function zoomAt(nextScale, clientX, clientY) {
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clamped = clampScale(nextScale);
    if (clamped === scale) return;
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const worldX = (px - tx) / scale;
    const worldY = (py - ty) / scale;
    scale = clamped;
    tx = px - worldX * scale;
    ty = py - worldY * scale;
    applyTransform();
  }

  function zoomBy(factor) {
    const rect = root.getBoundingClientRect();
    zoomAt(scale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function resetZoom() {
    const rect = root.getBoundingClientRect();
    zoomAt(1, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function fitToView() {
    if (!currentLayout) return;
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const availW = Math.max(220, rect.width - 48);
    const availH = Math.max(180, rect.height - 96);
    scale = clampScale(Math.min(1, availW / Math.max(1, currentLayout.width), availH / Math.max(1, currentLayout.height)));
    tx = Math.round((rect.width - currentLayout.width * scale) / 2);
    ty = Math.round(Math.max(14, (rect.height - currentLayout.height * scale) / 2 - 12));
    applyTransform();
  }

  function focusLatest() {
    if (!currentLayout) return;
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const availW = Math.max(220, rect.width - 56);
    const fitWScale = availW / Math.max(1, currentLayout.width);
    scale = clampScale(Math.min(1, Math.max(0.66, fitWScale)));
    tx = Math.round(Math.max(18, (rect.width - currentLayout.width * scale) / 2));
    const scaledH = currentLayout.height * scale;
    if (scaledH <= rect.height - 64) {
      ty = Math.round(Math.max(14, (rect.height - scaledH) / 2 - 14));
    } else {
      ty = Math.round(rect.height - scaledH - 52);
    }
    applyTransform();
  }

  function focusTask(taskId) {
    if (!currentLayout || !currentModel) return false;
    let targetBox = null;
    for (const row of currentModel.rows) {
      if (row.kind === 'day') continue;
      for (const n of row.col1) {
        if (n.kind === 'worker-round' && n.taskId === taskId) {
          targetBox = currentLayout.boxes.get(n.id);
        }
      }
    }
    if (!targetBox) return false;
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    scale = clampScale(Math.min(1, Math.max(0.68, (rect.width - 56) / Math.max(1, currentLayout.width))));
    tx = Math.round(Math.max(18, (rect.width - currentLayout.width * scale) / 2));
    ty = Math.round(rect.height / 2 - (targetBox.y + targetBox.h / 2) * scale);
    applyTransform();
    return true;
  }

  function onPointerDown(event) {
    if (event.button !== 0) return;
    if (event.target.closest('button, a, .causal-node, .conv-canvas-controls, .conv-canvas-legend, .conv-canvas-load-older')) {
      return;
    }
    dragging = true;
    dragPointerId = event.pointerId;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragOrigTx = tx;
    dragOrigTy = ty;
    root.classList.add('is-dragging');
    root.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (!dragging || event.pointerId !== dragPointerId) return;
    tx = dragOrigTx + (event.clientX - dragStartX);
    ty = dragOrigTy + (event.clientY - dragStartY);
    applyTransform();
  }

  function onPointerUp(event) {
    if (!dragging || event.pointerId !== dragPointerId) return;
    dragging = false;
    dragPointerId = null;
    root.classList.remove('is-dragging');
    root.releasePointerCapture?.(event.pointerId);
  }

  function onWheel(event) {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      zoomAt(scale * Math.exp(-event.deltaY * 0.0028), event.clientX, event.clientY);
      return;
    }
    tx -= event.deltaX;
    ty -= event.deltaY;
    applyTransform();
  }

  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('pointermove', onPointerMove);
  root.addEventListener('pointerup', onPointerUp);
  root.addEventListener('pointercancel', onPointerUp);
  root.addEventListener('wheel', onWheel, { passive: false });

  function updateHighlight() {
    const focusTaskId = hoveredTaskId || currentFocusTaskId || null;
    const focusRowId = hoveredRowId || null;
    if (!focusTaskId && !focusRowId) {
      root.classList.remove('has-focus');
      nodesLayer.querySelectorAll('.is-related').forEach((el) => el.classList.remove('is-related'));
      edgesSvg.querySelectorAll('.is-related').forEach((el) => el.classList.remove('is-related'));
      return;
    }

    const relatedRows = new Set();
    const relatedTasks = new Set();
    if (focusRowId) relatedRows.add(focusRowId);
    if (focusTaskId) relatedTasks.add(focusTaskId);

    if (currentModel) {
      // Expand to connected follows tasks and all rows participating in those tasks
      for (const edge of currentModel.edges) {
        if (edge.kind === 'follows' && (relatedTasks.has(edge.taskId) || relatedTasks.has(edge.parentTaskId))) {
          relatedTasks.add(edge.taskId);
          relatedTasks.add(edge.parentTaskId);
        }
      }
      for (const row of currentModel.rows) {
        if (row.kind === 'day') continue;
        if (row.taskIds?.some((tid) => relatedTasks.has(tid))) {
          relatedRows.add(row.id);
        }
      }
    }

    root.classList.add('has-focus');
    for (const el of nodesLayer.children) {
      const rId = el.dataset.rowId;
      const tId = el.dataset.taskId;
      const isRel = Boolean((rId && relatedRows.has(rId)) || (tId && relatedTasks.has(tId)));
      el.classList.toggle('is-related', isRel);
    }
    for (const el of edgesSvg.querySelectorAll('[data-edge-row], [data-edge-task]')) {
      const rId = el.dataset.edgeRow;
      const tId = el.dataset.edgeTask;
      const isRel = Boolean((rId && relatedRows.has(rId)) || (tId && relatedTasks.has(tId)));
      el.classList.toggle('is-related', isRel);
    }
  }

  function renderSvgEdges(layout) {
    edgesSvg.setAttribute('width', String(layout.width));
    edgesSvg.setAttribute('height', String(layout.height));
    edgesSvg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);

    const defs = svgEl('defs');
    for (const tone of ['violet', 'blue', 'green', 'amber', 'red', 'teal', 'muted']) {
      const marker = svgEl('marker', {
        id: `causal-arrow-${tone}`,
        viewBox: '0 0 10 10',
        refX: '8.4',
        refY: '5',
        markerWidth: '6.2',
        markerHeight: '6.2',
        orient: 'auto-start-reverse',
      });
      marker.append(svgEl('path', {
        d: 'M 1.5 1.8 L 8.6 5 L 1.5 8.2 z',
        class: `conv-edge-arrow tone-${tone}`,
      }));
      defs.append(marker);
    }

    const spineGroup = svgEl('g', { class: 'conv-edges-spine' });
    const linkGroup = svgEl('g', { class: 'conv-edges-links' });
    const labelGroup = svgEl('g', { class: 'conv-edges-labels' });

    for (const { edge, d, labelPos } of layout.edgePaths) {
      if (edge.kind === 'spine') {
        spineGroup.append(svgEl('path', {
          d,
          class: `conv-edge-path kind-spine${edge.muted ? ' is-dashed' : ''}`,
        }));
        continue;
      }

      const { tone, dashed, arrow } = edgeStyleMeta(edge);
      const attrs = {
        class: `conv-edge-group kind-${edge.kind} tone-${tone}`,
      };
      if (edge.rowId) attrs['data-edge-row'] = edge.rowId;
      if (edge.taskId) attrs['data-edge-task'] = edge.taskId;
      const g = svgEl('g', attrs);
      g.append(svgEl('path', {
        d,
        class: `conv-edge-path kind-${edge.kind} tone-${tone}${dashed ? ' is-dashed' : ''}`,
        'marker-end': arrow ? `url(#causal-arrow-${tone})` : null,
      }));
      linkGroup.append(g);

      if (edge.label && labelPos) {
        const lgAttrs = {
          class: `conv-edge-label tone-${tone}`,
          transform: `translate(${labelPos.x}, ${labelPos.y})`,
        };
        if (edge.rowId) lgAttrs['data-edge-row'] = edge.rowId;
        if (edge.taskId) lgAttrs['data-edge-task'] = edge.taskId;
        const lg = svgEl('g', lgAttrs);
        const charUnits = [...edge.label].reduce((acc, ch) => acc + (/[^\x00-\x7f]/.test(ch) ? 10.8 : 6.2), 0);
        const pillW = Math.max(38, Math.round(charUnits + 14));
        const pillH = 19;
        lg.append(svgEl('rect', {
          x: -pillW / 2,
          y: -pillH / 2,
          width: pillW,
          height: pillH,
          rx: 9.5,
          class: 'conv-edge-label-bg',
        }));
        const txt = svgEl('text', {
          x: 0,
          y: 0.5,
          'text-anchor': 'middle',
          'dominant-baseline': 'central',
          class: 'conv-edge-label-text',
        });
        txt.textContent = edge.label;
        lg.append(txt);
        labelGroup.append(lg);
      }
    }

    edgesSvg.replaceChildren(defs, spineGroup, linkGroup, labelGroup);
  }

  function renderColumnHeaders(cols) {
    const items = [
      h('div', {
        class: 'causal-col-head is-col0',
        style: `left:${cols.col0X}px;width:${cols.col0W}px;`,
      }, h('span', { class: 'causal-col-num num' }, '1'), h('span', {}, t("用户消息（主线）"))),
      h('div', {
        class: 'causal-col-head is-col1',
        style: `left:${cols.col1X}px;width:${cols.col1W}px;`,
      }, h('span', { class: 'causal-col-num num' }, '2'), h('span', {}, t("Router 决策 / 派生 Worker"))),
    ];
    if (cols.hasCol2) {
      items.push(h('div', {
        class: 'causal-col-head is-col2',
        style: `left:${cols.col2X}px;width:${cols.col2W}px;`,
      }, h('span', { class: 'causal-col-num num' }, '3'), h('span', {}, t("Worker 汇回结果"))));
    }
    headersLayer.replaceChildren(...items);
  }

  function renderSourceRow(sourceBadge) {
    if (!sourceBadge?.label) return null;
    const kind = sourceBadge.kind || 'other';
    const kindText = SOURCE_KIND_LABELS[kind] || SOURCE_KIND_LABELS.other;
    return h('div', { class: `conv-canvas-source-row kind-${kind}` },
      h('span', { class: `conv-canvas-source-kind kind-${kind}` }, kindText),
      h('span', { class: 'conv-canvas-source-name', title: sourceBadge.label }, sourceBadge.label));
  }

  function bindHover(rowId, taskId = null) {
    return {
      onmouseenter: () => {
        hoveredRowId = rowId;
        hoveredTaskId = taskId;
        updateHighlight();
      },
      onmouseleave: () => {
        if (hoveredRowId === rowId) hoveredRowId = null;
        if (hoveredTaskId === taskId) hoveredTaskId = null;
        updateHighlight();
      },
    };
  }

  function renderNode(node, box, row, { isP2p, globalMode }) {
    const rowId = row.id;
    const rowTaskId = row.taskIds?.length === 1 ? row.taskIds[0] : null;

    if (node.kind === 'silent-fold') {
      const timeStr = formatClock(node.endAt || node.startAt);
      const metaText = globalMode && node.sources?.length
        ? (node.sources.length > 1 ? t("{0} 个会话", node.sources.length) : node.sources[0])
        : (node.senders.length > 1 ? `${node.senders[0]}${t(" 等")}` : (node.senders[0] || ''));
      return h('div', {
        class: 'causal-node conv-canvas-silent',
        'data-node-id': node.id,
        'data-row-id': rowId,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, null),
      },
      h('button', {
        type: 'button',
        class: 'conv-canvas-silent-main',
        onclick: () => onSelectMessage?.(node.primaryItem),
      },
      h('span', { class: 'conv-silent-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'conv-canvas-silent-label' }, t("静默 · 折叠 {0} 条", node.count)),
      metaText ? h('span', { class: 'conv-canvas-silent-meta', title: metaText }, metaText) : null,
      timeStr ? h('span', { class: 'conv-canvas-silent-time num' }, timeStr) : null),
      h('button', {
        type: 'button',
        class: 'conv-canvas-silent-expand',
        onclick: (event) => {
          event.stopPropagation();
          onExpandSilentId?.(node.foldId);
        },
      }, t("展开")));
    }

    if (node.kind === 'external-trigger') {
      return h('button', {
        type: 'button',
        class: 'causal-node causal-trigger-card',
        'data-node-id': node.id,
        'data-row-id': rowId,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, rowTaskId),
        onclick: () => onSelectMessage?.(node.item),
      },
      h('div', { class: 'causal-trigger-title' }, node.label),
      h('div', { class: 'causal-trigger-sub' }, node.sub));
    }

    if (node.kind === 'input') {
      const selected = Boolean(currentActiveKey && node.entryKey === currentActiveKey);
      const nodeIsP2p = globalMode ? node.sourceBadge?.kind === 'p2p' : isP2p;
      const avatar = makeAvatar
        ? makeAvatar(node.senderName, {
          chatType: nodeIsP2p ? 'p2p' : 'group',
          peerName: nodeIsP2p ? node.senderName : null,
          seed: node.senderId || node.senderName,
          size: 'xs',
          kind: nodeIsP2p ? 'owner' : 'peer',
        })
        : null;
      return h('button', {
        type: 'button',
        class: `causal-node causal-card kind-input${node.compact ? ' is-compact' : ''}${node.coveredRole ? ' is-covered' : ''}${selected ? ' is-selected' : ''}`,
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-entry-key': node.entryKey,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, rowTaskId),
        onclick: () => onSelectMessage?.(node.item),
      },
      globalMode ? renderSourceRow(node.sourceBadge) : null,
      h('div', { class: 'conv-canvas-card-head' },
        h('div', { class: 'conv-canvas-card-who' },
          avatar,
          h('strong', { class: 'conv-canvas-card-name' }, node.senderName),
          node.coveredRole ? h('span', { class: 'causal-mini-tag' }, t("合并输入")) : null,
          node.extraCount ? h('span', { class: 'causal-mini-tag num' }, `+${node.extraCount}`) : null),
        h('span', { class: 'conv-canvas-card-time num' }, formatClock(node.at))),
      h('div', { class: 'conv-canvas-card-body' }, node.preview || t("无文本正文")));
    }

    if (node.kind === 'ack') {
      const selected = Boolean(currentActiveKey && node.entryKey === currentActiveKey);
      return h('button', {
        type: 'button',
        class: `causal-node causal-ack-card${selected ? ' is-selected' : ''}`,
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-entry-key': node.entryKey,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, rowTaskId),
        onclick: () => onSelectMessage?.(node.item),
      },
      h('div', { class: 'causal-ack-head' },
        h('span', { class: 'conv-canvas-agent-mark', 'aria-hidden': 'true' }, makeVikaMiniMark()),
        h('span', { class: 'causal-ack-label' }, t("Vika · 过渡确认")),
        h('span', { class: 'conv-canvas-card-time num' }, formatClock(node.at))),
      h('div', { class: 'causal-ack-body' }, node.preview || t("无文本正文")));
    }

    if (node.kind === 'direct-reply' || node.kind === 'return-reply') {
      const selected = Boolean(currentActiveKey && node.entryKey === currentActiveKey);
      const isReturn = node.kind === 'return-reply';
      const badgeLabel = node.crossChat?.notifyOwner
        ? t("通知负责人")
        : isReturn
          ? (node.state === 'needs_user' ? t("等待用户回复") : node.round > 1 ? t("R{0} 结单回复", node.round) : t("Worker 结单回复"))
          : node.replyKind === 'uncertain'
            ? t("结果不确定")
            : t("直接回复");
      const badgeTone = node.crossChat?.notifyOwner
        ? 'teal'
        : isReturn && node.state === 'needs_user'
          ? 'warn'
          : isReturn && (node.state === 'failed' || node.state === 'blocked')
            ? 'warn'
            : node.replyKind === 'uncertain'
              ? 'warn'
              : 'ok';

      const crossChip = node.crossChat
        ? h('span', { class: 'conv-canvas-mini-pill tone-teal' },
          node.crossChat.notifyOwner
            ? t("↗ 私聊负责人")
            : node.crossChat.name
              ? t("↗ 跨会话 · {0}", node.crossChat.name)
              : t("↗ 跨会话投递"))
        : null;

      return h('button', {
        type: 'button',
        class: `causal-node causal-card kind-reply${isReturn ? ' is-return' : ''}${node.crossChat ? ' is-cross-chat' : ''}${selected ? ' is-selected' : ''}`,
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-task-id': node.taskId || '',
        'data-entry-key': node.entryKey,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, node.taskId || rowTaskId),
        onclick: () => onSelectMessage?.(node.item),
      },
      h('div', { class: 'conv-canvas-card-head' },
        h('div', { class: 'conv-canvas-card-who' },
          h('span', { class: 'conv-canvas-agent-mark', 'aria-hidden': 'true' }, makeVikaMiniMark()),
          h('strong', { class: 'conv-canvas-card-name' }, t("Vika"))),
        h('span', { class: `conv-canvas-badge tone-${badgeTone}` }, badgeLabel)),
      h('div', { class: 'conv-canvas-card-body' }, node.preview || t("无文本正文")),
      h('div', { class: 'conv-canvas-card-foot' },
        h('div', { class: 'conv-canvas-foot-chips' }, crossChip),
        h('span', { class: 'conv-canvas-card-time num' }, formatClock(node.at))));
    }

    if (node.kind === 'worker-round') {
      const meta = WORKER_STATUS_META[node.status] || WORKER_STATUS_META.done;
      const isFocused = currentFocusTaskId === node.taskId;
      const durText = formatDuration(node.durationMs);
      const roundTag = `R${node.round}`;
      const metricText = [
        node.totalRounds > 1 ? t("第 {0}/{1} 轮", node.round, node.totalRounds) : (node.turns > 0 ? t("{0} 回合", node.turns) : ''),
        durText,
      ].filter(Boolean).join(' · ');
      const snippet = node.status === 'waiting' && node.question ? node.question : node.summary;

      return h('button', {
        type: 'button',
        class: `causal-node conv-canvas-worker tone-${meta.tone}${node.status === 'running' ? ' is-running' : ''}${isFocused ? ' is-selected' : ''}`,
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-task-id': node.taskId,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, node.taskId),
        onclick: (event) => {
          currentFocusTaskId = node.taskId;
          updateHighlight();
          onSelectTask?.(node.taskId, event.currentTarget);
        },
      },
      h('div', { class: 'conv-canvas-worker-head' },
        h('div', { class: 'conv-canvas-worker-id-row' },
          h('span', { class: 'conv-canvas-task-id num' }, `${node.taskId} · ${roundTag}`),
          h('span', { class: `conv-canvas-worker-status tone-${meta.tone}` },
            h('span', { class: `conv-canvas-status-dot tone-${meta.tone}`, 'aria-hidden': 'true' }),
            meta.label)),
        metricText ? h('span', { class: 'conv-canvas-worker-metric num' }, metricText) : null),
      h('div', { class: 'conv-canvas-worker-title' }, node.title),
      snippet ? h('div', { class: 'conv-canvas-worker-summary' }, cleanText(snippet, 78)) : null,
      h('div', { class: 'conv-canvas-worker-foot' },
        h('div', { class: 'conv-canvas-foot-chips' },
          node.runtime ? h('span', { class: 'conv-canvas-runtime-chip' }, runtimeLabel(node.runtime)) : null,
          node.followUpCount > 0 ? h('span', { class: 'conv-canvas-mini-pill tone-blue num' }, t("+{0} 条同轮追加", node.followUpCount)) : null,
          node.parentId ? h('span', { class: 'conv-canvas-mini-pill tone-teal num' }, t("↳ 承接 {0}", node.parentId)) : null),
        h('span', { class: 'conv-canvas-worker-cta' }, t("详情 ›"))));
    }

    if (node.kind === 'worker-followup-ref') {
      return h('button', {
        type: 'button',
        class: 'causal-node causal-capsule kind-followup',
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-task-id': node.taskId,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, node.taskId),
        onclick: (event) => {
          currentFocusTaskId = node.taskId;
          updateHighlight();
          onSelectTask?.(node.taskId, event.currentTarget);
        },
      },
      h('span', { class: 'causal-capsule-badge tone-info num' }, `${node.taskId} · R${node.round}`),
      h('span', { class: 'causal-capsule-reason' }, t("已追加至本轮 Worker")));
    }

    if (node.kind === 'silent-decision') {
      return h('button', {
        type: 'button',
        class: 'causal-node causal-capsule kind-silent',
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-entry-key': node.entryKey,
        title: node.fullReason || node.reason,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, null),
        onclick: () => onSelectMessage?.(node.item),
      },
      h('span', { class: 'causal-capsule-badge tone-muted' }, t("不回复")),
      h('span', { class: 'causal-capsule-reason' }, node.reason));
    }

    if (node.kind === 'reaction') {
      return h('button', {
        type: 'button',
        class: 'causal-node causal-capsule kind-reaction',
        'data-node-id': node.id,
        'data-row-id': rowId,
        'data-entry-key': node.entryKey,
        style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
        ...bindHover(rowId, null),
        onclick: () => onSelectMessage?.(node.item),
      },
      h('span', { class: 'causal-capsule-badge tone-teal' }, t("表情回应")),
      h('span', { class: 'causal-capsule-reason' }, t("已以表情回应，未发正文回复")));
    }

    // status-decision fallback
    const statusText = node.statusKind === 'missing'
      ? t("缺少决策")
      : node.statusKind === 'held'
        ? t("监听暂留")
        : node.statusKind === 'pending'
          ? t("处理中")
          : t("未入路由");
    const statusTone = node.statusKind === 'missing' ? 'warn' : node.statusKind === 'pending' ? 'info' : 'muted';
    return h('button', {
      type: 'button',
      class: `causal-node causal-capsule kind-status tone-${statusTone}`,
      'data-node-id': node.id,
      'data-row-id': rowId,
      'data-entry-key': node.entryKey,
      style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
      ...bindHover(rowId, null),
      onclick: () => onSelectMessage?.(node.item),
    },
    h('span', { class: `causal-capsule-badge tone-${statusTone}` }, statusText),
    h('span', { class: 'causal-capsule-reason' }, t("点击查看决策详情")));
  }

  function renderLegend(stats, foldSilent, hasExpandedSilent) {
    const summary = stats.workerCount
      ? t("{0} 条输入 · {1} 个 Worker", stats.inputCount, stats.workerCount)
      : t("{0} 条输入", stats.inputCount);

    const silentToggle = (stats.silentFoldedMessages > 0 || hasExpandedSilent || !foldSilent)
      ? h('button', {
        type: 'button',
        class: `conv-canvas-silent-toggle${foldSilent && !hasExpandedSilent ? ' active' : ''}`,
        onclick: () => onToggleSilentFold?.(),
      }, foldSilent && !hasExpandedSilent
        ? t("展开静默 ({0})", stats.silentFoldedMessages)
        : t("折叠静默"))
      : null;

    legend.replaceChildren(
      h('span', { class: 'conv-canvas-legend-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'conv-canvas-legend-title num' }, summary),
      ...(silentToggle ? [h('span', { class: 'conv-canvas-legend-sep', 'aria-hidden': 'true' }), silentToggle] : []),
    );
  }

  function syncMeasuredLayout() {
    if (disposed || !currentModel || !currentLayout || root.hidden) return;
    const measured = new Map();
    let changed = false;
    for (const el of nodesLayer.children) {
      const id = el.dataset.nodeId;
      if (!id) continue;
      const actualH = Math.ceil(el.offsetHeight);
      const prev = currentLayout.boxes.get(id);
      if (actualH > 0) {
        measured.set(id, actualH);
        if (prev && Math.abs(prev.h - actualH) > 2) changed = true;
      }
    }
    if (changed) {
      currentLayout = layoutCausalCanvas(currentModel, measured);
      viewport.style.width = `${currentLayout.width}px`;
      viewport.style.height = `${currentLayout.height}px`;
      for (const el of nodesLayer.children) {
        const box = currentLayout.boxes.get(el.dataset.nodeId);
        if (!box) continue;
        el.style.left = `${box.x}px`;
        el.style.top = `${box.y}px`;
      }
      renderSvgEdges(currentLayout);
      updateHighlight();
    }
    if (needsInitialFrame) {
      needsInitialFrame = false;
      if (currentFocusTaskId && focusTask(currentFocusTaskId)) return;
      focusLatest();
    }
  }

  function render({
    rows = [],
    tasks = {},
    person,
    isBot,
    dayOf,
    isP2p = false,
    globalMode = false,
    activeKey = null,
    focusTaskId = null,
    hasOlder = false,
    loadingOlder = false,
    foldSilent = true,
    expandedSilentIds = new Set(),
    emptyText = t("暂无消息"),
    resetFrame = false,
  }) {
    currentActiveKey = activeKey;
    if (focusTaskId !== undefined) currentFocusTaskId = focusTaskId;
    if (resetFrame) needsInitialFrame = true;
    setOlderState(hasOlder, loadingOlder);

    if (!rows.length) {
      currentModel = null;
      currentLayout = null;
      nodesLayer.replaceChildren();
      edgesSvg.replaceChildren();
      headersLayer.replaceChildren();
      legend.hidden = true;
      controls.hidden = true;
      emptyOverlay.hidden = false;
      emptyOverlay.textContent = emptyText;
      return;
    }

    emptyOverlay.hidden = true;
    legend.hidden = false;
    controls.hidden = false;

    currentModel = buildCausalCanvasModel(rows, tasks, {
      person,
      isBot,
      dayOf,
      foldSilent,
      globalMode,
      expandedSilentIds,
    });
    currentLayout = layoutCausalCanvas(currentModel);

    viewport.style.width = `${currentLayout.width}px`;
    viewport.style.height = `${currentLayout.height}px`;
    renderColumnHeaders(currentLayout.columns);

    const domNodes = [];
    for (const row of currentModel.rows) {
      if (row.kind === 'day') {
        const box = currentLayout.boxes.get(row.id);
        if (box) {
          domNodes.push(h('div', {
            class: 'conv-canvas-day causal-day',
            'data-node-id': row.id,
            style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;`,
          }, h('span', {}, row.day)));
        }
        continue;
      }
      for (const node of [...row.col0, ...row.col1, ...row.col2]) {
        const box = currentLayout.boxes.get(node.id);
        if (box) domNodes.push(renderNode(node, box, row, { isP2p, globalMode }));
      }
    }

    nodesLayer.replaceChildren(...domNodes);
    renderSvgEdges(currentLayout);
    renderLegend(currentModel.stats, foldSilent, expandedSilentIds.size > 0);
    updateHighlight();

    if (measureRaf != null) cancelAnimationFrame(measureRaf);
    measureRaf = requestAnimationFrame(() => {
      measureRaf = null;
      syncMeasuredLayout();
    });
  }

  function setSelection(activeKey, focusTaskId) {
    currentActiveKey = activeKey;
    if (focusTaskId !== undefined) currentFocusTaskId = focusTaskId;
    for (const el of nodesLayer.children) {
      const ek = el.dataset.entryKey;
      const tid = el.dataset.taskId;
      if (tid && el.classList.contains('conv-canvas-worker')) {
        el.classList.toggle('is-selected', Boolean(currentFocusTaskId && tid === currentFocusTaskId));
      } else if (ek) {
        el.classList.toggle('is-selected', Boolean(activeKey && ek === activeKey));
      }
    }
    updateHighlight();
  }

  function setOlderState(hasOlder, loadingOlder) {
    loadOlderWrap.hidden = !hasOlder;
    loadOlderBtn.hidden = !hasOlder;
    loadOlderBtn.disabled = Boolean(loadingOlder);
    const span = loadOlderBtn.querySelector('span');
    if (span) span.textContent = loadingOlder ? t("加载中…") : t("加载更早消息");
  }

  function onShow() {
    if (!currentModel) return;
    if (measureRaf != null) cancelAnimationFrame(measureRaf);
    measureRaf = requestAnimationFrame(() => {
      measureRaf = null;
      syncMeasuredLayout();
      if (needsInitialFrame) {
        needsInitialFrame = false;
        if (currentFocusTaskId && focusTask(currentFocusTaskId)) return;
        focusLatest();
      }
    });
  }

  function destroy() {
    if (disposed) return;
    disposed = true;
    if (measureRaf != null) cancelAnimationFrame(measureRaf);
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('pointermove', onPointerMove);
    root.removeEventListener('pointerup', onPointerUp);
    root.removeEventListener('pointercancel', onPointerUp);
    root.removeEventListener('wheel', onWheel);
  }

  return {
    el: root,
    render,
    setSelection,
    setOlderState,
    onShow,
    fitToView,
    focusLatest,
    focusTask,
    destroy,
  };
}
