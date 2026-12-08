// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';

// Operator-owned configuration, loaded once per host. Never accept this from
// session RPC or a model, and never include configuration values in errors.
export function readWorkerMcp(file) {
  if (!file) return [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw new Error('Cannot read worker-mcp.json'); }
  let config;
  try { config = JSON.parse(text); } catch { throw new Error('Invalid JSON in worker-mcp.json'); }
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(config) || Object.keys(config).some(key => key !== 'mcpServers') || !object(config.mcpServers)) {
    throw new Error('worker-mcp.json requires an mcpServers object');
  }
  return Object.entries(config.mcpServers).map(([serverName, options]) => {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName) || serverName === 'personal_agent') {
      throw new Error('Invalid or reserved MCP server name in worker-mcp.json');
    }
    if (!object(options) || 'serverName' in options) throw new Error('Invalid MCP server configuration in worker-mcp.json');
    const transport = options.transport ?? (options.command ? 'stdio' : 'streamable-http');
    if (transport === 'stdio' ? typeof options.command !== 'string' || !options.command.trim()
      : transport !== 'streamable-http' || typeof options.url !== 'string' || !/^https?:\/\//.test(options.url)) {
      throw new Error('MCP server requires a stdio command or streamable-http URL in worker-mcp.json');
    }
    return { ...options, transport, serverName, failOnStartupError: true };
  });
}

export async function mountWorkerMcp(agent, role, servers, plugin) {
  if (!['router', 'worker'].includes(role)) return;
  // Scope-local registrations remain visible after the native-tool restriction.
  // Dynamic MCP list updates stay in this scope, never in the shared host.
  for (const server of servers) await agent.ctx.plugin(plugin, server).await();
}
