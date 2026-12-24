// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { linkConfig } from './platform/index.mjs';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// OpenViking SuperAgent owns OpenViking for the agents it runs (ov-session-context.mjs,
// ov-recall.mjs, the Core's openviking_* tools). A runtime's own OpenViking
// plugin would add a second tool surface that speaks as the whole process,
// with no idea who sent a line, plus hooks that recall and capture on their
// own. So every local runtime is launched with that plugin switched off, by
// the runtime's own launch arguments or environment: never by asking the
// plugin, whose version OpenViking SuperAgent does not control. Only OpenViking's pieces go;
// the owner's other plugins, hooks and MCP servers stay.
//
// Each runtime declares its mechanism in the runtime catalog (`ovIsolation`),
// and a new runtime must declare one before it can be registered; how to find
// and verify one is in docs/openviking-ownership.md. The user's
// own configuration is only ever read here, never written.

// The official plugin id, whatever the user's files say.
export const OV_PLUGIN_ID = 'openviking-memory@openviking';

// Whether a plugin, MCP server or extension is OpenViking's.
export const isOpenViking = (text) => /openviking/i.test(String(text ?? ''));

const read = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
};
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const home = (env) => env.HOME || os.homedir();
const uniq = (values) => [...new Set(values)];

// A TOML file's tables of one kind ([plugins."id"] or [mcp_servers.name]),
// each with its own body. Enough for the names and the command line; nothing
// else of the file is interpreted.
function tomlTables(text, kind) {
  const tables = [];
  let current = null;
  for (const line of String(text).split('\n')) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      const match = new RegExp(`^${kind}\\.(?:"([^"]+)"|([^.\\s"]+))$`).exec(header[1].trim());
      current = match ? { name: match[1] ?? match[2], body: '' } : null;
      if (current) tables.push(current);
    } else if (current) {
      current.body += `${line}\n`;
    }
  }
  return tables;
}

// Codex and TraeX read one TOML config (CODEX_HOME/config.toml,
// TRAE_HOME/traecli.toml). Off go every OpenViking plugin, every MCP server
// that names or runs OpenViking, and the runtime's own memory feature: OpenViking SuperAgent's
// memory is OpenViking, through the daemon. Plugin hooks go with the plugin;
// a hand-written hooks.json entry for OpenViking stays inert through the
// OPENVIKING_* process variables (deployment-config.cjs).
export function codexIsolationArgs(configFile) {
  const text = read(configFile);
  const plugins = uniq([OV_PLUGIN_ID, ...tomlTables(text, 'plugins').map(({ name }) => name).filter(isOpenViking)]);
  const servers = tomlTables(text, 'mcp_servers').filter(({ name, body }) => isOpenViking(name) || isOpenViking(body))
    .map(({ name }) => name).filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
  return [
    ...plugins.flatMap((id) => ['-c', `plugins.${id}.enabled=false`]),
    ...servers.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    '-c', 'features.memories=false',
  ];
}

export const codexConfigFile = (env = process.env) =>
  path.join(env.CODEX_HOME || path.join(home(env), '.codex'), 'config.toml');
export const traexConfigFile = (env = process.env) =>
  path.join(env.TRAE_HOME || path.join(home(env), '.trae'), 'traecli.toml');

// Claude Code: one --settings layer that disables every OpenViking plugin
// enabled across user, project, local, installed, and skills-dir scopes (their
// hooks and MCP servers with them) and denies every user or project MCP server
// that names or runs OpenViking. The daemon's own personal_agent server comes
// from --mcp-config and is never OpenViking's.
//
// A connector of the claude.ai account is in no file of the user's: the CLI
// fetches the account's list when it starts and loads each as
// "claude.ai <name>", whatever --settings disables. A denied name keeps one
// out, and only that one (verified on 2.1.327: the `init` event no longer
// lists it and the account's other connectors stay). The names come from
// what the CLI itself keeps of them: the connectors that ever connected
// (`claudeAiMcpEverConnected`) and the ones still waiting for a sign-in
// (mcp-needs-auth-cache.json), plus the name the connector has when it was
// added as plain "OpenViking".
export const CLAUDE_AI_OV_CONNECTOR = 'claude.ai OpenViking';

const CLAUDE_PLUGIN_MANIFESTS = ['.claude-plugin/plugin.json', 'plugin.json'];

// A skills directory entry carrying a plugin manifest is exposed by Claude
// Code as `<name>@skills-dir`. Collect every such OpenViking plugin so the
// launch settings layer can switch it off alongside user/project/local scopes.
function claudeSkillsDirOpenVikingPlugins(skillsDir) {
  const ids = [];
  for (const entry of safeList(skillsDir)) {
    const directory = path.join(skillsDir, entry);
    const manifest = CLAUDE_PLUGIN_MANIFESTS
      .map((file) => readJson(path.join(directory, file)))
      .find((value) => value && typeof value === 'object' && !Array.isArray(value));
    if (!manifest) continue;
    const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : entry;
    let realBase = '';
    try { realBase = path.basename(fs.realpathSync(directory)); } catch { /* broken link */ }
    const hasOvConfig = ['hooks.json', 'hooks/hooks.json', '.mcp.json', 'mcp.json']
      .some((file) => isOpenViking(read(path.join(directory, file))));
    if (!isOpenViking(entry) && !isOpenViking(name) && !isOpenViking(realBase) && !hasOvConfig) continue;
    ids.push(`${name}@skills-dir`);
    if (entry !== name && isOpenViking(entry)) ids.push(`${entry}@skills-dir`);
  }
  return ids;
}

