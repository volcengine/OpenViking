// Steps throw these instead of calling process.exit, so a test can run a step in-process and see the exit code.

/**
 * Stop the run with this exit code; `message` (already localized) is printed as an error when set.
 * `usage: true` prints the usage text after it; `quiet: true` means the message was printed already.
 */
export class InstallerExit extends Error {
  constructor(code, message = "", { usage = false, quiet = false } = {}) {
    super(message || `exit ${code}`);
    this.name = "InstallerExit";
    this.exitCode = code;
    this.userMessage = message;
    this.usage = usage;
    this.quiet = quiet;
  }
}

/** A step failed: the run stops with the "stopped unexpectedly" report. */
export class StepFailure extends Error {
  constructor(where, detail = "", status = 1) {
    super(`${where}${detail ? `: ${detail}` : ""}`);
    this.name = "StepFailure";
    this.where = where;
    this.detail = detail;
    this.exitCode = status;
  }
}

/** Cancel at a prompt: say what stays, then exit 0. A Node.js the Windows launcher installed stays installed. */
export function cancelRun(ctx) {
  const { t, platform } = ctx;
  const nodeDir = platform.isWindows && platform.getEnv("OPENVIKING_NODE_SOURCE") ? platform.path.dirname(platform.execPath) : "";
  ctx.info(nodeDir
    ? t(`Cancelled; nothing else was changed (Node.js was installed in ${nodeDir}).`, `已取消，除已安装的 Node.js（${nodeDir}）外未做其他修改。`)
    : t("Cancelled; nothing was changed.", "已取消，未做任何修改。"));
  throw new InstallerExit(0, "", { quiet: true });
}
