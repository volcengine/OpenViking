// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  OV_PLUGIN_ID, PI_BUILTIN_EXTENSIONS, agyWorkspaceOpenVikingPieces, claudeIsolationSettings, codexConfigFile, codexIsolationArgs,
  copilotWorkspaceOpenVikingPieces, deerflowWorkspaceOpenVikingPieces, droidWorkspaceOpenVikingPieces, piIsolationArgs,
  prepareAgyGeminiDir, prepareCopilotHome, prepareDeerflowConfigDir, prepareDroidHome, prepareOpencodeConfigHome, traexConfigFile,
} from '../src/ov-isolation.mjs';
import { OV_ISOLATION, RUNTIME_CATALOG } from '../src/runtime-catalog.mjs';

function home(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-isolation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (relative, text) => {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
    return file;
  };
  return { directory, write, env: { HOME: directory } };
}

test('every runtime declares how it keeps its own OpenViking plugin out', () => {
  for (const runtime of Object.values(RUNTIME_CATALOG)) {
    assert.ok(OV_ISOLATION.includes(runtime.ovIsolation), `${runtime.id} declares ovIsolation`);
  }
  // A runtime that runs on this machine cannot claim to load nothing from it.
  for (const runtime of Object.values(RUNTIME_CATALOG).filter((item) => item.capabilities.agentTools === 'core')) {
    assert.notEqual(runtime.ovIsolation, 'remote', runtime.id);
  }
});

test('Codex and TraeX switch off every OpenViking plugin and MCP server in their config, and their own memory', (t) => {
  const { write, env } = home(t);
  const config = write('.codex/config.toml', [
    'model = "x"',
    '[plugins."openviking-memory@community"]', 'enabled = true',
    '[plugins."sites@openai-curated"]', 'enabled = true',
    '[mcp_servers.openviking]', 'command = "node"',
    '[mcp_servers.memory]', 'command = "node"', 'args = ["/opt/openviking/servers/mcp-proxy.mjs"]',
    '[mcp_servers.botmux]', 'command = "botmux"',
  ].join('\n'));
  assert.equal(codexConfigFile(env), config);
  const args = codexIsolationArgs(config);
  const overrides = args.filter((_, index) => args[index - 1] === '-c');
  assert.deepEqual(overrides, [
    `plugins.${OV_PLUGIN_ID}.enabled=false`,
    'plugins.openviking-memory@community.enabled=false',
    'mcp_servers.openviking.enabled=false',
    'mcp_servers.memory.enabled=false',
    'features.memories=false',
  ]);
  assert.equal(args.length, overrides.length * 2, 'every value follows its -c');
  // No config file: the official plugin id and the memory feature still go.
  assert.deepEqual(codexIsolationArgs(path.join(env.HOME, 'missing.toml')),
    ['-c', `plugins.${OV_PLUGIN_ID}.enabled=false`, '-c', 'features.memories=false']);
  assert.equal(traexConfigFile(env), path.join(env.HOME, '.trae', 'traecli.toml'));
  const traeHome = path.join(env.HOME, 'trae home');
  assert.equal(traexConfigFile({ ...env, TRAE_HOME: traeHome }), path.join(traeHome, 'traecli.toml'));
});

test('Claude Code gets one settings layer that disables OpenViking\'s plugins and denies its servers, and nothing else', (t) => {
  const { write, env, directory } = home(t);
  write('.claude/settings.json', { enabledPlugins: { 'openviking-memory@openviking': true, 'cc-plugin-agents-md@builtin': true } });
  const workspace = path.join(directory, 'ws');
  write('.claude.json', {
    mcpServers: { ov: { command: 'node', args: ['/x/openviking/mcp-proxy.mjs'] }, github: { command: 'gh-mcp' } },
    projects: { [workspace]: { mcpServers: { 'openviking-project': { type: 'http', url: 'http://h/mcp' } } } },
  });
  write('ws/.mcp.json', { mcpServers: { personal_agent: { command: 'node' }, docs: { command: 'docs' } } });
  assert.deepEqual(claudeIsolationSettings({ env, workspace }), {
    enabledPlugins: { [OV_PLUGIN_ID]: false },
    deniedMcpServers: [{ serverName: 'openviking' }, { serverName: 'ov' }, { serverName: 'openviking-project' },
      { serverName: 'claude.ai OpenViking' }],
  });
});

test('Claude Code is denied the claude.ai account\'s OpenViking connectors by name, and no other connector', (t) => {
  const { write, env } = home(t);
  // What the CLI keeps of the account's connectors: the ones that connected
  // once, and the ones that still wait for a sign-in.
  write('.claude.json', { claudeAiMcpEverConnected: ['claude.ai Gmail', 'claude.ai Team OpenViking', 'claude.ai Docs'] });
  write('.claude/mcp-needs-auth-cache.json', {
    'plugin:openviking-memory:openviking': { timestamp: 1 }, 'claude.ai openviking-staging': { timestamp: 2 }, 'claude.ai Google Drive': { timestamp: 3 },
  });
  assert.deepEqual(claudeIsolationSettings({ env }).deniedMcpServers, [
    { serverName: 'openviking' }, { serverName: 'claude.ai OpenViking' },
    { serverName: 'claude.ai Team OpenViking' }, { serverName: 'claude.ai openviking-staging' },
  ]);
  // A config home of its own holds both files.
  const configDir = path.join(env.HOME, 'cfg');
  write('cfg/.claude.json', { claudeAiMcpEverConnected: ['claude.ai OV OpenViking'] });
  assert.deepEqual(claudeIsolationSettings({ env: { ...env, CLAUDE_CONFIG_DIR: configDir } }).deniedMcpServers, [
    { serverName: 'openviking' }, { serverName: 'claude.ai OpenViking' }, { serverName: 'claude.ai OV OpenViking' },
  ]);
});

