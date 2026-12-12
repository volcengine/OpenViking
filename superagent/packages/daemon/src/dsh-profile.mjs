// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The OVSA overlay for DSH's native `sdk-preset` profile (SPEC §5.4).
//
// DSH composes bundles into one process, then applies this overlay: turn off
// the host rows OVSA cannot use, change the registry default, and insert the
// two role declarations and two plugins. Roles are declarative preset rows, so
// no code registers a preset and no allowlist narrows a tool surface (SPEC §2).

import path from 'node:path';
import { writeFileAtomic } from './atomic-write.mjs';
import { codingShell } from './platform/index.mjs';
import { preparePrivateDirectory } from './private-temp.mjs';
import { ROUTER_SHELL_LIMIT_S } from './router-tool-budget.mjs';
import {
  DSH_BRIDGE_PATH, DSH_DISABLED_HOST_ROWS, DSH_MODULES_SERVICE, DSH_OVERLAY_FILENAME,
  DSH_SESSION_SERVICE, DSH_SESSIONS_PATH, DSH_SESSIONS_ROW_ID, dshBridgeRow, dshSessionsRow,
} from './dsh-contract.mjs';

// The row ids, service names, paths and host rows are the DSH contract; they
// are re-exported here because this module is the overlay's public entry point.
export {
  DSH_BRIDGE_PATH, DSH_DISABLED_HOST_ROWS, DSH_MODULES_SERVICE, DSH_OVERLAY_FILENAME,
  DSH_SESSION_SERVICE, DSH_SESSIONS_ROW_ID,
};

/** Preset ids are frozen: session logs record them, and resume mounts the recorded id. */
export const DSH_PRESET_IDS = Object.freeze({ router: 'ovsa-router', worker: 'ovsa-worker' });

/** New sessions mount this preset; a router session is moved onto its own before its first turn. */
export const DSH_DEFAULT_PRESET_ID = DSH_PRESET_IDS.worker;

/** The five preset declarations the sdk-preset profile ships (SPEC §5.4 item 4). */
export const DSH_OFFICIAL_PRESETS = Object.freeze(['standard', 'chat', 'ptc', 'minimal', 'cordis']);

// Declaration order inside the registry; neither role is the other's predecessor.
const PRESET_ORDER = Object.freeze({ router: 90, worker: 91 });

/** The native tools one OVSA agent may see (SPEC §5.5); both roles share it. */
export function dshToolSurface(shell = codingShell) {
  return [
    'read', 'read_image', shell === 'powershell' ? 'pwsh' : 'bash',
    'job_output', 'job_list', 'job_kill', 'skill', 'write', 'edit', 'glob', 'grep',
    'web_search', 'todo_write', 'subagent', 'list_subagent_models', 'send_message',
    'list_agents', 'interrupt_agent', 'apply_patch', 'wait_agent',
  ];
}

/** The tool surface of this platform; the snapshot test compares against it. */
export const DSH_TOOL_SURFACE = Object.freeze(dshToolSurface());

// Mirrors the Pi router's refusal (pi-mcp-extension.mjs): the router's own
// shell may not sleep or wait, because waiting is what a task is for.
const ROUTER_SLEEP = /(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i;

/** The model-facing reason a router's shell call is refused, if it is. */
export function routerShellRefusal(command) {
  if (typeof command !== 'string' || !ROUTER_SLEEP.test(command)) return undefined;
  return 'Your own shell may not sleep or wait; hand work that waits to a task (task_create).';
}

function row(id, config) {
  return { id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) };
}

/** One role's declarative preset: the plugin rows it mounts, in order. */
export function rolePreset(role) {
  if (!Object.hasOwn(DSH_PRESET_IDS, role)) throw new Error(`Unknown DSH role: ${role}`);
  const shell = codingShell === 'powershell' ? 'tool-pwsh' : 'tool-bash';
  const sandbox = codingShell === 'powershell' ? 'pwsh-sandbox' : 'bash-sandbox';
  // The router's own commands are capped at 30s (SPEC §5.5); a worker keeps
  // the previous 5s cap, so no role silently gains a longer shell.
  const shellTimeoutMs = role === 'router' ? ROUTER_SHELL_LIMIT_S * 1000 : 5_000;
  return {
    id: DSH_PRESET_IDS[role],
    name: `OVSA ${role}`,
    plugins: [
      row('agent-instructions', { maxBytes: 65536 }),
      row('time-context'),
      {
        id: 'shell',
        name: 'cordis:group',
        group: true,
        isolate: { shell: true },
        config: [
          row(sandbox, { timeoutMs: shellTimeoutMs, maxTimeoutMs: shellTimeoutMs }),
          row(shell),
        ],
      },
      row('tool-fs', { write: true, edit: true }),
      row('tool-jobs', { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }),
      row('tool-skill'),
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          row('compaction-basic'),
          row('command-compact'),
          row('compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
        ],
      },
      row('tool-fs-search', { sampleOverCapGlobResults: false }),
      row('tool-todo', { allowParallelInProgress: true }),
      row('tool-web', { fetch: false, searchTimeoutMs: 60000 }),
      row('tool-subagent-control'),
      row('tool-subagent', {
        provider: 'spawn', toolName: 'subagent',
        agentPreset: DSH_PRESET_IDS.worker, modelSelection: true, modelDiscovery: true,
      }),
    ],
  };
}

/** The registry row that declares one role; `preset-` prefixes the loader id. */
function presetDeclaration(role) {
  const { id, plugins } = rolePreset(role);
  return {
    id: `preset-${id}`,
    name: '@deepseek-ai/dsh-agent-preset',
    config: { id, order: PRESET_ORDER[role], plugins },
  };
}

// The whole overlay, deterministic so a snapshot test can compare it byte for
// byte (SPEC §5.4); each path names the module a row loads.
export function buildDshOverlay({
  bridgePath = DSH_BRIDGE_PATH, sessionsPath = DSH_SESSIONS_PATH,
} = {}) {
  return [
    ...DSH_DISABLED_HOST_ROWS.map(id => ({ id, disabled: true })),
    // The native registry row stays: only the process default changes. A
    // disabled-then-reinserted copy would register the service twice.
    { id: 'agent-preset-registry', config: { default: DSH_DEFAULT_PRESET_ID } },
    ...DSH_OFFICIAL_PRESETS.map(id => ({ id: `preset-${id}`, disabled: true })),
    {
      insert: [
        presetDeclaration('router'),
        presetDeclaration('worker'),
        dshBridgeRow({ bridgePath }),
        dshSessionsRow({ sessionsPath }),
      ],
    },
  ];
}

/** `<dataDir>/dsh/run/ovsa-overlay.json`, whether or not it exists yet. */
export function dshOverlayPath({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dsh dataDir is required');
  return path.join(dataDir, 'dsh', 'run', DSH_OVERLAY_FILENAME);
}

/** Write the overlay where the launch names it, atomically and private. */
export function writeDshOverlay({ dataDir, ...overrides } = {}) {
  const patchPath = dshOverlayPath({ dataDir });
  const run = preparePrivateDirectory(path.dirname(patchPath));
  const file = path.join(run, DSH_OVERLAY_FILENAME);
  writeFileAtomic(file, `${JSON.stringify(buildDshOverlay(overrides), null, 2)}\n`);
  return file;
}
