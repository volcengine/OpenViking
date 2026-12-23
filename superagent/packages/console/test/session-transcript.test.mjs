// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recentTranscript } from '../../daemon/src/worker-transcript.mjs';
import { renderHighlightedJson } from '../console/activity-inspector.js';
import { setLanguage } from '../console/i18n.js';
import {
  classifyToolCall,
  cleanSessionInputText,
  parseLegacyToolEntry,
  renderInlineCode,
  renderSessionEntries,
  shortenPath,
  summarizeCategoryCounts,
  summarizeToolCall,
} from '../console/session-transcript.js';

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.open = false;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'class') this.className = str;
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    append(...nodes) {
      for (const node of nodes.flat(Infinity)) {
        if (node == null || node === false) continue;
        if (typeof node === 'string' || typeof node === 'number') {
          this.textContent += String(node);
        } else {
          this.children.push(node);
        }
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') ?? []) fn({ currentTarget: this });
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    querySelectorAll(selector) {
      const out = [];
      const matches = (el) => {
        if (!(el instanceof FakeElement)) return false;
        const parts = selector.split('.');
        const tag = parts[0];
        const cls = parts.slice(1);
        if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
        const classList = el.className.split(/\s+/).filter(Boolean);
        return cls.every((c) => classList.includes(c));
      };
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child)) out.push(child);
          if (child instanceof FakeElement) walk(child);
        }
      };
      walk(this);
      return out;
    }
    allText() {
      return [
        this.textContent,
        ...this.children.map((c) => (c instanceof FakeElement ? c.allText() : String(c))),
      ].join('');
    }
  }
  const h = (tag, attrs = {}, ...children) => {
    const el = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'open') el.open = Boolean(v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    el.append(...children);
    return el;
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => String(text),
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

test('recentTranscript structured mode unwraps <USER_REQUEST>, tallies all tool calls, and preserves valid clipped JSON args', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-structured-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const events = [
    {
      step_index: 1,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>\n[task t374] 为 ov-desktop 动态页新增获取焦点静默自动刷新\nRequested by 吴律\n</USER_REQUEST>',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      tool_calls: [
        ...Array.from({ length: 12 }, (_, i) => ({
          name: 'default_api:read_file',
          args: { Path: `/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/src/file${i}.ts`, StartLine: 1, EndLine: 80 },
        })),
        ...Array.from({ length: 8 }, (_, i) => ({
          name: 'default_api:edit_file',
          args: { Path: `/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/apps/ov-desktop/src/renderer/hooks/store${i}.ts`, Target: 'old', Replacement: 'new' },
        })),
        ...Array.from({ length: 15 }, (_, i) => ({
          name: 'default_api:run_command',
          args: { CommandLine: `cd /data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe && emo run test --filter ov-desktop #${i}` },
        })),
        {
          name: 'default_api:write_file',
          args: { Path: '/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/apps/ov-desktop/new.ts', Content: 'x'.repeat(5_000) },
        },
      ],
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      content: 'Waiting for the `ov-desktop` test, typecheck, and build verification task to finish.',
    },
  ];
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);

  // Default (handover) mode remains unchanged.
  const legacy = recentTranscript(file, 'agy');
  assert.equal(legacy[0].role, 'input');
  assert.equal(legacy[1].calls, undefined);

  // Structured mode for Console taskSession.
  const structured = recentTranscript(file, 'agy', { structured: true, toolLimit: 10, toolArgChars: 2_000 });
  assert.equal(structured.length, 3);
  assert.equal(structured[0].role, 'input');
  assert.doesNotMatch(structured[0].text, /<USER_REQUEST>/);
  assert.match(structured[0].text, /为 ov-desktop 动态页新增获取焦点静默自动刷新/);

  const toolEntry = structured[1];
  assert.equal(toolEntry.role, 'tool');
  assert.equal(toolEntry.totalCalls, 36);
  assert.equal(toolEntry.omittedCalls, 26);
  assert.equal(toolEntry.calls.length, 10);
  assert.deepEqual(toolEntry.toolCounts, {
    read_file: 12,
    edit_file: 8,
    run_command: 15,
    write_file: 1,
  });
  // Long Content field is clipped cleanly while keeping args as a valid object.
  const lastCall = toolEntry.calls.at(-1);
  assert.equal(lastCall.name, 'write_file');
  assert.equal(typeof lastCall.args, 'object');
  assert.ok(lastCall.args.Content.length <= 1_205);
  assert.ok(lastCall.args.Content.endsWith('…'));

  const full = recentTranscript(file, 'agy', { structured: true, inputChars: Infinity, toolArgChars: Infinity });
  assert.match(full[0].text, /Requested by 吴律/);
  assert.equal(full[1].calls.at(-1).args.Content, 'x'.repeat(5_000));
});

