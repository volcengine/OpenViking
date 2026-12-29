import { extractTextFromPayload } from "./shared/capture-utils.mjs";

export const OPENVIKING_PLUGIN_SOURCE = "openviking-memory";
export const OPENVIKING_PLUGIN_KIND = `plugin:${OPENVIKING_PLUGIN_SOURCE}`;

const IMAGE_BLOCK = /^```ov-images[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;

export function displayIds(text) {
  const blocks = [...text.matchAll(IMAGE_BLOCK)];
  if (blocks.length !== 1 || text.slice(blocks[0].index + blocks[0][0].length).trim()) return [];
  try {
    const ids = JSON.parse(blocks[0][1]);
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string"))] : [];
  } catch {
    return [];
  }
}

// Tool names kept for results that arrive after their call.
const KEEP_TOOL_NAMES = 200;

export function isSyntheticUserMessage(message) {
  const kind = message?.source?.kind;
  if (kind === "plugin") return true;
  if (typeof kind === "string" && kind.startsWith("plugin:")) return true;
  // DSH's v4 migration gives first-party context producers their own kinds
  // (for example, "time-context") instead of the retired plugin wrapper.
  return message?.role === "user"
    && typeof kind === "string"
    && kind !== "user"
    && kind !== "tool";
}

// Recall queries use only what the user typed. Injected context (time-context,
// job notices, other plugins' blocks, our own recall) and tool results would
// otherwise trigger recall on their own and pollute the query text.
function isUserInput(message) {
  if (!message || message.role !== "user") return false;
  if (message.source?.kind === "tool") return false;
  return !isSyntheticUserMessage(message);
}

export function promptText(messages) {
  return (messages || [])
    .filter(isUserInput)
    .map(message => extractTextFromPayload(message))
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function eventMessage(event) {
  if (event?.type === "user/message") return event.data;
  if (event?.type === "assistant/message" || event?.type === "tool/result") return event.data?.message;
  return null;
}

/**
 * DSH pushes one session event at a time and keeps no transcript a plugin can
 * read, so a capture's turn is the event in the payload. The cursor only holds
 * the tool names a later result needs.
 *
 * @param {import("./shared/flow/host.d.mts").DecodeInput} input
 */
export function decode({ cursor, payload = {}, cfg = {} }) {
  const known = cursor && typeof cursor.toolNames === "object" && cursor.toolNames ? cursor.toolNames : {};
  const toolNames = { ...known };
  const event = payload.event;
  const done = turns => ({
    turns,
    toolNames: known,
    cursorAfter: () => ({ toolNames: Object.fromEntries(Object.entries(toolNames).slice(-KEEP_TOOL_NAMES)) }),
  });
  const tools = cfg.captureToolResults === true;

  if (event?.type === "tool/call") {
    if (!tools) return done([]);
    toolNames[String(event.data?.callId)] = event.data?.name;
    // Nothing to send; the turn only settles the cursor that keeps the name.
    return done([{ role: "assistant", content: "" }]);
  }
  let message = eventMessage(event);
  if (!message || isSyntheticUserMessage(message)) return done([]);
  if (message.source?.kind === "tool" && !tools) return done([]);
  if (event.type === "tool/result") {
    const id = String(message.source?.callId);
    delete toolNames[id];
    if (known[id] === "mcp__openviking__read" && Array.isArray(message.content)
        && message.content.some(part => part.type === "image")) {
      return done([{ role: "assistant", content: "" }]);
    }
  } else if (event.type === "assistant/message" && Array.isArray(message.content)) {
    const content = message.content.map(part => part.type === "text" && part.text.includes("```ov-images")
      ? { ...part, text: part.text.replace(IMAGE_BLOCK, "").trimEnd() } : part);
    message = { ...message, content };
  }
  const role = message.role;
  // The event's own time: a write replayed from the offline queue must not
  // land on the day of the replay.
  const time = Number(event.time);
  const withImages = event.type === "user/message" && isUserInput(message)
    && Array.isArray(message.content) && message.content.some(block => block?.type === "image");
  return done([{
    role,
    content: extractTextFromPayload(message),
    payload: message,
    ...(withImages ? { readImage: payload.readImage } : {}),
    ...(Number.isFinite(time) && time >= 0 ? { createdAt: new Date(time).toISOString() } : {}),
  }]);
}
