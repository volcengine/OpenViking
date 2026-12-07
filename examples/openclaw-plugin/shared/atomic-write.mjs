// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
/**
 * Replace a file atomically: write a temp file beside it, then rename it over
 * the target.
 *
 * The temp name carries the pid and a random suffix, so two hooks writing the
 * same state file never share a temp file.
 *
 * On Windows rename is `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` (libuv
 * src/win/fs.c), which fails with EPERM, EACCES or EBUSY while another
 * process (the statusline, the MCP proxy, an antivirus scanner) has the
 * target open. graceful-fs retries exactly those codes on win32 for the same
 * reason (graceful-fs/polyfills.js). Here the retry is short, about a second,
 * because a hook runs inside its host's timeout.
 *
 * `platform`, `fs` and `sleep` are parameters so the retry is testable on Linux.
 */

import { randomBytes } from "node:crypto";
import * as fsAsync from "node:fs/promises";
import * as fsSync from "node:fs";

const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_DELAYS_MS = [10, 20, 40, 60, 80, 100, 120, 150, 180, 200];

function tempName(file) {
  return `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
}

function isTransient(error, platform) {
  return platform === "win32" && TRANSIENT.has(error?.code);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write `data` to `file` atomically. Throws the last error when the rename
 * keeps failing; the temp file is removed either way.
 */
export async function writeFileAtomic(file, data, {
  mode,
  encoding = "utf8",
  platform = process.platform,
  fs = fsAsync,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const tmp = tempName(file);
  try {
    await fs.writeFile(tmp, data, mode === undefined ? { encoding } : { encoding, mode });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(tmp, file);
        return;
      } catch (error) {
        if (!isTransient(error, platform) || attempt >= RETRY_DELAYS_MS.length) throw error;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** The synchronous form of writeFileAtomic, for callers that cannot await. */
export function writeFileAtomicSync(file, data, {
  mode,
  encoding = "utf8",
  platform = process.platform,
  fs = fsSync,
  sleep = sleepSync,
} = {}) {
  const tmp = tempName(file);
  try {
    fs.writeFileSync(tmp, data, mode === undefined ? { encoding } : { encoding, mode });
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (error) {
        if (!isTransient(error, platform) || attempt >= RETRY_DELAYS_MS.length) throw error;
        sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to clean */ }
    throw error;
  }
}
