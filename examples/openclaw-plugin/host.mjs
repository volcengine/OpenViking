import { sessionId } from "./identity.mjs";
import { decode, cleanText } from "./decode.mjs";
export { sessionId, peerId, actorPeer } from "./identity.mjs";

export default {
  id: "openclaw",
  sessionPrefix: "",
  // OpenClaw keeps a turn in its outbox until commitTurn returns, and calls it again.
  redeliverEvents: ["commitTurn"],
  events: {
    session_start: "start", before_prompt_build: "prompt", commitTurn: "turnEnd", afterTurn: "turnEnd",
    before_compaction: "compactSoon", after_compaction: "compacted", before_reset: "end", session_end: "end",
  },
  facts: {
    transcript: false, peer: "counterpart", profileAt: "firstPrompt", compactionDropsProfile: true,
    historySession: "explicit", historyTool: "openviking__session_history",
  },
  read(event, payload) {
    const session = sessionId(payload.sessionId, payload.sessionKey);
    return {
      sessionId: session, session, cwd: null, peer: payload.peer || "",
      // Heartbeat turns are host keep-alives, not conversation; earlier versions never captured them.
      skip: !session ? "missing_session"
        : (event === "commitTurn" || event === "afterTurn") && payload.isHeartbeat ? "heartbeat" : payload.skip,
      ...(event === "before_prompt_build" ? {
        prompt: cleanText(typeof payload.currentUserMessage === "string" ? payload.currentUserMessage : payload.prompt || ""),
        eventId: payload.currentUserMessageId,
      } : {}),
    };
  },
  decode,
  emit: (_event, output) => output,
};
