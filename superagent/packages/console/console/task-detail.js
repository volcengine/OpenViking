// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Pure display helpers for the background task detail drawer:
// clean daemon-authenticated metadata prefixes, restore inline `⏎` line breaks,
// extract attachment pills via parseInboundContent, deduplicate model/effort
// display labels, and assign semantic tones to timeline steps.

import { parseInboundContent } from './activity-card.js';

const DAEMON_PREFIX_RES = [
  /^\[Lark edit of message_id=[^\]]*\]\s*/i,
  /^\[note from the agent\]\s*/i,
  /^\[(?:chat|source|event|time|from|message_id|msg|thread|reply_to|quote|sender|owner|external|chat_type|kind|instance|subject|actor)=[^\]]*\]\s*/i,
];
const INLINE_NEWLINE_RE = /(?:^|[ \t]+)⏎(?:(?=[ \t]+⏎)|[ \t]+|$)/g;

const KNOWN_REPORT_STATES = new Set(['done', 'needs_user', 'blocked', 'failed', 'dropped', 'progress']);

function stripDaemonPrefixes(line) {
  let out = line;
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of DAEMON_PREFIX_RES) {
      const next = out.replace(pattern, '');
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
  }
  return out;
}

/**
 * Strip daemon-authenticated prefixes (such as `[Lark edit of message_id=...]`,
 * `[chat=... from=...]`, `[source=... kind=...]`, and `[note from the agent]`),
 * restore serialized ` ⏎ ` inline line breaks without splitting literal `⏎`
 * inside prose or inline code, and extract raw connector attachment keys into
 * clean media pills while preserving ordinary bracket tags like `[WIP]`.
 */
export function parseTaskInput(rawText) {
  const source = String(rawText ?? '');
  if (!source.trim()) return { media: [], text: '' };
  const stripped = source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(stripDaemonPrefixes)
    .join('\n')
    .replace(INLINE_NEWLINE_RE, '\n');
  return parseInboundContent(stripped);
}

/**
 * Combine model ID and reasoning effort into one compact label without
 * duplicating effort when the model ID already ends with `-<effort>`
 * (e.g. `gemini-4-neon-high` + `high` -> `gemini-4-neon-high`).
 */
export function formatTaskModelSummary(model, effort) {
  const cleanModel = String(model ?? '').trim();
  const cleanEffort = String(effort ?? '').trim();
  if (!cleanModel && !cleanEffort) return null;
  if (!cleanModel) return { label: cleanEffort, hasEffort: true };
  if (!cleanEffort) return { label: cleanModel, hasEffort: false };
  const suffix = `-${cleanEffort.toLowerCase()}`;
  if (cleanModel.toLowerCase().endsWith(suffix)) {
    return { label: cleanModel, hasEffort: true };
  }
  return { label: `${cleanModel} · ${cleanEffort}`, hasEffort: true };
}

/**
 * Derive visual tone, normalized report detail state, and live-running pulse
 * flag for a task timeline step.
 */
export function resolveTimelineStepMeta(step, { isLatest = false, isRunning = false } = {}) {
  const kind = String(step?.kind ?? '');
  const rawDetail = String(step?.detail ?? '').trim();
  const normalizedDetail = rawDetail.toLowerCase();
  const detailState = kind === 'task.reported' && KNOWN_REPORT_STATES.has(normalizedDetail)
    ? normalizedDetail
    : null;

  let tone = 'neutral';
  if (kind === 'task.turn_started') {
    tone = 'info';
  } else if (kind === 'task.turn_completed' || kind === 'task.report_sent' || kind === 'task.delivered') {
    tone = 'ok';
  } else if (kind === 'task.reported') {
    if (detailState === 'done') tone = 'ok';
    else if (detailState === 'needs_user' || detailState === 'blocked') tone = 'warn';
    else if (detailState === 'failed') tone = 'bad';
    else if (detailState === 'progress') tone = 'info';
  } else if (kind === 'task.report_failed') {
    tone = 'bad';
  } else if (kind === 'task.report_partial' || kind === 'task.report_settled' || kind === 'task.report_uncertain' || kind === 'task.unrelayed' || kind === 'task.report_handed_back') {
    tone = 'warn';
  } else if (kind === 'task.reopened' || kind === 'task.report_queued' || kind === 'task.runtime_switched') {
    tone = 'info';
  }

  const active = Boolean(isLatest && isRunning && kind === 'task.turn_started');
  return { tone, detailState, active };
}
