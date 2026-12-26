/**
 * Windows: the CLI may be the Codex app's bundled codex.exe; without git.exe the bundle directory is registered
 * directly; Codex canonicalizes a local source to `\\?\C:\...`, so sources compare as Windows paths; hooks the
 * OpenViking Helper wrote into ~/.codex/hooks.json are removed once the plugin is enabled, so recall does not run twice.
 */

import { removeHostJsonConfigs } from "../../lib/install/host-json-config.mjs";
import { LEGACY_MARKETPLACE_NAME, PLUGIN_NAME } from "../catalog.mjs";
import { removeSharedRuntimeIfUnused } from "../steps/agent-integration.mjs";
import { planRemoval } from "../steps/uninstall.mjs";
import { binBasename, bundleDisplay, marketplaceName, pluginId, sameSource, uninstallResult } from "./claude.mjs";

const TRAE_BINS = new Set(["trae-cli", "traecli", "traex"]);
const TRAE_MCP_TABLE = 'mcp_servers."openviking-memory"';

function isNativeCodexBin(platform, bin) {
  return binBasename(platform, bin) === "codex";
}

function isTraeBin(platform, bin) {
  return TRAE_BINS.has(binBasename(platform, bin));
}

export function codexBinLabel(ctx, bin) {
  const name = binBasename(ctx.platform, bin);
  if (TRAE_BINS.has(name)) return "TraeCode CLI 2.0";
  if (name === "codex") return "Codex";
  return `${bin} ${ctx.t("(Codex-format)", "（Codex 格式）")}`;
}

/** The registered source of marketplace `name` in `codex plugin marketplace list --json`. */
export function codexMarketplaceSource(raw, name) {
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (parsed.marketplaces || []);
    const entry = list.find((x) => x.name === name);
    if (entry && entry.marketplaceSource) return String(entry.marketplaceSource.source || "");
    return entry ? String(entry.path || entry.repo || entry.url || entry.source || "") : "";
  } catch {
    return "";
  }
}

