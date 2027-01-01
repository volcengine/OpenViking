// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { WINDOWS_CODEX_APP, codexAppCommand, codexAppReplacement } from '../platform/codex-app.mjs';
import { redactSensitive, safeError as safe } from '../logger.mjs';
import {
  spawn as platformSpawn,
  spawnDetached,
  terminateProcessTree as platformTerminateProcessTree,
} from '../platform/index.mjs';

const TERMINATE_GRACE_MS = 3_000;
const STDERR_LINE_CHARS = 3_000;
// What a start that fails keeps of the child's stderr, and how much of it the
// error carries.
const STARTUP_STDERR_CHARS = 8_192;
const STARTUP_DIAGNOSTIC_CHARS = 2_000;
const PROBE_OUTPUT_CHARS = 5_000_000;

// One run of a CLI to its exit, for what a driver checks before it launches
// the long-lived process (`preflight`): resolves { stdout, stderr } of an exit
// with code 0, rejects otherwise, on a timeout and on output past the bound.
export function probeProcess({
  runtime, cwd, command, args, env, startTimeoutMs,
  spawn = platformSpawn, terminateProcessTree = platformTerminateProcessTree,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, detached: spawnDetached, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = { stdout: '', stderr: '' };
    // Why the run was killed, when it was.
    let fault = null;
    const timer = setTimeout(() => {
      fault = new Error(`${runtime} preflight timed out: ${args.join(' ')}`);
      terminateProcessTree(child, 'SIGKILL');
    }, startTimeoutMs);
    timer.unref();
    for (const stream of ['stdout', 'stderr']) {
      child[stream].setEncoding('utf8');
      child[stream].on('data', (chunk) => {
        output[stream] += chunk;
        if (fault || output[stream].length <= PROBE_OUTPUT_CHARS) return;
        fault = new Error(`${runtime} preflight ${stream} exceeded local limit`);
        terminateProcessTree(child, 'SIGKILL');
      });
    }
    const settle = (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(output);
    };
    child.once('error', settle);
    child.once('exit', (code) => settle(fault ?? (code === 0
      ? null
      : new Error(`${runtime} preflight failed: ${safe(output.stderr || output.stdout || `exit ${code}`)}`))));
  });
}

// One child process of a coding-agent CLI, from launch to exit. It knows the
// process, not the protocol: its owner gets the stdout chunks, writes frames,
// and is told once when a process that had started is gone.
//
// States: `new`, then `starting` (spawned, the owner's handshake running),
// `running`, `ended`. An ended process reports nothing more, so its owner
// never has to tell a late event of this process from one of the next.
export class RuntimeProcess {
  constructor({
    runtime, logger, cwd, onStdout, onExit, startTimeoutMs, startStabilityMs,
    spawn = platformSpawn, terminateProcessTree = platformTerminateProcessTree,
  }) {
    this.runtime = runtime;
    this.logger = logger;
    this.cwd = cwd;
    this.onStdout = onStdout;
    this.onExit = onExit;
    this.startTimeoutMs = startTimeoutMs;
    this.startStabilityMs = startStabilityMs;
    this.spawn = spawn;
    this.terminateProcessTree = terminateProcessTree;
    this.state = 'new';
    this.child = null;
    this.dir = null;
    this.failStart = null;
    this.fault = null;
    this.startupStderr = '';
    this.stderrLine = '';
  }

  get starting() { return this.state === 'starting'; }

  get running() { return this.state === 'running'; }

