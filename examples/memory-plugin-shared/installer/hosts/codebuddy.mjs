/**
 * Windows (from @tencent-ai/codebuddy-code 2.188.1):
 *  - Hooks carry the absolute plugin path, double-quoted with forward slashes: CodeBuddy turns
 *    ${CODEBUDDY_PLUGIN_ROOT} into an MSYS `/c/...` path node cannot open. A path unsafe in double quotes is refused.
 *  - The MCP entry keeps ${CODEBUDDY_PLUGIN_ROOT}: there it becomes a native path, spawned without a shell.
 *  - CODEBUDDY_CONFIG_DIR moves the config dir; POSIX keeps ~/.codebuddy.
 */

import { UnsafePathError, renderMarketplaceHooks } from "../../lib/install/registrations.mjs";
import { runRegistration } from "../host-shell.mjs";
import {
  installMarketplaceHost, marketplaceInstalled, marketplacePaths, marketplaceRegistrations, planMarketplaceUninstall,
  uninstallMarketplaceHost, validateMarketplaceHost,
} from "../steps/marketplace-host.mjs";
import { nodeCommand } from "../self-copy.mjs";

const HOST = "codebuddy";
const CLI = "codebuddy";
const LABEL = "CodeBuddy Code";

const PROBE_TEMPLATE = Object.freeze({
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node ${CODEBUDDY_PLUGIN_ROOT}/x.mjs" }] }] },
});

/** CODEBUDDY_CONFIG_DIR on win32 when absolute, else the catalog's `~/.codebuddy`. */
export function configDir(platform, sel) {
  if (platform.isWindows) {
    const custom = platform.expandHome(platform.getEnv("CODEBUDDY_CONFIG_DIR") || "");
    if (custom && platform.path.isAbsolute(custom)) return platform.path.normalize(custom);
  }
  return sel.paths.home || platform.path.join(platform.home, ".codebuddy");
}

/** Asks the shared renderer itself, so the rule is the one that writes the hooks file. */
export function pluginRootIsSafe(platform, pluginRoot) {
  try {
    renderMarketplaceHooks({ host: HOST, os: platform.os, template: PROBE_TEMPLATE, pluginDir: pluginRoot });
    return true;
  } catch (error) {
    if (error instanceof UnsafePathError) return false;
    throw error;
  }
}

function unsafeRoot(ctx) {
  const { pluginRoot } = marketplacePaths(ctx.platform, HOST);
  return pluginRootIsSafe(ctx.platform, pluginRoot) ? null : pluginRoot;
}

const target = (ctx, sel) => ({ host: HOST, clis: [CLI], cliHome: () => configDir(ctx.platform, sel) });

export default {
  ids: [HOST],

  plan(ctx, sel) {
    const plugins = ctx.platform.path.join(configDir(ctx.platform, sel), "plugins");
    const entry = { harness: HOST, label: LABEL, paths: [plugins, ctx.paths.integration(HOST)] };
    if (unsafeRoot(ctx)) {
      entry.note = ctx.t(
        "Skipped: the OpenViking folder path contains \", `, $ or a typographic double quote, which CodeBuddy's hook shell would change.",
        "将跳过：OpenViking 目录路径含有 \"、`、$ 或中文双引号，CodeBuddy 的 hook shell 会改写它。",
      );
    }
    ctx.plan(entry);
  },

  install(ctx) {
    const unsafe = unsafeRoot(ctx);
    if (unsafe) {
      // Refused before the bundle download, so nothing is staged.
      ctx.notDone(ctx.t(
        `${LABEL} runs its hooks through a shell, so its plugin path cannot contain ", \`, $ or a typographic double quote: ${unsafe}. Set OPENVIKING_HOME to a folder without them and re-run this installer.`,
        `${LABEL} 通过 shell 运行 hook，插件路径中不能含有 "、\`、$ 或中文双引号：${unsafe}。请把 OPENVIKING_HOME 设为不含这些字符的目录后重新运行本安装脚本。`,
      ));
      return { status: "skipped" };
    }
    return installMarketplaceHost(ctx, { host: HOST, clis: [CLI] });
  },

  installed: async (ctx, sel) => marketplaceInstalled(ctx, target(ctx, sel)),
  planUninstall: (ctx, sel) => planMarketplaceUninstall(ctx, sel, target(ctx, sel)),
  uninstall: (ctx, sel) => uninstallMarketplaceHost(ctx, target(ctx, sel)),

  validate(ctx) {
    return validateMarketplaceHost(ctx, { host: HOST, clis: [CLI], runRegistration });
  },

  nextSteps(ctx) {
    const { runtime } = marketplacePaths(ctx.platform, HOST);
    return {
      harness: HOST,
      title: LABEL,
      next: ctx.t("run /reload-plugins or start a new session", "运行 /reload-plugins 或新建会话"),
      updates: ctx.t("re-run this installer", "重新运行本安装脚本"),
      verify: nodeCommand(ctx.platform, ctx.platform.path.join(runtime, "scripts", "ov-memory-doctor.mjs")),
    };
  },

  registrations(ctx) {
    const { pluginRoot } = marketplacePaths(ctx.platform, HOST);
    const hooksText = ctx.readText(ctx.platform.path.join(pluginRoot, "hooks", "hooks.json"));
    if (hooksText === null) return [];
    const mcpText = ctx.readText(ctx.platform.path.join(pluginRoot, ".mcp.json"));
    return marketplaceRegistrations({ host: HOST, platform: ctx.platform, hooksText, mcpText });
  },
};
