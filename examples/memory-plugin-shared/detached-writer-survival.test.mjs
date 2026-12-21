/**
 * Windows only: the detached writer's request arrives after the hook process
 * has exited.
 *
 * A write-stage hook answers its host, hands the payload to a detached copy of
 * itself and exits (lib/async-writer.mjs). On Windows that copy stays in the
 * hook's job object: Node sets DETACHED_PROCESS but has no breakaway flag
 * (libuv src/win/process.c). So survival depends on how the host treats the
 * job when the hook exits:
 *   - a plain Node/libuv parent: the worker outlives it;
 *   - Codex: the hook runs in a job with KILL_ON_JOB_CLOSE | BREAKAWAY_OK, and
 *     on a clean exit Codex clears KILL_ON_JOB_CLOSE before closing the job
 *     (codex-rs hooks/src/engine/command_runner.rs `preserve_descendants`,
 *     utils/pty/src/win/job.rs), so the worker survives;
 *   - a host that closes a KILL_ON_JOB_CLOSE job as is: the worker dies with
 *     it, and nothing reaches the server after the close. That is the case
 *     OPENVIKING_WRITE_PATH_ASYNC=0 exists for.
 * The job is built with a small C# P/Invoke helper loaded by Windows
 * PowerShell 5.1, the shell every Windows machine has.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { homeEnv } from "./test-home.mjs";
import { expectExit, readRequestBody, runHookScript, withMockOpenViking, writeCredentialFiles, writeJson } from "./testing/support.mjs";

const SKIP = process.platform !== "win32" && "job objects and detached-process semantics exist only on Windows";
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..", "agent-hook-plugin");
const HOOK = join(PLUGIN, "scripts", "hook.mjs");
const TRANSCRIPT = join(PLUGIN, "hosts", "qoder", "fixtures", "tooluse.jsonl");

const KILL_ON_JOB_CLOSE = 0x2000;
const BREAKAWAY_OK = 0x800;

// Starts node with the hook in a new job, feeds stdin only after the process
// is in the job (the hook spawns its worker after stdin ends), waits for the
// hook to exit, optionally clears KILL_ON_JOB_CLOSE the way Codex does, closes
// the job and prints the close time in Unix milliseconds.
const JOB_RUNNER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OvJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct BasicLimit {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IoCounters { public ulong R; public ulong W; public ulong O; public ulong RB; public ulong WB; public ulong OB; }
  [StructLayout(LayoutKind.Sequential)]
  public struct ExtendedLimit {
    public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  public static IntPtr Create(uint flags) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    SetFlags(job, flags);
    return job;
  }
  public static void SetFlags(IntPtr job, uint flags) {
    ExtendedLimit info = new ExtendedLimit();
    info.Basic.LimitFlags = flags;
    // 9 = JobObjectExtendedLimitInformation
    if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimit)))) throw new System.ComponentModel.Win32Exception();
  }
  public static void Assign(IntPtr job, IntPtr process) {
    if (!AssignProcessToJobObject(job, process)) throw new System.ComponentModel.Win32Exception();
  }
  public static void Close(IntPtr job) { CloseHandle(job); }
}
'@
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $env:OV_JOB_NODE
$psi.Arguments = $env:OV_JOB_ARGS
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.CreateNoWindow = $true
$job = [OvJob]::Create([uint32]$env:OV_JOB_FLAGS)
$p = [System.Diagnostics.Process]::Start($psi)
[OvJob]::Assign($job, $p.Handle)
$bytes = [System.IO.File]::ReadAllBytes($env:OV_JOB_INPUT)
$p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
$p.StandardInput.Close()
$null = $p.StandardOutput.ReadToEnd()
$readAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$p.WaitForExit()
$exitAt = ([DateTimeOffset]$p.ExitTime.ToUniversalTime()).ToUnixTimeMilliseconds()
if ($env:OV_JOB_PRESERVE -eq '1') { [OvJob]::SetFlags($job, [uint32]$env:OV_JOB_PRESERVE_FLAGS) }
[OvJob]::Close($job)
$closedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
# A file, not stdout: see runInJob. The first line is for failure messages.
[IO.File]::WriteAllLines($env:OV_JOB_OUT, [string[]]@("hook exited at $exitAt; its stdout reached EOF at $readAt", "$closedAt"))
exit $p.ExitCode
`;

function encoded(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

// Resolves on the runner's exit and reads its report from a file. Its stdout
// does not end at its exit: .NET starts node with every inheritable handle of
// the runner, including that stdout, and the hook's detached worker inherits
// them again, so the pipe stays open until the worker ends. Waiting for it
// would time the lock release after the worker gave up.
function runInJob({ input, env, flags, preserve }) {
  const inputFile = join(env.OPENVIKING_STATE_DIR, "..", "payload.json");
  const outFile = join(env.OPENVIKING_STATE_DIR, "..", "job-out.txt");
  writeFileSync(inputFile, JSON.stringify(input));
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(JOB_RUNNER)], {
      env: {
        ...process.env,
        ...env,
        OV_JOB_NODE: process.execPath,
        OV_JOB_ARGS: `"${HOOK}" stop qoder`,
        OV_JOB_INPUT: inputFile,
        OV_JOB_OUT: outFile,
        OV_JOB_FLAGS: String(flags),
        OV_JOB_PRESERVE: preserve ? "1" : "0",
        OV_JOB_PRESERVE_FLAGS: String(flags & ~KILL_ON_JOB_CLOSE),
      },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => {
      let report = "";
      try { report = readFileSync(outFile, "utf8"); } catch {}
      resolve({ code, stdout: report || stdout, stderr, closedAt: Number(report.trim().split(/\r?\n/u).pop()) });
    });
  });
}

async function withWriter(t, fn) {
  const files = await writeCredentialFiles("ov-survival-", { ovcli: { url: "http://127.0.0.1:9", api_key: "k" }, ov: {} });
  // The worker may still hold its state files when the test ends.
  // The promise form: rmSync does not retry EBUSY on the first rmdir of a directory a worker still holds.
  t.after(() => rm(files.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const transcript = join(files.dir, "session.jsonl");
  copyFileSync(TRANSCRIPT, transcript);
  const batches = [];
  await withMockOpenViking(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const body = await readRequestBody(req);
    if (path.endsWith("/messages/batch")) batches.push({ at: Date.now(), body });
    writeJson(res, { status: "ok", result: {} });
  }, (url) => fn({
    batches,
    input: { session_id: "s1", cwd: files.dir, transcript_path: transcript },
    env: {
      ...files.env,
      ...homeEnv(files.dir),
      OPENVIKING_URL: url,
      OPENVIKING_HOOK_STATE_DIR: join(files.dir, "hook-state"),
      OPENVIKING_PENDING_DIR: join(files.dir, "pending"),
      OPENVIKING_STATE_DIR: join(files.dir, "state"),
    },
  }));
}

// Holds the session lock the worker's capture takes (statePath + ".lock" in
// lib/agent-hook-runtime.mjs), so nothing can be sent before `releaseLock`. A
// turn-end capture waits LOCK_WAIT_MS (5 s, lib/flow/capture.mjs) for it, so a
// worker still alive at the release sends right after it, and one killed with
// the job never does.
function holdLock(env) {
  const lock = join(env.OPENVIKING_HOOK_STATE_DIR, "qoder", "s1.json.lock");
  mkdirSync(lock, { recursive: true });
  return lock;
}

// Releases the lock well after the job close has taken effect.
async function releaseLock(lock, closedAt) {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, closedAt + 1_500 - Date.now())));
  rmSync(lock, { recursive: true, force: true });
  return Date.now();
}

async function waitFor(predicate, ms) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return predicate();
}

test("the worker's write arrives after a plain Node parent has exited", { skip: SKIP }, async (t) => {
  await withWriter(t, async ({ batches, input, env }) => {
    // The hook answers (nothing, for qoder's stop) and exits; the turn is the
    // worker's to send. Held so a hook that sent it itself would give up instead.
    const lock = holdLock(env);
    const result = expectExit(await runHookScript(HOOK, { argv: ["stop", "qoder"], input, env, inheritOpenVikingEnv: false }));
    rmSync(lock, { recursive: true, force: true });
    assert.equal(result.stdout, "");
    assert.ok(await waitFor(() => batches.length > 0, 15_000), "the detached worker never sent the turn");
    assert.equal(batches[0].body.messages.length, 3);
  });
});

test("the worker survives a job whose kill-on-close is cleared before close, as Codex does", { skip: SKIP }, async (t) => {
  await withWriter(t, async ({ batches, input, env }) => {
    // Held the same way as below, so this case also shows that a worker alive
    // at the release does send: the kill-on-close case's empty result means
    // the worker died, not that the lock hid its send.
    const lock = holdLock(env);
    const run = await runInJob({ input, env, flags: KILL_ON_JOB_CLOSE | BREAKAWAY_OK, preserve: true });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(Number.isFinite(run.closedAt), run.stdout);
    const released = await releaseLock(lock, run.closedAt);
    assert.ok(await waitFor(() => batches.length > 0, 15_000),
      `the worker died with the hook's job (${run.stdout.trim().split(/\r?\n/u).join("; ")}; lock released at ${released})`);
    assert.equal(batches[0].body.messages.length, 3);
  });
});

test("a kill-on-close job closed as is ends the worker: nothing arrives after the close", { skip: SKIP }, async (t) => {
  await withWriter(t, async ({ batches, input, env }) => {
    // The worker cannot send before the release, so a send at all means it
    // outlived the close.
    const lock = holdLock(env);
    const run = await runInJob({ input, env, flags: KILL_ON_JOB_CLOSE | BREAKAWAY_OK, preserve: false });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(Number.isFinite(run.closedAt), run.stdout);
    await releaseLock(lock, run.closedAt);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.deepEqual(batches, []);
  });
});
