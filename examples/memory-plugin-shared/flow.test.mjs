import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { postRecall } from "../agent-hook-plugin/lib/recall-core.mjs";
import { loadAgentHookConfig } from "../agent-hook-plugin/lib/agent-hook-runtime.mjs";
import { turnMessages } from "../agent-hook-plugin/lib/flow/capture.mjs";
import { mayDetach, runStage, toolCall } from "../agent-hook-plugin/lib/flow/index.mjs";
import { parseJsonl, resumeTurns } from "../agent-hook-plugin/lib/flow/turns.mjs";
import {
  readRequestBody,
  scrubOpenVikingEnv,
  withMockOpenViking,
  writeCredentialFiles,
  writeJson,
} from "./testing/support.mjs";

// A host as small as the contract allows: its transcript is JSONL of
// `{ role, text }`, a record's index is its turn id.
const host = {
  id: "flowtest",
  sessionPrefix: "ft-",
  events: {
    start: "start",
    prompt: "prompt",
    stop: "turnEnd",
    compact: "compactSoon",
    end: "end",
    tool: "toolCall",
  },
  budgets: { end: 20_000 },
  read: (event, payload) => ({
    sessionId: payload.session_id,
    prompt: payload.prompt,
    transcript: payload.transcript_path,
    resumed: payload.source === "resume" ? "resume" : "",
  }),
  decode: ({ text, cursor }) => resumeTurns(
    parseJsonl(text).map((record, index) => ({ role: record.role, turnId: String(index), content: record.text })),
    cursor,
  ),
  emit: (event, output) => output,
  tool: (payload) => (
    payload.tool_name === "session_history"
      ? { history: payload.tool_input }
      : { name: payload.tool_name, input: payload.tool_input }
  ),
};

const SESSION = "/api/v1/sessions/ft-s1";

/**
 * A session directory, a mock OpenViking and `run(event, extra)`. `answers`
 * maps "METHOD path-suffix" to a status or a function of the request body;
 * anything unlisted answers 200. A function that returns a function answers
 * the raw response itself.
 */
async function withFlow(t, answers, fn, { env = {}, as = host } = {}) {
  const restore = scrubOpenVikingEnv();
  t.after(restore);
  const files = await writeCredentialFiles("ov-flow-", { ovcli: { url: "http://127.0.0.1:9", api_key: "k" }, ov: {} });
  t.after(() => rmSync(files.dir, { recursive: true, force: true }));
  const transcript = join(files.dir, "session.jsonl");
  writeFileSync(transcript, "");
  const seen = [];
  const handler = async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const body = await readRequestBody(req);
    seen.push({ call: `${req.method} ${path}`, body, headers: req.headers, url: req.url });
    const key = Object.keys(answers).find((entry) => `${req.method} ${path}`.endsWith(entry));
    const answer = typeof answers[key] === "function" ? answers[key](body, req) : answers[key];
    if (typeof answer === "function") return answer(res);
    if (typeof answer === "number") return writeJson(res, { status: "error", error: { message: "no" } }, answer);
    return writeJson(res, { status: "ok", result: answer ?? {} });
  };
  await withMockOpenViking(handler, async (url) => {
    Object.assign(process.env, files.env, {
      OPENVIKING_URL: url,
      OPENVIKING_HOOK_STATE_DIR: join(files.dir, "hook-state"),
      OPENVIKING_PENDING_DIR: join(files.dir, "pending"),
      OPENVIKING_STATE_DIR: join(files.dir, "state"),
      ...env,
    });
    const say = (role, text) => appendFileSync(transcript, `${JSON.stringify({ role, text })}\n`);
    const run = (event, extra = {}, options = {}) => runStage(as, event, {
      session_id: "s1",
      cwd: files.dir,
      transcript_path: transcript,
      ...extra,
    }, options);
    const calls = (suffix) => seen.filter((entry) => entry.call.endsWith(suffix));
    const sentTexts = () => calls("/messages/batch")
      .flatMap((entry) => entry.body.messages)
      .map((message) => message.parts.map((part) => part.text).join(""));
    await fn({ run, say, seen, calls, sentTexts, dir: files.dir, transcript });
  });
}

test("a turn end sends only the turns past the cursor and hands the threshold commit to the server", async (t) => {
  await withFlow(t, {}, async ({ run, say, seen, calls, sentTexts }) => {
    say("user", "first question");
    say("assistant", "first answer");
    await run("stop");
    assert.deepEqual(sentTexts(), ["first question", "first answer"]);
    assert.equal(calls("/messages/batch")[0].body.messages[0].turn_id, "0");

    // The policy goes up once, every field named.
    assert.deepEqual(calls(`PATCH ${SESSION}/config`)[0].body.auto_commit_policy, {
      pending_token_threshold: 50000,
      message_count_threshold: 0,
      idle_timeout_seconds: 1800,
      keep_recent_count: 0,
      min_commit_interval_seconds: 0,
    });

    say("user", "second question");
    await run("stop");
    await run("stop");
    assert.deepEqual(sentTexts().slice(2), ["second question"]);
    assert.deepEqual(seen.map((entry) => entry.call.split("/").at(-1)), ["batch", "config", "batch"]);
  }, { env: { OPENVIKING_COMMIT_TOKEN_THRESHOLD: "50000" } });
});

test("a policy the server did not take is offered again with the next turn", async (t) => {
  let status = 503;
  await withFlow(t, { [`PATCH ${SESSION}/config`]: () => status }, async ({ run, say, calls }) => {
    say("user", "one");
    await run("stop");
    status = undefined;
    say("assistant", "two");
    await run("stop");
    say("user", "three");
    await run("stop");
    assert.equal(calls("/config").length, 2);
    assert.equal(calls("/commit").length, 0);
  });
});

test("a compaction and a session end commit what turn ends left uncommitted, once", async (t) => {
  await withFlow(t, {}, async ({ run, say, calls, sentTexts }) => {
    say("user", "question");
    say("assistant", "an answer that is still being written");
    await run("compact");
    // The last assistant message may still grow, so it waits.
    assert.deepEqual(sentTexts(), ["question"]);
    assert.equal(calls("/commit").length, 1);

    await run("stop");
    assert.deepEqual(sentTexts(), ["question", "an answer that is still being written"]);
    await run("end");
    await run("end");
    assert.equal(calls("/commit").length, 2);
    assert.equal(calls("/messages/batch").length, 2);
  });

  // A host that no longer hands the turn over after the compaction sends it now.
  await withFlow(t, {}, async ({ run, say, sentTexts }) => {
    say("user", "question");
    say("assistant", "an answer");
    await run("compact");
    assert.deepEqual(sentTexts(), ["question", "an answer"]);
  }, { as: { ...host, facts: { compactionDropsTranscript: true } } });
});

