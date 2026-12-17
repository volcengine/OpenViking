// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Pure view-model helpers for the SuperAgent Console Sessions workspace:
// avatar monograms/tones, consecutive user-message clustering, consolidated
// routing/decision summaries, and deterministic snapshot fingerprinting for
// 60s silent auto-refresh.

export const CLUSTER_GAP_MS = 5 * 60_000;
export const SESSION_POLL_MS = 60_000;

const GROUP_AVATAR_TONES = [
  'grp-teal',
  'grp-indigo',
  'grp-amber',
  'grp-slate',
  'grp-rose',
  'grp-blue',
];

const PEER_AVATAR_TONES = [
  'peer-teal',
  'peer-indigo',
  'peer-amber',
  'peer-rose',
  'peer-slate',
];

function hashText(value) {
  const str = String(value ?? '');
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function avatarTone(seed, kind = 'group') {
  if (kind === 'p2p' || kind === 'owner') return 'dm-owner';
  if (kind === 'peer') return PEER_AVATAR_TONES[hashText(seed) % PEER_AVATAR_TONES.length];
  return GROUP_AVATAR_TONES[hashText(seed) % GROUP_AVATAR_TONES.length];
}

export function avatarInitial(label, { chatType = null, peerName = null } = {}) {
  const cleanPeer = String(peerName ?? '').trim();
  if (chatType === 'p2p' && cleanPeer) {
    return extractInitial(cleanPeer);
  }
  const raw = String(label ?? '').trim();
  if (!raw) return '?';
  // Unwrap "与 <Name> 的私聊" or "DM with <Name>" patterns so the avatar shows the person's initial.
  const zhDm = /^与\s*(.+?)\s*的私聊/.exec(raw);
  if (zhDm?.[1]) return extractInitial(zhDm[1]);
  const enDm = /^(?:DM|Direct chat)\s+with\s+(.+)$/i.exec(raw);
  if (enDm?.[1]) return extractInitial(enDm[1]);
  return extractInitial(raw);
}

function extractInitial(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return '?';
  const chars = Array.from(trimmed);
  const first = chars[0];
  // If starts with a CJK character, return that single character cleanly.
  if (/\p{Script=Han}/u.test(first)) return first;
  // For Latin/numeric prefixes, check for short version tokens like "2.0" or leading alphanumeric char.
  const firstToken = trimmed.split(/[\s|·\-_/]+/).find(Boolean) || trimmed;
  if (/^\d+(?:\.\d+)?$/.test(firstToken) && firstToken.length <= 3) return firstToken;
  const alnum = Array.from(firstToken).find((ch) => /[\p{L}\p{N}]/u.test(ch));
  return (alnum || first).toUpperCase();
}

export function classifyDecision(message) {
  if (!message) return 'unseen';
  if (Array.isArray(message.workers) && message.workers.length) return 'worker';
  if (message.coveredBy) return 'covered';
  if (message.missingDecision || message.ledger === 'missing') return 'missing';
  if (message.ledger === 'silent' || message.ledger === 'delivered') return message.ledger;
  if (message.listen === 'held' && !message.routerInput) return 'held';
  return message.routerInput ? 'pending' : 'unseen';
}

function senderKeyOf(item, person) {
  if (item.senderId) return `id:${item.senderId}`;
  return `name:${person(item)}`;
}

export function groupFeedEntries(rows, {
  person,
  isBot,
  dayOf,
  gapMs = CLUSTER_GAP_MS,
} = {}) {
  const units = [];
  let prevDay = null;
  let activeCluster = null;

  const flushCluster = (nextBot = null) => {
    if (!activeCluster) return;
    activeCluster.summary = summarizeCluster(activeCluster.items, nextBot);
    units.push(activeCluster);
    activeCluster = null;
  };

  for (const item of rows) {
    const day = dayOf(item.at);
    if (day !== prevDay) {
      flushCluster(null);
      units.push({ kind: 'day', day, at: item.at });
      prevDay = day;
    }

    if (isBot(item)) {
      flushCluster(item);
      const prevUnit = units.at(-1);
      const prevSeqs = prevUnit?.kind === 'user-cluster'
        ? new Set(prevUnit.items.map((entry) => entry.seq))
        : null;
      units.push({
        kind: 'bot',
        item,
        directlyFollowsInbound: Boolean(item.inboundSeq != null && prevSeqs?.has(item.inboundSeq)),
      });
      continue;
    }

    const sKey = senderKeyOf(item, person);
    const threadKey = item.threadId ?? null;
    const prevItem = activeCluster?.items.at(-1) ?? null;
    const withinGap = prevItem != null &&
      Math.abs((item.at ?? 0) - (prevItem.at ?? 0)) <= gapMs;

    if (activeCluster && activeCluster.senderKey === sKey && activeCluster.threadId === threadKey && withinGap) {
      activeCluster.items.push(item);
      activeCluster.endAt = item.at;
    } else {
      flushCluster(null);
      activeCluster = {
        kind: 'user-cluster',
        senderKey: sKey,
        senderName: person(item),
        senderId: item.senderId ?? null,
        senderType: item.senderType ?? null,
        threadId: threadKey,
        items: [item],
        startAt: item.at,
        endAt: item.at,
        summary: null,
      };
    }
  }

  flushCluster(null);
  return units;
}

function summarizeCluster(items, nextBot) {
  const workerSet = new Set();
  const kinds = new Set();
  const anomalousItems = [];
  let primaryItem = items.at(-1);
  let lastWorkerItem = null;
  let lastDecidedItem = null;

  const workerSeqs = new Set();
  for (const item of items) {
    const kind = classifyDecision(item);
    kinds.add(kind);
    if (Array.isArray(item.workers) && item.workers.length) {
      for (const id of item.workers) workerSet.add(id);
      lastWorkerItem = item;
      if (item.seq != null) workerSeqs.add(item.seq);
    }
    if (kind === 'missing') anomalousItems.push(item);
    if (kind === 'delivered' || kind === 'silent' || kind === 'worker' || kind === 'missing') {
      lastDecidedItem = item;
    }
  }

  const routedCount = items.filter((item) =>
    (Array.isArray(item.workers) && item.workers.length > 0) ||
    (item.coveredBy != null && workerSeqs.has(item.coveredBy)),
  ).length;

  if (lastWorkerItem) primaryItem = lastWorkerItem;
  else if (lastDecidedItem) primaryItem = lastDecidedItem;

  const workers = [...workerSet];
  const nextBotCoversCluster = Boolean(
    nextBot && nextBot.inboundSeq != null && items.some((item) => item.seq === nextBot.inboundSeq),
  );

  // Determine the single calm visual treatment for the cluster footer:
  // 1. Worker routing -> single calm merged route strip (never N repeated blue pills)
  // 2. Pure silent/covered (with at least one silent item) and no immediate bot reply -> quiet inline silent row
  // 3. Delivered directly by the immediately following bot reply (with no missing/anomalous items) -> suppress redundant strip
  // 4. Missing / held / pending / unseen / standalone delivered / pure covered -> single compact status strip
  let mode = 'status';
  let statusKind = classifyDecision(primaryItem);
  if (workers.length > 0) {
    mode = 'route';
    statusKind = 'worker';
  } else if (
    !nextBotCoversCluster &&
    kinds.has('silent') &&
    [...kinds].every((k) => k === 'silent' || k === 'covered')
  ) {
    mode = 'silent';
    statusKind = 'silent';
  } else if (
    nextBotCoversCluster &&
    anomalousItems.length === 0 &&
    [...kinds].every((k) => k === 'delivered' || k === 'covered' || k === 'silent')
  ) {
    mode = 'none';
    statusKind = 'delivered';
  } else if (anomalousItems.length > 0) {
    mode = 'status';
    statusKind = 'missing';
    primaryItem = anomalousItems.at(-1);
  }

  return {
    mode,
    statusKind,
    workers,
    count: items.length,
    routedCount,
    primaryItem,
    anomalousItems,
    nextBotCoversCluster,
  };
}

export function flowFingerprint(entries, tasks = null) {
  if (!Array.isArray(entries)) return '';
  const entrySig = entries.map((item) => {
    if (item.source === 'outbox') {
      return [
        'out',
        item.id ?? null,
        item.inboundSeq ?? null,
        item.status ?? null,
        item.at ?? null,
        item.reportTasks ?? [],
        item.content?.text ?? '',
      ];
    }
    return [
      'in',
      item.seq ?? null,
      item.at ?? null,
      item.sender ?? null,
      item.ledger ?? null,
      item.coveredBy ?? null,
      Boolean(item.routerInput),
      Boolean(item.missingDecision),
      item.listen ?? null,
      item.workers ?? [],
      item.workerLinks ?? [],
      item.content?.text ?? '',
    ];
  });
  if (!tasks || typeof tasks !== 'object') return JSON.stringify(entrySig);
  const taskEntries = (tasks instanceof Map ? [...tasks.entries()] : Object.entries(tasks))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, task]) => [
      id,
      task?.status ?? null,
      task?.rounds ?? null,
      task?.turns ?? null,
      task?.endedAt ?? null,
      task?.updatedAt ?? null,
      task?.parentId ?? null,
    ]);
  return JSON.stringify([entrySig, taskEntries]);
}

