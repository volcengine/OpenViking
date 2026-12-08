import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import dsh, { desktopMainRunning, npmDshPath } from "./dsh.mjs";
import { WIN_HOME, selection, win32Ctx } from "./support.test.mjs";

const PKG = "@openviking/dsh-memory-plugin";
const DESKTOP_CMD = `${WIN_HOME}\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd`;
const NPM_CMD = `${WIN_HOME}\\AppData\\Roaming\\npm\\dsh.cmd`;
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

test("win32: Desktop's dsh.cmd is not the npm CLI; the first dsh on PATH decides", () => {
  const platformWith = (pathDirs) => createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, LOCALAPPDATA: `${WIN_HOME}\\AppData\\Local`, PATH: pathDirs.join(";") },
    probe: memoryProbe({ files: [NPM_CMD, DESKTOP_CMD], caseInsensitive: true, pathFlavour: path.win32 }),
  });
  assert.equal(npmDshPath(platformWith([path.win32.dirname(NPM_CMD), path.win32.dirname(DESKTOP_CMD)])), NPM_CMD);
  const desktopFirst = platformWith([path.win32.dirname(DESKTOP_CMD), path.win32.dirname(NPM_CMD)]);
  assert.equal(npmDshPath(desktopFirst), null);
  assert.equal(dsh.detect(desktopFirst, selection(desktopFirst, "dsh").spec).detected, false);
  assert.equal(dsh.detect(desktopFirst, selection(desktopFirst, "dsh-desktop").spec).detected, true);
});

test("Win32_Process lines: only the main Desktop process counts as running", () => {
  const exe = '"C:\\Users\\J\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"';
  const row = (pid, parent, command) => `${pid}\t${parent}\t${command}\r\n`;
  assert.equal(desktopMainRunning(row(10, 1, exe) + row(11, 10, `${exe} --type=renderer --lang=en`)), true);
  assert.equal(desktopMainRunning(row(11, 10, `${exe} --type=renderer`) + row(12, 10, `${exe} --type=gpu-process`)), false);
  // A dsh terminal session (Desktop's dsh.cmd runs the exe as Node) and the stdio MCP proxy it started: no window.
  const cli = `${exe} --expose-internals "C:\\x\\app.asar\\dsh\\cli.js"`;
  const proxy = `${exe.slice(1, -1)} C:\\Users\\J\\.dsh\\profiles\\web\\node_modules\\${PKG.replace("/", "\\")}\\servers\\mcp-proxy.mjs`;
  assert.equal(desktopMainRunning(row(30, 5, cli) + row(31, 30, proxy)), false);
  assert.equal(desktopMainRunning(row(40, 1, "")), false, "another user's process: no command line");
});

test("win32 Desktop: running is warned without a tty; the plugin is added through its dsh.cmd by cmd.exe", async () => {
  const main = '10\t1\t"C:\\Users\\J\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"\r\n';
  const { ctx, calls, out } = win32Ctx({
    files: [DESKTOP_CMD, `${WIN_HOME}\\.dsh\\profiles\\desktop\\package.json`, POWERSHELL],
    env: { PATH: path.win32.dirname(POWERSHELL) },
    confirmed: true,
    respond: ({ command }) => (command === POWERSHELL ? { stdout: main } : {}),
  });
  const sel = selection(ctx.platform, "dsh-desktop");
  await dsh.prepare(ctx, sel);
  assert.deepEqual(await dsh.install(ctx, sel), { status: "done" });
  assert.notEqual(out.join(""), "");
  const query = calls.find((call) => call.command === POWERSHELL).args.at(-1);
  assert.ok(query.startsWith("Get-CimInstance Win32_Process"));
  assert.ok(!query.includes("\""), "no double quotes for Node's argument quoting to change");
  const add = ctx.records.calls.find((call) => call.argv.includes("add"));
  assert.deepEqual(add.argv, [DESKTOP_CMD, "plugin", "--profile", "desktop", "add", `${PKG}@latest`]);
  assert.equal(add.launch, "cmd", "a non-npm .cmd runs through cmd.exe /d /s /c");
  assert.equal(dsh.nextSteps(ctx, sel).verify, `& 'C:\\Users\\Jane O''Doe 张三\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd' plugin --profile desktop ls`);
  assert.ok(!calls.some((call) => call.args.join(" ").includes("InstallLocation")), "the default location found it: no registry read");
});

test("win32 Desktop installed elsewhere: found from HKCU InstallLocation (UTF-8, BOM and CRLF dropped)", async () => {
  const home = "C:\\Users\\张三";
  const installDir = "D:\\应用\\DeepSeek Harness";
  const cli = `${installDir}\\resources\\runtime\\cli\\bin\\dsh.cmd`;
  const { ctx, calls } = win32Ctx({
    home,
    files: [cli, POWERSHELL],
    env: { PATH: path.win32.dirname(POWERSHELL) },
    respond: ({ args }) => (args.at(-1).includes("InstallLocation") ? { stdout: `\uFEFFC:\\Program Files\\Other\r\n"${installDir}"\r\n\r\n` } : {}),
  });
  await dsh.prepare(ctx, selection(ctx.platform, "dsh-desktop"));
  const query = calls.find((call) => call.args.at(-1).includes("InstallLocation")).args.at(-1);
  assert.ok(query.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"));
  assert.ok(query.startsWith("[Console]::OutputEncoding = [Text.Encoding]::UTF8;"), "CJK paths arrive as UTF-8");
  assert.ok(!query.includes("\""));
  assert.equal(ctx.state.dshDesktopCli, cli);
});

// `dsh plugin add` forwards to pnpm; without it the run said only "dsh plugin add failed".
test("win32 npm dsh: a failed plugin add names pnpm when it is missing, else passes on the CLI's first error line", async () => {
  const PNPM = `${WIN_HOME}\\AppData\\Roaming\\npm\\pnpm.cmd`;
  const failing = (files) => win32Ctx({
    files, confirmed: true,
    respond: ({ args }) => (args.join(" ").includes("add") ? { status: 1, stderr: "\n ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/x: Not Found - 404\nmore\n" } : {}),
  });
  const missing = failing([NPM_CMD]);
  assert.deepEqual(await dsh.install(missing.ctx, selection(missing.ctx.platform, "dsh")), { status: "done" });
  assert.deepEqual(missing.ctx.records.notDone, [
    `dsh plugin add failed: dsh installs plugins with pnpm, which is not on PATH. Install it (npm install -g pnpm), then run: dsh.cmd plugin --profile web add ${PKG}@latest`,
  ]);
  const present = failing([NPM_CMD, PNPM]);
  await dsh.install(present.ctx, selection(present.ctx.platform, "dsh"));
  assert.deepEqual(present.ctx.records.notDone, [
    `dsh plugin add failed (ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/x: Not Found - 404); run it manually: dsh.cmd plugin --profile web add ${PKG}@latest`,
  ]);
});
