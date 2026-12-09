import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import { BusyDirectoryError, linkPluginDir, pluginLinkType } from "./opencode.mjs";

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
