// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createActivityInspector } from '../console/activity-inspector.js';
import { deliveryState, isTurnActivity } from '../console/trace-debug.js';

test('idle compaction cannot create a phantom turn, but an in-turn or paged event stays in the trace', () => {
  const row = { kind: 'agent.context_compacted', inboundSeq: null };
  assert.equal(isTurnActivity(row, null), false);
  assert.equal(isTurnActivity(row, { firstId: 2 }), true);
  assert.equal(isTurnActivity({ ...row, inboundSeq: 3 }, null), true);
});

test('receipt results retain failures and never count as a sent answer in the trace', () => {
  const state = status => deliveryState({ kind: 'delivery.receipt', status });
  assert.equal(state('SENT'), 'receipt');
  assert.equal(state('FAILED'), 'failed');
  assert.equal(state('UNCERTAIN'), 'uncertain');
  assert.equal(state(null), 'uncertain');
  assert.equal(deliveryState({ kind: 'delivery.sent', status: 'SENT' }), 'sent');
  assert.equal(deliveryState({ kind: 'delivery.silent' }), 'silent');
});

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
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
      else if (k.startsWith('on') && typeof v === 'function') el[k] = v;
      else el.setAttribute(k, v);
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
    });

    const round = { seq: 100, at: 1000, sender: 'Alice', text: 'Hi', replies: [], tasks: [], decision: 'reply' };
    inspector.openActivityDrawer({ round, rounds: [round], initialTab: 'basis' });
    const controls = drawerBody.querySelector('.act-drawer-head-right');
    assert.deepEqual(controls.querySelectorAll('button'), [
      controls.querySelector('[data-step="prev"]'), controls.querySelector('[data-step="next"]'),
      controls.querySelector('.act-drawer-close'),
    ]);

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
      router: {
        observed: [{
          kind: 'agent.turn_started', id: 101, at: 1000,
          input: { text: [
            '[chat=room event=e100] Hi',
            '[daemon preferences event=e100: preferences]', 'p'.repeat(8000) + ' tail',
            '[daemon recall event=e100: recall]', 'recalled text',
          ].join('\n') },
        }],
        memory: [], actionEvidence: [], sideEffects: [],
      },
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
    assert.equal(drawerBody.querySelector('[data-kind="message"]').open, true);
    for (const kind of ['preferences', 'recall']) {
      const details = drawerBody.querySelector(`[data-kind="${kind}"]`);
      assert.equal(details.open, false);
      assert.equal(details.querySelector('.act-prompt-content'), null);
      details.open = true;
      details.ontoggle({ currentTarget: details });
      assert.match(details.querySelector('p').textContent, /tail$|recalled text$/);
    }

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
  } finally {
    dom.restore();
  }
});
