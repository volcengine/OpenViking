/** One Codex session whose hooks name more than one rollout file. */

import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildConfigForTest,
  expectExit,
  readRequestBody,
  runHookScript,
  withMockOpenViking,
  writeCredentialFiles,
  writeJson,
} from "../../../memory-plugin-shared/testing/support.mjs";
import { decode } from "./decode.mjs";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "hook.mjs");

const message = (role, text) => JSON.stringify({
  type: "response_item",
  payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});

/** `count` question/answer pairs, two turns each. */
const rollout = (name, count) => Array.from({ length: count }, (_, i) => [
  message("user", `${name} question ${i + 1}`),
  message("assistant", `${name} answer ${i + 1}`),
]).flat().join("\n");

const cfg = buildConfigForTest("codex");

/** Decode `text` as the rollout at `path`, settle every turn and store the cursor as the state file does. */
function settle(cursor, path, text) {
  const decoded = decode({ text, cursor, payload: { transcript_path: path }, cfg });
  return { sent: decoded.turns.map((turn) => turn.content), cursor: JSON.parse(JSON.stringify(decoded.cursorAfter(decoded.turns.length))) };
}

test("a session that alternates between two rollouts sends each turn once", async (t) => {
  const files = await writeCredentialFiles("ov-codex-rollouts-", { ovcli: { url: "http://127.0.0.1:9", api_key: "k" }, ov: {} });
  t.after(() => rmSync(files.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const thread = join(files.dir, "thread.jsonl");
  const window = join(files.dir, "window.jsonl");
  let sent = [];
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req);
    if (new URL(req.url, "http://127.0.0.1").pathname.endsWith("/messages/batch")) {
      sent.push(...body.messages.map((entry) => entry.parts.map((part) => part.text).join("")));
    }
    writeJson(res, { status: "ok", result: {} });
  }, async (url) => {
    const stop = async (path, text) => {
      writeFileSync(path, text);
      sent = [];
      expectExit(await runHookScript(HOOK, {
        argv: ["Stop", "codex"],
        cwd: files.dir,
        inheritOpenVikingEnv: false,
        input: { session_id: "s1", cwd: files.dir, transcript_path: path },
        env: {
          ...files.env,
          OPENVIKING_URL: url,
          OPENVIKING_WRITE_PATH_ASYNC: "0",
          OPENVIKING_HOOK_STATE_DIR: join(files.dir, "hook-state"),
          OPENVIKING_PENDING_DIR: join(files.dir, "pending"),
          OPENVIKING_STATE_DIR: join(files.dir, "state"),
        },
      }));
      return sent;
    };
    assert.equal((await stop(thread, rollout("thread", 10))).length, 20);
    // Joining mid-session, a rollout starts at its latest human turn.
    assert.deepEqual(await stop(window, rollout("window", 3)), ["window question 3", "window answer 3"]);
    assert.deepEqual(await stop(thread, rollout("thread", 10)), []);
    assert.deepEqual(await stop(window, rollout("window", 4)), ["window question 4", "window answer 4"]);
    assert.deepEqual(await stop(thread, rollout("thread", 11)), ["thread question 11", "thread answer 11"]);
    assert.deepEqual(await stop(window, rollout("window", 4)), []);
  });
});

test("a cursor stored without a path belongs to the rollout read next", () => {
  const stored = { capturedTurnCount: 4, captureFormatVersion: 2 };
  const next = settle(stored, "/a.jsonl", rollout("a", 3));
  assert.deepEqual(next.sent, ["a question 3", "a answer 3"]);
  assert.deepEqual(next.cursor, { capturedTurnCount: 6, captureFormatVersion: 2, transcriptPath: "/a.jsonl" });
});

test("an old-format position keeps its format while another rollout is read", () => {
  const stored = { capturedTurnCount: 4, transcriptPath: "/a.jsonl" };
  const { cursor } = settle(stored, "/b.jsonl", rollout("b", 1));
  assert.deepEqual(cursor.otherRollouts, { "/a.jsonl": { capturedTurnCount: 4 } });
});

test("a rollout that shrank while another was read still resumes at its latest human turn", () => {
  let { cursor } = settle({}, "/a.jsonl", rollout("a", 5));
  ({ cursor } = settle(cursor, "/b.jsonl", rollout("b", 1)));
  assert.deepEqual(settle(cursor, "/a.jsonl", rollout("compacted", 2)).sent, ["compacted question 2", "compacted answer 2"]);
});

test("positions of other rollouts are bounded, least recently read first out", () => {
  let cursor = {};
  for (let i = 0; i < 10; i += 1) ({ cursor } = settle(cursor, `/${i}.jsonl`, rollout(`r${i}`, 1)));
  assert.deepEqual(Object.keys(cursor.otherRollouts), [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `/${i}.jsonl`));
});
