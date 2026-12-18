/**
 * Windows replay: every win32 registration, run through host-shell.mjs the way
 * its host runs it (cmd.exe, Windows PowerShell 5.1 and pwsh 7 with each host's
 * arguments, Cursor's wrapper, exec/process by direct spawn), against the
 * mock OpenViking from testing/support.mjs, for a home whose name has a space,
 * an apostrophe and CJK.
 *
 * It asserts, per registration: the hook runs and exits cleanly (the
 * install-time smoke check), CJK in the payload reaches the server and CJK in
 * the answer comes back intact, a deny from the URI guard reaches stdout as
 * the host expects it, and every MCP entry starts and answers `initialize`.
 *
 * Runs only on win32. OPENVIKING_REPLAY_ANY_OS=1 runs the same checks on the
 * current OS with its own (POSIX) registrations, which is how the harness
 * itself is exercised without a Windows machine.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { renderHost } from "../lib/install/registrations.mjs";
import { readRequestBody, withMockOpenViking, writeJson } from "../testing/support.mjs";
import { hostInvocation, runRegistration } from "./host-shell.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, "..", "..", "agent-hook-plugin");
const IS_WINDOWS = process.platform === "win32";
const RUN = IS_WINDOWS || process.env.OPENVIKING_REPLAY_ANY_OS === "1";
const SKIP = RUN ? false : "win32 only: replays the Windows registrations through cmd.exe and PowerShell";
const TARGET = IS_WINDOWS ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
const HOSTS = ["claude", "codex", "cursor", "trae", "trae-cn", "zcode", "copilot", "qoder", "codebuddy", "kimicode",
  "antigravity", "opencode", "mcode"];
// Both PowerShells on Windows, since which one a host picks depends on the
// user's machine; elsewhere the shell choice does not apply.
const SHELLS = IS_WINDOWS ? ["powershell", "pwsh"] : ["powershell"];
const HOOK_TIMEOUT_MS = 60_000;
// Set by the CI job that keeps Git for Windows: CodeBuddy and Claude Code then
// run their hooks (and Claude its status line) through Git Bash (`bash.exe -c`)
// rather than PowerShell, and so must the replay.
const GIT_BASH = process.env.OPENVIKING_TEST_GIT_BASH || "";

const PROMPT = "上周我们决定把缓存放在哪里？";
const MEMORY = "缓存放在本地磁盘，张三负责。";

// Host id → the fixture directory under agent-hook-plugin/hosts.
const FIXTURE_DIR = { claude: "claude-code", "trae-cn": "trae" };

/** A directory tree of the agent-hook runtime, without tests and fixtures. */
function copyRuntime(dest) {
  fs.cpSync(PLUGIN, dest, {
    recursive: true,
    filter: (src) => {
      const name = path.basename(src);
      return name !== "node_modules" && name !== "fixtures" && name !== ".git" && !name.endsWith(".test.mjs");
    },
  });
}

/**
 * Install every host's files where its registrations point, under a fresh
 * home, and return what each run needs.
 */
