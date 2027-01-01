// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  clipPreviewText,
  parseInboundContent,
  resolveDecisionPresentation,
  resolveDeliveryTone,
  splitInlineCode,
  splitReplySegments,
} from '../console/activity-card.js';

test('parseInboundContent strips raw connector media keys across channels while keeping plain indentation', () => {
  const withImage = parseInboundContent('[image image_key=img_v3_0218e_84a204a2-932e-4e83-95ca-75b9aef140dg] 切换tab，这边有个动画，哪里来的');
  assert.deepEqual(withImage, {
    media: [{ kind: 'image', count: 1 }],
    text: '切换tab，这边有个动画，哪里来的',
  });

  const multi = parseInboundContent('[image image_key=a] [image image_key=b] [file file_key=f1] 帮我对比一下');
  assert.deepEqual(multi, {
    media: [{ kind: 'image', count: 2 }, { kind: 'file', count: 1 }],
    text: '帮我对比一下',
  });

  const plainZh = parseInboundContent('[图片] [语音] 帮我听一下');
  assert.deepEqual(plainZh, {
    media: [{ kind: 'image', count: 1 }, { kind: 'audio', count: 1 }],
    text: '帮我听一下',
  });

  // Slack / OneBot / Email generic [attachment ...] markers
  const slack = parseInboundContent('[attachment type=image id=F08XYZ123 name="screen.png"] 帮忙看看');
  assert.deepEqual(slack, {
    media: [{ kind: 'image', count: 1 }],
    text: '帮忙看看',
  });

  const emailAttachment = parseInboundContent('请看附件\n[attachment 01 name="report.pdf" size=120KB]');
  assert.deepEqual(emailAttachment, {
    media: [{ kind: 'file', count: 1 }],
    text: '请看附件',
  });

  // Weixin and plain English markers
  const weixin = parseInboundContent('[image attachment] [file attachment name="report.pdf"] 对比一下');
  assert.deepEqual(weixin, {
    media: [{ kind: 'image', count: 1 }, { kind: 'file', count: 1 }],
    text: '对比一下',
  });

  const onebotSticker = parseInboundContent('[sticker]');
  assert.deepEqual(onebotSticker, {
    media: [{ kind: 'sticker', count: 1 }],
    text: '',
  });

  const mediaOnly = parseInboundContent('', 'image');
  assert.deepEqual(mediaOnly, {
    media: [{ kind: 'image', count: 1 }],
    text: '',
  });

  const normalBrackets = parseInboundContent('[WIP] 发布单 1269274045442 可以切流量吗');
  assert.deepEqual(normalBrackets, {
    media: [],
    text: '[WIP] 发布单 1269274045442 可以切流量吗',
  });

  // Unrelated plain text keeps indentation and alignment intact
  const indented = '  if (ok) {\n    return  1;\n  }';
  assert.deepEqual(parseInboundContent(indented), {
    media: [],
    text: indented,
  });
});

