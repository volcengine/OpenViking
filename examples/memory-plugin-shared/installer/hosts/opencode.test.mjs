import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import opencode, {
  BusyDirectoryError,
  createOpencodeHost,
  linkPluginDir,
  opencodeConfigEdit,
  pluginLinkType,
  removeOpencodeMcp,
} from "./opencode.mjs";
import { linuxCtx, selection } from "./support.test.mjs";

function opencodeCtx(t) {
  const run = linuxCtx(t);
  run.ctx.hasCli = () => true;
  run.ctx.runCli = async () => ({ status: 0, stdout: "" });
  run.ctx.state.sourceMode = "archive";
  return run;
}

// Dev mode links the checkout; on Windows that is a junction, and a running OpenCode can hold the old one.
test("win32 dev mode: a junction, and a held plugin directory is reported busy with nothing in it deleted", () => {
  const home = "C:\\Users\\Jane O'Doe 张三";
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: home }, probe: memoryProbe({ caseInsensitive: true, pathFlavour: path.win32 }) });
  assert.equal(pluginLinkType(platform), "junction");
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  ctx.confirm();
  const dest = `${home}\\.config\\opencode\\plugins\\openviking`;
  const calls = [];
  const fsImpl = {
    rmSync: (target) => calls.push(["rm", target]),
    mkdirSync: () => {},
    existsSync: () => true,
    symlinkSync: (...args) => calls.push(["link", ...args]),
    renameSync: (from) => {
      if (from === dest) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
    },
  };
  assert.throws(() => linkPluginDir(ctx, "D:\\src\\opencode", dest, { aside: "C:\\aside", fsImpl }),
    (error) => error instanceof BusyDirectoryError && error.dir === dest);
  assert.deepEqual(calls, [["rm", "C:\\aside"]]);
});

const PROXY = "/home/u/.config/opencode/plugins/openviking/servers/mcp-proxy.mjs";
// The install's insertion may leave one blank line behind.
const noBlankLines = (text) => text.replace(/\n\n/gu, "\n");
const installEdit = opencodeConfigEdit({ configPath: (file) => file }, PROXY);

test("removing the MCP entry gives back the config the install edited, comments and formatting included", () => {
  for (const raw of [
    "{\n}\n",
    '{\n  // note { "mcp": 1 }\n  "theme": "system" // last\n}\n',
    '{\n  "mcp": {\n    // mine, not "openviking"\n    "other": { "type": "local", "command": ["node", "other.js"] }\n  },\n  "theme": "a}b"\n}\n',
    "{\n  'theme': 'dark } // not a comment'\n}\n",
  ]) {
    const installed = installEdit(raw);
    assert.notEqual(installed, raw);
    assert.equal(noBlankLines(removeOpencodeMcp(installed)), raw);
  }
  const entry = `"openviking": { "command": ["node", "${PROXY}"] }`;
  assert.equal(removeOpencodeMcp(`{ "mcp": { ${entry}, "other": {} } }`), '{ "mcp": {  "other": {} } }');
  assert.equal(removeOpencodeMcp(`{ "mcp": {\n  // keep\n  ${entry}\n} }`), '{ "mcp": {\n  // keep\n} }');
});

test("an openviking server that does not run our proxy is the user's", () => {
  const raw = '{ "mcp": { "openviking": { "type": "remote", "url": "https://ov.example.invalid/mcp" } }, "openviking": 1 }\n';
  assert.equal(removeOpencodeMcp(raw), raw);
});

test("uninstall removes the plugin, the wrapper and the entry of either config file, without the opencode CLI", async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-opencode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: process.platform, env: { HOME: home, USERPROFILE: home, PATH: "" } });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  const paths = resolveHarnessPaths(platform, harness("opencode"));
  const sel = { id: "opencode", publicId: "opencode", label: "OpenCode", paths };
  fs.mkdirSync(paths.plugin, { recursive: true });
  const theirs = path.join(path.dirname(paths.plugin), "theirs.js");
  assert.equal(await opencode.installed(ctx, { ...sel, paths: { ...paths, plugin: path.join(home, "none") } }), false);
  fs.writeFileSync(path.join(paths.plugin, "index.mjs"), "");
  fs.writeFileSync(paths.wrapper, "");
  fs.writeFileSync(theirs, "");
  fs.writeFileSync(paths.configJson, installEdit("{\n}\n"));
  fs.writeFileSync(paths.configJsonc, '{\n  // mine\n  "theme": "system"\n}');

  assert.equal(await opencode.installed(ctx, sel), true);
  opencode.planUninstall(ctx, sel);
  assert.deepEqual(ctx.records.plan.map((entry) => entry.paths), [[paths.configJson], [paths.plugin, paths.wrapper]]);
  ctx.confirm();
  assert.deepEqual(await opencode.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(fs.readdirSync(paths.configDir).sort(), ["opencode.json", "opencode.jsonc", "plugins"]);
  assert.deepEqual(fs.readdirSync(path.dirname(theirs)), ["theirs.js"]);
  assert.equal(noBlankLines(fs.readFileSync(paths.configJson, "utf8")), "{\n}\n");
  assert.equal(fs.readFileSync(paths.configJsonc, "utf8"), '{\n  // mine\n  "theme": "system"\n}');
  assert.equal(await opencode.installed(ctx, sel), false);
});

