import assert from "node:assert/strict";
import test from "node:test";

import claude, { posixStatuslineCommand } from "./claude.mjs";
import { WIN_HOME, selection, win32Ctx } from "./support.test.mjs";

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

test("win32: the uninstall line calls a CLI off PATH by path in PowerShell quoting, and joins with ;", async () => {
  const off = claudeWin({ home: WIN_HOME });
  const quoted = "& 'C:\\Users\\Jane O''Doe 张三\\.local\\bin\\claude.exe'";
  assert.equal((await claude.nextSteps(off.ctx, off.sel)).uninstall, `${quoted} plugin uninstall ${ID}; ${quoted} plugin marketplace remove openviking`);

  const npm = win32Ctx({ files: [`${WIN_HOME}\\AppData\\Roaming\\npm\\claude.cmd`] });
  const sel = selection(npm.platform, "claude", { bin: "claude" });
  assert.equal((await claude.nextSteps(npm.ctx, sel)).uninstall, `claude plugin uninstall ${ID}; claude plugin marketplace remove openviking`);
});
