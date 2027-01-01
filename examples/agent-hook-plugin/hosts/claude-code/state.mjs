/**
 * Small JSON snapshots under `<OPENVIKING_HOME>/state/` that the statusline,
 * `/ov` and the MCP proxy read. Written atomically (temp file + rename); a
 * snapshot older than `maxAgeMs` reads as null.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomicSync } from "../../lib/atomic-write.mjs";
import { ovHome } from "../../lib/home.mjs";

export const OV_HOME = ovHome();
export const STATE_DIR = join(OV_HOME, "state");

export function statePath(name) {
  return join(STATE_DIR, name);
}

export function writeJsonState(name, payload) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
  } catch { /* the write below fails instead */ }
  const target = statePath(name);
  try {
    writeFileAtomicSync(target, JSON.stringify({ ...payload, ts: payload?.ts ?? Date.now() }));
  } catch { /* best effort */ }
}

export function readJsonState(name, { maxAgeMs } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath(name), "utf-8"));
  } catch {
    return null;
  }
  if (maxAgeMs && typeof parsed?.ts === "number" && Date.now() - parsed.ts > maxAgeMs) return null;
  return parsed;
}
