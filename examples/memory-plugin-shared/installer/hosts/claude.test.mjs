import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import claude, { posixStatuslineCommand, uninstallResult } from "./claude.mjs";
import { WIN_HOME, linuxCtx, selection, win32Ctx } from "./support.test.mjs";

const ID = "openviking-memory@openviking";
const CJK = "C:\\Users\\张三";

/** A win32 context with the native claude.exe and `settings` as ~\.claude\settings.json. */
function claudeWin({ home = CJK, settings, env = {}, options = {} } = {}) {
  const exe = `${home}\\.local\\bin\\claude.exe`;
  const file = `${home}\\.claude\\settings.json`;
  const { ctx, out } = win32Ctx({
    home, files: [exe], env, options,
    respond: ({ args }) => (args[0] === "--version" ? { stdout: "2.1.336 (Claude Code)\n" } : args.includes("--json") ? { stdout: "[]\n" } : {}),
    extra: { readText: (f) => (f === file && settings ? JSON.stringify(settings) : null) },
  });
  return { ctx, out, sel: selection(ctx.platform, "claude", { bin: "claude" }) };
}

// Without a tty a status line is written only when it is ours already.
test("win32: no tty, the status line is refreshed or repointed when ours and left alone when foreign", async () => {
  const launcherCommand = `node "${CJK.replaceAll("\\", "/")}/.openviking/agent-integrations/claude-code/statusline-launch.mjs"`;
  const cases = [
    [launcherCommand, { write: false, refreshLauncher: true }],
    ['node "D:/old/agent-integrations/claude-code/statusline-launch.mjs"', { write: true }],
    [posixStatuslineCommand(ID), { write: true }],
    ["npx ccstatusline", { write: false }],
  ];
  for (const [command, want] of cases) {
    const { ctx, sel } = claudeWin({ settings: { statusLine: { command } } });
    await claude.prepare(ctx, sel);
    for (const [key, value] of Object.entries(want)) assert.equal(ctx.state.claudeStatusline[key], value, `${command}: ${key}`);
  }
});

test("win32: an OpenViking home the status line cannot quote skips it, said only when it was asked for", async () => {
  const quiet = claudeWin({ env: { OPENVIKING_HOME: "C:\\ov$home" } });
  Object.defineProperty(quiet.ctx, "interactive", { value: true });
  quiet.ctx.ui = { ...quiet.ctx.ui, menu: async () => { throw new Error("not offered"); } };
  await claude.prepare(quiet.ctx, quiet.sel);
  assert.equal(quiet.ctx.state.claudeStatusline.write, false);
  assert.equal(quiet.out.join(""), "");
  assert.deepEqual(claude.registrations(quiet.ctx, quiet.sel), []);

  const asked = claudeWin({ env: { OPENVIKING_HOME: "C:\\ov\u201Chome" }, options: { statusline: "yes" } });
  await claude.prepare(asked.ctx, asked.sel);
  assert.equal(asked.ctx.state.claudeStatusline.write, false);
  assert.notEqual(asked.out.join(""), "");
});

const posixOnly = { skip: process.platform === "win32" && "the POSIX branch over a Windows file system" };

test("win32: the manual uninstall line calls a CLI off PATH by path in PowerShell quoting, and joins with ;", () => {
  const manual = ({ ctx }) => uninstallResult(ctx, selection(ctx.platform, "claude", { bin: "claude" }), true, [["plugin", "uninstall", ID], ["plugin", "list"]]).manual;
  const quoted = "& 'C:\\Users\\Jane O''Doe 张三\\.local\\bin\\claude.exe'";
  assert.equal(manual(claudeWin({ home: WIN_HOME })), `${quoted} plugin uninstall ${ID}; ${quoted} plugin list`);
  assert.equal(manual(win32Ctx({ files: [`${WIN_HOME}\\AppData\\Roaming\\npm\\claude.cmd`] })), `claude plugin uninstall ${ID}; claude plugin list`);
});