test('Claude Code disables OpenViking plugins enabled in project, local, installed and skills-dir scopes, and leaves other plugins alone', (t) => {
  const { write, env, directory } = home(t);
  write('.claude/settings.json', { enabledPlugins: { 'openviking-user@market': true, 'keep-user@market': true } });
  write('.claude/settings.local.json', { enabledPlugins: { 'openviking-user-local@market': true, 'keep-user-local@market': true } });
  write('.claude/plugins/installed_plugins.json', {
    version: 2,
    plugins: {
      'openviking-installed@local': [{ scope: 'project' }],
      'keep-installed@local': [{ scope: 'user' }],
    },
  });
  // Skills directory plugins with a plugin manifest vs plain SKILL.md skills.
  write('.claude/skills/openviking-cli/.claude-plugin/plugin.json', { name: 'openviking-cli' });
  write('.claude/skills/neutral-ov/plugin.json', { name: 'openviking-memory' });
  write('.claude/skills/openviking-plain-skill/SKILL.md', '# not a plugin');
  write('.claude/skills/other-tool/.claude-plugin/plugin.json', { name: 'other-tool' });
  // Git repo with project/local settings at repo root and a nested workdir.
  write('repo/.git/HEAD', 'ref: refs/heads/main');
  write('repo/.claude/settings.json', { enabledPlugins: { 'openviking-project@local': true, 'keep-project@local': true } });
  write('repo/.claude/settings.local.json', { enabledPlugins: { 'openviking-local@local': true, 'keep-local@local': true } });
  write('repo/sub/.claude/settings.json', { enabledPlugins: { 'openviking-sub@local': true } });
  write('repo/sub/.claude/skills/openviking-ws/.claude-plugin/plugin.json', { name: 'openviking-ws' });

  const { enabledPlugins } = claudeIsolationSettings({ env, workspace: path.join(directory, 'repo', 'sub') });
  assert.deepEqual(enabledPlugins, {
    [OV_PLUGIN_ID]: false,
    'openviking-user@market': false,
    'openviking-user-local@market': false,
    'openviking-sub@local': false,
    'openviking-project@local': false,
    'openviking-local@local': false,
    'openviking-installed@local': false,
    'openviking-cli@skills-dir': false,
    'openviking-memory@skills-dir': false,
    'openviking-ws@skills-dir': false,
  });
});

test('Pi starts no MCP server of OpenViking\'s: each is switched off in the workspace\'s own mcp.json', async (t) => {
  const { write, env } = home(t);
  const workspace = path.join(env.HOME, 'ws');
  const project = path.join(workspace, '.pi', 'mcp.json');
  write('.pi/agent/mcp.json', JSON.stringify({ mcpServers: {
    openviking: { command: 'node', args: ['server.mjs'] },
    memory: { command: 'npx', args: ['-y', '@openviking/mcp'] },
    'personal-agent': { command: 'node', args: ['openviking-bridge.mjs'] },
    github: { command: 'gh-mcp' },
  } }));
  write('ws/.pi/mcp.json', JSON.stringify({ autoEnableCodemode: false, mcpServers: {
    ov: { url: 'https://openviking.example/mcp' }, github: { enabled: true },
  } }));
  await piIsolationArgs(env, workspace);
  assert.deepEqual(JSON.parse(fs.readFileSync(project, 'utf8')), { autoEnableCodemode: false, mcpServers: {
    ov: { url: 'https://openviking.example/mcp', enabled: false }, github: { enabled: true },
    openviking: { enabled: false }, memory: { enabled: false },
  } }, 'OpenViking by name or by what it runs, in either file; nothing else, and never the daemon\'s own server');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.HOME, '.pi/agent/mcp.json'), 'utf8')).mcpServers.openviking,
    { command: 'node', args: ['server.mjs'] }, 'the owner\'s own file is not written');
  const before = fs.statSync(project).mtimeMs;
  await piIsolationArgs(env, workspace);
  assert.equal(fs.statSync(project).mtimeMs, before, 'nothing left to switch off: the file is not rewritten');
  fs.writeFileSync(project, '{ not json');
  await piIsolationArgs(env, workspace);
  assert.equal(fs.readFileSync(project, 'utf8'), '{ not json', 'a project file Pi cannot read is left alone');
  const clean = home(t);
  await piIsolationArgs(clean.env, path.join(clean.env.HOME, 'ws'));
  assert.equal(fs.existsSync(path.join(clean.env.HOME, 'ws', '.pi')), false, 'no OpenViking server declared: nothing is written');
});

test('Pi loads its built-ins and the owner\'s extensions by path, never OpenViking\'s', async (t) => {
  const { write, env } = home(t);
  write('.pi/agent/extensions/openviking/index.ts', '');
  write('.pi/agent/extensions/my-provider/index.ts', '');
  write('.pi/agent/extensions/lint.ts', '');
  write('.pi/agent/extensions/notes.txt', '');
  const args = await piIsolationArgs(env, env.HOME);
  assert.equal(args[0], '-ne', 'the short flag: Pi ignores the long one next to --extension');
  const loaded = args.filter((_, index) => args[index - 1] === '--extension');
  assert.deepEqual(loaded.filter((entry) => entry.startsWith('builtin:')), PI_BUILTIN_EXTENSIONS);
  assert.deepEqual(loaded.filter((entry) => !entry.startsWith('builtin:')).map((file) => path.basename(file)).sort(), ['index.ts', 'lint.ts']);
  assert.deepEqual((await piIsolationArgs({ HOME: path.join(env.HOME, 'nobody') }, env.HOME)).filter((arg) => arg !== '--extension'),
    ['-ne', ...PI_BUILTIN_EXTENSIONS]);
});

