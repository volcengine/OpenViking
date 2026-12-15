// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildReviewIndex,
  canonicalReviewKey,
  clearReviewForSeq,
  createActivityInspector,
  readReviewForSeq,
  writeReviewForSeq,
} from '../console/activity-inspector.js';

async function withMockLocalStorage(fn, { throwOnAccess = false } = {}) {
  const store = new Map();
  const prev = globalThis.localStorage;
  if (throwOnAccess) {
    globalThis.localStorage = {
      get length() { throw new DOMException('Disabled', 'SecurityError'); },
      key() { throw new DOMException('Disabled', 'SecurityError'); },
      getItem() { throw new DOMException('Disabled', 'SecurityError'); },
      setItem() { throw new DOMException('Disabled', 'SecurityError'); },
      removeItem() { throw new DOMException('Disabled', 'SecurityError'); },
      clear() { throw new DOMException('Disabled', 'SecurityError'); },
    };
  } else {
    globalThis.localStorage = {
      get length() { return store.size; },
      key(index) { return [...store.keys()][index] ?? null; },
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(String(key), String(value)); },
      removeItem(key) { store.delete(String(key)); },
      clear() { store.clear(); },
    };
  }
  try {
    return await fn(store);
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.value = '';
      this.hidden = false;
      this.open = false;
      this.disabled = false;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.isConnected = true;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'class') this.className = str;
      else if (name === 'id') this.id = str;
      else if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    append(...nodes) {
      for (const node of nodes.flat(Infinity)) {
        if (node == null || node === false) continue;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
    focus() {}
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector) {
      const results = [];
      const matches = (el) => {
        if (!(el instanceof FakeElement)) return false;
        if (selector.startsWith('.')) return el.className.split(/\s+/).includes(selector.slice(1));
        const attr = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
        if (attr) return el.getAttribute(attr[1]) === attr[2];
        return el.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (node) => {
        if (!(node instanceof FakeElement)) return;
        for (const child of node.children) {
          if (matches(child)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
  }
  const h = (tag, attrs = {}, ...children) => {
    const el = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'disabled') el.disabled = Boolean(v);
      else if (k === 'open') el.open = Boolean(v);
      else if (k.startsWith('on') && typeof v === 'function') {
        el[k] = v;
        el.addEventListener(k.slice(2), v);
      } else {
        el.setAttribute(k, v);
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        el.textContent += String(child);
      } else {
        el.children.push(child);
      }
    }
    return el;
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => String(text),
    getElementById: () => null,
    body: new FakeElement('body'),
  };
  return {
    h,
    FakeElement,
    restore: () => {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('activity review storage preserves canonical vika-review keys without savedAt schema pollution', async () => {
  await withMockLocalStorage((store) => {
    const routingKey = canonicalReviewKey({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1097,
      round: { seq: 1097, eventId: 'ev_1097', tasks: [{ id: 't42' }] },
    });
    assert.equal(routingKey, 'vika-review:local:alpha:1097:routing:t42:1:ev_1097');

    const decisionKey = canonicalReviewKey({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1094,
      round: { seq: 1094, eventId: 'ev_1094', tasks: [] },
    });
    assert.equal(decisionKey, 'vika-review:local:alpha:1094:decision:-:-:ev_1094');

    const { persisted } = writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1094,
      round: { seq: 1094, eventId: 'ev_1094', tasks: [] },
      values: { decision: 'unreasonable', expectedAction: 'reply', delegation: '', note: 'Should answer directly' },
    });
    assert.equal(persisted, true);
    const raw = JSON.parse(store.get(decisionKey));
    assert.deepEqual(Object.keys(raw).sort(), ['decision', 'delegation', 'expectedAction', 'note']);

    const index = buildReviewIndex('local', 'alpha');
    assert.equal(index.get(1094)?.decision, 'unreasonable');
    assert.equal(index.get(1094)?.expectedAction, 'reply');

    // Deleting directly in localStorage (e.g. from another tab or router-review) must NOT be resurrected.
    store.delete(decisionKey);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 }), null);
    assert.equal(buildReviewIndex('local', 'alpha').has(1094), false);

    // Clearing via clearReviewForSeq removes all keys for that seq.
    writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1094,
      round: { seq: 1094, eventId: 'ev_1094', tasks: [] },
      values: { decision: 'reasonable', expectedAction: '', delegation: '', note: '' },
    });
    clearReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 });
    assert.equal(store.has(decisionKey), false);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 }), null);
  });
});

