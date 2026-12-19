/**
 * Actual OpenClaw host acceptance with a local scripted LLM and OV/MCP fixture.
 *
 * Prerequisites: build this plugin and install the real host in an isolated prefix:
 *   npm install --prefix /tmp/openclaw-host-probe openclaw@2026.8.1
 *   OPENCLAW_PACKAGE_DIR=/tmp/openclaw-host-probe/node_modules/openclaw \
 *     node tests/e2e/host-acceptance.mjs
 *
 * OPENVIKING_PLUGIN_DIR optionally overrides the plugin directory (defaults to
 * this package). PROBE_ROOT optionally chooses a new, empty evidence directory.
 * The default is a fresh directory under the operating system's temp directory.
 * Use the Node version supported by the installed host; verified combinations:
 * OpenClaw 2026.8.1 / Node 22.23.4 and OpenClaw 2026.9.3 / Node 26.7.0.
 *
 * The host registry, agent loop, tool dispatch, transcript recorder, SQLite turn
 * outbox and compactor are real. Model output, backend responses and channel
 * sender metadata are synthetic. This does not exercise a messaging network or
 * real OpenViking extraction. Only admitted-turn commitTurn is exercised here;
 * independent-runner afterTurn is tested separately.
 *
 * Runtime compaction and the transcript recorder are internal host exports. The
 * lookup below resolves their actual generated bundle exports without mocking
 * them. An incompatible future bundle fails explicitly, rather than silently
 * substituting a test implementation.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  writeFile,
  appendFile,
  readdir,
  readFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
const hostArgument = process.env.OPENCLAW_PACKAGE_DIR;
if (!hostArgument) {
  throw new Error(
    "OPENCLAW_PACKAGE_DIR must point to an installed OpenClaw package",
  );
}
const host = resolve(hostArgument);
const plugin = process.env.OPENVIKING_PLUGIN_DIR
  ? resolve(process.env.OPENVIKING_PLUGIN_DIR)
  : fileURLToPath(new URL("../../", import.meta.url));
const root = process.env.PROBE_ROOT
  ? resolve(process.env.PROBE_ROOT)
  : await mkdtemp(join(tmpdir(), "openclaw-host-acceptance-"));
await mkdir(root, { recursive: true });
assert.equal((await readdir(root)).length, 0, "PROBE_ROOT must be empty");
const hostPackage = JSON.parse(
  await readFile(join(host, "package.json"), "utf8"),
);
async function hostExport(name, prefix) {
  for (const file of (await readdir(join(host, "dist"))).filter(
    (f) => f.startsWith(prefix) && /\.m?js$/.test(f),
  )) {
    const source = await readFile(join(host, "dist", file), "utf8");
    const matches = [...source.matchAll(/export \{([^}]+)\};/g)];
    for (const match of matches)
      for (const entry of match[1].split(",")) {
        const [original, alias] = entry.trim().split(/\s+as\s+/);
        if (original === name)
          return (await import(pathToFileURL(join(host, "dist", file))))[
            alias || original
          ];
      }
  }
  throw new Error(`Actual host export ${name} not found under ${host}/dist`);
}
for (const d of [
  "home",
  "state",
  "workspace",
  "xdg-config",
  "xdg-data",
  "xdg-cache",
  "xdg-state",
])
  await mkdir(join(root, d), { recursive: true });
for (const [key, val] of Object.entries({
  OPENCLAW_HOME: "home",
  OPENCLAW_STATE_DIR: "state",
  XDG_CONFIG_HOME: "xdg-config",
  XDG_DATA_HOME: "xdg-data",
  XDG_CACHE_HOME: "xdg-cache",
  XDG_STATE_HOME: "xdg-state",
}))
  process.env[key] = join(root, val);
process.env.OPENCLAW_CONFIG_PATH = join(root, "openclaw.json");
process.env.OPENCLAW_NO_RESPAWN = "1";
process.env.OPENCLAW_DISABLE_DISCOVERY = "1";
// Ignore ambient credentials/config for the providers used by the fixture.
for (const key of Object.keys(process.env))
  if (/^(OPENVIKING_|OV_|ANTHROPIC_|OPENAI_|ARK_|GEMINI_)/.test(key))
    delete process.env[key];
process.chdir(join(root, "workspace"));
let compactMode = false;
const requests = [];
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : {};
    const path = new URL(req.url, "http://localhost").pathname;
    const headers = Object.fromEntries(
      ["x-openviking-actor-peer", "x-openviking-account", "x-openviking-user"]
        .filter((name) => typeof req.headers[name] === "string")
        .map((name) => [name, req.headers[name]]),
    );
    const item = { at: Date.now(), method: req.method, path, headers, body };
    requests.push(item);
    await appendFile(join(root, "requests.jsonl"), JSON.stringify(item) + "\n");
    res.setHeader("content-type", "application/json");
    if (path.endsWith("/chat/completions")) {
      const tool = (body.tools || []).find(
        (t) => t.function?.name === "openviking__search",
      );
      const hasResult = (body.messages || []).some((m) => m.role === "tool");
      const call = Boolean(tool && !hasResult && !compactMode);
      const text = compactMode
        ? "Summary: Alice prefers jasmine tea. The OpenViking search returned fixture evidence."
        : "OpenClaw fixture answer: jasmine tea. " +
          "Synthetic acceptance detail. ".repeat(160);
      const message = call
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_ov_search_1",
                type: "function",
                function: {
                  name: tool.function.name,
                  arguments: JSON.stringify({
                    query: "jasmine tea acceptance",
                  }),
                },
              },
            ],
          }
        : { role: "assistant", content: text };
      if (body.stream) {
        res.setHeader("content-type", "text/event-stream");
        const delta = call
          ? {
              role: "assistant",
              tool_calls: [{ index: 0, ...message.tool_calls[0] }],
            }
          : { role: "assistant", content: text };
        res.write(
          "data: " +
            JSON.stringify({
              id: "chatcmpl-fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture-model",
              choices: [{ index: 0, delta, finish_reason: null }],
            }) +
            "\n\n",
        );
        res.write(
          "data: " +
            JSON.stringify({
              id: "chatcmpl-fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture-model",
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: call ? "tool_calls" : "stop",
                },
              ],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 1100,
                total_tokens: 2100,
              },
            }) +
            "\n\n",
        );
        res.end("data: [DONE]\n\n");
      } else
        res.end(
          JSON.stringify({
            id: "chatcmpl-fixture",
            object: "chat.completion",
            created: 1,
            model: "fixture-model",
            choices: [
              {
                index: 0,
                message,
                finish_reason: call ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 1100,
              total_tokens: 2100,
            },
          }),
        );
      return;
    }
    if (path === "/mcp") {
      if (req.method === "GET") {
        res.statusCode = 405;
        res.end("{}");
        return;
      }
      if (req.method === "DELETE" || body.id === undefined) {
        res.statusCode = 202;
        res.end();
        return;
      }
      let result = {};
      if (body.method === "initialize")
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "ov-fixture", version: "1" },
        };
      if (body.method === "tools/list")
        result = {
          tools: [
            {
              name: "search",
              description:
                "Search OpenViking context for relevant saved information.",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
            },
          ],
        };
      if (body.method === "tools/call")
        result = {
          content: [
            { type: "text", text: "MCP_FIXTURE_SEARCH_SUCCESS: jasmine tea" },
          ],
        };
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    let result = {};
    if (path.endsWith("/content/read"))
      result = "Profile fixture: prefers concise responses.";
    if (path.endsWith("/fs/ls")) result = [];
    if (path.endsWith("/search/recall") || path.endsWith("/search/search"))
      result = {
        rendered: "RECALL_FIXTURE_MARKER: Alice prefers jasmine tea.",
        entries: [],
        stats: {},
      };
    if (path.endsWith("/health")) result = { healthy: true };
    if (path.endsWith("/messages/batch"))
      result = { accepted: body.messages?.length || 0 };
    res.end(JSON.stringify({ status: "ok", result }));
  } catch (err) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: String(err) }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const config = {
  gateway: { mode: "local" },
  agents: {
    defaults: {
      workspace: join(root, "workspace"),
      model: { primary: "fixture/fixture-model" },
      sandbox: { mode: "off" },
      skipBootstrap: true,
      compaction: { mode: "default", keepRecentTokens: 1024 },
    },
    entries: { main: {} },
  },
  models: {
    mode: "replace",
    providers: {
      fixture: {
        baseUrl: base + "/v1",
        apiKey: "synthetic-model-key",
        api: "openai-completions",
        models: [
          {
            id: "fixture-model",
            name: "Fixture model",
            contextWindow: 64000,
            maxTokens: 8000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  },
  tools: { allow: ["openviking__search"] },
  plugins: {
    allow: ["openviking"],
    load: { paths: [plugin] },
    slots: { contextEngine: "openviking" },
    entries: {
      openviking: {
        enabled: true,
        hooks: { allowConversationAccess: true, allowPromptInjection: true },
        config: {
          baseUrl: base,
          apiKey: "synthetic-ov-key",
          peer_role: "sender",
          autoRecallTimeoutMs: 10000,
          emitStandardDiagnostics: true,
        },
      },
    },
  },
  logging: { level: "debug", file: join(root, "openclaw.log") },
};
await writeFile(
  process.env.OPENCLAW_CONFIG_PATH,
  JSON.stringify(config, null, 2),
);
await writeFile(
  join(root, "metadata.json"),
  JSON.stringify(
    {
      root,
      host,
      plugin,
      base,
      hostVersion: hostPackage.version,
      node: process.version,
    },
    null,
    2,
  ),
);
let sessionId = randomUUID();
const sessionKey = "agent:main:acceptance";
console.log("PROBE_ROOT=" + root);
try {
  const loadAndActivateRootPluginRegistry = await hostExport(
    "loadAndActivateRootPluginRegistry",
    "loader-",
  );
  loadAndActivateRootPluginRegistry({
    config,
    workspaceDir: join(root, "workspace"),
  });
  const { agentCommandFromIngress } = await import(
    pathToFileURL(join(host, "dist/plugin-sdk/agent-runtime.js"))
  );
  const createUserTurnTranscriptRecorder = await hostExport(
    "createUserTurnTranscriptRecorder",
    "user-turn-transcript-",
  );
  for (let turn = 1; turn <= 2; turn++) {
    const prompt =
      turn === 1
        ? "Search your context for jasmine tea acceptance and tell me the result."
        : "Continue this synthetic acceptance conversation. " +
          "Jasmine tea preference. ".repeat(240);
    // Drive the real channel producer's recorder, preserving sender attribution in SQLite.
    const recorder = createUserTurnTranscriptRecorder({
      input: {
        text: prompt,
        sender: {
          id: "alice:acceptance",
          name: "Alice Fixture",
          identity: {
            type: "observation",
            id: "alice:acceptance",
            pluginId: "telegram",
            accountId: null,
            senderKind: "human",
          },
        },
        senderIsOwner: true,
      },
      target: {
        sessionId,
        sessionKey,
        agentId: "main",
        storePath: join(root, "state/agents/main/agent/openclaw-agent.sqlite"),
        cwd: join(root, "workspace"),
        config,
      },
    });
    const result = await agentCommandFromIngress({
      message: prompt,
      sessionId,
      sessionKey,
      agentId: "main",
      allowModelOverride: false,
      deliver: false,
      messageChannel: "telegram",
      runContext: {
        senderId: "alice:acceptance",
        messageChannel: "telegram",
        chatId: "fixture-room",
      },
      timeout: "60",
      cleanupBundleMcpOnRunEnd: true,
      userTurnTranscriptRecorder: recorder,
    });
    await writeFile(
      join(root, `turn-${turn}.json`),
      JSON.stringify(result, null, 2),
    );
    console.log("TURN_COMPLETE", turn);
  }
  const db = new DatabaseSync(
    join(root, "state/agents/main/agent/openclaw-agent.sqlite"),
    { readOnly: true },
  );
  sessionId = db
    .prepare(
      "select session_id from session_windows where session_key = ? order by created_at desc limit 1",
    )
    .get(sessionKey).session_id;
  const persisted = db
    .prepare(
      "select event_json from transcript_events where session_id = ? order by seq",
    )
    .all(sessionId)
    .map((x) => JSON.parse(x.event_json));
  await writeFile(
    join(root, "persisted-transcript.json"),
    JSON.stringify(persisted, null, 2),
  );
  const outbox = db.prepare("select * from context_engine_turn_outbox").all();
  await writeFile(join(root, "outbox.json"), JSON.stringify(outbox, null, 2));
  db.close();
  const compactEmbeddedAgentSession = await hostExport(
    "compactEmbeddedAgentSession",
    "embedded-agent-",
  );
  const withAgentPluginRegistry = await hostExport(
    "withAgentPluginRegistry",
    "runtime-plugins-",
  );
  compactMode = true;
  const compact = await withAgentPluginRegistry({
    config,
    workspaceDir: join(root, "workspace"),
    run: () =>
      compactEmbeddedAgentSession({
        sessionId,
        sessionKey,
        agentId: "main",
        agentDir: join(root, "state/agents/main/agent"),
        sessionFile: sessionKey,
        workspaceDir: join(root, "workspace"),
        config,
        provider: "fixture",
        model: "fixture-model",
        senderId: "alice:acceptance",
        force: true,
        trigger: "manual",
        tokenBudget: 2048,
        customInstructions: "Summarize this synthetic acceptance session.",
      }),
  });
  await writeFile(join(root, "compact.json"), JSON.stringify(compact, null, 2));
  console.log("COMPACT_RESULT", JSON.stringify(compact));
  assert.equal(compact.ok, true, "host compaction ok");
  assert.equal(compact.compacted, true, "host actually compacted");
} catch (error) {
  await writeFile(join(root, "error.txt"), error.stack || String(error));
  console.error(error);
  process.exitCode = 1;
} finally {
  const model = requests.filter((x) => x.path.endsWith("/chat/completions"));
  const capture = requests.filter((x) => x.path.endsWith("/messages/batch"));
  const evidence = {
    host: `actual npm openclaw@${hostPackage.version}`,
    model: "local scripted OpenAI-compatible fixture",
    backend: "local recording OV/MCP fixture",
    sessionId,
    sessionKey,
    modelRequests: model.length,
    contextInjected: model.some((x) =>
      JSON.stringify(x.body).includes("RECALL_FIXTURE_MARKER"),
    ),
    toolsAdvertised: model.map((x) =>
      (x.body.tools || []).map((t) => t.function?.name),
    ),
    mcpCalls: requests.filter(
      (x) => x.path === "/mcp" && x.body.method === "tools/call",
    ),
    capture,
    commits: requests.filter((x) => x.path.endsWith("/commit")),
  };
  await writeFile(
    join(root, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log(
    "EVIDENCE",
    JSON.stringify({
      root,
      modelRequests: evidence.modelRequests,
      contextInjected: evidence.contextInjected,
      toolCalls: evidence.mcpCalls.length,
      captures: capture.length,
      commits: evidence.commits.length,
    }),
  );
  if (!process.exitCode) {
    try {
      const captures = capture.flatMap((x) => x.body.messages || []);
      const human = captures.filter((x) => x.peer_id === "alice_acceptance");
      const transcript = JSON.parse(
        await readFile(join(root, "persisted-transcript.json"), "utf8"),
      );
      const users = transcript.filter(
        (x) => x.type === "message" && x.message.role === "user",
      );
      assert.equal(
        evidence.contextInjected,
        true,
        "context injection reached actual model",
      );
      assert.equal(
        evidence.mcpCalls.length,
        1,
        "actual model-selected MCP dispatch",
      );
      assert.equal(evidence.mcpCalls[0].body.params.name, "search");
      assert.equal(
        evidence.mcpCalls[0].headers["x-openviking-actor-peer"],
        "alice_acceptance",
      );
      assert.ok(
        model.some((x) =>
          JSON.stringify(x.body.messages).includes(
            "MCP_FIXTURE_SEARCH_SUCCESS",
          ),
        ),
        "MCP result reached next model request",
      );
      assert.equal(capture.length, 2, "one capture batch per accepted turn");
      assert.equal(human.length, 2, "only human messages carry sender peers");
      assert.equal(
        captures.length,
        6,
        "user, assistant call, tool result, final answer then user and assistant",
      );
      assert.ok(
        captures.every((x) => x.turn_id),
        "host advancement keys reach backend",
      );
      assert.equal(
        new Set(captures.map((x) => x.turn_id)).size,
        6,
        "stable unique per-message turn ids",
      );
      assert.equal(users.length, 2, "no duplicate transcript users");
      assert.ok(
        users.every(
          (x) =>
            x.message.__openclaw.senderId === "alice:acceptance" &&
            x.message.__openclaw.senderIsOwner === true,
        ),
        "host persisted sender metadata including owner",
      );
      assert.ok(
        captures.every(
          (x) => !JSON.stringify(x).includes("RECALL_FIXTURE_MARKER"),
        ),
        "injected recall excluded from captures",
      );
      assert.equal(
        evidence.commits.length,
        1,
        "one backend commit after native compaction",
      );
      assert.ok(
        evidence.commits[0].at >= capture.at(-1).at,
        "commit follows completed capture",
      );
      assert.equal(
        JSON.parse(await readFile(join(root, "outbox.json"), "utf8")).length,
        0,
        "host durable outbox fully acknowledged",
      );
      const summary = {
        passed: true,
        host: hostPackage.version,
        node: process.version,
        actualHostEntrypoint:
          "agentCommandFromIngress + actual createUserTurnTranscriptRecorder; manual compactEmbeddedAgentSession",
        fixtures: [
          "OpenAI streaming model",
          "OpenViking HTTP and MCP backend",
          "synthetic sender/channel metadata",
        ],
        modelRequests: model.length,
        capturedMessages: captures.length,
        capturedHumanPeers: human.length,
        mcpSearchCalls: evidence.mcpCalls.length,
        compactionCommits: evidence.commits.length,
      };
      await writeFile(
        join(root, "summary.json"),
        JSON.stringify(summary, null, 2),
      );
      console.log("PASS", JSON.stringify(summary));
    } catch (error) {
      process.exitCode = 1;
      console.error("ASSERTION_FAILURE", error);
      await writeFile(
        join(root, "assertion-error.txt"),
        error.stack || String(error),
      );
    }
  }
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
process.exit(process.exitCode || 0);
