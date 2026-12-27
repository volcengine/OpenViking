/**
 * The runtime's Windows branches, run on any OS with the platform injected:
 * the home, `~\` expansion, atomic replace with a retry, hook stdin/stdout
 * encoding, cwd canonicalization, the detached worker's spawn options and the
 * doctor's Windows rules. What only a Windows machine can prove (a real
 * locked file, a real job object) lives in detached-writer-survival.test.mjs
 * and the Windows workflow.
 */

// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveAgentCwd, resolveNativeSessionId } from "../agent-hook-plugin/lib/agent-hook-runtime.mjs";
import { workerSpawnOptions } from "../agent-hook-plugin/lib/async-writer.mjs";
import { writeFileAtomic, writeFileAtomicSync } from "../agent-hook-plugin/lib/atomic-write.mjs";
import {
  createReport,
  hasInstallerHook,
  homeShort,
  hookScriptPaths,
  inspectConfigFiles,
  installHint,
  runCommand,
  setEnvHint,
  unsetEnvHint,
} from "../agent-hook-plugin/lib/doctor-core.mjs";
import { expandHome, ovHome, userHome, userOvDir } from "../agent-hook-plugin/lib/home.mjs";
import { decodeHookInput, stringifyHookJson, stripBom } from "../agent-hook-plugin/lib/hook-io.mjs";
import { isBypassed } from "../agent-hook-plugin/lib/session-model.mjs";
import { resolveWorkspaceIdentity } from "../agent-hook-plugin/lib/workspace-identity.mjs";
import { resolveEffectivePeerId } from "../agent-hook-plugin/lib/workspace-peer.mjs";
import { canonicalCwd, isWithin, upperDriveLetter } from "../agent-hook-plugin/lib/win-path.mjs";
import { mayDetach } from "../agent-hook-plugin/lib/flow/index.mjs";
import { evaluateUriNotice } from "../agent-hook-plugin/lib/uri-guard.mjs";
import copilotHost, { copilotSyncEvents } from "../agent-hook-plugin/hosts/copilot/host.mjs";
import qoderHost from "../agent-hook-plugin/hosts/qoder/host.mjs";
import { powershellCommand } from "./lib/install/registrations.mjs";
import { expectExit, runHookScript } from "./testing/support.mjs";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..", "agent-hook-plugin");
const WIN_HOME = "C:\\Users\\Jane O'Doe 张三";

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

test("win32 home is USERPROFILE even when HOME points elsewhere", () => {
  const env = { HOME: "C:\\msys64\\home\\jane", USERPROFILE: WIN_HOME };
  assert.equal(userHome(env, "win32"), WIN_HOME);
  assert.equal(userOvDir(env, "win32"), `${WIN_HOME}\\.openviking`);
  assert.equal(ovHome(env, "win32"), `${WIN_HOME}\\.openviking`);
});

test("posix home stays HOME", () => {
  assert.equal(userHome({ HOME: "/home/jane", USERPROFILE: "C:\\x" }, "linux"), "/home/jane");
  assert.equal(userOvDir({ HOME: "/home/jane" }, "darwin"), "/home/jane/.openviking");
});

test("~\\ expands on win32 only; ~/ everywhere", () => {
  const env = { USERPROFILE: WIN_HOME, HOME: "/home/jane" };
  assert.equal(expandHome("~\\.openviking\\ovcli.conf", env, "win32"), `${WIN_HOME}\\.openviking\\ovcli.conf`);
  assert.equal(expandHome("~/.openviking", env, "win32"), `${WIN_HOME}/.openviking`);
  assert.equal(expandHome("~", env, "win32"), WIN_HOME);
  assert.equal(expandHome("~/.openviking", env, "linux"), "/home/jane/.openviking");
  // On POSIX `~\x` is an ordinary file name and stays as written.
  assert.equal(expandHome("~\\x", env, "linux"), "~\\x");
  assert.equal(expandHome("~jane/x", env, "linux"), "~jane/x");
});

test("OPENVIKING_HOME wins and has its ~ expanded", () => {
  assert.equal(ovHome({ USERPROFILE: WIN_HOME, OPENVIKING_HOME: "~\\ov" }, "win32"), `${WIN_HOME}\\ov`);
  assert.equal(ovHome({ HOME: "/home/jane", OPENVIKING_HOME: " ~/ov " }, "linux"), "/home/jane/ov");
});

