import { isDoubleQuoteSafe, powershellArg } from "../lib/install/registrations.mjs";
import { installSite } from "./bundle.mjs";
import { WINDOWS_LAUNCHER_URL } from "./catalog.mjs";

/**
 * A path as a command the user can paste. POSIX: `~`-shortened. win32: PowerShell does not expand `~` in a
 * native argument but does expand `$` and the backtick inside double quotes, so a profile path is written as
 * "$env:USERPROFILE\..." when the rest is safe there, any other path as a single-quoted literal.
 */
export function commandPath(platform, file) {
  if (!platform.isWindows) return platform.shortPath(file);
  const short = platform.shortPath(file);
  if (short === "~") return '"$env:USERPROFILE"';
  const rest = short.startsWith("~\\") ? short.slice(2) : null;
  if (rest !== null && isDoubleQuoteSafe(rest)) return `"$env:USERPROFILE\\${rest}"`;
  return powershellArg(file);
}

export function nodeCommand(platform, script) {
  return `node ${commandPath(platform, script)}`;
}

/** The published launcher for this OS; callers append the flags. */
export function installCommand(platform, installSiteUrl) {
  if (!platform.isWindows) return `curl -fsSL ${installSiteUrl}/install | bash -s --`;
  return `& ([scriptblock]::Create((irm ${WINDOWS_LAUNCHER_URL})))`;
}

export function uninstallCommand(ctx, harness) {
  const base = ctx.state?.installCommand || installCommand(ctx.platform, installSite(ctx.platform));
  return `${base} --uninstall --yes --harness ${harness}`;
}
