import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BusyDirectoryError, createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import { validateInstall } from "../validate.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import copilot, { otherOpenVikingHookFiles } from "./copilot.mjs";
import { EXAMPLES, selection } from "./support.test.mjs";

const quiet = { stdout: { write() {} }, stderr: { write() {} } };

// The bash installer deleted the whole file, taking the other hooks with it.
test("uninstall keeps our hooks file when a hook someone else added is left in it", { skip: process.platform === "win32" && "the POSIX branch over a Windows file system" }, async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-copilot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: "linux", env: { ...process.env, HOME: home, OPENVIKING_HOME: "", COPILOT_HOME: "" } });
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES, dir: (s) => path.join(EXAMPLES, s) };
  const ctx = createContext({ platform, io: quiet, bundle, state: { sourceMode: "dev" } });
  const sel = selection(platform, "copilot");
  ctx.confirm();
  assert.deepEqual(await copilot.install(ctx, sel), { status: "done" });
  const theirs = { type: "command", bash: "echo theirs" };
  const withTheirs = JSON.parse(fs.readFileSync(sel.paths.hooks, "utf8"));
  withTheirs.hooks.sessionStart.push(theirs);
  fs.writeFileSync(sel.paths.hooks, JSON.stringify(withTheirs));
  assert.deepEqual(await copilot.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(JSON.parse(fs.readFileSync(sel.paths.hooks, "utf8")).hooks, { sessionStart: [theirs] });
});

// A JSONC mcp-config.json ended the whole run with "installer stopped unexpectedly".
test("a config file that is not plain JSON is Not done for the host, not fatal, and validation does not fail the run on it", async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-copilot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const os = process.platform === "win32" ? "win32" : "linux";
  const platform = createPlatform({ os, env: { ...process.env, HOME: home, USERPROFILE: home, OPENVIKING_HOME: "", COPILOT_HOME: "" } });
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES, dir: (s) => path.join(EXAMPLES, s) };
  const ctx = createContext({ platform, io: quiet, bundle, state: { sourceMode: "dev" } });
  const sel = selection(platform, "copilot");
  const jsonc = "{\n  // mine\n  \"mcpServers\": {}\n}\n";
  fs.mkdirSync(path.dirname(sel.paths.mcp), { recursive: true });
  fs.writeFileSync(sel.paths.mcp, jsonc);
  ctx.confirm();
  assert.deepEqual(await copilot.install(ctx, sel), { status: "failed" });
  assert.equal(ctx.records.notDone.length, 1);
  assert.match(ctx.records.notDone[0], /^GitHub Copilot: ~[\\/]\.copilot[\\/]mcp-config\.json is not plain JSON \(.+\), so it was left unchanged\. Fix or remove its comments or invalid JSON and run the installer again\.$/u);
  assert.equal(fs.readFileSync(sel.paths.mcp, "utf8"), jsonc);
  assert.ok(!fs.existsSync(sel.paths.hooks));
  assert.ok(ctx.state.leftUnchanged.has("copilot"), "validation leaves it to the Not done line");
});

/** A confirmed context over a fresh home on the running OS, installing from this checkout. */
function realCtx(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-copilot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const os = process.platform === "win32" ? "win32" : "linux";
  const platform = createPlatform({ os, env: { ...process.env, HOME: home, USERPROFILE: home, OPENVIKING_HOME: "", COPILOT_HOME: "" } });
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES, dir: (s) => path.join(EXAMPLES, s) };
  const ctx = createContext({ platform, io: quiet, bundle, state: { sourceMode: "dev" } });
  ctx.confirm();
  return { ctx, sel: selection(platform, "copilot") };
}

/** The integration directory is held (swap refused) and, as an antivirus scanner may, its staged copy cannot be removed. */
function holdIntegration(ctx, { cleanupFails = false } = {}) {
  const dir = ctx.paths.integration("copilot");
  const { swapDir, remove } = ctx;
  let refused = false;
  ctx.swapDir = (staged, dest, opts) => {
    if (dest === dir) {
      refused = true;
      throw new BusyDirectoryError(dest, Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
    }
    return swapDir(staged, dest, opts);
  };
  ctx.remove = (target) => {
    if (cleanupFails && refused && target === `${dir}.tmp`) throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: "EPERM" });
    return remove(target);
  };
}

// A staged copy that could not be removed replaced the BusyDirectoryError, and the host became fatal again.
test("a held integration directory stays Not done when its staged copy cannot be removed either", async (t) => {
  const { ctx, sel } = realCtx(t);
  holdIntegration(ctx, { cleanupFails: true });
  assert.deepEqual(await copilot.install(ctx, sel), { status: "failed" });
  assert.equal(ctx.records.notDone.length, 1);
  assert.match(ctx.records.notDone[0], /^GitHub Copilot is using \S*agent-integrations[\\/]copilot\. Quit GitHub Copilot and run the installer again\.$/u);
});

// The held directory was Not done, but validation then judged the old copy an older installer left, found a file
// today's list expects missing, and failed the run with exit 1.
test("a held integration directory whose kept copy lacks a file today's install writes does not fail validation", async (t) => {
  const { ctx, sel } = realCtx(t);
  assert.deepEqual(await copilot.install(ctx, sel), { status: "done" });
  fs.rmSync(path.join(ctx.paths.integration("copilot"), "scripts", "uri-guard.mjs"));
  holdIntegration(ctx);
  assert.deepEqual(await copilot.install(ctx, sel), { status: "failed" });
  let text = "";
  const write = (s) => { text += s; return true; };
  ctx.bundle = { ...ctx.bundle, mode: "archive" };
  const result = await validateInstall(ctx, { stepHeading() {}, io: { stdout: { write }, stderr: { write } } }, [sel], () => copilot);
  assert.deepEqual(result, { ok: false, agentFatal: false });
});

test("win32: the other-hook-file scan matches our own file in any letter case", () => {
  const home = "C:\\Users\\张三";
  const dir = `${home}\\.copilot\\hooks`;
  const files = {
    [`${dir}\\OpenViking-Copilot.json`]: '{"env":{"OPENVIKING_INTEGRATION_ID":"openviking-memory"}}',
    [`${dir}\\旧的 openviking.json`]: '{"note":"OpenViking"}',
    [`${dir}\\theirs.json`]: '{"hooks":{}}',
  };
  const probe = memoryProbe({ files: Object.keys(files), caseInsensitive: true, pathFlavour: path.win32 });
  const fsImpl = {
    readFileSync(file) {
      if (file in files) return files[file];
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    existsSync: (file) => probe.exists(file),
  };
  const ctx = createContext({ platform: createPlatform({ os: "win32", env: { USERPROFILE: home }, probe }), io: quiet, fsImpl });
  assert.deepEqual(otherOpenVikingHookFiles(ctx, `${dir}\\openviking-copilot.json`), [`${dir}\\旧的 openviking.json`]);
});
