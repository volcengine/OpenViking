// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { estimateTokens } from '../../../daemon/src/token-estimate.mjs';

// Budget the entire user payload, including JSON syntax, references and nested
// excerpts. Reserve a quarter of a 256K window for instructions, schema, output
// and tokenizer differences. This is an estimate, not a provider token count.
export const historyInputTokens = 192 * 1024;
export const materialTokens = value => estimateTokens(JSON.stringify(value));

const gap = ' …[中间内容已省略]… ';

// Keep both the opening request and final corrections. Count the escaped form
// actually sent to Ark and never split a surrogate pair.
function excerpt(text, tokens) {
  // Even plain ASCII uses at least one quarter token per character.
  let lo = 0, hi = Math.min(text.length, 4 * tokens);
  let result = gap;
  while (lo < hi) {
    const keep = Math.ceil((lo + hi) / 2);
    let head = Math.floor(keep / 2), tail = text.length - (keep - head);
    if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--;
    if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++;
    const candidate = text.slice(0, head) + gap + text.slice(tail);
    if (materialTokens(candidate) <= tokens) {
      result = candidate;
      lo = keep;
    } else hi = keep - 1;
  }
  return result;
}

// Select rows and split dialogue first. Only shorten individual bodies if
// the remaining evidence still cannot fit. Keep IDs for citation validation.
export function fitHistoryInput(input) {
  if (materialTokens(input) <= historyInputTokens) return input;
  const copy = structuredClone(input);
  const rows = copy.dialogue ?? copy.records;
  const action = copy.action && rows.find(row => row.id === copy.action);
  const direct = new Set([copy.action, ...(action?.inputs ?? []), ...(copy.seeds ?? []),
    ...(copy.pending ?? []), ...(copy.focus ?? []).map(m => m.id)]);
  const cited = new Set([...(copy.goal?.steps ?? []).map(s => s.id),
    ...(copy.checks ?? []).flatMap(c => c.evidence)]);
  const background = new Set(copy.background);
  // A long selected message can appear twice. One copy plus the focus ID
  // preserves more evidence than two truncated copies.
  for (const focus of copy.focus ?? []) {
    if (rows.some(row => row.id === focus.id && row.text === focus.text)) delete focus.text;
  }
  if (materialTokens(copy) <= historyInputTokens) return copy;

  const fields = [];
  const marker = materialTokens(gap);
  const placeholder = materialTokens({ text: gap, clipped: true });
  function reserve(item, priority) {
    if (!item?.text) return;
    const { text, clipped, deltas } = item;
    // Both forms have the same surrounding JSON. Allow one token for
    // rounding the difference and skip fields too short to save space.
    const cost = materialTokens({ text, clipped, deltas }) - placeholder + 1;
    if (cost <= 1) return;
    fields.push({ item, priority, text, cost, clipped, deltas });
    item.text = gap;
    item.clipped = true;
    // Numeric claims must have a matching excerpt in this exact request.
    delete item.deltas;
  }
  for (const row of rows) {
    reserve(row, direct.has(row.id) ? 0 : cited.has(row.id) ? 1 : background.has(row.id) ? 3 : 2);
    for (const block of row.memory ?? []) reserve(block, 0);
    for (const quote of row.excerpts ?? []) reserve(quote, 2);
    reserve(row.previousReply, 2);
    for (const reply of row.replies ?? []) reserve(reply, 3);
  }
  for (const focus of copy.focus ?? []) reserve(focus, 0);
  let available = historyInputTokens - materialTokens(copy);
  if (available < 0) throw new Error('history_too_large');
  // Within one tier, restore short texts first and share the rest fairly.
  fields.sort((a, b) => a.priority - b.priority || a.cost - b.cost);
  for (let i = 0; i < fields.length;) {
    let end = i + 1;
    while (end < fields.length && fields[end].priority === fields[i].priority) end++;
    for (; i < end; i++) {
      const { item, text, cost, clipped, deltas } = fields[i];
      const share = Math.floor(available / (end - i));
      // Derived line counts should never crowd out the source text.
      const plain = deltas && cost > share ? materialTokens({ text, clipped }) - placeholder + 1 : cost;
      if (plain <= share) {
        item.text = text;
        if (clipped === undefined) delete item.clipped;
        else item.clipped = clipped;
        if (deltas && cost <= share) item.deltas = deltas;
        available -= plain;
      } else if (share > 1) {
        item.text = excerpt(text, share + marker - 1);
        available -= materialTokens(item.text) - marker + 1;
      }
    }
  }
  if (materialTokens(copy) > historyInputTokens) throw new Error('history_too_large');
  return copy;
}
