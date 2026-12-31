// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { redactSensitive, safeError as safe } from '../logger.mjs';
import {
  spawn as platformSpawn,
  spawnDetached,
  terminateProcessTree as platformTerminateProcessTree,
} from '../platform/index.mjs';
import { RuntimeTransport } from './runtime-transport.mjs';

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

// One child process of a coding-agent CLI, from launch to exit, as the
// transport of its session (runtime-transport.mjs).
export class RuntimeProcess extends RuntimeTransport {
  constructor({
    cwd, onStdout,
    spawn = platformSpawn, terminateProcessTree = platformTerminateProcessTree,
    ...options
  }) {
    super(options);
    this.cwd = cwd;
    this.onStdout = onStdout;
    this.spawn = spawn;
    this.terminateProcessTree = terminateProcessTree;
    this.child = null;
    this.dir = null;
    this.startupStderr = '';
    this.stderrLine = '';
  }

  // `launch(dir)` returns { command, args, env } and may write the files the
  // command line points at into `dir`: a directory of this process alone
  // (mkdtemp makes it 0700), removed when the process ends.
  _open(launch) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `superagent-${this.runtime}-`));
    const { command, args, env } = launch(this.dir);
    this.child = this.spawn(command, args, {
      cwd: this.cwd,
      env,
      shell: false,
      detached: spawnDetached,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._wire(this.child);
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
    this._gone({ code, signal, error });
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

  // The process group can outlive its leader: what the child started goes too.
  _abort() { this.terminateProcessTree(this.child, 'SIGKILL'); }

  // SIGTERM to the tree, and SIGKILL if it is still there after the grace period.
  async _close() {
    const { child } = this;
    await new Promise((resolve) => {
      const grace = setTimeout(resolve, TERMINATE_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(grace);
        resolve();
      });
      this.terminateProcessTree(child, 'SIGTERM');
    });
    if (child.exitCode === null) this.terminateProcessTree(child, 'SIGKILL');
  }

  _release() {
    // A leftover temp directory is not worth failing an exit or a stop for.
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
  }
}
