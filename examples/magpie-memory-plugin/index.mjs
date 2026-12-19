import { startModelManagement } from "./models/index.mjs";
import { loadConfig, PluginError } from "./config.mjs";
import { registerMcpTools } from "./tools.mjs";

// Magpie calls every exported function as a plugin: keep helpers in tools.mjs.
export default async function OpenViking(input, options = {}) {
  try {
    for (const flag of ["memoryEnabled", "modelsEnabled"]) {
      if (options[flag] !== undefined && typeof options[flag] !== "boolean") throw new PluginError("invalid");
    }
    if (options.modelsEnabled !== false) startModelManagement(input, options);
    if (options.memoryEnabled === false) return {};
    const readConfig = () => loadConfig(process.env, options);
    return { tool: await registerMcpTools(readConfig(), { readConfig }) };
  } catch {
    // A missing client file or unavailable MCP must not remove gateway hooks
    // or model management from the host's plugin registration.
    return { tool: {} };
  }
}
