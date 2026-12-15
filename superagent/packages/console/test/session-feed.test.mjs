// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  avatarInitial,
  avatarTone,
  classifyDecision,
  CLUSTER_GAP_MS,
  extractRecallHints,
  flowFingerprint,
  groupFeedEntries,
  scopesFingerprint,
} from '../console/session-feed.js';

const baseAt = Date.parse('2026-12-15T15:16:00Z');
const isBot = (item) => item.source === 'outbox';
const person = (item) => item.sender || item.senderId || 'unknown';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

test('avatarInitial unwraps DM titles and extracts crisp CJK, Latin, or short version monograms', () => {
  assert.equal(avatarInitial('与 吴律 的私聊', { chatType: 'p2p', peerName: '吴律' }), '吴');
  assert.equal(avatarInitial('与 Alice 的私聊', { chatType: 'p2p' }), 'A');
  assert.equal(avatarInitial('DM with Bob', { chatType: 'p2p' }), 'B');
  assert.equal(avatarInitial('前端架构讨论组', { chatType: 'group' }), '前');
  assert.equal(avatarInitial('Viking AI 搜前端开发', { chatType: 'group' }), 'V');
  assert.equal(avatarInitial('2.0 前端小分队', { chatType: 'group' }), '2.0');
  assert.equal(avatarInitial('design.md | OpenViking', { chatType: 'group' }), 'D');

  assert.equal(avatarTone('chat-1', 'p2p'), 'dm-owner');
  assert.equal(avatarTone('chat-1', 'group'), avatarTone('chat-1', 'group'));
  assert.match(avatarTone('chat-1', 'group'), /^grp-/);
  assert.match(avatarTone('user-1', 'peer'), /^peer-/);
});

test('groupFeedEntries merges consecutive same-sender messages within 5 minutes and collapses repeated worker pills', () => {
  const rows = [
    { source: 'connector_events', seq: 101, senderId: 'u1', sender: '吴律', at: baseAt, workers: ['t380'], content: { text: '高度也要差不多' } },
    { source: 'connector_events', seq: 102, senderId: 'u1', sender: '吴律', at: baseAt + 20_000, workers: ['t380'], content: { text: '骨架屏最好和真实页面差不多' } },
    { source: 'connector_events', seq: 103, senderId: 'u1', sender: '吴律', at: baseAt + 60_000, workers: ['t380'], content: { text: '我是说布局' } },
    { source: 'connector_events', seq: 104, senderId: 'u1', sender: '吴律', at: baseAt + 180_000, workers: ['t380'], content: { text: '跳过本地单测构建' } },
    { source: 'connector_events', seq: 105, senderId: 'u1', sender: '吴律', at: baseAt + 190_000, workers: ['t380'], content: { text: '快速提交bits任务' } },
    { source: 'outbox', id: 201, inboundSeq: 105, status: 'SENT', at: baseAt + 200_000, content: { text: '收到，已同步给 t380。' } },
  ];

  const units = groupFeedEntries(rows, { person, isBot, dayOf });
  assert.equal(units.length, 3);
  assert.equal(units[0].kind, 'day');
  assert.equal(units[1].kind, 'user-cluster');
  assert.equal(units[1].items.length, 5);
  assert.equal(units[1].summary.mode, 'route');
  assert.deepEqual(units[1].summary.workers, ['t380']);
  assert.equal(units[1].summary.count, 5);
  assert.equal(units[1].summary.routedCount, 5);
  assert.equal(units[1].summary.primaryItem.seq, 105);

  assert.equal(units[2].kind, 'bot');
  assert.equal(units[2].directlyFollowsInbound, true);
});

test('groupFeedEntries splits across threadId, keeps pure covered out of silent mode, and counts only routed messages', () => {
  const rows = [
    { source: 'connector_events', seq: 201, senderId: 'u1', sender: '林泽', at: baseAt, threadId: null, coveredBy: 299, workers: [] },
    { source: 'connector_events', seq: 202, senderId: 'u1', sender: '林泽', at: baseAt + 10_000, threadId: 'omt_1', ledger: 'silent', workers: [] },
    { source: 'connector_events', seq: 203, senderId: 'u1', sender: '林泽', at: baseAt + 20_000, threadId: 'omt_1', coveredBy: 204, workers: [] },
    { source: 'connector_events', seq: 204, senderId: 'u1', sender: '林泽', at: baseAt + 30_000, threadId: 'omt_1', workers: ['t385'] },
  ];

  const units = groupFeedEntries(rows, { person, isBot, dayOf });
  const clusters = units.filter((u) => u.kind === 'user-cluster');
  assert.equal(clusters.length, 2);
  // First cluster (main chat, pure covered) must not claim "Vika stayed silent".
  assert.equal(clusters[0].threadId, null);
  assert.equal(clusters[0].summary.mode, 'status');
  assert.equal(clusters[0].summary.statusKind, 'covered');
  // Second cluster (thread omt_1): 1 silent + 1 coveredBy worker + 1 worker => routedCount 2 of 3.
  assert.equal(clusters[1].threadId, 'omt_1');
  assert.equal(clusters[1].items.length, 3);
  assert.equal(clusters[1].summary.mode, 'route');
  assert.equal(clusters[1].summary.routedCount, 2);
});

