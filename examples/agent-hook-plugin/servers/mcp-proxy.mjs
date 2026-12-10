#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve as resolvePath } from "node:path";

import { loadAgentHookConfig, resolveNativeSessionId, sessionUsesConnection } from "../lib/agent-hook-runtime.mjs";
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
export function historySessionFor(host, env = process.env) {
  if (!host?.mcpSession) return null;
  return (params, proxyConfig = {}) => {
    const id = host.mcpSession(params?._meta || {});
    if (!id) return "";
    const nativeId = resolveNativeSessionId({ session_id: id });
    return sessionUsesConnection(host.id, String(id), proxyConfig.connectionScope, {
      env, rootKeyFallback: host.config?.rootKeyFallback,
    }) ? ovSessionId(host, nativeId) : "";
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
  }).start();
}
