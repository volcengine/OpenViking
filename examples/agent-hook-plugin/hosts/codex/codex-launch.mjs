import { spawn } from "node:child_process";

import { isCliAvailable, launchArgv, resolveCliLaunch } from "../../lib/cli-launch.mjs";

/**
 * Resolve a launch target for the Codex CLI.
 *
 * npm installs on Windows put a POSIX `codex` shim, `codex.cmd`, and the
 * package's JavaScript entry point beside each other. `spawn("codex")` may
 * select the POSIX shim and fail with EPERM, so lib/cli-launch.mjs prefers an
 * executable, then starts the JavaScript entry point through the current Node
 * runtime, and never goes through a shell string.
 *
 * Returns cli-launch's launch object; `kind: "missing"` keeps the bare
 * `codex`, so the caller sees the normal spawn error and keeps the
 * deterministic recall fallback.
 */
export function resolveCodexLaunch(options = {}) {
  return resolveCliLaunch("codex", options);
}

export function trySpawnCodex(args, options, {
  spawnImpl = spawn,
  resolveLaunch = resolveCodexLaunch,
} = {}) {
  const launch = resolveLaunch();
  const argv = launchArgv(launch, args);
  try {
    return {
      ...launch,
      child: spawnImpl(argv.command, argv.args, {
        windowsHide: true,
        ...options,
        windowsVerbatimArguments: argv.windowsVerbatimArguments,
      }),
      error: null,
    };
  } catch (error) {
    return { ...launch, child: null, error };
  }
}

/** Check the executable without starting a model or a CLI subprocess. */
export function isCodexAvailable(options = {}) {
  return isCliAvailable("codex", options);
}
