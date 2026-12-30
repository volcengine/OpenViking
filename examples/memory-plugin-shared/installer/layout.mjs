// The installer imports its helpers by relative path, so every copy of it (the repository, the unpacked
// installer.zip) keeps the layout of the repository's examples/ directory. ENGINE_FILES lists what the zip holds.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE_MARKER = ".openviking-installer";
export const ZIP_TOP_DIR = "openviking-installer";
export const ENTRY = "memory-plugin-shared/installer/install.mjs";

/** What an engine copy holds, relative to the engine root: directories end in `/`. */
export const ENGINE_FILES = Object.freeze([
  "memory-plugin-shared/installer/",
  "memory-plugin-shared/lib/install/",
  "agent-hook-plugin/lib/atomic-write.mjs",
  "agent-hook-plugin/lib/cli-launch.mjs",
  "agent-hook-plugin/lib/managed-services.mjs",
]);
const EXCLUDED = [/\.test\.mjs$/u, /(^|\/)fixtures\//u, /(^|\/)node_modules\//u, /(^|\/)\.git\//u];

export function engineRoot(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..", "..");
}

/** kind: checkout = the repository (dev mode), zip = an unpacked installer.zip (marker present), tree = any other copy. */
export function locateEngine(root = engineRoot(), { exists = fs.existsSync, isDirectory = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
} } = {}) {
  // A linked worktree keeps `.git` as a file, so test for existence.
  if (exists(path.join(root, "..", ".git")) && isDirectory(path.join(root, "agent-hook-plugin", ".claude-plugin"))) {
    return { root, kind: "checkout", checkoutDir: path.resolve(root, "..") };
  }
  if (exists(path.join(root, ENGINE_MARKER))) return { root, kind: "zip", checkoutDir: null };
  return { root, kind: "tree", checkoutDir: null };
}

export function listEngineFiles(root = engineRoot()) {
  const out = [];
  const visit = (relative) => {
    const full = path.join(root, ...relative.split("/"));
    let stat;
    try { stat = fs.statSync(full); } catch { return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full)) visit(`${relative.replace(/\/$/u, "")}/${name}`);
    } else if (!EXCLUDED.some((pattern) => pattern.test(relative))) {
      out.push(relative);
    }
  };
  for (const entry of ENGINE_FILES) visit(entry.replace(/\/$/u, ""));
  return out.sort();
}

/** The marker's content: what a launcher checks before running the entry. */
export function markerContent(version) {
  return `${JSON.stringify({ schema: 1, name: "openviking-installer", version, entry: ENTRY })}\n`;
}
