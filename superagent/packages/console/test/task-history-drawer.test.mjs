// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { t } from '../console/i18n.js';
import {
  createTaskHistoryDrawer,
  parseTaskHistoryHref,
  shouldInterceptTaskHistoryClick,
  taskHistoryTargetBadge,
} from '../console/task-history-drawer.js';
import { qualityView } from '../console/quality.js';
import { ruleCounts } from '../console/quality-rules.js';
import { historyHref, switchRange } from '../console/quality-range.js';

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
      this.disabled = false;
      this.scrollTop = 0;
      this.isConnected = true;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'class') this.className = str;
      else if (name === 'id') this.id = str;
      else if (name === 'href') this.href = str;
      else if (name === 'hidden') this.hidden = true;
      else if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    getAttribute(name) {
      if (name === 'href' && this.href !== undefined) return this.href;
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name) { return this.attributes.has(name); }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    contains(el) {
      if (el === this) return true;
      return this.children.some((child) => child instanceof FakeElement && child.contains(el));
    }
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
    focus() { globalThis.document.activeElement = this; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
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
      else if (k === 'hidden') el.hidden = Boolean(v);
      else if (k === 'disabled') el.disabled = Boolean(v);
      else if (k === 'value') el.value = String(v);
      else if (k.startsWith('on') && typeof v === 'function') {
        el[k] = v;
        el.addEventListener(k.slice(2), v);
      } else el.setAttribute(k, v);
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
  const prevHistory = globalThis.history;
  const prevLocation = globalThis.location;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => String(text),
    body: new FakeElement('body'),
  };
  const historyCalls = [];
  globalThis.history = {
    state: null,
    replaceState: (_state, _title, url) => { historyCalls.push(url); },
  };
  globalThis.location = { hash: '#/activity' };
  return {
    h,
    FakeElement,
    historyCalls,
    restore: () => {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevHistory === undefined) delete globalThis.history;
      else globalThis.history = prevHistory;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
    },
  };
}

test('parseTaskHistoryHref and taskHistoryTargetBadge handle seq, task, run, and non-matching URLs', () => {
  assert.equal(parseTaskHistoryHref('#/activity'), null);
  assert.equal(parseTaskHistoryHref('https://example.com'), null);

  const bySeq = parseTaskHistoryHref('#/task-history/seq/42');
  assert.equal(bySeq.kind, 'seq');
  assert.equal(bySeq.value, '42');
  assert.equal(taskHistoryTargetBadge(bySeq), '#42');

  const byTaskRound = parseTaskHistoryHref('#/task-history/task/t18/2');
  assert.equal(byTaskRound.kind, 'task');
  assert.equal(byTaskRound.value, 't18');
  assert.equal(byTaskRound.round, '2');
  assert.equal(taskHistoryTargetBadge(byTaskRound), t("{0} · 第 {1} 轮", 't18', '2'));

  const byQuery = parseTaskHistoryHref('#/task-history?days=30&seq=99&at=1700000000000');
  assert.equal(byQuery.kind, '');
  assert.equal(byQuery.query.get('seq'), '99');
  assert.equal(taskHistoryTargetBadge(byQuery), '#99');

  const byRun = parseTaskHistoryHref('#/task-history?run=01234567-0000-1234-5678-9abcdef01234&message=77');
  assert.equal(taskHistoryTargetBadge(byRun), '#77');
});

test('shouldInterceptTaskHistoryClick preserves modifier-clicks, full-page link, and full-page route', () => {
  const mkAnchor = (href, extra = {}) => ({
    getAttribute: (name) => (name === 'href' ? href : null),
    hasAttribute: () => false,
    dataset: extra.dataset ?? {},
    target: extra.target ?? '',
  });
  const baseEvent = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

  assert.equal(shouldInterceptTaskHistoryClick(baseEvent, mkAnchor('#/task-history/seq/12'), { currentPage: 'activity' }), true);
  assert.equal(shouldInterceptTaskHistoryClick(baseEvent, mkAnchor('#/task-history?seq=12'), { currentPage: 'quality' }), true);
  assert.equal(shouldInterceptTaskHistoryClick({ ...baseEvent, metaKey: true }, mkAnchor('#/task-history/seq/12'), { currentPage: 'activity' }), false);
  assert.equal(shouldInterceptTaskHistoryClick({ ...baseEvent, ctrlKey: true }, mkAnchor('#/task-history/seq/12'), { currentPage: 'activity' }), false);
  assert.equal(shouldInterceptTaskHistoryClick({ ...baseEvent, shiftKey: true }, mkAnchor('#/task-history/seq/12'), { currentPage: 'activity' }), false);
  assert.equal(shouldInterceptTaskHistoryClick({ ...baseEvent, button: 1 }, mkAnchor('#/task-history/seq/12'), { currentPage: 'activity' }), false);
  assert.equal(
    shouldInterceptTaskHistoryClick(baseEvent, mkAnchor('#/task-history/seq/12', { dataset: { taskHistoryFullpage: '1' } }), { currentPage: 'activity' }),
    false,
  );
  assert.equal(shouldInterceptTaskHistoryClick(baseEvent, mkAnchor('#/task-history/seq/12'), { currentPage: 'task-history' }), false);
  assert.equal(shouldInterceptTaskHistoryClick(baseEvent, mkAnchor('#/router-review'), { currentPage: 'activity' }), false);
});

