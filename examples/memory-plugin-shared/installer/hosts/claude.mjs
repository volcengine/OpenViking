/**
 * Windows: the status line is a launcher file run as `node "<ovHome>/agent-integrations/claude-code/statusline-launch.mjs"`,
 * because Windows PowerShell 5.1 strips the double quotes inside `node -e '...'`; both forms count as ours.
 */

import { downloadBases } from "../bundle.mjs";
import { DEFAULT_MARKETPLACE_NAME, LEGACY_MARKETPLACE_NAME, PLUGIN_NAME, VERSION_FLOORS } from "../catalog.mjs";
import {
  STATUSLINE_LAUNCHER, UnsafePathError, powershellArg, renderClaudeStatusline, statuslineLauncherPath,
} from "../../lib/install/registrations.mjs";

export function marketplaceName(platform) {
  return platform.getEnv("OPENVIKING_MARKETPLACE_NAME") || DEFAULT_MARKETPLACE_NAME;
}

export function pluginId(platform) {
  return `${PLUGIN_NAME}@${marketplaceName(platform)}`;
}

/** win32 also case-insensitive and without .exe/.cmd/.bat. */
export function binBasename(platform, bin) {
  const text = String(bin);
  if (!platform.isWindows) return text.slice(text.lastIndexOf("/") + 1);
  return text.slice(Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(exe|cmd|bat|com)$/u, "");
}

function isNativeClaudeBin(platform, bin) {
  return binBasename(platform, bin) === "claude";
}

/** The first x.y.z in `have` is at least `need`; no version is "too old". */
export function versionAtLeast(have, need) {
  const parse = (s) => (/(\d+)\.(\d+)\.(\d+)/u.exec(String(s)) || []).slice(1).map(Number);
  const a = parse(have);
  const b = parse(need);
  if (!a.length) return false;
  const diff = a.map((n, i) => n - b[i]).find((d) => d !== 0) ?? 0;
  return diff >= 0;
}

/** The source of marketplace `name` in `plugin marketplace list --json` output, or "". */
export function marketplaceSourceFromList(raw, name) {
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (parsed.marketplaces || []);
    const entry = list.find((x) => x.name === name);
    return entry ? String(entry.path || entry.repo || entry.url || entry.source || "") : "";
  } catch {
    return "";
  }
}

/** The source of marketplace `name` in known_marketplaces.json text, or "". */
export function marketplaceSourceFromKnown(text, name) {
  try {
    const entry = JSON.parse(text)[name];
    const source = entry && entry.source ? entry.source : null;
    return source ? String(source.path || source.repo || source.url || "") : "";
  } catch {
    return "";
  }
}

/** On win32 a local directory compares as Windows compares paths (`\\?\` stripped, either slash): Codex stores it canonicalized. */
export function sameSource(platform, current, wanted) {
  if (!current) return false;
  if (current === wanted) return true;
  return platform.isWindows && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(wanted) && platform.samePath(current, wanted);
}

/**
 * A path the user gave, or a CLI found off PATH, becomes the call operator on a single-quoted path (`'` doubled),
 * so spaces, `$` and `'` stay literal in PowerShell.
 */
export function commandForUser(ctx, bin) {
  if (!ctx.platform.isWindows) return bin;
  const call = (file) => `& ${powershellArg(file)}`;
  if (/[\\/]/u.test(bin)) return call(bin);
  if (ctx.platform.which(bin)) return bin;
  const launch = ctx.resolveCli(bin);
  return launch.kind === "exe" ? call(launch.command) : bin;
}

export function posixStatuslineCommand(id) {
  return renderClaudeStatusline({ os: "linux", pluginId: id }).command;
}

/** Null when the path holds a character PowerShell or Git Bash would expand inside double quotes (", `, $, curly quotes). */
export function win32Statusline(ovHome, id) {
  try {
    return renderClaudeStatusline({ os: "win32", ovHome, pluginId: id });
  } catch (error) {
    if (error instanceof UnsafePathError) return null;
    throw error;
  }
}

/**
 * Whether a status line is one an earlier run wrote, so it is repointed without asking. POSIX: the copy under
 * ~/.openviking. Windows also: the launcher form at any OpenViking home, so a moved OPENVIKING_HOME is followed.
 */
