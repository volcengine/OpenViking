/**
 * What a re-install meets on a real Windows machine while an agent runs,
 * against the real file system instead of mocked error codes:
 *
 * - a file another process holds open without FILE_SHARE_DELETE refuses the
 *   rename writeFileAtomic makes; the retry waits it out, or gives up with
 *   one of the codes it retries;
 * - a directory some process has as its working directory refuses
 *   ctx.swapDir, which reports BusyDirectoryError and leaves the old tree;
 *   through the engine that is a "Not done" for that host, and the run goes on.
 *
 * win32 only: the locks are Windows behaviour.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BusyDirectoryError, createContext } from "./context.mjs";
import { createPlatform, writeFileAtomic } from "./platform.mjs";
import { stagedBundle } from "../testing/staged-bundle.mjs";
import { withMockOpenViking, writeJson } from "../testing/support.mjs";
import { homeEnv, withPath } from "../test-home.mjs";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "install.mjs");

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

/** The engine as install.ps1 runs it, in the profile `home`, from the staged bundle. */
function runEngine(home, bundle, args) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(OPENVIKING_|NODE_USE_ENV_PROXY$|HTTPS?_PROXY$|NO_PROXY$|NODE_OPTIONS$|APPDATA$|LOCALAPPDATA$)/iu.test(key)));
  const sys = process.env.SystemRoot || "C:\\Windows";
  const child = spawn(process.execPath, [ENGINE, "--dist", "tos", "--yes", "--lang", "en", ...args], {
    env: {
      ...withPath(env, [dirname(process.execPath), join(sys, "System32"), sys, join(sys, "System32", "WindowsPowerShell", "v1.0")].join(";")),
      ...homeEnv(home),
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OPENVIKING_DOWNLOAD_BASE: bundle.base,
      OPENVIKING_SKIP_VERSION_CHECK: "1",
      OPENVIKING_INSTALLER_REEXEC: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
}

test("a held shared-runtime integration directory is Not done for that host, and the later hosts still install", { skip: SKIP, timeout: 600_000 }, async (t) => {
  const bundle = await stagedBundle();
  const home = profileDir(t);
  for (const dir of [".cursor", ".trae", join("AppData", "Roaming", "Trae", "User"), join("AppData", "Local")]) mkdirSync(join(home, dir), { recursive: true });
  const integrations = join(home, ".openviking", "agent-integrations");
  await withMockOpenViking((req, res) => writeJson(res, { status: "ok", result: {} }), async (server) => {
    const connection = ["--url", server, "--api-key", ""];
    const first = await runEngine(home, bundle, ["--harness", "cursor", ...connection]);
    assert.equal(first.code, 0, first.out);

    // An agent (or a terminal) whose working directory is inside Cursor's integration.
    const holder = await startHolder(process.execPath, ["-e", "console.log('ready'); setTimeout(() => {}, 120000)"],
      { cwd: join(integrations, "cursor", "scripts") });
    let again;
    try {
      again = await runEngine(home, bundle, ["--harness", "cursor,trae", ...connection]);
    } finally {
      holder.child.kill();
      await holder.exited;
    }
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /stopped unexpectedly/u, again.out);
    assert.match(again.out, /Not done:[\s\S]*Cursor is using \S*agent-integrations[\\/]cursor\. Quit Cursor and run the installer again\./u, again.out);
    assert.match(readFileSync(join(home, ".trae", "hooks.json"), "utf8"), /scripts\/hook\.mjs/u, "TRAE, after Cursor, was installed");
    assert.ok(existsSync(join(integrations, "cursor", "scripts", "hook.mjs")), "Cursor's old integration stays");
    assert.deepEqual(leftovers(integrations), []);
  });
});

// Cursor's own editors keep JSONC with comments in mcp.json, and a held or read-only file refused the rename:
// either stopped the whole run at Cursor.
test("a Cursor config file that is JSONC, read-only or held open is Not done for Cursor, and the later hosts still install", { skip: SKIP, timeout: 600_000 }, async (t) => {
  const bundle = await stagedBundle();
  const home = profileDir(t);
  for (const dir of [".cursor", ".trae", join("AppData", "Roaming", "Trae", "User"), join("AppData", "Local")]) mkdirSync(join(home, dir), { recursive: true });
  const hooks = join(home, ".cursor", "hooks.json");
  const mcp = join(home, ".cursor", "mcp.json");
  await withMockOpenViking((req, res) => writeJson(res, { status: "ok", result: {} }), async (server) => {
    const args = ["--harness", "cursor,trae", "--url", server, "--api-key", ""];
    const jsonc = "{\n  // mine\n  \"mcpServers\": {},\n}\n";
    writeFileSync(mcp, jsonc);
    const invalid = await runEngine(home, bundle, args);
    assert.equal(invalid.code, 0, invalid.out);
    assert.doesNotMatch(invalid.out, /stopped unexpectedly/u, invalid.out);
    assert.match(invalid.out, /Not done:[\s\S]*Cursor: ~\\\.cursor\\mcp\.json is not plain JSON \(.+\), so it was left unchanged\. Fix or remove its comments or invalid JSON and run the installer again\./u, invalid.out);
    assert.equal(readFileSync(mcp, "utf8"), jsonc);
    assert.ok(!existsSync(hooks), "hooks.json was not written either");
    assert.match(readFileSync(join(home, ".trae", "hooks.json"), "utf8"), /scripts\/hook\.mjs/u, "TRAE, after Cursor, was installed");

    // A read-only mcp.json: hooks.json, written first, is put back.
    const hooksBefore = `${JSON.stringify({ version: 1, hooks: { stop: [{ command: "echo mine" }] } })}\n`;
    writeFileSync(hooks, hooksBefore);
    writeFileSync(mcp, "{}\n");
    chmodSync(mcp, 0o444);
    let readOnly;
    try {
      readOnly = await runEngine(home, bundle, args);
    } finally {
      chmodSync(mcp, 0o644);
    }
    assert.equal(readOnly.code, 0, readOnly.out);
    assert.match(readOnly.out, /Cursor: ~\\\.cursor\\mcp\.json is read-only, so it was left unchanged\. Make it writable and run the installer again\./u, readOnly.out);
    assert.equal(readFileSync(hooks, "utf8"), hooksBefore);
    assert.equal(readFileSync(mcp, "utf8"), "{}\n");

    // Held open past the rename's retry budget, as an editor or Cursor itself may.
    const holder = await holdFile(mcp, 30_000);
    let held;
    try {
      held = await runEngine(home, bundle, args);
    } finally {
      holder.child.kill();
      await holder.exited;
    }
    assert.equal(held.code, 0, held.out);
    assert.match(held.out, /Cursor: ~\\\.cursor\\mcp\.json could not be written; it is read-only or open in another program\. Close Cursor and run the installer again\./u, held.out);
    assert.equal(readFileSync(hooks, "utf8"), hooksBefore);
    assert.deepEqual(leftovers(join(home, ".cursor")), []);
  });
});

// Antigravity assembled its integration outside its try, and the Qoder/CodeBuddy marketplace step swapped theirs
// without catching BusyDirectoryError: a held directory stopped the whole run.
test("a held Antigravity, Qoder or CodeBuddy integration directory is Not done for that host, and the later hosts still install", { skip: SKIP, timeout: 900_000 }, async (t) => {
  const bundle = await stagedBundle();
  const home = profileDir(t);
  for (const dir of [".trae", join("AppData", "Roaming", "Trae", "User"), join("AppData", "Local"), join(".gemini", "config")]) mkdirSync(join(home, dir), { recursive: true });
  const integrations = join(home, ".openviking", "agent-integrations");
  const hosts = [["antigravity", "Antigravity"], ["qoder", "Qoder CLI"], ["codebuddy", "CodeBuddy Code"]];
  await withMockOpenViking((req, res) => writeJson(res, { status: "ok", result: {} }), async (server) => {
    const connection = ["--url", server, "--api-key", ""];
    const first = await runEngine(home, bundle, ["--harness", "antigravity,qoder,codebuddy", ...connection]);
    assert.equal(first.code, 0, first.out);
    const holders = [];
    let again;
    try {
      for (const [id] of hosts) {
        holders.push(await startHolder(process.execPath, ["-e", "console.log('ready'); setTimeout(() => {}, 120000)"], { cwd: join(integrations, id) }));
      }
      again = await runEngine(home, bundle, ["--harness", "antigravity,qoder,codebuddy,trae", ...connection]);
    } finally {
      for (const holder of holders) { holder.child.kill(); await holder.exited; }
    }
    // They install in the order CodeBuddy, Qoder, Antigravity: a Not done for each means the run went past each.
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /stopped unexpectedly/u, again.out);
    for (const [id, label] of hosts) {
      assert.match(again.out, new RegExp(`Not done:[\\s\\S]*${label} is using \\S*agent-integrations[\\\\/]${id}\\. Quit ${label} and run the installer again\\.`, "u"), again.out);
    }
    assert.match(readFileSync(join(home, ".trae", "hooks.json"), "utf8"), /scripts\/hook\.mjs/u, "TRAE was installed");
    assert.deepEqual(leftovers(integrations), []);
    assert.ok(!existsSync(join(integrations, "qoder.tmp")) && !existsSync(join(integrations, "codebuddy.tmp")));
  });
});
