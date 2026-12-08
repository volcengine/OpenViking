import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { UNSET, harness } from "./catalog.mjs";
import { createContext } from "./context.mjs";
import { HOST_MODULES } from "./hosts/index.mjs";
import { detectLangDefault } from "./i18n.mjs";
import { main } from "./install.mjs";
import { confirmPlan, planLines, printPlan, warnDefaultConnection } from "./plan.mjs";
import { createPlatform } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";
import { installCommand } from "./self-copy.mjs";
import { printManualUninstalls, printSummary } from "./summary.mjs";

function windowsCtx(lang = "en", env = {}) {
  let text = "";
  const stream = { write: (s) => { text += s; return true; } };
  const io = { stdout: stream, stderr: stream, color: false };
  const platform = createPlatform({
    os: "win32",
    env: { USERPROFILE: "C:\\Users\\Jane O'Doe 张三", PATH: "C:\\bin", ...env },
    execPath: "C:\\Users\\Jane O'Doe 张三\\AppData\\Local\\OpenViking\\node\\node.exe",
    probe: memoryProbe({ caseInsensitive: true, pathFlavour: path.win32 }),
  });
  const ctx = createContext({ platform, lang, options: { url: "", apiKey: UNSET }, io });
  ctx.bundle = { mode: "archive", plannedRoot: path.win32.join(platform.ovHome, "memory-plugin-marketplace") };
  ctx.state.connection = { url: "https://api.vikingdb.cn-beijing.volces.com/openviking", key: "abcdefghijklmnop", account: "", user: "", curUrl: "", curKey: "", curAccount: "", curUser: "" };
  const run = {
    io,
    UNSET,
    selection: { selected: ["cursor", "cli"], publicSelected: null, claudeBins: [], codexBins: [], traecodeCliBin: "", dshProfile: "", claudeBinsArg: "", codexBinsArg: "" },
    stepHeading: (title) => ctx.heading(`[2/5] ${title}`),
  };
  return { ctx, run, text: () => text, platform };
}

test("Windows: the plan says Windows (Beta) once and shortens paths with ~\\", () => {
  const { ctx, run, text, platform } = windowsCtx();
  const groups = new Map([["cursor", [{ label: "Cursor", paths: [path.win32.join(platform.home, ".cursor", "hooks.json")] }]], ["cli", [{ label: "npm install -g @openviking/cli@latest" }]]]);
  printPlan(ctx, run, groups);
  assert.equal(text().match(/Windows \(Beta\)/gu)?.length, 1);
  assert.match(text(), /\[2\/5\] Review · Windows \(Beta\)/u);
  assert.deepEqual(planLines(ctx, run, groups), [
    "~\\.openviking\\ovcli.conf",
    "~\\.openviking\\memory-plugin-marketplace (plugin bundle download)",
    "Cursor: ~\\.cursor\\hooks.json",
    "Shared hook runtime: ~\\.openviking\\agent-integrations\\memory-plugin-shared",
    "npm install -g @openviking/cli@latest",
  ]);
});

test("Windows: the default-connection notice shows the PowerShell re-run command", () => {
  const { ctx, run, text } = windowsCtx();
  ctx.state.connection = { url: "http://127.0.0.1:1933", key: "", account: "", user: "", curUrl: "", curKey: "", curAccount: "", curUser: "" };
  ctx.state.installCommand = installCommand(ctx.platform, "https://openviking.ai");
  warnDefaultConnection(ctx, run);
  assert.match(text(), /& \(\[scriptblock\]::Create\(\(irm https:\/\/docs\.openviking\.ai\/dl\/memory-plugin-shared\/install\.ps1\)\)\) --yes --harness cursor,cli --url <server-url> --api-key <api-key>/u);
});

test("Windows: the summary says Windows (Beta); a Node.js the launcher just installed asks for new terminals before Not done", () => {
  const installed = windowsCtx("en", { OPENVIKING_NODE_SOURCE: "zip" });
  installed.ctx.notDone("x");
  printSummary(installed.ctx, installed.run);
  const text = installed.text();
  assert.match(text, /\nDone · Windows \(Beta\)\n/u);
  const notice = text.indexOf("Node.js was just installed: close and reopen your terminals");
  assert.ok(notice >= 0 && notice < text.indexOf("Not done:"));
  const present = windowsCtx("en");
  printSummary(present.ctx, present.run);
  assert.doesNotMatch(present.text(), /Node\.js was just installed/u);
});