test('splitReplySegments parses inline code and fenced code blocks safely including edge cases', () => {
  assert.deepEqual(splitInlineCode('来自 `@openviking/react` 的 `console.css`'), [
    { type: 'text', value: '来自 ' },
    { type: 'code', value: '@openviking/react' },
    { type: 'text', value: ' 的 ' },
    { type: 'code', value: 'console.css' },
  ]);

  const reply = [
    '来自 `@openviking/react`：',
    '```css',
    '.panel:not([hidden]) { animation: slide 260ms; }',
    '```',
    '建议去掉常驻 `animation`。',
  ].join('\n');
  assert.deepEqual(splitReplySegments(reply), [
    {
      type: 'prose',
      segments: [
        { type: 'text', value: '来自 ' },
        { type: 'code', value: '@openviking/react' },
        { type: 'text', value: '：' },
      ],
    },
    {
      type: 'fence',
      lang: 'css',
      value: '.panel:not([hidden]) { animation: slide 260ms; }',
    },
    {
      type: 'prose',
      segments: [
        { type: 'text', value: '建议去掉常驻 ' },
        { type: 'code', value: 'animation' },
        { type: 'text', value: '。' },
      ],
    },
  ]);

  // Empty fenced block closes cleanly and does not swallow subsequent prose
  const emptyFence = splitReplySegments('示例：\n```js\n```\n后续正常正文');
  assert.deepEqual(emptyFence, [
    { type: 'prose', segments: [{ type: 'text', value: '示例：' }] },
    { type: 'fence', lang: 'js', value: '' },
    { type: 'prose', segments: [{ type: 'text', value: '后续正常正文' }] },
  ]);

  // Mid-line triple backticks do not start a fenced code block
  const midLine = splitReplySegments('请不要用 ```\n这是普通正文第二行');
  assert.equal(midLine.length, 1);
  assert.equal(midLine[0].type, 'prose');

  // Info strings with `#` or extra attributes do not invert code and prose
  const specialInfo = splitReplySegments('前文\n```c#\nvar x = 1;\n```\n后文\n```ts title="a.ts"\nconst y = 2;\n```\n结束');
  assert.deepEqual(specialInfo.map((b) => [b.type, b.lang ?? null, b.value ?? b.segments[0].value]), [
    ['prose', null, '前文'],
    ['fence', 'c#', 'var x = 1;'],
    ['prose', null, '后文'],
    ['fence', 'ts', 'const y = 2;'],
    ['prose', null, '结束'],
  ]);

  // Single-line backtick spans like ```foo``` stay prose rather than opening a fence
  const inlineTriple = splitReplySegments('```foo```\n普通下一行');
  assert.equal(inlineTriple.length, 1);
  assert.equal(inlineTriple[0].type, 'prose');

  // Unterminated fence from preview clipping still closes cleanly as a fence block
  const truncated = '示例：\n```js\nconst x = 1;';
  const blocks = splitReplySegments(truncated);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, 'fence');
  assert.equal(blocks[1].value, 'const x = 1;');
});

test('clipPreviewText folds long replies and trims orphan opening fences without dropping closing fences', () => {
  const short = clipPreviewText('收到，已处理。', 480, 8);
  assert.deepEqual(short, { clipped: false, text: '收到，已处理。' });

  const orphanFence = ['line1', 'line2', 'line3', '```css', '.a { color: red; }'].join('\n');
  const folded = clipPreviewText(orphanFence, 480, 4);
  assert.equal(folded.clipped, true);
  assert.equal(folded.text, 'line1\nline2\nline3');

  // Character limit cutting immediately after "\n```js\n" still strips the orphan fence header
  const charBoundary = clipPreviewText('12345678\n```js\nconst a = 1;\nconst b = 2;', 15, 8);
  assert.equal(charBoundary.clipped, true);
  assert.equal(charBoundary.text, '12345678');

  // Cutting right after a closing ``` keeps the complete code block intact
  const afterClose = clipPreviewText('前文\n```js\nconst x = 1;\n```\n后续很长很长', 480, 4);
  assert.equal(afterClose.clipped, true);
  assert.equal(afterClose.text, '前文\n```js\nconst x = 1;\n```');
  assert.deepEqual(splitReplySegments(afterClose.text), [
    { type: 'prose', segments: [{ type: 'text', value: '前文' }] },
    { type: 'fence', lang: 'js', value: 'const x = 1;' },
  ]);
});

