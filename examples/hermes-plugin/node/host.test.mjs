import assert from "node:assert/strict";
import test from "node:test";
import host from "./host.mjs";
import { decode } from "./decode.mjs";
import { turnMessages } from "./shared/flow/capture.mjs";

test("host preserves native session and scopes reads without directory inference", () => {
  assert.equal(host.sessionPrefix, "");
  assert.equal(host.facts.peer, "counterpart");
  assert.equal(host.canDetach, undefined);
  const payload = { session_id: "native/id", sender: "telegram.alice", recall_scope: "peer", query: "tea", turn_id: "turn-1" };
  const read = host.read("prompt", payload);
  assert.equal(read.session, "native/id");
  assert.equal(read.cwd, null);
  assert.equal(read.peer, "telegram.alice");
  assert.equal(read.turnId, "turn-1");
  assert.equal(host.read("prompt", { ...payload, recall_scope: "shared" }).peer, "");
  assert.equal(host.read("prompt", { ...payload, recall_scope: undefined }).peer, "");
  assert.equal(host.read("start", { ...payload, resumed: "compact" }).resumed, "compact");
});

test("non-primary contexts keep recall but skip every write boundary", () => {
  for (const agent_context of ["cron", "subagent", "flush"]) {
    assert.equal(host.read("prompt", { agent_context }).skip, "");
    for (const event of ["turnEnd", "compactSoon", "end"]) {
      assert.equal(host.read(event, { agent_context }).skip, agent_context);
    }
  }
});

