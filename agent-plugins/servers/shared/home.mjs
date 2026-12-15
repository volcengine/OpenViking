// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
/**
 * The user's home and the OpenViking home, resolved one way for every hook,
 * proxy and doctor.
 *
 * On Windows the home is `USERPROFILE`, never `HOME`: `os.homedir()` reads
 * `USERPROFILE` there (https://nodejs.org/api/os.html#oshomedir) and so does
 * every host, while a `HOME` set by Git Bash, MSYS or a corporate profile
 * points somewhere else. On macOS and Linux it stays `HOME`, as before.
 *
 * `env` and `platform` are parameters so tests can resolve a Windows home on
 * Linux.
 */

import { homedir } from "node:os";
import path from "node:path";

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** The user's home directory. */
export function userHome(env = process.env, platform = process.platform) {
  const fromEnv = platform === "win32" ? nonEmpty(env.USERPROFILE) : nonEmpty(env.HOME);
  return fromEnv || homedir();
}

/**
 * Replace a leading `~` with the home: `~`, `~/x`, and on Windows also `~\x`.
 * Anything else comes back unchanged; nothing is resolved here.
 */
export function expandHome(value, env = process.env, platform = process.platform) {
  const raw = String(value ?? "");
  const pattern = platform === "win32" ? /^~(?=$|[\\/])/u : /^~(?=$|\/)/u;
  return pattern.test(raw) ? raw.replace(pattern, () => userHome(env, platform)) : raw;
}

/** `~/.openviking` under the user's home, for files that never followed OPENVIKING_HOME. */
export function userOvDir(env = process.env, platform = process.platform) {
  const flavour = platform === "win32" ? path.win32 : path.posix;
  return flavour.join(userHome(env, platform), ".openviking");
}

/** `OPENVIKING_HOME` with `~` expanded, else `~/.openviking`. */
export function ovHome(env = process.env, platform = process.platform) {
  const explicit = nonEmpty(env.OPENVIKING_HOME);
  return explicit ? expandHome(explicit, env, platform) : userOvDir(env, platform);
}
