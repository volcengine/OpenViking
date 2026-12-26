import { harness } from "./catalog.mjs";
import { cancelRun } from "./errors.mjs";
import { maskSecret, effectiveConnection } from "./steps/ovcli.mjs";
import { publicNames } from "./selection.mjs";

// The order the bash installer printed host entries in; the two markers are its shared lines.
export const PLAN_ORDER = Object.freeze([
  "claude", "codex", "@bundle", "cursor", "trae", "trae-cn", "zcode", "copilot", "antigravity", "mcode", "@shared",
  "kimicode", "codebuddy", "qoder", "opencode", "pi", "dsh", "dsh-desktop", "cli",
]);

const ITEM_INDENT = "      ";

export function planEntryLines(platform, entry) {
  const lines = [];
  const paths = (entry.paths || []).map((p) => platform.shortPath(p));
  if (paths.length) lines.push(entry.label ? `${entry.label}: ${paths.join(", ")}` : paths.join(", "));
  for (const command of entry.commands || []) lines.push(command);
  if (entry.note) lines.push(!paths.length && !(entry.commands || []).length && entry.label ? `${entry.label}: ${entry.note}` : entry.note);
  // A record with only a label is one verbatim line ("npm install -g ...").
  if (!lines.length && entry.label) lines.push(entry.label);
  return lines;
}

export function printSelection(ctx, run) {
  const { t } = ctx;
  const sel = run.selection;
  const has = (id) => sel.selected.includes(id);
  ctx.info(`${t("Selected harnesses:", "已选择：")} ${publicNames(sel).join(" ")}`);
  if (has("claude")) ctx.info(`${t("Claude-format commands:", "Claude 格式命令：")} ${sel.claudeBins.join(" ")}`);
  if (sel.traecodeCliBin) ctx.info(`TraeCode CLI 2.0: ${sel.traecodeCliBin}`);
  if (has("codex") && !sel.traecodeCliBin) ctx.info(`${t("Codex-format commands:", "Codex 格式命令：")} ${sel.codexBins.join(" ")}`);
  if (has("dsh")) ctx.info(`${t("DeepSeek Harness profile:", "DeepSeek Harness profile：")} ${sel.dshProfile || harness("dsh").profiles.default}`);
  if (has("dsh-desktop") && ctx.state.dshDesktopCli) {
    ctx.info(`${t("DeepSeek Harness Desktop command:", "DeepSeek Harness Desktop 命令：")} ${ctx.platform.shortPath(ctx.state.dshDesktopCli)}`);
  }
}

/** `method`: "plan", or "planUninstall". */
export async function collectPlan(ctx, selections, moduleFor, method = "plan") {
  const groups = new Map();
  for (const sel of selections) {
    const before = ctx.records.plan.length;
    try {
      await moduleFor(sel)[method](ctx, sel);
    } catch (error) {
      // One host's unreadable config does not stop the uninstall of the others.
      if (method === "plan") throw error;
      ctx.plan({ harness: sel.id, label: `${sel.label}: ${error.message}` });
    }
    const added = ctx.records.plan.slice(before);
    const key = sel.id;
    groups.set(key, [...(groups.get(key) || []), ...added]);
  }
  return groups;
}

export function planLines(ctx, run, groups) {
  const { t, platform } = ctx;
  const has = (id) => run.selection.selected.includes(id);
  const lines = [platform.shortPath(ctx.paths.ovcliConf)];
  const bundle = platform.shortPath(ctx.bundle.plannedRoot);
  for (const key of PLAN_ORDER) {
    if (key === "@bundle") {
      if (ctx.bundle.mode === "archive" && run.selection.selected.some((id) => harness(id)?.bundle === true)) {
        lines.push(`${bundle} (${t("plugin bundle download", "下载插件包")})`);
      }
      continue;
    }
    if (key === "@shared") {
      if (run.selection.selected.some((id) => harness(id)?.sharedRuntime)) {
        lines.push(`${t("Shared hook runtime", "共享 hook 运行时")}: ${platform.shortPath(ctx.paths.sharedRuntime)}`);
      }
      continue;
    }
    if (!has(key)) continue;
    for (const entry of groups.get(key) || []) lines.push(...planEntryLines(platform, entry));
  }
  return lines;
}

