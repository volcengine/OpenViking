import host from "./host.mjs";
import { toolCall } from "./shared/flow/index.mjs";

const payloadOf = exec => ({ tool: { name: exec.name, arguments: exec.arguments } });

export function createUriGuards(getPolicy = () => "normal") {
  async function guard(exec, next) {
    if (getPolicy(exec.agent?.session) === "off") return next();
    const output = toolCall(host, payloadOf(exec));
    return output.deny ? host.emit("tools/pre-execute", output) : next();
  }

  // Delegates first so a later listener's block or content replacement survives;
  // the notice only rides along as one more context.
  async function notice(exec, _result, next) {
    if (getPolicy(exec.agent?.session) === "off") return next();
    const payload = payloadOf(exec);
    const output = toolCall(host, payload);
    if (!output.notice) return next();
    const decision = await next();
    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), host.emit("tools/post-execute", output, payload)],
    };
  }

  return { guardVikingUri: guard, noticeVikingUri: notice };
}

const defaultGuards = createUriGuards();
export const guardVikingUri = defaultGuards.guardVikingUri;
export const noticeVikingUri = defaultGuards.noticeVikingUri;
