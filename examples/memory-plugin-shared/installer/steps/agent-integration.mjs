import fs from "node:fs";

import { HARNESSES, HOST_SKILLS } from "../catalog.mjs";
import { WriteBeforeConfirmError } from "../context.mjs";
import { StepFailure } from "../errors.mjs";
import { manageSkill } from "../../lib/install/owned-skill.mjs";
import { copyTree, retryTransient } from "../platform.mjs";

// Integration directories whose presence keeps the shared runtime (trae-cli: a legacy one).
const INTEGRATION_DIRS = [...HARNESSES.map((spec) => spec.integrationDir).filter(Boolean), "trae-cli"];
// The plugin root is also the Claude Code and Codex plugin; their packaging is theirs alone.
const NOT_FOR_HOSTS = [".claude-plugin", ".codex-plugin", ".mcp.json", "hooks", "commands", "mods", "scripts/statusline.mjs"];
const SKIPPED_NAMES = new Set(["node_modules", ".git"]);

function requireConfirmed(ctx, what) {
  if (!ctx.confirmed) throw new WriteBeforeConfirmError("write", what);
}

function copyFilter(platform) {
  return (src) => !SKIPPED_NAMES.has(platform.path.basename(src));
}

/**
 * Remove a staged copy after a failed swap. Best effort: an antivirus scanner may still hold a file just copied, and
 * that must not replace the error the caller reports (a BusyDirectoryError is Not done, anything else is fatal).
 */
export function removeLeftover(ctx, target) {
  try { ctx.remove(target); } catch {}
}

/** Copies through a staged directory, keeping the integration.json an earlier install recorded. */
export function copyAgentIntegration(ctx, host, destName, dest = null, source = ctx.bundle?.dir?.("agent-hook-plugin")) {
  const { platform, t } = ctx;
  requireConfirmed(ctx, destName);
  if (!source) {
    ctx.error(`${t("Agent integration sources not found:", "未找到 Agent 接入源码：")} agent-hook-plugin`);
    throw new StepFailure(`${host} integration`, "agent-hook-plugin");
  }
  const target = dest || ctx.paths.integration(destName);
  const tmp = `${target}.tmp`;
  ctx.remove(tmp);
  ctx.mkdir(platform.path.dirname(tmp));
  // Windows needs a privilege for symbolic links, so links are copied as files there.
  copyTree(platform, source, tmp, { filter: copyFilter(platform), verbatimSymlinks: true });
  // An installation is for one client: other hosts' directories and the test fixtures stay behind.
  const hostsDir = platform.path.join(tmp, "hosts");
  for (const name of safeReaddir(hostsDir)) {
    if (name !== host && isDir(platform.path.join(hostsDir, name))) ctx.remove(platform.path.join(hostsDir, name));
  }
  ctx.remove(platform.path.join(hostsDir, host, "fixtures"));
  for (const entry of NOT_FOR_HOSTS) ctx.remove(platform.path.join(tmp, ...entry.split("/")));
  const record = platform.path.join(target, "integration.json");
  if (fs.existsSync(record)) fs.copyFileSync(record, platform.path.join(tmp, "integration.json"));
  try {
    ctx.swapDir(tmp, target);
  } catch (error) {
    // The old tree stays (a running agent holds it on Windows); the staged copy goes.
    removeLeftover(ctx, tmp);
    throw error;
  }
  return target;
}

/**
 * Hosts that run hooks from OpenViking home also get lib/install (only install/ is replaced: hosts from
 * older installers import modules beside it). With `bundleRoot` (Kimi Code) the helpers are not copied.
 */
export function assembleAgentIntegration(ctx, { host, destName = host, bundleRoot = null }) {
  const { platform, t } = ctx;
  const dest = bundleRoot ? platform.path.join(bundleRoot, "agent-integrations", destName) : null;
  const root = copyAgentIntegration(ctx, host, destName, dest);
  if (!bundleRoot) {
    const shared = ctx.bundle?.dir("memory-plugin-shared");
    if (!shared) {
      ctx.error(t("Shared agent runtime not found.", "未找到共享 Agent 运行时。"));
      throw new StepFailure(`${host} integration`, "memory-plugin-shared");
    }
    const installDest = platform.path.join(ctx.paths.sharedRuntime, "lib", "install");
    const tmp = `${installDest}.tmp`;
    ctx.remove(tmp);
    ctx.mkdir(platform.path.dirname(installDest));
    ctx.copyDir(platform.path.join(shared, "lib", "install"), tmp);
    try {
      ctx.swapDir(tmp, installDest);
    } catch (error) {
      removeLeftover(ctx, tmp);
      throw error;
    }
  }
  return root;
}

/** Installers before ownership tracking left an integration without records; those skill copies are ours. Read before reassembling. */
export function skillsPredateOwnership(ctx, client) {
  return isDir(ctx.paths.integration(client)) && !isDir(ctx.platform.path.join(ctx.platform.ovHome, `${client}-skill-ownership`));
}

function ownershipRecord(ctx, client, skill) {
  return ctx.platform.path.join(ctx.platform.ovHome, `${client}-skill-ownership`, `${skill}.json`);
}

/** fs.renameSync with the short win32 retry the context's own writes have. */
function skillRename(ctx) {
  return (from, to) => retryTransient(ctx.platform, () => fs.renameSync(from, to));
}

function skillCopy(ctx) {
  return (from, to, options) => copyTree(ctx.platform, from, to, options);
}

export function installHostSkills(ctx, client, sourceDir, skillsDir, { adopt = false } = {}) {
  requireConfirmed(ctx, skillsDir);
  ctx.mkdir(skillsDir);
  for (const skill of HOST_SKILLS) {
    manageSkill("install", ctx.platform.path.join(sourceDir, skill), ctx.platform.path.join(skillsDir, skill),
      ownershipRecord(ctx, client, skill), adopt ? "1" : "0", { rename: skillRename(ctx), copy: skillCopy(ctx) });
  }
}

export function uninstallHostSkills(ctx, client, skillsDir) {
  requireConfirmed(ctx, skillsDir);
  for (const skill of HOST_SKILLS) {
    manageSkill("uninstall", "", ctx.platform.path.join(skillsDir, skill), ownershipRecord(ctx, client, skill));
  }
}

function anyIntegrationLeft(ctx) {
  return INTEGRATION_DIRS.some((name) => isDir(ctx.paths.integration(name)));
}

export function removeSharedRuntimeIfUnused(ctx) {
  if (!anyIntegrationLeft(ctx)) ctx.remove(ctx.paths.sharedRuntime);
}

/** A checkout's plugins need their generated shared modules before a copy; release bundles already contain them. */
export async function syncSharedRuntime(ctx) {
  const shared = ctx.bundle?.dir("memory-plugin-shared");
  if (!shared) return;
  const { path } = ctx.platform;
  const real = fs.realpathSync(shared);
  const root = path.resolve(real, "..", "..");
  const sync = path.join(real, "sync.mjs");
  if (!fs.existsSync(sync) || !isDir(path.join(root, "examples", "memory-plugin-shared"))) return;
  const result = await ctx.runNode(sync, []);
  if (result.status !== 0) throw new StepFailure("sync.mjs", result.stderr.trim());
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function isDir(file) {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}
