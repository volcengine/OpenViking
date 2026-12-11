// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The OVSA overlay for DSH's native `sdk-preset` profile (SPEC §5.4).
//
// DSH composes one process from bundles: `dsh-base` → `dsh-sdk-app` →
// `dsh-sdk-preset`, then applies this overlay. The profile already disables
// every host-plane row a preset declares, so the overlay only does what a
// launch patch may do: turn off the rows OVSA cannot use, change the registry
// default, and insert OVSA's two role declarations plus its two plugins.
//
// This module is the single source of that overlay. Roles are declarative
// `@deepseek-ai/dsh-agent-preset` rows, so no code registers a preset and no
// runtime allowlist narrows a tool surface (SPEC §2). The tool surface itself
// is a contract (SPEC §5.5) pinned by `test/dsh-tool-surface.test.mjs`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codingShell } from './platform/index.mjs';
import { preparePrivateDirectory } from './private-temp.mjs';
import { ROUTER_SHELL_LIMIT_S, ROUTER_WORK_TOOL_BUDGET, isRouterWorkTool } from './router-tool-budget.mjs';

/** The one DSH profile this release drives (SPEC §5.8). */
export const DSH_PROFILE = 'sdk-preset';

/** Preset ids are frozen: session logs record them, and resume mounts the recorded id. */
export const DSH_PRESET_IDS = Object.freeze({ router: 'ovsa-router', worker: 'ovsa-worker' });

/** New sessions mount this preset; a router session is moved onto its own before its first turn. */
export const DSH_DEFAULT_PRESET_ID = DSH_PRESET_IDS.worker;

/** The overlay's file name inside `<dataDir>/dsh/run/`. */
export const DSH_OVERLAY_FILENAME = 'ovsa-overlay.json';

/** Loader row ids the daemon and the plugin address by name. */
export const DSH_BRIDGE_ROW_ID = 'superagent-dsh-bridge';
export const DSH_SESSIONS_ROW_ID = 'ovsa-sessions';

/** The DSH service the sessions plugin provides and the bridge resolves (SPEC §5.2). */
export const DSH_SESSION_SERVICE = 'ovsaSessions';

/** The service the bridge provides with the DSH module factories the sessions plugin needs. */
export const DSH_MODULES_SERVICE = 'ovsaDshModules';

/** Files DSH loads as rows. Both live beside this module, not in a published install. */
export const DSH_BRIDGE_PATH = fileURLToPath(new URL('./dsh-bridge.mjs', import.meta.url));
export const DSH_SESSIONS_PATH = fileURLToPath(new URL('./dsh-plugin/index.mjs', import.meta.url));

/** Host rows the OVSA overlay turns off, in patch order (SPEC §5.4 items 1–2). */
export const DSH_DISABLED_HOST_ROWS = Object.freeze(['sdk-jsonrpc-server', 'hmr', 'schedule']);

/** The five preset declarations the sdk-preset profile ships (SPEC §5.4 item 4). */
export const DSH_OFFICIAL_PRESETS = Object.freeze(['standard', 'chat', 'ptc', 'minimal', 'cordis']);

// Declaration order inside the registry, as in the S6 spike: the roster reads
// in a stable order and neither role is the other's predecessor.
const PRESET_ORDER = Object.freeze({ router: 90, worker: 91 });

/**
 * The native tools one OVSA agent may see (SPEC §5.5), in the contract's
 * order. Both roles share it; a role differs by prompt and budget, never by
 * surface. `pwsh` is the Windows coding shell, so exactly one shell appears.
 * @param {string} shell - `codingShell` value; defaults to this platform's.
 * @returns {string[]} tool names as the model sees them.
 */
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

