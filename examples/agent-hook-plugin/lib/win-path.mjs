/**
 * One spelling per directory on Windows, for ids derived from a cwd.
 *
 * VS Code-family hosts may send `c:\work\app` while the MCP proxy's
 * `process.cwd()` says `C:\work\app`. Hashed or sanitized, those become two
 * session ids and two workspace peers for one folder. JS `realpathSync` keeps
 * the input's case; `realpathSync.native` asks Windows
 * (`GetFinalPathNameByHandleW`, libuv src/win/fs.c) and returns the stored
 * case, with an upper-case drive letter.
 *
 * Everywhere else the path comes back unchanged: macOS and Linux behave as
 * before. `platform` and `realpath` are parameters so Linux tests can run the
 * Windows branch.
 */

import { realpathSync } from "node:fs";

function defaultNativeRealpath(value) {
  return realpathSync.native(value);
}

/** `c:\x` → `C:\x`; any other string unchanged. */
export function upperDriveLetter(value) {
  return String(value ?? "").replace(/^([a-z]):/u, (_, letter) => `${letter.toUpperCase()}:`);
}

/**
 * The native realpath of a Windows path, kept on the drive it was given on.
 * A mapped network drive resolves to its `\\server\share` target and a
 * `subst` drive to the folder behind it (libuv src/win/fs.c,
 * fs__realpath_handle); the drive letter is the spelling the user and the
 * host work with, so the input stands then. Throws when the path does not
 * resolve.
 */
export function windowsRealpath(value, realpath = defaultNativeRealpath) {
  let resolved = realpath(value);
  // realpath.native may answer with the `\\?\` long-path prefix.
  if (resolved.startsWith("\\\\?\\") && /^[A-Za-z]:/u.test(resolved.slice(4))) resolved = resolved.slice(4);
  const drive = /^[A-Za-z]:/u.exec(value)?.[0];
  if (drive && resolved.slice(0, 2).toUpperCase() !== drive.toUpperCase()) return value;
  return resolved;
}

/**
 * The canonical spelling of a cwd on win32: the native realpath when the
 * directory exists, and an upper-case drive letter in any case. "" stays "".
 */
export function canonicalCwd(value, { platform = process.platform, realpath = defaultNativeRealpath } = {}) {
  const raw = String(value ?? "");
  if (platform !== "win32" || !raw) return raw;
  let resolved = raw;
  try {
    resolved = windowsRealpath(raw, realpath);
  } catch { /* a directory that is gone keeps the spelling it was given */ }
  return upperDriveLetter(resolved);
}

/** Path equality the way the OS sees it: case-insensitive on win32. */
export function samePath(a, b, platform = process.platform) {
  if (platform !== "win32") return String(a) === String(b);
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** Whether `child` is `parent` or inside it, case-insensitive on win32. */
export function isWithin(child, parent, platform = process.platform) {
  const sep = platform === "win32" ? "\\" : "/";
  const fold = (p) => (platform === "win32" ? String(p).replaceAll("/", "\\").toLowerCase() : String(p));
  const c = fold(child);
  const p = fold(parent).replace(/[\\/]+$/u, "");
  return c === p || c.startsWith(`${p}${sep}`);
}