test("events of one session handed over at once are written in the order they came", async (t) => {
  await withFlow(t, {}, async ({ run, say, sentTexts }) => {
    const order = [];
    for (const text of ["one", "two", "three", "four"]) {
      say(text === "one" ? "user" : "assistant", text);
      order.push(run("stop"));
    }
    await Promise.all(order);
    assert.deepEqual(sentTexts(), ["one", "two", "three", "four"]);
  });
});

test("a session end waits for the turn end that holds the session lock", async (t) => {
  await withFlow(t, {}, async ({ run, say, calls, dir }) => {
    say("user", "question");
    await run("stop");
    const lock = join(dir, "hook-state", "flowtest", "s1.json.lock");
    mkdirSync(lock);
    const ending = run("end");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(calls("/commit").length, 0);
    rmSync(lock, { recursive: true });
    await ending;
    assert.equal(calls("/commit").length, 1);
  });
});

test("requests share the event's budget: once it is spent the turns are queued, not lost", async (t) => {
  const slow = { ...host, budgets: { stop: 1500 } };
  await withFlow(t, {}, async ({ say, calls, dir, transcript }) => {
    say("user", "question");
    const lock = join(dir, "hook-state", "flowtest", "s1.json.lock");
    mkdirSync(lock, { recursive: true });
    setTimeout(() => rmSync(lock, { recursive: true }), 700);
    await runStage(slow, "stop", { session_id: "s1", cwd: dir, transcript_path: transcript });
    assert.equal(calls("/messages/batch").length, 0);
    assert.equal(readdirSync(join(dir, "pending")).filter((name) => name.endsWith(".json")).length, 1);
  });
});

test("autoCommitOnCompact off captures before a compaction without committing", async (t) => {
  await withFlow(t, {}, async ({ run, say, calls, sentTexts }) => {
    say("user", "question");
    await run("compact");
    assert.deepEqual(sentTexts(), ["question"]);
    assert.equal(calls("/commit").length, 0);
  }, { env: { OPENVIKING_AUTO_COMMIT_ON_COMPACT: "0" } });
});

test("an unreachable server queues the turns, and the next session start replays them", async (t) => {
  await withFlow(t, {}, async ({ run, say, calls, dir }) => {
    say("user", "kept while offline");
    const online = process.env.OPENVIKING_URL;
    process.env.OPENVIKING_URL = "http://127.0.0.1:9";
    await run("stop");
    assert.equal(readdirSync(join(dir, "pending")).filter((name) => name.endsWith(".json")).length, 1);

    process.env.OPENVIKING_URL = online;
    await run("stop");
    assert.equal(calls("/messages/batch").length, 0, "a queued turn is not sent a second time");
    await run("start");
    assert.equal(calls("/messages").length, 1);
  });
});

test("a session start with capture off leaves the queued turns where they are", async (t) => {
  await withFlow(t, {}, async ({ run, say, seen, dir }) => {
    const pending = () => readdirSync(join(dir, "pending")).filter((name) => name.endsWith(".json")).length;
    say("user", "kept while offline");
    const online = process.env.OPENVIKING_URL;
    process.env.OPENVIKING_URL = "http://127.0.0.1:9";
    await run("stop");
    assert.equal(pending(), 1);

    // withFlow puts every OPENVIKING_* variable back after the test.
    process.env.OPENVIKING_URL = online;
    process.env.OPENVIKING_AUTO_CAPTURE = "0";
    await run("start");
    assert.deepEqual(seen.filter((entry) => !entry.call.startsWith("GET")), []);
    assert.equal(pending(), 1);
  });
});

test("a session end commits turns that were only queued, after replaying all of them", async (t) => {
  await withFlow(t, {}, async ({ run, say, seen, calls }) => {
    for (const text of ["one", "two", "three"]) say("user", text);
    const online = process.env.OPENVIKING_URL;
    process.env.OPENVIKING_URL = "http://127.0.0.1:9";
    await run("stop");

    process.env.OPENVIKING_URL = online;
    await run("end");
    assert.equal(calls("/messages").length, 3, "the commit does not stop at the replay limit");
    assert.equal(seen.at(-1).call, `POST ${SESSION}/commit`);
    assert.equal(calls("/commit").length, 1);
  }, { env: { OPENVIKING_PENDING_REPLAY_LIMIT: "2" } });
});

test("refused credentials hold the cursor; refused content does not block what follows", async (t) => {
  let status = 401;
  await withFlow(t, { "/messages/batch": () => status }, async ({ run, say, calls }) => {
    say("user", "one");
    await run("stop");
    await run("stop");
    assert.equal(calls("/messages/batch").length, 2, "nothing was acknowledged while the key was refused");

    status = 422;
    await run("stop");
    say("user", "two");
    status = undefined;
    await run("stop");
    const last = calls("/messages/batch").at(-1).body.messages;
    assert.deepEqual(last.map((message) => message.parts[0].text), ["two"]);
  });

  // Only the request the server refused is settled: what came after it was never sent.
  let refuse = true;
  const refuseOnce = () => { if (!refuse) return undefined; refuse = false; return 422; };
  await withFlow(t, { "/messages/batch": refuseOnce }, async ({ run, say, calls }) => {
    for (let index = 0; index < 150; index += 1) say(index % 2 ? "assistant" : "user", `turn ${index}`);
    await run("stop");
    await run("stop");
    const batches = calls("/messages/batch").map((entry) => entry.body.messages);
    assert.deepEqual(batches.map((messages) => messages.length), [100, 50]);
    assert.equal(batches[1][0].parts[0].text, "turn 100");
  });
});

test("a gateway's login page in place of the server's answer queues the turn until the server answers", async (t) => {
  let gateway = true;
  const loginPage = (res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>sign in</html>");
  };
  const answer = () => (gateway ? loginPage : undefined);
  await withFlow(t, { "/messages/batch": answer, "/messages": answer }, async ({ run, say, calls, dir }) => {
    const pending = () => readdirSync(join(dir, "pending")).filter((name) => name.endsWith(".json")).length;
    say("user", "one");
    await run("stop");
    assert.equal(pending(), 1, "the write the login page answered is queued");
    await run("start");
    assert.equal(pending(), 1, "and stays queued while the replay gets the same page");

    gateway = false;
    await run("end");
    assert.equal(pending(), 0);
    assert.equal(calls("/commit").length, 1);
  });
});

// chmod only toggles the read-only bit on Windows (libuv src/win/fs.c), so a
// mode cannot make the transcript unreadable there.
test("a transcript that cannot be read acknowledges nothing", { skip: process.platform === "win32" && "chmod cannot revoke read access on Windows" }, async (t) => {
  await withFlow(t, {}, async ({ run, say, calls, transcript, sentTexts }) => {
    say("user", "one");
    chmodSync(transcript, 0o000);
    await run("stop");
    assert.equal(calls("/messages/batch").length, 0);
    chmodSync(transcript, 0o600);
    await run("stop");
    assert.deepEqual(sentTexts(), ["one"]);

    await run("stop", { transcript_path: undefined });
    assert.equal(calls("/messages/batch").length, 1);
  });
});

