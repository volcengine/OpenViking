// Kilo Code 7.x loads this server plugin in-process. The shared flow owns
// recall, the capture cursor, pending writes and commit policy.
import { fileURLToPath } from "node:url";

import { createAgentLogger, loadAgentHookConfig } from "../../lib/agent-hook-runtime.mjs";
import { isCaptureEnabled } from "../../lib/capture-utils.mjs";
import { runStage, toolCall } from "../../lib/flow/index.mjs";
import { resolveEffectivePeerId } from "../../lib/workspace-peer.mjs";
import host, { isText } from "./host.mjs";

const proxy = fileURLToPath(new URL("../../servers/mcp-proxy.mjs", import.meta.url));

async function server({ client, directory }) {
  const cfg = loadAgentHookConfig(host.id, directory);
  if (!cfg.enabled || !cfg.configured) return {};
  const { logError } = createAgentLogger(host.id, "plugin", cfg);
  const sessions = new Map();

  // Events are fire-and-forget. Serialize each session's SDK reads as well as
  // its writes: dispose can arrive while the last idle callback is still reading.
  function enqueue(sessionID, event, task, created) {
    if (!sessionID) return;
    const previous = sessions.get(sessionID);
    const work = (previous || Promise.resolve()).then(async (session) => {
      if (!session) {
        // A resumed session has no session.created event in this process.
        const info = created || (await client.session.get({ path: { id: sessionID }, signal: AbortSignal.timeout(cfg.timeoutMs) })).data;
        if (!info) throw new Error("Kilo session unavailable");
        session = { sessionID, directory, parentID: info.parentID };
        const outcome = {};
        await runStage(host, "session.created", { ...session, resumed: created ? "" : "resume" }, { cfg, outcome });
        session.skip = outcome.skip;
      }
      if (!session.skip) await task?.(session);
      return session;
    }).catch((error) => {
      logError(event, error);
      return previous;
    });
    sessions.set(sessionID, work);
    return work;
  }

  function capture(sessionID, event) {
    return enqueue(sessionID, event, async (session) => {
      let messages = [];
      if (host.events[event] !== "end" && isCaptureEnabled(cfg)) {
        try {
          const result = await client.session.messages({
            path: { id: sessionID },
            signal: AbortSignal.timeout(cfg.captureTimeoutMs || cfg.timeoutMs),
          });
          if (Array.isArray(result.data)) messages = result.data;
          else logError(event, new Error("Kilo session messages unavailable"));
        } catch (error) {
          logError(event, error);
        }
      }
      // The SDK is already unavailable on deletion and dispose. Commit the last idle batch.
      await runStage(host, event, { ...session, messages }, { cfg });
    });
  }

  return {
    async config(config) {
      if (!cfg.mcpEnabled || config.mcp?.openviking !== undefined) return;
      const { peerId } = resolveEffectivePeerId({ cfg, cwd: directory });
      config.mcp ??= {};
      config.mcp.openviking = {
        type: "local",
        command: ["node", proxy],
        environment: {
          OPENVIKING_HOOK_SOURCE: host.id,
          OPENVIKING_RECALL_PEER_SCOPE: cfg.recallPeerScope,
          ...(peerId ? { OPENVIKING_PEER_ID: peerId } : {}),
        },
        timeout: cfg.mcpToolCallTimeoutMs,
      };
    },

    async event({ event: { type, properties } }) {
      const id = properties?.sessionID || properties?.info?.id;
      if (type === "session.created") {
        await enqueue(id, type, null, properties.info);
      } else if (type === "session.idle" || type === "session.deleted") {
        if (type === "session.deleted" && !sessions.has(id)) return;
        await capture(id, type);
        if (type === "session.deleted") sessions.delete(id);
      }
    },

    async "chat.message"({ sessionID }, { message, parts }) {
      const text = parts.filter(isText);
      const prompt = text.map((part) => part.text).join("\n\n").trim();
      if (!prompt) return;
      await enqueue(sessionID, "chat.message", async (session) => {
        const payload = { ...session, prompt, messageID: message.id };
        const { context } = await runStage(host, "chat.message", payload, { cfg });
        // Kilo persists part metadata across resume. Keep the user's text clean
        // for display, capture and subsequent searches.
        if (context) text[0].metadata = { ...text[0].metadata, openviking: context };
      });
    },

    async "experimental.chat.messages.transform"(_input, { messages }) {
      for (const { info, parts } of messages) {
        if (info.role !== "user") continue;
        const index = parts.findIndex((part) => isText(part) && typeof part.metadata?.openviking === "string");
        if (index < 0) continue;
        const { metadata: { openviking, ...metadata }, ...part } = parts[index];
        parts[index] = { ...part, metadata, text: `${openviking}\n\n${part.text}` };
      }
    },

    async "experimental.session.compacting"({ sessionID }) {
      await capture(sessionID, "experimental.session.compacting");
    },

    async "tool.execute.before"({ sessionID, tool }, { args }) {
      const session = await sessions.get(sessionID);
      if (session?.skip) return;
      const result = toolCall(host, { ...session, sessionID, tool, input: args });
      if (result.input) Object.assign(args, result.input);
      if (result.deny) throw new Error(result.deny);
    },

    async "tool.execute.after"({ tool, args }, output) {
      const { notice } = toolCall(host, { tool, input: args });
      if (notice && typeof output.output === "string") output.output += `\n\n${notice}`;
    },

    async dispose() {
      await Promise.all([...sessions.keys()].map((id) => capture(id, "dispose")));
      sessions.clear();
    },
  };
}

export default { id: "openviking", server };
