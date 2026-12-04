#!/usr/bin/env node
/**
 * Opt-in upstream source contract probe, not a full OpenClaw host E2E test.
 * Run after npm ci:
 *   node tests/e2e/verify-openclaw-sdk.mjs /path/to/openclaw/source
 * Executes upstream function bodies unchanged after removing TS types/imports.
 * Only the active plugin registry is supplied as a fixture. No server/model calls.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path, { resolve } from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = process.argv[2];
assert(root, "Pass a real OpenClaw source checkout");
const read = (file) => readFileSync(resolve(root, file), "utf8");
const evidence = [];
const declarations = [];
function take(file, names) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  for (const name of names) {
    const node = source.statements.find((node) =>
      (ts.isFunctionDeclaration(node) && node.name?.text === name) ||
      (ts.isVariableStatement(node) && node.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name)));
    assert(node, `Missing upstream declaration ${file}:${name}`);
    declarations.push(node.getText(source).replace(/^export\s+/, ""));
    evidence.push({ file, symbol: name, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  }
}
take("packages/normalization-core/src/record-coerce.ts", ["isRecord", "asOptionalRecord", "isStringArray"]);
take("packages/normalization-core/src/string-coerce.ts", ["normalizeNullableString", "normalizeOptionalString", "normalizeOptionalLowercaseString", "normalizeLowercaseStringOrEmpty"]);
take("src/infra/prototype-keys.ts", ["BLOCKED_OBJECT_KEYS", "isBlockedObjectKey"]);
take("src/plugins/manifest-capability-normalizers.ts", ["normalizeManifestMcpServers", "normalizeManifestRecord", "normalizeNamedMetadataRecord"]);
take("src/config/mcp-config-normalize.ts", ["resolveConfiguredMcpTransport", "CLI_MCP_TYPE_TO_OPENCLAW_TRANSPORT", "resolveOpenClawMcpTransportAlias"]);
take("src/plugins/bundle-mcp.ts", ["normalizeImportedMcpServers", "resolveMcpConfigEnablement", "loadRootRelativeMcpConfig", "absolutizeBundleMcpServer", "expandBundleRootPlaceholders", "isExplicitRelativePath", "normalizeExpandedAbsolutePath", "CLAUDE_PLUGIN_ROOT_PLACEHOLDER", "AGENT_PLUGIN_ROOT_PLACEHOLDER", "BUNDLE_PLACEHOLDER_PATTERN"]);
take("src/agents/mcp-connection-resolver.ts", ["listMcpServerConnectionResolversByServerName", "partitionMcpServersByConnectionScope", "applyMcpConnectionOverride", "resolveRequesterScopedMcpConnections"]);
take("src/agents/mcp-http.ts", ["resolveHttpMcpServerLaunchConfig"]);
take("packages/llm-core/src/types.ts", ["RUNTIME_CONTEXT_CUSTOM_TYPE"]);
take("packages/agent-core/src/operator-messages.ts", ["SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE", "getOpenClawSystemUpdateKind"]);
take("packages/agent-core/src/harness/messages.ts", ["isRuntimeContextCarrier"]);
take("src/agents/internal-runtime-context.ts", ["OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE", "isOpenClawRuntimeContextCustomMessage", "stripRuntimeContextCustomMessages"]);
take("src/agents/harness/context-engine-lifecycle.ts", ["buildContextEngineConversationSnapshot"]);

const registry = { mcpServerConnectionResolvers: [{ pluginId: "openviking", resolver: {
  serverName: "openviking", resolve: () => { throw new Error("anonymous lookup must not call resolver"); },
} }] };
const sandbox = vm.createContext({ URL, path, getActivePluginRegistry: () => registry, getPluginRuntimeGatewayRequestScope: () => undefined });
const code = ts.transpileModule(`${declarations.join("\n")}\nconst normalizeMcpString = normalizeLowercaseStringOrEmpty;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None },
}).outputText;
vm.runInContext(code, sandbox);
const plain = (value) => JSON.parse(JSON.stringify(value));
const manifest = JSON.parse(readFileSync(new URL("../../openclaw.plugin.json", import.meta.url), "utf8"));
const normalized = sandbox.normalizeManifestMcpServers(manifest.mcpServers);
assert.deepEqual(plain(normalized.openviking), manifest.mcpServers.openviking);
assert.equal(normalized.openviking.url, undefined);
const loaded = sandbox.loadRootRelativeMcpConfig({ rootDir: root, mcpServers: normalized });
assert.deepEqual(plain(loaded.config.mcpServers.openviking), manifest.mcpServers.openviking);
assert.deepEqual(plain(loaded.diagnostics), []);
const partition = sandbox.partitionMcpServersByConnectionScope(loaded.config.mcpServers);
assert.deepEqual(plain(partition.requesterScopedServerNames), ["openviking"]);
assert.deepEqual(plain(partition.staticServers), {});
assert.equal((await sandbox.resolveRequesterScopedMcpConnections({ serverNames: ["openviking"] })).size, 0);
const applied = sandbox.applyMcpConnectionOverride(normalized.openviking, { url: "https://example.invalid/mcp" });
assert.equal(sandbox.resolveHttpMcpServerLaunchConfig(normalized.openviking).ok, false);
assert.equal(sandbox.resolveHttpMcpServerLaunchConfig(applied, { transportType: "streamable-http" }).ok, true);
assert.equal(normalized.openviking.url, undefined, "connection resolution must not mutate manifest");
const runtimeSource = read("src/agents/agent-bundle-mcp-runtime.ts");
assert.match(runtimeSource, /applyMcpConnectionOverride\(rawServer, override\)/);
assert.match(runtimeSource, /resolveMcpTransport\(serverName, transportSource/);

const user = { role: "user", content: "remember the project", __openclaw: { senderId: "alice", senderIsOwner: true } };
const synthetic = { role: "user", content: "heartbeat" };
const snapshot = sandbox.buildContextEngineConversationSnapshot({ messagesSnapshot: [
  { role: "custom", customType: "openclaw.runtime-context" }, user, synthetic,
], prePromptMessageCount: 1 });
assert.equal(snapshot.prePromptMessageCount, 0);
assert.equal(snapshot.messages[0], user, "afterTurn snapshot preserves the original metadata-bearing object");
assert.equal(snapshot.messages[0].__openclaw.senderId, "alice");
assert.equal(snapshot.messages[1].__openclaw, undefined, "synthetic input must stay unattributed");
assert.match(read("src/agents/agent-bundle-mcp-materialize.ts"), /setPluginToolMeta\(agentTool, \{\s*pluginId: "bundle-mcp"/);
assert.match(read("src/agents/tool-policy.ts"), /entry === "group:plugins" \? groups\.all/);
assert.match(read("CHANGELOG/2026.8.1.md"), /per-requester OAuth credentials/);
assert.match(read("CHANGELOG/2026.9.3.md"), /#140024/);
assert.match(read("src/agents/harness/context-engine-lifecycle.ts"), /afterTurn\(\{[\s\S]*?messages: conversationSnapshot\.messages/);

console.log(JSON.stringify({
  result: "passed",
  checks: ["manifest declaration and native bundle loading accept no URL", "resolver partitions before transport creation", "anonymous requester fails closed", "resolved URL enables HTTP transport", "afterTurn snapshot preserves sender metadata", "MCP source classification and release notes match"],
  limits: "Executes selected upstream functions with a registry fixture; not full manifest-loader, Gateway, model, or live-server acceptance.",
  source: resolve(root), evidence,
}, null, 2));
