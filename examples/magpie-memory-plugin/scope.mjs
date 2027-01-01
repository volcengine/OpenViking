import { isBypassed } from "./shared/session-model.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildOvHeaders } from "./shared/ov-http.mjs";
import { canonicalRecallValue, recallDigest } from "./recall-ledger.mjs";

export const bypassedSession = (cfg, ctx) => isBypassed(cfg, { sessionId: ctx.session, cwd: ctx.cwd });

export const dataDirectory = (cfg) => cfg.dataDir || join(homedir(), ".openviking", "magpie");
export function connectionScope(cfg, ctx, model) {
  const headers = Object.fromEntries(Object.entries(connectionHeaders(cfg))
    .filter(([name]) => name.toLowerCase() !== "user-agent"));
  return recallDigest(JSON.stringify(canonicalRecallValue({
    url: cfg.baseUrl, headers, configPath: cfg.path,
    agent: ctx.agent || "", session: ctx.session || "", cwd: ctx.cwd || "", protocol: ctx.protocol,
    ...(model === undefined ? {} : { model, peerScope: cfg.recallPeerScope }),
  })));
}

// Retain v0.2's connection fingerprint: changing authentication, agent or cwd
// must never replay a prior owner's ledger or queued writes.
export function connectionHeaders(cfg) {
  const reserved = new Set(["content-type", "authorization", "x-api-key", "host", "content-length", "connection", "transfer-encoding"]);
  const extras = Object.fromEntries(Object.entries(cfg.extraHeaders || {}).filter(([name]) =>
    !reserved.has(name.toLowerCase()) && !name.toLowerCase().startsWith("x-openviking-")));
  if (cfg.authorization) extras.Authorization = cfg.authorization;
  return buildOvHeaders(cfg, { actorPeerId: cfg.peerId || "", extraHeaders: extras });
}

export function flowConfig(cfg, scope) {
  return { ...cfg, stateDir: join(dataDirectory(cfg), "state", scope), hookStateDir: join(dataDirectory(cfg), "flow-state"),
    pendingDir: join(dataDirectory(cfg), "pending", scope) };
}
