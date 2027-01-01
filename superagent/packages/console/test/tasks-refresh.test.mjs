// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { TASKS_POLL_MS, createTasksAutoRefresh, tasksFingerprint } from '../console/tasks-refresh.js';

function sampleTasksData(overrides = {}) {
  return {
    enabled: true,
    writable: true,
    slots: { used: 1, of: 3, reserved: 0, reservedOf: 1 },
    tasks: [
      {
        id: 't420',
        status: 'running',
        title: '优化 SuperAgent 活动轨迹右侧处理状态',
        runtime: 'agy',
        model: 'gemini-4-neon-high',
        requester: '吴律',
        question: null,
        summary: null,
        updatedAt: 1_700_000_000_000,
        endedAt: null,
        roundOpenedAt: 1_700_000_000_000,
      },
      {
        id: 't419',
        status: 'done',
        title: '移除 OpenViking Desktop 顶栏 hover 提示',
        runtime: 'agy',
        model: 'gemini-4-neon-high',
        requester: '吴律',
        question: null,
        summary: 'Fixed hover bubble',
        updatedAt: 1_699_999_000_000,
        endedAt: 1_699_999_000_000,
        roundOpenedAt: 1_699_998_500_000,
      },
    ],
    ...overrides,
  };
}

test('tasksFingerprint detects task/slot changes and tracks per-task relative elapsed buckets including createdAt fallback', () => {
  const startAt = 30_000; // 00:00:30
  const base = sampleTasksData({
    tasks: [
      { ...sampleTasksData().tasks[0], roundOpenedAt: startAt, createdAt: startAt },
      { ...sampleTasksData().tasks[1], createdAt: 10_000 },
    ],
  });

  // Within the same wall-clock minute (00:01:05 = 35s vs 00:01:55 = 85s), crossing 60s relative elapsed changes fingerprint
  assert.notEqual(
    tasksFingerprint(base, { now: 65_000 }),
    tasksFingerprint(base, { now: 115_000 }),
  );

  // Within the same relative minute bucket (>= 60s), fingerprint stays stable
  assert.equal(
    tasksFingerprint(base, { now: 95_000 }),
    tasksFingerprint(base, { now: 115_000 }),
  );

  // Crossing the task's own relative minute boundary (1m -> 2m) changes fingerprint
  assert.notEqual(
    tasksFingerprint(base, { now: 115_000 }),
    tasksFingerprint(base, { now: 155_000 }),
  );

  // Falls back to createdAt when roundOpenedAt is null
  const createdOnly = sampleTasksData({
    tasks: [
      { ...sampleTasksData().tasks[0], roundOpenedAt: null, createdAt: 30_000 },
    ],
  });
  assert.notEqual(
    tasksFingerprint(createdOnly, { now: 65_000 }),
    tasksFingerprint(createdOnly, { now: 115_000 }),
  );
  assert.notEqual(
    tasksFingerprint(createdOnly, { now: 115_000 }),
    tasksFingerprint(sampleTasksData({
      tasks: [{ ...sampleTasksData().tasks[0], roundOpenedAt: null, createdAt: 20_000 }],
    }), { now: 115_000 }),
  );

  // No live tasks: crossing any time boundary keeps fingerprint identical
  const onlyDone = sampleTasksData({
    slots: { used: 0, of: 3, reserved: 0, reservedOf: 1 },
    tasks: [base.tasks[1]],
  });
  assert.equal(tasksFingerprint(onlyDone, { now: 65_000 }), tasksFingerprint(onlyDone, { now: 300_000 }));

  // Status transition or slot count change alters fingerprint
  const finished = sampleTasksData({
    slots: { used: 0, of: 3, reserved: 0, reservedOf: 1 },
    tasks: [{ ...base.tasks[0], status: 'done', summary: 'All done' }, base.tasks[1]],
  });
  assert.notEqual(tasksFingerprint(base, { now: 95_000 }), tasksFingerprint(finished, { now: 95_000 }));
});