test('createTaskHistoryDrawer opens wide drawer in local mode without mutating browser hash and falls back cleanly on 403', async () => {
  const dom = createFakeDom();
  try {
    let drawerEl = null;
    let drawerSize = '';
    let drawerOnClose = null;
    let studyRefreshCount = 0;
    let historyViewArgs = null;

    const localDrawer = createTaskHistoryDrawer({
      h: dom.h,
      api: () => ({
        reviewCase: async () => ({ anchor: { seq: 42, knownAt: 1700000000000 } }),
        analysis: {
          history: async () => ({
            items: [],
            window: { start: 1, end: 2, availableStart: 1, availableEnd: 2 },
          }),
        },
        quality: async () => ({ rows: [], audit: [] }),
      }),
      getInstanceId: () => 'primary',
      getSourceId: () => 'local',
      time: String,
      errorText: (e) => String(e),
      reviewSelectionHref: () => '#/router-review?chat=c1',
      renderReviewPage: () => dom.h('div', { class: 'mock-review' }),
      historyView: (args) => {
        historyViewArgs = args;
        return dom.h('div', { class: 'th-root' }, 'journey');
      },
      ruleLabels: () => ({}),
      datePicker: (_h, _range, _win, opts) => {
        assert.equal(opts.popoverId, 'th-drawer-dates');
        assert.equal(opts.historyPage, true);
        return dom.h('div', { class: 'qa-period' });
      },
      openRawDrawer: (_title, body, _trigger, size, opts) => {
        drawerEl = body;
        drawerSize = size;
        drawerOnClose = opts?.onClose;
      },
      closeRawDrawer: () => { drawerOnClose?.(); },
      onStudyListChanged: () => { studyRefreshCount += 1; },
    });

    assert.equal(localDrawer.open('#/task-history/seq/42'), true);
    assert.equal(drawerSize, 'wide th-drawer');
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(historyViewArgs.embedded, true);
    assert.equal(dom.historyCalls.length, 0, 'opening drawer must not mutate browser URL');
    assert.equal(globalThis.location.hash, '#/activity');
    assert.equal(drawerEl.querySelector('.th-drawer-bar').hidden, false);
    assert.equal(drawerEl.querySelector('.th-drawer-mode').hidden, true);

    // onUrlChange updates the Full Page deep link in the header instead of window.history.
    historyViewArgs.onUrlChange('#/task-history?days=30&seq=42&focus=M42');
    assert.equal(drawerEl.querySelector('.th-drawer-fullpage').href, '#/task-history?days=30&seq=42&focus=M42');
    assert.equal(dom.historyCalls.length, 0);

    // Study updates trigger onStudyListChanged when closing drawer.
    historyViewArgs.onStudyChanged();
    drawerOnClose();
    assert.equal(studyRefreshCount, 1);

    // LAN / non-loopback mode (403 on /quality/analysis/history) degrades cleanly to decision records.
    let reviewArgs = null;
    const lanDrawer = createTaskHistoryDrawer({
      h: dom.h,
      api: () => ({
        reviewCase: async () => ({ anchor: { seq: 55, knownAt: 1700000000000 } }),
        analysis: {
          history: async () => {
            const err = new Error('forbidden');
            err.status = 403;
            throw err;
          },
        },
      }),
      getInstanceId: () => 'primary',
      getSourceId: () => 'local',
      time: String,
      errorText: (e) => String(e),
      reviewSelectionHref: () => '#/router-review?connector=lark&chat=c1&message=55&at=1700000000000',
      renderReviewPage: (args) => {
        reviewArgs = args;
        args.onLoad?.({ scope: { connector: 'lark', chatId: 'c1' }, anchor: { seq: 55, at: 1700000000000 } });
        return dom.h('div', { class: 'review-case-fallback' }, 'records');
      },
      historyView: () => { throw new Error('should not mount historyView on 403'); },
      ruleLabels: () => ({}),
      datePicker: () => dom.h('div', {}),
      openRawDrawer: (_title, body) => { drawerEl = body; },
      closeRawDrawer: () => {},
    });

    assert.equal(lanDrawer.open('#/task-history/seq/55'), true);
    await new Promise((r) => setTimeout(r, 0));

    assert.ok(reviewArgs);
    assert.equal(drawerEl.querySelector('.th-drawer-mode').hidden, false);
    assert.equal(drawerEl.querySelector('.th-drawer-bar').hidden, true);
    assert.equal(drawerEl.querySelector('.th-drawer-link').href, '#/router-review?connector=lark&chat=c1&message=55&at=1700000000000');
    assert.ok(drawerEl.querySelector('.review-case-fallback'));
  } finally {
    dom.restore();
  }
});