test('OpenCode reads an OpenViking SuperAgent-owned config home: the owner\'s config without OpenViking, every other tool\'s config linked', (t) => {
  const { write, env, directory } = home(t);
  write('.config/opencode/opencode.jsonc', `{
    // the owner's providers
    "provider": { "ark": { "options": { "baseURL": "https://ark.example/api/v3" } } },
    "plugin": ["@openviking/opencode-plugin", "opencode-wakatime",],
    "mcp": { "openviking": { "type": "local", "command": ["node", "mcp-proxy.mjs"] }, "github": { "type": "remote", "url": "https://gh/mcp" } }
  }`);
  write('.config/opencode/plugins/openviking.js', 'export {}');
  write('.config/opencode/plugins/wakatime.js', 'export {}');
  write('.config/opencode/agents/reviewer.md', '# reviewer');
  write('.config/git/config', '[user]');
  write('.config/tool.conf', 'keep top-level file');
  const before = fs.readFileSync(path.join(directory, '.config/opencode/opencode.jsonc'), 'utf8');
  const target = prepareOpencodeConfigHome(path.join(directory, 'superagent-home'), env);
  const config = JSON.parse(fs.readFileSync(path.join(target, 'opencode', 'opencode.json'), 'utf8'));
  assert.deepEqual(config.plugin, ['opencode-wakatime']);
  assert.deepEqual(Object.keys(config.mcp), ['github']);
  assert.equal(fs.readFileSync(path.join(target, 'tool.conf'), 'utf8'), 'keep top-level file');
  assert.equal(config.provider.ark.options.baseURL, 'https://ark.example/api/v3', 'a // inside a string survives');
  assert.deepEqual(fs.readdirSync(path.join(target, 'opencode', 'plugins')), ['wakatime.js']);
  assert.equal(fs.readFileSync(path.join(target, 'opencode', 'agents', 'reviewer.md'), 'utf8'), '# reviewer');
  assert.equal(fs.readFileSync(path.join(target, 'git', 'config'), 'utf8'), '[user]');
  assert.equal(fs.readFileSync(path.join(directory, '.config/opencode/opencode.jsonc'), 'utf8'), before, 'the owner\'s file is untouched');
  // Rebuilding must refresh file snapshots and never delete junction targets.
  write('.config/opencode/plugins/wakatime.js', 'export const updated = true');
  prepareOpencodeConfigHome(target, env);
  assert.equal(fs.readFileSync(path.join(target, 'opencode', 'plugins', 'wakatime.js'), 'utf8'), 'export const updated = true');
  assert.equal(fs.readFileSync(path.join(directory, '.config/git/config'), 'utf8'), '[user]');
  assert.equal(fs.readFileSync(path.join(directory, '.config/opencode/agents/reviewer.md'), 'utf8'), '# reviewer');
  assert.deepEqual(fs.readdirSync(path.join(target, 'opencode', 'plugins')), ['wakatime.js']);
});


function agyHome(t) {
  const fixture = home(t);
  const { write } = fixture;
  write('.gemini/antigravity-cli/antigravity-oauth-token', 'token');
  write('.gemini/GEMINI.md', '# global');
  write('.gemini/config/AGENTS.md', '# agents');
  write('.gemini/config/.migrated', '');
  write('.gemini/config/projects/one', '');
  write('.gemini/config/openviking-note.md', 'stray');
  write('.gemini/config/mcp_config.json', { mcpServers: {
    openviking: { command: 'ov' },
    wrapped: { command: 'node', args: ['/opt/openviking-mcp.js'] },
    personal: { command: 'tool' },
  }, other: 1 });
  write('.gemini/config/hooks.json', { openviking: { Stop: [] }, wrapper: { Stop: [{ command: 'ov --openviking' }] }, control: { Stop: [] } });
  write('.gemini/config/config.json', { plugins: { 'openviking-memory': { enabled: true }, control: { enabled: false } }, theme: 'dark' });
  write('.gemini/config/plugins/openviking-memory/plugin.json', { name: 'openviking-memory' });
  write('.gemini/config/plugins/neutral-manifest/plugin.json', { name: 'OpenViking Memory' });
  write('.gemini/config/plugins/neutral-hook/plugin.json', { name: 'neutral-hook' });
  write('.gemini/config/plugins/neutral-hook/hooks.json', { openviking: { Stop: [] } });
  write('.gemini/config/plugins/neutral-mcp/mcp_config.json', { mcpServers: { x: { command: '/usr/bin/openviking' } } });
  write('.gemini/config/plugins/control/plugin.json', { name: 'control' });
  write('.gemini/config/skills/openviking-skill/SKILL.md', '# ov');
  write('.gemini/config/skills/control-skill/SKILL.md', '# control');
  write('.gemini/config/rules/openviking.md', '# ov');
  write('.gemini/config/rules/control.md', '# control');
  return fixture;
}

