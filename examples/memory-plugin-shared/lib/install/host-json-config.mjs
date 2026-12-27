/**
 * The hooks/mcp merge behind every config-driven host.
 *
 * cursor, trae, trae-cn and zcode keep their hooks and MCP servers in JSON the
 * user edits too, so installing, uninstalling and folding the two files into
 * zcode's single config are the same three problems each time: read a file
 * without clobbering what could not be parsed, decide which entries are this
 * installer's, and write back atomically. Three copies of that had already
 * drifted — the uninstall side learned to reclaim the URI-guard entries and the
 * install side never did, so a rename left a stale guard hook behind.
 *
 * What an entry says, per target OS, is decided in registrations.mjs; this
 * file reads, merges and writes.
 *
 * Installer-only: nothing under lib/ imports it, so it stays out of the runtime
 * closure sync.mjs vendors into the plugins.
 */

import fs from "node:fs";
import path from "node:path";

import { writeFileAtomicSync } from "../../../agent-hook-plugin/lib/atomic-write.mjs";

import {
  mergeJsonHooks,
  mergeJsonMcp,
  mergeZcode,
  ownsHook,
  renderJsonHooks,
  renderJsonMcpServer,
} from "./registrations.mjs";

// The renderer entry and the ownership test live with the rendering; callers
// have always imported them from here.
export { ownsHook, renderHost, renderRegistrations } from "./registrations.mjs";

/**
 * The file's top-level object, `{}` when it is absent or empty.
 *
 * Anything else — unreadable, malformed, not an object — throws, because the
 * only thing every caller does next is write the file back.
 */
export function readJson(file) {
  let raw;
  try {
    // Windows PowerShell 5.1 editors save JSON with a BOM, which JSON.parse refuses.
    raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/u, "");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`Cannot safely update ${file}: ${error.message}`);
  }
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot safely update ${file}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot safely update ${file}: top-level value must be an object`);
  }
  return parsed;
}

function atomicWrite(file, value, { backup = true, os }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = JSON.stringify(value, null, 2) + "\n";
  let previous = "";
  try { previous = fs.readFileSync(file, "utf8"); } catch {}
  if (previous === next) return;
  if (previous && backup) fs.writeFileSync(`${file}.bak`, previous, { mode: 0o600 });
  // On win32 the rename is retried while the agent or an editor holds the file.
  writeFileAtomicSync(file, next, { mode: 0o600, platform: os, fs });
}

/**
 * Render the host's hook and MCP templates into the user's own config files.
 *
 * `os` picks the registration form (registrations.mjs). `home` lets the win32 PowerShell form name
 * the runtime through $env:USERPROFILE. `templateRoot` is where the templates
 * are read from when it is not the installed `root` itself.
 */
export function writeHostJsonConfigs({ kind, hooksPath, mcpPath, root, clientId, nodeBin, sourceMode,
  os, home, templateRoot = root }) {
  // One plugin serves every config-driven host; `kind` names the host directory
  // this client's configuration templates live in.
  const hostDir = path.join(templateRoot, "hosts", kind);
  const packageManifest = readJson(path.join(hostDir, "openviking.integration.json"));
  if (packageManifest.id !== "openviking-memory" || !Array.isArray(packageManifest.clients)
    || !packageManifest.clients.includes(clientId)) {
    throw new Error(`Invalid OpenViking integration manifest for ${clientId}`);
  }
  const version = packageManifest.version;

  const hooks = renderJsonHooks({ kind, clientId, root, nodeBin, version, os, home,
    template: readJson(path.join(hostDir, "hooks.json")) });
  const server = renderJsonMcpServer({ clientId, root, nodeBin, version, os,
    templateServer: readJson(path.join(hostDir, ".mcp.json")).mcpServers?.openviking });
  // Both files are read before either is written, so one that does not parse leaves the other as it was.
  const hooksConfig = mergeJsonHooks(readJson(hooksPath), hooks, { kind });
  const mcpConfig = mergeJsonMcp(readJson(mcpPath), server);
  atomicWrite(hooksPath, hooksConfig, { os });
  atomicWrite(mcpPath, mcpConfig, { os });

  // The record of this machine's install stays in native paths: only what a
  // host reads is written with forward slashes.
  const installedManifestPath = path.join(root, "integration.json");
  const previousManifest = readJson(installedManifestPath);
  const now = new Date().toISOString();
  const unchangedInstall = previousManifest.version === packageManifest.version
    && previousManifest.source === sourceMode
    && previousManifest.hooksConfig === hooksPath
    && previousManifest.mcpConfig === mcpPath;
  atomicWrite(installedManifestPath, {
    schemaVersion: 1,
    id: packageManifest.id,
    version: packageManifest.version,
    client: clientId,
    installMode: "managed-native",
    source: sourceMode,
    capabilities: packageManifest.capabilities,
    hooksConfig: hooksPath,
    mcpConfig: mcpPath,
    installedAt: previousManifest.installedAt || now,
    updatedAt: unchangedInstall ? previousManifest.updatedAt || previousManifest.installedAt || now : now,
  }, { os });
}

/**
 * Drop this installer's hook entries and MCP server from the user's config files.
 *
 * The one caller with nothing to protect: a backup taken here would hold the
 * entries the uninstall just removed, so these writes take none and the copy an
 * install left behind goes too. `mcpPath` may be empty for a host that keeps no
 * MCP file of its own.
 */
export function removeHostJsonConfigs({ hooksPath, mcpPath, os }) {
  const hooks = fs.existsSync(hooksPath) ? readJson(hooksPath) : null;
  const mcp = mcpPath && fs.existsSync(mcpPath) ? readJson(mcpPath) : null;
  if (hooks?.hooks && typeof hooks.hooks === "object") {
    for (const event of Object.keys(hooks.hooks)) {
      if (!Array.isArray(hooks.hooks[event])) continue;
      hooks.hooks[event] = hooks.hooks[event].filter((item) => !ownsHook(item));
      if (hooks.hooks[event].length === 0) delete hooks.hooks[event];
    }
    atomicWrite(hooksPath, hooks, { backup: false, os });
  }
  if (mcp?.mcpServers?.openviking) {
    const text = JSON.stringify(mcp.mcpServers.openviking);
    if (text.includes("agent-integrations") && text.includes("mcp-proxy.mjs")) {
      delete mcp.mcpServers.openviking;
      atomicWrite(mcpPath, mcp, { backup: false, os });
    }
  }
  for (const file of [hooksPath, mcpPath]) {
    if (file) fs.rmSync(`${file}.bak`, { force: true });
  }
}

/**
 * Fold the rendered hooks.json and mcp.json into zcode's single config.json.
 *
 * ZCode reads hooks from `config.json` → `hooks.events` and MCP servers from
 * `mcp.servers`, so the files `writeHostJsonConfigs` produced are an
 * intermediate step for this host rather than the thing it loads.
 */
export function mergeZcodeConfig({ configPath, hooksPath, mcpPath, os }) {
  const hooks = fs.existsSync(hooksPath) ? readJson(hooksPath) : null;
  const mcp = fs.existsSync(mcpPath) && fs.statSync(mcpPath).size > 0 ? readJson(mcpPath) : null;
  const { config, skipped } = mergeZcode(readJson(configPath), hooks, mcp);
  for (const name of skipped) {
    process.stderr.write(`Skipping ${name} MCP server: already exists and is not managed by OpenViking\n`);
  }
  atomicWrite(configPath, config, { os });
}
