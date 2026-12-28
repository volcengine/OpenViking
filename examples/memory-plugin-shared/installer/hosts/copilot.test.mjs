import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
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