// ---------------------------------------------------------------------------
// Atomic replace
// ---------------------------------------------------------------------------

function flakyFs(failures, code = "EPERM") {
  const calls = { rename: 0, rm: [], tmp: [] };
  let left = failures;
  const fail = () => Object.assign(new Error(code), { code });
  return {
    calls,
    async: {
      writeFile: async (file) => { calls.tmp.push(file); },
      rename: async () => { calls.rename += 1; if (left-- > 0) throw fail(); },
      rm: async (file) => { calls.rm.push(file); },
    },
    sync: {
      writeFileSync: (file) => { calls.tmp.push(file); },
      renameSync: () => { calls.rename += 1; if (left-- > 0) throw fail(); },
      rmSync: (file) => { calls.rm.push(file); },
    },
  };
}

test("a rename refused while another process holds the target is retried on win32", async () => {
  const fs = flakyFs(3);
  await writeFileAtomic("C:\\state\\x.json", "{}", { platform: "win32", fs: fs.async, sleep: async () => {} });
  assert.equal(fs.calls.rename, 4);
  assert.deepEqual(fs.calls.rm, []);

  const sync = flakyFs(2, "EBUSY");
  writeFileAtomicSync("C:\\state\\x.json", "{}", { platform: "win32", fs: sync.sync, sleep: () => {} });
  assert.equal(sync.calls.rename, 3);
});

test("the retry budget ends in the error and leaves no temp file", async () => {
  const fs = flakyFs(1000, "EACCES");
  await assert.rejects(
    writeFileAtomic("C:\\state\\x.json", "{}", { platform: "win32", fs: fs.async, sleep: async () => {} }),
    { code: "EACCES" },
  );
  assert.equal(fs.calls.rename, 11);
  assert.deepEqual(fs.calls.rm, fs.calls.tmp);
});

test("posix does not retry: a rename error is final there", async () => {
  const fs = flakyFs(1);
  await assert.rejects(writeFileAtomic("/state/x.json", "{}", { platform: "linux", fs: fs.async }), { code: "EPERM" });
  assert.equal(fs.calls.rename, 1);
});

test("each write uses its own temp name and the real file ends up whole", async () => {
  const fs = flakyFs(0);
  await writeFileAtomic("/s/x.json", "a", { platform: "linux", fs: fs.async });
  await writeFileAtomic("/s/x.json", "b", { platform: "linux", fs: fs.async });
  assert.notEqual(fs.calls.tmp[0], fs.calls.tmp[1]);
  assert.match(fs.calls.tmp[0], new RegExp(`^/s/x\\.json\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`, "u"));

  const dir = mkdtempSync(join(tmpdir(), "ov-atomic-"));
  try {
    const file = join(dir, "state.json");
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeFileAtomic(file, JSON.stringify({ i }))));
    assert.equal(typeof JSON.parse(readFileSync(file, "utf8")).i, "number");
    writeFileAtomicSync(file, "{\"done\":true}");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { done: true });
    assert.deepEqual(readdirSync(dir), ["state.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Hook stdin and stdout
// ---------------------------------------------------------------------------

test("a UTF-8 byte order mark on hook stdin is dropped", () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"prompt":"记住"}')]);
  assert.deepEqual(JSON.parse(decodeHookInput(bytes)), { prompt: "记住" });
  assert.equal(stripBom("\ufeffx"), "x");
  assert.equal(stripBom("x\ufeff"), "x\ufeff");
});

test("hook JSON is pure ASCII and parses back to the same value", () => {
  const value = { additionalContext: "上下文 — café 🙂", n: 1, nested: ["ö"] };
  const text = stringifyHookJson(value);
  assert.match(text, /^[\x20-\x7e]*$/u);
  assert.ok(text.includes("\\u4e0a\\u4e0b\\u6587"));
  assert.ok(text.includes("\\ud83d\\ude42"), "an astral character is a surrogate pair of escapes");
  assert.deepEqual(JSON.parse(text), value);
  assert.equal(stringifyHookJson({ plain: "ascii" }), JSON.stringify({ plain: "ascii" }));
  assert.equal(stringifyHookJson(undefined), undefined);
});

