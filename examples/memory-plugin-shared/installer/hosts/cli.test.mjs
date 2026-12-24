import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import { createCliHost } from "./cli.mjs";

const SPEC = harness("cli");
const quiet = { stdout: { write() {} }, stderr: { write() {} } };

// No bar test installs the CLI: a fake npm whose `install -g` drops a fake ov into the prefix it was given.
test("POSIX: npm -g into npm's writable prefix, or into ~/.local passed as --prefix when it is not writable; uninstalled from the same one",
  { skip: process.platform === "win32" && "fake CLIs are #! scripts Windows cannot start" }, async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ov-cli-"));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const home = path.join(parent, "home");
    const bin = path.join(home, "bin");
    const prefix = path.join(parent, "npm-global");
    const log = path.join(parent, "calls.log");
    mkdirSync(bin, { recursive: true });
    mkdirSync(prefix);
    const logLine = 'require("node:fs").appendFileSync(process.env.FAKE_LOG, JSON.stringify([require("node:path").basename(process.argv[1]), ...process.argv.slice(2)]) + "\\n");';
    writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\n${logLine}
const fs = require("node:fs"); const path = require("node:path"); const argv = process.argv.slice(2);
if (argv[0] === "prefix") { console.log(process.env.FAKE_NPM_PREFIX); process.exit(0); }
const at = argv.indexOf("--prefix");
const root = at === -1 ? process.env.FAKE_NPM_PREFIX : argv[at + 1];
const ov = path.join(root, "bin", "ov"); const pkg = path.join(root, "lib", "node_modules", "@openviking", "cli");
if (argv[0] === "uninstall") { fs.rmSync(ov); fs.rmSync(pkg, { recursive: true }); process.exit(0); }
fs.mkdirSync(pkg, { recursive: true });
fs.mkdirSync(path.dirname(ov), { recursive: true });
fs.writeFileSync(ov, "#!" + process.execPath + "\\n" + ${JSON.stringify(logLine)} + "\\n");
fs.chmodSync(ov, 0o755);\n`);
    chmodSync(path.join(bin, "npm"), 0o755);
    const logged = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const run = async (access) => {
      writeFileSync(log, "");
      const platform = createPlatform({ env: { HOME: home, FAKE_LOG: log, FAKE_NPM_PREFIX: prefix, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
      const ctx = createContext({ platform, io: quiet, lang: "zh" });
      const sel = { id: "cli", publicId: "cli", spec: SPEC, bin: null, label: "CLI (ov)", paths: resolveHarnessPaths(platform, SPEC) };
      const host = createCliHost(access ? { access } : {});
      await host.prepare(ctx, sel);
      ctx.confirm();
      assert.deepEqual(await host.install(ctx, sel), { status: "done" });
      return { host, ctx, sel, calls: logged() };
    };
    const removes = async ({ host, ctx, sel }, uninstall) => {
      assert.equal(await host.installed(ctx, sel), true);
      host.planUninstall(ctx, sel);
      assert.deepEqual(ctx.records.plan.at(-1).commands, [uninstall]);
      assert.deepEqual(await host.uninstall(ctx, sel), { status: "done" });
      const call = logged().at(-1);
      assert.deepEqual([await host.installed(ctx, sel), await host.uninstall(ctx, sel)], [false, { status: "skipped" }]);
      return call;
    };

    const writable = await run();
    assert.deepEqual(writable.calls, [
      ["npm", "prefix", "-g"],
      ["npm", "install", "-g", "@openviking/cli@latest", "--ignore-scripts", "--no-audit", "--no-fund"],
      ["ov", "language", "zh-CN"],
      ["ov", "--version"],
    ]);
    assert.deepEqual(await removes(writable, "npm uninstall -g @openviking/cli"), ["npm", "uninstall", "-g", "@openviking/cli"]);

    const local = await run(() => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); });
    assert.deepEqual(local.calls[1].slice(-2), ["--prefix", path.join(home, ".local")]);
    assert.ok(existsSync(path.join(home, ".local", "bin", "ov")));
    assert.deepEqual(await removes(local, "npm uninstall -g --prefix ~/.local @openviking/cli"), ["npm", "uninstall", "-g", "@openviking/cli", "--prefix", path.join(home, ".local")]);
  });

/** A win32 machine with Node.js in Program Files; `npm prefix -g` prints `npmPrefix`, runCli is recorded. */
function winRun({ npmPrefix, dirs = [], realpath, arch = "x64" } = {}) {
  const home = "C:\\Users\\Jane Doe";
  const appData = `${home}\\AppData\\Roaming`;
  const nodeDir = "C:\\Program Files\\nodejs";
  const created = new Set();
  const base = memoryProbe({ files: [`${nodeDir}\\node.exe`, `${nodeDir}\\npm.cmd`], dirs: [home, appData, nodeDir, ...dirs], caseInsensitive: true, pathFlavour: path.win32 });
  // Files npm creates during the run join the probe.
  const has = (p) => created.has(p.toLowerCase());
  const probe = { ...base, exists: (p) => base.exists(p) || has(p), isFile: (p) => base.isFile(p) || has(p), isExecutable: (p) => base.isExecutable(p) || has(p), realpath: realpath || base.realpath };
  const platform = createPlatform({
    os: "win32", arch, execPath: `${nodeDir}\\node.exe`, probe,
    env: { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: `${home}\\AppData\\Local`, ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows", PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: `${nodeDir};${appData}\\npm` },
  });
  const ctx = createContext({ platform, io: quiet, lang: "en" });
  const calls = [];
  ctx.runCli = async (name, args, opts = {}) => {
    calls.push({ name, args });
    if (!opts.readOnly && !ctx.confirmed) throw new Error("ran before confirm");
    if (name === "npm" && args[0] === "prefix") return { status: 0, stdout: `${npmPrefix ?? `${appData}\\npm`}\r\n`, stderr: "" };
    if (name === "npm" && args[0] === "install") {
      const at = args.indexOf("--prefix");
      created.add(`${at === -1 ? npmPrefix ?? `${appData}\\npm` : args[at + 1]}\\ov.cmd`.toLowerCase());
      return { status: 0, stdout: "", stderr: "" };
    }
    if (has(name) && name.toLowerCase().endsWith("\\ov.cmd")) return { status: 0, stdout: args[0] === "--version" ? "openviking 0.4.0\r\n" : "", stderr: "" };
    throw new Error(`unexpected CLI ${name} ${args.join(" ")}`);
  };
  const sel = { id: "cli", publicId: "cli", spec: SPEC, bin: null, label: "CLI (ov)", paths: resolveHarnessPaths(platform, SPEC) };
  return { ctx, sel, calls, npmDefault: `${appData}\\npm` };
}

async function install(run, host = createCliHost()) {
  await host.prepare(run.ctx, run.sel);
  host.plan(run.ctx, run.sel);
  run.ctx.confirm();
  return { host, result: await host.install(run.ctx, run.sel) };
}

test("win32 fresh install into %APPDATA%\\npm: plain npm -g, then ov.cmd run by its path", async () => {
  const run = winRun();
  assert.deepEqual((await install(run)).result, { status: "done" });
  const ov = `${run.npmDefault}\\ov.cmd`;
  assert.deepEqual(run.calls.map(({ name, args }) => [name, ...args]), [
    ["npm", "prefix", "-g"],
    ["npm", "install", "-g", "@openviking/cli@latest", "--ignore-scripts", "--no-audit", "--no-fund"],
    [ov, "language", "en"],
    [ov, "--version"],
  ]);
});

// fs.access ignores the ACLs that make Program Files read-only to a normal user.
test("win32: a Program Files npm prefix falls back to %APPDATA%\\npm as a quoted --prefix, unless it is nvm's junction into the profile", async () => {
  const pf = winRun({ npmPrefix: "C:\\Program Files\\nodejs" });
  const { host, result } = await install(pf, createCliHost({ access: () => {} }));
  assert.deepEqual(result, { status: "done" });
  assert.deepEqual(pf.calls[1].args.slice(-2), ["--prefix", pf.npmDefault]);
  host.planUninstall(pf.ctx, pf.sel);
  assert.equal(pf.ctx.records.plan.at(-1).commands[0], `npm uninstall -g --prefix "${pf.npmDefault}" @openviking/cli`);

  const target = "C:\\Users\\Jane Doe\\AppData\\Local\\nvm\\v22.12.0";
  const nvm = winRun({
    npmPrefix: "C:\\Program Files\\nodejs", dirs: [target],
    realpath: (p) => (p.toLowerCase().startsWith("c:\\program files\\nodejs") ? target + p.slice("C:\\Program Files\\nodejs".length) : p),
  });
  assert.deepEqual((await install(nvm, createCliHost({ access: () => { throw new Error("the profile rule decides"); } }))).result, { status: "done" });
  assert.equal(nvm.calls[1].args.includes("--prefix"), false);
  assert.equal(nvm.calls[2].name, "C:\\Program Files\\nodejs\\ov.cmd");
});

test("win32 arm64 has no CLI build: skipped, nothing run", async () => {
  const run = winRun({ arch: "arm64" });
  assert.deepEqual((await install(run)).result, { status: "skipped" });
  assert.deepEqual(run.calls, []);
  assert.equal(run.ctx.records.notDone.length, 1);
});

test("win32: a CLI npm cannot remove is reported with the command", async () => {
  const npmPrefix = "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm";
  const run = winRun({ dirs: [`${npmPrefix}\\node_modules\\@openviking\\cli`] });
  // npm is gone: no prefix to ask for, and nothing to run.
  run.ctx.runCli = async () => ({ status: null, stdout: "", stderr: "" });
  const host = createCliHost();
  assert.equal(await host.installed(run.ctx, run.sel), true);
  assert.deepEqual(await host.uninstall(run.ctx, run.sel), { status: "failed", manual: `npm uninstall -g --prefix "${npmPrefix}" @openviking/cli` });
});
