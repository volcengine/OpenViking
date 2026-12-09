/** Register the server's tool catalogue once per pi session. */
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { McpBridge } from "./lib/mcp-bridge.mjs";

export const TOOL_NAME_PREFIX = "openviking_";

export function registerMcpTools(pi: any, bridge: McpBridge, options?: {
  onToolResult?: (name: string, args: Record<string, unknown>, result: any, callId: string, ctx: any) => Promise<void>;
}): string[] {
  const validator = new AjvJsonSchemaValidator();
  return bridge.state.tools.map((tool) => {
    const name = TOOL_NAME_PREFIX + tool.name;
    // MCP's wire type allows arbitrary JSON in schema keywords. AJV compiles
    // and checks the schema here before any tool can be registered or invoked.
    const validate = validator.getValidator(
      tool.inputSchema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
    );
    pi.registerTool({
      name,
      label: "OpenViking " + tool.name,
      description: tool.description?.trim() || tool.title || "OpenViking " + tool.name,
      parameters: tool.inputSchema,
      // Validate before pi coerces values or drops optional null properties.
      prepareArguments(args: unknown) {
        const result = validate(args);
        if (!result.valid) throw new Error("Invalid arguments for " + name + ": " + result.errorMessage);
        return args;
      },
      async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, _update?: unknown, ctx?: any) {
        const result = await bridge.callTool(tool.name, params, { signal, callId: _toolCallId, ...(options?.onToolResult ? { deferUsage: true } : {}) });
        if (!signal?.aborted) {
          try { await options?.onToolResult?.(tool.name, params, result, _toolCallId, ctx); } catch { /* usage never fails a tool */ }
        }
        return result;
      },
    });
    return name;
  });
}