// The pre-switch host path still narrows by name (`tools.restrict`), and that
// path must keep behaving exactly as it does today until the switch commit: a
// router's own surface stays small there, and a worker keeps the two tools the
// old allowlist never listed. G4 deletes these with the private host path.
export const ROUTER_TOOLS = Object.freeze([
  'read', 'read_image', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'skill',
]);
export const WORKER_TOOLS = Object.freeze([
  ...ROUTER_TOOLS, 'write', 'edit', 'glob', 'grep', 'web_search', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
]);

export { ROUTER_SHELL_LIMIT_S, ROUTER_WORK_TOOL_BUDGET, isRouterWorkTool };

// Mirrors the Pi router's refusal (pi-mcp-extension.mjs): the router's own
// shell may not sleep or wait, because waiting is what a task is for.
const ROUTER_SLEEP = /(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i;

/**
 * Why a router's own shell call is refused, if it is.
 * @param {unknown} command - the tool call's `command` argument.
 * @returns {string|undefined} the model-facing reason, or undefined to allow.
 */
export function routerShellRefusal(command) {
  if (typeof command !== 'string' || !ROUTER_SLEEP.test(command)) return undefined;
  return 'Your own shell may not sleep or wait; hand work that waits to a task (task_create).';
}

function row(id, config) {
  return { id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) };
}

/**
 * One role's declarative preset: the plugin rows it mounts, in composition
 * order. Both roles name the same rows; only the sandbox timeout differs.
 * @param {'router'|'worker'} role - the OVSA role.
 * @returns {{id: string, name: string, plugins: object[]}} the preset definition.
 */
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

/**
 * The registry row that declares one role. The preset id is the row's
 * `config.id`; the `preset-` prefix is the loader entry id.
 * @param {'router'|'worker'} role - the OVSA role.
 * @returns the `insert` row.
 */
export function presetDeclaration(role) {
  const { id, plugins } = rolePreset(role);
  return {
    id: `preset-${id}`,
    name: '@deepseek-ai/dsh-agent-preset',
    config: { id, order: PRESET_ORDER[role], plugins },
  };
}

/**
 * The whole overlay, deterministic: the same inputs always produce the same
 * document, so a snapshot test can compare it byte for byte (SPEC §5.4).
 * @param {object} [options]
 * @param {string} [options.bridgePath] - bridge module the row loads.
 * @param {string} [options.sessionsPath] - OVSA sessions plugin the row loads.
 * @returns {object[]} loader rows.
 */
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
        {
          id: DSH_BRIDGE_ROW_ID,
          name: bridgePath,
          inject: ['sdkAppStartup', 'loader'],
          config: { maxTokensAsSuccess: true },
        },
        {
          id: DSH_SESSIONS_ROW_ID,
          name: sessionsPath,
          inject: ['agentPresets', DSH_MODULES_SERVICE],
        },
      ],
    },
  ];
}

/**
 * `<dataDir>/dsh/run/ovsa-overlay.json` — the launch patch's path.
 * @param {object} options
 * @param {string} options.dataDir - the instance data directory.
 * @returns {string} the absolute path, whether or not it exists yet.
 */
export function dshOverlayPath({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dsh dataDir is required');
  return path.join(dataDir, 'dsh', 'run', DSH_OVERLAY_FILENAME);
}

/**
 * Write the overlay where the launch names it, atomically and private.
 * @param {object} options - `dshOverlayPath` options plus `buildDshOverlay` overrides.
 * @returns {string} the written path.
 */
export function writeDshOverlay({ dataDir, ...overrides } = {}) {
  const patchPath = dshOverlayPath({ dataDir });
  const run = preparePrivateDirectory(path.dirname(patchPath));
  const file = path.join(run, DSH_OVERLAY_FILENAME);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(buildDshOverlay(overrides), null, 2)}\n`, {
    encoding: 'utf8', mode: 0o600,
  });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file);
  return file;
}

// ── The pre-switch private patch ───────────────────────────────────────────
//
// `dsh-runtime.mjs` still builds the old `--profile sdk` patch until the
// switch commit, and `dsh-presets.mjs` re-exports this for it. G4 deletes
// both. Nothing new may import it.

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
