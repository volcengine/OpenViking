/**
 * Helpers the per-host step tests share. Named *.test.mjs so the
 * installer.zip build leaves it out.
 *
 * - linuxCtx(): a real-file-system context on the running OS with fake CLIs
 *   as small Node scripts on PATH that log their argv.
 * - win32Ctx(): a win32 platform over memoryProbe with spawn faked, so the
 *   Windows branches (CLI discovery, plan, read-only probes, CLI-only
 *   installs) run on Linux without touching disk.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { knownLocationsFor } from "../install.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";

export const EXAMPLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const WIN_HOME = "C:\\Users\\Jane O'Doe 张三";

/** Collected output of a context. */
function captureIo() {
  const out = [];
  return { out, io: { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) }, color: false } };
}

/**
 * Write a fake CLI: logs `{cli, argv, cwd}` to <home>/cli.log, answers from
 * `responses` ([{prefix: [...], stdout, stderr, exit}], first match wins).
 */
function fakeCli(binDir, name, responses = []) {
  const file = path.join(binDir, name);
  const script = `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const log = process.env.FAKE_CLI_LOG;
const responses = ${JSON.stringify(responses)};
fs.appendFileSync(log, JSON.stringify({ cli: ${JSON.stringify(name)}, argv, cwd: process.cwd() }) + "\\n");
for (const r of responses) {
  if (r.prefix.every((word, j) => argv[j] === word)) {
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(r.exit || 0);
  }
}
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

export function readCliLog(home) {
  try {
    return readFileSync(path.join(home, "cli.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** A Selection for a catalog id on `platform`. */
export function selection(platform, id, { bin = null, publicId = id, label } = {}) {
  const spec = harness(id);
  return { id, publicId, spec, bin, label: label || spec.label, paths: resolveHarnessPaths(platform, spec) };
}

/**
 * A context on the running OS over a fresh temp home. `clis`: {name: responses}.
 * Returns { ctx, home, bin, out, platform, cleanup }.
 */
export function linuxCtx(t, { clis = {}, confirmed = true } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "ov-host-steps-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, responses] of Object.entries(clis)) fakeCli(bin, name, responses);
  const platform = createPlatform({
    os: process.platform === "win32" ? "linux" : process.platform,
    env: {
      HOME: home, USERPROFILE: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      FAKE_CLI_LOG: path.join(home, "cli.log"),
    },
  });
  const { out, io } = captureIo();
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES };
  const ctx = createContext({ platform, io, bundle, state: { sourceMode: "dev" }, now: () => new Date(2026, 11, 4, 9, 8, 7) });
  if (confirmed) ctx.confirm();
  return { ctx, home, bin, out, platform };
}

/**
 * A fake child_process.spawn. `respond({command, args, input})` returns
 * `{stdout, stderr, status}`; every call is kept in `calls`.
 */
function fakeSpawn(respond = () => ({})) {
  const calls = [];
  const listeners = () => {
    const handlers = {};
    return { handlers, on(event, fn) { (handlers[event] ||= []).push(fn); return this; } };
  };
  const spawn = (command, args, options) => {
    const call = { command, args, options, input: "" };
    calls.push(call);
    const child = listeners();
    child.stdout = listeners();
    child.stderr = listeners();
    child.kill = () => {};
    child.stdin = {
      on() { return this; },
      end(input) {
        call.input = input ?? "";
        const answer = respond(call) || {};
        setImmediate(() => {
          for (const fn of child.stdout.handlers.data || []) fn(answer.stdout || "");
          for (const fn of child.stderr.handlers.data || []) fn(answer.stderr || "");
          for (const fn of child.handlers.close || []) fn(answer.status ?? 0);
        });
      },
    };
    return child;
  };
  return { spawn, calls };
}

/**
 * A win32 context over memoryProbe: `files` exist (absolute win32 paths),
 * spawn answers through `respond`. Writes are not expected (no confirm by default).
 */
export function win32Ctx({ home = WIN_HOME, files = [], dirs = [], env = {}, respond, state = {}, options = {}, confirmed = false, extra = {} } = {}) {
  const probe = memoryProbe({ files, dirs, caseInsensitive: true, pathFlavour: path.win32 });
  const platform = createPlatform({
    os: "win32",
    env: {
      USERPROFILE: home, APPDATA: `${home}\\AppData\\Roaming`, LOCALAPPDATA: `${home}\\AppData\\Local`,
      PATH: `C:\\Program Files\\nodejs;${home}\\AppData\\Roaming\\npm;C:\\Windows\\System32`, PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "C:\\Windows", ...env,
    },
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    probe,
  });
  const { out, io } = captureIo();
  const fake = fakeSpawn(respond);
  const knownLocations = knownLocationsFor(platform);
  const bundleRoot = path.win32.join(platform.ovHome, "memory-plugin-marketplace");
  const bundle = { mode: "archive", root: null, plannedRoot: bundleRoot, ensure: async () => bundleRoot };
  const ctx = createContext({
    platform, lang: "en", io, bundle, spawnImpl: fake.spawn, knownLocations,
    state: { sourceMode: "archive", ...state }, options,
  });
  Object.assign(ctx, extra);
  if (confirmed) ctx.confirm();
  return { ctx, platform, out, calls: fake.calls, bundleRoot };
}
