// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { rolePreset } from './presets.mjs';
import { readWorkerMcp } from './worker-mcp.mjs';

export const OPTIONAL_PLUGINS = [
  { id: 'auto-review', label: '自动审核（额外模型调用，拒绝后不执行）', enabled: false, modules: ['@deepseek-ai/dsh-experimental-auto-review'] },
  { id: 'ralph', label: 'Ralph 循环（仅在明确要求时运行）', enabled: false, modules: ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-ralph'] },
  { id: 'worktree', label: 'Git 工作树', enabled: false, modules: ['@deepseek-ai/dsh-experimental-worktree', '@deepseek-ai/dsh-experimental-tool-worktree'] },
  { id: 'badge', label: 'DSH 徽章技能', enabled: false, modules: ['@deepseek-ai/dsh-skill-badge'] },
];
export const TEAM_TOOLS = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'wait_agent'];
export const settingsFile = dataDir => path.join(dataDir, 'dsh', 'worker-plugin-selection.json');
export function readSelection(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value.version !== 1 || !value.scopes || typeof value.scopes !== 'object' || Array.isArray(value.scopes)) throw new Error();
    for (const [scope, values] of Object.entries(value.scopes)) {
      if (!['router', 'defaults'].includes(scope) && !/^t[0-9]{1,6}$/.test(scope)) throw new Error();
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error();
      for (const [id, enabled] of Object.entries(values)) {
        if (typeof enabled !== 'boolean' || ![...OPTIONAL_PLUGINS.map(row => row.id), 'agent-teams'].includes(id) && !/^mcp:[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error();
      }
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, scopes: {} };
    throw new Error('Cannot read DSH plugin selections');
  }
}
export function selectionFor(state, scope) { return state.scopes[scope] ?? (scope === 'router' ? {} : state.scopes.defaults) ?? {}; }
export function revision(state) { return createHash('sha256').update(JSON.stringify(state)).digest('hex'); }
export function pluginCatalog(dataDir, role = 'worker') {
  const entries = [...OPTIONAL_PLUGINS];
  entries.push({ id: 'agent-teams', label: 'Agent Teams', enabled: false, modules: ['@deepseek-ai/dsh-tool-agent-team'] });
  for (const server of readWorkerMcp(path.join(dataDir, 'dsh', 'worker-mcp.json'))) {
    entries.push({ id: `mcp:${server.serverName}`, label: `MCP · ${server.serverName}`, enabled: role === 'worker', modules: ['@deepseek-ai/dsh-mcp-client'] });
  }
  return entries;
}
export function validateSelection(catalog, selected) {
  if (!Array.isArray(selected) || selected.some(id => typeof id !== 'string') || new Set(selected).size !== selected.length) throw new Error('插件选择无效');
  const known = new Set(catalog.map(row => row.id));
  if (selected.some(id => !known.has(id))) throw new Error('Unknown plugin; query the catalog again');
  const values = Object.fromEntries(catalog.map(row => [row.id, selected.includes(row.id)]));
  return values;
}
export function saveSelection(file, scope, values, seen) {
  if (!['defaults', 'router'].includes(scope) && !/^t[0-9]{1,6}$/.test(scope)) throw new Error('Invalid task');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const fd = fs.openSync(lock, 'wx', 0o600);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const state = readSelection(file);
    if (revision(state) !== seen) throw new Error('Selection changed; read the current revision again');
    state.scopes[scope] = values;
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.closeSync(fd); fs.rmSync(temp, { force: true }); fs.rmSync(lock); }
}
export function configuredPreset(id, values, role = 'worker', options) {
  const preset = rolePreset(role, options);
  preset.id = id;
  const subagent = preset.plugins.find(row => row.id === 'tool-subagent');
  if (subagent) subagent.config.agentPreset = id;
  if (values['agent-teams']) preset.plugins.push({ id: 'tool-agent-team', name: '@deepseek-ai/dsh-tool-agent-team' });
  if (values.ralph) preset.plugins.push({ id: 'ralph', name: 'cordis:group', group: true, isolate: { workflowEngine: true }, config: [
    { id: 'ralph-workflow', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
    { id: 'tool-ralph', name: '@deepseek-ai/dsh-tool-ralph', config: { subagentProvider: 'spawn', maxRounds: 64 } },
  ] });
  if (values.worktree) preset.plugins.push({ id: 'worktree', name: 'cordis:group', group: true, isolate: { worktrees: true }, config: [
    { id: 'worktree-runtime', name: '@deepseek-ai/dsh-experimental-worktree', config: { retainOnArchive: true } },
    { id: 'tool-worktree', name: '@deepseek-ai/dsh-experimental-tool-worktree' },
    { id: 'tool-working-directory', name: '@deepseek-ai/dsh-tool-working-directory' },
  ] });
  if (values.badge) preset.plugins.push({ id: 'skill-badge', name: '@deepseek-ai/dsh-skill-badge' });
  return preset;
}
export function selectedTools(tools, values) {
  return [...tools, ...(values['agent-teams'] ? TEAM_TOOLS : []), ...(values.ralph ? ['ralph'] : []), ...(values.worktree ? ['create_worktree', 'working_directory'] : [])];
}

export const statusFile = (dataDir, task) => path.join(dataDir, 'dsh', 'host', `plugin-status-${task}.json`);
export function readPluginStatus(dataDir, task) {
  try { return JSON.parse(fs.readFileSync(statusFile(dataDir, task), 'utf8')); }
  catch { return null; }
}
