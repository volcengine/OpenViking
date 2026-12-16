// OpenCode loads the plugin in-process from ~/.config/opencode/plugins; the registration is a file drop plus the
// `mcp.openviking` fallback entry. Also holds the helpers the in-process and CLI host steps share.

import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { updateOpencodeConfig } from "../../lib/install/jsonc-edit.mjs";
import { BusyDirectoryError, WriteBeforeConfirmError, busyOr } from "../context.mjs";
import { retryTransient } from "../platform.mjs";
import { nodeCommand } from "../self-copy.mjs";
import { assembleAgentIntegration, syncSharedRuntime } from "../steps/agent-integration.mjs";
import { planRemoval } from "../steps/uninstall.mjs";

export { BusyDirectoryError };

export const sharedSteps = Object.freeze({ assembleAgentIntegration, syncSharedRuntime });

export function installLibFile(name) {
  return fileURLToPath(new URL(`../../lib/install/${name}`, import.meta.url));
}

function assertConfirmed(ctx, action, target) {
  if (!ctx.confirmed) throw new WriteBeforeConfirmError(action, target);
}

/** Undo ctx.swapDir(..., {keepAside: true}): the new tree goes, the old one comes back. */
export function restoreAside(ctx, aside, dest, { fsImpl = fs } = {}) {
  assertConfirmed(ctx, "restore", dest);
  fsImpl.rmSync(dest, { recursive: true, force: true });
  if (aside && fsImpl.existsSync(aside)) fsImpl.renameSync(aside, dest);
}

/** Remove a directory by renaming it to `aside` first (see ctx.swapDir); BusyDirectoryError on a held win32 directory. */
export function removeDir(ctx, dir, { aside, fsImpl = fs } = {}) {
  assertConfirmed(ctx, "remove", dir);
  const { platform } = ctx;
  fsImpl.rmSync(aside, { recursive: true, force: true });
  try {
    retryTransient(platform, () => fsImpl.renameSync(dir, aside));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw busyOr(platform, error, dir);
  }
  try { fsImpl.rmSync(aside, { recursive: true, force: true }); } catch {}
  return true;
}

/** Whether a child process failed because Windows held a file (kimicode-plugin.mjs reports the fs error code). */
export function isBusyOutput(platform, text) {
  return platform.isWindows && /\b(EBUSY|EPERM|EACCES)\b/u.test(String(text || ""));
}

export function quitAndRerun(ctx, label, dir, { uninstall = false } = {}) {
  const where = ctx.platform.shortPath(dir);
  return uninstall
    ? ctx.t(`${label} is using ${where}. Quit ${label} and run the uninstall again.`,
      `${label} 正在使用 ${where}。请退出 ${label} 后重新运行卸载。`)
    : ctx.t(`${label} is using ${where}. Quit ${label} and run the installer again.`,
      `${label} 正在使用 ${where}。请退出 ${label} 后重新运行本安装脚本。`);
}

export function rerunText(ctx) {
  return ctx.t("re-run this installer", "重新运行本安装脚本");
}

export async function nodeCheck(ctx, file) {
  const result = await ctx.runCli(ctx.platform.execPath, ["--check", file], { readOnly: true });
  return result.status === 0;
}

/** Import a module with the installer's Node: unlike --check it resolves the whole dependency graph. */
async function importCheck(ctx, file, { cwd } = {}) {
  const code = 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[2]));';
  const result = await ctx.runCli(ctx.platform.execPath, ["--input-type=module", "-e", code, "check-runtime", file], { cwd, readOnly: true });
  return result.status === 0;
}

export function bundleDir(ctx, root, name) {
  const dir = ctx.platform.path.join(root, name);
  return ctx.exists(dir) ? dir : null;
}

export function withoutDependencies(platform) {
  return (src) => !["node_modules", ".git"].includes(platform.path.basename(src));
}

export function validationResult(problems, agentFatal) {
  return { level: agentFatal ? "fail" : problems.length ? "warn" : "ok", agentFatal, problems };
}

/** opencode.jsonc when it already lists plugins, else opencode.json, else opencode.jsonc, else a new opencode.json. */
export function opencodeConfigFile(ctx, paths) {
  const jsonc = ctx.readText(paths.configJsonc);
  if (jsonc !== null && jsonc.includes('"plugin"')) return paths.configJsonc;
  if (ctx.exists(paths.configJson)) return paths.configJson;
  if (jsonc !== null) return paths.configJsonc;
  return paths.configJson;
}