test("a note reaches decode until its turn is settled, with or without a transcript", async (t) => {
  // A host whose transcript may be absent and whose prompt only an event carries.
  const noted = {
    ...host,
    facts: { transcript: "optional" },
    read: (event, payload) => ({ ...host.read(event, payload), note: payload.prompt ? { prompt: payload.prompt } : undefined }),
    decode: ({ text, notes, cursor }) => resumeTurns(
      [...parseJsonl(text), ...notes.map((note) => ({ role: "user", text: note.prompt }))]
        .map((record) => ({ role: record.role, content: record.text })),
      cursor,
    ),
  };
  let refuse = 401;
  await withFlow(t, { "/messages/batch": () => refuse }, async ({ run, sentTexts, calls }) => {
    await run("prompt", { prompt: "only the event had this" });
    await run("stop", { transcript_path: "/nonexistent/session.jsonl" });
    refuse = undefined;
    await run("stop", { transcript_path: "/nonexistent/session.jsonl" });
    assert.deepEqual(sentTexts(), ["only the event had this", "only the event had this"]);

    // Settled, so the note is gone: a cursor that forgot it would not bring it back.
    await run("stop", { transcript_path: undefined });
    assert.equal(calls("/messages/batch").length, 2);
    assert.deepEqual(readdirSync(join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest")).filter((name) => name.includes("notes")), []);
  }, { as: noted, env: { OPENVIKING_AUTO_RECALL: "0" } });
});

test("a child session is captured into a session of its own, from where an earlier version stopped", async (t) => {
  const parent = {
    ...host,
    read: (event, payload) => ({ ...host.read(event, payload), child: payload.agent_id ? `subagent:${payload.agent_id}` : "" }),
    legacyCursor: (sessionId, read) => (read.child ? { lastTurnId: "0" } : undefined),
  };
  await withFlow(t, {}, async ({ run, say, calls, sentTexts }) => {
    say("user", "sent by the old plugin");
    say("assistant", "the subagent's answer");
    await run("end", { agent_id: "a1" });
    assert.deepEqual(sentTexts(), ["the subagent's answer"]);
    assert.equal(calls("/api/v1/sessions/ft-s1__subagent-a1/commit").length, 1);

    // The parent has its own cursor.
    await run("stop");
    assert.equal(calls(`${SESSION}/messages/batch`).length, 1);
  }, { as: parent });

  await withFlow(t, {}, async ({ run, say, seen }) => {
    say("user", "one");
    await run("end", { agent_id: "a1" });
    assert.deepEqual(seen, []);
  }, { as: parent, env: { OPENVIKING_SKIP_SUBAGENT_SESSIONS: "1" } });

  // What the earlier version sent may never have been committed.
  await withFlow(t, {}, async ({ run, say, calls }) => {
    say("user", "sent by the old plugin");
    await run("end");
    assert.equal(calls("/messages/batch").length, 0);
    assert.equal(calls(`${SESSION}/commit`).length, 1);
  }, { as: { ...host, legacyCursor: () => ({ lastTurnId: "0" }) } });
});

test("keyword mode sends a batch only when the user said something to remember", async (t) => {
  await withFlow(t, {}, async ({ run, say, sentTexts }) => {
    say("user", "list the files");
    say("assistant", "done");
    await run("stop");
    assert.deepEqual(sentTexts(), []);

    say("user", "remember that the staging host is green-2");
    await run("stop");
    assert.deepEqual(sentTexts(), ["remember that the staging host is green-2"]);
  }, { env: { OPENVIKING_CAPTURE_MODE: "keyword" } });
});

test("a session opens with the profile, and a resume adds only what the model no longer holds", async (t) => {
  const answers = { "/content/read": "- prefers short answers", "/context": { latest_archive_overview: "earlier: the build was fixed" } };
  await withFlow(t, answers, async ({ run }) => {
    const first = await run("start");
    assert.match(first.context, /prefers short answers/);
    assert.doesNotMatch(first.context, /session-archive/);

    // Past the window in which a second start is taken for the same one.
    const stateFile = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json");
    writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), lastSessionStartAt: 0 }));
    const resumed = await run("start", { source: "resume" });
    assert.doesNotMatch(resumed.context, /prefers short answers/);
    assert.match(resumed.context, /earlier: the build was fixed/);
  }, { env: { OPENVIKING_RESUME_ARCHIVE_INJECT: "1" } });

  // Off unless asked for.
  await withFlow(t, answers, async ({ run, calls }) => {
    assert.doesNotMatch((await run("start", { source: "resume" })).context, /session-archive/);
    assert.equal(calls("/context").length, 0);
  });

  // Where a start cannot reach the model, the overview waits for the first prompt.
  await withFlow(t, answers, async ({ run }) => {
    assert.deepEqual(await run("start", { source: "resume" }), {});
    assert.match((await run("prompt", { prompt: "where were we with the build?" })).context, /earlier: the build was fixed/);
    assert.doesNotMatch((await run("prompt", { prompt: "and what about the tests then?" })).context || "", /earlier: the build/);
  }, { as: { ...host, facts: { profileAt: "firstPrompt" } }, env: { OPENVIKING_RESUME_ARCHIVE_INJECT: "1", OPENVIKING_AUTO_RECALL: "0" } });
});

test("every resume sends the profile and the note again where the host's resume replaces the start answer", async (t) => {
  await withFlow(t, { "/content/read": "- prefers short answers" }, async ({ run }) => {
    assert.match((await run("start")).context, /prefers short answers/);

    const stateFile = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json");
    for (let resume = 0; resume < 2; resume += 1) {
      writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), lastSessionStartAt: 0 }));
      const resumed = (await run("start", { source: "resume" })).context;
      assert.match(resumed, /prefers short answers/);
      assert.match(resumed, /source="session-history"/);
    }
  }, { as: { ...host, facts: { resumeDropsStart: true } } });
});

test("an opted-in host retries an empty startup profile until the first successful prompt", async (t) => {
  let answer = 500;
  await withFlow(t, { "/content/read": () => answer }, async ({ run }) => {
    assert.doesNotMatch((await run("start")).context || "", /short answers/);
    answer = "- prefers short answers";
    assert.match((await run("prompt", { prompt: "first" })).context, /short answers/);
    assert.doesNotMatch((await run("prompt", { prompt: "second" })).context || "", /short answers/);
    const stateFile = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json");
    writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), lastSessionStartAt: 0 }));
    assert.doesNotMatch((await run("start", { source: "resume" })).context || "", /short answers/);
    assert.doesNotMatch((await run("prompt", { prompt: "after resume" })).context || "", /short answers/);
  }, { as: { ...host, facts: { retryEmptyStart: true } }, env: { OPENVIKING_AUTO_RECALL: "0" } });
});