test('createTasksAutoRefresh enforces 60s interval, fingerprint dedup, pause guards, concurrency lock, and visibility return', async () => {
  assert.equal(TASKS_POLL_MS, 60_000);

  let now = 600_000;
  let allowed = true;
  let hidden = false;
  let intervalCb = null;
  let intervalDelay = null;
  let clearedToken = null;
  const listeners = new Map();
  const fakeDoc = {
    get hidden() { return hidden; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };

  const initial = sampleTasksData({
    tasks: [
      { ...sampleTasksData().tasks[0], roundOpenedAt: 500_000, createdAt: 500_000 },
      sampleTasksData().tasks[1],
    ],
  });
  const updated = sampleTasksData({
    tasks: [
      { ...initial.tasks[0], status: 'waiting', question: '请确认是否发布？' },
      initial.tasks[1],
    ],
  });
  const updates = [];
  let unauthorizedCount = 0;
  let fetchMode = 'same';
  let releasePending = null;
  let fetchCalls = 0;

  const controller = createTasksAutoRefresh({
    initialData: initial,
    canPoll: () => allowed,
    documentObj: fakeDoc,
    nowFn: () => now,
    setIntervalFn: (fn, ms) => { intervalCb = fn; intervalDelay = ms; return 99; },
    clearIntervalFn: (token) => { clearedToken = token; },
    fetchSnapshot: async () => {
      fetchCalls += 1;
      if (fetchMode === 'same') return structuredClone(initial);
      if (fetchMode === 'updated') return updated;
      if (fetchMode === 'pending') {
        return new Promise((resolve) => { releasePending = () => resolve(updated); });
      }
      if (fetchMode === '401') {
        const err = new Error('unauthorized');
        err.status = 401;
        throw err;
      }
      throw new Error('transient network failure');
    },
    onUpdate: (data) => updates.push(data),
    onUnauthorized: () => { unauthorizedCount += 1; },
  });

  controller.start();
  assert.equal(intervalDelay, 60_000);
  assert.equal(typeof intervalCb, 'function');
  assert.ok(listeners.has('visibilitychange'));

  // 1) Unchanged payload within same minute skips DOM update
  const sameRes = await controller.poll();
  assert.equal(sameRes.status, 'unchanged');
  assert.equal(updates.length, 0);

  // 2) Changed payload triggers onUpdate
  fetchMode = 'updated';
  const updRes = await controller.poll();
  assert.equal(updRes.status, 'updated');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].tasks[0].status, 'waiting');

  // 3) Paused while drawer/dialog is open
  allowed = false;
  const pausedRes = await controller.poll();
  assert.equal(pausedRes.status, 'paused');
  assert.equal(fetchCalls, 2);

  // 4) Concurrency lock & mid-flight guard deferral
  allowed = true;
  fetchMode = 'pending';
  now += 60_000;
  const first = controller.poll();
  assert.equal(controller.inFlight, true);
  const overlap = await controller.poll();
  assert.equal(overlap.status, 'skipped');
  allowed = false;
  releasePending();
  const deferred = await first;
  assert.equal(deferred.status, 'deferred');
  assert.equal(updates.length, 1);

  // 5) Visibility return respects cooldown, then polls after cooldown
  allowed = true;
  fetchMode = 'same';
  hidden = false;
  now += 200;
  const cooled = await controller.poll({ reason: 'visibility' });
  assert.equal(cooled.status, 'cooldown');
  now += 1_000;
  listeners.get('visibilitychange')();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCalls, 4);

  // 6) 401 invokes onUnauthorized while transient errors fail softly
  fetchMode = 'error';
  const errRes = await controller.poll();
  assert.equal(errRes.status, 'error');
  assert.equal(unauthorizedCount, 0);
  fetchMode = '401';
  const unauthRes = await controller.poll();
  assert.equal(unauthRes.status, 'error');
  assert.equal(unauthorizedCount, 1);

  // 7) stop() cleans up interval and visibility listener
  controller.stop();
  assert.equal(clearedToken, 99);
  assert.equal(listeners.has('visibilitychange'), false);
  assert.equal((await controller.poll()).status, 'skipped');
});

test('renderTasks clears prior refresh before awaiting, guards 401 by seq, and preserves filter/scrollLeft/focus/expanded state', async () => {
  const js = await readFile(new URL('../console/console.js', import.meta.url), 'utf8');
  const renderTasksSection = js.slice(js.indexOf('async function renderTasks('), js.indexOf('function columnCards('));
  const idxClear = renderTasksSection.indexOf('clearPageRefresh();');
  const idxAwait = renderTasksSection.indexOf('await apiInstance.tasks()');
  assert.ok(idxClear !== -1 && idxAwait !== -1 && idxClear < idxAwait, 'renderTasks must clear prior refresh before awaiting or early returning');
  assert.match(renderTasksSection, /createTasksAutoRefresh\(/);
  assert.match(renderTasksSection, /intervalMs:\s*TASKS_POLL_MS/);
  assert.match(renderTasksSection, /onUnauthorized:\s*\(\)\s*=>\s*\{\s*if\s*\(seq === state\.seq\)\s*showLogin\(\);/);
  assert.match(renderTasksSection, /state\.cleanup\s*=\s*\(\)\s*=>\s*autoRefresh\.stop\(\)/);
  assert.match(renderTasksSection, /expandedColumns/);
  assert.match(renderTasksSection, /savedScroll/);
  assert.match(renderTasksSection, /savedScrollLeft/);
  assert.match(renderTasksSection, /captureBoardFocus/);
  assert.match(renderTasksSection, /restoreBoardFocus/);
  assert.match(renderTasksSection, /preventScroll:\s*true/);
  assert.match(js, /每 60 秒静默刷新/);
  assert.match(js, /每 60 秒静默同步最新消息/);
});