export function isOwnStatusline(command, { windows = false } = {}) {
  const text = String(command || "");
  if (!text.startsWith("node \"")) return false;
  const rest = text.slice("node \"".length);
  // Anything composed around the quoted path is the user's own.
  if ((rest.match(/"/gu) || []).length !== 1 || !rest.endsWith("\"")) return false;
  const target = rest.slice(0, -1);
  if (/\.openviking\/[\s\S]*claude-code-memory-plugin\/scripts\/statusline\.mjs$/u.test(target)) return true;
  return windows && target.replaceAll("\\", "/").endsWith(`/agent-integrations/claude-code/${STATUSLINE_LAUNCHER}`);
}

export function withoutLegacyHooks(settings) {
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((group) => !JSON.stringify(group).includes("claude-code-memory-plugin/scripts/"));
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return settings;
}

const ok = (result) => result.status === 0;

function claudeFiles(ctx, sel) {
  const { path } = ctx.platform;
  const configDir = sel.paths.configDir || path.join(ctx.platform.home, ".claude");
  return {
    configDir,
    settings: sel.paths.settings || path.join(configDir, "settings.json"),
    known: sel.paths.knownMarketplaces || path.join(configDir, "plugins", "known_marketplaces.json"),
    // `${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json`.
    userConfig: path.join(ctx.platform.getEnv("CLAUDE_CONFIG_DIR") || ctx.platform.home, ".claude.json"),
    launcher: statuslineLauncherPath({ os: "win32", ovHome: ctx.paths.ovHome }),
  };
}

function readJsonLoose(ctx, file) {
  try { return JSON.parse(ctx.readText(file) ?? ""); } catch { return {}; }
}

async function hasPluginSubcommand(ctx, bin) {
  return ok(await ctx.runCli(bin, ["plugin", "--help"], { readOnly: true }));
}

async function currentSource(ctx, sel) {
  const name = marketplaceName(ctx.platform);
  const raw = (await ctx.runCli(sel.bin, ["plugin", "marketplace", "list", "--json"], { readOnly: true })).stdout.trim();
  if (raw) return marketplaceSourceFromList(raw, name);
  if (!isNativeClaudeBin(ctx.platform, sel.bin)) return "";
  return marketplaceSourceFromKnown(ctx.readText(claudeFiles(ctx, sel).known) ?? "", name);
}

/** The URL marketplace's `archive` source needs Claude Code >= 2.1.224; a custom command qualifies only when it already uses it. */
async function supportsArchiveSource(ctx, sel) {
  if (!isNativeClaudeBin(ctx.platform, sel.bin)) {
    const current = await currentSource(ctx, sel);
    if (current === ctx.state.claudeMarketplaceUrl) return true;
    return downloadBases(ctx.platform).some((base) => current === `${base.replace(/\/$/u, "")}/plugins/claude/marketplace.json`);
  }
  const version = (await ctx.runCli(sel.bin, ["--version"], { readOnly: true })).stdout;
  return versionAtLeast(version, VERSION_FLOORS.claudeArchiveSource);
}

async function legacyLeftovers(ctx, sel) {
  const out = new Set();
  const listed = (await ctx.runCli(sel.bin, ["plugin", "marketplace", "list"], { readOnly: true })).stdout;
  const plugins = (await ctx.runCli(sel.bin, ["plugin", "list"], { readOnly: true })).stdout;
  if (`${listed}\n${plugins}`.includes(LEGACY_MARKETPLACE_NAME)) out.add("plugin");
  if (!isNativeClaudeBin(ctx.platform, sel.bin)) return out;
  const files = claudeFiles(ctx, sel);
  if (JSON.stringify(readJsonLoose(ctx, files.settings).hooks || {}).includes("claude-code-memory-plugin/scripts/")) out.add("hooks");
  const server = (readJsonLoose(ctx, files.userConfig).mcpServers || {}).openviking;
  if (JSON.stringify(server || {}).includes("claude-code-memory-plugin/servers/mcp-proxy.mjs")) out.add("mcp");
  return out;
}

async function removeLegacy(ctx, sel) {
  const leftovers = await legacyLeftovers(ctx, sel);
  if (!leftovers.size) return;
  ctx.info(ctx.t("Removing the OpenViking integration an earlier installer set up", "移除旧版安装器留下的 OpenViking 集成"));
  if (leftovers.has("plugin")) {
    for (const id of [`claude-code-memory-plugin@${LEGACY_MARKETPLACE_NAME}`, `${PLUGIN_NAME}@${LEGACY_MARKETPLACE_NAME}`]) {
      await ctx.runCli(sel.bin, ["plugin", "uninstall", id]);
    }
    await ctx.runCli(sel.bin, ["plugin", "marketplace", "remove", LEGACY_MARKETPLACE_NAME]);
  }
  if (leftovers.has("mcp")) await ctx.runCli(sel.bin, ["mcp", "remove", "openviking", "-s", "user"]);
  if (leftovers.has("hooks")) {
    const { settings } = claudeFiles(ctx, sel);
    try {
      ctx.writeJson(settings, withoutLegacyHooks(JSON.parse(ctx.readText(settings))));
    } catch {
      ctx.warn(`${ctx.t("could not remove the old hooks from", "无法移除以下文件中的旧 hook：")} ${settings}`);
    }
  }
}

// The CLI's own success and error lines reach the user.
const ECHO = { echo: true };

async function marketplaceSync(ctx, sel, source) {
  const name = marketplaceName(ctx.platform);
  const id = pluginId(ctx.platform);
  const current = await currentSource(ctx, sel);
  if (sameSource(ctx.platform, current, source)) {
    ctx.info(`${sel.bin} plugin marketplace update (${name})`);
    const updated = await ctx.runCli(sel.bin, ["plugin", "marketplace", "update", name], ECHO);
    if (!ok(updated)) {
      ctx.warn("marketplace update returned non-zero — continuing");
    }
    return true;
  }
  if (current) ctx.info(`${ctx.t("Marketplace points elsewhere; re-registering", "marketplace 指向其他来源，重新注册")} (${current})`);
  if (current || !isNativeClaudeBin(ctx.platform, sel.bin)) {
    await ctx.runCli(sel.bin, ["plugin", "uninstall", id]);
    await ctx.runCli(sel.bin, ["plugin", "marketplace", "remove", name]);
  }
  ctx.info(`${sel.bin} plugin marketplace add (${source})`);
  const added = await ctx.runCli(sel.bin, ["plugin", "marketplace", "add", source], ECHO);
  if (!ok(added)) {
    ctx.error(`${sel.bin} plugin marketplace add failed`);
    return false;
  }
  return true;
}

async function installPlugin(ctx, sel) {
  const id = pluginId(ctx.platform);
  const list = (await ctx.runCli(sel.bin, ["plugin", "list"])).stdout || "";
  if (list.includes(id)) {
    ctx.info(`${sel.bin} plugin update (${id})`);
    const updated = await ctx.runCli(sel.bin, ["plugin", "update", id], ECHO);
    if (!ok(updated)) {
      ctx.warn(`${sel.bin} plugin update returned non-zero`);
    }
    return true;
  }
  ctx.info(`${sel.bin} plugin install (${id})`);
  const installed = await ctx.runCli(sel.bin, ["plugin", "install", id], ECHO);
  if (!ok(installed)) {
    ctx.error(`${sel.bin} plugin install failed`);
    return false;
  }
  return true;
}

function enableMarketplaceAutoupdate(ctx, sel, url) {
  const { configDir, settings } = claudeFiles(ctx, sel);
  const name = marketplaceName(ctx.platform);
  try {
    ctx.mkdir(configDir);
    if (!ctx.exists(settings)) ctx.writeText(settings, "{}\n");
    const value = JSON.parse(ctx.readText(settings));
    const known = value.extraKnownMarketplaces || {};
    const entry = known[name] || { source: { source: "url", url } };
    if (entry.autoUpdate === undefined) {
      value.extraKnownMarketplaces = { ...known, [name]: { ...entry, autoUpdate: true } };
      ctx.writeJson(settings, value);
    }
  } catch {
    ctx.warn(`${ctx.t("could not enable marketplace auto-update in", "无法在以下文件中开启 marketplace 自动更新：")} ${settings}`);
  }
}

function statuslineCommandFor(ctx) {
  const id = pluginId(ctx.platform);
  if (!ctx.platform.isWindows) return posixStatuslineCommand(id);
  return win32Statusline(ctx.paths.ovHome, id)?.command ?? null;
}

function statuslineState(ctx) {
  if (!ctx.state.claudeStatusline) ctx.state.claudeStatusline = { decided: false, write: false, refreshLauncher: false };
  return ctx.state.claudeStatusline;
}

/** Once per run, before the Review, only for the native `claude`. Without a terminal: --statusline or an earlier registration is written. */
async function chooseStatusline(ctx, sel) {
  const state = statuslineState(ctx);
  if (state.decided) return;
  if (ctx.options.statusline === "no") { state.decided = true; return; }
  if (!isNativeClaudeBin(ctx.platform, sel.bin) || !ctx.hasCli(sel.bin) || !(await hasPluginSubcommand(ctx, sel.bin))) return;
  state.decided = true;
  const wanted = statuslineCommandFor(ctx);
  const existing = String(readJsonLoose(ctx, claudeFiles(ctx, sel).settings).statusLine?.command || "");
  if (wanted !== null && existing === wanted) {
    // The command is already ours; on Windows the file it starts is refreshed.
    state.refreshLauncher = ctx.platform.isWindows;
    return;
  }
  // On Windows the POSIX `node -e` form (settings carried over from another machine) is ours too.
  const posixForm = ctx.platform.isWindows && existing === posixStatuslineCommand(pluginId(ctx.platform));
  if (ctx.options.statusline === "yes" || posixForm || isOwnStatusline(existing, { windows: ctx.platform.isWindows })) {
    writeUnlessUnsafe(ctx, sel, wanted);
    return;
  }
  // A launcher path that cannot be quoted is not offered (Windows only).
  if (wanted === null || !ctx.interactive) return;
  ctx.heading(ctx.t("Claude Code statusline (optional)", "Claude Code 状态栏（可选）"));
  ctx.info(ctx.t("OpenViking can show a one-line server/recall status under the input box.", "OpenViking 可以在输入框下方显示一行服务/召回状态。"));
  ctx.info(`${ctx.t("Sample:", "示例：")} "OV ✓ │ Fable 5 · ctx 42% │ ↩ 6 mem (0.92) · 50ms │ ✎ 573/20k · 2 arch │ +3 today"`);
  const enable = await ctx.ui.menu(ctx.t("Enable the OpenViking statusline?", "启用 OpenViking statusline？"), 1,
    [ctx.t("Enable", "启用"), ctx.t("Skip", "跳过")]);
  if (enable !== 0) {
    ctx.info(ctx.t("Skipped statusline registration. Re-run the installer to enable it later.", "跳过 statusline 注册，之后重跑安装脚本可启用。"));
    return;
  }
  if (existing) {
    ctx.warn(`${ctx.t("Existing statusline detected:", "检测到已有 statusline：")} ${existing}`);
    const replace = await ctx.ui.menu(ctx.t("Replace it with the OpenViking statusline?", "替换为 OpenViking statusline？"), 1,
      [ctx.t("Replace", "替换"), ctx.t("Keep existing", "保留现有")]);
    if (replace !== 0) {
      ctx.info(ctx.t("Kept the existing statusline.", "保留了已有 statusline。"));
      return;
    }
  }
  writeUnlessUnsafe(ctx, sel, wanted);
}

/** Settle on writing the status line; on Windows a launcher path it cannot quote is reported instead. */
function writeUnlessUnsafe(ctx, sel, wanted) {
  if (wanted !== null) {
    statuslineState(ctx).write = true;
    return;
  }
  const { launcher } = claudeFiles(ctx, sel);
  ctx.warn(ctx.t(
    `The OpenViking status line is skipped: its path contains a quote, \` or $, which Claude Code's shell would change (${launcher}). Set OPENVIKING_HOME to a folder without them and re-run this installer to add it.`,
    `已跳过 OpenViking 状态栏：其路径含有引号、\` 或 $，Claude Code 的 shell 会改写它（${launcher}）。把 OPENVIKING_HOME 设为不含这些字符的目录后重跑本安装脚本即可添加。`,
  ));
}

function writeLauncher(ctx) {
  const line = win32Statusline(ctx.paths.ovHome, pluginId(ctx.platform));
  if (line) ctx.writeText(line.launcher.path, line.launcher.content);
}

function registerStatusline(ctx, sel) {
  const state = statuslineState(ctx);
  if (state.refreshLauncher) writeLauncher(ctx);
  if (!state.write) return;
  const { configDir, settings } = claudeFiles(ctx, sel);
  const command = statuslineCommandFor(ctx);
  if (command === null) return;
  try {
    if (ctx.platform.isWindows) writeLauncher(ctx);
    ctx.mkdir(configDir);
    if (!ctx.exists(settings)) ctx.writeText(settings, "{}\n");
    const backup = ctx.backup(settings, { style: "stamp" });
    const value = JSON.parse(ctx.readText(settings));
    value.statusLine = { type: "command", command, padding: 0 };
    ctx.writeJson(settings, value);
    ctx.info(ctx.t(`Statusline registered (backup: ${backup})`, `Statusline 已注册（备份：${backup}）`));
    ctx.info(ctx.platform.isWindows
      ? ctx.t("Turn it off anytime with: setx OPENVIKING_STATUSLINE off", "可随时用 setx OPENVIKING_STATUSLINE off 关闭")
      : ctx.t("Turn it off anytime with: export OPENVIKING_STATUSLINE=off", "可随时用 export OPENVIKING_STATUSLINE=off 关闭"));
  } catch {
    ctx.error(`writing statusline into ${settings} failed`);
  }
}

export function bundleDisplay(ctx) {
  const root = ctx.bundle?.plannedRoot || ctx.bundle?.root || ctx.paths.bundleDir;
  return ctx.platform.shortPath(root);
}

export default {
  ids: ["claude"],

  async prepare(ctx, sel) {
    await chooseStatusline(ctx, sel);
  },

  async plan(ctx, sel) {
    if (!ctx.hasCli(sel.bin) || !(await hasPluginSubcommand(ctx, sel.bin))) return;
    const bundle = bundleDisplay(ctx);
    const id = pluginId(ctx.platform);
    const lines = [];
    if (ctx.state.sourceMode === "archive" && await supportsArchiveSource(ctx, sel)) {
      lines.push(`${sel.bin} plugin marketplace add/update ${ctx.state.claudeMarketplaceUrl} (${ctx.t("fallback:", "失败时改用")} ${bundle})`);
    } else {
      lines.push(`${sel.bin} plugin marketplace add/update ${bundle}`);
    }
    lines.push(`${sel.bin} plugin install/update ${id}`);
    const leftovers = await legacyLeftovers(ctx, sel);
    const { settings, launcher } = claudeFiles(ctx, sel);
    if (leftovers.has("plugin")) lines.push(`${ctx.t("Removes the old marketplace", "移除旧 marketplace")} ${LEGACY_MARKETPLACE_NAME} (${sel.bin} plugin marketplace remove)`);
    if (leftovers.has("mcp")) lines.push(`${ctx.t("Removes the old MCP server", "移除旧 MCP 服务")} openviking (${sel.bin} mcp remove -s user)`);
    if (leftovers.has("hooks")) lines.push(`${ctx.platform.shortPath(settings)} (${ctx.t("removes the old OpenViking hooks", "移除旧的 OpenViking hook")})`);
    const status = statuslineState(ctx);
    if (isNativeClaudeBin(ctx.platform, sel.bin)) {
      lines.push(status.write
        ? `${ctx.platform.shortPath(settings)} (${ctx.t("marketplace auto-update, statusline", "marketplace 自动更新、statusline")})`
        : `${ctx.platform.shortPath(settings)} (${ctx.t("marketplace auto-update", "marketplace 自动更新")})`);
      if (ctx.platform.isWindows && (status.write || status.refreshLauncher)) {
        lines.push(`${ctx.platform.shortPath(launcher)} (${ctx.t("statusline launcher", "statusline 启动文件")})`);
      }
    }
    ctx.plan({ harness: "claude", label: sel.label, commands: lines });
  },

  async install(ctx, sel) {
    const { bin } = sel;
    if (!ctx.hasCli(bin)) {
      ctx.notDone(`${ctx.t("Claude-format CLI not found; skipping:", "未找到 Claude 格式 CLI，跳过：")} ${bin}`);
      return { status: "skipped" };
    }
    if (!(await hasPluginSubcommand(ctx, bin))) {
      ctx.notDone(ctx.t(
        `Skipping ${bin}: it has no 'plugin' command. The plugin needs Claude Code 2.0 or newer; upgrade it and re-run this installer.`,
        `跳过 ${bin}：它没有 plugin 子命令。插件需要 Claude Code 2.0 或更新版本，请升级后重跑本安装脚本。`,
      ));
      return { status: "skipped" };
    }
    await removeLegacy(ctx, sel);
    const url = ctx.state.claudeMarketplaceUrl;
    let fromUrl = false;
    if (ctx.state.sourceMode === "archive" && await supportsArchiveSource(ctx, sel)) {
      if (await marketplaceSync(ctx, sel, url) && await installPlugin(ctx, sel)) {
        fromUrl = true;
      } else {
        ctx.warn(ctx.t("URL marketplace unavailable; falling back to the archive directory.", "URL marketplace 不可用，回退到归档目录方式。"));
      }
    }
    if (fromUrl) {
      if (isNativeClaudeBin(ctx.platform, bin)) enableMarketplaceAutoupdate(ctx, sel, url);
      ctx.state.claudeUrlBins = [...(ctx.state.claudeUrlBins || []), bin];
    } else {
      const root = await ctx.bundle.ensure();
      if (!(await marketplaceSync(ctx, sel, root))) return { status: "failed", fatal: true };
      if (!(await installPlugin(ctx, sel))) return { status: "failed", fatal: true };
    }
    const id = pluginId(ctx.platform);
    await ctx.runCli(bin, ["plugin", "enable", id]);
    ctx.info(`${ctx.t("Claude-format plugin installed:", "Claude 格式插件已安装：")} ${bin} -> ${id}`);
    if (isNativeClaudeBin(ctx.platform, bin)) registerStatusline(ctx, sel);
    return { status: "done" };
  },

  /** Claude Code is uninstalled through its own CLI; next steps print how. */
  async uninstall() {
    return { status: "skipped" };
  },

  async validate(ctx, sel) {
    const problems = [];
    if (!ctx.hasCli(sel.bin) || !(await hasPluginSubcommand(ctx, sel.bin))) return { level: "ok", agentFatal: false, problems };
    const list = (await ctx.runCli(sel.bin, ["plugin", "list"], { readOnly: true })).stdout || "";
    if (list.includes(PLUGIN_NAME)) {
      ctx.info(`${sel.bin}: ${PLUGIN_NAME} ${ctx.t("visible in plugin list", "已出现在插件列表")}`);
    } else {
      const message = `${sel.bin}: ${PLUGIN_NAME} ${ctx.t("not visible in plugin list", "未出现在插件列表")}`;
      ctx.warn(message);
      problems.push(message);
    }
    return { level: problems.length ? "warn" : "ok", agentFatal: false, problems };
  },

  async nextSteps(ctx, sel) {
    // --uninstall only needs the command, so it does not probe the CLI.
    if (!ctx.hasCli(sel.bin) || (!ctx.options.uninstall && !(await hasPluginSubcommand(ctx, sel.bin)))) return null;
    const id = pluginId(ctx.platform);
    const automatic = (ctx.state.claudeUrlBins || []).includes(sel.bin);
    const command = commandForUser(ctx, sel.bin);
    return {
      harness: "claude",
      title: sel.label,
      next: ctx.t(`restart ${sel.label}`, `重启 ${sel.label}`),
      updates: automatic
        ? ctx.t("automatic; Claude Code checks in the background and loads a new version after a restart", "自动；Claude Code 在后台检查，重启后加载新版本")
        : ctx.t("re-run this installer", "重新运行本安装脚本"),
      verify: ctx.t("run /openviking-memory:ov in a session", "在会话中运行 /openviking-memory:ov"),
      uninstall: [`${command} plugin uninstall ${id}`, `${command} plugin marketplace remove ${marketplaceName(ctx.platform)}`]
        .join(ctx.platform.isWindows ? "; " : " && "),
    };
  },

  /** The status line, as Claude runs it (the hooks are the static plugin manifest). */
  registrations(ctx, sel) {
    if (!isNativeClaudeBin(ctx.platform, sel.bin)) return [];
    const command = statuslineCommandFor(ctx);
    return command ? [{ host: "claude", client: "claude-code", role: "statusline", event: "", form: "claude-shell", command }] : [];
  },
};