test("a resume that delivers the profile settles what a compaction left owing", async (t) => {
  const facts = { profileAt: "start", resumeDropsStart: true, compactionDropsProfile: true };
  const stateFile = () => join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json");
  // Past the window in which a second start is taken for the same one.
  const pastDuplicateWindow = () => writeFileSync(stateFile(), JSON.stringify({
    ...JSON.parse(readFileSync(stateFile(), "utf8")),
    lastSessionStartAt: 0,
  }));

  await withFlow(t, { "/content/read": "- prefers short answers" }, async ({ run }) => {
    assert.match((await run("start")).context, /prefers short answers/);
    await run("compact");
    pastDuplicateWindow();
    assert.match((await run("start", { source: "resume" })).context, /prefers short answers/);
    const prompt = await run("prompt", { prompt: "now what?" });
    assert.doesNotMatch(prompt.context || "", /prefers short answers/);
  }, { as: { ...host, facts }, env: { OPENVIKING_AUTO_RECALL: "0" } });

  // A resume whose block carried only the archive leaves the profile owing.
  let profileAnswer = "- prefers short answers";
  await withFlow(t, {
    "/content/read": () => profileAnswer,
    "/context": { latest_archive_overview: "earlier: the build was fixed" },
  }, async ({ run }) => {
    assert.match((await run("start")).context, /prefers short answers/);
    await run("compact");
    pastDuplicateWindow();
    profileAnswer = 500;
    const resumed = (await run("start", { source: "resume" })).context;
    assert.match(resumed, /session-archive/);
    assert.doesNotMatch(resumed, /prefers short answers/);
    profileAnswer = "- prefers short answers";
    assert.match((await run("prompt", { prompt: "now what?" })).context, /prefers short answers/);
  }, { as: { ...host, facts }, env: { OPENVIKING_AUTO_RECALL: "0", OPENVIKING_RESUME_ARCHIVE_INJECT: "1" } });
});

test("Kimi Stop only acknowledges completed turns through its own id", async (t) => {
  const { default: kimi } = await import("../agent-hook-plugin/hosts/kimicode/host.mjs");
  const { HISTORY } = await import("../agent-hook-plugin/hosts/kimicode/decode.mjs");
  await withFlow(t, {}, async ({ run, transcript, sentTexts, calls }) => {
    const write = (row) => appendFileSync(transcript, JSON.stringify(row) + "\n");
    const loop = (event) => write({ type: "context.append_loop_event", event });
    write({ type: "turn.prompt", turnId: 0, input: "first" });
    write({ type: "turn.ended", turnId: 0 });
    write({ type: "turn.prompt", turnId: 1, input: "second" });
    loop({ type: "tool.call", turnId: "1", toolCallId: "q", name: HISTORY, args: {} });
    await run("stop", { turn_id: 0 });
    await run("stop");
    assert.deepEqual(sentTexts(), ["first"]);
    await run("post-tool-use", { tool_name: HISTORY, tool_call_id: "q", tool_input: { session: "kc-s1" } });
    loop({ type: "tool.result", toolCallId: "q", result: { output: "found" } });
    loop({ type: "content.part", turnId: "1", part: { type: "text", text: "final" } });
    write({ type: "turn.ended", turnId: 1 });
    await run("stop", { turn_id: 0 });
    assert.deepEqual(sentTexts(), ["first"]);
    await run("stop", { turn_id: "1" });
    await run("stop", { turn_id: 0 });
    assert.deepEqual(sentTexts(), ["first", "second", "final"]);
    const batch = JSON.stringify(calls("/messages/batch")[1].body);
    assert.match(batch, /kc-s1/);
    assert.match(batch, /found/);
  }, { as: { ...kimi, locate: (ref) => ref.path } });
});

test("Kimi tool inputs persist while the session lock is held", async (t) => {
  const { withAgentHookLock } = await import("../agent-hook-plugin/lib/agent-hook-runtime.mjs");
  const as = { ...host, events: { result: "toolResult" }, budgets: { result: 2000 }, read: (_, p) => ({ note: p.note }) };
  await withFlow(t, {}, async ({ run }) => {
    await withAgentHookLock(host.id, "s1", async (file) => {
      const before = Date.now();
      await Promise.all(["a", "b"].map((toolCallId) => run("result", { note: { toolCallId, input: {} } })));
      assert.ok(Date.now() - before < 2000);
      assert.deepEqual(parseJsonl(readFileSync(`${file}.notes.jsonl`, "utf8")).map(n => n.toolCallId).sort(), ["a", "b"]);
    });
  }, { as });
});

test("Kimi keeps a note appended while a batch is in flight", async (t) => {
  let path;
  const as = { ...host, decode: (input) => ({ ...host.decode(input), toolNames: { sent: "session_history" } }) };
  const note = (toolCallId) => JSON.stringify({ toolCallId, input: {}, at: Date.now() }) + "\n";
  await withFlow(t, { "/messages/batch": () => appendFileSync(path, note("late")) }, async ({ run, say }) => {
    await run("start");
    path = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json.notes.jsonl");
    writeFileSync(path, note("sent"));
    say("user", "message");
    await run("stop");
    assert.deepEqual(parseJsonl(readFileSync(path, "utf8")).map(n => n.toolCallId), ["late"]);
  }, { as });
});

test("Kimi drops settled and expired tool notes independently", async (t) => {
  const as = { ...host, decode: (input) => ({ ...host.decode(input), toolNames: { done: "session_history" } }) };
  await withFlow(t, {}, async ({ run, say }) => {
    const path = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json.notes.jsonl");
    await run("start");
    const notes = ["gone", "done", "future"].map(toolCallId => ({ toolCallId, input: {}, at: toolCallId === "gone" ? 1 : Date.now() }));
    writeFileSync(path, notes.map(n => JSON.stringify(n)).join("\n") + "\n");
    say("user", "message");
    await run("stop");
    assert.deepEqual(parseJsonl(readFileSync(path, "utf8")), [notes[2]]);
  }, { as });
});

test("Kimi fork reuses a matching inherited opening but ignores a user quoting it", async (t) => {
  const { hasProfile } = await import("../agent-hook-plugin/hosts/kimicode/decode.mjs");
  await withFlow(t, { "/content/read": "- prefers short answers" }, async ({ run, transcript }) => {
    const block = (await run("start", { session_id: "parent" })).context;
    const record = (origin) => JSON.stringify({ type: "context.append_message", message: { origin, content: [{ text: block }] } });
    writeFileSync(transcript, record({ kind: "injection", variant: "session_start_hook" }));
    assert.doesNotMatch((await run("prompt", { prompt: "fork" })).context || "", /short answers/);
    writeFileSync(transcript, record({ kind: "user" }));
    assert.match((await run("prompt", { session_id: "other", prompt: "quote" })).context, /short answers/);
  }, { as: { ...host, hasProfile, facts: { retryEmptyStart: true } }, env: { OPENVIKING_AUTO_RECALL: "0" } });
});

