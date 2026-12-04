import { createHash } from "node:crypto";
import { peerId } from "./identity.mjs";
import { resumeTurns } from "./shared/flow/turns.mjs";

// These envelopes belong to OpenClaw, not to the common message sanitizer.
export function cleanText(value) {
  return String(value || "")
    .replace(/^System:\s*\[.*?\]\s*Compacted\s*/i, "")
    .replace(/Sender\s*\([^)]*\)\s*:\s*```[\s\S]*?```/gi, "")
    .replace(/^\s*(?!\[\[)\[(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+)?(?:\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{2,4})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{1,2}(?::\d{2})?)?(?:\s*[A-Z]{1,5}(?:[+-]\d{1,2})?)?)?\s*\]\s*/i, "")
    .trim();
}

export function decode({ cursor, payload = {}, cfg = {} }) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  // afterTurn has no admission key. The transcript prefix distinguishes repeated
  // identical messages, while a retry of the same runner result keeps its ids.
  const prefix = payload.advancementKey || createHash("sha256").update(JSON.stringify(messages)).digest("hex");
  const all = messages.flatMap((message, index) => {
    if (!message || !["user", "assistant", "toolResult", "tool"].includes(message.role)) return [];
    const role = message.role === "toolResult" ? "tool" : message.role;
    const content = typeof message.content === "string" ? cleanText(message.content)
      : Array.isArray(message.content) ? message.content.map((block) => block?.type === "text" ? { ...block, text: cleanText(block.text) } : block) : [];
    const text = typeof content === "string" ? content : content.filter((block) => block?.type === "text").map((block) => block.text).join("\n");
    const peer = cfg.peer_role === "sender" && role === "user" ? peerId(message.__openclaw?.senderId, cfg.peer_prefix)
      : cfg.peer_role === "assistant" && role === "assistant" ? payload.peer : "";
    return [{
      role, content: text, turnId: `${prefix}#${index}`,
      ...(peer ? { peer } : {}),
      // Preserve native toolCall/toolResult shapes for the shared part builder.
      payload: { ...message, role: message.role, content },
    }];
  });
  return resumeTurns(all, cursor);
}
