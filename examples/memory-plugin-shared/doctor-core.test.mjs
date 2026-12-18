import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assessProbes,
  assessReady,
  checkWorkspace,
  classifyFetchError,
  createReport,
  credentialSources,
  describeApiKey,
  effectiveHealthProbe,
  inspectJsonFile,
  lintBaseUrl,
  lintServerConf,
  readyCheckState,
  scanDebugLog,
  unknownOvcliKeys,
  whichCommand,
  WORKSPACE_PEER_HINT,
} from "../agent-hook-plugin/lib/doctor-core.mjs";
import { homeEnv, withPath } from "./test-home.mjs";

const b64 = (s) => Buffer.from(s).toString("base64url");

test("whichCommand returns the first executable path without a line terminator", () => {
  // Native: Windows answers with the long form of an 8.3 temp dir.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ov-doctor-path-")));
  const originalPath = process.env.PATH;
  const command = `ov-doctor-probe-${process.pid}`;
  const filename = process.platform === "win32" ? `${command}.exe` : command;
  const bins = [join(dir, "first bin"), join(dir, "second bin")];
  try {
    for (const bin of bins) {
      mkdirSync(bin);
      writeFileSync(join(bin, filename), "", { mode: 0o755 });
    }
    for (const paths of [bins, bins.slice(0, 1)]) {
      process.env.PATH = [...paths, originalPath].filter(Boolean).join(delimiter);
      const resolved = whichCommand(command);
      assert.equal(resolved, join(bins[0], filename));
      assert.ok(existsSync(resolved));
    }
    assert.equal(whichCommand(`${command}-missing`), "");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("describeApiKey decodes identity segments and masks the secret", () => {
  const key = `${b64("acme")}.${b64("alice")}.${b64("0123456789abcdef0123456789abcdef")}`;
  const info = describeApiKey(key);
  assert.equal(info.format, "v2");
  assert.equal(info.account, "acme");
  assert.equal(info.user, "alice");
  assert.match(info.display, /^account=acme user=alice secret=[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/);
  assert.ok(!info.display.includes(key.split(".")[2]));
  assert.deepEqual(info.problems, []);
});

test("describeApiKey reports unsupported key shapes", () => {
  const key = "ff6e58" + "a".repeat(54) + "f956";
  const info = describeApiKey(key);
  assert.equal(info.format, "unsupported");
  assert.equal(info.display, "ff6e…f956 (64 chars, unsupported format)");
  assert.ok(info.problems.some((p) => p.includes("unsupported shape")));
  assert.equal(describeApiKey("").present, false);
  assert.equal(describeApiKey("short").display, "***** (5 chars, unsupported format)");
});

test("describeApiKey flags copy/paste damage", () => {
  assert.ok(describeApiKey("Bearer abcdefghijkl").problems.some((p) => p.includes("Bearer")));
  assert.ok(describeApiKey(" abcdefghijkl\n").problems.some((p) => p.includes("whitespace")));
  const mangled = describeApiKey("YWNt.not*base64.abc");
  assert.equal(mangled.format, "v2");
  assert.ok(mangled.problems.some((p) => p.includes("not decodable")));
});

test("lintBaseUrl catches the common url mistakes", () => {
  assert.deepEqual(lintBaseUrl("https://ov.example.com"), []);
  assert.deepEqual(lintBaseUrl("https://api.vikingdb.cn-beijing.volces.com/openviking"), []);
  assert.ok(lintBaseUrl("ov.example.com").some((p) => p.level === "fail" && /scheme/.test(p.message)));
  assert.ok(lintBaseUrl("https://ov.example.com/api/v1").some((p) => /\/api\/v1/.test(p.message)));
  assert.ok(lintBaseUrl("https://ov.example.com/mcp").some((p) => /\/mcp/.test(p.message)));
  assert.ok(lintBaseUrl("http://0.0.0.0:1933").some((p) => /0\.0\.0\.0/.test(p.message)));
  assert.ok(lintBaseUrl("").some((p) => p.level === "fail"));
});

test("classifyFetchError maps node errors to hints", () => {
  assert.equal(classifyFetchError({ cause: { code: "ECONNREFUSED" } }).kind, "refused");
  assert.equal(classifyFetchError({ cause: { code: "ENOTFOUND" } }).kind, "dns");
  assert.equal(classifyFetchError({ name: "AbortError", message: "aborted" }).kind, "timeout");
  assert.equal(classifyFetchError({ cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", message: "unable to verify" } }).kind, "tls");
});

test("inspectJsonFile reports parse errors instead of swallowing them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ov-doctor-"));
  const path = join(dir, "ovcli.conf");
  writeFileSync(path, '{"url": "https://x", "api_key": "y",}');
  const broken = inspectJsonFile(path);
  assert.equal(broken.exists, true);
  assert.equal(broken.ok, false);
  assert.match(broken.error, /invalid JSON/);
  writeFileSync(path, '{"url": "https://x", "apiKey": "y", "plugin": {}}');
  const parsed = inspectJsonFile(path);
  assert.equal(parsed.ok, true);
  assert.deepEqual(unknownOvcliKeys(parsed.data), ["apiKey"]);
  assert.equal(inspectJsonFile(join(dir, "missing.conf")).exists, false);
});

test("assessProbes treats /health without identity as a rejected key", () => {
  const conn = { baseUrl: "https://ov.example.com", apiKey: "k".repeat(64) };
  const health = { ok: true, status: 200, latencyMs: 50, json: { status: "ok", version: "0.4.17", auth_mode: "api_key" } };
  const report = createReport();
  const summary = assessProbes(report, { health, healthAuth: { ...health }, systemStatus: { ok: false, status: 401, json: { error: { message: "Invalid API Key" } } } }, conn, describeApiKey(conn.apiKey));
  assert.equal(summary.reachable, true);
  assert.equal(summary.authOk, false);
  const titles = report.problems().map((p) => p.title);
  assert.ok(titles.some((t) => t.startsWith("api key rejected")));
  assert.ok(titles.some((t) => t.includes("system/status → 401")));
  assert.equal(report.exitCode(), 1);
});

test("assessProbes accepts an echoed identity and warns about root keys", () => {
  const conn = { baseUrl: "https://ov.example.com", apiKey: "k".repeat(64), account: "other" };
  const health = { ok: true, status: 200, latencyMs: 50, json: { status: "ok", version: "0.4.17", auth_mode: "api_key" } };
  const healthAuth = { ...health, json: { ...health.json, account_id: "default", user_id: "default", role: "root" } };
  const report = createReport();
  const summary = assessProbes(report, { health, healthAuth }, conn, describeApiKey(conn.apiKey));
  assert.equal(summary.authOk, true);
  assert.deepEqual(summary.identity, { account: "default", user: "default", role: "root" });
  const titles = report.problems().map((p) => p.title);
  assert.ok(titles.some((t) => t.includes("ROOT api key")));
  assert.ok(titles.some((t) => t.includes("differ from the key's identity")));
});

test("assessProbes keeps going when the deployment authenticates /health itself", () => {
  const conn = { baseUrl: "https://api.vikingdb.cn-beijing.volces.com/openviking", apiKey: "k".repeat(64) };
  const health = { ok: false, status: 401, latencyMs: 40, json: { status: "error", error: { code: "AuthenticationError", message: "The API key in the request is missing or invalid." } } };
  const healthAuth = { ok: true, status: 200, latencyMs: 45, json: { status: "ok", version: "v0.4.17.3", auth_mode: "api_key", account_id: "default", user_id: "default", role: "admin" } };
  const report = createReport();
  const summary = assessProbes(report, { health, healthAuth, systemStatus: { ok: true, status: 200, json: { result: { user: "default" } } } }, conn, describeApiKey(conn.apiKey));
  assert.equal(summary.reachable, true);
  assert.equal(summary.authOk, true);
  assert.equal(summary.version, "v0.4.17.3");
  assert.equal(summary.authMode, "api_key");
  assert.deepEqual(report.problems(), []);
  assert.equal(report.exitCode(), 0);
  assert.equal(effectiveHealthProbe({ health, healthAuth }), healthAuth);
});

test("assessProbes blames the key when the authenticated /health is rejected too", () => {
  const conn = { baseUrl: "https://api.vikingdb.cn-beijing.volces.com/openviking", apiKey: "k".repeat(64) };
  const health = { ok: false, status: 401, latencyMs: 40, json: { status: "error", error: { message: "The API key in the request is missing or invalid." } } };
  const report = createReport();
  const summary = assessProbes(report, { health, healthAuth: { ...health } }, conn, describeApiKey(conn.apiKey));
  assert.equal(summary.reachable, true);
  assert.equal(summary.authOk, false);
  const titles = report.problems().map((p) => p.title);
  assert.ok(titles.some((t) => t.startsWith("api key rejected on /health")));
  assert.ok(!titles.some((t) => t.includes("not like OpenViking")));
  assert.equal(effectiveHealthProbe({ health, healthAuth: { ...health } }), health);
});

test("assessProbes names the missing key when a gated /health gets no credentials", () => {
  const report = createReport();
  const health = { ok: false, status: 401, latencyMs: 40, json: { status: "error", error: { message: "missing or invalid" } } };
  const summary = assessProbes(report, { health }, { baseUrl: "https://api.vikingdb.cn-beijing.volces.com/openviking" }, describeApiKey(""));
  assert.equal(summary.reachable, true);
  assert.match(report.render(), /no credentials are configured/);
});

test("assessProbes reports unreachable servers with the classified cause", () => {
  const report = createReport();
  assessProbes(report, { health: { ok: false, status: 0, error: "connect ECONNREFUSED", errorKind: "refused", errorHint: "connection refused" } }, { baseUrl: "http://127.0.0.1:1933" }, describeApiKey(""));
  assert.equal(report.exitCode(), 1);
  assert.match(report.render(), /server unreachable/);
});

test("scanDebugLog separates recent errors from history", () => {
  const dir = mkdtempSync(join(tmpdir(), "ov-doctor-log-"));
  const path = join(dir, "cc-hooks.log");
  const now = Date.now();
  const line = (ts, hook, stage, error) => JSON.stringify(error ? { ts, hook, stage, error } : { ts, hook, stage, data: {} });
  writeFileSync(path, [
    line(new Date(now - 30 * 86400000).toISOString(), "auto-capture", "transcript_read", { message: "old" }),
    line(new Date(now - 3600000).toISOString(), "mcp-proxy", "start", null).replace('"data":{}', '"data":{"mcpUrl":"https://ov.example.com/mcp"}'),
    line(new Date(now - 60000).toISOString(), "auto-recall", "uncaught", { message: "fresh" }),
    "not json",
  ].join("\n"));
  const scan = scanDebugLog(path);
  assert.equal(scan.exists, true);
  assert.deepEqual(scan.hooks, ["auto-capture", "auto-recall", "mcp-proxy"]);
  assert.equal(scan.errors.length, 2);
  assert.deepEqual(scan.recentErrors.map((e) => e.message), ["fresh"]);
  assert.equal(scan.proxyStart.data.mcpUrl, "https://ov.example.com/mcp");
});

test("report render lists problems in the summary and sets the exit code", () => {
  const report = createReport();
  report.section("A");
  report.ok("fine");
  report.warn("meh", "detail", "do this");
  assert.equal(report.exitCode(), 0);
  report.fail("bad", "", "do that");
  assert.equal(report.exitCode(), 1);
  const text = report.render();
  assert.match(text, /== Summary ==\n  1 failure\(s\), 1 warning\(s\)/);
  assert.match(text, /✗ bad → do that/);
  assert.match(text, /⚠ meh → do this/);
});

test("lintServerConf flags the plugin-only ov.conf keys a server refuses to start on", () => {
  const findings = lintServerConf({ claude_code: { enabled: true }, codex: {}, server: { url: "http://x", port: 1933 } });
  assert.deepEqual(findings.map((f) => f.level), ["warn", "warn", "warn"]);
  assert.match(findings[0].message, /'claude_code' block/);
  assert.match(findings[1].message, /'codex' block/);
  assert.match(findings[2].message, /server\.url is rejected/);
  assert.deepEqual(lintServerConf({ server: { port: 1933 }, embedding: {} }), []);
  assert.deepEqual(lintServerConf(null), []);
});

test("lintServerConf covers every harness, not just the two with a legacy ov.conf layer", () => {
  const findings = lintServerConf({ cursor: {}, pi: {} });
  assert.deepEqual(
    findings.map((f) => f.level),
    ["warn", "warn"],
  );
  assert.match(findings[0].message, /'cursor' block/);
  assert.match(findings[0].fix, /ovcli\.conf plugin\.cursor/);
  assert.match(findings[1].message, /'pi' block/);
  assert.match(findings[1].fix, /ovcli\.conf plugin\.pi/);
});

test("assessReady interprets the readiness checks", () => {
  const ok = { ok: true, status: 200, json: { status: "ready", checks: { agfs: { status: "ok", checks: { filesystem: "ok" } }, vectordb: "ok", api_key_manager: "not_configured", embedding: "ok", ollama: "not_configured" } } };
  let report = createReport();
  assert.equal(assessReady(report, ok).ready, true);
  assert.equal(report.exitCode(), 0);
  assert.match(report.render(), /\/ready: agfs ok, vectordb ok/);

  const failing = { ok: false, status: 503, json: { status: "not_ready", checks: { agfs: { status: "error", checks: { filesystem: "error: boom" } }, vectordb: "ok", api_key_manager: "ok", embedding: "error: probe timed out (provider unreachable)", ollama: "not_configured" } } };
  report = createReport();
  const res = assessReady(report, failing);
  assert.equal(res.ready, false);
  assert.equal(res.checks.agfs, "error (filesystem: error: boom)");
  const titles = report.problems().map((p) => p.title);
  assert.ok(titles.some((t) => t.startsWith("/ready: embedding →")));
  assert.ok(titles.some((t) => t.startsWith("/ready: agfs →")));

  report = createReport();
  assert.equal(assessReady(report, { ok: false, status: 503, json: { status: "not_ready", reason: "initializing" } }).ready, false);
  assert.ok(report.problems().some((p) => p.level === "warn" && /still initializing/.test(p.title)));
  report = createReport();
  assert.equal(assessReady(report, { ok: false, status: 404, json: { detail: "Not Found" } }).ready, null);
  assert.equal(report.exitCode(), 0);
  assert.equal(readyCheckState("not_supported").ok, true);
  assert.equal(readyCheckState({ status: "ok", checks: { a: "ok", b: "error: x" } }).ok, false);
});

test("assessProbes recognises the docker pending-config stub", () => {
  const report = createReport();
  const health = { ok: false, status: 503, latencyMs: 3, json: { status: "pending_initialization", error: "OpenViking config file not found", config_file: "/app/.openviking/ov.conf", fix: ["mount ~/.openviking on the host to /app/.openviking"] } };
  const summary = assessProbes(report, { health }, { baseUrl: "http://127.0.0.1:1933" }, describeApiKey(""));
  assert.equal(summary.reachable, true);
  const problem = report.problems()[0];
  assert.match(problem.title, /docker container is up but has no ov\.conf/);
  assert.match(problem.detail, /mount ~\/\.openviking on the host/);
});

test("checkWorkspace tells a directory that is no workspace what to create", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ov-doctor-ws-")));
  const env = { ...homeEnv("/nonexistent-home"), OPENVIKING_STATE_DIR: join(dir, ".state") };

  const report = createReport();
  const summary = checkWorkspace(report, { cwd: dir, env });
  assert.equal(summary.root, "");
  const text = report.render();
  assert.match(text, /not a workspace:/);
  assert.match(text, /user-level space/);
  assert.ok(text.includes(WORKSPACE_PEER_HINT), "the report carries the same snippet the docs do");
  assert.ok(!text.includes("ov workspace"), "there is no such command to point at");

  // A marker file makes it one, without a repository underneath — and the walk
  // finds it from a subdirectory, which is what used to crash on `git.kind`.
  mkdirSync(join(dir, ".openviking"), { recursive: true });
  writeFileSync(join(dir, ".openviking", "config.json"), '{"version":1,"peer":{"id":"demo"}}');
  const deep = join(dir, "src");
  mkdirSync(deep, { recursive: true });

  const marked = createReport();
  const found = checkWorkspace(marked, { cwd: deep, env });
  assert.equal(found.root, dir);
  assert.equal(found.rootKind, "config");
  assert.match(marked.render(), /workspace {2}/);
});

// `min_client_version` warns and never blocks, so the only way it can be wrong
// is by never being read: every loader used to leave the client version behind.
test("checkWorkspace warns when the workspace asks for a newer client", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ov-doctor-minver-")));
  const env = { ...homeEnv("/nonexistent-home"), OPENVIKING_STATE_DIR: join(dir, ".state") };
  mkdirSync(join(dir, ".openviking"), { recursive: true });
  writeFileSync(
    join(dir, ".openviking", "config.json"),
    '{"version":1,"min_client_version":"9.9.9","peer":{"id":"demo"}}',
  );

  const quiet = createReport();
  checkWorkspace(quiet, { cwd: dir, env });
  assert.ok(!quiet.render().includes("asks for OpenViking plugin"), "no version, no verdict");

  const warned = createReport();
  checkWorkspace(warned, { cwd: dir, env, clientVersion: "0.1.0" });
  assert.match(warned.render(), /asks for OpenViking plugin 9\.9\.9 and this one is 0\.1\.0/);
});

test("no doctor wrapper redefines a name doctor-core already exports", () => {
  const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf-8");
  const exported = new Set(
    [...read("../agent-hook-plugin/lib/doctor-core.mjs").matchAll(/^export (?:async function|function|const) (\w+)/gm)].map((m) => m[1]),
  );
  assert.ok(exported.has("runDoctor"));
  assert.ok(exported.has("inspectConfigFiles"));
  for (const rel of [
    "../agent-hook-plugin/hosts/claude-code/ov-memory-doctor.mjs",
    "../agent-hook-plugin/hosts/codex/ov-memory-doctor.mjs",
    "../agent-hook-plugin/scripts/ov-memory-doctor.mjs",
    "../opencode-plugin/scripts/ov-memory-doctor.mjs",
    "../pi-coding-agent-extension/scripts/ov-memory-doctor.mjs",
    "../dsh-memory-plugin/scripts/ov-memory-doctor.mjs",
  ]) {
    const declared = [...read(rel).matchAll(/^(?:export )?(?:async function|function|const) (\w+)\s*[(=]/gm)].map((m) => m[1]);
    const clashes = declared.filter((name) => exported.has(name));
    assert.deepEqual(clashes, [], `${rel} redeclares doctor-core exports: ${clashes.join(", ")}`);
  }
});

// The hooks bound their own requests (flow.test.mjs, hosts.test.mjs),
// so no timeout setting is a hook overrun the doctor should report.
test("the hook hosts' doctor reports no hook-budget overrun at any request timeout", () => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-hosts-"));
  const doctor = fileURLToPath(new URL("../agent-hook-plugin/scripts/ov-memory-doctor.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_")));
  const budgetWarnings = (client, extra = {}) => {
    const run = spawnSync(process.execPath, [doctor, client, "--offline", "--json"], {
      cwd: home,
      // Only node on PATH, so the doctor's `<client> --version` probe never
      // starts a host editor installed on the machine running the suite.
      env: withPath({ ...env, ...extra, ...homeEnv(home) }, dirname(process.execPath)),
      encoding: "utf8",
    });
    const config = JSON.parse(run.stdout).sections.find((section) => section.title === "Configuration");
    return config.findings
      .filter((finding) => finding.level === "warn" && finding.title.includes("hook budget"))
      .map((finding) => `${finding.title} → ${finding.fix}`);
  };
  try {
    for (const client of ["cursor", "trae", "trae-cn", "zcode", "antigravity", "kimicode", "codebuddy", "qoder", "copilot", "mcode"]) {
      assert.deepEqual(budgetWarnings(client), [], client);
      assert.deepEqual(budgetWarnings(client, { OPENVIKING_TIMEOUT_MS: "35000" }), [], client);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// MiniMax Code runs user hooks only with a top-level "enabled": true, and hands
// them a fixed environment, so OPENVIKING_DEBUG cannot be the doctor's advice there.
test("the MiniMax Code doctor fails a hooks.json that is switched off and points debug at ovcli.conf", () => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-mcode-"));
  const doctor = fileURLToPath(new URL("../agent-hook-plugin/scripts/ov-memory-doctor.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && key !== "MINIMAX_DATA_DIR"));
  const hook = { hooks: [{ type: "command", command: "OPENVIKING_INTEGRATION_ID='openviking-memory' node /x/scripts/hook.mjs session-start mcode # openviking-memory" }] };
  const run = (enabled) => {
    writeFileSync(join(home, ".minimax", "hooks.json"), JSON.stringify({ enabled, hooks: { SessionStart: [hook] } }));
    const out = spawnSync(process.execPath, [doctor, "mcode", "--offline", "--json"], {
      cwd: home, env: withPath({ ...env, ...homeEnv(home) }, dirname(process.execPath)), encoding: "utf8",
    });
    return JSON.parse(out.stdout).sections.flatMap((section) => section.findings);
  };
  try {
    mkdirSync(join(home, ".minimax"), { recursive: true });
    const off = run(false);
    assert.ok(off.some((f) => f.level === "fail" && f.title === "MiniMax Code's user hooks are off"));
    assert.ok(off.some((f) => /set "debug": true under plugin\.mcode in ovcli\.conf/.test(f.title)));
    assert.ok(!off.some((f) => /OPENVIKING_DEBUG=1 in/.test(f.title)));
    assert.ok(!run(true).some((f) => f.title === "MiniMax Code's user hooks are off"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// MiniMax Code hands hook processes an allowlisted environment; its MCP server and this doctor see the full one.
test("the MiniMax Code doctor warns that hooks do not see OPENVIKING_* variables, and no other doctor does", () => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-mcode-env-"));
  const doctor = fileURLToPath(new URL("../agent-hook-plugin/scripts/ov-memory-doctor.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && key !== "MINIMAX_DATA_DIR"));
  const TITLE = "MiniMax Code hooks do not see these OPENVIKING_* variables";
  const run = (client, extra = {}) => {
    const out = spawnSync(process.execPath, [doctor, client, "--offline", "--json"], {
      cwd: home, env: withPath({ ...env, ...extra, ...homeEnv(home) }, dirname(process.execPath)), encoding: "utf8",
    });
    return JSON.parse(out.stdout).sections.flatMap((section) => section.findings);
  };
  try {
    const warned = run("mcode", { OPENVIKING_URL: "http://127.0.0.1:1", OPENVIKING_DEBUG: "1" }).filter((f) => f.title === TITLE);
    assert.equal(warned.length, 1);
    assert.equal(warned[0].level, "warn");
    assert.match(warned[0].detail, /OPENVIKING_DEBUG, OPENVIKING_URL/);
    assert.match(warned[0].detail, /ovcli\.conf/);
    assert.ok(!run("mcode").some((f) => f.title === TITLE));
    assert.ok(!run("cursor", { OPENVIKING_DEBUG: "1" }).some((f) => f.title === TITLE));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the hook hosts' doctor hands Claude Code and Codex over to their own doctors", () => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-handover-"));
  const doctor = fileURLToPath(new URL("../agent-hook-plugin/scripts/ov-memory-doctor.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && !key.startsWith("CLAUDE") && !key.startsWith("CODEX")));
  const runningFrom = (args, extra = {}) => {
    const run = spawnSync(process.execPath, [doctor, ...args, "--offline", "--json"], {
      cwd: home,
      env: withPath({ ...env, ...extra, ...homeEnv(home) }, dirname(process.execPath)),
      encoding: "utf8",
    });
    const install = JSON.parse(run.stdout).sections.find((section) => section.title === "Plugin install");
    return install.findings.find((finding) => finding.title.startsWith("running from")).title;
  };
  try {
    assert.match(runningFrom(["claude-code"]), /directory install \/ dev checkout/);
    assert.match(runningFrom(["codex"]), /marketplace checkout \/ dev directory/);
    assert.match(runningFrom([], { CLAUDECODE: "1" }), /directory install \/ dev checkout/);
    assert.match(runningFrom([], { CODEX_THREAD_ID: "t" }), /marketplace checkout \/ dev directory/);
    assert.match(runningFrom(["cursor"], { CLAUDECODE: "1" }), /client cursor/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const CLI_PATH = "/nowhere/.openviking/ovcli.conf";
const OV_PATH = "/nowhere/.openviking/ov.conf";
const cliConf = (data) => ({ ok: true, path: CLI_PATH, data });
const ovConf = (data) => ({ ok: true, path: OV_PATH, data });

const CREDENTIAL_ENV = [
  "OPENVIKING_URL",
  "OPENVIKING_BASE_URL",
  "OPENVIKING_API_KEY",
  "OPENVIKING_BEARER_TOKEN",
  "OPENVIKING_ACCOUNT",
  "OPENVIKING_USER",
  "OPENVIKING_CREDENTIAL_SOURCE",
  "OPENVIKING_CREDENTIALS_SOURCE",
];

function withEnv(vars, fn) {
  const saved = Object.fromEntries(CREDENTIAL_ENV.map((key) => [key, process.env[key]]));
  try {
    for (const key of CREDENTIAL_ENV) delete process.env[key];
    Object.assign(process.env, vars);
    return fn();
  } finally {
    for (const key of CREDENTIAL_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/**
 * These labels are what a user reads when the key is not the one they meant, so
 * they have to describe the chain that actually ran — which is why the key's
 * layer comes off the config rather than being walked a second time here.
 */
test("credentialSources names the field inside the layer the chain reported", () => {
  const cli = cliConf({
    url: "http://cli:1933",
    plugin: { claude_code: { apiKey: "sk-plugin-cc" }, apiKey: "sk-plugin" },
  });
  const ov = ovConf({
    server: { url: "http://ov:1933", root_api_key: "sk-root" },
    claude_code: { apiKey: "sk-section" },
  });
  const label = (cfg, files = cli) => credentialSources(
    { harness: "claude-code", ...cfg },
    files,
    ov,
  ).apiKey;

  withEnv({ OPENVIKING_API_KEY: "sk-env" }, () => {
    assert.equal(label({ credentialSource: "env", apiKeySource: "env" }), "env OPENVIKING_API_KEY");
  });
  withEnv({ OPENVIKING_BEARER_TOKEN: "sk-env" }, () => {
    assert.equal(label({ credentialSource: "env", apiKeySource: "env" }), "env OPENVIKING_BEARER_TOKEN");
  });

  const pinned = { credentialSource: "ovcli", apiKeySource: "ovcli" };
  assert.equal(label(pinned), `${CLI_PATH} plugin.claude_code.apiKey`);
  assert.equal(label(pinned, cliConf({ url: "http://cli:1933", plugin: { apiKey: "sk-plugin" } })), `${CLI_PATH} plugin.apiKey`);
  assert.equal(label(pinned, cliConf({ url: "http://cli:1933", api_key: "sk-cli" })), CLI_PATH);

  assert.equal(label({ credentialSource: "auto", apiKeySource: "ov" }), `${OV_PATH} claude_code.apiKey`);
  assert.equal(
    credentialSources({ harness: "claude-code", credentialSource: "auto", apiKeySource: "ov" }, cli, ovConf({ server: { root_api_key: "sk-root" } })).apiKey,
    `${OV_PATH} server.root_api_key`,
  );

  assert.equal(label({ credentialSource: "ovcli", apiKeySource: "none" }), "(none — ovcli.conf mode ignores env)");
  assert.equal(label({ credentialSource: "auto", apiKeySource: "none" }), "(none)");
});

test("credentialSources reads the block named after the calling harness", () => {
  const cli = cliConf({ plugin: { codex: { accountId: "acct-plugin-codex" } } });
  const ov = ovConf({ codex: { accountId: "acct-ov-codex" }, cursor: { accountId: "acct-ov-cursor" } });
  const cfg = { credentialSource: "auto", apiKeySource: "none" };

  withEnv({}, () => {
    assert.equal(credentialSources({ ...cfg, harness: "codex" }, cli, ov).account, `${CLI_PATH} plugin.codex.accountId`);
    assert.equal(credentialSources({ ...cfg, harness: "cursor" }, cli, ov).account, `${OV_PATH} cursor.accountId`);
    assert.equal(
      credentialSources({ ...cfg, harness: "cursor" }, cli, ov, { section: "codex" }).account,
      `${CLI_PATH} plugin.codex.accountId`,
    );
  });
});

test("credentialSources ranks the identity the way the credential chain does", () => {
  const ov = ovConf({ server: { url: "http://ov:1933" }, codex: { accountId: "acct-ov", userId: "usr-ov" } });
  const rows = (cfg, cli) => credentialSources({ harness: "codex", apiKeySource: "none", ...cfg }, cli, ov);
  const full = cliConf({
    url: "http://cli:1933",
    account: "acct-cli",
    plugin: { codex: { accountId: "acct-plugin" }, userId: "usr-plugin" },
  });

  withEnv({ OPENVIKING_URL: "http://env:1933", OPENVIKING_ACCOUNT: "acct-env", OPENVIKING_USER: "usr-env" }, () => {
    const auto = rows({ credentialSource: "auto" }, full);
    assert.equal(auto.url, "env");
    assert.equal(auto.account, "env");
    assert.equal(auto.user, "env");

    // Pinned to ovcli.conf, neither the environment nor ov.conf is consulted.
    const pinned = rows({ credentialSource: "ovcli" }, full);
    assert.equal(pinned.url, CLI_PATH);
    assert.equal(pinned.account, CLI_PATH);
    assert.equal(pinned.user, `${CLI_PATH} plugin.userId`);
    assert.equal(rows({ credentialSource: "ovcli" }, cliConf({ url: "http://cli:1933" })).account, "(unset)");
  });

  withEnv({}, () => {
    // ovcli.conf's own field first, then its plugin section, then ov.conf —
    // the identity ranks the way the key does.
    assert.equal(rows({ credentialSource: "auto" }, full).account, CLI_PATH);
    const noAccount = cliConf({ plugin: { codex: { accountId: "acct-plugin" } } });
    assert.equal(rows({ credentialSource: "auto" }, noAccount).account, `${CLI_PATH} plugin.codex.accountId`);
    assert.equal(rows({ credentialSource: "auto" }, cliConf({})).account, `${OV_PATH} codex.accountId`);
    assert.equal(rows({ credentialSource: "auto" }, cliConf({})).url, OV_PATH);
  });

  withEnv({ OPENVIKING_CREDENTIAL_SOURCE: "env", OPENVIKING_ACCOUNT: "acct-env" }, () => {
    // Forced to the environment, no file answers, whatever it holds.
    const envOnly = rows({ credentialSource: "env" }, full);
    assert.equal(envOnly.url, "default (http://127.0.0.1:1933)");
    assert.equal(envOnly.account, "env");
    assert.equal(envOnly.user, "(unset)");
    assert.equal(envOnly.apiKey, "(none — env mode reads no file)");
  });
});
