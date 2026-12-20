import { resumeTurns } from "../../lib/flow/turns.mjs";
import { DEFAULT_TOOL_HINTS, normalizeToolName } from "../../lib/uri-guard.mjs";

const HISTORY = "openviking_session_history";

export function isText(part) {
  return part?.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string";
}

// Kilo's session.messages still includes the original turns after compaction.
// Summary responses, synthetic reminders and thinking are not conversation.
function turnOf({ info, parts }) {
  if (!info?.id || !["user", "assistant"].includes(info.role) || info.summary === true) return null;
  const content = parts.filter((part) => isText(part) || (info.role === "assistant" && part.type === "tool"
    && ["completed", "error"].includes(part.state?.status)));
  if (!content.length) return null;
  const created = new Date(info.time?.created);
  return {
    role: info.role,
    turnId: info.id,
    content: content.filter(isText).map((part) => part.text).join("\n\n"),
    payload: { role: info.role, content },
    ...(Number.isFinite(created.getTime()) ? { createdAt: created.toISOString() } : {}),
  };
}

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "kilo",
  sessionPrefix: "kilo-",
  events: {
    "session.created": "start",
    "chat.message": "prompt",
    "session.idle": "turnEnd",
    "experimental.session.compacting": "compactSoon",
    "session.deleted": "end",
    dispose: "end",
    "tool.execute.before": "toolCall",
  },
  facts: {
    transcript: false,
    profileAt: "firstPrompt",
    compactionDropsProfile: true,
    historyTool: HISTORY,
  },
  read(_event, { sessionID, parentID, directory, prompt, messageID, resumed }) {
    return {
      sessionId: parentID || sessionID,
      ...(parentID ? { child: `subagent-${sessionID}` } : {}),
      cwd: directory,
      resumed,
      prompt,
      eventId: messageID,
    };
  },
  decode({ payload, cursor }) {
    return resumeTurns((payload.messages || []).map(turnOf).filter(Boolean), cursor);
  },
  tool({ tool, input }) {
    const name = normalizeToolName(tool);
    return name === HISTORY ? { history: input } : { name, input };
  },
  toolHints: Object.fromEntries(["read", "glob", "grep", "edit", "write", "bash"].map((name) => {
    const { tool, example } = DEFAULT_TOOL_HINTS[name];
    return [name, { tool, example: (uri, input) => `openviking_${example(uri, input)}` }];
  })),
  emit: (_event, output) => output,
};