test('path shortening, command cleanup, tool classification, and legacy plain-text fallback work accurately', () => {
  setLanguage('zh');
  assert.equal(
    shortenPath('/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/apps/ov-desktop/src/renderer/hooks/activitySessionsStore.test.ts'),
    '…/hooks/activitySessionsStore.test.ts',
  );
  assert.equal(
    shortenPath('/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/package.json'),
    'package.json',
  );

  assert.equal(classifyToolCall('default_api:read_file', {}).category, 'read');
  assert.equal(classifyToolCall('edit_file', {}).category, 'edit');
  assert.equal(classifyToolCall('write_file', {}).category, 'write');
  assert.equal(classifyToolCall('run_command', {}).category, 'command');
  assert.equal(classifyToolCall('call_mcp_tool', { ToolName: 'openviking_find', Arguments: { query: 'console' } }).category, 'search');

  const cmdSummary = summarizeToolCall('run_command', {
    CommandLine: 'cd /data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe && emo run test --filter ov-desktop',
  });
  assert.equal(cmdSummary.summary, 'emo run test --filter ov-desktop');

  const readSummary = summarizeToolCall('read_file', {
    Path: '/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/package.json',
    StartLine: 1,
    EndLine: 80,
  });
  assert.equal(readSummary.summary, 'package.json :1-80');

  const patchSummary = summarizeToolCall('apply_patch', '*** Begin Patch\n*** Update File: src/slugify.js\n@@');
  assert.equal(patchSummary.summary, 'src/slugify.js');

  // Legacy plain-text format from older remote consoles parses cleanly too.
  const parsed = parseLegacyToolEntry(
    '(49 earlier calls)\n'
    + 'edit_file {"Path":"/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/apps/ov-desktop/src/renderer/hooks/activitySessionsStore.test.ts","Replace...\n'
    + 'run_command {"CommandLine":"cd /data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe && emo run test --filter ov-desktop"}\n',
  );
  assert.equal(parsed.totalCalls, 51);
  assert.equal(parsed.omittedCalls, 49);
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0].truncated, true);
  assert.equal(summarizeToolCall(parsed.calls[0].name, parsed.calls[0].args).summary, '…/hooks/activitySessionsStore.test.ts');
  assert.equal(summarizeToolCall(parsed.calls[1].name, parsed.calls[1].args).summary, 'emo run test --filter ov-desktop');

  // Category counts aggregate properly.
  const counts = summarizeCategoryCounts({ read_file: 12, edit_file: 8, run_command: 15 });
  assert.deepEqual(counts.map((c) => [c.category, c.count]), [['command', 15], ['read', 12], ['edit', 8]]);

  // Input cleaning strips <USER_REQUEST> (...) noise and falls back to task request/title.
  assert.equal(cleanSessionInputText('<USER_REQUEST> (...)', '[task t374] 为 ov-desktop 新增自动刷新'), '为 ov-desktop 新增自动刷新');
  assert.equal(cleanSessionInputText('<USER_REQUEST>\n[task t375] 新建PR修复\n</USER_REQUEST>'), '新建PR修复');
});

