import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import qoder, { qoderClis } from "./qoder.mjs";
import { linuxCtx, readCliLog, selection, win32Ctx } from "./support.test.mjs";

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

test("uninstall: a build whose CLI is gone keeps its plugin copy and is reported with its commands",
  { skip: process.platform === "win32" && "fake CLIs are #! scripts Windows cannot start" }, async (t) => {
    const { ctx, home } = linuxCtx(t, { clis: { qodercli: [] } });
    const cache = (dir) => path.join(home, dir, "plugins", "cache", "openviking");
    for (const dir of [".qoder", ".qoder-cn"]) fs.mkdirSync(cache(dir), { recursive: true });
    const { status, manual } = await qoder.uninstall(ctx, selection(ctx.platform, "qoder"));
    assert.equal(status, "failed");
    assert.match(manual, /^qoderclicn plugins uninstall openviking-memory@openviking; /u);
    assert.deepEqual([".qoder", ".qoder-cn"].map((dir) => fs.existsSync(cache(dir))), [false, true]);
  });