function stageHome(base) {
  const home = path.join(base, "Jane O'Doe 张三");
  const ovHome = path.join(home, ".openviking");
  const roots = {};
  const vars = {};
  const plugin = (...parts) => path.join(home, ...parts);
  const common = { os: TARGET, home, ovHome, nodeBin: process.execPath, version: "replay", templateRoot: PLUGIN };
  const rendered = {};

  for (const host of HOSTS) {
    rendered[host] = renderHost({ host, ...common });
    switch (host) {
      case "claude":
        roots.claude = plugin(".claude", "plugins", "cache", "openviking", "openviking-memory", "replay");
        copyRuntime(roots.claude);
        vars.claude = { CLAUDE_PLUGIN_ROOT: roots.claude };
        if (rendered.claude.files.statuslineLauncher) {
          fs.mkdirSync(path.join(ovHome, "agent-integrations", "claude-code"), { recursive: true });
          fs.writeFileSync(path.join(ovHome, "agent-integrations", "claude-code", "statusline-launch.mjs"),
            rendered.claude.files.statuslineLauncher);
        }
        fs.mkdirSync(plugin(".claude", "plugins"), { recursive: true });
        fs.writeFileSync(plugin(".claude", "plugins", "installed_plugins.json"), JSON.stringify({
          plugins: { "openviking-memory@openviking": [{ scope: "user", installPath: roots.claude }] },
        }));
        break;
      case "codex":
        roots.codex = plugin(".codex", "plugins", "cache", "openviking", "openviking-memory", "replay");
        copyRuntime(roots.codex);
        vars.codex = { PLUGIN_ROOT: roots.codex };
        break;
      case "qoder":
      case "codebuddy": {
        const dir = host === "qoder"
          ? plugin(".qoder", "plugins", "cache", "openviking", "openviking-memory", "replay")
          : path.join(ovHome, "agent-integrations", "codebuddy", "marketplace", "openviking-memory");
        copyRuntime(path.join(dir, "agent-integrations", host));
        roots[host] = dir;
        vars[host] = { [host === "qoder" ? "QODER_PLUGIN_ROOT" : "CODEBUDDY_PLUGIN_ROOT"]: dir };
        break;
      }
      case "kimicode":
        roots.kimicode = plugin(".kimi-code", "plugins", "managed", "openviking-memory");
        copyRuntime(path.join(roots.kimicode, "agent-integrations", "kimicode"));
        break;
      case "antigravity": {
        copyRuntime(path.join(ovHome, "agent-integrations", "antigravity"));
        const dir = plugin(".gemini", "config", "plugins", "openviking-memory");
        for (const [name, content] of Object.entries(rendered.antigravity.files)) {
          if (!name.startsWith("launcher:")) continue;
          const file = path.join(dir, ...name.slice("launcher:".length).split("/"));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        }
        fs.mkdirSync(dir, { recursive: true });
        break;
      }
      case "opencode":
        copyRuntime(plugin(".config", "opencode", "plugins", "openviking"));
        break;
      default:
        copyRuntime(path.join(ovHome, "agent-integrations", host));
    }
  }
  return { home, ovHome, rendered, vars };
}

function scrubbedEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENVIKING_")));
}

function platformFor(home) {
  const env = { ...scrubbedEnv(), USERPROFILE: home, HOME: home };
  return {
    os: TARGET,
    isWindows: IS_WINDOWS,
    env,
    tmpdir: os.tmpdir(),
    getEnv: (name) => {
      const key = Object.keys(env).find((k) => (IS_WINDOWS ? k.toLowerCase() === name.toLowerCase() : k === name));
      return key ? env[key] : undefined;
    },
  };
}

let runCounter = 0;
function runEnv(stage, url, extra = {}) {
  const dir = path.join(stage.home, ".replay-state", String(runCounter += 1));
  return {
    OPENVIKING_CLI_CONFIG_FILE: path.join(stage.ovHome, "ovcli.conf"),
    OPENVIKING_CONFIG_FILE: path.join(stage.ovHome, "ov.conf"),
    OPENVIKING_HOME: stage.ovHome,
    OPENVIKING_URL: url,
    OPENVIKING_HOOK_STATE_DIR: path.join(dir, "hook-state"),
    OPENVIKING_PENDING_DIR: path.join(dir, "pending"),
    OPENVIKING_STATE_DIR: path.join(dir, "state"),
    // The replay waits for each hook to finish; nothing is left running behind it.
    OPENVIKING_WRITE_PATH_ASYNC: "0",
    CLAUDE_CONFIG_DIR: path.join(stage.home, ".claude"),
    ...extra,
  };
}

// MiniMax Code hands its hooks an allowlisted environment without OPENVIKING_*: they find the server through
// ovcli.conf in the profile. The per-run state directories stay, so two runs of one prompt do not share state.
const hookEnv = (host, env) => (host !== "mcode" ? env
  : Object.fromEntries(Object.entries(env).filter(([name]) => !/^OPENVIKING_(URL|HOME|(CLI_)?CONFIG_FILE)$/u.test(name))));

