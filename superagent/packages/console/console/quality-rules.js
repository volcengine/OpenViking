// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared by local sampling and both dashboard views. A factual observation
// may still be harmless. Only the meaning of a clue needs interpretation.
const feedbackRules = ['complaint','correction','repeatCorrection','takeover','chase'];
export const isFeedback = flags => feedbackRules.some(key => Object.hasOwn(flags ?? {},key));
export const semanticRules = new Set([...feedbackRules,'temporary','tablePreference']);

export const auditLimit = 100;
const priorityRules = ['redispatch','returned','thread','missing'];
export const isPriority = flags => priorityRules.some(key => Object.hasOwn(flags,key));

const groups = [
  ['speech', ['unanswered','chase','bots']],
  ['feedback', ['correction','repeatCorrection','complaint','takeover']],
  ['decision', ['missing','nudged','stale','sentMissing']],
  ['routing', ['redispatch','returned','repeatReturn','multi','handoffs','sameTitle','reopened']],
  ['execution', ['workerFailure','settingRefused','roundFailed','blocked','runningLong','restarts','switches']],
  ['delivery', ['thread','scope','uncertain','duplicate','unrelayed','reportUncertain']],
  ['runtime', ['routerFailure','quota','rateLimit','timeout','interrupted','authFailure','failureRun','fallbackFailed']],
  ['tools', ['toolFailure','toolArgs','toolDenied','toolUnavailable','toolTimeout','toolBudget','retry','streak','loopStopped']],
  ['memory', ['searchFailed','searchArgs','searchRetry','searchEmpty','writeFailed','readFailed','temporary','tablePreference']],
  ['context', ['compactRepeat']],
  ['performance', ['firstSlow','finalSlow','slow','tokens']],
];

const category = new Map(groups.flatMap(([id,keys]) => keys.map(key => [key,id])));
export const ruleGroup = key => category.get(key);

export function matchesRule(row,key) {
  if (key === 'audit') return Boolean(row.audit);
  if (row.audit) return false;
  if (key === 'controls') return row.controlFor != null;
  if (row.controlFor != null) return false;
  if (key === 'all') return true;
  if (key === 'feedbackAll') return isFeedback(row.flags);
  if (key === 'priority') return isPriority(row.flags);
  if (key === 'overlap') return Object.keys(row.flags).length > 1;
  return Object.hasOwn(row.flags,key) || Object.keys(row.flags).some(k => ruleGroup(k) === key);
}

// Count each input once per branch, even when several rules in it match.
// The dashboard may carry only the latest sample rows, so count before paging.
export function ruleCounts(hits) {
  const counts = {};
  const add = key => counts[key] = (counts[key] ?? 0)+1;
  for (const flags of hits) {
    const keys = Object.keys(flags);
    if (!keys.length) continue;
    add('all');
    if (keys.length > 1) add('overlap');
    if (isFeedback(flags)) add('feedbackAll');
    if (isPriority(flags)) add('priority');
    for (const key of keys) if (ruleGroup(key)) add(key);
    for (const group of new Set(keys.map(ruleGroup))) if (group) add(group);
  }
  return counts;
}

export function ruleTree(counts,available = () => true) {
  return groups.map(([id,keys]) => ({
    id, count:counts[id] ?? 0,
    rules:keys.map(key => ({key,count:counts[key] ?? 0}))
      .sort((a,b) => Number(available(b.key))-Number(available(a.key)) || b.count-a.count),
  }));
}

// A rule is an observation, a model result is a hypothesis. Coincidence
// means they flagged the same input, not that their reasons agree.
export function intersection(row) {
  if (row.review.verdict === 'insufficient') return 'unknown';
  if (row.review.verdict === 'risk' && row.counter?.verdict !== 'supported') {
    return row.counter ? 'disputed' : 'unknown';
  }
  const hit = Object.keys(row.flags).length > 0;
  if (row.review.verdict === 'risk') return hit ? 'both' : 'model';
  return hit ? 'rule' : 'neither';
}
