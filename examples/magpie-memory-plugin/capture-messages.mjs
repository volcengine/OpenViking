import { codexContext, paseoNotificationContext } from "./conversation.mjs";

/** Protocol normalization only. The flow owns filtering, OV parts and peer. */
export function captureMessages(messages, protocol) {
  const out = [], calls = new Set(), results = new Set(), geminiCalls = new Map();
  for (const [index, raw] of messages.entries()) {
    if (!raw || codexContext(raw, protocol) || paseoNotificationContext(raw, protocol) || ["system", "developer"].includes(raw.role)) continue;
    let message = raw;
    if (protocol === "chat") {
      if (raw.function_call || raw.role === "function") return null;
      if (raw.tool_calls) message = { role: raw.role, content: [
        ...(typeof raw.content === "string" ? [{ type: "text", text: raw.content }] : raw.content || []),
        ...raw.tool_calls.map((call) => ({ type: "tool_use", id: call.id, name: call.function?.name, input: call.function?.arguments })),
      ] };
      else if (raw.role === "tool") message = { role: "user", content: [{ type: "tool_result", tool_use_id: raw.tool_call_id, content: raw.content }] };
    }
    if (protocol === "responses") {
      if (raw.type === "function_call") message = { role: "assistant", content: [{ type: "tool_use", id: raw.call_id, name: raw.name, input: raw.arguments }] };
      if (raw.type === "function_call_output") message = { role: "user", content: [{ type: "tool_result", tool_use_id: raw.call_id, content: raw.output }] };
    }
    if (protocol === "gemini") {
      let ambiguous = false;
      message = { role: raw.role === "model" ? "assistant" : raw.role, content: (raw.parts || []).flatMap((part, i) => {
        if (part.thought) return [];
        if (part.functionCall) {
          const call = part.functionCall;
          if (!call.id && geminiCalls.has(call.name)) ambiguous = true;
          const id = call.id || `gemini-${index}-${i}`;
          geminiCalls.set(call.name, id);
          return [{ type: "tool_use", id, name: call.name, input: call.args }];
        }
        if (part.functionResponse) {
          const result = part.functionResponse;
          const id = result.id || geminiCalls.get(result.name);
          geminiCalls.delete(result.name);
          return [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(result.response) }];
        }
        return typeof part.text === "string" ? [{ type: "text", text: part.text }] : [];
      }) };
      if (ambiguous) return null;
    }
    if (!["assistant", "user"].includes(message.role)) continue;
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part?.type === "tool_use") {
        if (!part.id) return null;
        calls.add(part.id);
      } else if (part?.type === "tool_result") {
        if (!part.tool_use_id) return null;
        results.add(part.tool_use_id);
      }
    }
    out.push(message);
  }
  if ([...calls].some((id) => !results.has(id)) || [...results].some((id) => !calls.has(id))) return null;
  return out;
}

export function completedReply(reply, protocol) {
  if (!reply || typeof reply !== "object") return null;
  if (protocol === "chat") {
    const choice = reply.choices?.[0];
    return choice?.finish_reason === "stop" && choice.message?.role === "assistant" && choice.message?.content?.length
      && !choice.message.tool_calls?.length && !choice.message.function_call ? [choice.message] : null;
  }
  if (protocol === "anthropic") {
    return ["end_turn", "stop_sequence"].includes(reply.stop_reason) && reply.content?.some((p) => p.type === "text" && p.text?.trim()) && !reply.content.some((p) => p.type === "tool_use")
      ? [{ role: "assistant", content: reply.content }] : null;
  }
  if (protocol === "responses") {
    return reply.status === "completed" && Array.isArray(reply.output)
      && reply.output.some((p) => p.role === "assistant" && p.content?.some((part) => part.type === "output_text" && part.text?.trim()))
      && !reply.output.some((p) => p.type === "function_call") ? reply.output : null;
  }
  if (protocol === "gemini") {
    const candidate = reply.candidates?.[0];
    return candidate?.finishReason === "STOP" && candidate.content?.parts?.some((p) => !p.thought && p.text?.trim())
      && !candidate.content.parts.some((p) => p.functionCall) ? [candidate.content] : null;
  }
  return null;
}
