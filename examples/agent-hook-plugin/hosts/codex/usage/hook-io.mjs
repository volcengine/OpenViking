import { decodeHookInput, stringifyHookJson } from "../../../lib/hook-io.mjs";

export async function readHookInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = decodeHookInput(Buffer.concat(chunks));
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

export function output(value = {}) {
  process.stdout.write(`${stringifyHookJson(value)}\n`);
}

// Import logging only on failure. A broken config, logger, or debug destination
// must not turn this optional observer into a failed memory hook.
async function logFailure(stage) {
  try {
    const { loadAgentHookConfig } = await import("../../../lib/agent-hook-runtime.mjs");
    const { createLogger } = await import("../../../lib/debug-log.mjs");
    createLogger(`usage-${stage}`, loadAgentHookConfig("codex")).log("failure", {
      reason: "usage bookkeeping failed; OpenViking hooks are unaffected",
    });
  } catch { /* debug reporting is best effort too */ }
}

export async function runHook(fn, stage = "hook") {
  try {
    const input = await readHookInput();
    output((await fn(input)) || {});
  } catch {
    // Never log input, source bodies, or exception text: they may contain secrets.
    await logFailure(stage);
    output({});
  }
}
