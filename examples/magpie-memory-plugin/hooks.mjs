import { recallRequest, captureResponse } from "./runtime.mjs";
import { loadConfig } from "./config.mjs";

export async function onRequest(body, ctx) {
  if (ctx.options?.memoryEnabled === false) { ctx.report?.("skipped", 0); return; }
  return recallRequest(body, ctx);
}

export async function onResponse(reply, ctx) {
  if (ctx.options?.memoryEnabled === false || !ctx.state?.capture) return;
  try { await captureResponse(reply, ctx, () => loadConfig(process.env, ctx.state.capture.options || ctx.options || {})); }
  catch { /* Flow retains unsettled writes; the next full history catches up. */ }
}
