/**
 * Async write-path helper for hook-based memory plugins.
 *
 * When `cfg.writePathAsync` is true and we're not already the worker, we:
 *   1. Drain the parent's stdin (the hook payload)
 *   2. Spawn a detached clone of ourselves with env OV_HOOK_WORKER=1
 *   3. Once it has started, emit the harness-specific approve/no-op response
 *   4. Feed the drained payload to the worker's stdin, unref, and exit
 *
 * The worker re-enters the same script, maybeDetach returns false (because
 * OV_HOOK_WORKER=1), and the hook's normal synchronous code path reads its
 * own stdin and runs the OV HTTP work with nobody waiting.
 *
 * Call this BEFORE the hook reads stdin itself. When it returns true, the
 * caller must `return` out of main() immediately.
 */

import { spawn } from "node:child_process";

import { decodeHookInput } from "./hook-io.mjs";

const WORKER_ENV = "OV_HOOK_WORKER";

/**
 * How the worker is started. `windowsHide` keeps Windows from opening a
 * console window for it on every turn: a detached child otherwise gets its
 * own console (https://nodejs.org/api/child_process.html#optionsdetached),
 * and libuv adds CREATE_NO_WINDOW only when no stdio is inherited, which
 * holds here (libuv src/win/process.c). It is ignored elsewhere.
 *
 * On Windows the worker stays in its hook's job object: Node has no
 * breakaway flag. A host that closes a kill-on-close job when the hook exits
 * ends the write with it; OPENVIKING_WRITE_PATH_ASYNC=0 makes those writes
 * synchronous.
 */
export function workerSpawnOptions(env = process.env) {
  return {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
    env: { ...env, [WORKER_ENV]: "1" },
  };
}

export async function maybeDetach(cfg, { approve, spawnImpl = spawn }) {
  if (!cfg.writePathAsync) return false;
  if (process.env[WORKER_ENV] === "1") return false;

  // Drain parent stdin so we can forward to the worker.
  let raw;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks);
  } catch {
    // stdin read failed - let the synchronous path handle it.
    return false;
  }

  let child;
  try {
    child = spawnImpl(process.execPath, [process.argv[1]], workerSpawnOptions());
  } catch {
    // spawn failed - fall through to sync mode, but we've already drained
    // stdin so hand the payload back via env var path below.
    process.env.OPENVIKING_HOOK_STDIN_CACHE = raw.toString();
    return false;
  }

  // A worker that fails to start reports it as an `error` event instead of a
  // `spawn` event. Learn which before answering, so the payload is written
  // here when there is no worker to hand it to.
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
  const started = await new Promise((resolve) => {
    child.once("spawn", () => resolve(true));
    child.once("error", () => resolve(false));
  });
  if (!started) {
    process.env.OPENVIKING_HOOK_STDIN_CACHE = raw.toString();
    return false;
  }

  // Approve first, then write to the detached child. Ordering matters for
  // harnesses that read stdout before waiting for the hook process to exit.
  approve();

  try {
    child.stdin.write(raw);
    child.stdin.end();
  } catch { /* worker may have already exited; nothing useful to recover */ }
  child.unref();
  return true;
}

/**
 * Fallback stdin reader used when the async path drained stdin but spawn
 * failed; hooks should call this instead of reading stdin directly when
 * possible so the sync fallback still works after a failed detach.
 */
export async function readHookStdin() {
  if (process.env.OPENVIKING_HOOK_STDIN_CACHE) {
    const cached = process.env.OPENVIKING_HOOK_STDIN_CACHE;
    delete process.env.OPENVIKING_HOOK_STDIN_CACHE;
    return decodeHookInput(cached);
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return decodeHookInput(Buffer.concat(chunks));
}