test('Activity Plan 2 paired split cards preserve dual-theme tokens, cascade order, responsive collapse, and clean default view', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);

  assert.match(css, /--conv-card:\s*light-dark\(/);
  assert.match(css, /--conv-card-hover:\s*light-dark\(/);
  assert.match(css, /--violet:\s*light-dark\(/);
  assert.match(css, /--teal:\s*light-dark\(/);
  assert.match(css, /--answer-reply-bg:\s*light-dark\(/);
  assert.match(css, /--answer-running-bg:\s*light-dark\(/);
  assert.match(css, /--answer-task-bg:\s*light-dark\(/);
  assert.match(css, /--answer-reaction-bg:\s*light-dark\(/);
  assert.match(css, /\.conv-pair-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*35%\)\s+36px\s+minmax\(0,\s*1fr\)/);
  assert.match(css, /\.conv-bridge\s*\{/);
  assert.match(css, /\.conv-bridge\.tone-running\s+\.conv-bridge-icon\s*\{/);
  assert.match(css, /\.conv-answer-box\s*\{/);
  assert.match(css, /\.conv-answer-box\.tone-reply\s*\{/);
  assert.match(css, /\.conv-answer-box\.tone-running::before\s*\{/);
  assert.match(css, /\.conv-answer-box\.tone-queued\s*\{/);
  assert.match(css, /\.conv-answer-box\.tone-reaction\s*\{/);
  assert.match(css, /\.conv-answer-box\.tone-bad\s*\{/);
  assert.match(css, /\.decision-spinner\s*\{/);
  assert.match(css, /\.decision-live-dot::after\s*\{/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.decision-spinner[\s\S]*?\.conv-answer-box\.tone-running::before/);
  assert.match(css, /\.conv-media-pill\s*\{/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.conv-pair-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.conv-bridge-icon\s*\{[^}]*transform:\s*rotate\(90deg\)/);

  // `.conv-row.grouped` and `.conv-row.is-running` must precede hover/focused/is-active
  const idxGrouped = css.indexOf('.conv-row.grouped {');
  const idxRunning = css.indexOf('.conv-row.is-running {');
  const idxFocused = css.indexOf('.conv-row.focused {');
  const idxActive = css.indexOf('.conv-row.is-active {');
  assert.ok(idxGrouped !== -1 && idxRunning !== -1 && idxFocused !== -1 && idxActive !== -1);
  assert.ok(idxGrouped < idxFocused && idxGrouped < idxActive, '.conv-row.grouped must precede .focused and .is-active');
  assert.ok(idxRunning < idxFocused && idxRunning < idxActive, '.conv-row.is-running must precede .focused and .is-active');
  assert.match(css, /\.conv-row\.is-running:not\(\.focused\):not\(\.is-active\):hover\s*\{/);
  assert.match(css, /@keyframes\s+decision-beam\s*\{[\s\S]*?transform:\s*translateX\(/);
  assert.match(css, /@keyframes\s+decision-bridge-pulse\s*\{[\s\S]*?transform:\s*scale\(/);
  assert.match(css, /\.conv-row\.grouped\.focused\s*\{/);

  // roundDecisionMeta maps icon glyph from presentation.iconKind and null-guards reply.action
  const metaSection = js.slice(js.indexOf('const DECISION_GLYPH ='), js.indexOf('function decisionIconSvg('));
  assert.match(metaSection, /reply\.action\s*&&\s*reply\.action\s*!==\s*'message\.reply'/);
  assert.match(metaSection, /DECISION_GLYPH\[presentation\.iconKind\]/);

  // activity-inspector reuses resolveDeliveryTone from activity-card instead of duplicating logic
  const inspectorJs = await readFile(new URL('../console/activity-inspector.js', import.meta.url), 'utf8');
  assert.match(inspectorJs, /import\s*\{\s*resolveDeliveryTone\s*\}\s*from\s*'\.\/activity-card\.js'/);
  assert.match(inspectorJs, /resolveDeliveryTone\(deliveryReplies\)/);

  // Default card view hides internal #seq link while keeping data-seq & aria-current and single duration placement
  const roundViewSection = js.slice(js.indexOf('function roundView('), js.indexOf('function taskChip('));
  assert.match(roundViewSection, /'data-seq':\s*round\.seq != null/);
  assert.match(roundViewSection, /'aria-current':\s*focused \? 'location' : null/);
  assert.match(roundViewSection, /class:\s*'conv-pair-grid'/);
  assert.match(roundViewSection, /class:\s*'conv-card-actions'/);
  assert.match(roundViewSection, /resolveDecisionPresentation\(round\)/);
  assert.match(roundViewSection, /renderDecisionIcon\(presentation\)/);
  assert.doesNotMatch(roundViewSection, /`#\$\{round\.seq\}`/, 'default card view should tuck internal #seq into the inspection drawer');
  const execPartsSection = roundViewSection.slice(roundViewSection.indexOf('const execParts ='), roundViewSection.indexOf('const isBasisActive ='));
  assert.doesNotMatch(execPartsSection, /duration\(round\.durationMs\)/, 'durationMs is already shown in .decision-head and should not duplicate in footer');
});

test('resolveDecisionPresentation differentiates reply, running, queued, task, silent, reaction, covered, and error states', () => {
  assert.equal(resolveDeliveryTone([]), null);
  assert.equal(resolveDeliveryTone([{ state: 'sent' }]), 'ok');
  assert.equal(resolveDeliveryTone([{ state: 'sent' }, { state: 'queued' }]), 'running');
  assert.equal(resolveDeliveryTone([{ state: 'sent' }, { state: 'uncertain' }]), 'warn');
  assert.equal(resolveDeliveryTone([{ state: 'sent' }, { state: 'failed' }]), 'bad');
  assert.equal(resolveDeliveryTone([{ state: 'blocked' }]), 'bad');

  const replied = resolveDecisionPresentation({
    decision: 'reply',
    replies: [{ state: 'sent', action: 'message.reply', text: 'OK' }],
    tasks: [],
  });
  assert.deepEqual(replied, {
    kind: 'reply',
    iconKind: 'check',
    iconTone: 'ok',
    answerTone: 'tone-reply',
    bridgeTone: 'tone-reply',
    isRunning: false,
    isQuiet: false,
    tagKind: null,
    tagTone: null,
    deliveryTone: 'ok',
  });

  const externalReply = resolveDecisionPresentation({
    decision: 'reply',
    replies: [{ state: 'sent', action: 'message.send', text: 'Forwarded' }],
    tasks: [],
  });
  assert.equal(externalReply.iconKind, 'send');
  assert.equal(externalReply.answerTone, 'tone-reply');

  const failedReply = resolveDecisionPresentation({
    decision: 'reply',
    replies: [{ state: 'failed', action: 'message.reply', text: 'Oops' }],
    tasks: [],
  });
  assert.equal(failedReply.iconKind, 'error');
  assert.equal(failedReply.iconTone, 'bad');
  assert.equal(failedReply.answerTone, 'tone-bad');
  assert.equal(failedReply.deliveryTone, 'bad');

  const queuedReply = resolveDecisionPresentation({
    decision: 'reply',
    replies: [{ state: 'queued', action: 'message.reply', text: 'Sending' }],
    tasks: [],
  });
  assert.equal(queuedReply.iconKind, 'spinner');
  assert.equal(queuedReply.isRunning, true);
  assert.equal(queuedReply.answerTone, 'tone-running');

  const processingStarted = resolveDecisionPresentation({ decision: 'processing', started: true, replies: [], tasks: [] });
  assert.equal(processingStarted.iconKind, 'spinner');
  assert.equal(processingStarted.iconTone, 'running');
  assert.equal(processingStarted.answerTone, 'tone-running');
  assert.equal(processingStarted.bridgeTone, 'tone-running');
  assert.equal(processingStarted.isRunning, true);
  assert.equal(processingStarted.tagKind, 'processing');
  assert.equal(processingStarted.tagTone, 'running');

  const held = resolveDecisionPresentation({ decision: 'held' });
  assert.equal(held.isRunning, false);
  assert.equal(held.isQuiet, true);
  assert.equal(held.tagKind, 'held');
  assert.equal(held.iconKind, 'silent');

  const processingPending = resolveDecisionPresentation({ decision: 'processing', started: false, replies: [], tasks: [] });
  assert.equal(processingPending.isRunning, true);
  assert.equal(processingPending.tagKind, 'pending');
  assert.equal(processingPending.iconKind, 'spinner');

  const queued = resolveDecisionPresentation({ decision: 'queued', replies: [], tasks: [] });
  assert.equal(queued.iconKind, 'clock');
  assert.equal(queued.answerTone, 'tone-queued');
  assert.equal(queued.isRunning, false);
  assert.equal(queued.tagKind, 'queued');

  const task = resolveDecisionPresentation({ decision: 'task', replies: [], tasks: [{ id: 't1', status: 'running' }] });
  assert.equal(task.iconKind, 'dispatch');
  assert.equal(task.iconTone, 'task');
  assert.equal(task.answerTone, 'tone-task');
  assert.equal(task.tagKind, 'task');
  assert.equal(task.tagTone, 'task');

  const taskFailedReply = resolveDecisionPresentation({
    decision: 'task',
    replies: [{ state: 'failed', action: 'message.reply', text: 'Ack failed' }],
    tasks: [{ id: 't2', status: 'running' }],
  });
  assert.equal(taskFailedReply.iconKind, 'dispatch');
  assert.equal(taskFailedReply.answerTone, 'tone-bad');
  assert.equal(taskFailedReply.bridgeTone, 'tone-bad');
  assert.equal(taskFailedReply.deliveryTone, 'bad');

  const nullActionReply = resolveDecisionPresentation({
    decision: 'reply',
    replies: [{ state: 'sent', action: null, text: 'Legacy reply' }],
    tasks: [],
  });
  assert.equal(nullActionReply.iconKind, 'check');
  assert.equal(nullActionReply.answerTone, 'tone-reply');

  const silent = resolveDecisionPresentation({ decision: 'silent', replies: [{ state: 'silent' }], tasks: [] });
  assert.equal(silent.iconKind, 'silent');
  assert.equal(silent.answerTone, 'tone-silent');
  assert.equal(silent.isQuiet, true);
  assert.equal(silent.tagKind, 'silent');

  const reaction = resolveDecisionPresentation({ decision: 'reaction', replies: [{ state: 'sent', reaction: 'THUMBSUP' }], tasks: [] });
  assert.equal(reaction.iconKind, 'smile');
  assert.equal(reaction.answerTone, 'tone-reaction');
  assert.equal(reaction.isQuiet, false);
  assert.equal(reaction.tagKind, 'reaction');
  assert.equal(reaction.deliveryTone, 'ok');

  const reactionFailed = resolveDecisionPresentation({ decision: 'reaction', replies: [{ state: 'failed', reaction: 'THUMBSUP' }], tasks: [] });
  assert.equal(reactionFailed.iconKind, 'error');
  assert.equal(reactionFailed.iconTone, 'bad');
  assert.equal(reactionFailed.answerTone, 'tone-bad');
  assert.equal(reactionFailed.bridgeTone, 'tone-bad');
  assert.equal(reactionFailed.tagKind, null);
  assert.equal(reactionFailed.deliveryTone, 'bad');

  const reactionQueued = resolveDecisionPresentation({ decision: 'reaction', replies: [{ state: 'queued', reaction: 'THUMBSUP' }], tasks: [] });
  assert.equal(reactionQueued.iconKind, 'spinner');
  assert.equal(reactionQueued.iconTone, 'running');
  assert.equal(reactionQueued.answerTone, 'tone-running');
  assert.equal(reactionQueued.isRunning, true);
  assert.equal(reactionQueued.deliveryTone, 'running');

  const reactionUncertain = resolveDecisionPresentation({ decision: 'reaction', replies: [{ state: 'uncertain', reaction: 'THUMBSUP' }], tasks: [] });
  assert.equal(reactionUncertain.iconKind, 'warn');
  assert.equal(reactionUncertain.answerTone, 'tone-warn');
  assert.equal(reactionUncertain.deliveryTone, 'warn');

  const covered = resolveDecisionPresentation({ decision: 'covered', replies: [], tasks: [] });
  assert.equal(covered.iconKind, 'merge');
  assert.equal(covered.answerTone, 'tone-covered');
  assert.equal(covered.isQuiet, true);
  assert.equal(covered.tagKind, 'covered');

  const recorded = resolveDecisionPresentation({ decision: 'recorded', replies: [], tasks: [] });
  assert.equal(recorded.iconKind, 'send');
  assert.equal(recorded.iconTone, 'info');
  assert.equal(recorded.answerTone, 'tone-info');
  assert.equal(recorded.tagKind, 'recorded');

  const missing = resolveDecisionPresentation({ decision: 'missing', replies: [], tasks: [] });
  assert.equal(missing.iconKind, 'warn');
  assert.equal(missing.answerTone, 'tone-warn');
  assert.equal(missing.tagKind, 'warn');

  const unrecorded = resolveDecisionPresentation({ decision: 'unrecorded', replies: [], tasks: [] });
  assert.equal(unrecorded.kind, 'unrecorded');
  assert.equal(unrecorded.iconKind, 'warn');
  assert.equal(unrecorded.answerTone, 'tone-warn');
  assert.equal(unrecorded.tagKind, 'warn');
});

test('Activity summary renders scheduling mode as a single read-only status chip without a misleading settings-link seg-pill', async () => {
  const [js, css] = await Promise.all([
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
  ]);

  const schedulerHelper = js.slice(js.indexOf('function schedulerChip('), js.indexOf('function schedulerChip(') + 320);
  assert.match(schedulerHelper, /h\('span',\s*\{\s*class:\s*`chip\$\{tone\}\s+conv-scheduler-chip`,\s*title:\s*desc\s*\},\s*schedulerLabel\(mode\)\)/);
  assert.doesNotMatch(schedulerHelper, /#\/settings/);
  assert.doesNotMatch(schedulerHelper, /seg-pill/);

  const summarySection = js.slice(js.indexOf('function drawSummary('), js.indexOf('drawSummary(data);'));
  assert.match(summarySection, /schedulerChip\(scheduler\)/);
  assert.doesNotMatch(summarySection, /class:\s*'seg-pill'/);
  assert.doesNotMatch(summarySection, /#\/settings/);

  // No segmented pill anywhere in console.js should disguise a jump to #/settings.
  assert.doesNotMatch(js, /seg-pill[^;\n]*#\/settings|#\/settings[^;\n]*seg-pill/);
  assert.match(css, /\.conv-scheduler-chip\s*\{\s*cursor:\s*default;\s*\}/);

  // Activity toolbar drops the redundant #/router-review link and moves load-older to the feed edge matching sortDesc.
  const toolbarSection = js.slice(js.indexOf("h('div', { class: 'conv-toolbar' }"), js.indexOf('if (focusSeq != null) {'));
  assert.doesNotMatch(toolbarSection, /#\/router-review/);
  assert.doesNotMatch(toolbarSection, /\bolderButton\b/);

  const drawListSection = js.slice(js.indexOf('function drawList() {'), js.indexOf('function preserveScrollDuring('));
  assert.match(drawListSection, /olderButton\.classList\.toggle\('is-down',\s*sortDesc\)/);
  assert.match(drawListSection, /if \(cursor\)\s*\{\s*if \(sortDesc\) nodes\.push\(olderWrap\);\s*else nodes\.unshift\(olderWrap\);\s*\}/);
  assert.match(css, /\.history-link\.is-down::before\s*\{/);
  assert.match(css, /\.conv-more\s*\{/);
});

test('Activity decision cards center bodyless headers without legacy .reaction offset and retain task history navigation', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);

  // No standalone legacy .reaction rule should leak margin-top onto .decision-icon.reaction or .chip.reaction.
  assert.doesNotMatch(css, /(?:^|\n)\.reaction\s*\{/);

  // Bodyless single-line decision cards apply .is-compact to center both the answer box and bridge arrow,
  // with consistent 14px horizontal padding across tones.
  const roundViewSection = js.slice(js.indexOf('function roundView('), js.indexOf('function taskChip('));
  assert.match(roundViewSection, /const hasAnswerBody = Boolean\(round\.tasks\.length \|\| responseStack\);/);
  assert.match(roundViewSection, /const isCompactCard = !hasAnswerBody;/);
  assert.match(roundViewSection, /conv-answer-box \$\{answerTone\} \$\{isCompactCard \? 'is-compact' : ''\}/);
  assert.match(roundViewSection, /conv-row \$\{isSilentCard \? 'is-silent' : ''\} \$\{isCompactCard \? 'is-compact' : ''\}/);
  assert.match(css, /\.conv-answer-box\.is-compact\s*\{[^}]*justify-content:\s*center;/);
  assert.match(css, /\.conv-row\.is-compact\s+\.conv-bridge\s*\{[^}]*align-items:\s*center;[^}]*padding-top:\s*0;/);
  assert.match(css, /\.conv-answer-box\.tone-reaction\s*\{[^}]*padding:\s*9px\s+14px;/);
  assert.match(css, /\.conv-answer-box\.tone-silent\s*\{[^}]*padding:\s*9px\s+14px;/);
  assert.match(css, /\.conv-answer-box\.tone-covered\s*\{[^}]*padding:\s*9px\s+14px;/);

  // Task history replaced the inline review form. Compact cards must
  // not depend on the old form's correction strip, even on a silent turn.
  assert.doesNotMatch(roundViewSection, /correctionStrip/);
  assert.match(roundViewSection, /journeyLink\(round\.seq,\s*round\.at\)/);
  assert.doesNotMatch(css, /\.review-action-btn/);

  // Sidebar places Background tasks directly below Activity and above Sessions,
  // and keeps Task Journey out of the top-level sidebar (opened as a drawer with deep links preserved).
  const html = await readFile(new URL('../console/index.html', import.meta.url), 'utf8');
  for (const key of ['router-review', 'quality']) {
    assert.equal(html.split('data-page="' + key + '"').length, 2);
  }
  assert.equal(html.includes('data-page="task-history"'), false, 'Task Journey should not occupy a standalone top-level sidebar tab');
  const idxActivity = html.indexOf('data-page="activity"');
  const idxTasks = html.indexOf('data-page="tasks"');
  const idxSessions = html.indexOf('data-page="router-review"');
  assert.ok(idxActivity !== -1 && idxTasks !== -1 && idxSessions !== -1);
  assert.ok(idxActivity < idxTasks && idxTasks < idxSessions, 'Background tasks nav link should sit immediately below Activity and above Sessions');
});