export function claudeIsolationSettings({ env = process.env, workspace = null } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(home(env), '.claude');
  const levels = workspace ? workspaceLevels(path.resolve(workspace)) : [];
  const settingsFiles = [
    path.join(configDir, 'settings.json'),
    path.join(configDir, 'settings.local.json'),
    ...levels.flatMap((level) => [
      path.join(level, '.claude', 'settings.json'),
      path.join(level, '.claude', 'settings.local.json'),
    ]),
  ];
  const enabledPluginIds = settingsFiles.flatMap((file) => {
    const enabled = readJson(file)?.enabledPlugins;
    return enabled && typeof enabled === 'object' && !Array.isArray(enabled)
      ? Object.keys(enabled).filter(isOpenViking)
      : [];
  });
  const installed = readJson(path.join(configDir, 'plugins', 'installed_plugins.json'))?.plugins;
  const installedPluginIds = installed && typeof installed === 'object' && !Array.isArray(installed)
    ? Object.keys(installed).filter(isOpenViking)
    : [];
  const skillsDirPluginIds = [
    path.join(configDir, 'skills'),
    ...levels.map((level) => path.join(level, '.claude', 'skills')),
  ].flatMap(claudeSkillsDirOpenVikingPlugins);
  const plugins = uniq([OV_PLUGIN_ID, ...enabledPluginIds, ...installedPluginIds, ...skillsDirPluginIds]);
  const state = readJson(env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home(env), '.claude.json')) ?? {};
  const project = workspace ? readJson(path.join(workspace, '.mcp.json')) ?? {} : {};
  const serverSets = [state.mcpServers, workspace ? state.projects?.[workspace]?.mcpServers : null, project.mcpServers];
  const connectors = [
    ...(Array.isArray(state.claudeAiMcpEverConnected) ? state.claudeAiMcpEverConnected : []),
    ...Object.keys(readJson(path.join(configDir, 'mcp-needs-auth-cache.json')) ?? {}),
  ].filter((name) => typeof name === 'string' && /^claude\.ai /.test(name) && isOpenViking(name));
  const servers = uniq(['openviking', ...serverSets.flatMap((set) => Object.entries(set ?? {})
    .filter(([name, server]) => isOpenViking(name) || isOpenViking(JSON.stringify(server))).map(([name]) => name)),
  CLAUDE_AI_OV_CONNECTOR, ...connectors]);
  return {
    enabledPlugins: Object.fromEntries(plugins.map((id) => [id, false])),
    deniedMcpServers: servers.filter((name) => name !== 'personal_agent').map((serverName) => ({ serverName })),
  };
}

// Pi's built-ins, unchanged through pi 1.9.0. Keep the indirect MCP tools too:
// servers using codemode/deferred exposure need codemode/tool-search even though
// the Core's own tools have direct exposure.
export const PI_BUILTIN_EXTENSIONS = Object.freeze(['builtin:mcp', 'builtin:llama.cpp', 'builtin:codemode', 'builtin:tool-search']);

// Use Pi's resolver for every enabled extension: user/project discovery,
// settings paths, package manifests and their enable/disable filters. Then
// disable discovery and pass that set back without OpenViking. Merely walking
// agentDir/extensions loses configured/package/project extensions. Keeping the
// original agent directory also preserves models, MCP configuration, OAuth
// storage and its locks; no copied settings or credential symlinks are needed.
// An MCP server of OpenViking's is kept out by Pi's own project override
// (piDisableOpenVikingMcp).
// The project is trusted here just as it is by OpenViking SuperAgent's Pi --approve argument.
export async function piIsolationArgs(env = process.env, workspace = process.cwd()) {
  const { DefaultPackageManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const agentDir = path.resolve(env.PI_CODING_AGENT_DIR || path.join(home(env), '.pi', 'agent'));
  const cwd = path.resolve(workspace);
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager,
    builtinExtensions: PI_BUILTIN_EXTENSIONS.map((entry) => entry.slice('builtin:'.length)) });
  const resolved = await manager.resolve();
  const extensions = resolved.extensions.filter((entry) => entry.enabled && !piOpenVikingExtension(entry, { agentDir, cwd }))
    .map((entry) => entry.path);
  piDisableOpenVikingMcp(env, cwd);
  // The Core requires Pi's MCP client, even when a user's standalone Pi has
  // disabled that built-in. Other extension enable/disable choices stay theirs.
  return ['-ne', ...uniq(['builtin:mcp', ...extensions]).flatMap((entry) => ['--extension', entry])];
}