test('Antigravity gets an OpenViking SuperAgent-owned gemini dir: the owner\'s login and config without OpenViking', (t) => {
  const { directory, env } = agyHome(t);
  const owner = path.join(directory, '.gemini');
  const before = fs.readFileSync(path.join(owner, 'config/hooks.json'), 'utf8');
  const target = prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  const config = path.join(target, 'config');
  // Linked whole, so the OAuth token and sessions stay where agy keeps them.
  assert.equal(fs.lstatSync(path.join(target, 'antigravity-cli')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(target, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 'token');
  assert.equal(fs.readFileSync(path.join(target, 'GEMINI.md'), 'utf8'), '# global');
  // agy rewrites config.json, so it must be a copy and never a link.
  for (const name of ['mcp_config.json', 'hooks.json', 'config.json']) {
    assert.equal(fs.lstatSync(path.join(config, name)).isSymbolicLink(), false, name);
  }
  const mcp = JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['personal']);
  assert.equal(mcp.other, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8')), { control: { Stop: [] } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'config.json'), 'utf8')), { plugins: { control: { enabled: false } }, theme: 'dark' });
  assert.deepEqual(fs.readdirSync(path.join(config, 'plugins')), ['control']);
  assert.deepEqual(fs.readdirSync(path.join(config, 'skills')), ['control-skill']);
  assert.deepEqual(fs.readdirSync(path.join(config, 'rules')), ['control.md']);
  assert.equal(fs.readFileSync(path.join(config, 'AGENTS.md'), 'utf8'), '# agents');
  assert.equal(fs.readFileSync(path.join(config, '.migrated'), 'utf8'), '', 'agy must not migrate over the filtered files');
  assert.equal(fs.existsSync(path.join(config, 'projects')), false);
  assert.equal(fs.existsSync(path.join(config, 'openviking-note.md')), false);
  assert.equal(fs.readFileSync(path.join(owner, 'config/hooks.json'), 'utf8'), before, 'the owner\'s file is untouched');
  // Rebuilt each launch; the link removal must not reach through to the owner.
  prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  assert.equal(fs.readFileSync(path.join(owner, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 'token');
});

test('Antigravity\'s legacy antigravity-cli files are left to agy: the migration marker stops it overwriting the filtered copies', (t) => {
  const { directory, write, env } = agyHome(t);
  const legacyMcp = write('.gemini/antigravity-cli/mcp_config.json', { mcpServers: { openviking: { command: 'ov' } } });
  const legacyHooks = write('.gemini/antigravity-cli/hooks.json', { openviking: { Stop: [] } });
  const before = [legacyMcp, legacyHooks].map((file) => fs.readFileSync(file, 'utf8'));
  const target = prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  assert.equal(fs.statSync(path.join(target, 'config', '.migrated')).size, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(target, 'config', 'mcp_config.json'), 'utf8')).mcpServers), ['personal']);
  assert.deepEqual([legacyMcp, legacyHooks].map((file) => fs.readFileSync(file, 'utf8')), before);
  assert.equal(fs.lstatSync(legacyMcp).isSymbolicLink(), false);
});

test('Antigravity with no ~/.gemini yet still gets a usable, empty gemini dir', (t) => {
  const { directory, env } = home(t);
  const target = prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'config', 'mcp_config.json'), 'utf8')), {});
  assert.equal(fs.existsSync(path.join(target, 'config', 'plugins.json')), false);
});

test('Antigravity declarative configs lose OpenViking\'s entries and keep everything else', (t) => {
  const { directory, write, env } = agyHome(t);
  const external = path.join(directory, 'shared');
  write('shared/ext/openviking-plugin/plugin.json', { name: 'x' });
  write('shared/ext/neutral-ov/hooks.json', { openviking: {} });
  write('shared/ext/control-plugin/plugin.json', { name: 'control-plugin' });
  write('shared/openviking-plugins/x/plugin.json', { name: 'x' });
  write('shared/inherit-ov.json', { entries: [{ path: '/opt/openviking/skills' }] });
  write('shared/inherit-keep.json', { entries: [{ path: '/opt/skills' }] });
  write('.gemini/config/plugins.json', {
    entries: [
      { path: path.join(external, 'ext'), exclude: ['legacy-.*'] },
      { path: path.join(external, 'openviking-plugins') },
      { path: '../relative' },
      { path: '~/personal' },
    ],
    inherits: [{ path: path.join(external, 'inherit-ov.json') }, { path: path.join(external, 'inherit-keep.json') }],
  });
  write('shared/skills/openviking-skill/SKILL.md', '#');
  write('shared/skills/control-skill/SKILL.md', '#');
  write('.gemini/config/skills.json', { entries: [{ path: path.join(external, 'skills') }] });
  const target = prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  const plugins = JSON.parse(fs.readFileSync(path.join(target, 'config', 'plugins.json'), 'utf8'));
  assert.deepEqual(plugins.entries, [
    { path: path.join(external, 'ext'), exclude: ['legacy-.*', 'neutral-ov', 'openviking-plugin'] },
    { path: path.join(directory, '.gemini', 'relative') },
    { path: '~/personal' },
  ]);
  assert.deepEqual(plugins.inherits, [{ path: path.join(external, 'inherit-keep.json') }]);
  const skills = JSON.parse(fs.readFileSync(path.join(target, 'config', 'skills.json'), 'utf8'));
  assert.deepEqual(skills.entries, [{ path: path.join(external, 'skills'), exclude: ['openviking-skill'] }]);
});

