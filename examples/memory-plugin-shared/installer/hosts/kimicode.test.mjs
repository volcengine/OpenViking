import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import { createKimicodeHost } from "./kimicode.mjs";
import { BusyDirectoryError, installLibFile } from "./opencode.mjs";

const HOME = "C:\\Users\\张三";
const KIMI_HOME = `${HOME}\\.kimi-code`;

/** A win32 context whose file system and Node are stand-ins: `files` lists what exists. */
function winContext({ files = [], runNode, readText = () => null } = {}) {
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: HOME }, probe: memoryProbe({ pathFlavour: path.win32 }) });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  ctx.confirm();
  const removed = [];
  const view = Object.assign(Object.create(ctx), {
    exists: (file) => files.includes(file), readText, remove: (file) => removed.push(file), mkdir() {}, runNode,
    bundle: { async ensure() {} }, removed,
  });
  return { ctx: view, sel: { id: "kimicode", paths: resolveHarnessPaths(platform, harness("kimicode")) } };
}

// A running Kimi Code holds its plugin files open on Windows: the run asks to quit it instead of failing hard.
test("win32: files a running Kimi Code holds stop the step with a quit-and-rerun line; an install that cannot stage stops too", async () => {
  const held = (stderr) => {
    const calls = [];
    const run = winContext({
      files: [`${KIMI_HOME}\\plugins\\managed\\openviking-memory`],
      async runNode(script, args) { calls.push([script, ...args]); return { status: 1, stdout: "", stderr }; },
    });
    return { ...run, calls };
  };
  const busy = held(`EBUSY: resource busy or locked, rmdir '${KIMI_HOME}\\plugins\\managed\\openviking-memory'\n`);
  const stopped = await createKimicodeHost({}).uninstall(busy.ctx, busy.sel);
  assert.equal(stopped.status, "failed");
  assert.match(stopped.manual, /Quit Kimi Code and run the uninstall again/u);
  assert.deepEqual(busy.calls, [[installLibFile("kimicode-plugin.mjs"), "remove", KIMI_HOME]]);
  assert.deepEqual(busy.ctx.removed, [], "the integration dir stays for the re-run");

  const invalid = held(`invalid Kimi plugin registry: ${KIMI_HOME}\\plugins\\installed.json\n`);
  assert.deepEqual(await createKimicodeHost({}).uninstall(invalid.ctx, invalid.sel), { status: "failed" });

  for (const [registry, installed] of [["{bad", false], ['{"plugins":[{"id":"openviking-memory"', true]]) {
    const broken = winContext({ readText: () => registry });
    assert.equal(await createKimicodeHost({}).installed(broken.ctx, broken.sel), installed, registry);
    if (installed) assert.match((await createKimicodeHost({}).uninstall(broken.ctx, broken.sel)).manual, /installed\.json is not valid JSON; fix it/u);
  }

  const staging = winContext();
  const host = createKimicodeHost({
    async assembleAgentIntegration() { throw new BusyDirectoryError(`${HOME}\\.openviking\\agent-integrations\\kimicode-bundle.1`, Object.assign(new Error("EBUSY"), { code: "EBUSY" })); },
  });
  assert.deepEqual(await host.install(staging.ctx, staging.sel), { status: "failed" });
  assert.equal(staging.ctx.records.notDone.length, 1);
});
