// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createAvatarCache, shouldCacheLarkProfile, waitBriefly } from '../console/avatar-cache.js';
import {
  avatarInitial,
  avatarTone,
  classifyDecision,
  CLUSTER_GAP_MS,
  SESSION_POLL_MS,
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
  assert.equal(SESSION_POLL_MS, 60_000);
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

test('decision drawer scrolls long traces without collapsing steps or overlapping tool labels', async () => {
  const css = await readFile(new URL('../console/console.css', import.meta.url), 'utf8');
  assert.match(css, /\.conv-drawer-body\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.conv-debug-details\s*\{[^}]*flex:\s*none/);
  assert.match(css, /\.conv-debug-summary:has\(\.chip\.tool\)\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.conv-trace-step-head \.chip\.tool\s*\{[^}]*overflow-wrap:\s*anywhere/);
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

test('decision drawer preserves the inbound evidence and avoids replaceChildren(null)', async () => {
  const source = await readFile(new URL('../console/router-review.js', import.meta.url), 'utf8');
  assert.match(source, /anchor:\s*drawerCaseBefore\.anchor/);
  assert.match(source, /cutoff:\s*drawerCaseBefore\.decisionPoint\?\.ts/);
  assert.match(source, /observedRuntimeExcerpts:\s*drawerCaseBefore\.router\?\.observed/);
  assert.doesNotMatch(source, /openReviewModal|renderHumanReviewBtn/);
  assert.doesNotMatch(source, /replaceChildren\([^)]*:\s*null\)/);
  assert.match(source, /\?\.workers\?\.length\s*>\s*0/);
});

test('unified workspace shell covers all remaining pages with dual-theme tokens, responsive resets, and i18n hints', async () => {
  const [css, js, setupJs] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
    readFile(new URL('../console/setup.js', import.meta.url), 'utf8'),
  ]);
  // Unified workspace shell classes & per-page canvas rules
  assert.match(css, /\.page-workspace\s*\{/);
  assert.match(css, /\.page-workspace-body\s*\{/);
  assert.match(css, /\.page-workspace-foot\s*\{/);
  for (const page of ['status', 'activity', 'tasks', 'channels', 'timers', 'openviking', 'logs', 'settings', 'router-review']) {
    assert.match(css, new RegExp(`\\.page-workspace\\[data-view-page="${page}"\\]`));
  }
  // Dual-theme scrollbar & shadow validity (no light-dark() around multi-value shadows or dark-only scrollbars)
  assert.doesNotMatch(css, /scrollbar-color:\s*rgb\(255 255 255/);
  assert.doesNotMatch(css, /box-shadow:\s*light-dark\(/);
  // A flexing log list otherwise grows to its full content height on a narrow screen.
  assert.match(css, /@media\s*\(max-width: 760px\)[\s\S]*?\.page-workspace\[data-view-page="logs"\] \.log-list\s*\{[^}]*flex: none;[^}]*height: 60dvh;[^}]*min-height: 260px;/);
  // Single :root definition with >=3:1 interactive control border (--line-2)
  assert.equal((css.match(/^:root\s*\{/gm) ?? []).length, 1, 'console.css should maintain a single :root token block');
  assert.match(css, /--line-2:\s*light-dark\(#8995a8,\s*#5c667a\);/);
  // Responsive resets prevent 100dvh overflow clipping (860px Sessions + 760px all pages) and 4-column board squish
  assert.match(css, /@media\s*\(max-width:\s*860px\)\s*\{[\s\S]*?\.app:has\(>\s*\.main\s*>\s*\.conv-workspace\)\s*\{[\s\S]*?height:\s*auto;[\s\S]*?overflow:\s*visible;/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.app\s*\{[\s\S]*?height:\s*auto;[\s\S]*?overflow:\s*visible;/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.page-workspace\[data-view-page="tasks"\]\s*\.board\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  // Activity highlights the open drawer. Settings retains borders and scrolling.
  assert.match(css, /\.drawer-trigger\.active\s*\{[^}]*color:\s*var\(--conv-accent-text\)/);
  assert.match(css, /\.settings-flow\s*>\s*section\s*\{[^}]*border:\s*1px solid var\(--conv-border-canvas\)/);
  assert.match(css, /\.settings-row,\s*\.settings-columns\s*\{[^}]*border-top:\s*1px solid var\(--conv-border-hairline\)/);
  assert.match(css, /#system-dialog\s*\{[^}]*overflow-y:\s*auto;/);
  // Timers empty and filtered-empty states pin footer to bottom
  assert.match(css, /\.page-workspace\[data-view-page="timers"\]\s*\.timers-panel\s*>\s*\.panel-body/);
  assert.match(css, /\.page-workspace\[data-view-page="timers"\]\s*\.timers-panel\s*>\s*\.empty/);
  // Single-col filter grid preserved inside unified tasks workspace
  assert.match(css, /\.page-workspace\[data-view-page="tasks"\]\s*\.board\.single-col\s*\.column-list\s*\{/);
  // console.js and setup.js scroll the active .page-workspace-body container on desktop
  assert.match(js, /function activeScrollContainer\(/);
  assert.match(setupJs, /\.page-workspace-body/);
  // console.js uses localized footer hints, unified conv-shell-head, and supports headerSlot wrappers
  assert.match(js, /const PAGE_FOOT_HINTS = localized\(/);
  assert.match(js, /function isPageHeadNode\(/);
  assert.match(js, /function resolveViewPage\(/);
  assert.match(js, /function wrapWorkspace\(/);
  assert.match(js, /page-head conv-shell-head/);
  assert.match(js, /settings-dialog-title-wrap/);
  // Flicker-free channel avatar preload & TTL-bounded cached sync rendering
  assert.match(js, /createAvatarCache\(/);
  assert.match(js, /function preloadAvatar\(/);
  assert.match(js, /function decodeImageSrc\(/);
  assert.doesNotMatch(js, /h\('img', \{ alt: '' \}\)/, 'avatarImg must never mount an empty <img> without src');
});

test('narrow and short embedded viewports protect flex bands, auto-stack dense grids, and prevent header/label overflow', async () => {
  const css = await readFile(new URL('../console/console.css', import.meta.url), 'utf8');
  // Sidebar locks to 100% of .app (100dvh) on desktop rather than 100vh
  assert.match(css, /\.sidebar\s*\{\s*height:\s*100%;\s*min-height:\s*0;/);
  // Flex-column scrollable workspaces prevent overflow:hidden / top summary bands from vertically shrinking on short viewports
  assert.match(css, /\.page-workspace\[data-view-page="status"\]\s*\.page-workspace-body\s*>\s*\*\s*\{\s*flex:\s*none;\s*\}/);
  assert.match(css, /\.page-workspace\[data-view-page="status"\]\s*\.hero\s*\{[^}]*flex:\s*none;/);
  assert.match(css, /\.page-workspace\[data-view-page="activity"\]\s*\.conv-summary\s*\{[^}]*flex:\s*none;/);
  assert.match(css, /\.page-workspace\[data-view-page="openviking"\]\s*\.memory-cards\s*\{[^}]*flex:\s*none;/);
  // Overview Runtime & Model sub-cards auto-stack below 220px per column and contain long model IDs
  assert.match(css, /\.kv-cols\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(220px,\s*100%\),\s*1fr\)\);/);
  assert.match(css, /\.kv-col\s*\{[^}]*min-width:\s*0;\s*overflow:\s*hidden;/);
  assert.match(css, /\.kv-title\s*\{[^}]*white-space:\s*nowrap;/);
  assert.match(css, /\.kv-role\s*\{[^}]*white-space:\s*nowrap;/);
  assert.match(css, /\.kv\s+\.mono,\s*\.kv\s+\.chip\s*\{[^}]*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;/);
  // Channels, Settings, Memory, Timers, and Conversations narrow-desktop breakpoints prevent cramping and overlap
  assert.match(css, /@media\s*\(max-width:\s*1240px\)\s*\{[\s\S]*?\.page-workspace\[data-view-page="channels"\]\s*\.channel-grid\s*\{[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*?\.page-workspace\[data-view-page="channels"\]\s*\.channel-grid\s*\{[\s\S]*?minmax\(0,\s*1fr\)/);
  // Settings stack values and reveal their labels based on the available panel width.
  assert.match(css, /\.settings-flow\s*\{[^}]*container:\s*settings\s*\/\s*inline-size;/);
  assert.match(css, /\.settings-flow\s*\{[^}]*min-height:\s*100%;/);
  // Inbox and empty directories keep their controls compact. Only the role
  // workspace grows, and the instruction preview scrolls independently.
  assert.doesNotMatch(css, /--summary-grow/);
  assert.match(css, /\.role-directory:has\(\.role-view\), \.role-view\s*\{[^}]*flex:\s*1 0 auto;/);
  assert.match(css, /\.role-instruction-scroll > div\s*\{[^}]*overflow-y:\s*auto;/);
  assert.match(css, /\.settings-line\[hidden\], \.runtime-heading \[hidden\]\s*\{[^}]*display:\s*none;/);
  assert.match(css, /--tile-padding:\s*clamp\(8px,[^;]+,\s*16px\);/);
  assert.doesNotMatch(css, /--runtime-grow/);
  assert.match(css, /\.role-brief p\s*\{[^}]*overflow-y:\s*auto/);
  const narrowSettings = css.match(/@container settings \(max-width:\s*680px\)\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
  assert.match(narrowSettings, /\.settings-columns\s*\{[^}]*display:\s*none;/);
  assert.match(narrowSettings, /\.settings-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\) auto;/);
  assert.match(narrowSettings, /\.settings-value\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;/);
  assert.match(narrowSettings, /\.settings-key\s*\{[^}]*position:\s*static;[^}]*clip-path:\s*none;/);
  assert.match(css, /\.page-workspace\[data-view-page="openviking"\]\s*\.memory-card-box\s*\.version-pill\s*\{[^}]*text-overflow:\s*ellipsis;/);
  assert.match(css, /\.conv-main-head-left\s*\{[^}]*flex:\s*1;[^}]*overflow:\s*hidden;/);
  assert.match(css, /\.conv-channel-pill\s*\{[^}]*flex:\s*0 1 auto;[^}]*text-overflow:\s*ellipsis;/);
  assert.match(css, /\.conv-seg-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/);
});

test('createAvatarCache deduplicates preloads, expires by TTL with revokeObjectURL, and preserves valid profiles on failure', async () => {
  let clock = 1_000;
  let seq = 0;
  const revoked = [];
  const decoded = [];
  const cache = createAvatarCache({
    ttlMs: 300_000,
    now: () => clock,
    createObjectURL: (blob) => `blob:avatar-${++seq}-${blob.tag}`,
    revokeObjectURL: (url) => revoked.push(url),
    decode: async (url) => { decoded.push(url); },
  });

  // Deduplicate concurrent fetches
  let fetchCount = 0;
  const fetcher = async () => {
    fetchCount += 1;
    return { tag: `v${fetchCount}` };
  };
  const [urlA, urlB] = await Promise.all([
    cache.preload('local/primary/', fetcher),
    cache.preload('local/primary/', fetcher),
  ]);
  assert.equal(fetchCount, 1);
  assert.equal(urlA, 'blob:avatar-1-v1');
  assert.equal(urlB, urlA);
  assert.deepEqual(decoded, ['blob:avatar-1-v1']);
  assert.deepEqual(cache.getAvatar('local/primary/'), { src: 'blob:avatar-1-v1', fresh: true });
  assert.equal(cache.hasFreshAvatar('local/primary/'), true);

  // Within TTL: returns cached URL without re-fetching
  clock += 60_000;
  assert.equal(await cache.preload('local/primary/', fetcher), 'blob:avatar-1-v1');
  assert.equal(fetchCount, 1);

  // After TTL: stale entry remains readable (no placeholder flash), preload refreshes & revokes old URL
  clock += 300_000;
  assert.deepEqual(cache.getAvatar('local/primary/'), { src: 'blob:avatar-1-v1', fresh: false });
  assert.equal(cache.hasFreshAvatar('local/primary/'), false);
  const refreshed = await cache.preload('local/primary/', fetcher);
  assert.equal(fetchCount, 2);
  assert.equal(refreshed, 'blob:avatar-2-v2');
  assert.deepEqual(revoked, ['blob:avatar-1-v1']);

  // Failed fetch clears in-flight promise so retry works while preserving existing stale URL
  clock += 300_000;
  await assert.rejects(cache.preload('local/primary/', async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(cache.getAvatar('local/primary/'), { src: 'blob:avatar-2-v2', fresh: false });
  const recovered = await cache.preload('local/primary/', fetcher);
  assert.equal(recovered, 'blob:avatar-3-v3');
  assert.deepEqual(revoked, ['blob:avatar-1-v1', 'blob:avatar-2-v2']);

  // Profile cache refuses to overwrite valid cached profile with transient failed payload
  const goodProfile = { state: 'ok', bot: { name: 'Vika', avatar: true }, botState: 'ok', chats: { state: 'ok', items: [] } };
  const badProfile = { state: 'ok', bot: null, botState: 'failed', chats: { state: 'failed', items: [] } };
  assert.equal(shouldCacheLarkProfile(goodProfile), true);
  assert.equal(shouldCacheLarkProfile(badProfile), false);
  assert.equal(cache.setProfile('local/primary', goodProfile), true);
  assert.equal(cache.setProfile('local/primary', badProfile), false);
  assert.deepEqual(cache.getProfile('local/primary'), goodProfile);

  // waitBriefly resolves fast values and returns null on rejection or timeout
  assert.equal(await waitBriefly(Promise.resolve('ok'), 50), 'ok');
  assert.equal(await waitBriefly(Promise.reject(new Error('err')), 50), null);
  assert.equal(await waitBriefly(new Promise(() => {}), 10), null);
});
