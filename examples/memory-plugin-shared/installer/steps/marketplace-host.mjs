// CodeBuddy Code and Qoder CLI: a local marketplace under <ovHome>/agent-integrations/<host>/marketplace,
// installed through the host's own plugin CLI. hooks.json is rendered per OS (see renderMarketplaceHooks).

import { PLUGIN_NAME, VERSION_FLOORS } from "../catalog.mjs";
import { StepFailure } from "../errors.mjs";
import {
  marketplacePluginRegistrations, powershellArg, renderMarketplaceHooks as renderHooksForOs, renderMarketplaceManifest,
} from "../../lib/install/registrations.mjs";
import { copyAgentIntegration } from "./agent-integration.mjs";
import { planRemoval } from "./uninstall.mjs";

const MARKETPLACE_NAME = "openviking";
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;

const MARKETPLACE_HOSTS = Object.freeze({
  codebuddy: Object.freeze({ label: "CodeBuddy Code", sub: "plugin", listed: PLUGIN_NAME, rootVar: "CODEBUDDY_PLUGIN_ROOT" }),
  qoder: Object.freeze({ label: "Qoder CLI", sub: "plugins", listed: PLUGIN_ID, rootVar: "QODER_PLUGIN_ROOT" }),
});

export function marketplacePaths(platform, host) {
  const integration = platform.path.join(platform.ovHome, "agent-integrations", host);
  const marketplace = platform.path.join(integration, "marketplace");
  const pluginRoot = platform.path.join(marketplace, PLUGIN_NAME);
  return { integration, marketplace, pluginRoot, runtime: platform.path.join(pluginRoot, "agent-integrations", host) };
}

export function marketplaceManifest(label, version) {
  return `${JSON.stringify(renderMarketplaceManifest({ label, version }), null, 2)}\n`;
}

/**
 * POSIX: the template text unchanged. win32:
 *  - codebuddy: the absolute forward-slash plugin root, since CodeBuddy turns ${CODEBUDDY_PLUGIN_ROOT} into an
 *    MSYS `/c/...` path node cannot open; the caller refuses a root the renderer rejects.
 *  - qoder: the exec form `{command: "node", args}` when `qoderExec`, else the template's shell string; the
 *    PreToolUse guard matcher gains `PowerShell`, the shell tool Qoder offers without Git Bash.
 */
export function renderMarketplaceHooks(template, { host, platform, pluginRoot, qoderExec = true }) {
  if (!platform.isWindows) return template;
  // The same renderer the Windows replay pins.
  const rendered = renderHooksForOs({ host, os: platform.os, template: JSON.parse(template), pluginDir: pluginRoot, exec: qoderExec });
  return `${JSON.stringify(rendered, null, 2)}\n`;
}

export function marketplaceRegistrations({ host, platform, hooksText, mcpText }) {
  return marketplacePluginRegistrations({
    host, os: platform.os, hooks: JSON.parse(hooksText), mcp: mcpText ? JSON.parse(mcpText) : null,
  });
}

function stagingSuffix() {
  return String(process.pid);
}

const ok = (result) => result.status === 0;

/** Returns null after an error was printed. */
async function stageMarketplace(ctx, { host, label, bundleRoot, finalPluginRoot, qoderExec }) {
  const { path, probe } = ctx.platform;
  const bundle = path.join(ctx.paths.agentIntegrations, `${host}-bundle.${stagingSuffix()}`);
  ctx.remove(bundle);
  ctx.mkdir(bundle);
  const fail = () => { ctx.remove(bundle); return null; };
  const source = path.join(bundleRoot, "agent-hook-plugin");
  let root;
  try {
    root = copyAgentIntegration(ctx, host, host, path.join(bundle, "agent-integrations", host), probe.isDirectory(source) ? source : null);
  } catch (error) {
    if (error instanceof StepFailure) return fail();
    throw error;
  }
  for (const name of ["README.md", "README_CN.md", "DESIGN.md", "plugin.json"]) ctx.remove(path.join(root, name));
  // The host's modules stay where they are; its config files move into the layout the host reads.
  const config = path.join(bundle, `${host}-config`);
  const hostDir = path.join(root, "hosts", host);
  if (!probe.isDirectory(hostDir)) return fail();
  ctx.copyDir(hostDir, config);
  ctx.swapDir(path.join(root, "skills"), path.join(config, "skills"));
  for (const name of probe.readdir(hostDir)) {
    if (!name.endsWith(".mjs")) ctx.remove(path.join(hostDir, name));
  }
  // The host copies the plugin directory into its cache, so it carries the
  // whole agent-hook layout under agent-integrations/.
  ctx.mkdir(path.join(bundle, PLUGIN_NAME));
  ctx.swapDir(path.join(bundle, "agent-integrations"), path.join(bundle, PLUGIN_NAME, "agent-integrations"));
  root = path.join(bundle, PLUGIN_NAME);
  const manifestDir = `.${host}-plugin`;
  ctx.mkdir(path.join(root, manifestDir));
  ctx.mkdir(path.join(root, "hooks"));
  const pluginJson = ctx.readText(path.join(config, "plugin.json"));
  const hooksJson = ctx.readText(path.join(config, "hooks.json"));
  const mcpJson = ctx.readText(path.join(config, ".mcp.json"));
  if (pluginJson === null || hooksJson === null || mcpJson === null) return fail();
  ctx.writeText(path.join(root, manifestDir, "plugin.json"), pluginJson);
  ctx.writeText(path.join(root, "hooks", "hooks.json"),
    renderMarketplaceHooks(hooksJson, { host, platform: ctx.platform, pluginRoot: finalPluginRoot, qoderExec }));
  ctx.writeText(path.join(root, ".mcp.json"), mcpJson);
  ctx.copyDir(path.join(config, "skills"), path.join(root, "skills"));
  ctx.remove(config);
  // The entry pins the version the plugin manifest reports, which the host resolves the plugin by.
  let version = "";
  try { version = String(JSON.parse(pluginJson).version || ""); } catch { return fail(); }
  ctx.writeText(path.join(bundle, manifestDir, "marketplace.json"), marketplaceManifest(label, version));
  return bundle;
}