/**
 * The POSIX CodeBuddy manifest names its root unquoted (`node ${CODEBUDDY_PLUGIN_ROOT}/...`),
 * so a home with a space splits it. That is main's behaviour, kept on POSIX by the
 * build spec; only the opt-in POSIX replay meets it.
 */
function knownPosixGap(host) {
  return !IS_WINDOWS && host === "codebuddy" ? "POSIX CodeBuddy manifest is unquoted (main's behaviour)" : undefined;
}

function fixtures(host, prefix) {
  const dir = path.join(PLUGIN, "hosts", FIXTURE_DIR[host] || host, "fixtures");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".json")).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

/** `value` with every string equal to `from` replaced by `to`, deeply. */
function replaceString(value, from, to) {
  if (typeof value === "string") return value === from ? to : value;
  if (Array.isArray(value)) return value.map((child) => replaceString(child, from, to));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceString(child, from, to)]));
  }
  return value;
}

function decodedOutput(stdout) {
  const parts = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try { parts.push(JSON.stringify(JSON.parse(line))); } catch { parts.push(line); }
  }
  return parts.join("\n");
}

function describeFailure(result) {
  return `code=${result.code} signal=${result.signal} error=${result.error?.message || ""}\n`
    + `argv=${JSON.stringify([result.invocation.file, ...result.invocation.args])}\nstdout=${result.stdout}\nstderr=${result.stderr}`;
}

/** The mock OpenViking: recall answers with one CJK memory, MCP answers initialize, the rest is ok. */
function mockHandler(seen) {
  return async (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    const body = await readRequestBody(req).catch(() => null);
    seen.push({ path: pathname, body });
    if (pathname === "/mcp") {
      writeJson(res, { jsonrpc: "2.0", id: body?.id ?? null, result: {
        protocolVersion: body?.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-openviking", version: "0" },
      } });
      return;
    }
    if (pathname === "/api/v1/search/search" || pathname === "/api/v1/search/recall") {
      writeJson(res, { status: "error" }, pathname.endsWith("search") ? 503 : 404);
      return;
    }
    if (pathname === "/api/v1/search/find") {
      writeJson(res, { status: "ok", result: {
        memories: [{ uri: "viking://user/default/memories/events/cache.md", score: 0.95, abstract: MEMORY, level: 1, category: "events" }],
        resources: [],
        skills: [],
      } });
      return;
    }
    writeJson(res, { status: "ok", result: {} });
  };
}

const STAGE_ROOT = RUN ? fs.mkdtempSync(path.join(os.tmpdir(), "ov-replay-")) : null;
const stage = RUN ? stageHome(STAGE_ROOT) : null;
const platform = RUN ? platformFor(stage.home) : null;