test('activity review storage falls back to tab memory only when localStorage throws SecurityError', async () => {
  await withMockLocalStorage(() => {
    const { persisted } = writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'beta',
      seq: 501,
      round: { seq: 501, eventId: 'ev_501', tasks: [] },
      values: { decision: 'reasonable', expectedAction: '', delegation: '', note: 'Memory fallback' },
    });
    assert.equal(persisted, false);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'beta', seq: 501 })?.note, 'Memory fallback');
    assert.equal(buildReviewIndex('local', 'beta').get(501)?.decision, 'reasonable');
    clearReviewForSeq({ sourceId: 'local', instanceId: 'beta', seq: 501 });
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'beta', seq: 501 }), null);
  }, { throwOnAccess: true });
});

test('activity review storage reuses existing router-review keys and upgrades to canonical reviewCase keys without duplicates', async () => {
  await withMockLocalStorage((store) => {
    const legacyKey = 'vika-review:local:alpha:1097:routing:t42:2:ev_1097';
    store.set(legacyKey, JSON.stringify({ decision: 'reasonable', delegation: 'reasonable', note: 'From router-review' }));

    const found = readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1097 });
    assert.equal(found.key, legacyKey);
    assert.equal(found.decision, 'reasonable');
    assert.equal(found.note, 'From router-review');

    writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1097,
      reviewCase: { caseId: 'alpha:1097:routing:t42:2', anchor: { eventId: 'ev_1097' } },
      values: { decision: 'insufficient', expectedAction: '', delegation: 'insufficient', note: 'Need earlier context' },
    });
    assert.equal(store.size, 1);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1097 }).decision, 'insufficient');
  });
});