/** The host CLI unregisters a plugin but keeps its cached copy here. */
export function pluginCache(ctx, cliHome, cli) {
  return ctx.platform.path.join(cliHome(cli), "plugins", "cache", MARKETPLACE_NAME);
}

/** A missing or failing CLI is a warning with the manual commands; staging errors are fatal. */
export async function installMarketplaceHost(ctx, { host, clis, qoderExec = true, cliHome }) {
  const { label, sub } = MARKETPLACE_HOSTS[host];
  const { path } = ctx.platform;
  const final = marketplacePaths(ctx.platform, host);
  const bundleRoot = await ctx.bundle.ensure();
  const staged = await stageMarketplace(ctx, { host, label, bundleRoot, finalPluginRoot: final.pluginRoot, qoderExec });
  if (!staged) return { status: "failed", fatal: true };
  // Built beside the integration and swapped in whole, which also drops stale content
  ctx.swapDir(staged, path.join(`${final.integration}.tmp`, "marketplace"));
  ctx.swapDir(`${final.integration}.tmp`, final.integration);
  const marketplace = final.marketplace;
  for (const cli of clis) {
    // Quoted on win32 so the line survives a paste into PowerShell with a spaced
    // profile; POSIX stays unquoted.
    const target = ctx.platform.isWindows ? powershellArg(marketplace) : marketplace;
    const manual = `${cli} ${sub} marketplace add ${target}; ${cli} ${sub} install ${PLUGIN_ID}`;
    if (!ctx.hasCli(cli)) {
      ctx.warn(`${ctx.t(`${cli} not found in PATH. Register the marketplace and install the plugin with:`, `PATH 中未找到 ${cli}。用这些命令注册 marketplace 并安装插件：`)} ${manual}`);
      continue;
    }
    let note = "";
    if (host === "qoder") {
      // Qoder's `marketplace add` copies the directory, so a re-install drops
      // the old copy first, which also uninstalls the plugin served from it.
      await ctx.runCli(cli, [sub, "marketplace", "remove", MARKETPLACE_NAME]);
      if (cliHome) ctx.remove(pluginCache(ctx, cliHome, cli));
      note = ctx.t(" Any previous install was removed.", "之前的安装已被移除。");
    }
    if (!ok(await ctx.runCli(cli, [sub, "marketplace", "add", marketplace]))) {
      ctx.warn(ctx.t(`Could not register the local marketplace with ${cli}.`, `未能向 ${cli} 注册本地 marketplace。`));
    }
    if (ok(await ctx.runCli(cli, [sub, "install", PLUGIN_ID, "-s", "user"]))) {
      ctx.info(`${ctx.t(`${label} plugin installed through ${cli}:`, `${label} 插件已通过 ${cli} 安装：`)} ${PLUGIN_NAME}`);
    } else {
      ctx.warn(`${ctx.t(`Could not install the ${label} plugin through ${cli}.${note} Install it with:`, `未能通过 ${cli} 安装 ${label} 插件。${note}用这些命令安装：`)} ${manual}`);
    }
  }
  return { status: "done" };
}

const uninstallCommands = (cli, sub) => [`${cli} ${sub} uninstall ${PLUGIN_ID}`, `${cli} ${sub} marketplace remove ${MARKETPLACE_NAME}`];

export function marketplaceInstalled(ctx, { host, clis, cliHome }) {
  return [ctx.paths.integration(host), ...clis.map((cli) => pluginCache(ctx, cliHome, cli))].some((dir) => ctx.platform.probe.exists(dir));
}

export function planMarketplaceUninstall(ctx, sel, { host, clis, cliHome }) {
  planRemoval(ctx, sel, {
    deleted: [...clis.map((cli) => pluginCache(ctx, cliHome, cli)), ctx.paths.integration(host)],
    commands: clis.flatMap((cli) => uninstallCommands(cli, MARKETPLACE_HOSTS[host].sub)),
  });
}

