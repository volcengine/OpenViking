import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { decode } from "./decode.mjs";

function readableDirectory(cwd) {
  if (!cwd) return null;
  try { accessSync(cwd, constants.R_OK); return statSync(cwd).isDirectory() ? cwd : null; }
  catch { return null; }
}

export default {
  id: "magpie",
  sessionPrefix: "magpie",
  events: { open: "start", prompt: "prompt", reply: "turnEnd" },
  minRequestMs: 100,
  facts: { strictPeerScope: true, transcript: false, profileAt: "firstPrompt", historySession: "explicit", historyTool: "the OpenViking session_history tool" },
  read(event, payload) {
    return { sessionId: payload.scope, session: `magpie-${payload.scope}`, cwd: readableDirectory(payload.cwd),
      signal: payload.signal, skip: payload.skip, prompt: payload.query, eventId: payload.anchor, defer: event === "open",
      legacy: payload.legacyPath };
  },
  decode,
  legacyCursor(_sessionId, read) {
    if (!read.legacy) return undefined;
    try {
      const state = JSON.parse(readFileSync(read.legacy, "utf8"));
      if (Array.isArray(state.hashes) && state.hashes.every((hash) => /^[a-f0-9]{64}$/.test(hash))) return { legacyHashes: state.hashes };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  },
  emit(_event, output) { return output; },
};
