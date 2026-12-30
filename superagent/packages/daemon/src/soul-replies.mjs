// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { rolePresetText } from './conversation-policy.mjs';

// Match complete lines. Never infer settings from arbitrary persona prose.
export const sentences = {
  preferReactionAck: ['仅需简单认可时，优先用一个合适的表情回应。', '仅需简单认可时，优先用简短文字回应。'],
  preferOnIt: ['接手明显耗时的独立任务时，优先按需添加临时 OnIt 表情。', '接手明显耗时的独立任务时，默认不添加临时 OnIt 表情。'],
  avoidRoutineAck: ['默认省略收到、开始处理、排队等例行文字确认。', '按实际需要决定是否发送简短的文字确认。'],
};

const names = { direct: '私聊', group: '群聊' };
const keys = Object.keys(sentences);
const scopes = Object.keys(names);
const fields = scopes.flatMap(scope => keys.map(key => scope + '.' + key));
const heading = '## 回复与沟通策略';
const common = [
  '### 通用原则',
  '- 在授权、隐私和渠道规则允许的范围内，优先遵从用户本次明确要求。能直接回答就给结果，不用表情代替答案。',
  '- 把通过 Steer 追加的独立请求当作新请求。制作并校验文件、多来源检索等明显耗时的工作，按相应会话偏好在接手时处理。连续请求优先只为等待最久的一项标记一次，补充、纠正和排队变化不逐条确认。',
  '- 临时 OnIt 只加在目标明确的原请求上。要求静默、仅向主人汇报或渠道不支持时跳过，表情失败不补发文字。',
  '- 按用户要求汇报进度。通常把计算值、制表和校验过程留到最终交付。需要用户决策、能立即采取行动或存在重要风险时及时说明，必要时提问，完成后交付完整结果。',
];

const english = {
  heading: '## Reply and communication preferences',
  names: { direct: 'Direct chats', group: 'Group chats' },
  sentences: {
    preferReactionAck: ['Prefer a single reaction when acknowledgement alone is enough.', 'Prefer a short text when acknowledgement alone is enough.'],
    preferOnIt: ['Prefer a temporary OnIt at handoff for independent requests with a clear wait.', 'Skip temporary OnIt by default when taking on a long task.'],
    avoidRoutineAck: ['Skip routine acceptance, starting and queue notices.', 'Use brief text acknowledgements when useful.'],
  },
  common: [
    '### General principles',
    '- Honor explicit instructions within authorization, privacy and channel limits. Answer simple questions directly. A reaction cannot replace an answer.',
    '- Treat an independent request received via Steer like a new turn. Consider the wait for file creation and checks or multi-source research. In a burst prefer one indicator for the clearest long wait, skipping corrections, details and queue changes.',
    '- Only mark an unambiguous original request. Skip silent work, owner-only reports and unsupported channels. A failed reaction needs no text fallback.',
    '- Give requested updates. Save routine calculations and checks for delivery. Share actionable findings, decisions and material risks promptly. Ask necessary questions and deliver the full result.',
  ],
};
const chinese = { heading, names, sentences, common };
const reservedHeading = /^ {0,3}#{1,6}\s*(?:回复与沟通策略|Reply and communication preferences|群聊与降噪策略|Group & Noise Policy|Acknowledging new work)/i;
const isTitle = row => row === english.heading || row === chinese.heading;

const custom = () => { throw new Error('reply_policy_custom'); };
const line = (style, key, value) => '- ' + style.sentences[key][value ? 0 : 1];
function check(preferences) {
  const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
  if (!exact(preferences, scopes) || !scopes.every(scope => exact(preferences[scope], keys))) throw new Error('invalid_governance');
  for (const scope of scopes) for (const key of keys) {
    if (typeof preferences?.[scope]?.[key] !== 'boolean') throw new Error('invalid_governance');
  }
}

// Only replace the unedited acknowledgement subsection shipped with presets.
// Match the complete block, including its boundary, never isolated sentences.
let seedRows;
function seedLength(rows, index) {
  if (!seedRows) {
    const preset = rolePresetText('colleague').split('\n');
    const start = preset.indexOf('### Acknowledging new work');
    const end = preset.indexOf('### Showing work in progress', start + 1);
    if (start < 0 || end <= start) return 0;
    seedRows = preset.slice(start, end + 1);
  }
  return seedRows.every((row, i) => rows[index + i] === row) ? seedRows.length - 1 : 0;
}