test('Quality page shows Saved analyses secondary tab in local mode and hides it gracefully in LAN/remote mode', () => {
  const dom = createFakeDom();
  try {
    const rows = [{ seq: 11, chatType: 'p2p', chat: 'dm', received: 100, text: 'Test msg', flags: { complaint: true } }];
    const baseData = {
      start: 1,
      end: 200,
      rows,
      counts: ruleCounts(rows.map((r) => r.flags)),
      messages: 1,
      candidates: 1,
      controls: 0,
      assigned: 0,
      reminded: 0,
      turns: [],
      search: { completed: 0, failed: 0 },
    };
    const savedAnalyses = {
      items: [
        {
          id: '01234567-0000-1234-5678-9abcdef01234',
          seqs: [11],
          createdAt: 150,
          goals: [{ name: 'Deploy release package', main: [11], status: 'accepted', issue: '' }],
        },
        {
          id: '01234567-0000-1234-5678-9abcdef01235',
          seqs: [24],
          createdAt: 180,
          goals: [{ name: 'Check sync error', main: [24], status: 'unmet', issue: 'Skipped retry check' }],
        },
      ],
    };

    // 1. Local mode: both tabs render, switching to "saved" reveals saved items linking to #/task-history?run=...
    const [, rootLocal] = qualityView({
      h: dom.h,
      pageHead: () => dom.h('header', {}),
      instanceName: 'demo',
      reviewSelectionHref: () => '#/router-review',
      time: String,
      duration: String,
      data: baseData,
      query: new URLSearchParams(),
      range: 7,
      savedAnalyses,
    });
    const viewBar = rootLocal.querySelector('.qa-view-bar');
    assert.ok(viewBar);
    const rulesTab = viewBar.querySelector('[data-qa-tab="rules"]');
    const savedTab = viewBar.querySelector('[data-qa-tab="saved"]');
    assert.equal(rulesTab.getAttribute('aria-selected'), 'true');
    assert.equal(savedTab.getAttribute('aria-selected'), 'false');

    savedTab.onclick();
    assert.equal(rootLocal.querySelector('.qa-section').hidden, true);
    assert.equal(rootLocal.querySelector('.qa-saved-panel').hidden, false);
    const links = rootLocal.querySelectorAll('.qa-saved-item');
    assert.equal(links.length, 2);
    assert.equal(links[0].href, historyHref(7, { run: '01234567-0000-1234-5678-9abcdef01234', message: 11 }));
    assert.equal(links[1].href, historyHref(7, { run: '01234567-0000-1234-5678-9abcdef01235', message: 24 }));

    // switchRange preserves tab=saved when changing date ranges on Quality.
    assert.equal(switchRange(30, 'tab=saved&days=7'), '#/quality?days=30&tab=saved');

    // 2. LAN / remote mode (savedAnalyses === null): no saved tab, even if ?tab=saved was in URL.
    const [, rootLan] = qualityView({
      h: dom.h,
      pageHead: () => dom.h('header', {}),
      instanceName: 'demo',
      reviewSelectionHref: () => '#/router-review',
      time: String,
      duration: String,
      data: baseData,
      query: new URLSearchParams('tab=saved'),
      range: 7,
      savedAnalyses: null,
    });
    assert.equal(rootLan.querySelector('.qa-view-bar'), null);
    assert.equal(rootLan.querySelector('.qa-saved-panel'), null);
    assert.equal(rootLan.querySelector('.qa-section').hidden, false);
  } finally {
    dom.restore();
  }
});

test('Task Journey drawer enforces hidden guard, wide width, responsive collapse, and Escape dialog safety', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);

  assert.match(css, /\.drawer\.th-drawer\s*\{[^}]*width:\s*min\(940px,\s*95vw\)/);
  assert.match(css, /\.drawer\.th-drawer\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.drawer\.th-drawer\s*\{\s*width:\s*100vw;\s*\}/);
  assert.match(css, /@media\s*\(max-height:\s*620px\)\s*\{[\s\S]*?\.drawer\.th-drawer\s*\{\s*overflow-y:\s*auto;\s*\}/);
  assert.match(css, /\.qa-section\[hidden\],\s*\.qa-saved-panel\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(js, /drawer\.querySelector\('dialog\[open\]'\)/);
  assert.match(js, /main\.addEventListener\('click',\s*interceptTaskHistoryLink\)/);
  assert.match(js, /drawer\.addEventListener\('click',\s*interceptTaskHistoryLink\)/);
});
