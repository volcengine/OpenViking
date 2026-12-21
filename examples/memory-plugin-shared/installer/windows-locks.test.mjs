/**
 * What a re-install meets on a real Windows machine while an agent runs,
 * against the real file system instead of mocked error codes:
 *
 * - a file another process holds open without FILE_SHARE_DELETE refuses the
 *   rename writeFileAtomic makes; the retry waits it out, or gives up with
 *   one of the codes it retries;
 * - a directory some process has as its working directory refuses
 *   ctx.swapDir, which reports BusyDirectoryError and leaves the old tree.
 *
 * win32 only: the locks are Windows behaviour.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import test from "node:test";

import { BusyDirectoryError, createContext } from "./context.mjs";
import { createPlatform, writeFileAtomic } from "./platform.mjs";

const SKIP = process.platform !== "win32" && "win32 only: real Windows file locks";
const RETRIED = new Set(["EPERM", "EACCES", "EBUSY"]);

function powershellPath() {
  return join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * Windows PowerShell 5.1 with the module path it computes itself: started
 * from pwsh 7, it would inherit 7's PSModulePath first.
 */
function powershellEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  return { ...env, ...extra };
}

function profileDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "ov-locks-Jane O'Doe 张三-"));
  // The promise form retries EBUSY on a directory a finished child still held a moment ago.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

/** Start a process and resolve once it printed "ready"; `exited` resolves when it ends. */
async function startHolder(file, args, options) {
  const child = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  let err = "";
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`holder never got ready\nstdout=${out}\nstderr=${err}`)), 30_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("ready")) { clearTimeout(timer); resolve(); }
    });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); reject(new Error(`holder exited ${code}\nstdout=${out}\nstderr=${err}`)); });
  });
  return { child, exited, output: () => `stdout=${out}\nstderr=${err}` };
}

/** Hold `file` open for reading, sharing read only (no FILE_SHARE_DELETE), for `ms`. */
function holdFile(file, ms) {
  const script = "$f = [IO.File]::Open($env:OV_LOCK_TARGET, 'Open', 'Read', 'Read'); "
    + "[Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); "
    + "Start-Sleep -Milliseconds ([int]$env:OV_LOCK_MS); $f.Close()";
  return startHolder(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: powershellEnv({ OV_LOCK_TARGET: file, OV_LOCK_MS: String(ms) }),
  });
}

const leftovers = (dir) => readdirSync(dir).filter((name) => name.endsWith(".tmp"));

test("writeFileAtomic waits out a file another process holds open, then writes it", { skip: SKIP }, async (t) => {
  const dir = profileDir(t);
  const target = join(dir, "settings.json");
  writeFileSync(target, "{\"old\":true}\n");
  const platform = createPlatform();
  // Released well inside the retry budget (about a second).
  const holder = await holdFile(target, 400);
  const started = Date.now();
  writeFileAtomic(platform, target, "{\"new\":\"张三\"}\n");
  const waited = Date.now() - started;
  assert.equal(await holder.exited, 0, holder.output());
  assert.equal(readFileSync(target, "utf8"), "{\"new\":\"张三\"}\n");
  assert.deepEqual(leftovers(dir), []);
  t.diagnostic(`the rename succeeded after ${waited} ms`);
});

test("writeFileAtomic gives up on a file held past its budget with a retried code and leaves no temp file", { skip: SKIP }, async (t) => {
  const dir = profileDir(t);
  const target = join(dir, "settings.json");
  writeFileSync(target, "{\"old\":true}\n");
  const holder = await holdFile(target, 6000);
  try {
    assert.throws(() => writeFileAtomic(createPlatform(), target, "{\"new\":true}\n"),
      (error) => RETRIED.has(error.code) || assert.fail(`not a retried code: ${error.code} ${error.message}`));
    assert.deepEqual(leftovers(dir), []);
  } finally {
    holder.child.kill();
    await holder.exited;
  }
  assert.equal(readFileSync(target, "utf8"), "{\"old\":true}\n");
});

test("swapDir on a directory a running process has as its cwd is a BusyDirectoryError and keeps the old tree", { skip: SKIP }, async (t) => {
  const dir = profileDir(t);
  const dest = join(dir, "plugins", "openviking");
  const staged = join(dir, "openviking.staged");
  const aside = join(dir, "openviking.old");
  mkdirSync(join(dest, "lib"), { recursive: true });
  writeFileSync(join(dest, "index.mjs"), "old");
  writeFileSync(join(dest, "lib", "a.mjs"), "old");
  mkdirSync(staged, { recursive: true });
  writeFileSync(join(staged, "index.mjs"), "new");
  // An agent started from inside the plugin's tree.
  const holder = await startHolder(process.execPath, ["-e", "console.log('ready'); setTimeout(() => {}, 60000)"],
    { cwd: join(dest, "lib") });
  const ctx = createContext({ platform: createPlatform() });
  ctx.confirm();
  try {
    assert.throws(() => ctx.swapDir(staged, dest, { aside }),
      (error) => (error instanceof BusyDirectoryError && error.dir === dest)
        || assert.fail(`not a BusyDirectoryError: ${error.code} ${error.message}`));
  } finally {
    holder.child.kill();
    await holder.exited;
  }
  assert.equal(readFileSync(join(dest, "index.mjs"), "utf8"), "old");
  assert.equal(readFileSync(join(dest, "lib", "a.mjs"), "utf8"), "old");
  assert.equal(readFileSync(join(staged, "index.mjs"), "utf8"), "new", "the staged tree is still there to retry with");
  assert.ok(!existsSync(aside));
  // With the process gone the same call goes through.
  ctx.swapDir(staged, dest, { aside });
  assert.equal(readFileSync(join(dest, "index.mjs"), "utf8"), "new");
  assert.ok(!existsSync(join(dest, "lib")));
});