export function printPlan(ctx, run, groups) {
  const { t } = ctx;
  const conn = effectiveConnection(ctx.state.connection);
  const origin = ctx.bundle.mode === "dev" ? t("this checkout", "当前 checkout") : t("OpenViking release", "OpenViking 发布版");
  const beta = ctx.platform.isWindows ? ` · ${t("Windows (Beta)", "Windows（Beta）")}` : "";
  run.stepHeading(`${t("Review", "确认安装内容")}${beta}`);
  printSelection(ctx, run);
  ctx.info(`${t("Server:", "服务地址：")} ${conn.url || t("(existing settings)", "（沿用现有设置）")}`);
  ctx.info(`API key: ${maskSecret(t, conn.key)}`);
  if (conn.account) ctx.info(`account: ${conn.account}`);
  if (conn.user) ctx.info(`user: ${conn.user}`);
  ctx.info(`${t("Source:", "安装来源：")} ${origin}`);
  ctx.info(t("The install will change:", "安装将修改："));
  for (const line of planLines(ctx, run, groups)) run.io.stdout.write(`${ITEM_INDENT}${line}\n`);
}

/** `leftovers`: what OpenViking home holds that nothing uses after this uninstall. */
export function printUninstallPlan(ctx, run, groups, leftovers) {
  const { t, platform } = ctx;
  ctx.heading(t("Review", "确认卸载内容"));
  if (groups.size) printSelection(ctx, run);
  const entries = PLAN_ORDER.flatMap((key) => groups.get(key) || []);
  if (leftovers.length) entries.push({ label: t("No longer used by any AI tool", "不再有 AI 工具使用"), paths: leftovers });
  ctx.info(t("The uninstall will remove:", "卸载将移除："));
  for (const line of entries.flatMap((entry) => planEntryLines(platform, entry))) run.io.stdout.write(`${ITEM_INDENT}${line}\n`);
  ctx.info(`${t("Kept:", "保留：")} ${platform.shortPath(ctx.paths.ovcliConf)}`);
}

/** An ov from pip, cargo or another npm prefix stays; PATH decides which runs. */
export function warnOtherCli(ctx) {
  const prefix = ctx.state.cliPrefix;
  if (!prefix) return;
  const { platform, t } = ctx;
  const found = platform.which("ov");
  const ours = platform.path.join(platform.npmBinDir(prefix), "ov");
  if (!found) return;
  const same = platform.isWindows
    ? platform.samePath(platform.path.dirname(found), platform.path.dirname(ours))
    : found === ours;
  if (same) return;
  ctx.warn(t(`Another ov is already installed at ${found}. After the install there will be two, and PATH decides which one runs.`, `已有另一个 ov：${found}。安装后会有两个 ov，实际运行哪个取决于 PATH 顺序。`));
}

/** Without a terminal nobody saw the connection menu, so say what server was assumed and how to change it. */
export function warnDefaultConnection(ctx, run) {
  const { options } = ctx;
  const conn = ctx.state.connection;
  if (ctx.interactive || options.url || options.apiKey !== run.UNSET || conn.curUrl || conn.curKey) return;
  const { t } = ctx;
  const sel = run.selection;
  let bins = "";
  if (sel.claudeBinsArg) bins += ` --claude-bin ${sel.claudeBinsArg}`;
  if (sel.codexBinsArg) bins += ` --codex-bin ${sel.codexBinsArg}`;
  const bold = run.io.color ? "\u001b[1m" : "";
  const reset = run.io.color ? "\u001b[0m" : "";
  run.io.stdout.write("\n");
  ctx.warn(`${bold}${t("No server was given: the plugin is configured for http://127.0.0.1:1933 without an API key.", "未指定服务：插件将连接 http://127.0.0.1:1933，且不带 API key。")}${reset}`);
  ctx.warn(t("To use another server, re-run with its URL and API key:", "如需连接其他服务，请带上服务地址和 API key 重新运行："));
  run.io.stdout.write(`${ITEM_INDENT}${ctx.state.installCommand} --yes --harness ${publicNames(sel).join(",")}${bins} --url <server-url> --api-key <api-key>\n\n`);
}

/** Proceed / Cancel; `q` cancels. Cancel exits 0 with nothing written. */
export async function confirmPlan(ctx) {
  const { t } = ctx;
  const question = ctx.options.uninstall ? t("Proceed with the uninstall?", "开始卸载？") : t("Proceed with the install?", "开始安装？");
  const choice = await ctx.ui.menu(question, 0, [t("Proceed", "继续"), t("Cancel", "取消")], { quit: 1 });
  if (choice !== 0) cancelRun(ctx);
}