test("Kimi fork reuses a profile delivered together with an archive", async (t) => {
  const { hasProfile } = await import("../agent-hook-plugin/hosts/kimicode/decode.mjs");
  await withFlow(t, {
    "/content/read": "- prefers short answers",
    "/context": { latest_archive_overview: "earlier: the build was fixed" },
  }, async ({ run, transcript }) => {
    const block = (await run("start", { session_id: "parent", source: "resume" })).context;
    assert.match(block, /prefers short answers/);
    assert.match(block, /session-archive/);
    const record = JSON.stringify({
      type: "context.append_message",
      message: { origin: { kind: "injection", variant: "session_start_hook" }, content: [{ text: block }] },
    });
    writeFileSync(transcript, record);
    assert.doesNotMatch((await run("prompt", { prompt: "fork" })).context || "", /short answers/);
  }, { as: { ...host, hasProfile, facts: { retryEmptyStart: true } }, env: { OPENVIKING_AUTO_RECALL: "0", OPENVIKING_RESUME_ARCHIVE_INJECT: "1" } });
});

test("Kimi first prompt without a start retries once and remembers the delivered profile", async (t) => {
  await withFlow(t, { "/content/read": "- prefers short answers" }, async ({ run }) => {
    assert.match((await run("prompt", { prompt: "first" })).context || "", /short answers/);
    assert.doesNotMatch((await run("prompt", { prompt: "second" })).context || "", /short answers/);
    assert.doesNotMatch((await run("start", { source: "resume" })).context || "", /short answers/);
  }, { as: { ...host, facts: { retryEmptyStart: true } }, env: { OPENVIKING_AUTO_RECALL: "0" } });
});

test("a post-tool note survives an earlier turn and clears after its own call is captured", async (t) => {
  const as = {
    ...host,
    events: { ...host.events, result: "toolResult" },
    read: (event, payload) => ({ ...host.read(event, payload), note: payload.note }),
    decode(input) {
      const decoded = host.decode(input);
      const present = input.text.includes("called");
      return { ...decoded, toolNames: present ? { id1: "session_history" } : {} };
    },
  };
  await withFlow(t, {}, async ({ run, say }) => {
    const path = join(process.env.OPENVIKING_HOOK_STATE_DIR, "flowtest", "s1.json.notes.jsonl");
    await run("result", { note: { toolCallId: "id1", input: { session: "ft-s1" } } });
    say("user", "earlier");
    await run("stop");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).input.session, "ft-s1");
    say("assistant", "called");
    await run("stop");
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
  }, { as });
});

test("the host is told what each event did", async (t) => {
  const told = [];
  const watched = {
    ...host,
    observe: (ctx, outcome) => { told.push([ctx.event, ctx.sessionId, { ...outcome }]); },
    // What the host adds to the context is part of what it is told.
    present: (ctx, context) => `${context}\n<card for="${ctx.event}"/>`,
  };
  const recall = { rendered: "what OpenViking remembers", entries: [], stats: {} };
  await withFlow(t, { "/search/search": recall, "/search/recall": recall }, async ({ run, say }) => {
    await run("prompt", { prompt: "how did we set up the build?" });
    say("user", "how did we set up the build?");
    await run("end");
    const [[, , prompt], [, session, end]] = told;
    assert.match(prompt.context, /what OpenViking remembers[\s\S]*<card for="prompt"\/>$/);
    assert.equal(typeof prompt.recall.stage, "string");
    assert.equal(session, "ft-s1");
    assert.deepEqual(end, { capture: { sent: 1, queued: 0, failed: 0, held: 0 }, committed: true });
  }, { as: watched });

  await withFlow(t, {}, async ({ run }) => {
    await run("start");
    assert.deepEqual(told.at(-1), ["start", "ft-s1", { skip: "bypass" }]);
  }, { as: watched, env: { OPENVIKING_BYPASS_SESSION: "1" } });
});

test("capture off, the plugin off and a bypassed session send nothing", async (t) => {
  for (const env of [
    { OPENVIKING_AUTO_CAPTURE: "0" },
    { OPENVIKING_MEMORY_ENABLED: "0" },
    { OPENVIKING_BYPASS_SESSION: "1" },
  ]) {
    await t.test(Object.keys(env)[0], async (subtest) => {
      await withFlow(subtest, {}, async ({ run, say, seen }) => {
        say("user", "one");
        await run("stop");
        await run("end");
        assert.deepEqual(seen.filter((entry) => !entry.call.startsWith("GET")), []);
      }, { env });
    });
  }
});

test("a prompt is recalled once, and a short or filtered one is not searched", async (t) => {
  const recall = { rendered: "what OpenViking remembers", entries: [], stats: {} };
  await withFlow(t, { "/search/search": recall, "/search/recall": recall }, async ({ run, calls }) => {
    const searches = () => calls("/search/search").length + calls("/search/recall").length;
    const first = await run("prompt", { prompt: "how did we set up the build?" });
    assert.match(first.context, /what OpenViking remembers/);
    const count = searches();
    assert.ok(count > 0);

    assert.deepEqual(await run("prompt", { prompt: "how did we set up the build?" }), {});
    assert.deepEqual(await run("prompt", { prompt: "ok" }), {});
    assert.deepEqual(await run("prompt", { prompt: "/status please show it" }), {});
    assert.equal(searches(), count);
  }, { env: { OPENVIKING_RECALL_QUERY_FILTERS: "d#^/#", OPENVIKING_MIN_QUERY_LENGTH: "3" } });
});

test("the note about the session's full record waits for an event that reaches the model", async (t) => {
  await withFlow(t, {}, async ({ run, say }) => {
    say("user", "question");
    await run("compact");
    const afterCompact = await run("prompt", { prompt: "what were we doing?" });
    assert.match(afterCompact.context, /source="session-history"/);
    assert.match(afterCompact.context, /what the compaction summary replaced/);
    assert.match(afterCompact.context, /ft-s1/);
    const next = await run("prompt", { prompt: "and what comes after that?" });
    assert.doesNotMatch(next.context || "", /session-history/);

    // A resume delivers its own note, and only when none was sent before.
    assert.doesNotMatch((await run("start", { source: "resume" })).context || "", /session-history/);
  });
  await withFlow(t, {}, async ({ run }) => {
    const resumed = await run("start", { source: "resume" });
    assert.match(resumed.context, /anything an earlier compaction summarized/);
  });
});

test("a write event detaches when the host allows it, and always where the host has no time for it", () => {
  const cfg = { autoCapture: true, writePathAsync: false };
  assert.equal(mayDetach(host, "end", cfg), false);
  assert.equal(mayDetach({ ...host, canDetach: true }, "end", cfg), true);
  assert.equal(mayDetach({ ...host, canDetach: true, syncEvents: ["end"] }, "end", cfg), false);
  assert.equal(mayDetach({ ...host, detachEvents: ["end"] }, "end", cfg), "always");
  assert.equal(mayDetach({ ...host, detachEvents: ["end"] }, "end", { ...cfg, autoCapture: false }), false);
  assert.equal(mayDetach({ ...host, canDetach: true }, "prompt", cfg), false);
});