test('drawer hidden CSS guard and closeDrawer class reset prevent stale fixed overlay', async () => {
  const css = await readFile(new URL('../console/console.css', import.meta.url), 'utf8');
  assert.match(css, /\.drawer-backdrop\[hidden\],\s*\.drawer\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.drawer\.act-drawer\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  const js = await readFile(new URL('../console/console.js', import.meta.url), 'utf8');
  const closeFn = /function closeDrawer\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.match(closeFn, /drawer\.className\s*=\s*'drawer'/);
});

test('drawer async loaders isolate tab generations, defer phase=after to Tab 1, and support cache invalidation', async () => {
  const dom = createFakeDom();
  try {
    await withMockLocalStorage(async () => {
      const calls = [];
      const beforeDef = deferred();
      const afterDef = deferred();
      const traceDef = deferred();
      let drawerBody = null;

      const inspector = createActivityInspector({
        h: dom.h,
        api: () => ({
          reviewCase: ({ seq, phase }) => {
            calls.push(`reviewCase:${seq}:${phase}`);
            if (phase === 'before') return beforeDef.promise;
            return afterDef.promise;
          },
          activity: ({ seq }) => {
            calls.push(`activity:${seq}`);
            return traceDef.promise;
          },
        }),
        getInstanceId: () => 'alpha',
        getSourceId: () => 'local',
        errorText: (e) => String(e),
        duration: (ms) => (ms ? `${ms}ms` : ''),
        tokens: (n) => `${n}`,
        runtimeLabel: (r) => r || '',
        channelLabel: () => 'Feishu',
        buildTrace: () => [],
        shortTool: (s) => s,
        deliveryText: {},
        deliverySummary: () => 'Sent',
        decisionMeta: () => ['✓', 'Reply', 'ok'],
        openRawDrawer: (_title, body) => { drawerBody = body; },
        closeRawDrawer: () => {},
        reviewModalEl: new dom.FakeElement('dialog'),
      });

      const round = { seq: 100, at: 1000, sender: 'Alice', text: 'Hi', replies: [], tasks: [], decision: 'reply' };
      inspector.openActivityDrawer({ round, rounds: [round], initialTab: 'basis' });

      // Opening Tab 2 (basis) must ONLY fetch phase=before, never phase=after.
      assert.deepEqual(calls, ['reviewCase:100:before']);

      // Switch to Tab 3 (trace) BEFORE phase=before resolves.
      drawerBody.querySelector('[data-tab="trace"]').onclick();
      assert.deepEqual(calls, ['reviewCase:100:before', 'activity:100']);

      // Resolve phase=before while on Tab 3, then resolve trace.
      beforeDef.resolve({
        caseId: 'alpha:100:decision:-:-',
        anchor: { seq: 100, eventId: 'e100', at: 1000, knownAt: 1000, content: { text: 'Hi' } },
        decisionPoint: { ts: 1001, selected: 'delivered', tool: null, ledger: { outcome: 'delivered', at: 1001 } },
        router: { observed: [], memory: [], actionEvidence: [], sideEffects: [] },
        targets: [],
        localContext: { phase: 'before', offset: 0, nextOffset: null, entries: [] },
        coverage: {},
      });
      traceDef.resolve({ activities: [] });
      await new Promise((r) => setTimeout(r, 0));

      // Switching back to Tab 2 (basis) must render real content, NOT a permanently locked skeleton!
      drawerBody.querySelector('[data-tab="basis"]').onclick();
      assert.equal(drawerBody.querySelector('.skeleton'), null);
      assert.ok(drawerBody.querySelector('.act-compact-timeline'));

      // Switching to Tab 1 (context) now lazily fetches phase=after.
      drawerBody.querySelector('[data-tab="context"]').onclick();
      assert.deepEqual(calls, ['reviewCase:100:before', 'activity:100', 'reviewCase:100:after']);
      afterDef.resolve({ localContext: { phase: 'after', offset: 0, nextOffset: null, entries: [] } });
      await new Promise((r) => setTimeout(r, 0));

      // Cache invalidation forces fresh fetch on next drawer open.
      inspector.invalidateCache();
      inspector.openActivityDrawer({ round, rounds: [round], initialTab: 'basis' });
      assert.equal(calls.filter((c) => c === 'reviewCase:100:before').length, 2);
      await new Promise((r) => setTimeout(r, 0));
    });
  } finally {
    dom.restore();
  }
});

test('review modal awaits canonical reviewCase on save and ignores stale async resolutions across modal switches', async () => {
  const dom = createFakeDom();
  try {
    await withMockLocalStorage(async (store) => {
      const modalEl = new dom.FakeElement('dialog');
      const caseA = deferred();
      const caseB = deferred();
      const inspector = createActivityInspector({
        h: dom.h,
        api: () => ({
          reviewCase: ({ seq }) => (seq === 201 ? caseA.promise : caseB.promise),
        }),
        getInstanceId: () => 'alpha',
        getSourceId: () => 'local',
        errorText: (e) => String(e),
        duration: () => '',
        tokens: () => '',
        runtimeLabel: () => '',
        channelLabel: () => 'Feishu',
        buildTrace: () => [],
        shortTool: (s) => s,
        deliveryText: {},
        deliverySummary: () => 'Sent',
        decisionMeta: () => ['↗', 'Delegate', 'info'],
        openRawDrawer: () => {},
        closeRawDrawer: () => {},
        reviewModalEl: modalEl,
      });

      const roundA = { seq: 201, eventId: 'ev_201', at: 1000, sender: 'Alice', text: 'A', replies: [], tasks: [], decision: 'task' };
      const roundB = { seq: 202, eventId: 'ev_202', at: 2000, sender: 'Bob', text: 'B', replies: [], tasks: [{ id: 't9', reopened: true }], decision: 'task' };

      // Open A, immediately close and open B.
      inspector.openReviewModal({ round: roundA });
      inspector.closeReviewModal();
      inspector.openReviewModal({ round: roundB });

      // Stale resolution for A must NOT touch modal B.
      caseA.resolve({ caseId: 'alpha:201:decision:-:-', anchor: { seq: 201, eventId: 'ev_201' }, targets: [] });
      await new Promise((r) => setTimeout(r, 0));

      // Pick verdict on B and click Save BEFORE caseB resolves.
      modalEl.querySelector('[data-verdict="reasonable"]').onclick();
      const savePromise = modalEl.querySelector('.primary').onclick();

      // Now resolve caseB with real reopened round 3 caseId!
      caseB.resolve({ caseId: 'alpha:202:routing:t9:3', anchor: { seq: 202, eventId: 'ev_202' }, targets: [{ id: 't9', round: 3, title: 'Reopened', relation: 'reopen' }] });
      await savePromise;

      // Saved under authoritative round-3 key, never fallback :1!
      assert.equal(store.has('vika-review:local:alpha:202:routing:t9:3:ev_202'), true);
      assert.equal(store.has('vika-review:local:alpha:202:routing:t9:1:ev_202'), false);
    });
  } finally {
    dom.restore();
  }
});
