import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import { createPiHost } from "./pi.mjs";

test("win32 validation: pi.cmd through cmd.exe, node checks with the installer's node.exe in the extension, a quoted pi remove", async () => {
  const home = "C:\\Users\\Jane Doe";
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const npm = `${home}\\AppData\\Roaming\\npm`;
  const dest = `${home}\\.pi\\agent\\extensions\\openviking`;
  const probe = memoryProbe({
    files: [`${npm}\\pi.cmd`, `${dest}\\index.ts`, `${dest}\\shared\\recall-core.mjs`, `${dest}\\shared\\mcp-proxy-config.mjs`],
    caseInsensitive: true, pathFlavour: path.win32,
  });
  const platform = createPlatform({
    os: "win32", execPath: node, probe,
    env: { USERPROFILE: home, PATH: `C:\\Program Files\\nodejs;${npm}`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" },
  });
  const spawned = [];
  const spawnImpl = (command, args, options) => {
    spawned.push({ command, args, cwd: options.cwd, shell: options.shell });
    // pi stores the path it was given; on Windows that has backslashes.
    const stdout = /\blist\b/u.test(args.join(" ")) ? `User packages:\n  ${dest}\n` : "";
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() { setImmediate(() => { if (stdout) child.stdout.emit("data", stdout); child.emit("close", 0); }); } };
    return child;
  };
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } }, fsImpl: { existsSync: (file) => probe.exists(file) }, spawnImpl, state: {} });
  const sel = { id: "pi", publicId: "pi", spec: harness("pi"), bin: null, label: "pi", paths: resolveHarnessPaths(platform, harness("pi")) };

  const result = await createPiHost({ nodeVersion: "22.19.0" }).validate(ctx, sel);
  assert.equal(result.level, "warn");
  assert.deepEqual(result.problems, [`pi: openviking-memory still registered as a package (duplicate load); run pi remove "${dest}"`]);
  const [list, ...checks] = spawned;
  assert.equal(list.command, "C:\\Windows\\system32\\cmd.exe");
  assert.match(list.args.join(" "), /pi\.cmd.*list/u);
  assert.equal(list.shell, false);
  assert.deepEqual(checks.map((call) => [call.command, call.args[0]]), [[node, "--check"], [node, "--check"], [node, "--input-type=module"]]);
  assert.equal(checks[2].cwd, dest, "the import check resolves the extension's own node_modules");
});
