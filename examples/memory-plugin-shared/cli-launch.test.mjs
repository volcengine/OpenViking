import assert from "node:assert/strict";
import test from "node:test";

import { isCliAvailable, launchArgv, npmShimEntry, quoteCmdArg, resolveCliLaunch, runCliSync, spawnCli } from "../agent-hook-plugin/lib/cli-launch.mjs";

const NPM = "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm";
const SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;

function win(files, texts = {}, extra = {}) {
  const set = new Set(files.map((f) => f.toLowerCase()));
  return {
    platform: "win32",
    pathValue: `"${NPM}";C:\\Windows`,
    pathExt: ".COM;.EXE;.BAT;.CMD",
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    comSpec: "C:\\Windows\\system32\\cmd.exe",
    pathExists: (f) => set.has(String(f).toLowerCase()),
    readText: (f) => texts[f] || "",
    ...extra,
  };
}

test("an .exe wins over a shim in the same directory", () => {
  const launch = resolveCliLaunch("claude", win([`${NPM}\\claude.exe`, `${NPM}\\claude.cmd`]));
  assert.equal(launch.kind, "exe");
  assert.equal(launch.command, `${NPM}\\claude.exe`);
});

test("an npm cmd-shim runs its JS entry with the current Node, no shell", () => {
  const entry = `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`;
  assert.equal(npmShimEntry(`${NPM}\\codex.cmd`, { readText: () => SHIM }), entry);
  const launch = resolveCliLaunch("codex", win([`${NPM}\\codex`, `${NPM}\\codex.ps1`, `${NPM}\\codex.cmd`, entry], { [`${NPM}\\codex.cmd`]: SHIM }));
  assert.equal(launch.kind, "node-entry");
  assert.deepEqual(launchArgv(launch, ["plugin", "add", "x"]), {
    command: "C:\\Program Files\\nodejs\\node.exe", args: [entry, "plugin", "add", "x"], windowsVerbatimArguments: false,
  });
});

test("a hand-written .cmd wrapper that starts node runs as itself, keeping the environment it sets", () => {
  const wrapper = `set "CLAUDE_CONFIG_DIR=%USERPROFILE%\\.claude-work"\r\nnode "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`;
  const entry = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
  const launch = resolveCliLaunch("claude-work", win([`${NPM}\\claude-work.cmd`, entry], { [`${NPM}\\claude-work.cmd`]: wrapper }));
  assert.deepEqual([launch.kind, launch.file], ["cmd", `${NPM}\\claude-work.cmd`]);
});

test("another .cmd runs through cmd.exe /d /s /c with quoted arguments; .ps1 never", () => {
  const launch = resolveCliLaunch("dsh", win([`${NPM}\\dsh.cmd`, `${NPM}\\dsh.ps1`]));
  assert.equal(launch.kind, "cmd");
  const argv = launchArgv(launch, ["plugin", "a&b"]);
  assert.equal(argv.command, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(argv.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(argv.windowsVerbatimArguments, true);
  assert.ok(argv.args[3].includes("^^^&"), argv.args[3]);
  assert.equal(resolveCliLaunch("agy", win([`${NPM}\\agy.ps1`])).kind, "missing");
});

test("known install locations are tried after PATH", () => {
  const app = "C:\\Users\\Jane Doe\\AppData\\Local\\OpenAI\\Codex\\bin\\26.3\\codex.exe";
  const launch = resolveCliLaunch("codex", win([app], {}, { extraPaths: [app] }));
  assert.deepEqual([launch.kind, launch.command], ["exe", app]);
});

test("posix starts the name as given", () => {
  assert.deepEqual(resolveCliLaunch("codex", { platform: "linux" }), {
    kind: "posix", command: "codex", argsPrefix: [], file: null, windowsVerbatimArguments: false,
  });
});

test("cmd quoting escapes quotes and metacharacters", () => {
  assert.equal(quoteCmdArg('a "b"', { doubleEscape: false }), '^"a^ \\^"b\\^"^"');
  assert.equal(quoteCmdArg("x"), '^^^"x^^^"');
});

test("a known npm package entry is found without its .cmd shim", () => {
  const entry = `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`;
  const launch = resolveCliLaunch("codex", win([`${NPM}\\codex`, entry]));
  assert.deepEqual([launch.kind, launch.command, launch.argsPrefix], ["node-entry", "C:\\Program Files\\nodejs\\node.exe", [entry]]);
  // A CLI with no known entry and only the extensionless POSIX shim is missing.
  assert.equal(resolveCliLaunch("claude", win([`${NPM}\\claude`])).kind, "missing");
});

test("isCliAvailable on win32 is whatever resolveCliLaunch can start", () => {
  assert.equal(isCliAvailable("claude", win([`${NPM}\\claude.cmd`])), true);
  assert.equal(isCliAvailable("claude", win([`${NPM}\\claude.ps1`])), false);
});

test("spawnCli and runCliSync never use a shell and hide the console", () => {
  const calls = [];
  const resolveOptions = win([`${NPM}\\dsh.cmd`]);
  spawnCli("dsh", ["plugin", "list"], { env: { A: "1" } }, { resolveOptions, spawnImpl: (...args) => { calls.push(args); return {}; } });
  runCliSync("dsh", ["x"], {}, { resolveOptions, spawnSyncImpl: (...args) => { calls.push(args); return { status: 0 }; } });
  for (const [command, , options] of calls) {
    assert.equal(command, "C:\\Windows\\system32\\cmd.exe");
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.windowsVerbatimArguments, true);
  }
  assert.deepEqual(calls[0][2].env, { A: "1" });
  const thrown = spawnCli("dsh", [], {}, { resolveOptions, spawnImpl: () => { throw Object.assign(new Error("x"), { code: "EPERM" }); } });
  assert.equal(thrown.child, null);
  assert.equal(thrown.error.code, "EPERM");
});
