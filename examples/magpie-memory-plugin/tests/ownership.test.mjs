import assert from "node:assert/strict";
import { mkdtemp, access, mkdir, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasNativeContext, memoryBlock } from "../conversation.mjs";
import { nativeOwner, captureDirectory } from "../capture.mjs";
import { connectionScope, flowConfig } from "../scope.mjs";

const envelope = '<openviking-context source="session-start">\nSaved user profile\n</openviking-context>';
function wire(protocol, text) {
  return protocol === "gemini" ? { contents: [{ role: "user", parts: [{ text }] }] }
    : protocol === "responses" ? { input: [{ role: "user", content: [{ type: "input_text", text }] }] }
      : { messages: [{ role: "user", content: [{ type: "text", text }] }] };
}
for (const protocol of ["chat", "anthropic", "responses", "gemini"]) {
  test(`${protocol} recognizes complete unquoted memory envelopes`, () => {
    for (const text of [envelope, `${envelope}\nMy question`, `My question\n${envelope}`,
      "<relevant-memories>native memory</relevant-memories>", "<relevant-memory>native memory</relevant-memory>", "<memory-context>native memory</memory-context>"])
      assert.equal(hasNativeContext(wire(protocol, text), protocol), true);
  });
  test(`${protocol} ignores marker mentions, quoted examples and incomplete envelopes`, () => {
    for (const text of [
      "What does <openviking-context> mean?",
      "<openviking-context>",
      "<openviking-context></openviking-context>",
      `[OpenViking memory context]\nWhat does this old header mean?`,
      `Explain this inline example: ${envelope}`,
      `\`\`\`xml\n${envelope}\n\`\`\``,
      `\`\`\`\`markdown\n\`\`\`xml\n${envelope}\n\`\`\`\n\`\`\`\``,
      `~~~xml\n${envelope}\n~~~`,
      envelope.split("\n").map((line) => `> ${line}`).join("\n"),
      envelope.split("\n").map((line) => `    ${line}`).join("\n"),
    ]) assert.equal(hasNativeContext(wire(protocol, text), protocol), false, text);
    // Structural fields and non-text tool payloads cannot claim native ownership.
    assert.equal(hasNativeContext({ ...wire(protocol, "Normal question"), model: envelope }, protocol), false);
  });
}

test("native system text remains recognized but quoted system documentation does not", () => {
  assert.equal(hasNativeContext({ system: [{ type: "text", text: envelope }] }, "anthropic"), true);
  assert.equal(hasNativeContext({ systemInstruction: { parts: [{ text: envelope }] } }, "gemini"), true);
  assert.equal(hasNativeContext({ instructions: envelope }, "responses"), true);
  assert.equal(hasNativeContext({ messages: [{ role: "system", content: envelope }] }, "chat"), true);
  assert.equal(hasNativeContext({ messages: [{ role: "system", content: `Documentation:\n\`\`\`xml\n${envelope}\n\`\`\`` }] }, "chat"), false);
});

test("a user's marker question does not persist native ownership for later turns", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ov-magpie-ownership-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, baseUrl: "http://localhost:1", apiKey: "fixture", nativeAgents: [] };
  const ctx = { protocol: "chat", agent: "pi", session: "marker-question", cwd: "/fixture" };
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", "Explain <openviking-context> please")), false);
  await assert.rejects(access(captureDirectory(cfg, ctx)));
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", "My next ordinary question")), false);
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", envelope)), true);
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", "Later without a marker")), true);
});


test("own context blocks and bare MCP tool names never claim native ownership", () => {
  // The flow's output carries its own envelopes; the injected block must not.
  const own = memoryBlock(`${envelope}\n\n<openviking-context>\nRecalled item\n</openviking-context>`);
  assert.equal(own.match(/<\/?openviking-context\b/g).length, 2);
  assert.doesNotMatch(own, /openviking context marker/);
  for (const protocol of ["chat", "anthropic", "responses", "gemini"]) {
    assert.equal(hasNativeContext(wire(protocol, '<openviking-context source="magpie-recall">local memory</openviking-context>'), protocol), false);
    assert.equal(hasNativeContext(wire(protocol, `Question\n\n${own}`), protocol), false);
    const request = { ...wire(protocol, "Normal question"), tools: [
      { type: "function", function: { name: "mcp__openviking__find" } },
      { name: "openviking_remember" },
    ] };
    assert.equal(hasNativeContext(request, protocol), false);
  }
});

test("sticky native ownership removes only this connection's unsent queues", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ov-magpie-native-cleanup-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, baseUrl: "http://localhost:1", apiKey: "fixture", nativeAgents: [] };
  const ctx = { protocol: "chat", agent: "pi", session: "owned" };
  const peer = { ...ctx, session: "other" };
  const own = [join(captureDirectory(cfg, ctx), "pending"), flowConfig(cfg, connectionScope(cfg, ctx)).pendingDir];
  const rotated = { ...cfg, apiKey: "another-identity" };
  const others = [join(captureDirectory(cfg, peer), "pending"), flowConfig(cfg, connectionScope(cfg, peer)).pendingDir,
    join(captureDirectory(rotated, ctx), "pending"), flowConfig(rotated, connectionScope(rotated, ctx)).pendingDir];
  for (const directory of [...own, ...others]) { await mkdir(directory, { recursive: true }); await writeFile(join(directory, "pending.json"), "{}"); }
  await writeFile(join(captureDirectory(cfg, ctx), "start"), "retained-binding");
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", envelope)), true);
  for (const directory of own) await assert.rejects(access(directory), { code: "ENOENT" });
  for (const directory of others) assert.deepEqual(await readdir(directory), ["pending.json"]);
  await access(join(captureDirectory(cfg, ctx), "start"));
  assert.equal(await nativeOwner(cfg, ctx, wire("chat", "Later without envelope")), true);
  assert.equal(await nativeOwner(cfg, peer, wire("chat", "Other session")), false);
});


test("Claude's installed hook labels expose native envelopes only in system context", () => {
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const framed = `${event} hook additional context: ${envelope}`;
    for (const protocol of ["chat", "anthropic", "responses", "gemini"]) {
      const system = protocol === "anthropic" ? { system: [{ type: "text", text: framed }] }
        : protocol === "responses" ? { instructions: framed }
        : protocol === "gemini" ? { systemInstruction: { parts: [{ text: framed }] } }
        : { messages: [{ role: "system", content: framed }] };
      assert.equal(hasNativeContext(system, protocol), true, `${protocol} ${event}`);
      assert.equal(hasNativeContext(wire(protocol, framed), protocol), false, "user documentation is not a hook");
    }
    assert.equal(hasNativeContext({ system: `\`\`\`xml\n${framed}\n\`\`\`` }, "anthropic"), false);
    assert.equal(hasNativeContext({ system: `Example: ${framed}` }, "anthropic"), false);
  }
});

test("the observed Claude 2.1.337 system message from native hooks yields", () => {
  const nativeRequest = { messages: [
    { role: "user", content: "Run the native plugin acceptance search." },
    { role: "system", content: [{ type: "text", cache_control: { type: "ephemeral" }, text:
      'SessionStart hook additional context: <openviking-context source="session-start">\n'
      + '<user-profile uri="viking://user/acceptance/memories/profile.md">\nNATIVE_PLUGIN_PROFILE_ACCEPTANCE\n</user-profile>\n</openviking-context>\n\n'
      + 'UserPromptSubmit hook additional context: <openviking-context>\nNATIVE_PLUGIN_RECALL_ACCEPTANCE\n</openviking-context>' }] },
  ] };
  assert.equal(hasNativeContext(nativeRequest, "anthropic"), true);
});