const isTableHeader = (line, table) => line.replace(/\s+#.*$/u, "").trim() === `[${table}]`;

function ensureSectionLine(src, section, key, value) {
  const lines = src.split(/\n/u);
  const start = lines.findIndex((line) => isTableHeader(line, section));
  if (start === -1) {
    const prefix = src.trimEnd();
    return `${prefix}${prefix ? "\n\n" : ""}[${section}]\n${key} = ${value}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) if (/^\s*\[/u.test(lines[i])) { end = i; break; }
  for (let i = start + 1; i < end; i += 1) {
    if (new RegExp(`^\\s*${key}\\s*=`, "u").test(lines[i])) {
      lines[i] = `${key} = ${value}`;
      return lines.join("\n").replace(/\n*$/u, "\n");
    }
  }
  lines.splice(end, 0, `${key} = ${value}`);
  return lines.join("\n").replace(/\n*$/u, "\n");
}

export function ensureCodexConfigText(text, id) {
  return ensureSectionLine(ensureSectionLine(text, `plugins."${id}"`, "enabled", "true"), "features", "plugin_hooks", "true");
}

// The OpenViking Helper's Windows install put hooks running its repo copy of the codex plugin scripts into
// ~/.codex/hooks.json; beside the plugin's hooks they fire twice.
const HELPER_HOOK = /codex-memory-plugin[\\/]+scripts[\\/]/u;

/** Returns `{ value, removed }`; empty groups and events go too; `value` is the input object when nothing matched. */
export function withoutHelperHooks(value) {
  const events = value && typeof value === "object" && value.hooks && typeof value.hooks === "object" ? value.hooks : null;
  if (!events) return { value, removed: 0 };
  let removed = 0;
  const isHelper = (hook) => typeof hook?.command === "string" && HELPER_HOOK.test(hook.command);
  const nextEvents = {};
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) { nextEvents[event] = groups; continue; }
    const kept = [];
    for (const group of groups) {
      if (isHelper(group)) { removed += 1; continue; }
      if (!Array.isArray(group?.hooks)) { kept.push(group); continue; }
      const hooks = group.hooks.filter((hook) => !isHelper(hook));
      removed += group.hooks.length - hooks.length;
      if (hooks.length) kept.push(hooks.length === group.hooks.length ? group : { ...group, hooks });
    }
    if (kept.length) nextEvents[event] = kept;
  }
  return removed ? { value: { ...value, hooks: nextEvents }, removed } : { value, removed: 0 };
}

/** Blank runs collapse to one line; the result is newline-terminated. */
export function stripTomlTable(text, target) {
  const prefix = `${target}.`;
  const lines = String(text).split("\n");
  if (lines.length && lines.at(-1) === "") lines.pop();
  const out = [];
  let skip = false;
  let started = false;
  let blank = false;
  for (const line of lines) {
    // Any header ends the table before it, `[x] # note` and `[[x]]` too.
    if (/^\s*\[/u.test(line)) {
      const name = line.replace(/\s+#.*$/u, "").trim().slice(1, -1);
      skip = name === target || name.startsWith(prefix);
    }
    if (skip) continue;
    if (/^\s*$/u.test(line)) { blank = true; continue; }
    if (started && blank) out.push("");
    out.push(line);
    started = true;
    blank = false;
  }
  return `${out.join("\n")}\n`;
}

const ok = (result) => result.status === 0;

function codexFiles(ctx, sel) {
  const { path } = ctx.platform;
  const home = sel.paths.home || path.join(ctx.platform.home, ".codex");
  const traeHome = sel.paths.traeHome || path.join(ctx.platform.home, ".trae");
  return {
    home,
    config: sel.paths.config || path.join(home, "config.toml"),
    hooks: path.join(home, "hooks.json"),
    traeHome,
    traeCliHooks: path.join(sel.paths.traeCliHome || path.join(traeHome, "cli"), "hooks.json"),
    traeToml: path.join(traeHome, "traecli.toml"),
  };
}

/** Codex clones a git marketplace with git; on win32 only try it when git is there. */
function canUseGitMarketplace(ctx) {
  return ctx.state.sourceMode !== "dev" && (!ctx.platform.isWindows || ctx.hasCli("git"));
}

async function currentSource(ctx, bin) {
  const raw = String((await ctx.runCli(bin, ["plugin", "marketplace", "list", "--json"], { readOnly: true })).stdout || "").replace(/\n+$/u, "");
  return raw ? codexMarketplaceSource(raw, marketplaceName(ctx.platform)) : "";
}

async function hasLegacyMarketplace(ctx, sel) {
  if (isNativeCodexBin(ctx.platform, sel.bin)) return (ctx.readText(codexFiles(ctx, sel).config) ?? "").includes(LEGACY_MARKETPLACE_NAME);
  const listed = await ctx.runCli(sel.bin, ["plugin", "marketplace", "list"], { readOnly: true });
  return `${listed.stdout}${listed.stderr}`.includes(LEGACY_MARKETPLACE_NAME);
}

function legacyMarketplaceLine(ctx, sel) {
  return `${ctx.t("Removes the old marketplace", "移除旧 marketplace")} ${LEGACY_MARKETPLACE_NAME} (${sel.bin} plugin marketplace remove)`;
}

async function removeLegacyMarketplace(ctx, sel) {
  if (!(await hasLegacyMarketplace(ctx, sel))) return;
  ctx.info(`${ctx.t("Removing the OpenViking marketplace an earlier installer registered", "移除旧版安装器注册的 OpenViking marketplace")} (${LEGACY_MARKETPLACE_NAME})`);
  await ctx.runCli(sel.bin, ["plugin", "remove", `${PLUGIN_NAME}@${LEGACY_MARKETPLACE_NAME}`]);
  await ctx.runCli(sel.bin, ["plugin", "uninstall", `${PLUGIN_NAME}@${LEGACY_MARKETPLACE_NAME}`]);
  await ctx.runCli(sel.bin, ["plugin", "marketplace", "remove", LEGACY_MARKETPLACE_NAME]);
  if (isNativeCodexBin(ctx.platform, sel.bin)) {
    const { home } = codexFiles(ctx, sel);
    ctx.remove(ctx.platform.path.join(home, `${LEGACY_MARKETPLACE_NAME}-marketplace`));
    ctx.remove(ctx.platform.path.join(home, "plugins", "cache", LEGACY_MARKETPLACE_NAME));
  }
}

async function unregister(ctx, bin) {
  const id = pluginId(ctx.platform);
  await ctx.runCli(bin, ["plugin", "remove", id]);
  await ctx.runCli(bin, ["plugin", "uninstall", id]);
  await ctx.runCli(bin, ["plugin", "marketplace", "remove", marketplaceName(ctx.platform)]);
}

/**
 * Codex and TraeCode CLI: from their config file, so a CLI that is missing or broken does not read as "not
 * installed". Its tables, not the text: the hook trust records that stay behind also name the plugin.
 */
async function isRegistered(ctx, sel) {
  const names = [marketplaceName(ctx.platform), LEGACY_MARKETPLACE_NAME];
  const native = isNativeCodexBin(ctx.platform, sel.bin);
  if (native || isTraeBin(ctx.platform, sel.bin)) {
    const { config, traeToml } = codexFiles(ctx, sel);
    const tables = names.flatMap((name) => [`marketplaces.${name}`, `plugins."${PLUGIN_NAME}@${name}"`]);
    return (ctx.readText(native ? config : traeToml) ?? "").split("\n").some((line) => tables.some((table) => isTableHeader(line, table)));
  }
  const list = await ctx.runCli(sel.bin, ["plugin", "list"], { readOnly: true });
  // A command that cannot answer may still have it: the uninstall reports it instead of passing it over.
  return !ok(list) || names.some((name) => list.stdout.includes(`${PLUGIN_NAME}@${name}`)) || Boolean(await currentSource(ctx, sel.bin)) || hasLegacyMarketplace(ctx, sel);
}

/** Codex has only `plugin remove`, TraeCode CLI only `plugin uninstall`. */
function uninstallArgs(ctx, sel) {
  return [
    ["plugin", isTraeBin(ctx.platform, sel.bin) ? "uninstall" : "remove", pluginId(ctx.platform)],
    ["plugin", "marketplace", "remove", marketplaceName(ctx.platform)],
  ];
}

/** Add or update the Codex marketplace. `quiet`: the git attempt's errors are not shown. */
async function marketplaceSync(ctx, sel, source, { quiet = false } = {}) {
  const name = marketplaceName(ctx.platform);
  const current = await currentSource(ctx, sel.bin);
  if (sameSource(ctx.platform, current, source)) {
    ctx.info(`${sel.bin} plugin marketplace upgrade (${name})`);
    await ctx.runCli(sel.bin, ["plugin", "marketplace", "upgrade", name]);
    return true;
  }
  if (current) ctx.info(`${ctx.t("Marketplace points elsewhere; re-registering", "marketplace 指向其他来源，重新注册")} (${current})`);
  if (current || !isNativeCodexBin(ctx.platform, sel.bin)) await unregister(ctx, sel.bin);
  ctx.info(`${sel.bin} plugin marketplace add ${source}`);
  const added = await ctx.runCli(sel.bin, ["plugin", "marketplace", "add", source]);
  if (ok(added)) return true;
  // A registration `marketplace list` did not report still holds the name.
  if (!String(added.stderr).includes("different source")) {
    if (!quiet) ctx.stderr(`${String(added.stderr).replace(/\n+$/u, "")}\n`);
    return false;
  }
  await unregister(ctx, sel.bin);
  // This retry's stderr goes through, except for the git attempt.
  const retried = await ctx.runCli(sel.bin, ["plugin", "marketplace", "add", source]);
  if (!quiet && retried.stderr) ctx.stderr(retried.stderr);
  return ok(retried);
}

function hasLegacyTraeCli(ctx, sel) {
  if (!isTraeBin(ctx.platform, sel.bin)) return false;
  const files = codexFiles(ctx, sel);
  return /openviking/iu.test(ctx.readText(files.traeCliHooks) ?? "")
    || ctx.platform.probe.isDirectory(ctx.paths.integration("trae-cli"))
    || (ctx.readText(files.traeToml) ?? "").includes(`[${TRAE_MCP_TABLE}]`);
}

function removeTraeCliConfigs(ctx, sel) {
  const files = codexFiles(ctx, sel);
  removeHostJsonConfigs({ hooksPath: files.traeCliHooks, mcpPath: "", os: ctx.platform.os });
  const toml = ctx.readText(files.traeToml);
  if (toml === null) return;
  ctx.writeText(files.traeToml, stripTomlTable(toml, TRAE_MCP_TABLE), { mode: 0o600, backup: "stamp" });
}

function removeLegacyTraeCli(ctx, sel) {
  if (!isTraeBin(ctx.platform, sel.bin)) return;
  if (hasLegacyTraeCli(ctx, sel)) {
    removeTraeCliConfigs(ctx, sel);
    ctx.remove(ctx.paths.integration("trae-cli"));
    ctx.info(ctx.t(
      "Removed the deprecated TRAE CLI Hooks integration after installing the TraeCode CLI 2.0 plugin.",
      "TraeCode CLI 2.0 插件安装成功后，已移除弃用的 TRAE CLI Hooks 集成。",
    ));
  }
  removeSharedRuntimeIfUnused(ctx);
}

/** Whether ~/.codex/hooks.json holds the Helper's hooks (win32, native codex only); malformed is "no". */
function hasHelperHooks(ctx, sel) {
  if (!ctx.platform.isWindows || !isNativeCodexBin(ctx.platform, sel.bin)) return false;
  try {
    return withoutHelperHooks(ctx.readJson(codexFiles(ctx, sel).hooks)).removed > 0;
  } catch {
    return false;
  }
}

/** Drop the Helper's hooks once the plugin's own hooks are enabled; the old file stays as hooks.json.bak. */
function removeHelperHooks(ctx, sel) {
  if (!hasHelperHooks(ctx, sel)) return;
  const file = codexFiles(ctx, sel).hooks;
  ctx.editJson(file, (value) => withoutHelperHooks(value).value, { backup: "plain" });
  ctx.info(`${ctx.t("Removed the hooks an earlier OpenViking Helper install added to", "已移除旧版 OpenViking Helper 写入的 hooks：")} ${file}`);
}

function cachedProxies(probe, path, dir) {
  const out = [];
  const walk = (current) => {
    for (const name of probe.isDirectory(current) ? probe.readdir(current) : []) {
      const entry = path.join(current, name);
      if (probe.isDirectory(entry)) walk(entry);
      else if (name === "mcp-proxy.mjs" && entry.split(/[\\/]/u).includes("servers")) out.push(entry);
    }
  };
  walk(dir);
  return out.sort();
}

export default {
  ids: ["codex"],

  async plan(ctx, sel) {
    if (!ctx.hasCli(sel.bin)) return;
    const bundle = bundleDisplay(ctx);
    const id = pluginId(ctx.platform);
    const lines = [];
    if (canUseGitMarketplace(ctx)) {
      lines.push(`${sel.bin} plugin marketplace add/upgrade ${ctx.state.codexGitUrl} (${ctx.t("fallback:", "失败时改用")} ${bundle})`);
    } else {
      lines.push(`${sel.bin} plugin marketplace add/upgrade ${bundle}`);
    }
    lines.push(`${sel.bin} plugin add ${id}`);
    if (await hasLegacyMarketplace(ctx, sel)) lines.push(legacyMarketplaceLine(ctx, sel));
    const files = codexFiles(ctx, sel);
    if (isNativeCodexBin(ctx.platform, sel.bin)) lines.push(ctx.platform.shortPath(files.config));
    ctx.plan({ harness: "codex", label: sel.label, commands: lines });
    if (hasLegacyTraeCli(ctx, sel)) {
      ctx.plan({
        harness: "codex",
        label: ctx.t("Removes the deprecated TRAE CLI Hooks integration", "移除弃用的 TRAE CLI Hooks 集成"),
        paths: [files.traeCliHooks, files.traeToml, ctx.paths.integration("trae-cli")],
      });
    }
    if (hasHelperHooks(ctx, sel)) {
      ctx.plan({
        harness: "codex",
        label: ctx.t("Removes the hooks an earlier OpenViking Helper install added", "移除旧版 OpenViking Helper 写入的 hooks"),
        paths: [files.hooks],
      });
    }
  },

  async install(ctx, sel) {
    const { bin } = sel;
    const native = isNativeCodexBin(ctx.platform, bin);
    if (!ctx.hasCli(bin)) {
      ctx.notDone(`${ctx.t("Codex-format CLI not found; skipping:", "未找到 Codex 格式 CLI，跳过：")} ${bin}`);
      return { status: "skipped" };
    }
    await removeLegacyMarketplace(ctx, sel);
    // Codex clones git marketplaces served over dumb HTTP from static hosting,
    // so the release carries a slim marketplace git repo that Codex upgrades.
    const tryGit = canUseGitMarketplace(ctx);
    if (tryGit && await marketplaceSync(ctx, sel, ctx.state.codexGitUrl, { quiet: true })) {
      ctx.state.codexGitBins = [...(ctx.state.codexGitBins || []), bin];
    } else {
      if (tryGit) {
        ctx.warn(ctx.t("Git marketplace unavailable; falling back to the archive directory.", "Git marketplace 不可用，回退到归档目录方式。"));
      } else if (ctx.state.sourceMode !== "dev") {
        ctx.info(ctx.t(
          "Git is not installed, so Codex installs from the downloaded bundle; re-run this installer to update it.",
          "未安装 Git，Codex 将从已下载的插件包安装；重新运行本安装脚本即可更新。",
        ));
      }
      const root = await ctx.bundle.ensure();
      if (!(await marketplaceSync(ctx, sel, root))) {
        ctx.error(`${bin} plugin marketplace add failed`);
        return { status: "failed", fatal: true };
      }
    }
    const id = pluginId(ctx.platform);
    const installed = ok(await ctx.runCli(bin, ["plugin", "add", id])) || ok(await ctx.runCli(bin, ["plugin", "install", id]));
    if (!installed) ctx.warn(`${bin} plugin add/install returned non-zero for ${id}`);
    if (installed) {
      if (ok(await ctx.runCli(bin, ["plugin", "enable", id]))) {
        try {
          removeLegacyTraeCli(ctx, sel);
          removeHelperHooks(ctx, sel);
        } catch (error) {
          ctx.error(error.message);
          return { status: "failed", fatal: true };
        }
      } else if (!native) {
        ctx.warn(ctx.t(
          "Plugin installed but could not be enabled; keeping the deprecated TRAE CLI Hooks integration.",
          "插件已安装但未能启用；保留弃用的 TRAE CLI Hooks 集成。",
        ));
      }
    }
    if (native) {
      const { config } = codexFiles(ctx, sel);
      ctx.editText(config, (text) => ensureCodexConfigText(text ?? "", id), { backup: "stamp" });
      ctx.info(`${ctx.t("Codex plugin enabled in", "Codex 插件已在配置中启用：")} ${config}`);
    } else {
      ctx.info(`${ctx.t("Codex-format plugin installed:", "Codex 格式插件已安装：")} ${bin} -> ${id}`);
    }
    return { status: "done" };
  },

  installed: async (ctx, sel) => hasLegacyTraeCli(ctx, sel) || isRegistered(ctx, sel),

  async planUninstall(ctx, sel) {
    const files = codexFiles(ctx, sel);
    const hooks = hasLegacyTraeCli(ctx, sel);
    const commands = [];
    if (await isRegistered(ctx, sel)) {
      commands.push(...uninstallArgs(ctx, sel).map((args) => `${sel.bin} ${args.join(" ")}`));
      if (await hasLegacyMarketplace(ctx, sel)) commands.push(legacyMarketplaceLine(ctx, sel));
    }
    planRemoval(ctx, sel, {
      edited: hooks ? [files.traeCliHooks, files.traeToml] : [],
      deleted: hooks ? [ctx.paths.integration("trae-cli")] : [],
      commands,
    });
  },

  /** config.toml keeps `[features] plugin_hooks`: it is for every plugin, and the user may have set it. */
  async uninstall(ctx, sel) {
    const registered = await isRegistered(ctx, sel);
    const hooks = hasLegacyTraeCli(ctx, sel);
    if (!registered && !hooks) return { status: "skipped" };
    if (registered && ctx.hasCli(sel.bin)) {
      await removeLegacyMarketplace(ctx, sel);
      await unregister(ctx, sel.bin);
    }
    if (hooks) {
      removeTraeCliConfigs(ctx, sel);
      ctx.remove(ctx.paths.integration("trae-cli"));
      ctx.info(ctx.t("Removed TRAE CLI OpenViking hooks and MCP config.", "已移除 TRAE CLI OpenViking hooks 与 MCP 配置。"));
    }
    if (!registered) return { status: "done" };
    return uninstallResult(ctx, sel, await isRegistered(ctx, sel), await hasLegacyMarketplace(ctx, sel) ? null : uninstallArgs(ctx, sel));
  },

  async validate(ctx, sel) {
    const problems = [];
    if (!ctx.hasCli(sel.bin)) return { level: "ok", agentFatal: false, problems };
    // Without --marketplace, Codex also downloads OpenAI's remote plugin catalog. TraeCode CLI has no such option.
    const only = isNativeCodexBin(ctx.platform, sel.bin) ? ["--marketplace", marketplaceName(ctx.platform)] : [];
    const list = (await ctx.runCli(sel.bin, ["plugin", "list", ...only], { readOnly: true })).stdout || "";
    if (list.includes(PLUGIN_NAME)) {
      ctx.info(`${sel.bin}: ${PLUGIN_NAME} ${ctx.t("visible in plugin list", "已出现在插件列表")}`);
    } else {
      const message = `${sel.bin}: ${PLUGIN_NAME} ${ctx.t("not visible in plugin list", "未出现在插件列表")}`;
      ctx.warn(message);
      problems.push(message);
    }
    if (isNativeCodexBin(ctx.platform, sel.bin)) {
      const { path, probe, execPath } = ctx.platform;
      const cacheDir = path.join(codexFiles(ctx, sel).home, "plugins", "cache", marketplaceName(ctx.platform), PLUGIN_NAME);
      const cached = cachedProxies(probe, path, cacheDir).at(-1);
      if (cached) {
        if (ok(await ctx.runCli(execPath, ["--check", cached], { readOnly: true }))) {
          ctx.info(`codex: ${ctx.t("cached stdio proxy parses", "缓存中的 stdio 代理语法正常")} (${cached})`);
        } else {
          problems.push(`codex: node --check ${cached}`);
        }
      }
    }
    return { level: problems.length ? "warn" : "ok", agentFatal: false, problems };
  },

  nextSteps(ctx, sel) {
    if (!ctx.hasCli(sel.bin)) return null;
    const label = codexBinLabel(ctx, sel.bin);
    const automatic = (ctx.state.codexGitBins || []).includes(sel.bin);
    return {
      harness: sel.publicId || "codex",
      title: label,
      // Recall and capture stay off until the user trusts the plugin's hooks.
      next: isNativeCodexBin(ctx.platform, sel.bin)
        ? ctx.t("you can use MCP tools with hooks off. For automatic recall and capture, review and trust OpenViking's hooks in Settings → Hooks, then restart Codex.",
          "关闭 hooks 时也可使用 MCP 工具。如需自动召回和捕获，请在设置 → Hooks 中检查并信任 OpenViking 的 hooks，然后重启 Codex。")
        : ctx.t(`restart ${label}`, `重启 ${label}`),
      updates: automatic
        ? ctx.t(`automatic; ${label} upgrades the marketplace when it starts`, `自动；${label} 启动时升级 marketplace`)
        : ctx.t("re-run this installer", "重新运行本安装脚本"),
      verify: ctx.t("run the $ov-memory-doctor skill in a session", "在会话中运行 $ov-memory-doctor skill"),
    };
  },
};
