import fs from "node:fs";

// Kept from the bash installer: Antigravity validates before CodeBuddy and Qoder although it installs after them.
export const VALIDATION_ORDER = Object.freeze([
  "claude", "codex", "cursor", "trae", "trae-cn", "zcode", "copilot", "kimicode", "antigravity",
  "codebuddy", "qoder", "opencode", "pi", "dsh", "dsh-desktop", "cli",
]);

const validationRank = (sel) => {
  const rank = VALIDATION_ORDER.indexOf(sel.id);
  return rank === -1 ? VALIDATION_ORDER.length : rank;
};

/**
 * A host whose install left its files as they were (a held directory, a config file to fix or close first) and said
 * so under Not done. Validation then does not judge what was there before, which an older installer may have left
 * incomplete, and the run does not fail on it.
 */
export function leaveUnchanged(ctx, id) {
  ctx.state.leftUnchanged = new Set([...(ctx.state.leftUnchanged || []), id]);
}

export async function validateInstall(ctx, run, selections, moduleFor) {
  const { t } = ctx;
  run.stepHeading(t("Validation", "安装校验"));
  let ok = true;
  let agentFatal = false;
  // A stable sort: the bins of one perBin harness stay in their order.
  for (const sel of [...selections].sort((a, b) => validationRank(a) - validationRank(b))) {
    if (ctx.state.leftUnchanged?.has(sel.id)) {
      ctx.warn(`${sel.id}: ${t("not configured; see Not done", "未配置；见“未完成”")}`);
      ok = false;
      continue;
    }
    const result = await moduleFor(sel).validate(ctx, sel);
    if (!result || result.level === "ok") continue;
    ok = false;
    if (result.agentFatal) agentFatal = true;
  }
  // A checkout also runs the marketplace tests.
  const root = ctx.bundle?.root;
  if (root && ctx.bundle.mode === "dev") {
    const { path } = ctx.platform;
    const claudeTest = path.join(root, "agent-hook-plugin", "hosts", "claude-code", "marketplace.test.mjs");
    // Only a main checkout: a linked worktree (where .git is a file) skips them.
    if (fs.existsSync(claudeTest) && ctx.platform.probe.isDirectory(path.join(root, "..", ".git"))) {
      const codexTest = path.join(root, "agent-hook-plugin", "hosts", "codex", "marketplace.test.mjs");
      const result = await ctx.runCli(ctx.platform.execPath, ["--test", claudeTest, codexTest], { timeoutMs: 600_000 });
      run.io.stdout.write(result.stdout);
      run.io.stderr.write(result.stderr);
      if (result.status !== 0) ok = false;
    }
  }
  if (agentFatal) {
    ctx.error(t("Installation validation failed. No success result will be reported.", "安装校验失败，不会报告安装成功。"));
  } else if (!ok) {
    ctx.warn(t("Validation reported issues — the install may still work; check the messages above.", "校验发现问题——安装可能仍然可用，请检查上方输出。"));
  }
  return { ok, agentFatal };
}
