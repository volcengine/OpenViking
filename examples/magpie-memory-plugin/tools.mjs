import { PluginError } from "./config.mjs";
import { createLogger } from "./shared/debug-log.mjs";
import { toMcpProxyConfig } from "./shared/mcp-proxy-config.mjs";
import { createOpenVikingMcpProxy } from "./shared/mcp-proxy-core.mjs";
import { createOvHttp } from "./shared/ov-http.mjs";
import { deliveredUris, reportUsage, usageTurnId } from "./shared/usage-tracking.mjs";

// Magpie gives the whole plugin 20 seconds to load, including model management.
const MAX_DISCOVERY_MS = 15000;

/** Adapt the server's MCP catalog without owning any tool schemas or semantics. */
export async function registerMcpTools(cfg, { readConfig = () => cfg, fetchImpl = globalThis.fetch } = {}) {
  if (!cfg.enabled || !cfg.mcpEnabled) return {};
  const replies = new Map();
  const signals = new Map();
  const usageSources = new Map();
  const usageState = {};
  const discovery = new AbortController();
  let loading = true;
  let sequence = 0;
  let proxy;
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        discovery.abort();
        reject(new PluginError("timeout"));
      }, Math.min(cfg.timeoutMs, MAX_DISCOVERY_MS));
    });
    proxy = createOpenVikingMcpProxy({
      readConfig() {
        const current = readConfig();
        // LDAP/OIDC owns Authorization. The proxy's API-key headers otherwise
        // overwrite these extras, unlike the shared hook HTTP client.
        return toMcpProxyConfig({ ...current, apiKey: current.authorization ? "" : current.apiKey }, {
          env: {}, peerId: current.peerId,
        });
      },
      loggerFactory: createLogger,
      onToolUsage(message, sources) {
        usageSources.set(message.id, sources);
        return true;
      },
      stdout: {
        write(line, done) {
          const message = JSON.parse(line);
          if (replies.has(message.id)) replies.set(message.id, message);
          done();
          return true;
        },
      },
      fetchImpl(url, init) {
        const signal = init.body ? signals.get(JSON.parse(init.body).id) : undefined;
        const combined = [init.signal, loading ? discovery.signal : undefined, signal].filter(Boolean);
        return fetchImpl(url, { ...init, signal: AbortSignal.any(combined) });
      },
    });

    async function call(method, params, signal, delivered) {
      if (signal?.aborted) throw new PluginError("cancelled");
      const id = ++sequence;
      replies.set(id, null);
      if (signal) signals.set(id, signal);
      try {
        await proxy.handleMessage({ jsonrpc: "2.0", id, method, params });
        if (signal?.aborted) throw new PluginError("cancelled");
        const response = replies.get(id);
        if (!response) throw new PluginError("unavailable");
        if (response.error) {
          const code = response.error.data?.status;
          throw new PluginError(code === 401 || code === 403 ? "unauthorized" : "unavailable", code || 0);
        }
        if (delivered) { delivered.sources = usageSources.get(id) || []; delivered.id = id; }
        return response.result;
      } finally {
        replies.delete(id);
        signals.delete(id);
        usageSources.delete(id);
      }
    }

    const catalog = await Promise.race([
      (async () => {
        await call("initialize", {
          protocolVersion: "2025-06-18", capabilities: {},
          clientInfo: { name: "openviking-magpie", version: "1" },
        });
        await proxy.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
        const tools = [];
        let cursor;
        do {
          const result = await call("tools/list", cursor ? { cursor } : {});
          if (!Array.isArray(result?.tools)) throw new PluginError("invalid");
          tools.push(...result.tools);
          cursor = result.nextCursor;
        } while (cursor);
        return tools;
      })(),
      deadline,
    ]);
    loading = false;
    return Object.fromEntries(catalog.map(({ name, description, inputSchema }) => [name, {
      description,
      args: inputSchema,
      async execute(args, ctx = {}) {
        const current = readConfig();
        if (!current.enabled || !current.mcpEnabled) throw new PluginError("disabled");
        const delivered = current.recallTrackUsage ? {} : undefined;
        const output = await call("tools/call", { name, arguments: args }, ctx.abort, delivered);
        if (ctx.abort?.aborted) throw new PluginError("cancelled");
        if (delivered?.sources.length) {
          const visible = JSON.stringify(output);
          const sources = delivered.sources.map(source => ({ ...source, text: JSON.stringify(source.text).slice(1, -1) }));
          const fetchJSON = createOvHttp(current, { extraHeaders: current.extraHeaders, minTimeoutMs: 100,
            resolveActorPeerId: () => current.peerId || "" });
          // The in-process host stays alive: reserve synchronously without delaying tool delivery.
          void reportUsage(fetchJSON, current, { uris: deliveredUris(visible, sources), state: usageState,
            turnId: usageTurnId(delivered.id), actorPeerId: current.peerId || "" });
        }
        return output;
      },
    }]));
  } catch {
    discovery.abort();
    void proxy?.closeSession();
    return {};
  } finally {
    clearTimeout(timer);
  }
}