  // `launch(dir)` returns { command, args, env } and may write the files the
  // command line points at into `dir`: a directory of this process alone
  // (mkdtemp makes it 0700), removed when the process ends. `handshake()` is
  // the owner's protocol start; it runs as soon as the child is spawned.
  //
  // Resolves when the handshake is done and the child then stayed up for the
  // stability window: a bad config or model fails the start, before authority
  // is handed to this runtime, instead of killing the first real turn. Until
  // then an exit, a spawn error, a handshake error or the start timeout
  // rejects, with the child killed and the directory removed.
  async start(launch, handshake) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `superagent-${this.runtime}-`));
    try {
      const { command, args, env } = launch(this.dir);
      const desktop = this.runtime === 'codex' && command === WINDOWS_CODEX_APP;
      const file = desktop ? await codexAppCommand({ force: true }) : command;
      if (this.state === 'ended') throw new Error(this.runtime + ' stopped during startup');
      const options = { cwd: this.cwd, env, shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'] };
      this.child = this.spawn(file, args, options);
      const pending = desktop && codexAppReplacement(this.child, file, this.cwd);
      if (pending) {
        const next = await pending;
        if (this.state === 'ended') throw new Error(this.runtime + ' stopped during startup');
        if (next) this.child = this.spawn(next, args, options);
      }
    } catch (error) {
      this.state = 'ended';
      this._removeDir();
      throw error;
    }
    return new Promise((resolve, reject) => {
      this.state = 'starting';
      let stabilityTimer = null;
      const startTimer = setTimeout(
        () => this.failStart(new Error(`${this.runtime} start timed out`)),
        this.startTimeoutMs,
      );
      startTimer.unref();
      this.failStart = (error) => {
        if (this.state !== 'starting') return;
        this.state = 'ended';
        clearTimeout(startTimer);
        clearTimeout(stabilityTimer);
        this.terminateProcessTree(this.child, 'SIGKILL');
        this._removeDir();
        reject(error);
      };
      this._wire(this.child);
      // Called here, not a tick later: the first frame is written before
      // start() returns.
      (async () => handshake())().then(() => {
        stabilityTimer = setTimeout(() => {
          if (this.state !== 'starting') return;
          this.state = 'running';
          clearTimeout(startTimer);
          resolve();
        }, this.startStabilityMs);
      }, this.failStart);
    });
  }

  _wire(child) {
    child.stdin.on('error', (error) => {
      if (this.state !== 'ended') this.logger.warn(`${this.runtime}_stdin_error`, { error: safe(error) });
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.state !== 'ended') this.onStdout(chunk);
    });
    child.stderr.on('data', (chunk) => this._onStderr(chunk));
    // A command that cannot be spawned emits `error` and never `exit`.
    child.once('error', (error) => this._childGone(null, null, error));
    child.once('exit', (code, signal) => this._childGone(code, signal, null));
  }

  _childGone(code, signal, error) {
    if (this.state === 'starting') {
      const failure = error ?? new Error(`${this.runtime} exited during startup (code ${code}, signal ${signal})`);
      const diagnostic = this._startupDiagnostic();
      if (!error && diagnostic) failure.message += `; stderr: ${diagnostic}`;
      this.failStart(failure);
      return;
    }
    if (this.state !== 'running') return;
    this.state = 'ended';
    // The process group can outlive its leader: what the child started goes too.
    this.terminateProcessTree(this.child, 'SIGKILL');
    this._removeDir();
    this.onExit({ code, signal, error: error ?? this.fault });
  }

  // stderr is diagnostics only: line by line at debug level, and how it
  // began in the error of a start that fails. The beginning, not a tail that
  // could lose the key before a secret.
  _onStderr(chunk) {
    if (this.state === 'starting') {
      this.startupStderr += chunk.slice(0, Math.max(0, STARTUP_STDERR_CHARS - this.startupStderr.length));
    }
    const lines = (this.stderrLine + chunk).split('\n');
    // A line that never ends is not kept.
    this.stderrLine = lines.pop().slice(-STDERR_LINE_CHARS);
    for (const line of lines) {
      if (line.trim()) this.logger.debug(`${this.runtime}_stderr`, { detail: safe(line.slice(0, 500)) });
    }
  }

  // Redacted once the chunks are assembled, so a token split across two
  // writes stays hidden.
  _startupDiagnostic() {
    return redactSensitive(stripVTControlCharacters(this.startupStderr))
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, STARTUP_DIAGNOSTIC_CHARS);
  }

  // One encoded frame for the child's stdin.
  write(text) {
    if (this.state === 'ended' || !this.child.stdin.writable) throw new Error(`${this.runtime} is disconnected`);
    this.child.stdin.write(text);
  }

  // The owner cannot use what the child sends (a frame over the bound): no
  // grace, and the exit report, or the failed start, carries the reason.
  kill(error) {
    if (this.state === 'starting') {
      this.failStart(error);
      return;
    }
    this.fault = error;
    this.terminateProcessTree(this.child, 'SIGKILL');
  }

  // The owner lets the process go, so no exit report follows: SIGTERM to the
  // tree, and SIGKILL if it is still there after the grace period.
  async terminate() {
    if (this.state === 'new') this.state = 'ended';
    if (this.state === 'starting') {
      this.failStart(new Error(`${this.runtime} stopped during startup`));
      return;
    }
    if (this.state !== 'running') return;
    this.state = 'ended';
    const child = this.child;
    await new Promise((resolve) => {
      const grace = setTimeout(resolve, TERMINATE_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(grace);
        resolve();
      });
      this.terminateProcessTree(child, 'SIGTERM');
    });
    if (child.exitCode === null) this.terminateProcessTree(child, 'SIGKILL');
    this._removeDir();
  }

  _removeDir() {
    // A leftover temp directory is not worth failing an exit or a stop for.
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
  }
}
