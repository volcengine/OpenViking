import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { BusyDirectoryError, createContext } from "./context.mjs";
import { createPlatform } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";

const quiet = { stdout: { write() {} }, stderr: { write() {} }, color: false };

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "ov-context-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ env: { ...process.env, HOME: home, USERPROFILE: home, OPENVIKING_HOME: "" } });
  return { home, ctx: createContext({ platform, io: quiet }) };
}

test("a BOM a Windows editor wrote is not part of a file's text", (t) => {
  const { home, ctx } = setup(t);
  const file = join(home, "opencode.jsonc");
  writeFileSync(file, "\uFEFF{\n  // comment\n  \"plugin\": [\"x\"]\n}\n");
  assert.equal(ctx.readText(file).charCodeAt(0), "{".charCodeAt(0));
});

test("runCli passes argv with a space, env and stdin through a .cmd shim on win32", async (t) => {
  const { home, ctx } = setup(t);
  ctx.confirm();
  const bin = join(home, "bin");
  mkdirSync(bin);
  const body = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(2),key:process.env.K,s}))});\n';
  // Windows starts no #! script: there the CLI is a .cmd wrapper, as npm makes them.
  const script = join(bin, process.platform === "win32" ? "fakecli.cmd" : "fakecli");
  if (process.platform === "win32") {
    writeFileSync(join(bin, "fakecli.cjs"), body);
    writeFileSync(script, `@"${process.execPath}" "%~dp0fakecli.cjs" %*\r\n`);
  } else {
    writeFileSync(script, `#!${process.execPath}\n${body}`);
    chmodSync(script, 0o755);
  }
  const result = await ctx.runCli(script, ["plugin", "add", "x y"], { env: { K: "secret" }, input: "in" });
  assert.deepEqual(JSON.parse(result.stdout), { argv: ["plugin", "add", "x y"], key: "secret", s: "in" });
});

test("swapDir on win32: a staged tree that cannot move in brings the old one back", () => {
  const calls = [];
  const fsImpl = {
    rmSync: (target) => calls.push(["rm", target]),
    mkdirSync: () => {},
    renameSync: (from, to) => {
      calls.push(["rename", from, to]);
      if (from === "C:\\staged") throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
    },
  };
  const ctx = createContext({ platform: createPlatform({ os: "win32", env: { USERPROFILE: "C:\\Users\\U" } }), fsImpl, io: quiet });
  ctx.confirm();
  assert.throws(() => ctx.swapDir("C:\\staged", "C:\\dest", { aside: "C:\\aside" }), BusyDirectoryError);
  assert.deepEqual(calls.at(-1), ["rename", "C:\\aside", "C:\\dest"]);
});

test("runCli timeout on win32 ends the whole tree with taskkill and settles on exit", async () => {
  const killed = [];
  const platform = createPlatform({
    os: "win32",
    env: { USERPROFILE: "C:\\Users\\j", SystemRoot: "C:\\Windows", PATH: "" },
    probe: memoryProbe({ files: ["C:\\tools\\npm.exe"], caseInsensitive: true, pathFlavour: win32 }),
    spawnSync: (cmd, args) => { killed.push([cmd, ...args]); return { status: 0 }; },
  });
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.pid = 4321;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => { throw new Error("kill() must not run before taskkill"); };
    return child;
  };
  const ctx = createContext({ platform, spawnImpl, io: quiet });
  ctx.confirm();
  const pending = ctx.runCli("C:\\tools\\npm.exe", ["install"], { timeoutMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(killed, [["C:\\Windows\\System32\\taskkill.exe", "/PID", "4321", "/T", "/F"]]);
  // The root ends; a grandchild still holds the pipes, so 'close' never comes.
  child.emit("exit", 1);
  assert.equal((await pending).status, 1);
});
