import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import { createKimicodeHost } from "./kimicode.mjs";
import { BusyDirectoryError } from "./opencode.mjs";

const HOME = "C:\\Users\\张三";
const KIMI_HOME = `${HOME}\\.kimi-code`;
const HELPER = `${HOME}\\.openviking\\agent-integrations\\kimicode\\lib\\install\\kimicode-plugin.mjs`;

/** A win32 context whose file system and Node are stand-ins: `files` lists what exists. */
function winContext({ files = [], runNode } = {}) {
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: HOME }, probe: memoryProbe({ pathFlavour: path.win32 }) });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  ctx.confirm();
  const removed = [];
  const view = Object.assign(Object.create(ctx), {
    exists: (file) => files.includes(file), readText: () => null, remove: (file) => removed.push(file), mkdir() {}, runNode,
    bundle: { async ensure() {} }, removed,
  });
  return { ctx: view, sel: { id: "kimicode", paths: resolveHarnessPaths(platform, harness("kimicode")) } };
}

// A running Kimi Code holds its plugin files open on Windows: the run asks to quit it instead of failing hard.
test("win32: files a running Kimi Code holds stop the step with a quit-and-rerun line; other failures stay fatal", async () => {
  const held = (stderr) => {
    const calls = [];
    const run = winContext({
      files: [`${KIMI_HOME}\\plugins\\managed\\openviking-memory`, HELPER],
      async runNode(script, args) { calls.push([script, ...args]); return { status: 1, stdout: "", stderr }; },
    });
    return { ...run, calls };
  };
  const busy = held(`EBUSY: resource busy or locked, rmdir '${KIMI_HOME}\\plugins\\managed\\openviking-memory'\n`);
  assert.deepEqual(await createKimicodeHost({}).uninstall(busy.ctx, busy.sel), { status: "failed" });
  assert.deepEqual(busy.calls, [[HELPER, "remove", KIMI_HOME]]);
  assert.equal(busy.ctx.records.notDone.length, 1);
  assert.deepEqual(busy.ctx.removed, [], "the integration dir and its helper stay for the re-run");

  const invalid = held(`invalid Kimi plugin registry: ${KIMI_HOME}\\plugins\\installed.json\n`);
  assert.deepEqual(await createKimicodeHost({}).uninstall(invalid.ctx, invalid.sel), { status: "failed", fatal: true });
  assert.deepEqual(invalid.ctx.records.notDone, []);

  const staging = winContext();
  const host = createKimicodeHost({
    async assembleAgentIntegration() { throw new BusyDirectoryError(`${HOME}\\.openviking\\agent-integrations\\kimicode-bundle.1`, Object.assign(new Error("EBUSY"), { code: "EBUSY" })); },
  });
  assert.deepEqual(await host.install(staging.ctx, staging.sel), { status: "failed" });
  assert.equal(staging.ctx.records.notDone.length, 1);
});