test("a tool call is judged from its payload alone", () => {
  const denied = toolCall(host, { tool_name: "Read", tool_input: { file_path: "viking://user/me/memories/a.md" } });
  assert.match(denied.deny, /OpenViking MCP read/);
  const noticed = toolCall(host, { tool_name: "Bash", tool_input: { command: "cat viking://user/me/a.md" } });
  assert.match(noticed.notice, /ignore this notice/);
  assert.deepEqual(toolCall(host, { tool_name: "Read", tool_input: { file_path: "/tmp/a.md" } }), {});

  const history = { session_id: "s1", tool_name: "session_history", tool_input: { action: "overview" } };
  assert.deepEqual(toolCall(host, history), { input: { action: "overview", session: "ft-s1" } });
  assert.deepEqual(toolCall(host, { ...history, tool_input: { action: "overview", session: "other" } }), {});
});

test("a turn's id and its own time travel with its message", () => {
  const turn = { role: "user", content: "moved to Lisbon", turnId: "7", createdAt: "2023-02-12T16:02:00.000Z" };
  const [message] = turnMessages({ turns: [turn] }, {});
  assert.equal(message.turn_id, "7");
  assert.equal(message.created_at, "2023-02-12T16:02:00.000Z");
  assert.equal("created_at" in turnMessages({ turns: [{ role: "user", content: "hi" }] }, {})[0], false);
});

test("resumeTurns holds the cursor at a turn id until every message of it is acknowledged", () => {
  const all = [
    { role: "user", turnId: "t1", content: "q" },
    { role: "assistant", turnId: "t1", content: "a" },
    { role: "user", turnId: "t2", content: "q2" },
  ];
  const first = resumeTurns(all, {});
  assert.equal(first.turns.length, 3);
  const partial = first.cursorAfter(1);
  assert.equal(partial.lastTurnId, null);
  assert.deepEqual(resumeTurns(all, partial).turns.map((turn) => turn.content), ["a", "q2"]);
  assert.equal(first.cursorAfter(2).lastTurnId, "t1");

  // A rewritten transcript loses the turn the cursor names; the recent keys
  // still keep its turns from being sent again.
  const done = first.cursorAfter(3);
  assert.deepEqual(resumeTurns(all.slice(0, 2), done).turns, []);
});

// Pin the workspace peer on the wire before counterpart support changes the flow.
// Hook config loading and a host supplying cfg must remain equivalent.
test("hook and in-process hosts keep their peer headers and message peers across all stages", async (t) => {
  for (const inProcess of [false, true]) {
    for (const mode of ["default", "explicit", "actor"]) {
      await t.test(`${inProcess ? "in-process" : "hook"}: ${mode}`, async (t) => {
        await withFlow(t, { "/search/search": { rendered: "a remembered build setting" } }, async ({ run, say, seen, calls, dir }) => {
          mkdirSync(join(dir, ".git"));
          writeFileSync(join(dir, ".git", "config"), '[remote "origin"]\n  url = https://github.com/example/flow-wire.git\n');
          writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
          const cfg = loadAgentHookConfig(host.id, dir);
          const options = inProcess ? { cfg } : {};
          const peer = mode === "explicit" ? "configured-peer" : "github.com-example-flow-wire";
          await run("start", {}, options);
          const start = seen.splice(0);
          assert.ok(start.length);
          assert.ok(start.every(({ headers }) => headers["x-openviking-actor-peer"] === peer), JSON.stringify(start.map(({url,headers}) => [url,headers["x-openviking-actor-peer"]])));
          await run("prompt", { prompt: "what build setting did we choose?" }, options);
          const prompt = seen.splice(0);
          assert.ok(prompt.length);
          const primary = prompt[0];
          assert.equal(primary.headers["x-openviking-actor-peer"], peer);
          assert.equal(primary.body.peer_scope, mode === "actor" ? "actor" : undefined);
          // Actor recall also checks the pre-git directory peer for existing memories.
          if (mode === "actor") {
            assert.equal(prompt.length, 2);
            assert.equal(prompt[1].headers["x-openviking-actor-peer"], dir.replace(/[^A-Za-z0-9._-]/g, "-"));
          } else assert.ok(prompt.every(({ headers }) => headers["x-openviking-actor-peer"] === peer));
          say("user", "what build setting did we choose?");
          say("assistant", "we chose the release build");
          await run("stop", {}, options);
          assert.ok(seen.length);
          assert.ok(seen.every(({ headers }) => headers["x-openviking-actor-peer"] === peer));
          assert.deepEqual(calls("/messages/batch").flatMap(({ body }) => body.messages.map((message) => message.peer_id)), [peer, peer]);
        }, { env: {
          ...(mode === "explicit" ? { OPENVIKING_PEER_ID: "configured-peer" } : {}),
          ...(mode === "actor" ? { OPENVIKING_RECALL_PEER_SCOPE: "actor" } : {}),
        } });
      });
    }
  }
});

const counterpartHost = {
  ...host,
  facts: { peer: "counterpart", compactionDropsProfile: true },
  read: (event, payload, io) => ({ ...host.read(event, payload, io), peer: payload.peer, eventId: payload.event_id }),
  decode: ({ text, cursor }) => resumeTurns(
    parseJsonl(text).map((record, index) => ({ ...record, content: record.text, turnId: String(index) })), cursor,
  ),
};

test("counterpart reads never derive a peer, and each turn names its own sender", async (t) => {
  await withFlow(t, { "/search/search": { rendered: "root memory" } }, async ({ run, seen, calls, dir, transcript }) => {
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), '[remote "origin"]\n url = https://github.com/example/chat.git\n');
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    await run("start");
    await run("prompt", { prompt: "what do we know without a sender?" });
    assert.ok(seen.every(({ headers }) => headers["x-openviking-actor-peer"] === undefined));
    assert.equal(calls("/search/search").length, 1, "no legacy peer read");
    writeFileSync(transcript, [
      { role: "user", text: "Alice's question", peer: "alice" },
      { role: "assistant", text: "answer", peer: "agent" },
      { role: "user", text: "sender unknown" },
    ].map(JSON.stringify).join("\n"));
    await run("stop", { peer: "reader" });
    assert.deepEqual(calls("/messages/batch")[0].body.messages.map((message) => message.peer_id), ["alice", "agent", undefined]);
    assert.equal(calls("/messages/batch")[0].headers["x-openviking-actor-peer"], "reader");
  }, { as: counterpartHost, env: { OPENVIKING_PEER_ID: "must-not-leak", OPENVIKING_RECALL_PEER_SCOPE: "actor" } });
});

