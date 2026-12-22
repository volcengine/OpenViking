// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// This module is loaded by DSH, not by OpenViking SuperAgent. Dependencies
// supplied by the SDK server are loaded through DSH's own resolver;
// OpenViking SuperAgent's node_modules must not be a runtime dependency of the
// published DSH installation.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { DSH_BRIDGE_ID, DSH_MODULES_SERVICE } from './dsh-contract.mjs';
import { createBridgeEvents, importableModuleUrl, wireDshBridge } from './dsh-bridge/protocol.mjs';

const { realpathSync } = fs;

/** The service through which the sessions plugin receives the DSH packages it needs. */
export const DSH_BRIDGE_SERVICE = DSH_MODULES_SERVICE;

// DSH's loader intercepts bare-specifier resolution only for importers inside
// its own install; these files live in OpenViking SuperAgent's tree, so the
// anchor is DSH's entry (process.argv[1]). Resolve it through the real path
// first: an npm global install runs `<prefix>/bin/dsh`, a symlink into the
// bundle, and anchoring at the symlink never finds it. `require.resolve`
// answers a host path, and on Windows `import()` reads its leading drive letter
// as a URL scheme (`c:`), hence the file: URL.
function dshRequireAnchor() {
  try {
    const dshRequire = createRequire(realpathSync(process.argv[1]));
    return createRequire(dshRequire.resolve('@deepseek-ai/dsh-sdk-app/package.json'));
  } catch (error) {
    throw new Error(`${DSH_BRIDGE_ID} could not locate DSH's SDK bundle: ${error.message}`);
  }
}

// The SDK bundle has a public manifest and directly depends on the server, so
// resolving through that manifest never borrows OpenViking SuperAgent's deps.
export async function loadDshBridgeDependencies() {
  const bundleRequire = dshRequireAnchor();
  const [stock, llm, mcpClient, skillFilesystem] = await Promise.all([
    import(importableModuleUrl(bundleRequire.resolve('@deepseek-ai/dsh-sdk-jsonrpc-server'))),
    import(importableModuleUrl(bundleRequire.resolve('@deepseek-ai/dsh-llm'))),
    import(importableModuleUrl(bundleRequire.resolve('@deepseek-ai/dsh-mcp-client'))),
    import(importableModuleUrl(bundleRequire.resolve('@deepseek-ai/dsh-skill-filesystem'))),
  ]);
  if (typeof stock?.apply !== 'function' || typeof llm?.createUserMessage !== 'function') {
    throw new Error(`${DSH_BRIDGE_ID} could not load the DSH SDK server and message API`);
  }
  // The sessions plugin decorates each agent with a per-session MCP closure and
  // skills; both factories are DSH's, resolved once here and handed over as a
  // service (SPEC §5.6: a plugin may not reach DSH internals).
  if (typeof mcpClient?.createMcpToolDefinition !== 'function' || typeof skillFilesystem?.apply !== 'function') {
    throw new Error(`${DSH_BRIDGE_ID} could not load the DSH MCP and skill plugins`);
  }
  return {
    stock, createUserMessage: llm.createUserMessage,
    createMcpToolDefinition: mcpClient.createMcpToolDefinition, skillFilesystem,
  };
}

const dependencies = await loadDshBridgeDependencies();
export const name = DSH_BRIDGE_ID;
export const inject = dependencies.stock.inject;
export const Config = dependencies.stock.Config;

export function apply(ctx, config) {
  // Hand the factories and the event hub over before wiring the transport: the
  // plugin row injects this service and must not resolve DSH packages itself.
  // `wireDshBridge` connects the hub's notify to the one ordered stdout writer.
  const events = createBridgeEvents();
  ctx.provide(DSH_BRIDGE_SERVICE, Object.freeze({
    createMcpToolDefinition: dependencies.createMcpToolDefinition,
    skillFilesystem: dependencies.skillFilesystem,
    events,
  }));
  wireDshBridge({ ctx, ...dependencies, config, events, exit: code => process.exit(code) });
}

export {
  DshBridgeFramer, MAX_FRAME_BYTES, createBridgeEvents, createBridgeHandlers, wireDshBridge,
} from './dsh-bridge/protocol.mjs';