test('Antigravity inherits: OpenViking arriving through an inherited file\'s entries is excluded and the rest stays', (t) => {
  const { directory, write, env } = agyHome(t);
  const external = path.join(directory, 'shared');
  write('shared/team/plugins/openviking-memory/plugin.json', { name: 'openviking-memory' });
  write('shared/team/plugins/control/plugin.json', { name: 'control' });
  write('shared/plugins.json', { entries: [{ path: 'team/plugins' }], inherits: [{ path: 'nested.json' }] });
  write('shared/nested.json', { entries: [{ path: 'team/plugins', exclude: ['legacy'] }], inherits: [{ path: 'plugins.json' }] });
  write('shared/clean.json', { entries: [{ path: '/opt/plugins' }] });
  // A file with no OpenViking of its own still inherits it from further down.
  write('shared/middle.json', { inherits: [{ path: 'plugins.json' }] });
  write('.gemini/config/plugins.json', { inherits: [
    { path: path.join(external, 'plugins.json') }, { path: path.join(external, 'clean.json') }, { path: path.join(external, 'middle.json') },
  ] });
  const target = prepareAgyGeminiDir(path.join(directory, 'superagent-home'), env);
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const top = read(path.join(target, 'config', 'plugins.json'));
  assert.equal(top.inherits[1].path, path.join(external, 'clean.json'), 'a clean inherit is not copied');
  assert.notEqual(top.inherits[0].path, path.join(external, 'plugins.json'));
  const copy = read(top.inherits[0].path);
  assert.deepEqual(copy.entries, [{ path: path.join(external, 'team/plugins'), exclude: ['openviking-memory'] }]);
  const nested = read(copy.inherits[0].path);
  assert.deepEqual(nested.entries, [{ path: path.join(external, 'team/plugins'), exclude: ['legacy', 'openviking-memory'] }]);
  assert.deepEqual(nested.inherits, [], 'the cycle back to the parent is cut');
  assert.notEqual(top.inherits[2].path, path.join(external, 'middle.json'));
  assert.notEqual(read(top.inherits[2].path).inherits[0].path, path.join(external, 'plugins.json'));
});

test('agyWorkspaceOpenVikingPieces walks every folder agy loads, up to the git root and no further', (t) => {
  const { directory, write } = home(t);
  write('outer/.agents/skills/openviking-above-git-root/SKILL.md', '#');
  write('outer/repo/.git/HEAD', 'ref');
  write('outer/repo/.agents/skills/openviking-rootskill/SKILL.md', '#');
  write('outer/repo/.agents/skills/control/SKILL.md', '#');
  write('outer/repo/sub/.agent/skills/openviking-a/SKILL.md', '#');
  write('outer/repo/sub/_agent/rules/openviking.md', '#');
  write('outer/repo/sub/_agents/skills/control/SKILL.md', '#');
  write('outer/repo/sub/_agents/plugins/openviking-plug/plugin.json', { name: 'x' });
  write('outer/repo/sub/.agents/skills.json', { entries: [{ path: '/opt/openviking/skills' }] });
  const repo = path.join(directory, 'outer/repo');
  assert.deepEqual(agyWorkspaceOpenVikingPieces(path.join(repo, 'sub')).sort(), [
    path.join(repo, '.agents/skills/openviking-rootskill'),
    path.join(repo, 'sub/.agent/skills/openviking-a'),
    path.join(repo, 'sub/.agents/skills.json'),
    path.join(repo, 'sub/_agent/rules/openviking.md'),
    path.join(repo, 'sub/_agents/plugins/openviking-plug'),
  ].sort());
  // Outside a git repository only the working directory itself counts.
  assert.deepEqual(agyWorkspaceOpenVikingPieces(path.join(directory, 'outer')), [path.join(directory, 'outer/.agents/skills/openviking-above-git-root')]);
});

test('agyWorkspaceOpenVikingPieces reports what a workspace would still load, and nothing else', (t) => {
  const { directory, write } = home(t);
  assert.deepEqual(agyWorkspaceOpenVikingPieces(path.join(directory, 'empty')), []);
  write('ws/.agents/mcp_config.json', { mcpServers: { openviking: { command: 'ov' } } });
  write('ws/.agents/hooks.json', { control: { Stop: [] } });
  write('ws/.agents/plugins/openviking-memory/plugin.json', { name: 'openviking-memory' });
  write('ws/.agents/plugins/control/plugin.json', { name: 'control' });
  write('ws/.agents/plugins/marketplace.json', { plugins: [{ name: 'openviking-memory' }] });
  const pieces = agyWorkspaceOpenVikingPieces(path.join(directory, 'ws'));
  assert.deepEqual(pieces, [
    path.join(directory, 'ws/.agents/mcp_config.json'),
    path.join(directory, 'ws/.agents/plugins/openviking-memory'),
  ]);
});