test('groupFeedEntries splits clusters across time gap, sender change, and day boundary', () => {
  const rows = [
    { source: 'connector_events', seq: 1, senderId: 'u1', sender: '林泽', at: baseAt, ledger: 'silent', workers: [] },
    { source: 'connector_events', seq: 2, senderId: 'u1', sender: '林泽', at: baseAt + CLUSTER_GAP_MS + 10_000, ledger: 'silent', workers: [] },
    { source: 'connector_events', seq: 3, senderId: 'u2', sender: '亚农', at: baseAt + CLUSTER_GAP_MS + 20_000, ledger: 'silent', workers: [] },
    { source: 'connector_events', seq: 4, senderId: 'u2', sender: '亚农', at: baseAt + 86_400_000, ledger: 'delivered', workers: [] },
  ];

  const units = groupFeedEntries(rows, { person, isBot, dayOf });
  const clusters = units.filter((u) => u.kind === 'user-cluster');
  const days = units.filter((u) => u.kind === 'day');
  assert.equal(days.length, 2);
  assert.equal(clusters.length, 4);
  assert.equal(clusters[0].summary.mode, 'silent');
  assert.equal(clusters[2].summary.mode, 'silent');
  assert.equal(clusters[3].summary.mode, 'status');
});

test('groupFeedEntries suppresses redundant delivered pill before direct bot reply while preserving missing warnings', () => {
  const cleanRows = [
    { source: 'connector_events', seq: 10, senderId: 'u1', sender: '吴律', at: baseAt, ledger: 'delivered', workers: [] },
    { source: 'outbox', id: 50, inboundSeq: 10, status: 'SENT', at: baseAt + 5000, content: { text: '好的' } },
  ];
  const cleanUnits = groupFeedEntries(cleanRows, { person, isBot, dayOf });
  assert.equal(cleanUnits[1].summary.mode, 'none');

  const warnRows = [
    { source: 'connector_events', seq: 11, senderId: 'u1', sender: '吴律', at: baseAt, missingDecision: true, workers: [] },
    { source: 'connector_events', seq: 12, senderId: 'u1', sender: '吴律', at: baseAt + 2000, ledger: 'delivered', workers: [] },
    { source: 'outbox', id: 51, inboundSeq: 12, status: 'SENT', at: baseAt + 5000, content: { text: '好的' } },
  ];
  const warnUnits = groupFeedEntries(warnRows, { person, isBot, dayOf });
  assert.equal(warnUnits[1].summary.mode, 'status');
  assert.equal(warnUnits[1].summary.statusKind, 'missing');
  assert.equal(classifyDecision(warnRows[0]), 'missing');
});

test('flowFingerprint and scopesFingerprint detect meaningful changes and stay stable for identical snapshots', () => {
  const entries = [
    { source: 'connector_events', seq: 1, at: baseAt, sender: '吴律', ledger: 'delivered', workers: [], content: { text: 'hi' } },
    { source: 'outbox', id: 2, inboundSeq: 1, status: 'SENT', at: baseAt + 1000, content: { text: 'hello' } },
  ];
  assert.equal(flowFingerprint(entries), flowFingerprint(structuredClone(entries)));
  const mutated = structuredClone(entries);
  mutated[0].workers = ['t380'];
  assert.notEqual(flowFingerprint(entries), flowFingerprint(mutated));

  const scopes = [{ connector: 'lark', chat: 'oc_1', thread: null, seq: 10, count: 4, lastAt: baseAt, lastPreview: 'hi' }];
  assert.equal(scopesFingerprint(scopes), scopesFingerprint(structuredClone(scopes)));
  assert.notEqual(scopesFingerprint(scopes), scopesFingerprint([{ ...scopes[0], lastPreview: 'hello' }]));
});

test('extractRecallHints deduplicates tasks, preferences, and memory hints from reviewCase', () => {
  const hints = extractRecallHints({
    targets: [{ id: 't380', round: 1, title: '对齐骨架屏布局', routingNote: { text: 'route note' } }],
    router: {
      observed: [{
        id: 500,
        memoryMarkers: { preferences: true, recall: true },
        input: {
          text: [
            '[daemon tasks] near this input: t376 [done] 对齐连接页骨架屏',
            '### mr-必须包含描述与截图',
            '### mr-必须包含描述与截图',
            '### 从用户角度设计产品与界面',
          ].join('\n'),
        },
      }],
      memory: [{ id: 501, summary: { text: '召回了上次控制台优化讨论' } }],
    },
  });

  assert.equal(hints.filter((h) => h.kind === 'preference').length, 2);
  assert.equal(hints.filter((h) => h.kind === 'task').length, 2);
  assert.ok(hints.some((h) => h.kind === 'memory' && h.name.includes('控制台优化')));
});

