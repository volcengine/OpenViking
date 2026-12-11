import { extractTextFromPayload } from "./shared/capture-utils.mjs";

export const OPENVIKING_PLUGIN_SOURCE = "openviking-memory";
export const OPENVIKING_PLUGIN_KIND = `plugin:${OPENVIKING_PLUGIN_SOURCE}`;

// Tool calls kept for results that arrive after their call.
const KEEP_TOOL_CALLS = 200;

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

/** Keep only address fields needed to associate a result with its Experience. */
function readUrisInput(input) {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = {};
  if (typeof value.uri === "string") result.uri = value.uri;
  if (Array.isArray(value.uris)) {
    result.uris = value.uris.filter(uri => typeof uri === "string");
  } else if (typeof value.uris === "string") {
    result.uris = value.uris;
  }
  return Object.keys(result).length ? result : undefined;
}

/**
 * DSH pushes one session event at a time and keeps no transcript a plugin can
 * read, so a capture's turn is the event in the payload. The cursor holds the
 * tool names and inputs that a later result needs.
 *
 * @param {import("./shared/flow/host.d.mts").DecodeInput} input
 */
export function decode({ cursor, payload = {}, cfg = {} }) {
  // Keep the maps separate so cursor state written by older plugin versions remains valid.
  const known = cursor && typeof cursor.toolNames === "object" && cursor.toolNames ? cursor.toolNames : {};
  const knownInputs = cursor && typeof cursor.toolInputs === "object" && cursor.toolInputs ? cursor.toolInputs : {};
  const toolNames = { ...known };
  const toolInputs = { ...knownInputs };
  const event = payload.event;
  const done = turns => ({
    turns,
    toolNames: known,
    cursorAfter: () => ({
      toolNames: Object.fromEntries(Object.entries(toolNames).slice(-KEEP_TOOL_CALLS)),
      ...(Object.keys(toolInputs).length
        ? { toolInputs: Object.fromEntries(Object.entries(toolInputs).slice(-KEEP_TOOL_CALLS)) }
        : {}),
    }),
  });
  const tools = cfg.captureToolResults === true;

  if (event?.type === "tool/call") {
    if (!tools) return done([]);
    const callId = String(event.data?.callId);
    toolNames[callId] = event.data?.name;
    const input = readUrisInput(event.data?.arguments);
    if (input !== undefined) toolInputs[callId] = input;
    // Nothing to send; the turn only settles the cursor that keeps the name
    // and input needed when the result arrives.
    return done([{ role: "assistant", content: "" }]);
  }
  const message = eventMessage(event);
  if (!message || isSyntheticUserMessage(message)) return done([]);
  if (message.source?.kind === "tool" && !tools) return done([]);
  const role = message.role;
  let resultMessage = message;
  if (event.type === "tool/result") {
    const callId = String(message.source?.callId ?? message.toolCallId ?? "");
    const input = toolInputs[callId];
    delete toolNames[callId];
    delete toolInputs[callId];
    if (input !== undefined) {
      resultMessage = { ...message, state: { ...(message.state || {}), input } };
    }
  }
  // The event's own time: a write replayed from the offline queue must not
  // land on the day of the replay.
  const time = Number(event.time);
  return done([{
    role,
    content: extractTextFromPayload(resultMessage),
    payload: resultMessage,
    ...(Number.isFinite(time) && time >= 0 ? { createdAt: new Date(time).toISOString() } : {}),
  }]);
}
