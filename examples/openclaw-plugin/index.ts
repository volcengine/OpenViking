import { memoryOpenVikingConfigSchema, toFlowConfig } from "./config.js";
import { registerSetupCli } from "./commands/setup.js";
import { createMemoryOpenVikingContextEngine } from "./context-engine.js";
import { createFlowRuntime } from "./flow-runtime.js";
import { createMcpConnectionResolver } from "./mcp-connection.js";
import { createOvHttp } from "./shared/ov-http.mjs";
import { registerOpenVikingLifecycleHooks } from "./plugin/openviking-lifecycle-hooks.js";
import { promptRecallHookGranted, registerOpenVikingPromptRecallHook, type HookApi } from "./plugin/openviking-prompt-recall-hook.js";

type PluginApi = HookApi & {
  id?: string;
  runtime?: { version?: string };
  config?: unknown;
  pluginConfig?: unknown;
  logger: { debug?: (message: string) => void; info: (message: string) => void; warn: (message: string) => void; error: (message: string) => void };
  registerContextEngine: (id: string, factory: () => unknown) => void;
  registerMcpServerConnectionResolver: (resolver: ReturnType<typeof createMcpConnectionResolver>) => void;
  registerCommand?: (command: { name: string; description: string; handler: () => Promise<{ text: string }> }) => void;
  registerCli?: (factory: (ctx: { program: unknown; workspaceDir?: string }) => void, opts?: { commands?: string[] }) => void;
};

export default {
  id: "openviking", name: "OpenViking", kind: "context-engine" as const,
  description: "OpenViking context capture, recall and server MCP tools",
  configSchema: memoryOpenVikingConfigSchema,
  register(api: PluginApi) {
    registerSetupCli(api);
    let parsed: ReturnType<typeof memoryOpenVikingConfigSchema.parse>;
    try { parsed = memoryOpenVikingConfigSchema.parse(api.pluginConfig || {}); }
    catch (error) {
      api.logger.warn(`openviking: ${String(error)}. Run: openclaw openviking setup`);
      return;
    }
    for (const notice of parsed.notices) api.logger.warn(`openviking: ${notice}`);
    const cfg = toFlowConfig(parsed);
    const flow = createFlowRuntime(cfg, api.logger);
    api.registerContextEngine("openviking", () => createMemoryOpenVikingContextEngine({ flow, logger: api.logger }));
    api.registerMcpServerConnectionResolver(createMcpConnectionResolver(cfg));
    registerOpenVikingLifecycleHooks(api, flow, api.logger);
    if (cfg.recallTrackUsage) {
      api.on("after_tool_call", async (event, ctx) => {
        try { await flow.reportToolUsage({ ...event, ...ctx }); }
        catch (error) { api.logger.warn(`openviking: usage_report_failed: ${String(error)}`); }
      });
    }
    if (promptRecallHookGranted(api.config, api.id || "openviking")) {
      registerOpenVikingPromptRecallHook(api, flow, cfg, api.logger);
    } else {
      api.logger.warn("openviking: automatic recall requires conversation access. Run openclaw openviking setup to grant it.");
    }
    api.registerCommand?.({
      name: "ov-status", description: "Show the OpenViking connection and context integration status",
      async handler() {
        const response = await createOvHttp(cfg, { defaultTimeoutMs: cfg.timeoutMs })("/health");
        return { text: `OpenViking: ${response.ok ? "connected" : "unavailable"}\nServer: ${cfg.baseUrl}\nPeer: ${cfg.peer_role}\nCapture: ${cfg.autoCapture}\nRecall: ${cfg.autoRecall}\nHistory and compaction: OpenClaw\nTools: openviking__* (server MCP)` };
      },
    });
  },
};
