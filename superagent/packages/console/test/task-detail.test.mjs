// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  formatTaskModelSummary,
  parseTaskInput,
  resolveTimelineStepMeta,
} from '../console/task-detail.js';

test('parseTaskInput strips daemon metadata, restores inline line breaks, and extracts media badges', () => {
  const larkImage = parseTaskInput(
    '[chat=oc_1d53 source=lark chat_type=p2p message_id=om_123 event=ev_1 time=2026-12-16T14:40Z from=吴律 owner=1] [image image_key=img_v3_0218e_7dd5e4f2-42e0-46fb-b502-24ac09a1869g] ⏎ 这个icon优化一下',
  );
  assert.deepEqual(larkImage, {
    media: [{ kind: 'image', count: 1 }],
    text: '这个icon优化一下',
  });

  const multiLine = parseTaskInput(
    '[chat=oc_1 from=吴律] [image image_key=a] [image image_key=b] ⏎ 第一行 ⏎ 第二行',
  );
  assert.deepEqual(multiLine, {
    media: [{ kind: 'image', count: 2 }],
    text: '第一行\n第二行',
  });

  // Edited Lark message prefix followed by [chat=...] prefix must both be stripped
  const editedLark = parseTaskInput(
    '[Lark edit of message_id=om_999. Use this full text in place of earlier versions.] [chat=oc_1 source=lark chat_type=p2p message_id=om_999 event=ev_2 time=2026-12-16T14:41Z from=吴律 owner=1] [image image_key=img_edit_1] ⏎ 编辑后的说明',
  );
  assert.deepEqual(editedLark, {
    media: [{ kind: 'image', count: 1 }],
    text: '编辑后的说明',
  });

  // Agent note prefix ([note from the agent]) and event-line prefix ([source=... kind=...]) are stripped
  const agentNote = parseTaskInput('[note from the agent] 补充背景 ⏎ 第二行');
  assert.deepEqual(agentNote, {
    media: [],
    text: '补充背景\n第二行',
  });
  const eventLine = parseTaskInput(
    '[source=email kind=email.received message_id=m1 event=e1 subject=mail:1 time=2026-12-16T14:40Z] 收到邮件通知',
  );
  assert.deepEqual(eventLine, {
    media: [],
    text: '收到邮件通知',
  });

  // Literal ⏎ inside inline code or adjacent characters is preserved; consecutive ` ⏎ ⏎ ` restores blank line
  const literalArrow = parseTaskInput('[chat=oc_1 from=吴律] 行内代码 `⏎` 和按下⏎键不应拆行 ⏎ ⏎ 第二段');
  assert.deepEqual(literalArrow, {
    media: [],
    text: '行内代码 `⏎` 和按下⏎键不应拆行\n\n第二段',
  });

  // Attachment without leading daemon metadata prefix must still be extracted cleanly
  const noPrefix = parseTaskInput('[image image_key=img_v3_only] ⏎ 请帮忙看下');
  assert.deepEqual(noPrefix, {
    media: [{ kind: 'image', count: 1 }],
    text: '请帮忙看下',
  });

  // Attachment-only request produces media pill with empty text
  const mediaOnly = parseTaskInput('[chat=oc_1 from=吴律] [file file_key=f_001]');
  assert.deepEqual(mediaOnly, {
    media: [{ kind: 'file', count: 1 }],
    text: '',
  });

  // Ordinary bracket tags written by humans are preserved
  const normalTag = parseTaskInput('[WIP] 修复抽屉样式');
  assert.deepEqual(normalTag, {
    media: [],
    text: '[WIP] 修复抽屉样式',
  });

  assert.deepEqual(parseTaskInput(''), { media: [], text: '' });
});

test('formatTaskModelSummary deduplicates model effort suffix and formats separate effort cleanly', () => {
  assert.deepEqual(formatTaskModelSummary('gemini-4-neon-high', 'high'), {
    label: 'gemini-4-neon-high',
    hasEffort: true,
  });
  assert.deepEqual(formatTaskModelSummary('gemini-4-neon', 'high'), {
    label: 'gemini-4-neon · high',
    hasEffort: true,
  });
  assert.deepEqual(formatTaskModelSummary('gpt-5.4', ''), {
    label: 'gpt-5.4',
    hasEffort: false,
  });
  assert.deepEqual(formatTaskModelSummary('', 'medium'), {
    label: 'medium',
    hasEffort: true,
  });
  assert.equal(formatTaskModelSummary('', ''), null);
});

test('resolveTimelineStepMeta assigns semantic tones, report badges, and running pulse', () => {
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.turn_started', detail: '' }, { isLatest: true, isRunning: true }),
    { tone: 'info', detailState: null, active: true },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.turn_started', detail: '' }, { isLatest: false, isRunning: true }),
    { tone: 'info', detailState: null, active: false },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.reported', detail: 'done' }, { isLatest: true, isRunning: false }),
    { tone: 'ok', detailState: 'done', active: false },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.reported', detail: 'needs_user' }),
    { tone: 'warn', detailState: 'needs_user', active: false },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.reported', detail: 'failed' }),
    { tone: 'bad', detailState: 'failed', active: false },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.report_sent', detail: '' }),
    { tone: 'ok', detailState: null, active: false },
  );
  assert.deepEqual(
    resolveTimelineStepMeta({ kind: 'task.created', detail: '' }),
    { tone: 'neutral', detailState: null, active: false },
  );
});

test('task detail drawer enforces hidden guard, responsive full-width, reduced-motion, and padded evidence footer', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);

  assert.match(css, /\.drawer\.task-drawer\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.drawer\.task-drawer\s*\{\s*width:\s*100vw;\s*\}/);
  assert.match(css, /\.drawer\.task-drawer\s*\{[^}]*max-width:\s*100%;/);
  assert.match(css, /@media\s*\(max-height:\s*620px\)\s*\{[\s\S]*?\.drawer\.task-drawer\s*\{\s*overflow-y:\s*auto;\s*\}/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.task-timeline-item\.is-active::before\s*\{\s*animation:\s*none;\s*\}/);
  assert.match(css, /\.task-card-head\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(css, /\.task-card-meta\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?text-overflow:\s*ellipsis;/);
  assert.match(css, /\.task-stop-confirm\s*\{[^}]*background:\s*var\(--conv-canvas\)/);
  assert.match(css, /\.task-drawer-hero\s*\{[\s\S]*?max-height:\s*45dvh;/);
  assert.doesNotMatch(css, /^\.(?:drawer-title-row|session-head|request-line)\b/m);
  assert.doesNotMatch(css, /\.exec\.all-requests\b/);

  assert.match(js, /openDrawer\(t\("任务详情"\),\s*shell,\s*card,\s*'wide task-drawer',\s*\{\s*customHeader:\s*true\s*\}\)/);
  assert.match(js, /restoreDrawerFocus\(hadFocus\)/);
  assert.match(js, /const showEvidenceLink = !sourceState\.activityOnly;/);
  assert.match(js, /delete pane\.dataset\.loaded;/);
  assert.match(js, /class:\s*'btn small task-evidence-link'/);
  assert.doesNotMatch(js, /requestSection\(task\),\s*\n\s*h\('a',\s*\{\s*class:\s*'link'/);
});