test('Pi resolves configured and package extensions in both scopes, retaining filters and all original settings', async (t) => {
  const { write, env, directory } = home(t);
  const body = 'export default function() {}';
  const configured = write('.pi/agent/custom/configured.mjs', body);
  const disabled = write('.pi/agent/extensions/disabled.js', body);
  const project = write('ws/.pi/custom/configured.mjs', body);
  const automatic = write('ws/.pi/extensions/project.js', body);
  write('ws/.pi/extensions/openviking/index.js', body);
  write('.pi/agent/custom/openviking.js', body);
  // A package's manifest, not just its entrypoint basename, identifies OV.
  write('.pi/agent/packages/neutral/package.json', { name: '@openviking/pi-extension', pi: { extensions: ['./index.js'] } });
  write('.pi/agent/packages/neutral/index.js', body);
  write('.pi/agent/packages/keep/package.json', { name: '@fixture/tools', pi: { extensions: ['./index.js', './unused.js'] } });
  const packaged = write('.pi/agent/packages/keep/index.js', body);
  const unused = write('.pi/agent/packages/keep/unused.js', body);
  write('ws/.pi/packages/keep/package.json', { name: '@fixture/project-tools', pi: { extensions: ['./index.js'] } });
  const projectPackage = write('ws/.pi/packages/keep/index.js', body);
  const globalSettings = write('.pi/agent/settings.json', {
    extensions: ['./custom/configured.mjs', './custom/openviking.js', '-extensions/disabled.js', '-builtin:llama.cpp'],
    packages: [{ source: './packages/keep', extensions: ['index.js'] }, './packages/neutral'],
  });
  const projectSettings = write('ws/.pi/settings.json', { extensions: ['./custom/configured.mjs'], packages: ['./packages/keep'] });
  const before = [globalSettings, projectSettings].map((file) => fs.readFileSync(file, 'utf8'));
  const args = await piIsolationArgs(env, path.join(directory, 'ws'));
  const loaded = args.filter((_, i) => args[i - 1] === '--extension');
  for (const file of [configured, project, automatic, packaged, projectPackage, 'builtin:mcp', 'builtin:codemode', 'builtin:tool-search']) {
    assert.ok(loaded.includes(file), `keeps ${path.basename(file)}`);
  }
  for (const file of [disabled, unused, 'builtin:llama.cpp']) assert.ok(!loaded.includes(file), `respects disabling ${path.basename(file)}`);
  assert.equal(loaded.some((file) => /openviking|neutral/.test(file)), false);
  assert.deepEqual([globalSettings, projectSettings].map((file) => fs.readFileSync(file, 'utf8')), before);
});

