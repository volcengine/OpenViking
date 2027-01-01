// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared by the single-message decision page and task history. A successful
// call must identify the affected task. Never join by title or proximity.
export function routingReceipt(tool, taskId, output) {
  if (typeof output !== 'string') return null;
  if (tool === 'task_create' || tool === 'task') {
    const created = /^Created (t\d+)[:,]/.exec(output);
    if (created) return { id: created[1], relation: 'create', round: 1 };
    if (tool === 'task_create') return null;
  }
  if (tool !== 'task_route' && tool !== 'task') return null;
  const reopened = /^Reopened (t\d+) for round (\d+):/.exec(output);
  if (reopened && reopened[1] === taskId) return { id: taskId, relation: 'reopen', round: Number(reopened[2]) };
  const routed = /^Routed \d+ input\(s\) to (t\d+) as /.exec(output);
  return routed && routed[1] === taskId ? { id: taskId, relation: 'route' } : null;
}

export function toolSucceeded(status) {
  return ['completed', 'success', 'succeeded'].includes(String(status).toLowerCase());
}

// A CLI may write its tool log after the operation settled. Neither that
// timestamp nor a guess between competing attempts is a decision boundary.
export function decisionTime(candidates, recordedAt, receivedAt) {
  const action = candidates.length === 1 ? candidates[0] : null;
  const useToolTime = Boolean(action && (recordedAt == null || action.at <= recordedAt));
  const cutoff = useToolTime ? action.at : recordedAt ?? receivedAt;
  return { action, useToolTime, cutoff };
}