test("cancel at the review: after the launcher installed Node.js it says that stays", async () => {
  const cancel = (ctx) => { ctx.ui = { ...ctx.ui, menu: async () => 1 }; return confirmPlan(ctx); };
  const installed = windowsCtx("en", { OPENVIKING_NODE_SOURCE: "zip" });
  await assert.rejects(cancel(installed.ctx), (error) => error.exitCode === 0);
  assert.match(installed.text(), /Cancelled; nothing else was changed \(Node\.js was installed in C:\\Users\\Jane O'Doe 张三\\AppData\\Local\\OpenViking\\node\)\./u);
});

test("language on Windows: the launcher's hint, then the UI locale; OPENVIKING_LANG still wins", () => {
  const win = (env = {}) => createPlatform({ os: "win32", env: { USERPROFILE: "C:\\U", ...env } });
  assert.equal(detectLangDefault(win(), { intlLocale: () => "zh-Hans-CN" }), "zh");
  assert.equal(detectLangDefault(win(), { intlLocale: () => "en-US" }), "en");
  assert.equal(detectLangDefault(win({ OPENVIKING_LANG_DETECTED: "en" }), { intlLocale: () => "zh-CN" }), "en");
  assert.equal(detectLangDefault(win({ OPENVIKING_LANG_DETECTED: "zh", LANG: "en_US.UTF-8" }), { intlLocale: () => "en-US" }), "zh");
  assert.equal(detectLangDefault(win({ OPENVIKING_LANG_DETECTED: "zh", OPENVIKING_LANG: "en" })), "en");
  const linux = createPlatform({ os: "linux", env: { HOME: "/h", OPENVIKING_LANG_DETECTED: "zh", LANG: "en_US.UTF-8" } });
  assert.equal(detectLangDefault(linux), "en", "only the Windows launcher sets it");
});

// --uninstall left Claude Code and the CLI in place and said nothing about them.
test("--uninstall --yes: hosts it does not remove get one sentence and the summary's Uninstall line, and the run exits 0", async () => {
  let text = "";
  const io = { stdout: { write: (s) => { text += s; return true; } }, stderr: { write: (s) => { text += s; return true; } }, color: false };
  const claude = { nextSteps: async (ctx, sel) => ({ title: sel.label, uninstall: "claude plugin uninstall openviking-memory@openviking" }) };
  const status = await main({
    argv: ["--uninstall", "--yes", "--lang", "en", "--harness", "claude,cli"],
    platform: createPlatform({ os: "linux", env: { HOME: "/nonexistent-ov-home", PATH: "", OPENVIKING_INSTALLER_REEXEC: "0" } }),
    io,
    engine: { root: "/nowhere", kind: "zip", checkoutDir: null },
    detect: () => ({ detected: false }),
    hosts: { claude, cli: HOST_MODULES.cli },
  });
  assert.equal(status, 0, text);
  assert.match(text, /!! {2}The installer does not remove these; uninstall them yourself with:\n {6}Claude Code: claude plugin uninstall openviking-memory@openviking\n {6}CLI \(ov\): npm uninstall -g @openviking\/cli\n/u);
});

// It said "Claude Code was not found on this computer." for a Claude Code too old to have `plugin`.
test("--uninstall: a Claude Code without the plugin command is said to have nothing to remove; a missing one, not found", async () => {
  for (const [found, expected] of [
    [true, "Claude Code: claude has no 'plugin' command (Claude Code before 2.0), so this installer never installed the plugin into it; nothing to remove."],
    [false, "Claude Code: Claude Code was not found on this computer."],
  ]) {
    let text = "";
    const io = { stdout: { write: (s) => { text += s; return true; } }, stderr: { write: () => true }, color: false };
    const ctx = createContext({ platform: createPlatform({ os: "linux", env: { HOME: "/h", PATH: "" } }), io });
    ctx.hasCli = (name) => found && name === "claude";
    const sel = { id: "claude", publicId: "claude", spec: harness("claude"), bin: "claude", label: "Claude Code" };
    await printManualUninstalls(ctx, [sel], () => ({ nextSteps: async () => null }));
    assert.ok(text.includes(`\n      ${expected}\n`), text);
  }
});

// --harness trae-cli: the codex module removes the legacy hooks; the Codex-format plugin is the user's to remove.
test("--uninstall --harness trae-cli removes the legacy hooks and prints the TraeCode CLI plugin's uninstall line", async () => {
  let text = "";
  const io = { stdout: { write: (s) => { text += s; return true; } }, stderr: { write: (s) => { text += s; return true; } }, color: false };
  const uninstalled = [];
  const codex = {
    uninstall: async (ctx, sel) => { uninstalled.push(sel.publicId); return { status: "done" }; },
    nextSteps: async (ctx, sel) => ({ title: "TraeCode CLI 2.0", uninstall: `${sel.bin} plugin uninstall openviking-memory@openviking` }),
  };
  const status = await main({
    argv: ["--uninstall", "--yes", "--lang", "en", "--harness", "trae-cli"],
    platform: createPlatform({ os: "linux", env: { HOME: "/nonexistent-ov-home", PATH: "", OPENVIKING_INSTALLER_REEXEC: "0" } }),
    io,
    engine: { root: "/nowhere", kind: "zip", checkoutDir: null },
    detect: () => ({ detected: false }),
    hosts: { codex },
  });
  assert.equal(status, 0, text);
  assert.deepEqual(uninstalled, ["trae-cli"]);
  assert.match(text, /uninstall them yourself with:\n {6}TraeCode CLI 2\.0: trae-cli plugin uninstall openviking-memory@openviking\n/u);
});