test("OpenAI tools and individual group senders survive decoding and capture", () => {
  const payload = { agent: "assistant-peer", sender: "telegram.alice", message_start: 4, messages: [
    { role: "user", content: "Alice prefers tea" },
    { role: "user", content: "Bob prefers coffee", sender_peer: "telegram.bob" },
    { role: "assistant", content: "Checking", tool_calls: [{ id: "c1", type: "function", function: { name: "mcp__openviking__search", arguments: '{"query":"tea"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "Tea details" },
    { role: "assistant", content: "I found your preference" },
  ] };
  const decoded = decode({ payload });
  assert.deepEqual(decoded.turns.map(turn => turn.peer), ["telegram.alice", "telegram.bob", "assistant-peer", undefined, "assistant-peer"]);
  assert.deepEqual(decoded.turns.map(turn => turn.turnId), ["4", "5", "6", "7", "8"]);
  const messages = turnMessages(decoded, { captureToolResults: true, captureAssistantTurns: true });
  assert.ok(messages.filter(Boolean).some(message => message.parts.some(part => part.type === "tool" && part.tool_name === "mcp__openviking__search")));
  assert.equal(decode({ payload, cursor: decoded.cursorAfter(5) }).turns.length, 0);
});

test("identical text at distinct transcript positions is not lost; CLI peers stay empty", () => {
  const payload = { messages: [{ role: "user", content: "again" }, { role: "assistant", content: "ok" }], message_start: 0 };
  const first = decode({ payload });
  const second = decode({ payload: { ...payload, message_start: 2 }, cursor: first.cursorAfter(2) });
  assert.equal(second.turns.length, 2);
  assert.ok(second.turns.every(turn => !turn.peer));
});

// Run the shipped process in an empty profile; no personal CLI/server config is read.
test("native context counts retained sources once per turn after profile isolation", async (t) => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "hermes-usage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = "viking://user/default/memories";
  const reports = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, "http://localhost");
    const uri = url.searchParams.get("uri") || "";
    let result = [];
    if (url.pathname === "/api/v1/system/status") result = { user: "default" };
    if (url.pathname === "/api/v1/content/read") result = uri === `${root}/profile.md` ? "Profile fact." : "";
    if (url.pathname === "/api/v1/fs/ls") result = uri === "viking://user"
      ? [{ name: "default", isDir: true }]
      : uri === `${root}/preferences` ? [
        { name: "kept.md", abstract: "Listing fact." },
        { name: "pointer.md", abstract: "" },
        ...Array.from({ length: 30 }, (_, i) => ({ name: `z${String(i).padStart(2, "0")}.md`, abstract: "Budget text ".repeat(20) })),
        { name: "zzz-last.md", abstract: "Dropped fact." },
      ] : [];
    if (url.pathname === "/api/v1/search/search") result = body.query.startsWith("digest")
      ? { digest: `- Digest fact. [Source: ${root}/digest.md]\n- ${root}/pointer.md`, entries: [{ uri: `${root}/digest.md` }, { uri: `${root}/pointer.md` }] }
      : { rendered: `<memory uri="${root}/query.md" detail="abstract">Query fact.</memory>`, entries: [{ uri: `${root}/query.md`, abstract: "Query fact." }] };
    if (url.pathname === "/api/v1/content/batch_set_tags") {
      reports.push({ body, peer: req.headers["x-openviking-actor-peer"] });
      result = { items: body.uris.map(uri => ({ uri, tags_updated: true })), failed: [] };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", result }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && !key.startsWith("OV_HOOK_")));
  Object.assign(env, {
    HOME: home, HERMES_HOME: home,
    OPENVIKING_CREDENTIAL_SOURCE: "env",
    OPENVIKING_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    OPENVIKING_CLI_CONFIG_FILE: join(home, "no-cli.conf"),
    OPENVIKING_CONFIG_FILE: join(home, "no-server.conf"),
    OPENVIKING_HOOK_STATE_DIR: join(home, "hooks"), OPENVIKING_STATE_DIR: join(home, "state"),
    OPENVIKING_AUTH_MODE: "trusted", OPENVIKING_ACCOUNT: "default", OPENVIKING_USER: "default",
    OPENVIKING_WORKSPACE_PEER: "0", OPENVIKING_PROFILE_TOKEN_BUDGET: "500",
    OPENVIKING_SKILL_CATALOG: "0", OPENVIKING_DEBUG: "0",
  });
  async function prompt(session_id, turn_id, query, tracking) {
    const child = execFile(process.execPath, [new URL("./run.mjs", import.meta.url).pathname, "prompt"], {
      env: tracking === undefined ? env : { ...env, OPENVIKING_RECALL_TRACK_USAGE: String(tracking) }, cwd: home, timeout: 7000,
    }, () => {});
    child.stdin.end(JSON.stringify({ session_id, turn_id, query, recall_scope: "peer", sender: "telegram.alice" }));
    return new Promise((resolve, reject) => {
      let stdout = "", stderr = "";
      child.stdout.on("data", data => { stdout += data; });
      child.stderr.on("data", data => { stderr += data; });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    });
  }
  assert.match(await prompt("disabled", "turn-1", "fact", undefined), /Query fact/);
  assert.deepEqual(reports, []);
  const output = await prompt("enabled", "turn-1", "fact", true);
  assert.match(output, /Profile fact/);
  assert.match(output, /Listing fact/);
  assert.match(output, /Query fact/);
  assert.doesNotMatch(output, /Dropped/);
  for (const uri of [`${root}/profile.md`, `${root}/preferences/kept.md`, `${root}/query.md`]) assert.ok(reports[0].body.uris.includes(uri));
  assert.ok(!reports[0].body.uris.includes(`${root}/preferences/pointer.md`));
  assert.ok(!reports[0].body.uris.includes(`${root}/preferences/zzz-last.md`));
  assert.equal(reports[0].peer, "telegram.alice");
  assert.deepEqual(reports[0].body.tags, ["use_count+=1"]);
  assert.equal(reports[0].body.mode, "append");
  assert.equal(reports[0].body.recursive, false);
  await prompt("enabled", "turn-1", "same turn", true);
  assert.equal(reports.length, 1);
  await prompt("enabled", "turn-2", "next turn", true);
  assert.deepEqual(reports[1].body.uris, [`${root}/query.md`]);
  assert.match(await prompt("enabled", "turn-3", "digest fact", true), /Digest fact/);
  assert.deepEqual(reports[2].body.uris, [`${root}/digest.md`]);
});

test("HTTP MCP transcript results count without capture and share automatic recall's turn", async (t) => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "hermes-mcp-usage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = "viking://user/default/memories";
  const reports = [], writes = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url, "http://localhost").pathname;
    let result = [];
    if (path === "/api/v1/system/status") result = { user: "default" };
    if (path === "/api/v1/content/read") result = "";
    if (path === "/api/v1/search/search") result = {
      rendered: `<memory uri="${root}/shared.md" detail="abstract">Recall fact.</memory>`,
      entries: [{ uri: `${root}/shared.md`, abstract: "Recall fact." }],
    };
    if (path === "/api/v1/content/batch_set_tags") {
      reports.push({ body, peer: req.headers["x-openviking-actor-peer"] });
      result = { items: body.uris.map(uri => ({ uri, tags_updated: true })), failed: [] };
    } else if (req.method === "POST" && path !== "/api/v1/search/search") writes.push(path);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", result }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && !key.startsWith("OV_HOOK_")));
  Object.assign(env, {
    HOME: home, HERMES_HOME: home, OPENVIKING_CREDENTIAL_SOURCE: "env",
    OPENVIKING_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    OPENVIKING_CLI_CONFIG_FILE: join(home, "no-cli.conf"), OPENVIKING_CONFIG_FILE: join(home, "no-server.conf"),
    OPENVIKING_HOOK_STATE_DIR: join(home, "hooks"), OPENVIKING_STATE_DIR: join(home, "state"),
    OPENVIKING_AUTH_MODE: "trusted", OPENVIKING_ACCOUNT: "default", OPENVIKING_USER: "default",
    OPENVIKING_WORKSPACE_PEER: "0", OPENVIKING_SKILL_CATALOG: "0", OPENVIKING_DEBUG: "0",
    OPENVIKING_RECALL_TRACK_USAGE: "true", OPENVIKING_AUTO_CAPTURE: "false",
  });
  const payload = { session_id: "native", turn_id: "turn-1", recall_scope: "peer", sender: "telegram.alice", query: "fact" };
  async function run(event, extra = {}, overrides = {}) {
    const child = execFile(process.execPath, [new URL("./run.mjs", import.meta.url).pathname, event], {
      env: { ...env, ...overrides }, cwd: home, timeout: 7000,
    }, () => {});
    child.stdin.end(JSON.stringify({ ...payload, ...extra }));
    return new Promise((resolve, reject) => {
      let stdout = "", stderr = "";
      child.stdout.on("data", data => { stdout += data; });
      child.stderr.on("data", data => { stderr += data; });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    });
  }
  function pair(id, name, args, content, extra = {}) {
    return [
      { role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
      { role: "tool", tool_call_id: id, content, ...extra },
    ];
  }
  const messages = [
    { role: "user", content: "fact" },
    ...pair("shared", "mcp__openviking__read", { uri: `${root}/shared.md` }, "Read shared fact."),
    ...pair("read", "mcp__openviking__read", { uri: `${root}/read.md` }, "Read fact."),
    ...pair("json", "mcp__openviking__read", { uri: `${root}/json.md` }, '{"error":"a document field"}'),
    ...pair("search", "mcp__openviking__search", {}, `- [memory] ${root}/search.md\nSearch fact.`),
    ...pair("empty", "mcp__openviking__read", { uri: `${root}/empty.md` }, ""),
    ...pair("error", "mcp__openviking__read", { uri: `${root}/error.md` }, "ERROR: unavailable"),
    ...pair("failed", "mcp__openviking__read", { uri: `${root}/failed.md` }, "Failed fact", { isError: true }),
    ...pair("snake-error", "mcp__openviking__read", { uri: `${root}/snake-error.md` }, "Failed fact", { is_error: true }),
    ...pair("unsuccessful", "mcp__openviking__read", { uri: `${root}/unsuccessful.md` }, "Failed fact", { success: false }),
    ...pair("pointer", "mcp__openviking__read", { uri: `${root}/pointer.md` }, `${root}/pointer.md`),
    ...pair("foreign", "mcp__other__read", { uri: `${root}/foreign.md` }, "Foreign fact."),
    ...pair("bad", "mcp__openviking__read", { uri: `${root}/bad.md` }, "Unmatched fact.", { tool_call_id: "missing" }),
    ...pair(undefined, "mcp__openviking__read", { uri: `${root}/no-id.md` }, "Unmatched fact."),
    { role: "assistant", content: "done" },
  ];
  assert.match(await run("prompt"), /Recall fact/);
  assert.deepEqual(reports.map(report => report.body.uris), [[`${root}/shared.md`]]);
  await run("turnEnd", { messages });
  assert.deepEqual(reports.map(report => report.body.uris), [[`${root}/shared.md`], [`${root}/read.md`, `${root}/json.md`, `${root}/search.md`]]);
  assert.ok(reports.every(report => report.peer === "telegram.alice"));
  assert.ok(reports.every(report => JSON.stringify(report.body.tags) === '["use_count+=1"]' && report.body.mode === "append" && report.body.recursive === false));
  await run("turnEnd", { messages });
  assert.equal(reports.length, 2);
  for (const agent_context of ["cron", "subagent", "flush"]) {
    await run("turnEnd", { messages, turn_id: agent_context, agent_context }, { OPENVIKING_AUTO_CAPTURE: "true" });
    assert.deepEqual(reports.at(-1).body.uris, [`${root}/shared.md`, `${root}/read.md`, `${root}/json.md`, `${root}/search.md`]);
  }
  await run("usage", { messages, turn_id: "skill-only" }, { OPENVIKING_AUTO_CAPTURE: "true" });
  assert.equal(reports.length, 6);
  await run("turnEnd", { messages, turn_id: "disabled" }, { OPENVIKING_RECALL_TRACK_USAGE: "false" });
  await run("turnEnd", { messages, turn_id: "bypassed", agent_context: "subagent" }, { OPENVIKING_BYPASS_SESSION: "true" });
  await run("turnEnd", { messages, turn_id: "plugin-off", agent_context: "subagent" }, { OPENVIKING_MEMORY_ENABLED: "false" });
  assert.equal(reports.length, 6);
  assert.deepEqual(writes, []);
});
