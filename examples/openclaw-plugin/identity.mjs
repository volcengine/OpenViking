import { createHash } from "node:crypto";

/** Keep the existing server session names through the migration. */
export function sessionId(session, key) {
  const sid = String(session || "").trim();
  const ref = String(key || "").trim();
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sid)) return sid.toLowerCase();
  if (ref) return createHash("sha256").update(ref).digest("hex");
  if (sid && !/[:<>"\\/|?\u0000-\u001f]/.test(sid)) return sid;
  return sid ? createHash("sha256").update(`openclaw-session:${sid}`).digest("hex") : "";
}

export function peerId(value, prefix = "") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return `${prefix ? `${prefix}_` : ""}${raw}`.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").replace(/_+/g, "_");
}

export function actorPeer(payload, cfg) {
  // peer_prefix names the agent peer only; sender peers stay where earlier versions wrote them.
  if (cfg.peer_role === "sender") return peerId(payload.senderId);
  if (cfg.peer_role === "assistant") {
    const agent = payload.agentId || String(payload.sessionKey || "").match(/^agent:([^:]+):/)?.[1] || "main";
    return peerId(agent, cfg.peer_prefix);
  }
  return "";
}

