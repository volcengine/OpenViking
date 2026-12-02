import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  expectExit,
  readRequestBody,
  runHookScript,
  withMockOpenViking,
  writeJson,
} from "../../memory-plugin-shared/testing/support.mjs";
import { copilot } from "../hosts/copilot.mjs";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = resolve(pluginRoot, "scripts", "hook.mjs");
const guardEntry = resolve(pluginRoot, "scripts", "uri-guard.mjs");

const event = (value) => `${JSON.stringify(value)}\n`;

function sessionEvents({ sid = "11111111-2222-3333-4444-555555555555", final = "Ship on Friday." } = {}) {
  return [
    { type: "session.start", data: { sessionId: sid }, id: "e0" },
    { type: "user.message", data: { content: "When do we ship?", transformedContent: "When do we ship?" }, id: "e1" },
    {
      type: "assistant.message",
      data: {
        content: "",
        toolRequests: [{ toolCallId: "call_1", name: "view", arguments: { path: "/tmp/a.txt" } }],
      },
      id: "e2",
    },
    {
      type: "tool.execution_complete",
      data: { toolCallId: "call_1", success: true, result: { content: "hello ov" } },
      id: "e3",
    },
    { type: "assistant.message", data: { content: final, toolRequests: [] }, id: "e4" },
  ].map(event).join("");
}

function baseEnv(root, baseUrl, extra = {}) {
  return {
    OPENVIKING_BASE_URL: baseUrl,
    OPENVIKING_API_KEY: "test-key",
    OPENVIKING_CREDENTIAL_SOURCE: "env",
    OPENVIKING_HOME: join(root, "home"),
    OPENVIKING_HOOK_STATE_DIR: join(root, "state"),
    OPENVIKING_PENDING_DIR: join(root, "pending"),
    OPENVIKING_MEMORY_ENABLED: "1",
    OPENVIKING_AUTO_RECALL: "1",
    OPENVIKING_AUTO_CAPTURE: "1",
    OPENVIKING_AUTO_COMMIT_ON_COMPACT: "1",
    COPILOT_HOME: join(root, "copilot"),
    ...extra,
  };
}

async function runHook(hookEvent, input, env, cwd = rootCwd()) {
  const result = await runHookScript(hookEntry, {
    argv: [hookEvent, "copilot"],
    input,
    env,
    cwd,
    inheritOpenVikingEnv: false,
  });
  return JSON.parse(expectExit(result).stdout.trim() || "{}");
}

function rootCwd() {
  return mkdtempSync(join(tmpdir(), "openviking-copilot-cwd-"));
}

