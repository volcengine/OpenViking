import { extractTextFromContent } from "./shared/capture-utils.mjs";
import { resumeTurns } from "./shared/flow/turns.mjs";

/** Hermes supplies the completed turn in canonical OpenAI format. */
export function decode({ payload = {}, cursor }) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const turns = messages.flatMap((message, index) => {
    if (!message || !["user", "assistant", "tool"].includes(message.role)) return [];
    const peer = message.role === "user" ? message.sender_peer ?? payload.sender
      : message.role === "assistant" ? payload.agent : "";
    return [{
      role: message.role,
      content: extractTextFromContent(message.content),
      payload: message,
      turnId: payload.message_ids?.[index] ?? (payload.message_start == null
        ? `${payload.event_id}:${index}` : String(payload.message_start + index)),
      ...(peer ? { peer } : {}),
      ...(message.created_at ? { createdAt: message.created_at } : {}),
    }];
  });
  return { ...resumeTurns(turns, cursor), inlineImages: true };
}