test("counterpart recall and prompt dedup include the peer, and each profile is injected once until compaction", async (t) => {
  await withFlow(t, {
    "/content/read": (_body, req) => `profile ${decodeURIComponent(req.url).match(/peers\/([^/]+)/)?.[1] || "root"}`,
    "/search/search": (_body, req) => ({ rendered: `memory for ${req.headers["x-openviking-actor-peer"]}` }),
  }, async ({ run, calls, seen }) => {
    const start = await run("start", { peer: "alice" });
    assert.match(start.context, /profile root/);
    assert.doesNotMatch(start.context, /profile alice/);
    const prompt = "what preferences should we follow?";
    const alice = await run("prompt", { prompt, peer: "alice", event_id: "one" });
    const bob = await run("prompt", { prompt, peer: "bob", event_id: "one" });
    assert.match(alice.context, /profile alice[\s\S]*memory for alice/);
    assert.match(bob.context, /profile bob[\s\S]*memory for bob/);
    assert.doesNotMatch(bob.context, /profile root|profile alice/);
    assert.equal(calls("/search/search").length, 2);
    const again = await run("prompt", { prompt, peer: "alice", event_id: "two" });
    assert.doesNotMatch(again.context, /profile alice/);
    assert.equal(seen.filter(({ url }) => decodeURIComponent(url).includes("/peers/alice/memories/profile.md")).length, 1);
    await run("compact");
    const compacted = await run("prompt", { prompt: "after compaction", peer: "alice", event_id: "three" });
    assert.match(compacted.context, /profile root[\s\S]*profile alice/);
  }, { as: counterpartHost, env: { OPENVIKING_RECALL_PEER_SCOPE: "actor" } });
});

test("actor-scoped counterpart recall fails closed for every server failure", async (t) => {
  for (const status of [422, 404, 500]) {
    await withFlow(t, { "/search/search": status }, async ({ run, seen, calls }) => {
      assert.deepEqual(await run("prompt", { prompt: "private memory for Alice", peer: "alice" }), {});
      assert.equal(seen.filter(({ call }) => call.includes("/search/")).length, 1);
      assert.equal(calls("/search/search")[0].body.peer_scope, "actor");
    }, { as: counterpartHost, env: { OPENVIKING_RECALL_PEER_SCOPE: "actor" } });
  }
});


test("strict actor recall ignores old downgrade memos and never retries without scope", async (t) => {
  await withFlow(t, {}, async ({ dir }) => {
    const peerScopeMemoPath = join(dir, "peer-scope.json");
    const memo = JSON.stringify({ legacyUntil: Date.now() + 60000 });
    writeFileSync(peerScopeMemoPath, memo);
    for (const status of [422, 404, 500, 0]) {
      const requests = [];
      await postRecall(async (path, init) => {
        requests.push(JSON.parse(init.body));
        return { ok: false, status, error: { message: "unknown field peer_scope" } };
      }, { query: "private memory", peer_scope: "actor" }, { strictPeerScope: true, peerScopeMemoPath });
      assert.deepEqual(requests, [{ query: "private memory", peer_scope: "actor" }]);
      assert.equal(readFileSync(peerScopeMemoPath, "utf8"), memo);
    }
  });
});

test("cwd null skips the process workspace and directory bypass but preserves session bypass", async (t) => {
  const as = { ...host, read: (event, payload, io) => ({ ...host.read(event, payload, io), cwd: null }) };
  await withFlow(t, { "/search/search": { rendered: "root memory" } }, async ({ run, seen, dir }) => {
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, ".openviking"));
    writeFileSync(join(dir, ".openviking", "config.json"), JSON.stringify({ version: 1, recall: { enabled: false } }));
    const before = process.cwd();
    process.chdir(dir);
    try {
      process.env.OPENVIKING_BYPASS_SESSION_PATTERNS = dir;
      assert.equal(loadAgentHookConfig(host.id).autoRecall, false, "omitted cwd still reads workspace config");
      const cfg = loadAgentHookConfig(host.id, null);
      assert.equal(cfg.autoRecall, true, "explicit null cwd skips workspace config");
      const output = await run("prompt", { prompt: "recall from outside any workspace" });
      assert.match(output.context, /root memory/);
      assert.ok(seen.every(({ headers }) => headers["x-openviking-actor-peer"] === undefined));
      const outcome = {};
      await run("prompt", { prompt: "a bypassed session" }, { cfg: { ...cfg, bypassSessionPatterns: ["s*"] }, outcome });
      assert.equal(outcome.skip, "bypass");
      assert.equal(seen.length, 1);
    } finally {
      process.chdir(before);
    }
  }, { as });
});

test("a 100 ms floor permits concurrent profile and recall within a 900 ms event budget", async (t) => {
  let recallStarted;
  const recalled = new Promise((resolve) => { recallStarted = resolve; });
  await withFlow(t, {
    "/content/read": () => async (res) => {
      await recalled;
      writeJson(res, { status: "ok", result: "profile arrived alongside recall" });
    },
    "/search/search": () => { recallStarted(); return { rendered: "recalled in time" }; },
  }, async ({ run, calls }) => {
    const output = await run("prompt", { prompt: "what settings did we choose?" });
    assert.match(output.context, /profile arrived alongside recall[\s\S]*recalled in time/);
    assert.equal(calls("/search/search").length, 1);
  }, { as: { ...host, minRequestMs: 100, budgets: { prompt: 900 }, facts: { profileAt: "firstPrompt" } } });
});

test("host state and queue directories isolate capture, commit and replay from the environment", async (t) => {
  let offline = true;
  await withFlow(t, {
    "/messages/batch": () => offline ? 503 : {},
    "/messages": () => offline ? 503 : {},
  }, async ({ run, say, calls, dir }) => {
    const cfg = { ...loadAgentHookConfig(host.id, dir), hookStateDir: join(dir, "host-state"), pendingDir: join(dir, "host-pending"), stateDir: join(dir, "host-cache") };
    const { enqueue } = await import("../agent-hook-plugin/lib/pending-queue.mjs");
    await enqueue("addMessage", "foreign-session", { role: "user", parts: [{ type: "text", text: "foreign" }] });
    say("user", "keep this in the host's queue");
    await run("end", {}, { cfg });
    assert.ok(readFileSync(join(cfg.hookStateDir, host.id, "s1.json"), "utf8"));
    const entries = readdirSync(cfg.pendingDir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(cfg.pendingDir, name), "utf8")));
    assert.deepEqual(entries.map((entry) => entry.type).sort(), ["addMessage", "commitSession"]);
    assert.ok(entries.every((entry) => entry.sessionId === "ft-s1"));
    offline = false;
    await run("start", {}, { cfg });
    assert.equal(readdirSync(cfg.pendingDir).length, 0);
    assert.equal(readdirSync(process.env.OPENVIKING_PENDING_DIR).length, 1, "foreign queue never replayed");
    assert.ok(calls("/messages").every(({ call }) => call.includes("/ft-s1/")));
    assert.ok(readdirSync(cfg.stateDir).some((name) => name.startsWith("ws-identity-")));
  });
});


