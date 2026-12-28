/**
 * Run a hook process: argv[2] is the event, stdin is the JSON payload.
 * A detached worker re-enters argv[1] with the event and host in its environment.
 * Process-only dependencies stay here, outside flow/index.mjs's import closure.
 */
import { createAgentLogger, loadAgentHookConfig } from "../agent-hook-runtime.mjs";
import { maybeDetach, readHookStdin } from "../async-writer.mjs";
import { stringifyHookJson } from "../hook-io.mjs";
import { mayDetach, runStage } from "./index.mjs";

export async function runHookProcess(host) {
  const event = process.argv[2] || process.env.OPENVIKING_HOOK_EVENT || "";
  process.env.OPENVIKING_HOOK_EVENT = event;
  process.env.OPENVIKING_HOOK_SOURCE = host.id;
  let answered = false;
  function answer(output = {}, payload = {}) {
    if (answered) return;
    answered = true;
    const value = host.emit(event, output, payload);
    if (typeof value === "string") process.stdout.write(`${value}\n`);
    // Non-ASCII as \uXXXX: the same JSON, whatever code page the host decodes with.
    else if (value) process.stdout.write(`${stringifyHookJson(value)}\n`);
  }

  async function main() {
    const cfg = loadAgentHookConfig(host.id, undefined, host.config);
    // The write path answers before it works, so the worker is started while
    // stdin is still unread.
    const detach = mayDetach(host, event, cfg);
    const detachCfg = detach === "always" ? { ...cfg, writePathAsync: true } : cfg;
    if (detach && await maybeDetach(detachCfg, { approve: () => answer() })) return;
    let payload;
    try {
      payload = JSON.parse(await readHookStdin() || "{}");
    } catch {
      payload = {};
    }
    if (!payload || typeof payload !== "object") payload = {};
    try {
      answer(await runStage(host, event, payload, { detached: process.env.OV_HOOK_WORKER === "1" }), payload);
    } catch (error) {
      createAgentLogger(host.id, event, cfg).logError("uncaught", error);
      answer({}, payload);
    }
  }

  await main();
}
