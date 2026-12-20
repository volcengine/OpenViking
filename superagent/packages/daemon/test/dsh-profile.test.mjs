// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The OVSA overlay (SPEC §5.4) and the tool surface it declares (SPEC §5.5).
// These are contract assertions: the overlay is generated from one source and
// its content is frozen, so a change here is a decision, not a refactor. The
// surface is also pinned on the real wire by `dsh-tool-surface.test.mjs`; this
// file fails first, with the row that changed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_DEFAULT_PRESET_ID, DSH_DISABLED_HOST_ROWS, DSH_OFFICIAL_PRESETS, DSH_OVERLAY_FILENAME,
  DSH_PRESET_IDS, DSH_SESSION_SERVICE, DSH_SESSIONS_ROW_ID, DSH_TOOL_SURFACE,
  buildDshOverlay, dshOverlayPath, dshToolSurface, rolePreset,
  routerShellRefusal, writeDshOverlay,
} from '../src/dsh-profile.mjs';
import { ROUTER_SHELL_LIMIT_S, ROUTER_WORK_TOOL_BUDGET } from '../src/router-tool-budget.mjs';

const FIXED = { bridgePath: '/ovsa/dsh-bridge.mjs', sessionsPath: '/ovsa/dsh-plugin/index.mjs' };