// Its config directory is unknown, so only the command itself can say what it has.
test("uninstall: a custom command that cannot be run is a failure, not \"not installed\"", async (t) => {
  const { ctx } = linuxCtx(t);
  const sel = selection(ctx.platform, "claude", { bin: "mycli" });
  assert.equal(await claude.installed(ctx, sel), true);
  assert.deepEqual(await claude.uninstall(ctx, sel), {
    status: "failed", manual: `mycli plugin uninstall ${ID} && mycli plugin marketplace remove openviking`,
  });
});

test("uninstall: what an earlier installer left and a missing claude cannot remove needs another run, not the plugin commands", posixOnly, async (t) => {
  const { ctx, home } = linuxCtx(t);
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { openviking: { args: ["/x/claude-code-memory-plugin/servers/mcp-proxy.mjs"] } } }));
  ctx.hasCli = () => false;
  ctx.runCli = async () => ({ status: null, stdout: "", stderr: "" });
  assert.deepEqual(await claude.uninstall(ctx, selection(ctx.platform, "claude", { bin: "claude" })), { status: "failed" });
});

/** ~/.claude as an install leaves it, with `statusLine`; `works`: the fake claude does what it is told. */
function installedClaude(t, { statusLine, works = true }) {
  const { ctx, home } = linuxCtx(t);
  const at = (...names) => path.join(home, ".claude", ...names);
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const own = { source: { source: "url", url: "https://example.com/marketplace.json" }, autoUpdate: true };
  fs.mkdirSync(at("plugins"), { recursive: true });
  write(at("plugins", "installed_plugins.json"), { version: 2, plugins: { [ID]: [{ scope: "user" }] } });
  write(at("plugins", "known_marketplaces.json"), { openviking: own });
  write(at("settings.json"), { theme: "dark", statusLine: { type: "command", command: statusLine }, extraKnownMarketplaces: { openviking: own, other: own } });
  const calls = [];
  ctx.hasCli = () => true;
  ctx.runCli = async (bin, args, { readOnly } = {}) => {
    if (!readOnly) calls.push(args.join(" "));
    if (works && args[1] === "uninstall") write(at("plugins", "installed_plugins.json"), { version: 2, plugins: {} });
    if (works && args[2] === "remove") write(at("plugins", "known_marketplaces.json"), {});
    return { status: works ? 0 : 1, stdout: "", stderr: "" };
  };
  return { ctx, calls, settings: () => JSON.parse(fs.readFileSync(at("settings.json"), "utf8")), sel: selection(ctx.platform, "claude", { bin: "claude" }) };
}

test("uninstall: the plugin and marketplace through the CLI, then our status line and auto-update entry", posixOnly, async (t) => {
  const { ctx, calls, settings, sel } = installedClaude(t, { statusLine: posixStatuslineCommand(ID) });
  assert.equal(await claude.installed(ctx, sel), true);
  await claude.planUninstall(ctx, sel);
  assert.deepEqual(ctx.records.plan.map(({ paths, commands }) => [paths, commands]), [
    [[sel.paths.settings], []],
    [[], [`claude plugin uninstall ${ID}`, "claude plugin marketplace remove openviking"]],
  ]);
  assert.deepEqual(await claude.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(calls, [`plugin uninstall ${ID}`, "plugin marketplace remove openviking"]);
  assert.deepEqual([settings().theme, settings().statusLine, Object.keys(settings().extraKnownMarketplaces)], ["dark", undefined, ["other"]]);
  assert.equal(await claude.installed(ctx, sel), false);
  assert.deepEqual(await claude.uninstall(ctx, sel), { status: "skipped" });
});

test("uninstall: a foreign status line stays; a claude that leaves the plugin there is a failure with the commands", posixOnly, async (t) => {
  const { ctx, settings, sel } = installedClaude(t, { statusLine: "npx ccstatusline", works: false });
  assert.deepEqual(await claude.uninstall(ctx, sel), {
    status: "failed", manual: `claude plugin uninstall ${ID} && claude plugin marketplace remove openviking`,
  });
  assert.equal(settings().statusLine.command, "npx ccstatusline");
});
