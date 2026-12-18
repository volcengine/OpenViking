/**
 * What the fixtures cannot say about the MiniMax Code adapter: the hook file it
 * installs, that no write leaves the hook, and a session driven through the
 * flow with the transcripts MiniMax Code 0.8.9 wrote (fixtures/, DESIGN.md).
 */

import assert from "node:assert/strict";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { mayDetach, runStage } from "../../lib/flow/index.mjs";
import {
  buildConfigForTest,
  readRequestBody,
  scrubOpenVikingEnv,
  withMockOpenViking,
  writeCredentialFiles,
  writeJson,
} from "../../../memory-plugin-shared/testing/support.mjs";
import { decode, stripLeadingHookContext } from "./decode.mjs";
import host from "./host.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures");
const SESSION = "mvs_00000000000000000000000000000008";

test("hooks.json registers the five lifecycle events and the guard, within MiniMax Code's limits", () => {
  const { hooks } = JSON.parse(readFileSync(join(HERE, "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(hooks).sort(), ["PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
  const timeouts = Object.fromEntries(Object.entries(hooks).map(([event, [group]]) => [event, group.hooks[0].timeout]));
  assert.deepEqual(timeouts, { SessionStart: 10, UserPromptSubmit: 10, PreToolUse: 5, Stop: 10, PreCompact: 10, SessionEnd: 3 });
  // A list of plain names is matched exactly, case-sensitively, against the
  // lowercase tool names; an empty matcher would match nothing.
  assert.equal(hooks.PreToolUse[0].matcher, "read|glob|grep|edit|write|bash");
  assert.match(hooks.PreToolUse[0].hooks[0].command, /scripts\/uri-guard\.mjs /);
});

test("every write event finishes inside the hook, even with writePathAsync on", () => {
  const cfg = { ...buildConfigForTest("mcode"), writePathAsync: true, autoCapture: true };
  for (const event of ["stop", "pre-compact", "session-end"]) assert.equal(mayDetach(host, event, cfg), false, event);
  assert.equal(host.events["subagent-stop"], undefined);
});

/** A mock OpenViking, a session transcript and `run(event, fixture, extra)`. */
async function withSession(t, fn) {
  const restore = scrubOpenVikingEnv();
  t.after(restore);
  const files = await writeCredentialFiles("ov-mcode-", { ovcli: { url: "http://127.0.0.1:9", api_key: "k" }, ov: {} });
  t.after(() => rmSync(files.dir, { recursive: true, force: true }));
  const transcript = join(files.dir, "session.compatible.jsonl");
  const seen = [];
  const handler = async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    seen.push({ call: `${req.method} ${path}`, body: await readRequestBody(req) });
    return writeJson(res, { status: "ok", result: {} });
  };
  await withMockOpenViking(handler, async (url) => {
    Object.assign(process.env, files.env, {
      OPENVIKING_URL: url,
      OPENVIKING_HOOK_STATE_DIR: join(files.dir, "hook-state"),
      OPENVIKING_PENDING_DIR: join(files.dir, "pending"),
      OPENVIKING_STATE_DIR: join(files.dir, "state"),
    });
    const run = (event, fixture, extra = {}) => {
      if (fixture) copyFileSync(join(FIXTURES, fixture), transcript);
      return runStage(host, event, { session_id: SESSION, cwd: files.dir, transcript_path: transcript, ...extra });
    };
    const batches = () => seen.filter((entry) => entry.call.endsWith("/messages/batch")).map((entry) => entry.body.messages);
    const commits = () => seen.filter((entry) => entry.call.endsWith("/commit"));
    await fn({ run, seen, batches, commits });
  });
}

test("a TUI session: turns once each across a compaction, commits at PreCompact and SessionEnd", async (t) => {
  await withSession(t, async ({ run, seen, batches, commits }) => {
    await run("session-start", "empty.jsonl", { source: "startup" });
    await run("user-prompt-submit", "empty.jsonl", { prompt: "tui first prompt plain" });
    assert.equal(batches().length, 0);

    await run("stop", "tui-read.jsonl");
    assert.deepEqual(batches()[0].map((message) => message.role), ["user", "assistant", "user", "assistant", "assistant", "assistant"]);

    await run("pre-compact", "pre-compact.jsonl", { trigger: "manual" });
    assert.equal(batches()[1].length, 4, "the subagent turn");
    assert.equal(commits().length, 1);

    await run("session-start", "after-compact.jsonl", { source: "compact" });
    await run("stop", "after-compact.jsonl");
    assert.deepEqual(batches()[2].map((message) => message.parts[0].text), [
      "after compact plain prompt",
      "MOCK_TEXT_REPLY to: <system-reminder> <agent-context> sessionId: mvs_000000000",
    ]);

    // Nothing new: the 2 s budget still issues the commit.
    const before = seen.length;
    await run("session-end", "after-compact.jsonl", { reason: "clear" });
    assert.deepEqual(seen.slice(before).map((entry) => entry.call), [`POST /api/v1/sessions/mc-${SESSION}/commit`]);

    const ids = batches().flat().map((message) => message.turn_id);
    assert.equal(new Set(ids).size, ids.length, "no turn sent twice");
    assert.equal(ids.length, 12);
  });
});

test("the plugin's own hook context is not captured back", async (t) => {
  await withSession(t, async ({ run, batches }) => {
    await run("stop", "hook-context.jsonl");
    await run("stop", "notice.jsonl");
    await run("stop", "ptc-notice.jsonl");
    const sent = JSON.stringify(batches());
    assert.ok(sent.includes("ctx injection test"));
    assert.ok(sent.includes("please PTC_VBASH now"));
    assert.doesNotMatch(sent, /MARK-SS-123|MARK-UPS-123|NOTICE-MARK-789|plugin-hook-context|URI guard|PROFILE_MARKER|RECALL_MARKER/);
  });
});

test("a stale SubagentStop entry from an earlier install does nothing", async (t) => {
  await withSession(t, async ({ run, seen }) => {
    assert.deepEqual(await run("subagent-stop", "plain.jsonl", { agent_id: "mvs_child" }), {});
    assert.equal(seen.length, 0);
  });
});

test("hook-context stripping is linear: 200 blocks in a tool result and in a prompt decode at once", () => {
  const blocks = "<plugin-hook-context>x</plugin-hook-context>".repeat(200);
  const reminder = "<system-reminder>\nsessionId: mvs_00000000000000000000000000000030\n</system-reminder>\n\n";
  const records = [
    { uuid: "projection-0-0000000000000001", type: "user", message: { role: "user", content: [{ type: "text", text: `${reminder}${blocks} typed` }] } },
    { uuid: "projection-1-0000000000000002", type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "cat x" } }] } },
    {
      uuid: "projection-2-0000000000000003",
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "t1",
          content: [{ type: "text", text: `${blocks} and more output` }, { type: "text", text: blocks }],
        }],
      },
    },
  ];
  const text = records.map((record) => JSON.stringify(record)).join("\n");
  const started = performance.now();
  const { turns } = decode({ text });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 100, `decode took ${elapsed.toFixed(1)} ms`);
  // One wrapper is the hook context; what follows it is what the user typed.
  assert.equal(turns[0].content, `${reminder}${blocks.slice("<plugin-hook-context>x</plugin-hook-context>".length)} typed`);
  // A block that is hook context and nothing else is dropped; one with other text stays as it is.
  assert.equal(turns[2].payload.content[0].output, `${blocks} and more output`);
  assert.equal(stripLeadingHookContext(`${reminder}${blocks}`), `${reminder}${blocks.slice("<plugin-hook-context>x</plugin-hook-context>".length)}`);
});
