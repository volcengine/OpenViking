#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve as resolvePath } from "node:path";

import { loadAgentHookConfig, resolveNativeSessionId, readHookState, writeHookState, withAgentHookLock } from "../lib/agent-hook-runtime.mjs";
import { reportUsage, usageTurnId } from "../lib/usage-tracking.mjs";
import { createOvHttp } from "../lib/ov-http.mjs";
import { createLogger } from "../lib/debug-log.mjs";
import { ovSessionId } from "../lib/flow/tool.mjs";
import { toMcpProxyConfig } from "../lib/mcp-proxy-config.mjs";
import { createOpenVikingMcpProxy } from "../lib/mcp-proxy-core.mjs";
import { loadHost } from "../hosts/index.mjs";

/**
 * The installer writes the client id into the MCP server's environment; it is
 * the only thing that tells this proxy which harness launched it. A hand-written
 * entry that names none resolves through the layers every harness shares rather
 * than borrowing another client's `plugin.<harness>` section.
 */
export function readProxyConfig(env = process.env, client = env.OPENVIKING_HOOK_SOURCE, options = {}) {
  return toMcpProxyConfig(loadAgentHookConfig(client || "agent-hook", undefined, { ...options, env }), { env });
}

/**
 * How a host that names the calling session in each tool call's `_meta` fills
 * `session_history`'s `session`: the OV id its hooks capture that session
 * into. Null for a host whose calls do not say.
 */
export function historySessionFor(host) {
  if (!host?.mcpSession) return null;
  return (params) => {
    const id = host.mcpSession(params?._meta || {});
    return id ? ovSessionId(host, resolveNativeSessionId({ session_id: id })) : "";
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  const host = await loadHost(process.env.OPENVIKING_HOOK_SOURCE || "");
  createOpenVikingMcpProxy({
    readConfig: (env) => readProxyConfig(env, host?.id || "agent-hook", host?.config),
    loggerFactory: createLogger,
    defaultHistorySession: historySessionFor(host),
    onToolUsage: async (message, sources, proxyConfig) => {
      const id = host?.mcpSession?.(message.params?._meta || {});
      if (!id) return false;
      const nativeId = resolveNativeSessionId({ session_id: id });
      const state = await readHookState(host.id, nativeId);
      const turn = state.promptEventId || state.promptAt;
      if (!turn) return false;
      const sessionId = ovSessionId(host, nativeId);
      const cfg = { ...proxyConfig, baseUrl: proxyConfig.baseUrl || proxyConfig.mcpUrl.replace(/\/mcp\/?$/, "") };
      await withAgentHookLock(host.id, nativeId, async () => {
        const current = await readHookState(host.id, nativeId);
        await reportUsage(createOvHttp(cfg), cfg, {
          uris: sources.map(source => source.uri), state: current, actorPeerId: cfg.peerId,
          turnId: usageTurnId(sessionId, "turn", turn),
          saveState: value => writeHookState(host.id, nativeId, value),
        });
      });
      return true;
    },
  }).start();
}