test.after(() => {
  // The promise form retries EBUSY on a directory a hook process still held a moment ago.
  if (STAGE_ROOT) return fs.promises.rm(STAGE_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Without this the hook runs below would replay CodeBuddy through PowerShell,
// and the Git Bash job would pass without ever starting Git Bash.
test("CodeBuddy's hooks replay through Git Bash when it is there", {
  skip: !IS_WINDOWS ? "win32 only: CodeBuddy picks Git Bash only on Windows" : !GIT_BASH && "OPENVIKING_TEST_GIT_BASH is not set",
}, () => {
  const hooks = stage.rendered.codebuddy.registrations.filter((reg) => reg.role === "hook");
  assert.ok(hooks.length > 0, "no CodeBuddy hook registrations");
  for (const reg of hooks) {
    const invocation = hostInvocation(reg, { platform, vars: stage.vars.codebuddy || {}, gitBash: GIT_BASH });
    assert.equal(invocation.file, GIT_BASH, `${reg.event}: ${JSON.stringify([invocation.file, ...invocation.args])}`);
  }
});

// The same for Claude Code, whose users often have Git for Windows: its hooks
// and the win32 status line must be replayed through bash.exe there.
test("Claude Code's hooks and status line replay through Git Bash when it is there", {
  skip: !IS_WINDOWS ? "win32 only: Claude Code picks Git Bash only on Windows" : !GIT_BASH && "OPENVIKING_TEST_GIT_BASH is not set",
}, () => {
  const regs = stage.rendered.claude.registrations.filter((reg) => reg.role === "hook" || reg.role === "statusline");
  assert.ok(regs.some((reg) => reg.role === "statusline"), "no Claude Code status line registration");
  for (const reg of regs) {
    assert.equal(reg.form, "claude-shell", `${reg.role} ${reg.event}`);
    const invocation = hostInvocation(reg, { platform, vars: stage.vars.claude || {}, gitBash: GIT_BASH });
    assert.equal(invocation.file, GIT_BASH, `${reg.role} ${reg.event}: ${JSON.stringify([invocation.file, ...invocation.args])}`);
  }
});

async function withServer(fn) {
  const seen = [];
  fs.writeFileSync(path.join(stage.ovHome, "ov.conf"), "{}\n");
  return withMockOpenViking(mockHandler(seen), async (url) => {
    fs.writeFileSync(path.join(stage.ovHome, "ovcli.conf"), JSON.stringify({ url, api_key: "replay-key" }, null, 2) + "\n");
    return fn(url, seen);
  });
}

for (const shell of SHELLS) {
  const label = IS_WINDOWS ? ` (${shell})` : "";

  test(`every hook runs cleanly as its host runs it${label}`, { skip: SKIP }, async (t) => {
    await withServer(async (url) => {
      for (const host of HOSTS) {
        for (const reg of stage.rendered[host].registrations.filter((r) => r.role === "hook" || r.role === "statusline")) {
          await t.test(`${host} ${reg.role} ${reg.event}`, { todo: knownPosixGap(host) }, async () => {
            const result = await runRegistration(reg, { platform, shell, gitBash: GIT_BASH, vars: stage.vars[reg.host] || {},
              stdin: "{}", env: hookEnv(host, runEnv(stage, url, { OPENVIKING_MEMORY_ENABLED: "0" })), timeoutMs: HOOK_TIMEOUT_MS });
            assert.equal(result.code, 0, describeFailure(result));
            assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module|is not recognized|CommandNotFound/u,
              describeFailure(result));
          });
        }
      }
    });
  });

  test(`CJK reaches the server and comes back intact${label}`, { skip: SKIP }, async (t) => {
    await withServer(async (url, seen) => {
      for (const host of HOSTS) {
        const [fixture] = fixtures(host, "read-prompt");
        if (!fixture?.read?.payload) continue;
        // Fixtures name the event as the host does or as hook.mjs's argument.
        const reg = stage.rendered[host].registrations.find((r) => r.role === "hook" && (r.event === fixture.read.event
          || [r.command, ...(r.args || [])].join(" ").split(/\s+/u).includes(fixture.read.event)));
        if (!reg) {
          t.diagnostic(`${host}: no registration for ${fixture.read.event}`);
          continue;
        }
        // The prompt goes where the fixture's prompt is: `prompt` (a string or content parts) or
        // the string field the host's reader turns into expect.prompt.
        const want = fixture.expect?.prompt;
        const key = "prompt" in fixture.read.payload ? "prompt"
          : Object.keys(fixture.read.payload).find((k) => typeof fixture.read.payload[k] === "string" && want
            && fixture.read.payload[k].includes(want));
        const payload = key ? { ...fixture.read.payload, [key]: PROMPT } : fixture.read.payload;
        // A first prompt in a fresh state dir: no transcript to read.
        const cleaned = replaceString(payload, fixture.read.payload.transcript_path, "");
        // Cursor runs its wrapper (host-shell.mjs) under pwsh when it is on PATH and under
        // Windows PowerShell 5.1 otherwise; both must carry the prompt intact.
        await t.test(`${host} ${reg.event}`, { todo: knownPosixGap(host) }, async () => {
          const before = seen.length;
          const result = await runRegistration(reg, { platform, shell, gitBash: GIT_BASH, vars: stage.vars[host] || {},
            stdin: JSON.stringify(cleaned), env: hookEnv(host, runEnv(stage, url, { OPENVIKING_MEMORY_ENABLED: "1" })), timeoutMs: HOOK_TIMEOUT_MS });
          assert.equal(result.code, 0, describeFailure(result));
          const sent = seen.slice(before).filter((entry) => entry.path.startsWith("/api/v1/search/"));
          assert.ok(sent.some((entry) => JSON.stringify(entry.body || {}).includes(PROMPT)),
            `the prompt did not reach the server intact: ${JSON.stringify(sent.map((s) => s.body))}\n${describeFailure(result)}`);
          assert.ok(decodedOutput(result.stdout).includes(MEMORY),
            `the recalled CJK memory did not come back intact\n${describeFailure(result)}`);
        });
      }
    });
  });

  test(`the URI guard's deny reaches the host intact${label}`, { skip: SKIP }, async (t) => {
    await withServer(async (url) => {
      for (const host of HOSTS) {
        const [fixture] = fixtures(host, "tool-deny");
        if (!fixture) continue;
        const reg = stage.rendered[host].registrations.find((r) => r.role === "hook"
          && [r.command, ...(r.args || [])].some((part) => String(part).includes("uri-guard.mjs")));
        if (!reg) continue;
        await t.test(`${host} ${reg.event}`, { todo: knownPosixGap(host) }, async () => {
          const result = await runRegistration(reg, { platform, shell, gitBash: GIT_BASH, vars: stage.vars[host] || {},
            stdin: JSON.stringify(fixture.tool.payload), env: hookEnv(host, runEnv(stage, url)), timeoutMs: HOOK_TIMEOUT_MS });
          assert.equal(result.code, 0, describeFailure(result));
          assert.deepEqual(JSON.parse(result.stdout.trim()), fixture.expect, describeFailure(result));
        });
      }
    });
  });
}

test("every MCP entry starts and answers initialize", { skip: SKIP }, async (t) => {
  await withServer(async (url) => {
    for (const host of HOSTS) {
      for (const reg of stage.rendered[host].registrations.filter((r) => r.role === "mcp")) {
        await t.test(host, async () => {
          const invocation = hostInvocation(reg, { platform, vars: stage.vars[host] || {} });
          const reply = await new Promise((resolve) => {
            const child = spawn(invocation.file, invocation.args, {
              ...invocation.options,
              env: { ...platform.env, ...invocation.options.env, ...runEnv(stage, url) },
              stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            const finish = (value) => { clearTimeout(timer); try { child.kill(); } catch {} resolve(value); };
            const timer = setTimeout(() => finish({ stdout, stderr, timeout: true }), 15_000);
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk) => {
              stdout += chunk;
              if (stdout.includes("\n")) finish({ stdout, stderr });
            });
            child.stderr.on("data", (chunk) => { stderr += chunk; });
            child.on("error", (error) => finish({ stdout, stderr, error }));
            child.on("exit", (code) => { if (!stdout.includes("\n")) finish({ stdout, stderr, code }); });
            child.stdin.on("error", () => {});
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
              protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "replay", version: "0" } } })}\n`);
          });
          assert.ok(!reply.error, `${reply.error?.message}\n${reply.stderr}`);
          const message = JSON.parse(reply.stdout.split("\n")[0]);
          assert.equal(message.id, 1, `${reply.stdout}\n${reply.stderr}`);
          assert.equal(message.result?.serverInfo?.name, "mock-openviking", `${reply.stdout}\n${reply.stderr}`);
        });
      }
    }
  });
});