test('console.css defines valid dual-theme light-dark tokens, non-clipping topic strip, and hidden guards', async () => {
  const css = await readFile(new URL('../console/console.css', import.meta.url), 'utf8');
  assert.match(css, /--conv-shell:\s*light-dark\(/);
  assert.match(css, /--conv-canvas:\s*light-dark\(/);
  assert.doesNotMatch(css, /light-dark\([^;]*linear-gradient\(/);
  assert.doesNotMatch(css, /--conv-canvas-shadow:\s*light-dark\(/);
  assert.match(css, /\.conv-topic-track\s*\{[^}]*overflow-x:\s*auto/);
  const stripMatch = /\.conv-topic-strip\s*\{([^}]*)\}/.exec(css);
  assert.ok(stripMatch, 'expected .conv-topic-strip rule');
  assert.doesNotMatch(stripMatch[1], /overflow-x:\s*auto/);
  assert.match(css, /\.conv-filter-popover\[hidden\]/);
  assert.match(css, /\.conv-review-scrim\[hidden\],\s*\.conv-review-drawer\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.conv-workspace\.has-review\s*\{/);
});

test('console.js route() clears previous page refresh before calling render()', async () => {
  const source = await readFile(new URL('../console/console.js', import.meta.url), 'utf8');
  const routeMatch = /function route\(\)\s*\{([\s\S]*?)\n\}/.exec(source);
  assert.ok(routeMatch, 'expected route() in console.js');
  const body = routeMatch[1];
  const clearIdx = body.indexOf('clearPageRefresh();');
  const renderIdx = body.indexOf('render();');
  assert.ok(clearIdx >= 0 && renderIdx >= 0, 'route() must invoke clearPageRefresh() and render()');
  assert.ok(clearIdx < renderIdx, 'route() must call clearPageRefresh() BEFORE render() so synchronous views keep their cleanup/timers');
});

test('router-review.js maps modal round contract cleanly and avoids replaceChildren(null)', async () => {
  const source = await readFile(new URL('../console/router-review.js', import.meta.url), 'utf8');
  assert.match(source, /worker:\s*'task'/);
  assert.match(source, /action:\s*'message\.reply'/);
  assert.match(source, /sourceType:/);
  assert.match(source, /sourceName:/);
  assert.doesNotMatch(source, /replaceChildren\([^)]*:\s*null\)/);
  assert.match(source, /\?\.workers\?\.length\s*>\s*0/);
});

test('unified workspace shell covers all remaining pages with dual-theme tokens, responsive resets, and i18n hints', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);
  // Unified workspace shell classes & per-page canvas rules
  assert.match(css, /\.page-workspace\s*\{/);
  assert.match(css, /\.page-workspace-body\s*\{/);
  assert.match(css, /\.page-workspace-foot\s*\{/);
  for (const page of ['status', 'activity', 'tasks', 'channels', 'timers', 'openviking', 'logs', 'settings']) {
    assert.match(css, new RegExp(`\\.page-workspace\\[data-view-page="${page}"\\]`));
  }
  // Dual-theme scrollbar & shadow validity (no light-dark() around multi-value shadows or dark-only scrollbars)
  assert.doesNotMatch(css, /scrollbar-color:\s*rgb\(255 255 255/);
  assert.doesNotMatch(css, /box-shadow:\s*light-dark\(/);
  // Mobile responsive reset prevents 100dvh overflow clipping and 4-column board squish
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.app\s*\{[\s\S]*?height:\s*auto;[\s\S]*?overflow:\s*visible;/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.page-workspace\[data-view-page="tasks"\]\s*\.board\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  // Single-col filter grid preserved inside unified tasks workspace
  assert.match(css, /\.page-workspace\[data-view-page="tasks"\]\s*\.board\.single-col\s*\.column-list\s*\{/);
  // console.js uses localized footer hints, unified conv-shell-head, and supports headerSlot wrappers
  assert.match(js, /const PAGE_FOOT_HINTS = localized\(/);
  assert.match(js, /function isPageHeadNode\(/);
  assert.match(js, /function resolveViewPage\(/);
  assert.match(js, /function wrapWorkspace\(/);
  assert.match(js, /page-head conv-shell-head/);
  assert.match(js, /settings-dialog-title-wrap/);
  // Flicker-free channel avatar preload & cached sync rendering
  assert.match(js, /const larkProfiles = new Map\(/);
  assert.match(js, /const avatarSrcs = new Map\(/);
  assert.match(js, /function preloadAvatar\(/);
  assert.match(js, /function decodeImageSrc\(/);
  assert.doesNotMatch(js, /h\('img', \{ alt: '' \}\)/, 'avatarImg must never mount an empty <img> without src');
});