/** A CLI that is missing or fails leaves its files in place, with the commands that remove them. */
export async function uninstallMarketplaceHost(ctx, { host, clis, cliHome }) {
  if (!marketplaceInstalled(ctx, { host, clis, cliHome })) return { status: "skipped" };
  const { label, sub, listed } = MARKETPLACE_HOSTS[host];
  const integration = ctx.paths.integration(host);
  const manual = [];
  for (const cli of clis) {
    const cache = pluginCache(ctx, cliHome, cli);
    let removed = false;
    if (ctx.hasCli(cli)) {
      removed = ok(await ctx.runCli(cli, [sub, "uninstall", PLUGIN_ID]));
      if (!removed) {
        const list = await ctx.runCli(cli, [sub, "list"]);
        removed = ok(list) && !list.stdout.includes(listed);
      }
    }
    if (removed) {
      await ctx.runCli(cli, [sub, "marketplace", "remove", MARKETPLACE_NAME]);
      ctx.remove(cache);
    } else {
      manual.push(...uninstallCommands(cli, sub), ctx.platform.isWindows
        ? `Remove-Item -Recurse -Force "${cache}", "${integration}"`
        : `rm -rf "${cache}" "${integration}"`);
    }
  }
  if (manual.length) return { status: "failed", manual: manual.join("; ") };
  ctx.remove(integration);
  ctx.info(ctx.t(`Removed the ${label} plugin and its local marketplace.`, `已移除 ${label} 插件及其本地 marketplace。`));
  return { status: "done" };
}

/** Every failure is agent-fatal. On win32 the session-start registration is also run through host-shell.mjs. */
export async function validateMarketplaceHost(ctx, { host, clis, runRegistration }) {
  const { sub, listed } = MARKETPLACE_HOSTS[host];
  const { path, probe, execPath } = ctx.platform;
  const { pluginRoot: root, runtime: ai } = marketplacePaths(ctx.platform, host);
  const problems = [];
  const fail = (message) => { ctx.warn(`${host}: ${message}`); problems.push(`${host}: ${message}`); };
  const required = [
    path.join(root, `.${host}-plugin`, "plugin.json"), path.join(root, "hooks", "hooks.json"), path.join(root, ".mcp.json"),
    path.join(ai, "scripts", "hook.mjs"), path.join(ai, "scripts", "uri-guard.mjs"), path.join(ai, "servers", "mcp-proxy.mjs"),
    path.join(ai, "lib", "agent-hook-runtime.mjs"),
  ];
  if (!required.every((file) => probe.isFile(file))) {
    fail(ctx.t("plugin assembly is incomplete", "插件组装不完整"));
    return { level: "fail", agentFatal: true, problems };
  }
  const hook = path.join(ai, "scripts", "hook.mjs");
  if (!ok(await ctx.runCli(execPath, ["--check", hook], { readOnly: true }))) fail(`node --check ${hook}`);
  const smoke = await ctx.runCli(execPath, [hook, "session-start", host], { readOnly: true, input: "{}", env: { OPENVIKING_MEMORY_ENABLED: "0" } });
  if (!ok(smoke)) fail(ctx.t("installed Hook runtime failed its smoke test", "已安装的 Hook 运行时 smoke test 失败"));
  if (ctx.platform.isWindows && runRegistration) {
    const hooksText = ctx.readText(path.join(root, "hooks", "hooks.json"));
    const start = marketplaceRegistrations({ host, platform: ctx.platform, hooksText }).find((reg) => reg.event === "SessionStart");
    if (start && start.form !== "sh") {
      const vars = { [MARKETPLACE_HOSTS[host].rootVar]: root };
      const run = await runRegistration(start, { platform: ctx.platform, vars, env: { OPENVIKING_MEMORY_ENABLED: "0" } });
      if (run.code !== 0) fail(ctx.t("the registered session-start hook failed when run as the host runs it", "按宿主方式运行已注册的 session-start hook 失败"));
    }
  }
  let registered = false;
  for (const cli of clis) {
    if (!ctx.hasCli(cli)) continue;
    registered = true;
    const list = await ctx.runCli(cli, [sub, "list"], { readOnly: true });
    if (!list.stdout.includes(listed)) {
      fail(ctx.t(`plugin is assembled but not installed through ${cli}`, `插件已组装但未通过 ${cli} 安装`));
    }
  }
  if (registered) ctx.info(`${host}: ${ctx.t("plugin assembled (Hooks + MCP + skills)", "插件已组装（Hooks + MCP + skills）")}`);
  else ctx.warn(`${host}: ${ctx.t(`plugin assembled but not installed: ${clis.join(" ")} is not on PATH`, `插件已组装但未安装：PATH 中没有 ${clis.join(" ")}`)}`);
  return problems.length ? { level: "fail", agentFatal: true, problems } : { level: "ok", agentFatal: false, problems };
}

export const QODER_HOOK_ARGS_FLOOR = VERSION_FLOORS.qoderHookArgs;