test("the Copilot install contains the hook, MCP and skill entrypoints it documents", () => {
  for (const file of [
    "hosts/copilot/hooks.json",
    "hosts/copilot/.mcp.json",
    "hosts/copilot/openviking.integration.json",
    "hosts/copilot.mjs",
    "hosts/copilot-turns.mjs",
    "scripts/hook.mjs",
    "scripts/uri-guard.mjs",
    "servers/mcp-proxy.mjs",
    "hosts/copilot/skills/openviking-memory/SKILL.md",
    "hosts/copilot/skills/openviking-skills/SKILL.md",
    "hosts/copilot/skills/ov-experience-memory/SKILL.md",
    "hosts/copilot/skills/openviking-rule-search/SKILL.md",
    "hosts/copilot/skills/ov-memory-doctor/SKILL.md",
  ]) {
    assert.ok(existsSync(join(pluginRoot, file)), `${file} must exist`);
  }
  const plugin = JSON.parse(readFileSync(join(pluginRoot, "plugin.json"), "utf8"));
  const integration = JSON.parse(readFileSync(join(pluginRoot, "hosts", "copilot", "openviking.integration.json"), "utf8"));
  const hooks = JSON.parse(readFileSync(join(pluginRoot, "hosts", "copilot", "hooks.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(pluginRoot, "hosts", "copilot", ".mcp.json"), "utf8"));
  assert.equal(plugin.version, integration.version);
  assert.deepEqual(integration.clients, ["copilot"]);
  assert.deepEqual(Object.keys(hooks.hooks), [
    "sessionStart",
    "userPromptSubmitted",
    "preToolUse",
    "agentStop",
    "preCompact",
    "sessionEnd",
  ]);
  assert.equal(mcp.mcpServers.openviking.type, "stdio");
});

test("Copilot envelopes use additionalContext only where the harness reads it", () => {
  assert.deepEqual(copilot.envelope("sessionStart", "profile"), { additionalContext: "profile" });
  assert.deepEqual(copilot.envelope("userPromptSubmitted", "recall"), { additionalContext: "recall" });
  assert.deepEqual(copilot.envelope("agentStop", "ignored"), {});
  assert.deepEqual(copilot.envelope("userPromptSubmitted", ""), {});
});

test("the URI guard maps Copilot file tools and leaves shell commands alone", () => {
  assert.equal(copilot.guard({ toolName: "view", toolArgs: { path: "viking://~/memories/profile.md" } }).permissionDecision, "deny");
  assert.match(
    copilot.guard({ toolName: "view", toolArgs: { path: "viking://~/memories/profile.md" } }).permissionDecisionReason,
    /OpenViking MCP read/,
  );
  assert.equal(copilot.guard({ toolName: "create", toolArgs: { path: "viking://~/notes/a.md" } }).permissionDecision, "deny");
  assert.equal(copilot.guard({ toolName: "edit", toolArgs: { path: "viking://~/notes/a.md" } }).permissionDecision, "deny");
  assert.deepEqual(copilot.guard({ toolName: "view", toolArgs: { path: "/tmp/a.txt" } }), {});
  assert.deepEqual(copilot.guard({ toolName: "bash", toolArgs: { command: "cat viking://~/a.md" } }), {});
});

test("userPromptSubmitted injects the recall block as additionalContext", async () => {
  const root = mkdtempSync(join(tmpdir(), "openviking-copilot-recall-"));
  await withMockOpenViking(async (req, res) => {
    await readRequestBody(req);
    writeJson(res, { result: { digest: "MOCK-RECALL: ship on Friday", entries: [], stats: {} } });
  }, async (base) => {
    const out = await runHook("userPromptSubmitted", {
      sessionId: "11111111-2222-3333-4444-555555555555",
      timestamp: Date.now(),
      cwd: root,
      prompt: "when do we ship?",
    }, baseEnv(root, base));
    assert.match(out.additionalContext, /MOCK-RECALL: ship on Friday/);
  });
});

test("agentStop captures text and tool evidence, advances once, and commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "openviking-copilot-capture-"));
  const sid = "11111111-2222-3333-4444-555555555555";
  const transcript = join(root, "events.jsonl");
  writeFileSync(transcript, sessionEvents({ sid }));
  const batches = [];
  let commits = 0;
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req);
    if (req.url.endsWith("/messages/batch")) batches.push(body);
    else if (req.url.endsWith("/commit")) commits += 1;
    writeJson(res, { result: { status: "ok" } });
  }, async (base) => {
    const env = baseEnv(root, base, { OPENVIKING_COMMIT_TURN_THRESHOLD: "1" });
    await runHook("agentStop", {
      sessionId: sid,
      timestamp: Date.now(),
      cwd: root,
      transcriptPath: transcript,
      stopReason: "end_turn",
      stop_hook_active: false,
    }, env);
    assert.equal(batches.length, 1);
    assert.equal(commits, 1);
    const messages = batches[0].messages;
    assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "assistant", "assistant"]);
    assert.equal(messages[1].parts[0].tool_name, "view");
    assert.equal(messages[2].parts[0].tool_output, "hello ov");
    assert.equal(messages[3].parts[0].text, "Ship on Friday.");

    // A second stop over the same log has nothing new to send.
    await runHook("agentStop", {
      sessionId: sid,
      timestamp: Date.now(),
      cwd: root,
      transcriptPath: transcript,
      stopReason: "end_turn",
      stop_hook_active: false,
    }, env);
    assert.equal(batches.length, 1);
  });
});

