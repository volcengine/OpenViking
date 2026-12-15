/**
 * On Windows the staged hooks use the exec form (`command` + `args`), which Qoder runs without a shell;
 * its shell form needs Git Bash there. Qoder documents `args` from 1.1.88; older CLIs keep the shell form.
 */

import { harness } from "../catalog.mjs";
import { runRegistration } from "../host-shell.mjs";
import {
  QODER_HOOK_ARGS_FLOOR, installMarketplaceHost, marketplacePaths, marketplaceRegistrations,
  uninstallMarketplaceHost, validateMarketplaceHost,
} from "../steps/marketplace-host.mjs";
import { nodeCommand, uninstallCommand } from "../self-copy.mjs";
import { versionAtLeast } from "./claude.mjs";

const HOST = "qoder";
const LABEL = "Qoder CLI";
const CLIS = ["qodercli", "qoderclicn"];

/**
 * The catalog's native Windows location `.qoder\bin\qodercli\qodercli.exe` also answers for `qoderclicn`;
 * a CN build that resolves only to that file is not there, or both builds would share one binary and config root.
 */
function cliFound(ctx, cli) {
  if (!ctx.hasCli(cli)) return false;
  if (!ctx.platform.isWindows || cli === "qodercli") return true;
  const file = String(ctx.resolveCli(cli).file || "").toLowerCase();
  const native = ctx.platform.expandLocations(harness(HOST).cli.known || {}).map((known) => known.toLowerCase());
  return !native.includes(file);
}

/** Every Qoder build found gets the plugin; with none, qodercli is named. */
export function qoderClis(ctx) {
  const found = CLIS.filter((cli) => cliFound(ctx, cli));
  return found.length ? found : ["qodercli"];
}

function qoderHome(ctx, sel, cli) {
  const { path, home } = ctx.platform;
  return sel.paths.homes?.[cli] || path.join(home, cli === "qoderclicn" ? ".qoder-cn" : ".qoder");
}

/** An unreadable version does not block the exec form: current releases support `args`, and the shell form fails without Git Bash. */
export function qoderExecAllowed(versions) {
  return versions.every((text) => !/\d+\.\d+\.\d+/u.test(String(text)) || versionAtLeast(text, QODER_HOOK_ARGS_FLOOR));
}

export default {
  ids: [HOST],

  /** win32 only: read each Qoder CLI's version (POSIX writes the template unchanged and asks nothing). */
  async prepare(ctx) {
    if (!ctx.platform.isWindows || ctx.state.qoderExecHooks !== undefined) return;
    const versions = [];
    for (const cli of CLIS.filter((name) => cliFound(ctx, name))) {
      versions.push((await ctx.runCli(cli, ["--version"], { readOnly: true })).stdout || "");
    }
    ctx.state.qoderExecHooks = qoderExecAllowed(versions);
    if (!ctx.state.qoderExecHooks) {
      ctx.warn(ctx.t(
        `Qoder CLI older than ${QODER_HOOK_ARGS_FLOOR} runs plugin hooks through Git Bash on Windows. Update Qoder CLI and re-run this installer to run them without Git Bash.`,
        `早于 ${QODER_HOOK_ARGS_FLOOR} 的 Qoder CLI 在 Windows 上通过 Git Bash 运行插件 hook。升级 Qoder CLI 后重新运行本安装脚本，即可不依赖 Git Bash。`,
      ));
    }
  },

  plan(ctx, sel) {
    for (const cli of qoderClis(ctx)) {
      ctx.plan({ harness: HOST, label: `${LABEL} (${cli})`, paths: [ctx.platform.path.join(qoderHome(ctx, sel, cli), "plugins"), ctx.paths.integration(HOST)] });
    }
  },

  install(ctx, sel) {
    return installMarketplaceHost(ctx, {
      host: HOST,
      clis: qoderClis(ctx),
      qoderExec: ctx.state.qoderExecHooks !== false,
      cliHome: (cli) => qoderHome(ctx, sel, cli),
    });
  },

  async uninstall(ctx, sel) {
    for (const cli of qoderClis(ctx)) {
      await uninstallMarketplaceHost(ctx, { host: HOST, cli, configDir: qoderHome(ctx, sel, cli) });
    }
    return { status: "done" };
  },

  validate(ctx) {
    return validateMarketplaceHost(ctx, { host: HOST, clis: qoderClis(ctx), runRegistration });
  },

  nextSteps(ctx) {
    const { runtime } = marketplacePaths(ctx.platform, HOST);
    const clis = qoderClis(ctx);
    return {
      harness: HOST,
      title: LABEL,
      next: ctx.t(`start a new ${clis.join(" or ")} session`, `新建一个 ${clis.join(" 或 ")} 会话`),
      updates: ctx.t("re-run this installer", "重新运行本安装脚本"),
      verify: nodeCommand(ctx.platform, ctx.platform.path.join(runtime, "scripts", "ov-memory-doctor.mjs")),
      uninstall: uninstallCommand(ctx, HOST),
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