test("plan lists the legacy wrapper only when it exists", () => {
  const home = "C:\\Users\\Jane O'Doe 张三";
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: home }, probe: memoryProbe({ caseInsensitive: true, pathFlavour: path.win32 }) });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } }, state: { sourceMode: "archive" } });
  ctx.hasCli = () => true;
  const sel = selection(platform, "opencode");
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  host.plan(ctx, sel);
  const first = ctx.records.plan.filter((entry) => entry.harness === "opencode").at(-1);
  assert.equal(first.paths.includes(sel.paths.wrapper), false);

  ctx.exists = (file) => file === sel.paths.wrapper;
  host.plan(ctx, sel);
  const second = ctx.records.plan.filter((entry) => entry.harness === "opencode").at(-1);
  assert.equal(second.paths.includes(sel.paths.wrapper), true);
});

test("install keeps only the directory plugin and removes a legacy wrapper", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");

  const host = createOpencodeHost({ syncSharedRuntime: async () => true });
  assert.deepEqual(await host.install(ctx, sel), { status: "done" });
  assert.equal(existsSync(path.join(sel.paths.plugin, "index.mjs")), true);
  assert.equal(existsSync(sel.paths.wrapper), false);
  assert.deepEqual(await host.validate(ctx, sel), { level: "ok", agentFatal: false, problems: [] });
});

test("upgrading a wrapper plus directory install replaces the directory and removes the wrapper", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(sel.paths.plugin, { recursive: true });
  writeFileSync(path.join(sel.paths.plugin, "index.mjs"), "old plugin\n");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  assert.deepEqual(await host.install(ctx, sel), { status: "done" });
  assert.equal(existsSync(sel.paths.wrapper), false);
  assert.notEqual(readFileSync(path.join(sel.paths.plugin, "index.mjs"), "utf8"), "old plugin\n");
});

test("a fresh install does not create the wrapper", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");

  const host = createOpencodeHost({ syncSharedRuntime: async () => true });
  assert.deepEqual(await host.install(ctx, sel), { status: "done" });
  assert.equal(existsSync(path.join(sel.paths.plugin, "index.mjs")), true);
  assert.equal(existsSync(sel.paths.wrapper), false);
});

test("validate flags a wrapper left beside the directory plugin", async (t) => {
  const { ctx, out } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });
  assert.deepEqual(await host.install(ctx, sel), { status: "done" });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");

  const result = await host.validate(ctx, sel);
  assert.equal(result.level, "warn");
  assert.ok(result.problems.some((problem) => problem.includes("both the wrapper and the plugin directory")));
  assert.equal(out.join("").includes("MCP server registered"), false);
});

test("validate reports a stale wrapper without the plugin entry file", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  const result = await host.validate(ctx, sel);
  assert.ok(result.problems.some((problem) => problem.includes("without the plugin entry file")));
});

test("a busy legacy wrapper is reported instead of aborting install", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(sel.paths.plugin, { recursive: true });
  writeFileSync(path.join(sel.paths.plugin, "index.mjs"), "old plugin\n");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");
  ctx.platform = { ...ctx.platform, isTransientFsError: (error) => error?.code === "EBUSY" };
  const rename = ctx.rename.bind(ctx);
  ctx.rename = (from, to) => {
    if (from === sel.paths.wrapper) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(from, to);
  };
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  assert.deepEqual(await host.install(ctx, sel), { status: "failed" });
  assert.ok(ctx.records.notDone.some((message) => message.includes("OpenCode")));
  assert.equal(readFileSync(sel.paths.wrapper, "utf8"), "legacy wrapper\n");
  assert.equal(readFileSync(path.join(sel.paths.plugin, "index.mjs"), "utf8"), "old plugin\n");
});

test("a non-transient wrapper move error is rethrown and leaves the old install intact", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(sel.paths.plugin, { recursive: true });
  writeFileSync(path.join(sel.paths.plugin, "index.mjs"), "old plugin\n");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");
  ctx.platform = { ...ctx.platform, isTransientFsError: () => false };
  const rename = ctx.rename.bind(ctx);
  ctx.rename = (from, to) => {
    if (from === sel.paths.wrapper) throw Object.assign(new Error("access denied"), { code: "EACCES" });
    return rename(from, to);
  };
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  await assert.rejects(() => host.install(ctx, sel), /access denied/);
  assert.equal(readFileSync(sel.paths.wrapper, "utf8"), "legacy wrapper\n");
  assert.equal(readFileSync(path.join(sel.paths.plugin, "index.mjs"), "utf8"), "old plugin\n");
});

test("a directory failure after wrapper staging restores the wrapper and keeps the old directory", async (t) => {
  const { ctx } = opencodeCtx(t);
  const sel = selection(ctx.platform, "opencode");
  mkdirSync(sel.paths.plugin, { recursive: true });
  writeFileSync(path.join(sel.paths.plugin, "index.mjs"), "old plugin\n");
  mkdirSync(path.dirname(sel.paths.wrapper), { recursive: true });
  writeFileSync(sel.paths.wrapper, "legacy wrapper\n");
  ctx.swapDir = (_staged, dest) => {
    throw new BusyDirectoryError(dest, new Error("busy"));
  };
  const host = createOpencodeHost({ syncSharedRuntime: async () => true });

  assert.deepEqual(await host.install(ctx, sel), { status: "failed" });
  assert.equal(readFileSync(sel.paths.wrapper, "utf8"), "legacy wrapper\n");
  assert.equal(readFileSync(path.join(sel.paths.plugin, "index.mjs"), "utf8"), "old plugin\n");
});