test("the guard entry reads a BOM-prefixed payload and answers in ASCII", async () => {
  const guard = join(PLUGIN, "scripts", "uri-guard.mjs");
  const input = `\ufeff${JSON.stringify({ tool_name: "Read", tool_input: { file_path: "viking://user/me/笔记.md" } })}`;
  const result = expectExit(await runHookScript(guard, { argv: ["qoder"], input }));
  assert.match(result.stdout.trim(), /^[\x20-\x7e]*$/u);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("hook.mjs reads a BOM-prefixed payload instead of dropping it", async () => {
  const hook = join(PLUGIN, "scripts", "hook.mjs");
  const input = `\ufeff${JSON.stringify({ tool_name: "Read", tool_input: { file_path: "viking://user/me/a.md" } })}`;
  const result = expectExit(await runHookScript(hook, { argv: ["PreToolUse", "claude-code"], input }));
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny");
});

// ---------------------------------------------------------------------------
// cwd-derived ids
// ---------------------------------------------------------------------------

const gone = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };

test("win32 cwd ids do not depend on the drive letter's case", () => {
  assert.equal(upperDriveLetter("c:\\work\\app"), "C:\\work\\app");
  assert.equal(canonicalCwd("c:\\work\\app", { platform: "win32", realpath: gone }), "C:\\work\\app");
  assert.equal(canonicalCwd("c:\\Work\\App", { platform: "win32", realpath: () => "\\\\?\\C:\\work\\app" }), "C:\\work\\app");
  assert.equal(canonicalCwd("c:\\x", { platform: "linux", realpath: gone }), "c:\\x");

  // A mapped or subst drive resolves off its drive letter; the letter stands.
  const unc = () => "\\\\srv\\share\\scratch\\x";
  assert.equal(canonicalCwd("z:\\scratch\\x", { platform: "win32", realpath: unc }), "Z:\\scratch\\x");
  assert.equal(canonicalCwd("Z:\\scratch\\x", { platform: "win32", realpath: () => "D:\\data\\x" }), "Z:\\scratch\\x");

  const lower = resolveNativeSessionId({ cwd: "c:\\work\\app" }, { platform: "win32", realpath: gone });
  const upper = resolveNativeSessionId({ cwd: "C:\\work\\app" }, { platform: "win32", realpath: gone });
  assert.equal(lower, upper);
  assert.notEqual(resolveNativeSessionId({ cwd: "c:\\work\\app" }, { platform: "linux" }), upper);
});

test("bypass patterns see the cwd the host sent, in any case on win32", () => {
  // resolveAgentCwd keeps the host's spelling: a realpath would turn a mapped
  // drive into a UNC path no `Z:/...` pattern names.
  assert.equal(resolveAgentCwd({ cwd: "c:\\scratch\\demo" }), "c:\\scratch\\demo");
  const bypassed = (pattern, cwd, platform) => isBypassed({ bypassSessionPatterns: [pattern] }, { cwd, platform });
  assert.equal(bypassed("c:/scratch/**", resolveAgentCwd({ cwd: "c:\\scratch\\demo" }), "win32"), true);
  assert.equal(bypassed("Z:/scratch/**", resolveAgentCwd({ cwd: "Z:\\scratch\\x" }), "win32"), true);
  assert.equal(bypassed("C:/Scratch/**", "c:\\scratch\\demo", "win32"), true);
  assert.equal(bypassed("/Scratch/**", "/scratch/demo", "linux"), false);
  // A session-id pattern keeps matching case-sensitively.
  assert.equal(isBypassed({ bypassSessionPatterns: ["ABC*"] }, { sessionId: "abc-1", platform: "win32" }), false);
});

test("a peer minted from a lower-case drive stays reachable as the legacy peer", () => {
  const dir = mkdtempSync(join(tmpdir(), "ov-win-peer-"));
  try {
    const env = { HOME: dir, USERPROFILE: dir, OPENVIKING_STATE_DIR: join(dir, "state") };
    const cwd = resolveAgentCwd({ cwd: "c:\\work\\app" });
    const identity = resolveWorkspaceIdentity({ cwd, env, cache: false, platform: "win32" });
    const peer = resolveEffectivePeerId({ cfg: { peerSource: "cwd" }, cwd, identity, env });
    assert.equal(peer.peerId, "C--work-app");
    assert.equal(peer.legacyPeerId, "c--work-app");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the workspace identity of c:\\x and C:\\x is one identity on win32", () => {
  const dir = mkdtempSync(join(tmpdir(), "ov-win-identity-"));
  try {
    const env = { HOME: dir, USERPROFILE: dir, OPENVIKING_STATE_DIR: join(dir, "state") };
    const a = resolveWorkspaceIdentity({ cwd: "c:\\work\\app", env, cache: false, platform: "win32" });
    const b = resolveWorkspaceIdentity({ cwd: "C:\\work\\app", env, cache: false, platform: "win32" });
    assert.equal(a.cwd, "C:\\work\\app");
    assert.deepEqual(a.vars, b.vars);
    // POSIX keeps the spelling it was given.
    assert.equal(resolveWorkspaceIdentity({ cwd: "/Work/App", env, cache: false, platform: "linux" }).cwd, "/Work/App");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The detached worker
// ---------------------------------------------------------------------------

test("the worker is spawned hidden, detached, with stdin only", () => {
  const options = workerSpawnOptions({ PATH: "x" });
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(options.env.OV_HOOK_WORKER, "1");
  assert.equal(options.env.PATH, "x");
});

test("a worker that fails to start leaves the write to the hook itself", async () => {
  // A child process that runs maybeDetach with a spawn whose child errors.
  const writer = pathToFileURL(join(PLUGIN, "lib", "async-writer.mjs")).href;
  const source = `
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    import { maybeDetach } from ${JSON.stringify(writer)};
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.unref = () => {};
      setTimeout(() => child.emit("error", Object.assign(new Error("spawn EPERM"), { code: "EPERM" })), 10);
      return child;
    };
    const detached = await maybeDetach({ writePathAsync: true }, { approve: () => process.stdout.write("approved\\n"), spawnImpl });
    setTimeout(() => process.stdout.write((detached ? "detached " : "sync ") + process.env.OPENVIKING_HOOK_STDIN_CACHE + "\\n"), 50);
  `;
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: { ...process.env, OV_HOOK_WORKER: "" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end("{}");
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "sync {}\n");
});

test("Copilot's write events finish inside the hook on win32 only", () => {
  assert.deepEqual(copilotSyncEvents("win32"), ["agentStop", "preCompact", "sessionEnd"]);
  assert.equal(copilotSyncEvents("linux"), undefined);
  assert.equal(copilotSyncEvents("darwin"), undefined);
  const cfg = { writePathAsync: true };
  for (const event of copilotSyncEvents("win32")) {
    assert.equal(mayDetach({ ...copilotHost, syncEvents: undefined }, event, cfg), true, `${event} detaches on POSIX`);
    assert.equal(mayDetach({ ...copilotHost, syncEvents: copilotSyncEvents("win32") }, event, cfg), false, event);
    assert.ok(copilotHost.budgets[event] <= 25_000, `${event} fits under timeoutSec 30`);
  }
});

test("Qoder's PowerShell tool gets the same viking:// notice as Bash", () => {
  const input = { command: "Get-Content viking://resources/a.md" };
  const bash = evaluateUriNotice("Bash", input, { hints: qoderHost.toolHints });
  const powershell = evaluateUriNotice("PowerShell", input, { hints: qoderHost.toolHints });
  assert.ok(bash && powershell);
  assert.equal(powershell.reason, bash.reason);
});

// ---------------------------------------------------------------------------
// Doctor
// ---------------------------------------------------------------------------

test("doctor recognises our Windows hook entries and still the POSIX ones", () => {
  const posix = JSON.stringify({ hooks: { sessionStart: [{ command: "OPENVIKING_INTEGRATION_ID='cursor' '/usr/bin/node' '/h/.openviking/agent-integrations/cursor/scripts/hook.mjs' sessionStart cursor # openviking-memory" }] } });
  const cursorWin = JSON.stringify({ hooks: { sessionStart: [{ command: "& 'node' \"$env:USERPROFILE/.openviking/agent-integrations/cursor/scripts/hook.mjs\" sessionStart cursor" }] } });
  const copilotWin = JSON.stringify({ hooks: { sessionStart: [{ exec: "C:/Program Files/nodejs/node.exe", args: ["C:/Users/Jane O'Doe/.openviking/agent-integrations/copilot/scripts/hook.mjs", "sessionStart", "copilot"] }] } });
  const backslashed = JSON.stringify({ args: ["C:\\Users\\x\\.openviking\\agent-integrations\\zcode\\scripts\\hook.mjs"] });
  for (const text of [posix, cursorWin, copilotWin, backslashed]) assert.equal(hasInstallerHook(text), true, text);
  assert.equal(hasInstallerHook(JSON.stringify({ hooks: { sessionStart: [{ command: "node my-own-hook.mjs" }] } })), false);
});

test("doctor finds the scripts each hook form names", () => {
  const data = {
    hooks: {
      a: [{ command: "OPENVIKING_INTEGRATION_ID='c' '/usr/bin/node' '/h/.openviking/agent-integrations/cursor/scripts/hook.mjs' x cursor" }],
      b: [{ command: "& 'C:/nodejs/node.exe' \"$env:USERPROFILE/.openviking/agent-integrations/cursor/scripts/hook.mjs\" x cursor" }],
      c: [{ exec: "C:/nodejs/node.exe", args: ["C:/Users/Jane O'Doe/.openviking/agent-integrations/copilot/scripts/hook.mjs", "x", "copilot"] }],
      d: [{ command: "node", args: ["${QODER_PLUGIN_ROOT}/agent-integrations/qoder/scripts/hook.mjs", "x"] }],
      // The cmd.exe form: the quoted node path is not a script.
      e: [{ command: '"C:/Program Files/nodejs/node.exe" "%USERPROFILE%/.openviking/agent-integrations/mcode/scripts/hook.mjs" stop mcode' }],
    },
  };
  assert.deepEqual(hookScriptPaths(data, { home: WIN_HOME }).sort(), [
    `${WIN_HOME}/.openviking/agent-integrations/mcode/scripts/hook.mjs`,
    "/h/.openviking/agent-integrations/cursor/scripts/hook.mjs",
    "C:/Users/Jane O'Doe/.openviking/agent-integrations/copilot/scripts/hook.mjs",
    `${WIN_HOME}/.openviking/agent-integrations/cursor/scripts/hook.mjs`,
  ].sort());
});

test("doctor reads a hook path with an apostrophe the way PowerShell does", () => {
  const home = "C:\\Users\\me";
  const command = (scriptPath) => powershellCommand({
    nodeBin: "C:\\Program Files\\nodejs\\node.exe",
    scriptPath,
    args: ["sessionStart", "cursor"],
    home,
  });
  const paths = (scriptPath) => hookScriptPaths({ hooks: { a: [{ command: command(scriptPath) }] } }, { home: "C:/Users/me" });
  // Outside the profile: a single-quoted literal with the quote doubled.
  assert.deepEqual(paths("D:\\Jane's\\ov\\agent-integrations\\cursor\\scripts\\hook.mjs"),
    ["D:/Jane's/ov/agent-integrations/cursor/scripts/hook.mjs"]);
  assert.deepEqual(paths("D:\\O\u2019Doe\\hook.mjs"), ["D:/O\u2019Doe/hook.mjs"]);
  // Under the profile: `"$env:USERPROFILE/..."`, where an apostrophe is literal.
  assert.deepEqual(paths(`${home}\\Jane's\\ov\\agent-integrations\\cursor\\scripts\\hook.mjs`),
    ["C:/Users/me/Jane's/ov/agent-integrations/cursor/scripts/hook.mjs"]);
});

test("doctor does not ask Windows users to chmod ovcli.conf", () => {
  const dir = mkdtempSync(join(tmpdir(), "ov-doctor-win-"));
  const saved = process.env.OPENVIKING_CLI_CONFIG_FILE;
  try {
    const file = join(dir, "ovcli.conf");
    writeFileAtomicSync(file, JSON.stringify({ url: "http://127.0.0.1:1933", api_key: "k" }), { mode: 0o644 });
    process.env.OPENVIKING_CLI_CONFIG_FILE = file;
    const titles = (platform) => {
      const report = createReport();
      inspectConfigFiles(report, { platform });
      return report.problems().map((problem) => problem.title);
    };
    assert.ok(!titles("win32").some((title) => /not private/u.test(title)));
    if (process.platform !== "win32") assert.ok(titles("linux").some((title) => /not private/u.test(title)));
  } finally {
    if (saved === undefined) delete process.env.OPENVIKING_CLI_CONFIG_FILE;
    else process.env.OPENVIKING_CLI_CONFIG_FILE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor paths and fixes speak Windows on win32", () => {
  assert.equal(homeShort("c:\\users\\jane\\.openviking\\ovcli.conf", { home: "C:\\Users\\Jane", platform: "win32" }), "~\\.openviking\\ovcli.conf");
  assert.equal(homeShort("C:\\Users\\Janet\\x", { home: "C:\\Users\\Jane", platform: "win32" }), "C:\\Users\\Janet\\x");
  assert.equal(homeShort("/home/jane/x", { home: "/home/jane", platform: "linux" }), "~/x");
  assert.equal(isWithin("C:/Users/Jane/.codex/plugins/cache/x", "c:\\users\\jane\\.codex\\plugins\\cache", "win32"), true);
  assert.equal(isWithin("/a/bc", "/a/b", "linux"), false);
  assert.match(installHint("cursor", "win32"), /^& \(\[scriptblock\]::Create\(\(irm https:\/\/openviking\.ai\/install\.ps1\)\)\) --harness cursor$/u);
  assert.equal(installHint("cursor", "linux"), "curl -fsSL https://openviking.ai/install | bash -s -- --harness cursor");
  assert.equal(unsetEnvHint("OPENVIKING_MEMORY_ENABLED", "win32"), "Remove-Item Env:OPENVIKING_MEMORY_ENABLED");
  assert.equal(setEnvHint("OPENVIKING_URL", "http://x'y", "win32"), "$env:OPENVIKING_URL = 'http://x''y'");
  assert.equal(setEnvHint("OPENVIKING_URL", "http://x", "linux"), "export OPENVIKING_URL=http://x");
});

test("doctor runs CLIs through cli-launch and reports the outcome", () => {
  const seen = [];
  const run = (result) => (command, args, options, extra) => {
    seen.push({ command, args, pathValue: extra.resolveOptions.pathValue, platform: extra.resolveOptions.platform });
    return result;
  };
  assert.deepEqual(runCommand("claude", ["--version"], { env: { Path: "C:\\npm" }, platform: "win32", run: run({ status: 0, stdout: " 2.1.0 \n", stderr: "" }) }),
    { ok: true, stdout: "2.1.0", stderr: "" });
  assert.deepEqual(seen[0], { command: "claude", args: ["--version"], pathValue: "C:\\npm", platform: "win32" });
  assert.equal(runCommand("claude", [], { env: {}, platform: "win32", run: run({ error: Object.assign(new Error("x"), { code: "ENOENT" }) }) }).error, "not found");
  assert.equal(runCommand("claude", [], { env: {}, timeoutMs: 5, run: run({ error: Object.assign(new Error("x"), { code: "ETIMEDOUT" }), status: null, signal: "SIGTERM" }) }).error, "timed out after 5ms");
  const failed = runCommand("claude", ["x"], { env: {}, run: run({ status: 2, stdout: "", stderr: "bad flag" }) });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /bad flag/u);
});

test("doctor on this OS still runs a real CLI", () => {
  const result = runCommand(process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.deepEqual(result, { ok: true, stdout: "ok", stderr: "" });
  assert.equal(runCommand("ov-no-such-cli-anywhere", []).error, "not found");
});

test("doctor accepts Antigravity's own plugin hooks, which carry no installer tag", () => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-agy-"));
  try {
    const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
    mkdirSync(pluginDir, { recursive: true });
    // The win32 form: hooks run with the plugin root as cwd
    // (https://antigravity.google/docs/build-plugins.md).
    writeFileSync(join(pluginDir, "hooks.json"), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node ./scripts/hook.mjs session-start antigravity" }] }] },
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_")));
    const run = spawnSync(process.execPath, [join(PLUGIN, "scripts", "ov-memory-doctor.mjs"), "antigravity", "--offline", "--json"], {
      cwd: home, env: { ...env, HOME: home, USERPROFILE: home, PATH: dirname(process.execPath) }, encoding: "utf8",
    });
    const findings = JSON.parse(run.stdout).sections.flatMap((section) => section.findings);
    assert.ok(!findings.some((finding) => /has no OpenViking hooks/u.test(finding.title)), JSON.stringify(findings.filter((f) => f.level === "fail")));
    assert.ok(findings.some((finding) => finding.level === "ok" && /^hooks in /u.test(finding.title)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pi's, OpenCode's and dsh's doctors name the installer for this OS", () => {
  for (const rel of ["../pi-coding-agent-extension/scripts/ov-memory-doctor.mjs", "../opencode-plugin/scripts/ov-memory-doctor.mjs", "../dsh-memory-plugin/scripts/ov-memory-doctor.mjs"]) {
    const text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    assert.doesNotMatch(text, /curl -fsSL/u, rel);
    assert.match(text, /installHint\("(?:pi|opencode|dsh)"\)/u, rel);
  }
  assert.match(installHint("pi", "win32"), /install\.ps1/u);
});
