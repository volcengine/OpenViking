/**
 * The win32 registrations the installer writes: PowerShell quoting, the
 * Windows-only hook forms, and re-install/uninstall over files holding earlier
 * or foreign entries. registrations-replay.test.mjs runs the rendered hooks.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  mergeZcodeConfig,
  ownsHook,
  readJson,
  removeHostJsonConfigs,
  writeHostJsonConfigs,
} from "../lib/install/host-json-config.mjs";
import {
  mergeJsonHooks,
  mergeJsonMcp,
  powershellArg,
  powershellCommand,
  renderClaudeStatusline,
  renderHost,
  renderMarketplaceHooks,
  UnsafePathError,
} from "../lib/install/registrations.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, "..", "..", "agent-hook-plugin");
// A home with a space, an apostrophe and CJK, the cases that break quoting.
const WIN_HOME = "C:\\Users\\Jane O'Doe 张三";
const WIN = { home: WIN_HOME, nodeBin: "C:\\Program Files\\nodejs\\node.exe", os: "win32", version: "v", templateRoot: PLUGIN };

test("PowerShell literal: profile paths go through $env:USERPROFILE, others are single-quoted with quotes doubled", () => {
  const script = (dir) => `${dir}\\agent-integrations\\cursor\\scripts\\hook.mjs`;
  const command = powershellCommand({ nodeBin: WIN.nodeBin, scriptPath: script(`${WIN_HOME}\\.openviking`), args: ["stop", "cursor"], home: WIN_HOME });
  assert.equal(command,
    "& 'C:/Program Files/nodejs/node.exe' \"$env:USERPROFILE/.openviking/agent-integrations/cursor/scripts/hook.mjs\" stop cursor");
  assert.ok(!/[^\x20-\x7e]/u.test(command), "the user name never reaches the literal");
  // A node under the profile is named through $env:USERPROFILE too.
  assert.match(powershellCommand({ nodeBin: `${WIN_HOME}\\AppData\\Local\\OpenViking\\node\\node.exe`,
    scriptPath: script(`${WIN_HOME}\\.openviking`), args: [], home: WIN_HOME }), /^& "\$env:USERPROFILE\/AppData\/Local\/OpenViking\/node\/node\.exe" /u);
  // Outside the profile: single quotes, with ' and the typographic quotes doubled.
  assert.equal(powershellCommand({ nodeBin: "D:\\Tools\\node.exe", scriptPath: script("D:\\O'Hara’s ov"), args: ["stop", "cursor"], home: WIN_HOME }),
    "& 'D:/Tools/node.exe' 'D:/O''Hara’’s ov/agent-integrations/cursor/scripts/hook.mjs' stop cursor");
  assert.equal(powershellArg("a‘b’c'd"), "'a‘‘b’’c''d'");
  // A profile path that double quotes would expand falls back to single quotes.
  assert.equal(powershellCommand({ nodeBin: "C:\\nodejs\\node.exe", scriptPath: script(`${WIN_HOME}\\$ov`), args: ["stop", "cursor"], home: WIN_HOME }),
    "& 'C:/nodejs/node.exe' 'C:/Users/Jane O''Doe 张三/$ov/agent-integrations/cursor/scripts/hook.mjs' stop cursor");
});

test("CodeBuddy and the Claude status line refuse a path a double-quoted command would expand", () => {
  for (const bad of ["C:\\Users\\a$b", "C:\\Users\\a`b", "C:\\Users\\a“b"]) {
    assert.throws(() => renderMarketplaceHooks({
      host: "codebuddy", os: "win32", pluginDir: `${bad}\\.openviking\\x`,
      template: JSON.parse(fs.readFileSync(path.join(PLUGIN, "hosts", "codebuddy", "hooks.json"), "utf8")),
    }), (error) => error instanceof UnsafePathError && error.code === "OV_UNSAFE_PATH");
    assert.throws(() => renderClaudeStatusline({ os: "win32", ovHome: `${bad}\\.openviking` }), UnsafePathError);
  }
  // POSIX keeps the static template, whatever the home.
  assert.doesNotThrow(() => renderHost({ templateRoot: PLUGIN, host: "codebuddy", os: "linux", home: "/home/a$b", nodeBin: "/n", version: "v" }));
});

test("Cursor's 5-second budgets become 15 on win32 only", () => {
  const hooks = (target) => renderHost({ ...WIN, host: "cursor", os: target }).files.hooks.hooks;
  assert.equal(hooks("linux").beforeReadFile[0].timeout, 5);
  assert.equal(hooks("win32").beforeReadFile[0].timeout, 15);
  assert.equal(hooks("win32").preToolUse[0].timeout, 15);
  assert.equal(hooks("win32").sessionStart[0].timeout, 30);
});

test("Qoder below the exec floor keeps the shell form; the guard still names PowerShell", () => {
  const { files, registrations } = renderHost({ ...WIN, host: "qoder", qoderExec: false });
  const guard = files.pluginHooks.hooks.PreToolUse[0];
  assert.equal(guard.matcher, "Read|Write|Edit|Glob|Grep|Bash|PowerShell");
  assert.match(guard.hooks[0].command, /^node "\$\{QODER_PLUGIN_ROOT\}/u);
  assert.ok(registrations.filter((reg) => reg.role === "hook").every((reg) => reg.form === "sh"));
});

test("ownsHook recognises the win32 forms wherever OPENVIKING_HOME is, and nothing foreign", () => {
  // An OPENVIKING_HOME with no "openviking" in it, outside the profile.
  const outside = renderHost({ ...WIN, host: "cursor", root: "D:\\ctx\\agent-integrations\\cursor" });
  assert.ok(Object.values(outside.files.hooks.hooks).flat().every(ownsHook));
  // Backslash paths, as a hand edit or an older Windows attempt might write them.
  assert.ok(ownsHook({ command: "& 'C:\\node.exe' 'D:\\ctx\\agent-integrations\\cursor\\scripts\\hook.mjs' stop cursor" }));
  assert.ok(!ownsHook({ command: "& 'C:/x/node.exe' 'C:/Users/u/lint/scripts/hook.mjs' stop" }));
  assert.ok(!ownsHook({ type: "process", command: "C:/bin/fmt.exe", args: ["--check"] }));
});

test("MiniMax Code on win32: a cmd.exe line of double-quoted paths, refused when cmd would expand one, ours", () => {
  const mcode = (options) => renderHost({ ...WIN, host: "mcode", ...options });
  const { files, registrations } = mcode({});
  assert.deepEqual(files.hooks.hooks.SessionStart[0].hooks[0], { type: "command", timeout: 10, command:
    '"C:/Program Files/nodejs/node.exe" "%USERPROFILE%/.openviking/agent-integrations/mcode/scripts/hook.mjs" session-start mcode' });
  assert.equal(files.hooks.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.ok(registrations.filter((reg) => reg.role === "hook").every((reg) => reg.form === "cmd"));
  // Outside the profile the path is written as it is; & and spaces are literal inside the quotes.
  assert.equal(mcode({ root: "D:\\ctx & co\\agent-integrations\\mcode" }).files.hooks.hooks.Stop[0].hooks[0].command,
    '"C:/Program Files/nodejs/node.exe" "D:/ctx & co/agent-integrations/mcode/scripts/hook.mjs" stop mcode');
  // A % in the profile name stays behind %USERPROFILE%; one in the written path is refused.
  assert.doesNotThrow(() => mcode({ home: "C:\\Users\\50%", ovHome: "C:\\Users\\50%\\.openviking" }));
  for (const root of ["D:\\50%off\\agent-integrations\\mcode", `${WIN_HOME}\\a!b\\agent-integrations\\mcode`]) {
    assert.throws(() => mcode({ root }), UnsafePathError);
  }
  const handlers = Object.values(files.hooks.hooks).flat();
  assert.ok(handlers.every(ownsHook));
  assert.ok(handlers.every((group) => group.hooks.every((h) => !("args" in h || "shell" in h || "env" in h))));
  const stale = JSON.parse(JSON.stringify(files.hooks.hooks.Stop[0]).replace("stop", "subagent-stop"));
  assert.equal(mergeJsonHooks({ hooks: { SubagentStop: [stale] } }, files.hooks.hooks, { kind: "mcode" }).hooks.SubagentStop, undefined);
});

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-hjc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("win32 over a BOM file with a foreign hook and our POSIX entry: one PowerShell entry, re-install and uninstall keep the foreign one", (t) => {
  const dir = tempHome(t);
  const hooksPath = path.join(dir, "hooks.json");
  const mcpPath = path.join(dir, "mcp.json");
  // Every real root is <ovHome>/agent-integrations/<client>; ownership keys on that path.
  const root = path.join(dir, "ctx", "agent-integrations", "cursor");
  fs.mkdirSync(root, { recursive: true });
  const common = { kind: "cursor", hooksPath, mcpPath, root, clientId: "cursor", sourceMode: "archive", templateRoot: PLUGIN };
  // An earlier install from Git Bash wrote the POSIX form.
  writeHostJsonConfigs({ ...common, nodeBin: "/usr/bin/node" });
  const foreign = { command: "echo mine", timeout: 1 };
  const posix = readJson(hooksPath);
  posix.hooks.sessionStart = [foreign, ...posix.hooks.sessionStart];
  // Windows PowerShell 5.1 editors save JSON with a BOM.
  fs.writeFileSync(hooksPath, `\uFEFF${JSON.stringify(posix)}`);

  const win32 = { ...common, os: "win32", home: "C:\\Users\\u", nodeBin: "C:\\nodejs\\node.exe" };
  writeHostJsonConfigs(win32);
  writeHostJsonConfigs(win32);
  const hooks = readJson(hooksPath).hooks;
  assert.deepEqual(hooks.sessionStart[0], foreign);
  for (const [event, entries] of Object.entries(hooks)) {
    const ours = entries.filter((entry) => entry.command !== foreign.command);
    assert.equal(ours.length, 1, `${event}: ${JSON.stringify(entries)}`);
    assert.match(ours[0].command, /^& 'C:\/nodejs\/node\.exe' '.*\/scripts\/(hook|uri-guard)\.mjs' /u);
  }
  assert.equal(readJson(mcpPath).mcpServers.openviking.command, "C:/nodejs/node.exe");

  removeHostJsonConfigs({ hooksPath, mcpPath, os: "win32" });
  assert.deepEqual(readJson(hooksPath).hooks, { sessionStart: [foreign] });
  assert.equal(readJson(mcpPath).mcpServers.openviking, undefined);
});

test("migrate the legacy IPv6 loopback MCP endpoint but keep unrelated aliases", () => {
  const server = { command: "node", args: ["mcp.mjs"] };
  const merge = (url) => mergeJsonMcp({ mcpServers: { "ov-mcp-server": { url } } }, server).mcpServers;
  assert.deepEqual(merge("http://[::1]:1933/mcp"), { openviking: server });
  for (const url of ["http://[2001:db8::1]:1933/mcp", "http://[::1]:1934/mcp", "http://[::1]:1933/other"]) {
    assert.deepEqual(merge(url), { "ov-mcp-server": { url }, openviking: server });
  }
});

test("an mcp.json that does not parse stops the write before hooks.json changes", (t) => {
  const dir = tempHome(t);
  const hooksPath = path.join(dir, "hooks.json");
  const mcpPath = path.join(dir, "mcp.json");
  const root = path.join(dir, "ctx", "agent-integrations", "cursor");
  fs.mkdirSync(root, { recursive: true });
  const hooksBefore = `${JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "echo mine" }] } })}\n`;
  const mcpBefore = "{\n  // a comment\n  \"mcpServers\": {}\n}\n";
  fs.writeFileSync(hooksPath, hooksBefore);
  fs.writeFileSync(mcpPath, mcpBefore);
  assert.throws(() => writeHostJsonConfigs({ kind: "cursor", hooksPath, mcpPath, root, clientId: "cursor", sourceMode: "archive",
    templateRoot: PLUGIN, nodeBin: "/usr/bin/node" }), /Cannot safely update/u);
  assert.equal(fs.readFileSync(hooksPath, "utf8"), hooksBefore);
  assert.equal(fs.readFileSync(mcpPath, "utf8"), mcpBefore);
});

test("ZCode: win32 process-form groups fold into config.json and replace our earlier command-form groups", (t) => {
  const dir = tempHome(t);
  const configPath = path.join(dir, "config.json");
  const hooksPath = path.join(dir, "hooks.json");
  const mcpPath = path.join(dir, "mcp.json");
  const root = path.join(dir, "zcode");
  fs.mkdirSync(root);
  fs.writeFileSync(configPath, JSON.stringify({ theme: "dark", hooks: { events: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } } }));
  const args = { kind: "zcode", hooksPath, mcpPath, root, clientId: "zcode", sourceMode: "archive", templateRoot: PLUGIN };
  writeHostJsonConfigs({ ...args, nodeBin: "/usr/bin/node" });
  mergeZcodeConfig({ configPath, hooksPath, mcpPath });
  writeHostJsonConfigs({ ...args, nodeBin: "C:\\n\\node.exe", os: "win32", home: "C:\\Users\\u" });
  mergeZcodeConfig({ configPath, hooksPath, mcpPath, os: "win32" });
  const config = readJson(configPath);
  assert.equal(config.theme, "dark");
  assert.equal(config.hooks.events.Stop.length, 2);
  assert.equal(config.hooks.events.Stop[0].hooks[0].command, "say done");
  assert.equal(config.hooks.events.Stop[1].hooks[0].type, "process");
  assert.equal(config.hooks.events.Stop[1].hooks[0].timeoutMs, 30000);
  assert.equal(config.hooks.events.SessionStart.length, 1);
  assert.equal(config.mcp.servers.openviking.command, "C:/n/node.exe");
});