const JSONC_TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[{}[\]:,]|[^\s{}[\]:,"'/]+/gu;

/** The tokens around member `keys` ([parent, child...]) of a JSONC object: [before its key, key, last of its value, after it]. */
function findMember(raw, keys) {
  const tokens = [...raw.matchAll(JSONC_TOKEN)].filter(([text]) => !/^\/[/*]/u.test(text))
    .map(({ 0: text, index }) => ({ text, start: index, end: index + text.length }));
  let open = 0;
  let last = tokens.length;
  let key;
  for (const name of keys) {
    if (tokens[open]?.text !== "{") return null;
    key = -1;
    let depth = 0;
    let i = open;
    for (; i < last; i += 1) {
      const { text } = tokens[i];
      if (text === "}" || text === "]") depth -= 1;
      if (key >= 0 && (depth === 0 || (depth === 1 && text === ","))) break;
      if (text === "{" || text === "[") depth += 1;
      if (key < 0 && depth === 1 && tokens[i + 1]?.text === ":" && text.slice(1, -1) === name) key = i;
    }
    if (key < 0 || i >= tokens.length) return null;
    open = key + 2;
    last = i;
  }
  return [tokens[key - 1], tokens[key], tokens[last - 1], tokens[last]];
}

/** With the whole line when nothing else is on it. */
function cut(raw, start, end) {
  const indent = /(?:^|\n)([ \t]*)$/u.exec(raw.slice(0, start));
  const rest = /^[ \t]*\r?\n/u.exec(raw.slice(end));
  return indent && rest ? raw.slice(0, start - indent[1].length) + raw.slice(end + rest[0].length) : raw.slice(0, start) + raw.slice(end);
}

function cutMember(raw, [before, key, last, after]) {
  const comma = [after, before].find((token) => token.text === ",");
  return [{ start: key.start, end: last.end }, ...(comma ? [comma] : [])]
    .sort((a, b) => b.start - a.start)
    .reduce((text, { start, end }) => cut(text, start, end), raw);
}

/** The inverse of opencodeConfigEdit: without mcp.openviking when it runs our proxy, and without an `mcp` that leaves empty. */
export function removeOpencodeMcp(raw) {
  const server = findMember(raw, ["mcp", "openviking"]);
  if (!server || !raw.slice(server[1].start, server[2].end).includes("/openviking/servers/mcp-proxy.mjs")) return raw;
  const next = cutMember(raw, server);
  const mcp = findMember(next, ["mcp"]);
  return /^.mcp.\s*:\s*\{\s*\}$/u.test(next.slice(mcp[1].start, mcp[2].end)) ? cutMember(next, mcp) : next;
}

/** Both files: an install writes to whichever fits at the time. */
function configsWithOurServer(ctx, sel) {
  return [sel.paths.configJson, sel.paths.configJsonc].filter((file) => {
    const raw = ctx.readText(file);
    return raw !== null && removeOpencodeMcp(raw) !== raw;
  });
}

export function createOpencodeHost(deps = sharedSteps) {
  return {
    ids: ["opencode"],

    plan(ctx, sel) {
      if (!ctx.hasCli("opencode")) return;
      const paths = [sel.paths.plugin];
      if (ctx.exists(sel.paths.wrapper)) paths.push(sel.paths.wrapper);
      paths.push(opencodeConfigFile(ctx, sel.paths));
      ctx.plan({ harness: sel.id, label: sel.label, paths });
    },

    async install(ctx, sel) {
      const { platform } = ctx;
      const p = platform.path;
      if (!ctx.hasCli("opencode")) {
        ctx.notDone(ctx.t("opencode CLI not found; skipping OpenCode install.", "未找到 opencode 命令，跳过 OpenCode 安装。"));
        return { status: "skipped" };
      }
      const root = await ctx.bundle.ensure();
      const pluginDir = bundleDir(ctx, root, "opencode-plugin");
      if (!pluginDir) {
        ctx.warn(ctx.t("OpenCode plugin sources not found; skipping.", "未找到 OpenCode 插件源码，跳过。"));
        return { status: "skipped" };
      }
      if (await deps.syncSharedRuntime(ctx) === false) return { status: "failed", fatal: true };
      const proxySource = p.join(pluginDir, "servers", "mcp-proxy.mjs");
      if (!await importCheck(ctx, proxySource)) {
        ctx.error(`OpenCode: ${proxySource} failed to load`);
        return { status: "failed", fatal: true };
      }

      const dest = sel.paths.plugin;
      const configDir = sel.paths.configDir;
      // OpenCode 2 loads the package directory itself; a wrapper beside it would load the plugin twice.
      // Move the legacy wrapper aside first and delete it only after the directory is in place.
      let wrapperAside = null;
      if (ctx.exists(sel.paths.wrapper)) {
        const aside = p.join(configDir, `.openviking-wrapper.${process.pid}.previous`);
        try {
          ctx.remove(aside);
          ctx.rename(sel.paths.wrapper, aside);
          wrapperAside = aside;
        } catch (error) {
          if (!platform.isTransientFsError(error)) throw error;
          ctx.notDone(quitAndRerun(ctx, "OpenCode", sel.paths.wrapper));
          return { status: "failed" };
        }
      }
      const restoreWrapper = () => {
        if (!wrapperAside) return;
        try {
          ctx.rename(wrapperAside, sel.paths.wrapper);
          wrapperAside = null;
        } catch {
          ctx.warn(`OpenCode: ${ctx.t("failed to restore the legacy wrapper; backup kept at:", "恢复旧 wrapper 失败，备份仍位于：")} ${wrapperAside}`);
        }
      };

      try {
        ctx.mkdir(p.dirname(dest));
        if (ctx.state.sourceMode === "dev") {
          linkPluginDir(ctx, pluginDir, dest, { aside: p.join(configDir, `.openviking-plugin.${process.pid}.previous`) });
        } else {
          // Staged beside plugins/, not in it: OpenCode loads every directory
          // under plugins/, so an interrupted run must not leave a second copy there.
          const staged = p.join(configDir, `.openviking-plugin.${process.pid}.tmp`);
          ctx.remove(staged);
          ctx.copyDir(pluginDir, staged, { filter: withoutDependencies(platform) });
          try {
            ctx.swapDir(staged, dest, { aside: p.join(configDir, `.openviking-plugin.${process.pid}.previous`) });
          } catch (error) {
            ctx.remove(staged);
            throw error;
          }
        }
      } catch (error) {
        restoreWrapper();
        if (!(error instanceof BusyDirectoryError)) throw error;
        ctx.notDone(quitAndRerun(ctx, "OpenCode", dest));
        return { status: "failed" };
      }
      if (wrapperAside) {
        try {
          ctx.remove(wrapperAside);
        } catch {
          ctx.warn(`OpenCode: ${ctx.t("could not remove the old wrapper backup:", "未能删除旧 wrapper 备份：")} ${wrapperAside}`);
        }
      }

      writeOpencodeConfig(ctx, opencodeConfigFile(ctx, sel.paths), p.join(dest, "servers", "mcp-proxy.mjs"));
      ctx.info(`${ctx.t("OpenCode file plugin installed:", "OpenCode 文件插件已安装：")} ${dest}`);
      return { status: "done" };
    },

    async installed(ctx, sel) {
      return ctx.exists(sel.paths.plugin) || ctx.exists(sel.paths.wrapper) || configsWithOurServer(ctx, sel).length > 0;
    },

    planUninstall(ctx, sel) {
      planRemoval(ctx, sel, { edited: configsWithOurServer(ctx, sel), deleted: [sel.paths.plugin, sel.paths.wrapper] });
    },

    async uninstall(ctx, sel) {
      const { plugin, wrapper, configDir } = sel.paths;
      try {
        removeDir(ctx, plugin, { aside: ctx.platform.path.join(configDir, `.openviking-plugin.${process.pid}.removed`) });
      } catch (error) {
        if (!(error instanceof BusyDirectoryError)) throw error;
        return { status: "failed", manual: quitAndRerun(ctx, "OpenCode", plugin, { uninstall: true }) };
      }
      ctx.remove(wrapper);
      for (const file of configsWithOurServer(ctx, sel)) ctx.editText(file, removeOpencodeMcp);
      ctx.info(ctx.t("Removed the OpenCode OpenViking plugin and its MCP entry.", "已移除 OpenCode OpenViking 插件及其 MCP 配置。"));
      return { status: "done" };
    },

    async validate(ctx, sel) {
      const p = ctx.platform.path;
      const problems = [];
      const fail = (message) => { ctx.warn(message); problems.push(message); };
      const wrapper = sel.paths.wrapper;
      const index = p.join(sel.paths.plugin, "index.mjs");
      const proxy = p.join(sel.paths.plugin, "servers", "mcp-proxy.mjs");
      const hasWrapper = ctx.exists(wrapper);
      const hasIndex = ctx.exists(index);
      if (hasIndex && !hasWrapper) {
        ctx.info(`opencode: openviking-memory ${ctx.t("appears installed", "看起来已安装")}`);
      } else if (hasIndex) {
        fail(
          `opencode: ${ctx.t("both the wrapper and the plugin directory are installed; remove", "wrapper 与插件目录同时存在，会重复加载；请删除")} ${wrapper}`
        );
      } else if (hasWrapper) {
        fail(
          `opencode: ${ctx.t("a wrapper without the plugin entry file is stale; remove", "wrapper 没有对应的插件入口文件，已失效；请删除")} ${wrapper}`
        );
      } else {
        fail(`opencode: openviking-memory ${ctx.t("not found in config/plugin dir", "未在配置或插件目录中找到")}`);
      }
      for (const [file, exists] of [[wrapper, hasWrapper], [index, hasIndex]]) {
        if (exists && !await nodeCheck(ctx, file)) problems.push(`opencode: node --check ${file}`);
      }
      if (ctx.exists(proxy)) {
        if (!await nodeCheck(ctx, proxy)) problems.push(`opencode: node --check ${proxy}`);
      } else {
        fail(`opencode: ${ctx.t("OpenViking MCP proxy not found", "未找到 OpenViking MCP proxy")}`);
      }
      // Either file may hold either key.
      const texts = [sel.paths.configJson, sel.paths.configJsonc].map((file) => ctx.readText(file) || "");
      const loadable = hasIndex && !hasWrapper;
      if (texts.some((text) => text.includes('"openviking"')) && texts.some((text) => text.includes('"mcp"'))) {
        if (loadable) ctx.info(`opencode: ${ctx.t("MCP server registered", "MCP server 已注册")}`);
        else if (hasIndex && hasWrapper) {
          ctx.warn(`opencode: ${ctx.t("MCP server entry present; duplicate plugin entries prevent it from registering", "配置中存在 MCP server 条目，但重复的插件入口会导致其无法注册")}`);
        } else ctx.warn(`opencode: ${ctx.t("MCP server entry present; it is registered only once the plugin loads", "配置中存在 MCP server 条目，但只有插件加载后才会注册")}`);
      } else {
        fail(`opencode: ${ctx.t("MCP server not found in config", "配置中未找到 MCP server")}`);
      }
      return validationResult(problems, false);
    },

    nextSteps(ctx, sel) {
      if (!ctx.hasCli("opencode")) return null;
      return {
        harness: sel.id,
        title: "OpenCode",
        next: ctx.t("restart OpenCode", "重启 OpenCode"),
        updates: rerunText(ctx),
        verify: nodeCommand(ctx.platform, ctx.platform.path.join(sel.paths.plugin, "scripts", "ov-memory-doctor.mjs")),
      };
    },
  };
}

/** What was there is renamed aside first, so a held directory is reported busy with nothing deleted. */
export function linkPluginDir(ctx, target, dest, { aside, fsImpl = fs } = {}) {
  removeDir(ctx, dest, { aside, fsImpl });
  assertConfirmed(ctx, "link", dest);
  fsImpl.symlinkSync(target, dest, pluginLinkType(ctx.platform));
}

/** A junction on Windows: unlike a directory symlink it needs no admin rights or Developer Mode. */
export function pluginLinkType(platform) {
  return platform.isWindows ? "junction" : "dir";
}

/**
 * Drops an npm plugin spec an older install added and registers the MCP fallback. OpenCode spawns the proxy
 * with an argv array, so on win32 the forward-slash path needs no quoting.
 */
export function opencodeConfigEdit(platform, mcpProxy) {
  return (raw) => updateOpencodeConfig(raw || "", { pluginSpec: "", mcpProxy: platform.configPath(mcpProxy) });
}

/** Backs the file up as `.bak.<YYYYmmdd-HHMMSS>` (even one it just created), then edits it. */
function writeOpencodeConfig(ctx, file, mcpProxy) {
  if (!ctx.exists(file)) ctx.writeText(file, "{\n}\n");
  ctx.backup(file, { style: "stamp" });
  ctx.editText(file, opencodeConfigEdit(ctx.platform, mcpProxy));
}

export default createOpencodeHost();
