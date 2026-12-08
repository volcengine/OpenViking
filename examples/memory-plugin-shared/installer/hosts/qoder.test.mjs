import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BusyDirectoryError, createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import qoder, { qoderClis } from "./qoder.mjs";
import { EXAMPLES, linuxCtx, readCliLog, selection, win32Ctx } from "./support.test.mjs";

const JANE = "C:\\Users\\Jane Doe";
const NATIVE = `${JANE}\\.qoder\\bin\\qodercli\\qodercli.exe`;
const npmShim = (name) => `${JANE}\\AppData\\Roaming\\npm\\${name}.cmd`;

test("win32: the native qodercli.exe serves qodercli only; the CN build is served when its own shim is on PATH", () => {
  assert.deepEqual(qoderClis(win32Ctx({ home: JANE, files: [NATIVE] }).ctx), ["qodercli"]);
  assert.deepEqual(qoderClis(win32Ctx({ home: JANE, files: [NATIVE, npmShim("qoderclicn")] }).ctx), ["qodercli", "qoderclicn"]);
});

// Qoder below 1.1.88 runs plugin hooks through Git Bash on Windows, so the exec form waits for that floor.
test("win32 reads each build's version once before the plan (POSIX never asks); one build below 1.1.88 keeps the shell form", async (t) => {
  const posix = linuxCtx(t, { clis: { qodercli: [{ prefix: ["--version"], stdout: "1.0.0" }] }, confirmed: false });
  await qoder.prepare(posix.ctx, selection(posix.ctx.platform, "qoder"));
  assert.deepEqual(readCliLog(posix.home), []);
  assert.equal(posix.ctx.state.qoderExecHooks, undefined);

  for (const [answers, exec] of [
    [{ qodercli: "1.1.105\n" }, true],
    [{ qodercli: "qodercli version 1.1.88\n" }, true],
    [{ qodercli: "1.1.87\n" }, false],
    [{ qodercli: "" }, true],
    [{ qodercli: "1.1.105\n", qoderclicn: "1.0.3\n" }, false],
  ]) {
    const names = Object.keys(answers);
    const { ctx, calls } = win32Ctx({
      home: JANE, files: names.map(npmShim),
      respond: ({ args }) => ({ stdout: answers[args.some((a) => /qoderclicn/u.test(a)) ? "qoderclicn" : "qodercli"] }),
    });
    const sel = selection(ctx.platform, "qoder");
    await qoder.prepare(ctx, sel);
    await qoder.prepare(ctx, sel);
    assert.equal(ctx.state.qoderExecHooks, exec, JSON.stringify(answers));
    assert.equal(calls.length, names.length);
  }
});

// The marketplace step swapped the integration in without catching BusyDirectoryError, and a staged copy it could
// not remove would have replaced that error too: either stopped the whole run.
test("a held Qoder integration directory is Not done, even when the staged copy cannot be removed", async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-qoder-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const os = process.platform === "win32" ? "win32" : "linux";
  const platform = createPlatform({ os, env: { ...process.env, HOME: home, USERPROFILE: home, OPENVIKING_HOME: "", PATH: "" } });
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES, dir: (s) => path.join(EXAMPLES, s) };
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } }, bundle, state: { sourceMode: "dev" } });
  ctx.confirm();
  const dir = ctx.paths.integration("qoder");
  const { swapDir, remove } = ctx;
  ctx.swapDir = (staged, dest, opts) => {
    if (dest === dir) throw new BusyDirectoryError(dest, Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
    return swapDir(staged, dest, opts);
  };
  ctx.remove = (target) => {
    if (target === `${dir}.tmp`) throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: "EPERM" });
    return remove(target);
  };
  assert.deepEqual(await qoder.install(ctx, selection(platform, "qoder")), { status: "failed" });
  assert.equal(ctx.records.notDone.length, 1);
  assert.match(ctx.records.notDone[0], /^Qoder CLI is using \S*agent-integrations[\\/]qoder\. Quit Qoder CLI and run the installer again\.$/u);
  assert.ok(ctx.state.leftUnchanged.has("qoder"), "validation does not judge the copy that stays");
});
