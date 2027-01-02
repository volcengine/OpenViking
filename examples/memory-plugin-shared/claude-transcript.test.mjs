import assert from "node:assert/strict";
import fsPromises, { appendFile, writeFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";

import claudeHost from "../agent-hook-plugin/hosts/claude-code/host.mjs";
import { runStage } from "../agent-hook-plugin/lib/flow/index.mjs";
import { readRequestBody, scrubOpenVikingEnv, withMockOpenViking, writeCredentialFiles, writeJson } from "./testing/support.mjs";

const record = (role, text) => ({ type: role, message: { role, content: [{ type: "text", text }] } });

async function captureFixture(t, fn) {
  const restore = scrubOpenVikingEnv();
  const files = await writeCredentialFiles("ov-claude-transcript-", { ovcli: { url: "http://127.0.0.1:9", api_key: "key" } });
  t.after(async () => {
    restore();
    await rm(files.dir, { recursive: true, force: true });
  });
  const transcript = join(files.dir, "transcript.jsonl");
  const received = [];
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req);
    if (req.method === "POST" && req.url.endsWith("/messages/batch")) {
      received.push(...body.messages.map((message) => message.parts.map((part) => part.text).join("")));
    }
    writeJson(res, { status: "ok", result: {} });
  }, async (url) => {
    Object.assign(process.env, files.env, {
      OPENVIKING_URL: url,
      OPENVIKING_HOOK_STATE_DIR: join(files.dir, "hook-state"),
      OPENVIKING_PENDING_DIR: join(files.dir, "pending"),
      OPENVIKING_STATE_DIR: join(files.dir, "state"),
    });
    const run = (event, extra) => runStage(claudeHost, event, {
      session_id: "capture", cwd: files.dir, transcript_path: transcript, ...extra,
    });
    await fn({ transcript, received, run });
  });
}

for (const event of ["Stop", "SubagentStop"]) {
  test(`${event} captures JSONL when a whole-transcript string read fails`, async (t) => {
    await captureFixture(t, async ({ transcript, received, run }) => {
      const bookkeeping = { type: "api-request-blob", message: { role: "assistant", content: "not a turn" } };
      await writeFile(transcript, [record("user", "question"), bookkeeping, record("assistant", "answer")].map((item) => JSON.stringify(item)).join("\r\n") + "\r\n");
      const readFile = fsPromises.readFile;
      fsPromises.readFile = function (path, ...args) {
        if (path === transcript) {
          return Promise.reject(Object.assign(new Error("transcript is too long for a string"), { code: "ERR_STRING_TOO_LONG" }));
        }
        return readFile.call(this, path, ...args);
      };
      syncBuiltinESMExports();
      try {
        const extra = event === "SubagentStop" ? { agent_id: "child", agent_transcript_path: transcript } : {};
        await run(event, extra);
        assert.deepEqual(received, ["question", "answer"]);
        await appendFile(transcript, JSON.stringify(record("user", "later")) + "\r\n");
        await run(event, extra);
        await run(event, extra);
        assert.deepEqual(received, ["question", "answer", "later"]);
      } finally {
        fsPromises.readFile = readFile;
        syncBuiltinESMExports();
      }
    });
  });
}

test("the legacy JSON array remains readable and acknowledges its turns once", async (t) => {
  await captureFixture(t, async ({ transcript, received, run }) => {
    await writeFile(transcript, JSON.stringify([record("user", "legacy question"), record("assistant", "legacy answer")], null, 2));
    await run("Stop");
    await run("Stop");
    assert.deepEqual(received, ["legacy question", "legacy answer"]);
  });
});
