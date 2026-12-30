import assert from "node:assert/strict";
import test from "node:test";

import codebuddy from "./codebuddy.mjs";
import { selection, win32Ctx } from "./support.test.mjs";

const JANE = "C:\\Users\\Jane Doe";
const NPM_SHIM = `${JANE}\\AppData\\Roaming\\npm\\codebuddy.cmd`;
const INTEGRATION = `${JANE}\\.openviking\\agent-integrations\\codebuddy`;

function winCodebuddy({ home = JANE, files, dirs, env } = {}) {
  const removed = [];
  const r = win32Ctx({ home, files, dirs, env, extra: { remove: (file) => removed.push(file) } });
  return { ...r, removed, sel: selection(r.platform, "codebuddy") };
}

test("win32 uninstall: through the npm shim, cache under CODEBUDDY_CONFIG_DIR; without a CLI, PowerShell lines for what is kept", async () => {
  const custom = "D:\\配置 cb";
  const run = winCodebuddy({ files: [NPM_SHIM], dirs: [INTEGRATION], env: { CODEBUDDY_CONFIG_DIR: custom } });
  run.ctx.confirm();
  assert.deepEqual(await codebuddy.uninstall(run.ctx, run.sel), { status: "done" });
  assert.deepEqual(run.ctx.records.calls.map((call) => call.argv), [
    ["codebuddy", "plugin", "uninstall", "openviking-memory@openviking"],
    ["codebuddy", "plugin", "marketplace", "remove", "openviking"],
  ]);
  assert.deepEqual(run.removed, [`${custom}\\plugins\\cache\\openviking`, INTEGRATION]);

  const none = winCodebuddy({ dirs: [INTEGRATION] });
  none.ctx.confirm();
  const { status, manual } = await codebuddy.uninstall(none.ctx, none.sel);
  assert.equal(status, "failed");
  assert.deepEqual(none.calls, []);
  assert.deepEqual(none.removed, []);
  assert.ok(manual.includes(`Remove-Item -Recurse -Force "${JANE}\\.codebuddy\\plugins\\cache\\openviking", "${INTEGRATION}"`), manual);
});

// CodeBuddy runs its hooks through PowerShell or Git Bash inside double quotes, where these expand.
test("win32: a home with $ in it is refused before anything is downloaded", async () => {
  const { ctx, sel } = winCodebuddy({ home: "C:\\Users\\a$b" });
  let ensured = false;
  ctx.bundle.ensure = async () => { ensured = true; return "C:\\x"; };
  ctx.confirm();
  assert.deepEqual(await codebuddy.install(ctx, sel), { status: "skipped" });
  assert.equal(ensured, false);
  assert.equal(ctx.records.notDone.length, 1);
});