test('renderSessionEntries collapses tool groups by default, supports toggle-all, highlights JSON, and renders safe inline code', () => {
  setLanguage('zh');
  const dom = createFakeDom();
  try {
    const inline = renderInlineCode(dom.h, 'Waiting for `ov-desktop` and `<script>alert(1)</script>` checks.');
    assert.equal(inline.length, 5);
    assert.equal(inline[1].tagName, 'CODE');
    assert.equal(inline[1].textContent, 'ov-desktop');
    assert.equal(inline[3].tagName, 'CODE');
    assert.equal(inline[3].textContent, '<script>alert(1)</script>');

    const list = renderSessionEntries(dom.h, {
      entries: [
        { role: 'input', text: '<USER_REQUEST> (...)' },
        {
          role: 'tool',
          totalCalls: 53,
          omittedCalls: 49,
          toolCounts: { read_file: 12, edit_file: 8, run_command: 15, write_file: 18 },
          calls: [
            { name: 'edit_file', args: { Path: '/data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe/apps/ov-desktop/src/renderer/hooks/activitySessionsStore.test.ts', Target: 'a', Replacement: 'b' } },
            { name: 'run_command', args: { CommandLine: 'cd /data00/home/wulv.wl/vika-workspace/primary/tasks/t374/vikingdb-fe && emo run test --filter ov-desktop' } },
          ],
        },
        { role: 'worker', text: 'Waiting for the `ov-desktop` test task to finish.' },
      ],
    }, { task: { title: '为 ov-desktop 动态页新增获取焦点静默自动刷新' }, renderHighlightedJson });

    const groups = list.querySelectorAll('details.sess-tool-group');
    assert.equal(groups.length, 1);
    assert.equal(groups[0].open, false);

    const groupHeadText = groups[0].querySelector('summary.sess-tool-group-head').allText();
    assert.match(groupHeadText, /工具调用/);
    assert.match(groupHeadText, /共 53 次/);
    assert.match(groupHeadText, /49 次较早调用已折叠/);
    assert.match(groupHeadText, /写入 18 · 命令 15 · 读取 12 · 编辑 8/);

    const items = groups[0].querySelectorAll('details.sess-tool-item');
    assert.equal(items.length, 2);
    assert.equal(items[0].open, false);
    assert.equal(items[1].open, false);
    assert.match(items[0].querySelector('summary.sess-tool-row').allText(), /编辑.*activitySessionsStore\.test\.ts/);
    assert.match(items[1].querySelector('summary.sess-tool-row').allText(), /命令.*emo run test --filter ov-desktop/);

    // Syntax-highlighted JSON spans exist inside tool detail.
    const jsonBlocks = groups[0].querySelectorAll('pre.act-json-block');
    assert.equal(jsonBlocks.length, 2);
    assert.ok(jsonBlocks[0].querySelectorAll('span.jk').length > 0);

    // Expand / collapse all button toggles all child tool items.
    const toggleBtn = groups[0].querySelector('button.sess-tool-toggle');
    assert.ok(toggleBtn);
    toggleBtn.click();
    assert.equal(items[0].open, true);
    assert.equal(items[1].open, true);
    toggleBtn.click();
    assert.equal(items[0].open, false);
    assert.equal(items[1].open, false);

    // Input card strips <USER_REQUEST> and falls back to task title.
    const inputCard = list.querySelector('div.sess-msg.is-input');
    assert.match(inputCard.allText(), /为 ov-desktop 动态页新增获取焦点静默自动刷新/);
    assert.doesNotMatch(inputCard.allText(), /<USER_REQUEST>/);

    // Worker card renders inline code element.
    const workerCard = list.querySelector('div.sess-msg.is-worker');
    assert.equal(workerCard.querySelectorAll('code.sess-inline-code').length, 1);
    assert.equal(workerCard.querySelector('code.sess-inline-code').textContent, 'ov-desktop');
  } finally {
    dom.restore();
  }
});