// Pi's MCP client reads its servers from mcp.json in the agent directory and
// in the workspace's .pi, and a server declared there wins over anything an
// extension registers: no launch argument keeps one out. Pi's own override
// does: a project entry switches a server off (`enabled: false`), also one
// the agent directory declares (pi extensions/mcp/config.js). So every server
// of either file that names or runs OpenViking is switched off in
// <workspace>/.pi/mcp.json, and the rest of that file stays as it is. The
// agent directory, where the owner's standalone Pi reads, is never written.
// Returns the names it keeps out.
export function piDisableOpenVikingMcp(env = process.env, workspace = process.cwd()) {
  const agentDir = path.resolve(env.PI_CODING_AGENT_DIR || path.join(home(env), '.pi', 'agent'));
  const file = path.join(path.resolve(workspace), '.pi', 'mcp.json');
  const declared = (config) => (config?.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {});
  const projectConfig = readJson(file);
  // A project file Pi itself cannot read is not rewritten.
  if (projectConfig === null && fs.existsSync(file)) return [];
  const project = declared(projectConfig);
  const names = uniq([...Object.entries(declared(readJson(path.join(agentDir, 'mcp.json')))), ...Object.entries(project)]
    .filter(([name, server]) => name.replaceAll('-', '_') !== 'personal_agent'
      && (isOpenViking(name) || isOpenViking(JSON.stringify(server))))
    .map(([name]) => name));
  const pending = names.filter((name) => project[name]?.enabled !== false);
  if (pending.length) {
    const mcpServers = { ...project };
    for (const name of pending) mcpServers[name] = { ...(project[name] ?? {}), enabled: false };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ ...(projectConfig ?? {}), mcpServers }, null, 2)}\n`);
  }
  return names;
}

function piOpenVikingExtension({ path: file, metadata }, { agentDir, cwd }) {
  if (file.startsWith('builtin:')) return false;
  const base = metadata.packageRoot || (metadata.scope === 'project' ? path.join(cwd, '.pi') : agentDir);
  const label = (value) => {
    const relative = path.relative(base, value);
    // Do not mistake an unrelated extension for OV because its checkout or
    // home happens to be named OpenViking. External paths retain their own
    // directory name (e.g. /opt/openviking/index.ts), not their ancestors.
    return relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      ? `${path.basename(path.dirname(value))}/${path.basename(value)}` : relative;
  };
  if (isOpenViking(label(file))) return true;
  // Configured paths can point straight at a checkout's generically named
  // entrypoint, without going through the `packages` setting.
  if (isOpenViking(piExtensionPackage(file))) return true;
  if (metadata.origin === 'package') {
    const source = metadata.source;
    if (isOpenViking(path.isAbsolute(source) || source.startsWith('.') ? path.basename(source) : source)) return true;
    if (isOpenViking(readJson(path.join(metadata.packageRoot ?? base, 'package.json'))?.name)) return true;
  }
  // An auto-discovered symlink may have a neutral name but point at OV.
  try { if (isOpenViking(label(fs.realpathSync(file)))) return true; } catch { /* Pi reports missing paths */ }
  return false;
}

function piExtensionPackage(file) {
  let directory;
  try {
    const real = fs.realpathSync(file);
    directory = fs.statSync(real).isDirectory() ? real : path.dirname(real);
  } catch { return null; }
  while (directory !== path.dirname(directory)) {
    const manifest = readJson(path.join(directory, 'package.json'));
    if (manifest) return manifest.name;
    directory = path.dirname(directory);
  }
  return null;
}

// OpenCode loads every file plugin in its global config folder whatever its
// config says, so the folder itself is replaced: XDG_CONFIG_HOME points at a
// OpenViking SuperAgent-owned directory that links every other entry of the user's config home
// back, and whose opencode/ holds the user's global config without
// OpenViking's plugins and MCP servers. The links keep every other tool the
// agent runs reading its usual configuration. On Windows, directory junctions
// need no symlink privilege; individual files are snapshots refreshed at launch.
// Returns the directory.
export function prepareOpencodeConfigHome(target, env = process.env) {
  const source = env.XDG_CONFIG_HOME || path.join(home(env), '.config');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.join(target, 'opencode'), { recursive: true, mode: 0o700 });
  for (const entry of safeList(source)) {
    if (entry !== 'opencode') linkConfig(path.join(source, entry), path.join(target, entry));
  }
  const userFolder = path.join(source, 'opencode');
  for (const entry of safeList(userFolder)) {
    const from = path.join(userFolder, entry);
    const to = path.join(target, 'opencode', entry);
    if (/^opencode\.jsonc?$|^config\.json$/.test(entry)) continue;
    if (entry === 'plugin' || entry === 'plugins') {
      fs.mkdirSync(to, { recursive: true });
      for (const plugin of safeList(from)) if (!isOpenViking(plugin)) linkConfig(path.join(from, plugin), path.join(to, plugin));
      continue;
    }
    linkConfig(from, to);
  }
  const config = ['opencode.json', 'opencode.jsonc', 'config.json'].map((name) => path.join(userFolder, name))
    .map((file) => readJsonc(file)).find(Boolean) ?? {};
  for (const key of ['plugin', 'plugins']) {
    if (Array.isArray(config[key])) config[key] = config[key].filter((plugin) => !isOpenViking(plugin));
  }
  if (config.mcp && typeof config.mcp === 'object') {
    config.mcp = Object.fromEntries(Object.entries(config.mcp)
      .filter(([name, server]) => !isOpenViking(name) && !isOpenViking(JSON.stringify(server))));
  }
  fs.writeFileSync(path.join(target, 'opencode', 'opencode.json'), JSON.stringify(config), { mode: 0o600 });
  return target;
}

// Antigravity CLI reads everything from --gemini-dir, so that directory is
// replaced the way OpenCode's config folder is. Measured on agy 1.5.3:
// - antigravity-cli holds the token, sessions and tool cache; it is linked
//   whole, so login and session/load keep their usual paths.
// - config/ is real: agy rewrites config.json, and a link would be replaced.
//   Files a plugin carries (hooks, MCP servers, rules, skills) go with it.
// - config/.migrated is always written. Without it agy migrates any legacy
//   antigravity-cli/{mcp_config,hooks}.json into config/: over the filtered
//   copies, and by moving the owner's files into this temporary directory.
// - plugins.json-style files register directories, so what they name is
//   filtered there too: an entry's path has no other way to be left out.
// HOME stays, so the tools agy runs keep their usual configuration and
// plugin secrets stay in ~/.config/antigravity. Returns the directory.
export function prepareAgyGeminiDir(target, env = process.env) {
  const source = path.join(home(env), '.gemini');
  const sourceConfig = path.join(source, 'config');
  const config = path.join(target, 'config');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  for (const entry of safeList(source)) {
    if (entry !== 'config') linkConfig(path.join(source, entry), path.join(target, entry));
  }
  const write = (name, value) => fs.writeFileSync(path.join(config, name), JSON.stringify(value), { mode: 0o600 });
  fs.writeFileSync(path.join(config, '.migrated'), '', { mode: 0o600 });
  const mcp = readJson(path.join(sourceConfig, 'mcp_config.json')) ?? {};
  write('mcp_config.json', mcp.mcpServers ? { ...mcp, mcpServers: withoutOpenViking(mcp.mcpServers) } : mcp);
  write('hooks.json', withoutOpenViking(readJson(path.join(sourceConfig, 'hooks.json'))));
  const settings = readJson(path.join(sourceConfig, 'config.json')) ?? {};
  if (settings.plugins && typeof settings.plugins === 'object') {
    settings.plugins = Object.fromEntries(Object.entries(settings.plugins).filter(([name]) => !isOpenViking(name)));
  }
  write('config.json', settings);
  const items = {
    plugins: agyPluginIsOpenViking,
    skills: (_, name) => isOpenViking(name),
    rules: (_, name) => isOpenViking(name),
  };
  for (const [folder, isOv] of Object.entries(items)) {
    const from = path.join(sourceConfig, folder);
    fs.mkdirSync(path.join(config, folder), { recursive: true });
    for (const item of safeList(from)) {
      if (!isOv(path.join(from, item), item)) linkConfig(path.join(from, item), path.join(config, folder, item));
    }
  }
  const isOvItem = { 'plugins.json': agyPluginIsOpenViking };
  let inheritedCopies = 0;
  const copyInherited = (name, value) => {
    fs.mkdirSync(path.join(config, AGY_INHERITED_DIR), { recursive: true, mode: 0o700 });
    inheritedCopies += 1;
    const copy = path.join(AGY_INHERITED_DIR, `${inheritedCopies}-${path.basename(name)}`);
    write(copy, value);
    return path.join(config, copy);
  };
  for (const name of AGY_DECLARATIVE_CONFIGS) {
    const filtered = agyFilteredDeclaration(path.join(sourceConfig, name), isOvItem[name] ?? ((_, item) => isOpenViking(item)), env, copyInherited);
    if (filtered) write(name, filtered.declaration);
  }
  for (const entry of safeList(sourceConfig)) {
    if (!AGY_MANAGED_CONFIG.has(entry) && !isOpenViking(entry)) linkConfig(path.join(sourceConfig, entry), path.join(config, entry));
  }
  return target;
}

const AGY_DECLARATIVE_CONFIGS = ['plugins.json', 'skills.json', 'rules.json', 'agents.json'];
const AGY_INHERITED_DIR = 'superagent-inherited';
// `.migrated` and `projects` are agy's own bookkeeping for this home; the
// marker is written fresh above.
const AGY_MANAGED_CONFIG = new Set([
  'mcp_config.json', 'hooks.json', 'config.json', 'plugins', 'skills', 'rules', '.migrated', 'projects',
  ...AGY_DECLARATIVE_CONFIGS,
]);
const AGY_PLUGIN_MANIFESTS = [
  'plugin.json', '.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', '.claude-plugin/plugin.json', 'gemini-extension.json',
];

const withoutOpenViking = (entries) => Object.fromEntries(Object.entries(entries ?? {})
  .filter(([name, value]) => !isOpenViking(name) && !isOpenViking(JSON.stringify(value))));

// A plugin is OpenViking's by its name, what its folder links to, its manifest,
// or the MCP servers and hooks it brings, whatever the folder is called.
function agyPluginIsOpenViking(directory, name) {
  if (isOpenViking(name)) return true;
  try { if (isOpenViking(path.basename(fs.realpathSync(directory)))) return true; } catch { /* a broken link is no plugin */ }
  if (AGY_PLUGIN_MANIFESTS.some((file) => isOpenViking(readJson(path.join(directory, file))?.name))) return true;
  return ['mcp_config.json', 'hooks.json'].some((file) => {
    const contents = readJson(path.join(directory, file));
    return contents && isOpenViking(JSON.stringify(contents));
  });
}

// The last two segments, as for Pi above: an entry is not OpenViking's because
// its checkout's ancestors happen to be named so.
function agyPathNamesOpenViking(file) {
  const label = (value) => `${path.basename(path.dirname(value))}/${path.basename(value)}`;
  if (isOpenViking(label(file))) return true;
  try { return isOpenViking(label(fs.realpathSync(file))); } catch { return false; }
}

// One plugins.json-style file. An entry names a directory scanned one level
// deep and an inherits item another such file; both can bring OpenViking in
// from outside config/. Relative paths are the owner's config/ folder's, so
// they are rewritten: this copy lives elsewhere. An inherited file that brings
// OpenViking only through its own entries is replaced by a filtered copy, so
// the rest of what it declares still loads. Returns the filtered declaration
// and whether anything was left out.
function agyFilteredDeclaration(file, isOvItem, env, copyInherited, ancestors = new Set()) {
  const declaration = readJson(file);
  if (!declaration || typeof declaration !== 'object') return null;
  const chain = new Set(ancestors).add(path.resolve(file));
  let changed = false;
  const base = path.dirname(file);
  const resolved = (value) => value.startsWith('~/') ? path.join(home(env), value.slice(2)) : path.resolve(base, value);
  const located = (value) => value.startsWith('~/') ? value : path.resolve(base, value);
  const usable = (entry) => typeof entry?.path === 'string' && !agyPathNamesOpenViking(resolved(entry.path));
  const result = { ...declaration };
  if (Array.isArray(declaration.entries)) {
    const kept = declaration.entries.filter(usable);
    if (kept.length !== declaration.entries.length) changed = true;
    result.entries = kept.map((entry) => {
      const directory = resolved(entry.path);
      const excluded = safeList(directory).filter((item) => isOvItem(path.join(directory, item), item));
      if (excluded.length > 0) changed = true;
      return {
        ...entry,
        path: located(entry.path),
        ...(excluded.length > 0
          ? { exclude: [...(Array.isArray(entry.exclude) ? entry.exclude : []), ...excluded.map(escapePattern)] }
          : {}),
      };
    });
  }
  if (Array.isArray(declaration.inherits)) {
    result.inherits = [];
    for (const entry of declaration.inherits) {
      const target = usable(entry) ? resolved(entry.path) : null;
      // An inherit cycle adds nothing its ancestors have not already declared.
      if (!target || isOpenViking(read(target)) || chain.has(path.resolve(target))) {
        changed = true;
        continue;
      }
      const inherited = agyFilteredDeclaration(target, isOvItem, env, copyInherited, chain);
      if (inherited?.changed) changed = true;
      result.inherits.push({
        ...entry,
        path: inherited?.changed ? copyInherited(target, inherited.declaration) : located(entry.path),
      });
    }
  }
  return { declaration: result, changed };
}

const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// agy, Copilot and Droid also load project configuration at every level from
// the working directory up to its git root, and have no switch for it.
// OpenViking SuperAgent's own workspace has none, so a piece found there is
// warned about, not refused; the OPENVIKING_* variables keep it inert
// meanwhile. Only reads.
function workspaceLevels(workspace) {
  const levels = [];
  let directory = workspace;
  for (;;) {
    levels.push(directory);
    if (fs.existsSync(path.join(directory, '.git'))) return levels;
    const parent = path.dirname(directory);
    if (parent === directory) return [workspace];
    directory = parent;
  }
}

const AGY_WORKSPACE_FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
const AGY_WORKSPACE_FILES = ['mcp_config.json', 'hooks.json', ...AGY_DECLARATIVE_CONFIGS];

export function agyWorkspaceOpenVikingPieces(workspace) {
  if (!workspace) return [];
  const pieces = [];
  for (const level of workspaceLevels(path.resolve(workspace))) {
    for (const folder of AGY_WORKSPACE_FOLDERS) {
      const agents = path.join(level, folder);
      for (const name of AGY_WORKSPACE_FILES) {
        const file = path.join(agents, name);
        if (isOpenViking(read(file))) pieces.push(file);
      }
      const plugins = path.join(agents, 'plugins');
      for (const entry of safeList(plugins)) {
        const directory = path.join(plugins, entry);
        if (agyPluginIsOpenViking(directory, entry)) pieces.push(directory);
      }
      for (const kind of ['skills', 'rules']) {
        for (const entry of safeList(path.join(agents, kind))) {
          if (isOpenViking(entry)) pieces.push(path.join(agents, kind, entry));
        }
      }
    }
  }
  return pieces;
}

// Copilot and Droid keep their sessions in the home OpenViking SuperAgent
// gives them, so that home persists across launches; what is taken from the
// owner's home is rebuilt at every launch instead. A link to an entry the
// owner no longer has goes with it.
function relink(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  if (fs.existsSync(from)) linkConfig(from, to);
}

function relinkFolder(from, to, isOv) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const entry of safeList(from)) {
    if (!isOv(path.join(from, entry), entry)) linkConfig(path.join(from, entry), path.join(to, entry));
  }
}

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

// A hook, skill, agent or plugin folder entry is OpenViking's by its name,
// what it links to, its text when it is a file, or one of the manifests a
// plugin folder carries.
const openVikingEntry = (manifests) => (entry, name) => {
  if (isOpenViking(name)) return true;
  try { if (isOpenViking(path.basename(fs.realpathSync(entry)))) return true; } catch { return false; /* a broken link loads nothing */ }
  if (fs.statSync(entry).isFile()) return isOpenViking(read(entry));
  return manifests.some((manifest) => isOpenViking(read(path.join(entry, manifest))));
};

// Settings `hooks`: event name to a list of hook entries; the events left
// with none are dropped.
function hooksWithoutOpenViking(hooks) {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return hooks;
  return Object.fromEntries(Object.entries(hooks)
    .map(([event, entries]) => [event, Array.isArray(entries) ? entries.filter((item) => !isOpenViking(JSON.stringify(item))) : entries])
    .filter(([, entries]) => !Array.isArray(entries) || entries.length > 0));
}

// A plugin list or map, keyed or valued by the plugin's id.
function pluginsWithoutOpenViking(plugins) {
  if (Array.isArray(plugins)) return plugins.filter((item) => !isOpenViking(JSON.stringify(item)));
  if (plugins && typeof plugins === 'object') return withoutOpenViking(plugins);
  return plugins;
}

const filterKeys = (object, keys, filter) => {
  for (const key of keys) if (object[key] !== undefined) object[key] = filter(object[key]);
};

const mcpWithoutOpenViking = (file) => {
  const mcp = readJsonc(file) ?? {};
  return mcp.mcpServers ? { ...mcp, mcpServers: withoutOpenViking(mcp.mcpServers) } : mcp;
};

const COPILOT_FOLDERS = ['hooks', 'installed-plugins', 'plugin-data', 'skills', 'agents', 'instructions'];
const copilotEntryIsOpenViking = openVikingEntry([
  'plugin.json', '.github/plugin/plugin.json', '.claude-plugin/plugin.json', 'hooks.json', 'mcp-config.json',
]);

// GitHub Copilot CLI reads its login, settings, MCP servers, hooks, skills,
// agents and plugins from COPILOT_HOME, and writes its sessions there
// (session-state/). The owner's home is only read: config.json (which holds
// the login) and settings.json are copied without OpenViking, Copilot's own
// memory and auto-update are switched off, and the folders are linked entry by
// entry, OpenViking's left out. The workspace is trusted, so no folder trust
// prompt can stop a turn. Returns the directory.
export function prepareCopilotHome(target, env = process.env, { workspace = null } = {}) {
  const source = env.COPILOT_HOME || path.join(home(env), '.copilot');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });

  const config = readJsonc(path.join(source, 'config.json')) ?? {};
  filterKeys(config, ['plugins', 'enabledPlugins', 'installedPlugins'], pluginsWithoutOpenViking);
  if (workspace) {
    config.trusted_folders = uniq([...(Array.isArray(config.trusted_folders) ? config.trusted_folders : []), path.resolve(workspace)]);
  }
  writeJson(path.join(target, 'config.json'), config);

  const settings = readJsonc(path.join(source, 'settings.json')) ?? {};
  filterKeys(settings, ['hooks'], hooksWithoutOpenViking);
  filterKeys(settings, ['plugins', 'enabledPlugins', 'installedPlugins', 'skillDirectories'], pluginsWithoutOpenViking);
  writeJson(path.join(target, 'settings.json'), { ...settings, memory: false, autoUpdate: false, notifications: false, banner: 'never' });

  writeJson(path.join(target, 'mcp-config.json'), mcpWithoutOpenViking(path.join(source, 'mcp-config.json')));
  for (const folder of COPILOT_FOLDERS) {
    relinkFolder(path.join(source, folder), path.join(target, folder), copilotEntryIsOpenViking);
  }
  relink(path.join(source, 'permissions-config.json'), path.join(target, 'permissions-config.json'));
  return target;
}

const COPILOT_WORKSPACE_FOLDERS = ['hooks', 'skills', 'agents', 'instructions', 'plugins'];

export function copilotWorkspaceOpenVikingPieces(workspace) {
  if (!workspace) return [];
  const pieces = [];
  for (const level of workspaceLevels(path.resolve(workspace))) {
    for (const file of [
      path.join(level, 'AGENTS.md'),
      path.join(level, '.mcp.json'),
      path.join(level, '.github', 'copilot-instructions.md'),
      path.join(level, '.github', 'mcp-config.json'),
      path.join(level, '.github', 'copilot', 'settings.json'),
    ]) {
      if (isOpenViking(read(file))) pieces.push(file);
    }
    for (const folder of COPILOT_WORKSPACE_FOLDERS) {
      const directory = path.join(level, '.github', folder);
      for (const entry of safeList(directory)) {
        if (copilotEntryIsOpenViking(path.join(directory, entry), entry)) pieces.push(path.join(directory, entry));
      }
    }
  }
  return pieces;
}

// The login (auth.v2.loginkeychain is a blob the macOS login keychain
// decrypts), the host it belongs to, and droid's own binaries and certificates.
const DROID_LINKED_ENTRIES = [
  'auth.v2.loginkeychain', 'auth.v2.keyring', 'auth.v2.file', 'auth.v2.key',
  'auth.json', 'host.json', 'org-managed-settings.cache.json', 'certs', 'bin', 'update-policy.json',
];
const DROID_FOLDERS = ['hooks', 'plugins', 'skills', 'droids', 'commands'];
const droidEntryIsOpenViking = openVikingEntry(['plugin.json', '.claude-plugin/plugin.json', 'hooks.json', 'mcp.json']);

// Factory Droid reads everything, its sessions included, from `.factory/`
// under FACTORY_HOME_OVERRIDE. HOME itself stays, because the macOS keychain
// that decrypts the login is found through it. The login entries are linked,
// settings.json and mcp.json copied without OpenViking, the folders linked
// entry by entry, OpenViking's left out; the workspace is trusted. The
// owner's ~/.factory is only read. Returns the directory, the value for
// FACTORY_HOME_OVERRIDE.
export function prepareDroidHome(target, env = process.env, { workspace = null } = {}) {
  const source = path.join(env.FACTORY_HOME_OVERRIDE || home(env), '.factory');
  const factory = path.join(target, '.factory');
  fs.mkdirSync(factory, { recursive: true, mode: 0o700 });
  for (const name of DROID_LINKED_ENTRIES) relink(path.join(source, name), path.join(factory, name));

  writeJson(path.join(factory, 'mcp.json'), mcpWithoutOpenViking(path.join(source, 'mcp.json')));
  const settings = readJsonc(path.join(source, 'settings.json')) ?? {};
  filterKeys(settings, ['hooks'], hooksWithoutOpenViking);
  filterKeys(settings, ['plugins', 'enabledPlugins', 'installedPlugins'], pluginsWithoutOpenViking);
  if (workspace) {
    settings.trustedFolders = uniq([...(Array.isArray(settings.trustedFolders) ? settings.trustedFolders : []), path.resolve(workspace)]);
  }
  writeJson(path.join(factory, 'settings.json'), { ...settings, logoAnimation: 'off' });

  for (const folder of DROID_FOLDERS) {
    relinkFolder(path.join(source, folder), path.join(factory, folder), droidEntryIsOpenViking);
  }
  return target;
}

export function droidWorkspaceOpenVikingPieces(workspace) {
  if (!workspace) return [];
  const pieces = [];
  for (const level of workspaceLevels(path.resolve(workspace))) {
    const factory = path.join(level, '.factory');
    for (const file of [path.join(factory, 'mcp.json'), path.join(factory, 'settings.json')]) {
      if (isOpenViking(read(file))) pieces.push(file);
    }
    for (const folder of DROID_FOLDERS) {
      const directory = path.join(factory, folder);
      for (const entry of safeList(directory)) {
        if (droidEntryIsOpenViking(path.join(directory, entry), entry)) pieces.push(path.join(directory, entry));
      }
    }
  }
  return pieces;
}

// Replace or append top-level YAML sections (`memory`, `hitl_approval`) in a
// copy of DeerFlow's `config.yaml` without adding a YAML dependency. Top-level
// keys start at column 0; indented lines and blank/comment lines belonging to
// a stripped section are dropped until the next column-0 key.
function stripTopLevelYamlSections(text, names) {
  const targets = new Set(names);
  const kept = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(line);
    if (match) {
      skipping = targets.has(match[1]);
      if (!skipping) kept.push(line);
      continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').trimEnd();
}

function deerflowSandboxSectionBounds(lines) {
  const start = lines.findIndex((line) => /^sandbox\s*:/.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function deerflowSandboxProviderUse(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const bounds = deerflowSandboxSectionBounds(lines);
  if (!bounds) return '';
  let childIndent = null;
  for (let i = bounds.start + 1; i < bounds.end; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indentMatch = /^(\s+)/.exec(line);
    if (!indentMatch) break;
    const indent = indentMatch[1].length;
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const useMatch = /^\s+use\s*:\s*(.*)$/.exec(line);
    if (!useMatch) continue;
    const raw = useMatch[1].replace(/\s+#.*$/, '').trim();
    return raw.replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return '';
}

function injectDeerflowSandboxMounts(yamlText, mounts) {
  const valid = (mounts ?? []).filter((m) => m && m.hostPath && m.containerPath);
  if (valid.length === 0) return yamlText;
  const lines = yamlText.split(/\r?\n/);
  const bounds = deerflowSandboxSectionBounds(lines);
  if (!bounds) return yamlText;

  const section = lines.slice(bounds.start, bounds.end);
  const activeSectionText = section.filter((line) => !line.trimStart().startsWith('#')).join('\n');
  const missing = valid.filter((m) => !activeSectionText.includes(m.containerPath));
  if (missing.length === 0) return yamlText;

  const mountsIdx = section.findIndex((line) => /^(\s+)mounts\s*:/.test(line));
  const formatEntries = (indent) => missing.flatMap((m) => [
    `${indent}- host_path: ${JSON.stringify(m.hostPath)}`,
    `${indent}  container_path: ${JSON.stringify(m.containerPath)}`,
    `${indent}  read_only: ${m.readOnly ? 'true' : 'false'}`,
  ]);

  if (mountsIdx >= 0) {
    const match = /^(\s+)mounts\s*:(.*)$/.exec(section[mountsIdx]);
    const keyIndent = match[1];
    const inlineValue = match[2].replace(/\s+#.*$/, '').trim();
    const itemIndent = `${keyIndent}  `;
    if (inlineValue === '[]') {
      section.splice(mountsIdx, 1, `${keyIndent}mounts:`, ...formatEntries(itemIndent));
    } else {
      let insertAt = mountsIdx + 1;
      while (insertAt < section.length) {
        const line = section[insertAt];
        if (!line.trim() || line.trim().startsWith('#')) {
          insertAt += 1;
          continue;
        }
        const indentLen = (line.match(/^(\s*)/)?.[1] ?? '').length;
        if (indentLen <= keyIndent.length && !line.trimStart().startsWith('-')) break;
        insertAt += 1;
      }
      section.splice(insertAt, 0, ...formatEntries(itemIndent));
    }
  } else {
    let childIndent = '  ';
    for (let i = 1; i < section.length; i += 1) {
      if (section[i].trimStart().startsWith('#')) continue;
      const m = /^(\s+)\S/.exec(section[i]);
      if (m) {
        childIndent = m[1];
        break;
      }
    }
    let insertAt = section.length;
    while (insertAt > 1 && (!section[insertAt - 1].trim() || section[insertAt - 1].startsWith('#'))) insertAt -= 1;
    section.splice(insertAt, 0, `${childIndent}mounts:`, ...formatEntries(`${childIndent}  `));
  }

  lines.splice(bounds.start, bounds.end - bounds.start, ...section);
  return lines.join('\n');
}

function sanitizeDeerflowConfigYaml(sourceText, { workspace = null, mediaDir = null } = {}) {
  const base = stripTopLevelYamlSections(sourceText, ['memory', 'hitl_approval']);
  const mounts = [];
  const sandboxUse = deerflowSandboxProviderUse(base);
  if (!/vefaas/i.test(sandboxUse)) {
    if (workspace) {
      const resolvedWs = path.resolve(workspace);
      if (fs.existsSync(resolvedWs)) {
        mounts.push({ hostPath: fs.realpathSync(resolvedWs), containerPath: '/mnt/superagent-workspace', readOnly: false });
      }
    }
    if (mediaDir) {
      const resolvedMedia = path.resolve(mediaDir);
      if (fs.existsSync(resolvedMedia)) {
        mounts.push({ hostPath: fs.realpathSync(resolvedMedia), containerPath: '/mnt/superagent-media', readOnly: true });
      }
    }
  }
  const withMounts = injectDeerflowSandboxMounts(base, mounts);
  const overrides = [
    '# Enforced by OpenViking SuperAgent: disable built-in memory and HITL prompts.',
    'memory:',
    '  enabled: false',
    '  injection_enabled: false',
    'hitl_approval:',
    '  enabled: false',
  ].join('\n');
  return withMounts ? `${withMounts}\n\n${overrides}\n` : `${overrides}\n`;
}

// DeerFlow reads its models/memory/sandbox settings from DEER_FLOW_CONFIG_PATH
// (`config.yaml`) and its MCP servers/middlewares from
// DEER_FLOW_EXTENSIONS_CONFIG_PATH (`extensions_config.json`). The owner's
// files are only read: daemon-owned copies under `target` force
// `memory.enabled: false`, strip any OpenViking MCP server or middleware, and
// mount SuperAgent's `personal_agent` stdio MCP server with bare tool names.
// Inspect a DeerFlow MCP server entry without matching unrelated ancestor folder
// names (e.g. a checkout sitting under `/path/to/OpenViking/...`).
function deerflowValueIsOpenViking(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (/^https?:\/\//i.test(trimmed)) return isOpenViking(trimmed);
    if (path.isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
      return isOpenViking(`${path.basename(path.dirname(trimmed))}/${path.basename(trimmed)}`);
    }
    return isOpenViking(trimmed);
  }
  if (Array.isArray(value)) return value.some((item) => deerflowValueIsOpenViking(item));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => isOpenViking(k) || deerflowValueIsOpenViking(v));
  }
  return false;
}

function deerflowServersWithoutOpenViking(entries) {
  return Object.fromEntries(Object.entries(entries ?? {})
    .filter(([name, value]) => !isOpenViking(name) && !deerflowValueIsOpenViking(value)));
}

export function prepareDeerflowConfigDir(
  target,
  env = process.env,
  { configPath = null, extensionsPath = null, personalAgentMcp = null, workspace = null, mediaDir = null } = {},
) {
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });

  const homeConfig = env.DEER_FLOW_HOME ? path.join(env.DEER_FLOW_HOME, 'config.yaml') : '';
  const resolvedSourceConfig = configPath
    || env.DEER_FLOW_CONFIG_PATH
    || (homeConfig && fs.existsSync(homeConfig) ? homeConfig : null)
    || (workspace ? path.join(workspace, 'config.yaml') : null);
  let isolatedConfigPath = '';
  if (resolvedSourceConfig) {
    const rawYaml = read(resolvedSourceConfig);
    if (rawYaml) {
      isolatedConfigPath = path.join(target, 'config.yaml');
      fs.writeFileSync(
        isolatedConfigPath,
        sanitizeDeerflowConfigYaml(rawYaml, { workspace, mediaDir }),
        { encoding: 'utf8', mode: 0o600 },
      );
    }
  }

  const homeExtensions = env.DEER_FLOW_HOME ? path.join(env.DEER_FLOW_HOME, 'extensions_config.json') : '';
  const resolvedSourceExtensions = extensionsPath
    || env.DEER_FLOW_EXTENSIONS_CONFIG_PATH
    || (homeExtensions && fs.existsSync(homeExtensions) ? homeExtensions : null)
    || (resolvedSourceConfig ? path.join(path.dirname(resolvedSourceConfig), 'extensions_config.json') : null)
    || (workspace ? path.join(workspace, 'extensions_config.json') : null);
  const rawExtensions = resolvedSourceExtensions ? (readJsonc(resolvedSourceExtensions) ?? {}) : {};
  const sourceServers = rawExtensions.mcpServers && typeof rawExtensions.mcpServers === 'object' && !Array.isArray(rawExtensions.mcpServers)
    ? deerflowServersWithoutOpenViking(rawExtensions.mcpServers)
    : {};
  const mcpServers = { ...sourceServers };
  if (personalAgentMcp) {
    mcpServers.personal_agent = {
      enabled: true,
      type: 'stdio',
      command: personalAgentMcp.command,
      args: personalAgentMcp.args,
      tool_name_prefix: false,
      description: 'OpenViking SuperAgent Core tools',
    };
  }
  const middlewares = Array.isArray(rawExtensions.middlewares)
    ? rawExtensions.middlewares.filter((item) => !isOpenViking(JSON.stringify(item)))
    : [];
  const isolatedExtensions = {
    ...rawExtensions,
    mcpServers,
    middlewares,
  };
  const isolatedExtensionsPath = path.join(target, 'extensions_config.json');
  writeJson(isolatedExtensionsPath, isolatedExtensions);

  return {
    dir: target,
    configPath: isolatedConfigPath,
    extensionsPath: isolatedExtensionsPath,
  };
}

export function deerflowWorkspaceOpenVikingPieces(workspace) {
  if (!workspace) return [];
  const pieces = [];
  for (const level of workspaceLevels(path.resolve(workspace))) {
    for (const file of [
      path.join(level, 'config.yaml'),
      path.join(level, 'extensions_config.json'),
      path.join(level, 'SOUL.md'),
    ]) {
      if (isOpenViking(read(file))) pieces.push(file);
    }
  }
  return pieces;
}

function safeList(folder) {
  try { return fs.readdirSync(folder); } catch { return []; }
}

// OpenCode, Copilot and Droid configs may be JSONC: comments and trailing commas.
function readJsonc(file) {
  const text = read(file);
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ?? '')
      .replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return null;
  }
}