test("capture reports missing and unreadable transcripts and an occupied session lock", async (t) => {
  await withFlow(t, {}, async ({ run, dir, seen }) => {
    for (const [transcript_path, error] of [[null, "transcript_missing"], [join(dir, "absent.jsonl"), "transcript_unreadable"]]) {
      const outcome = {};
      await run("stop", { transcript_path }, { outcome });
      assert.deepEqual(outcome, { error });
    }
    const lock = join(process.env.OPENVIKING_HOOK_STATE_DIR, host.id, "s1.json.lock");
    mkdirSync(lock, { recursive: true });
    const outcome = {};
    await run("stop", {}, { outcome });
    assert.deepEqual(outcome, { error: "lock_timeout" });
    assert.equal(seen.length, 0);
  });
});


test("workspace hosts may require actor recall to fail closed without changing peer attribution", async (t) => {
  for (const status of [404, 422]) {
    await withFlow(t, { "/search/search": status }, async ({ run, seen }) => {
      assert.deepEqual(await run("prompt", { prompt: "find memories for this workspace" }), {});
      assert.equal(seen.length, 1);
      assert.equal(seen[0].headers["x-openviking-actor-peer"], "workspace-a");
      assert.equal(seen[0].body.peer_scope, "actor");
    }, { as: { ...host, facts: { strictPeerScope: true } }, env: { OPENVIKING_RECALL_PEER_SCOPE: "actor", OPENVIKING_PEER_ID: "workspace-a" } });
  }
});


test("an after-compaction event clears counterpart profiles before an identical prompt", async (t) => {
  const as = { ...counterpartHost, events: { ...counterpartHost.events, compacted: "compacted" } };
  await withFlow(t, { "/content/read": "profile text" }, async ({ run, seen }) => {
    const payload = { prompt: "same prompt after compaction", peer: "alice", event_id: "same" };
    await run("prompt", payload);
    seen.length = 0;
    await run("compacted");
    await run("prompt", payload);
    assert.ok(seen.some(({ url }) => decodeURIComponent(url).includes("/peers/alice/memories/profile.md")));
  }, { as });
});


test("a failed peer profile read can recover on a later turn", async (t) => {
  let failed = true;
  await withFlow(t, { "/content/read": () => failed ? 503 : "Alice recovered profile" }, async ({ run }) => {
    const first = await run("prompt", { prompt: "first query", peer: "alice" });
    assert.doesNotMatch(first.context || "", /recovered profile/);
    failed = false;
    const second = await run("prompt", { prompt: "second query", peer: "alice" });
    assert.match(second.context, /Alice recovered profile/);
    const third = await run("prompt", { prompt: "third query", peer: "alice" });
    assert.doesNotMatch(third.context || "", /recovered profile/);
  }, { as: counterpartHost });
});


test("queued turns replay before a new turn, which queues behind them only while replay fails", async (t) => {
  let offline = false;
  await withFlow(t, {
    "/messages/batch": () => offline ? 503 : {},
    "/messages": () => offline ? 503 : {},
  }, async ({ run, say, seen, calls, dir }) => {
    // First turn goes offline after start; the next start is within two seconds.
    await run("start");
    offline = true;
    say("user", "first offline turn");
    await run("stop");
    offline = false;
    seen.length = 0;
    await run("start");
    assert.equal(calls("/messages").length, 1, "duplicate start must still replay");
    say("assistant", "second online turn");
    await run("stop");
    assert.deepEqual(seen.filter(({ call }) => /\/messages(?:\/batch)?$/.test(call)).flatMap(({ body }) => body.messages || [body]).map((message) => message.parts[0].text), ["first offline turn", "second online turn"]);

    // While the server is down a new turn replays the queue first and, when
    // that fails, queues behind it, even if the queued row is stamped ahead.
    offline = true;
    say("user", "third offline turn");
    await run("stop");
    const pendingDir = process.env.OPENVIKING_PENDING_DIR;
    const olderFile = join(pendingDir, readdirSync(pendingDir)[0]);
    const older = JSON.parse(readFileSync(olderFile, "utf8"));
    older.createdAt = Date.now() + 1000;
    writeFileSync(olderFile, JSON.stringify(older));
    say("assistant", "fourth queued behind third");
    await run("stop");
    const entries = readdirSync(pendingDir).map((name) => JSON.parse(readFileSync(join(pendingDir, name), "utf8"))).sort((a, b) => a.createdAt - b.createdAt);
    assert.deepEqual(entries.map((entry) => entry.payload.parts[0].text), ["third offline turn", "fourth queued behind third"]);
    assert.ok(entries[1].createdAt > entries[0].createdAt);

    // Once it is back, the next capture of the same session drains the queue
    // in order and then goes out live, without waiting for a session start.
    offline = false;
    say("user", "fifth online turn");
    seen.length = 0;
    await run("stop");
    assert.deepEqual(seen.filter(({ call }) => /\/messages(?:\/batch)?$/.test(call)).flatMap(({ body }) => body.messages || [body]).map((message) => message.parts[0].text), ["third offline turn", "fourth queued behind third", "fifth online turn"]);
    assert.deepEqual(readdirSync(pendingDir), []);
  }, { as: { ...host, facts: { profileAt: "firstPrompt" } } });
});


test("an empty root profile after compaction does not repeat a successfully injected peer", async (t) => {
  await withFlow(t, {
    "/content/read": (_body, req) => decodeURIComponent(req.url).includes("/peers/alice/") ? "Alice profile" : "",
  }, async ({ run }) => {
    await run("compact");
    const first = await run("prompt", { prompt: "first after compact", peer: "alice" });
    assert.match(first.context, /Alice profile/);
    const second = await run("prompt", { prompt: "second after compact", peer: "alice" });
    assert.doesNotMatch(second.context || "", /Alice profile/);
  }, { as: counterpartHost });
});


test("aborting an event awaiting its first batch ACK prevents the remaining batch", async (t) => {
  for (const budgetMs of [0, 2000]) {
    const controller = new AbortController();
    let firstRequest;
    const arrived = new Promise((resolve) => { firstRequest = resolve; });
    let acknowledge;
    const as = {
      ...host,
      budgets: { stop: budgetMs },
      read: (event, payload, io) => ({ ...host.read(event, payload, io), signal: controller.signal }),
    };
    await withFlow(t, { "/messages/batch": () => (res) => {
      acknowledge = () => writeJson(res, { status: "ok", result: {} });
      firstRequest();
    } }, async ({ run, say, calls }) => {
      for (let index = 0; index < 120; index++) say("user", `captured message ${index}`);
      const capture = run("stop");
      await arrived;
      controller.abort();
      acknowledge();
      await capture;
      assert.equal(calls("/messages/batch").length, 1);
      assert.equal(calls("/messages/batch")[0].body.messages.length, 100);
      assert.equal(calls("/messages").length, 0);
      assert.equal(calls("/config").length, 0);
    }, { as });
  }
});
