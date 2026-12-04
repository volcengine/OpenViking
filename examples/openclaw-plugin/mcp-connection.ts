import { buildOvHeaders } from "./shared/ov-http.mjs";
import { peerId } from "./host.mjs";

export function createMcpConnectionResolver(cfg: Record<string, any>) {
  return {
    serverName: "openviking",
    resolve(ctx: { requesterSenderId?: string }) {
      // Match the host's fail-closed requester contract, including direct calls.
      if (!cfg.baseUrl || !ctx.requesterSenderId) return null;
      const actorPeerId = cfg.peer_role === "sender" ? peerId(ctx.requesterSenderId, cfg.peer_prefix) : "";
      return {
        url: `${cfg.baseUrl.replace(/\/+$/, "")}/mcp`,
        headers: buildOvHeaders(cfg, { actorPeerId, extraHeaders: cfg.extraHeaders }),
      };
    },
  };
}