export function scopesFingerprint(scopes) {
  if (!Array.isArray(scopes)) return '';
  return JSON.stringify(scopes.map((s) => ([
    s.connector ?? null,
    s.chat ?? null,
    s.thread ?? null,
    s.seq ?? null,
    s.count ?? null,
    s.lastAt ?? null,
    s.lastPreview ?? null,
    s.name ?? null,
    s.peerName ?? null,
  ])));
}

export function extractRecallHints(reviewCase) {
  const items = [];
  const seen = new Set();
  const push = (kind, name, meta = '', detail = '') => {
    const key = `${kind}:${name}`;
    if (!name || seen.has(key)) return;
    seen.add(key);
    items.push({ kind, name, meta, detail });
  };

  for (const target of reviewCase?.targets ?? []) {
    push('task', `${target.id} · ${target.title || target.id}`, `R${target.round}`, target.routingNote?.text || '');
  }

  for (const record of reviewCase?.router?.observed ?? []) {
    const text = record?.input?.text || '';
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const taskMatch = /^\[daemon tasks\] near this input:\s*(.+)$/.exec(line.trim());
      if (taskMatch) {
        push('task', taskMatch[1].slice(0, 96), '', taskMatch[1]);
      }
      const prefMatch = /^###\s+(.+)$/.exec(line.trim());
      if (prefMatch && record.memoryMarkers?.preferences) {
        push('preference', prefMatch[1].slice(0, 80), '', '');
      }
    }
    if (record.memoryMarkers?.recall && !items.some((it) => it.kind === 'memory')) {
      push('recall-marker', `#${record.id}`, `#${record.id}`, '');
    }
  }

  for (const mem of reviewCase?.router?.memory ?? []) {
    const summary = mem.summary?.text?.trim();
    if (summary) push('memory', summary.slice(0, 88), `#${mem.id}`, summary);
  }

  return items;
}
