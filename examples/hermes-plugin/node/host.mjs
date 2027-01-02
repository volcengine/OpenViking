import { decode } from "./decode.mjs";

const writes = new Set(["turnEnd", "compactSoon", "end"]);

export default {
  id: "hermes",
  sessionPrefix: "",
  events: { start: "start", prompt: "prompt", turnEnd: "turnEnd", compactSoon: "compactSoon", end: "end" },
  budgets: { start: 6000, prompt: 6000, turnEnd: 6000, compactSoon: 6000, end: 6000 },
  facts: {
    peer: "counterpart", profileAt: "firstPrompt", transcript: false,
    compactionDropsProfile: true, compactionDropsTranscript: true,
    historySession: "explicit", historyTool: "mcp__openviking__session_history",
  },
  read(event, payload) {
    return {
      sessionId: payload.session_id || "", session: payload.session_id || "",
      cwd: null,
      peer: payload.recall_scope === "peer" ? payload.sender || payload.cli_peer || "" : "",
      prompt: payload.query || "", resumed: payload.resumed || "",
      skip: writes.has(event) && ["cron", "subagent", "flush"].includes(payload.agent_context)
        ? payload.agent_context : "",
    };
  },
  decode,
  emit(_event, output) { return output.context || ""; },
};