test("sessionEnd reads the harness transcript path when the payload has none", async () => {
  const root = mkdtempSync(join(tmpdir(), "openviking-copilot-end-"));
  const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const transcript = join(root, "copilot", "session-state", sid, "events.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, sessionEvents({ sid, final: "The last word." }));
  const batches = [];
  let commits = 0;
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req);
    if (req.url.endsWith("/messages/batch")) batches.push(body);
    else if (req.url.endsWith("/commit")) commits += 1;
    writeJson(res, { result: { status: "ok" } });
  }, async (base) => {
    await runHook("sessionEnd", {
      sessionId: sid,
      timestamp: Date.now(),
      cwd: root,
      reason: "complete",
    }, baseEnv(root, base));
    assert.equal(batches.length, 1);
    assert.equal(batches[0].messages.at(-1).parts[0].text, "The last word.");
    assert.equal(commits, 1);
  });
});

test("sessionEnd commits what earlier events captured even when the transcript is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "openviking-copilot-unreadable-"));
  const previous = process.env.OPENVIKING_PENDING_DIR;
  process.env.OPENVIKING_PENDING_DIR = join(root, "pending");
  try {
    const calls = [];
    const ctx = {
      cfg: {},
      input: {},
      nativeSessionId: "11111111-2222-3333-4444-555555555555",
      sessionId: "cp-11111111-2222-3333-4444-555555555555",
      log: () => {},
      fetchJSON: async (url) => {
        calls.push(url);
        return { ok: true, result: { status: "ok" } };
      },
    };
    const gone = join(root, "session-state", "missing", "events.jsonl");

    // Nothing captured yet: a commit would only archive an empty session.
    const empty = await copilot.capture(ctx, { transcriptPath: gone, capturedSinceCommit: 0 }, "sessionEnd");
    assert.deepEqual(calls, []);
    assert.equal(empty.capturedSinceCommit, 0);

    // Turns from agentStop are already on the server and must still be committed.
    const pending = await copilot.capture(ctx, { transcriptPath: gone, capturedSinceCommit: 2 }, "sessionEnd");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /\/api\/v1\/sessions\/.+\/commit$/);
    assert.equal(pending.capturedSinceCommit, 0);
  } finally {
    if (previous === undefined) delete process.env.OPENVIKING_PENDING_DIR;
    else process.env.OPENVIKING_PENDING_DIR = previous;
  }
});

test("sessionEnd keeps trying a lock held past one attempt instead of dropping the final commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "openviking-copilot-end-lock-"));
  const sid = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const transcript = join(root, "copilot", "session-state", sid, "events.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, sessionEvents({ sid, final: "The last word." }));
  const batches = [];
  let commits = 0;
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req);
    if (req.url.endsWith("/messages/batch")) batches.push(body);
    else if (req.url.endsWith("/commit")) commits += 1;
    writeJson(res, { result: { status: "ok" } });
  }, async (base) => {
    const env = baseEnv(root, base);
    const lock = join(root, "state", "copilot", `${sid}.json.lock`);
    mkdirSync(lock, { recursive: true });
    const ending = runHook("sessionEnd", {
      sessionId: sid,
      timestamp: Date.now(),
      cwd: root,
      reason: "complete",
    }, env);
    try {
      // A single attempt gives up after 5 s; sessionEnd has to outlast it.
      await new Promise((resolve) => setTimeout(resolve, 6000));
      assert.equal(commits, 0);
    } finally {
      rmSync(lock, { recursive: true, force: true });
      await ending;
    }
    assert.equal(batches.length, 1);
    assert.equal(batches[0].messages.at(-1).parts[0].text, "The last word.");
    assert.equal(commits, 1);
  });
});

test("the installed guard entry prints the Copilot deny envelope", async () => {
  const result = await runHookScript(guardEntry, {
    argv: ["copilot"],
    input: { toolName: "view", toolArgs: { path: "viking://~/a.md" } },
    env: {},
    inheritOpenVikingEnv: false,
  });
  const out = JSON.parse(expectExit(result).stdout.trim());
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /OpenViking MCP read/);
});