function section(text) {
  const rows = text.split('\n');
  const clean = rows.map(row => row.replace(/\r$/, ''));
  clean[0] = clean[0].replace(/^\uFEFF/, '');
  const starts = [];
  let seed, protectedHeading = false;
  let fence = '', comment = false;
  for (const [i, raw] of clean.entries()) {
    const marker = /^ {0,3}([\x60~]{3,})/.exec(raw)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && raw.trim() === marker) fence = '';
      continue;
    }
    if (!comment && marker) { fence = marker; continue; }
    if (!comment && reservedHeading.test(raw) && !isTitle(raw)) {
      const count = raw === '### Acknowledging new work' && clean[starts.at(-1)] === '## Default behavior'
        ? seedLength(clean, i) : 0;
      if (!count || seed) protectedHeading = true;
      else seed = { index: i, count };
    }
    if (comment || raw.includes('<!--')) {
      if (raw.includes('<!--') || raw.includes('-->')) comment = raw.lastIndexOf('<!--') > raw.lastIndexOf('-->');
      continue;
    }
    if (/^ {0,3}#{1,2}(?:\s|$)/.test(raw)) starts.push(i);
  }
  const candidates = starts.filter(i => isTitle(clean[i]));
  const start = candidates[0];
  const end = starts.find(i => i > start) ?? rows.length;
  const ambiguous = protectedHeading || candidates.length > 1 || Boolean(fence || comment);
  return { rows, clean, start, end, ambiguous, seed, standing: starts.find(i => clean[i] === '## 常驻行为约束 (Standing Rules)') };
}

function inspect(text, fallback) {
  const values = structuredClone(fallback ?? Object.fromEntries(scopes.map(s => [s, Object.fromEntries(keys.map(k => [k, true]))])));
  const info = section(text);
  const { clean, start, end, ambiguous } = info;
  const locations = new Map();
  const result = (mode, customFields = []) => ({
    replyPolicy: { mode, customFields, writable: customFields.length < fields.length },
    replyPreferences: values, locations, info,
  });
  if (start !== undefined && clean.slice(start, end).some(s => /<!--|-->|^ {0,3}(?:~{3,}|\x60{3,})/.test(s))) return result('custom', fields.slice());
  if (ambiguous) return result('custom', fields.slice());
  if (start === undefined) return result('missing');
  const style = clean[start] === english.heading ? english : chinese;
  const unknown = [];
  for (const scope of scopes) {
    const indices = [];
    for (let i = start + 1; i < end; i++) if (clean[i] === '### ' + style.names[scope]) indices.push(i);
    const lines = [];
    if (indices.length === 1) {
      for (let i = indices[0] + 1; i < end && !/^ *#{1,6}\s/.test(clean[i]); i++) {
        if (clean[i].trim()) lines.push(i);
      }
    }
    for (const key of keys) {
      const field = scope + '.' + key;
      const matches = lines.filter(i => clean[i] === line(style, key, true) || clean[i] === line(style, key, false));
      if (matches.length !== 1 || lines.length > keys.length) { unknown.push(field); continue; }
      locations.set(field, matches[0]);
      values[scope][key] = clean[matches[0]] === line(style, key, true);
    }
  }
  // An incomplete replacement cannot safely supersede a full default block.
  if (info.seed && unknown.length) return result('custom', fields.slice());
  return result(unknown.length ? 'custom' : 'managed', unknown);
}

export function readReplySoul(text, fallback) {
  const { replyPolicy, replyPreferences } = inspect(text, fallback);
  return { replyPolicy, replyPreferences };
}

export function replyLanguage(text) {
  const { clean, start, seed } = section(text);
  if (start !== undefined) return clean[start] === english.heading ? 'en-US' : 'zh-CN';
  if (seed) return 'en-US';
  return /[a-z]/i.test(text) && !/\p{Script=Han}/u.test(text) ? 'en-US' : 'zh-CN';
}

export function syncReplySoul(text, preferences, fallback, language) {
  check(preferences);
  const { replyPolicy, locations, info } = inspect(text, fallback);
  const { rows, clean, start, standing, seed } = info;
  const useEnglish = start === undefined ? (language ?? replyLanguage(text)) === 'en-US' : clean[start] === english.heading;
  const style = useEnglish ? english : chinese;
  if (replyPolicy.mode === 'managed' || replyPolicy.mode === 'custom') {
    if (!replyPolicy.writable || (replyPolicy.customFields.length && !fallback)) custom();
    for (const field of fields) {
      const [scope, key] = field.split('.');
      const i = locations.get(field);
      if (i === undefined) {
        if (preferences[scope][key] !== fallback[scope][key]) custom();
      } else rows[i] = line(style, key, preferences[scope][key]) + (rows[i].endsWith('\r') ? '\r' : '');
    }
    if (seed) rows.splice(seed.index, seed.count);
    return rows.join('\n');
  }
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const block = [style.heading, '', ...scopes.flatMap(scope => ['### ' + style.names[scope],
    ...keys.map(k => line(style, k, preferences[scope][k])), '']), ...style.common].join(nl);
  if (seed) rows.splice(seed.index, seed.count);
  if (standing !== undefined) {
    const at = seed && seed.index < standing ? standing - seed.count : standing;
    rows.splice(at, 0, block + nl + (nl === '\r\n' ? '\r' : ''));
    return rows.join('\n');
  }
  text = rows.join('\n');
  return text + (text.length ? (text.endsWith('\n') ? nl : nl + nl) : '') + block + nl;
}

// Only a byte-preserving form round-trip may remove a block from the form fields.
export function withoutReplySection(text) {
  const { rows, start, end } = section(text);
  if (start === undefined) return text;
  rows.splice(start, end - start);
  return rows.join('\n');
}
