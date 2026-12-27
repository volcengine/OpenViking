import { ARCHIVE_MARKER, HARNESSES } from "../catalog.mjs";
import { InstallerExit, StepFailure } from "../errors.mjs";
import { collectPlan, confirmPlan, printUninstallPlan } from "../plan.mjs";
import { printManualUninstalls } from "../summary.mjs";
import { anyIntegrationLeft } from "./agent-integration.mjs";

const sameSelection = (a) => (b) => a.id === b.id && a.bin === b.bin;

/**
 * What OpenViking home holds only for the installed plugins, once it is in no harness any more (not `kept`).
 * Not in the list because it is not the installer's or the plugins' alone, or holds the user's own content:
 * ovcli.conf, ov.conf, data, logs, gateway, workspaces, openviking-repo and `pending` (writes not sent yet).
 */
function uninstallLeftovers(ctx, targets, kept) {
  const { path } = ctx.platform;
  const at = (...names) => path.join(ctx.paths.ovHome, ...names);
  if (kept) {
    return anyIntegrationLeft(ctx, targets.map((sel) => sel.publicId)) || !ctx.exists(ctx.paths.sharedRuntime) ? [] : [ctx.paths.sharedRuntime];
  }
  return [
    ctx.paths.agentIntegrations,
    ...[ctx.paths.bundleDir].filter((dir) => ctx.exists(path.join(dir, ARCHIVE_MARKER))),
    // The Claude Code marketplace earlier installers generated, and the package a checkout install packs for dsh.
    at("marketplaces", "openviking-claude"),
    at("dsh-memory-plugin"),
    // `replaced` holds the user's own copies of skills an install took over.
    ...HARNESSES.map((spec) => at(`${spec.id}-skill-ownership`)).filter((dir) => !ctx.exists(path.join(dir, "replaced"))),
    // Written by the plugins: hook, recall and status line state.
    at("hook-state"), at("state"), at("codex-plugin-state"), at("pi-recall-ledger"), at("last_inject.md"),
  ].filter((file) => ctx.exists(file));
}

/** For a host's planUninstall: `edited` files lose only our entries, `deleted` go; paths that do not exist are left out. */
export function planRemoval(ctx, sel, { edited = [], deleted = [], commands = [] }) {
  const present = (files) => files.filter((file) => ctx.exists(file));
  const add = (label, paths, lines = []) => {
    if (paths.length || lines.length) ctx.plan({ harness: sel.id, label, paths, commands: lines });
  };
  add(`${sel.label} (${ctx.t("OpenViking entries only", "仅 OpenViking 条目")})`, present(edited));
  add(sel.label, present(deleted), commands);
}

/** `installed`: every Selection of this computer OpenViking is in; `elsewhere`: it is also where none of them looks. Returns the exit code. */
export async function runUninstall(ctx, run, { selections, installed, elsewhere, moduleFor }) {
  const { t } = ctx;
  run.stage = "review";
  const targets = selections.filter((sel) => installed.some(sameSelection(sel)));
  // The ov CLI uses none of the plugins' files.
  const kept = elsewhere || installed.some((sel) => sel.id !== "cli" && !selections.some(sameSelection(sel)));
  for (const sel of selections) {
    if (!targets.includes(sel)) ctx.info(`${t("OpenViking is not installed in", "未安装 OpenViking：")} ${sel.label}`);
  }
  const leftovers = uninstallLeftovers(ctx, targets, kept);
  if (!targets.length && !leftovers.length) return 0;
  printUninstallPlan(ctx, run, await collectPlan(ctx, targets, moduleFor, "planUninstall"), leftovers);
  await confirmPlan(ctx);
  ctx.confirm();

  const failed = [];
  for (const sel of targets) {
    run.stage = `uninstall ${sel.publicId}`;
    let result;
    try {
      result = await moduleFor(sel).uninstall(ctx, sel);
    } catch (error) {
      if (error instanceof InstallerExit) throw error;
      ctx.error(`${sel.label}: ${error?.message || String(error)}`);
      result = { status: "failed" };
    }
    if (result.fatal) throw new StepFailure(run.stage);
    if (result.status === "failed") failed.push({ sel, manual: result.manual });
  }
  if (failed.length) {
    // What is shared stays for the next run.
    printManualUninstalls(ctx, failed);
    return 1;
  }
  run.stage = "shared files";
  for (const file of leftovers) ctx.remove(file);
  return 0;
}
