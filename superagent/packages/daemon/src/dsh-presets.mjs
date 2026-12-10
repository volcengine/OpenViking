// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// SDK sessions use the profile's flat composition, not Desktop's agentPreset
// selector. Adapt the role split in deepseek-ai/dsh-superagent-prototype's
// cordis.patch.yml to SDK rows. Keep OVSA's policy and task authority in charge.
export function dshRolePatch(role, surface = 'sdk') {
  if (!['router', 'worker'].includes(role)) throw new Error(`unknown DSH role: ${role}`);
  const disabled = [
    'tool-ask-user', 'schedule', 'tool-schedule', 'tool-plugin-manager',
    'session-title-llm', 'present', 'tool-subagent-fork', 'plan-mode', 'tool-goal', 'tool-workflow',
  ];
  if (role === 'router') disabled.push('tool-subagent', 'tool-subagent-control', 'tool-web', 'tool-fs-search', 'tool-todo');
  return [
    ...disabled.filter(id => surface !== 'headless' || !['tool-ask-user', 'schedule', 'tool-schedule', 'present'].includes(id))
      .map(id => ({ id, disabled: true })),
    { id: 'bash-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 5000 } },
    { id: 'pwsh-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 5000 } },
    { id: 'tool-jobs', config: { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 } },
    { id: 'tool-fs', config: { write: role === 'worker', edit: role === 'worker' } },
    { id: 'tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
  ];
}