// The composition one OVSA role mounts. Both roles name the same rows; the
// role split is a prompt and a budget, never a surface (SPEC §5.5).
const EXPECTED_PLUGINS = [
  { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
  { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
  { id: 'shell', name: 'cordis:group', group: true, isolate: { shell: true }, config: [
    { id: 'bash-sandbox', name: '@deepseek-ai/dsh-bash-sandbox', config: { timeoutMs: 0, maxTimeoutMs: 0 } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
  ] },
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: true, edit: true } },
  { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs', config: { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 } },
  { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
  { id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [
    { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    { id: 'compaction-tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
  ] },
  { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
  { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, searchTimeoutMs: 60000 } },
  { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
  { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: {
    provider: 'spawn', toolName: 'subagent', agentPreset: 'ovsa-worker',
    modelSelection: true, modelDiscovery: true,
  } },
];

// The sandbox row is the only place a role differs, and the difference is a
// timeout, not a tool.
function withShellTimeout(plugins, timeoutMs) {
  return plugins.map(plugin => {
    if (plugin.id !== 'shell') return plugin;
    return {
      ...plugin,
      config: plugin.config.map(row => (row.id.endsWith('-sandbox')
        ? { ...row, config: { timeoutMs, maxTimeoutMs: timeoutMs } }
        : row)),
    };
  });
}

test('the overlay is deterministic and carries exactly the frozen rows', () => {
  const first = buildDshOverlay(FIXED);
  const second = buildDshOverlay(FIXED);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  // 1–2. The three host rows OVSA cannot use.
  assert.deepEqual(first.slice(0, DSH_DISABLED_HOST_ROWS.length),
    DSH_DISABLED_HOST_ROWS.map(id => ({ id, disabled: true })));
  // 3. The native registry row stays; only the process default changes.
  assert.deepEqual(first[DSH_DISABLED_HOST_ROWS.length], {
    id: 'agent-preset-registry', config: { default: DSH_DEFAULT_PRESET_ID },
  });
  assert.equal(DSH_DEFAULT_PRESET_ID, 'ovsa-worker');
  // 4. Every shipped preset declaration is disabled.
  const official = first.slice(DSH_DISABLED_HOST_ROWS.length + 1, -1);
  assert.deepEqual(official, DSH_OFFICIAL_PRESETS.map(id => ({ id: `preset-${id}`, disabled: true })));
  // 5. The insert row is last and names the four rows OVSA adds.
  assert.deepEqual(first.at(-1).insert.map(row => row.id), [
    'preset-ovsa-router', 'preset-ovsa-worker', 'superagent-dsh-bridge', DSH_SESSIONS_ROW_ID,
  ]);
  assert.deepEqual(first.at(-1).insert.slice(0, 2).map(row => row.name),
    ['@deepseek-ai/dsh-agent-preset', '@deepseek-ai/dsh-agent-preset']);
  assert.deepEqual(first.at(-1).insert.slice(0, 2).map(row => row.config.id),
    [DSH_PRESET_IDS.router, DSH_PRESET_IDS.worker]);
  assert.deepEqual(first.at(-1).insert.slice(0, 2).map(row => row.config.order), [90, 91]);
  // 6. No `llm-pi-ai` row: the settings service owns that document.
  assert.doesNotMatch(JSON.stringify(first), /llm-pi-ai/);
  // The service the bridge resolves is the one the plugin provides.
  assert.equal(DSH_SESSION_SERVICE, 'ovsaSessions');
});

test('both roles declare the same composition; only the shell timeout differs', () => {
  assert.deepEqual(rolePreset('router').plugins, withShellTimeout(EXPECTED_PLUGINS, ROUTER_SHELL_LIMIT_S * 1000));
  assert.deepEqual(rolePreset('worker').plugins, withShellTimeout(EXPECTED_PLUGINS, 5000));
  assert.equal(rolePreset('router').id, 'ovsa-router');
  assert.equal(rolePreset('worker').name, 'OVSA worker');
  assert.throws(() => rolePreset('manager'), /Unknown DSH role/);
});

test('the tool surface is the frozen 20-name contract', () => {
  assert.deepEqual([...DSH_TOOL_SURFACE], [
    'read', 'read_image', 'bash', 'job_output', 'job_list', 'job_kill', 'skill', 'write', 'edit',
    'glob', 'grep', 'web_search', 'todo_write', 'subagent', 'list_subagent_models', 'send_message',
    'list_agents', 'interrupt_agent', 'apply_patch', 'wait_agent',
  ]);
  assert.equal(DSH_TOOL_SURFACE.length, 20);
  // Windows has no bash: the coding shell replaces it, and the surface keeps
  // exactly one shell either way.
  const windows = dshToolSurface('powershell');
  assert.ok(windows.includes('pwsh'));
  assert.ok(!windows.includes('bash'));
  assert.equal(windows.length, 20);
});

test('the router budget mirrors the Pi router', () => {
  assert.equal(ROUTER_WORK_TOOL_BUDGET, 6);
  assert.equal(ROUTER_SHELL_LIMIT_S, 30);
  assert.match(routerShellRefusal('sleep 30'), /may not sleep or wait/);
  assert.match(routerShellRefusal('cd /tmp && sleep 1'), /may not sleep or wait/);
  assert.match(routerShellRefusal('Wait-Process -Id 42'), /may not sleep or wait/);
  assert.equal(routerShellRefusal('ls -la'), undefined);
  assert.equal(routerShellRefusal(undefined), undefined);
});

test('the overlay is written where the launch names it, private and stable', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-dsh-profile-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  assert.equal(dshOverlayPath({ dataDir }), path.join(dataDir, 'dsh', 'run', DSH_OVERLAY_FILENAME));
  assert.throws(() => dshOverlayPath({}), /dataDir is required/);
  const file = writeDshOverlay({ dataDir });
  assert.equal(file, dshOverlayPath({ dataDir }));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), buildDshOverlay());
  // A second write is the same document, so nothing downstream sees churn.
  const before = fs.readFileSync(file, 'utf8');
  writeDshOverlay({ dataDir });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

// The pre-switch `--profile sdk` role patch is a frozen snapshot: the private
// host path that consumed it is gone, so the builder lives here with its test.
function preSwitchRolePatch(role, surface = 'sdk') {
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

test('the pre-switch private patch is unchanged', () => {
  const router = preSwitchRolePatch('router');
  const worker = preSwitchRolePatch('worker');
  assert.deepEqual(router.filter(row => row.disabled).map(row => row.id), [
    'tool-ask-user', 'schedule', 'tool-schedule', 'tool-plugin-manager',
    'session-title-llm', 'present', 'tool-subagent-fork', 'plan-mode', 'tool-goal', 'tool-workflow',
    'tool-subagent', 'tool-subagent-control', 'tool-web', 'tool-fs-search', 'tool-todo',
  ]);
  assert.deepEqual(worker.filter(row => row.disabled).map(row => row.id), [
    'tool-ask-user', 'schedule', 'tool-schedule', 'tool-plugin-manager',
    'session-title-llm', 'present', 'tool-subagent-fork', 'plan-mode', 'tool-goal', 'tool-workflow',
  ]);
  assert.deepEqual(routeConfig(router, 'tool-fs'), { write: false, edit: false });
  assert.deepEqual(routeConfig(worker, 'tool-fs'), { write: true, edit: true });
  assert.throws(() => preSwitchRolePatch('manager'), /unknown DSH role/);
});

function routeConfig(patch, id) {
  return patch.find(row => row.id === id)?.config;
}