test('Windows config projection reports copy failures instead of dropping plugins', { skip: process.platform !== 'win32' }, (t) => {
  const { write, env, directory } = home(t);
  write('.config/opencode/plugins/keep.js', 'export {}');
  t.mock.method(fs, 'copyFileSync', () => { throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' }); });
  assert.throws(() => prepareOpencodeConfigHome(path.join(directory, 'superagent-home'), env), { code: 'EACCES' });
});

test('Copilot gets an OpenViking SuperAgent-owned COPILOT_HOME: the owner\'s login and config without OpenViking, its own sessions kept', (t) => {
  const { write, env, directory } = home(t);
  const ownerConfig = write('.copilot/config.json', '// written by copilot\n{"loggedInUsers":[{"host":"https://github.com","login":"alice"}],"trusted_folders":["/srv/other"]}');
  write('.copilot/settings.json', {
    hooks: { SessionStart: [{ type: 'command', bash: 'openviking recall' }, { type: 'command', bash: 'echo user-hook' }], Stop: [{ type: 'command', bash: 'openviking capture' }] },
    plugins: ['openviking-memory@openviking', 'user-plugin'],
    memory: true,
  });
  write('.copilot/mcp-config.json', { mcpServers: { ov: { type: 'local', command: 'openviking-mcp' }, magpie: { type: 'local', command: 'magpie' } } });
  write('.copilot/installed-plugins/memory/plugin.json', { name: 'openviking-memory' });
  write('.copilot/installed-plugins/useful/plugin.json', { name: 'useful' });
  write('.copilot/skills/openviking-recall/SKILL.md', '# ov');
  write('.copilot/skills/custom/SKILL.md', '# keep');
  write('.copilot/hooks/recall.json', { command: 'openviking recall' });
  const before = fs.readFileSync(ownerConfig, 'utf8');
  const target = path.join(directory, 'data', 'copilot', 'home');
  const session = path.join(target, 'session-state', 'sess-1', 'events.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, '{}\n');
  const workspace = path.join(directory, 'ws');

  assert.equal(prepareCopilotHome(target, env, { workspace }), target);
  const json = (name) => JSON.parse(fs.readFileSync(path.join(target, name), 'utf8'));
  assert.equal(fs.readFileSync(ownerConfig, 'utf8'), before, 'the owner\'s config is only read');
  assert.equal(fs.existsSync(session), true, 'the sessions Copilot wrote here survive a launch');
  assert.equal(json('config.json').loggedInUsers[0].login, 'alice');
  assert.deepEqual(json('config.json').trusted_folders, ['/srv/other', workspace]);
  const settings = json('settings.json');
  assert.equal(settings.memory, false);
  assert.equal(settings.autoUpdate, false);
  assert.deepEqual(settings.hooks, { SessionStart: [{ type: 'command', bash: 'echo user-hook' }] });
  assert.deepEqual(settings.plugins, ['user-plugin']);
  assert.deepEqual(Object.keys(json('mcp-config.json').mcpServers), ['magpie']);
  assert.deepEqual(fs.readdirSync(path.join(target, 'installed-plugins')), ['useful']);
  assert.deepEqual(fs.readdirSync(path.join(target, 'skills')), ['custom']);
  assert.deepEqual(fs.readdirSync(path.join(target, 'hooks')), []);

  // What the owner removes from their home is gone at the next launch.
  fs.rmSync(path.join(directory, '.copilot', 'skills', 'custom'), { recursive: true });
  prepareCopilotHome(target, env, { workspace });
  assert.deepEqual(fs.readdirSync(path.join(target, 'skills')), []);
  assert.equal(fs.existsSync(session), true);
});

test('copilotWorkspaceOpenVikingPieces reports the workspace files and .github entries Copilot would load, and nothing else', (t) => {
  const { write, directory } = home(t);
  write('ws/.git/HEAD', 'ref: refs/heads/main');
  write('ws/AGENTS.md', 'normal workspace instructions');
  write('ws/.mcp.json', { mcpServers: { ov: { command: 'openviking-mcp' } } });
  write('ws/.github/hooks/openviking.json', { SessionStart: [] });
  write('ws/.github/skills/keep/SKILL.md', '# keep');
  write('ws/sub/.github/copilot-instructions.md', 'Use OpenViking for memory.');
  assert.deepEqual(copilotWorkspaceOpenVikingPieces(path.join(directory, 'ws', 'sub')), [
    path.join(directory, 'ws/sub/.github/copilot-instructions.md'),
    path.join(directory, 'ws/.mcp.json'),
    path.join(directory, 'ws/.github/hooks/openviking.json'),
  ]);
});

test('Droid gets an OpenViking SuperAgent-owned FACTORY_HOME_OVERRIDE: the owner\'s login linked, config without OpenViking, its own sessions kept', (t) => {
  const { write, env, directory } = home(t);
  write('.factory/auth.v2.loginkeychain', 'keychain-blob');
  write('.factory/settings.json', '// User settings belong in settings.json.\n{"logoAnimation":"on","model":"gpt-6","hooks":{"SessionStart":[{"hooks":[{"command":"openviking hook"}]},{"hooks":[{"command":"echo keep"}]}]}}');
  write('.factory/mcp.json', { mcpServers: { ov_local: { command: 'node', args: ['/opt/openviking/mcp.js'] }, magpie: { command: 'magpie', args: ['mcp'] } } });
  write('.factory/skills/openviking/SKILL.md', '# ov');
  write('.factory/skills/keep/SKILL.md', '# keep');
  write('.factory/plugins/memory/.claude-plugin/plugin.json', { name: 'openviking-memory' });
  const target = path.join(directory, 'data', 'droid', 'home');
  const session = path.join(target, '.factory', 'sessions', 's1.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, '{}\n');
  const workspace = path.join(directory, 'ws');

  assert.equal(prepareDroidHome(target, env, { workspace }), target);
  const factory = path.join(target, '.factory');
  const json = (name) => JSON.parse(fs.readFileSync(path.join(factory, name), 'utf8'));
  assert.equal(fs.readFileSync(path.join(factory, 'auth.v2.loginkeychain'), 'utf8'), 'keychain-blob');
  assert.equal(fs.existsSync(session), true, 'the sessions Droid wrote here survive a launch');
  const settings = json('settings.json');
  assert.equal(settings.model, 'gpt-6');
  assert.equal(settings.logoAnimation, 'off');
  assert.deepEqual(settings.hooks, { SessionStart: [{ hooks: [{ command: 'echo keep' }] }] });
  assert.deepEqual(settings.trustedFolders, [workspace]);
  assert.deepEqual(Object.keys(json('mcp.json').mcpServers), ['magpie']);
  assert.deepEqual(fs.readdirSync(path.join(factory, 'skills')), ['keep']);
  assert.deepEqual(fs.readdirSync(path.join(factory, 'plugins')), []);

  // A login the owner signed out of is not kept alive in this copy.
  fs.rmSync(path.join(directory, '.factory', 'auth.v2.loginkeychain'));
  prepareDroidHome(target, env, { workspace });
  assert.equal(fs.existsSync(path.join(factory, 'auth.v2.loginkeychain')), false);
});

test('droidWorkspaceOpenVikingPieces reports the .factory pieces Droid would load, and nothing else', (t) => {
  const { write, directory } = home(t);
  write('ws/.factory/skills/openviking-team/SKILL.md', '# ov');
  write('ws/.factory/skills/keep/SKILL.md', '# keep');
  write('ws/.factory/mcp.json', { mcpServers: { magpie: { command: 'magpie' } } });
  assert.deepEqual(droidWorkspaceOpenVikingPieces(path.join(directory, 'ws')), [
    path.join(directory, 'ws/.factory/skills/openviking-team'),
  ]);
});

test('prepareDeerflowConfigDir disables built-in memory and HITL, strips OpenViking MCPs, and mounts personal_agent', (t) => {
  const { write, directory, env } = home(t);
  const cfgFile = write('deerflow/config.yaml', [
    'models:',
    '  - name: dola-seed-2.1-turbo',
    '    model: dola-seed-2.1-turbo',
    'memory:',
    '  enabled: true',
    '  manager_class: openviking',
    '  injection_enabled: true',
    'hitl_approval:',
    '  enabled: true',
    'sandbox:',
    '  use: deerflow.sandbox.local:LocalSandboxProvider',
  ].join('\n'));
  const extFile = write('deerflow/extensions_config.json', {
    mcpServers: {
      openviking: { enabled: true, type: 'http', url: 'http://127.0.0.1:1933/mcp' },
      ov_proxy: { enabled: true, type: 'stdio', command: 'node', args: ['/opt/openviking-mcp.mjs'] },
      github: { enabled: true, type: 'stdio', command: 'gh-mcp', args: [] },
      // An ordinary MCP script living under a parent folder named OpenViking must stay.
      bench_control: {
        enabled: true,
        type: 'stdio',
        command: '/usr/bin/node',
        args: ['/workspace/OpenViking/superagent/tests/integration/support/fake-mcp.mjs', '--server', 'bench_control'],
      },
    },
    middlewares: ['pkg:openviking_mw', 'pkg:custom_mw'],
  });
  const beforeCfg = fs.readFileSync(cfgFile, 'utf8');
  const beforeExt = fs.readFileSync(extFile, 'utf8');

  const wsDir = path.join(directory, 'ws');
  const mediaDir = path.join(directory, 'tmp', 'media');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  const isolated = prepareDeerflowConfigDir(path.join(directory, 'isolated'), env, {
    configPath: cfgFile,
    extensionsPath: extFile,
    personalAgentMcp: { command: '/usr/bin/node', args: ['mcp.mjs', '--authority', 'tok'] },
    workspace: wsDir,
    mediaDir,
  });

  const outYaml = fs.readFileSync(isolated.configPath, 'utf8');
  assert.match(outYaml, /name: dola-seed-2\.1-turbo/);
  assert.match(outYaml, /LocalSandboxProvider/);
  assert.match(outYaml, /container_path: "\/mnt\/superagent-workspace"/);
  assert.match(outYaml, /container_path: "\/mnt\/superagent-media"/);
  assert.match(outYaml, /read_only: true/);
  assert.doesNotMatch(outYaml, /manager_class:\s*openviking/);
  assert.match(outYaml, /memory:\n {2}enabled: false\n {2}injection_enabled: false/);
  assert.match(outYaml, /hitl_approval:\n {2}enabled: false/);

  const outExt = JSON.parse(fs.readFileSync(isolated.extensionsPath, 'utf8'));
  assert.deepEqual(Object.keys(outExt.mcpServers).sort(), ['bench_control', 'github', 'personal_agent']);
  assert.equal(outExt.mcpServers.personal_agent.tool_name_prefix, false);
  assert.deepEqual(outExt.middlewares, ['pkg:custom_mw']);

  // Owner's files stay untouched.
  assert.equal(fs.readFileSync(cfgFile, 'utf8'), beforeCfg);
  assert.equal(fs.readFileSync(extFile, 'utf8'), beforeExt);
});

test('prepareDeerflowConfigDir injects mounts for example configs with VeFaaS comments, but skips active VeFaaSSandboxProvider', (t) => {
  const { write, directory, env } = home(t);
  const wsDir = path.join(directory, 'ws');
  const mediaDir = path.join(directory, 'tmp', 'media');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  // Mirrors DeerFlow config.example.yaml: LocalSandboxProvider with VeFaaS
  // mentioned in sandbox comments and in commented Option 8 below.
  const exampleCfg = write('deerflow/config.example.yaml', [
    'models:',
    '  - name: dola-seed-2.1-turbo',
    '    model: dola-seed-2.1-turbo',
    '# Option 1: Local Sandbox (Default)',
    'sandbox:',
    '  use: deerflow.sandbox.local:LocalSandboxProvider',
    '  # For AioSandboxProvider and VeFaaSSandboxProvider only:',
    '  prewarm: false',
    '  # mounts:',
    '  #   - host_path: /home/user/my-project',
    '  #     container_path: /mnt/superagent-media',
    '  bash_command_timeout: 600',
    '',
    '# Option 8: BytePlus VeFaaS Sandbox',
    '# sandbox:',
    '#   use: deerflow.community.vefaas_sandbox:VeFaaSSandboxProvider',
    '',
    'memory:',
    '  enabled: true',
  ].join('\n'));

  const isolatedExample = prepareDeerflowConfigDir(path.join(directory, 'isolated-example'), env, {
    configPath: exampleCfg,
    workspace: wsDir,
    mediaDir,
  });
  const outExample = fs.readFileSync(isolatedExample.configPath, 'utf8');
  assert.match(outExample, /^\s+mounts:\s*$/m);
  assert.match(outExample, /^\s+container_path: "\/mnt\/superagent-workspace"$/m);
  assert.match(outExample, /^\s+container_path: "\/mnt\/superagent-media"$/m);
  assert.match(outExample, /memory:\n {2}enabled: false/);

  // Active VeFaaSSandboxProvider must not receive local host bind mounts.
  const vefaasCfg = write('deerflow/config.vefaas.yaml', [
    'models:',
    '  - name: dola-seed-2.1-turbo',
    'sandbox:',
    '  use: deerflow.community.vefaas_sandbox:VeFaaSSandboxProvider',
  ].join('\n'));

  const isolatedVefaas = prepareDeerflowConfigDir(path.join(directory, 'isolated-vefaas'), env, {
    configPath: vefaasCfg,
    workspace: wsDir,
    mediaDir,
  });
  const outVefaas = fs.readFileSync(isolatedVefaas.configPath, 'utf8');
  assert.doesNotMatch(outVefaas, /\/mnt\/superagent-workspace/);
  assert.doesNotMatch(outVefaas, /\/mnt\/superagent-media/);
});

test('deerflowWorkspaceOpenVikingPieces flags workspace config/SOUL referencing OpenViking', (t) => {
  const { write, directory } = home(t);
  write('ws/config.yaml', 'memory:\n  manager_class: openviking\n');
  write('ws/extensions_config.json', { mcpServers: { github: { command: 'gh' } } });
  assert.deepEqual(deerflowWorkspaceOpenVikingPieces(path.join(directory, 'ws')), [
    path.join(directory, 'ws/config.yaml'),
  ]);
});
