// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { codingShell, isNamedPipe, localSocketPath, spawn, spawnDetached, terminateProcessTree } from '../platform/index.mjs';
import { sanitizeDshEnv, dshProfilePatchHash, dshCommand, DSH_TESTED } from '../dsh-runtime.mjs';
import { agentCliCommands } from '../agent-clis.mjs';
import { agentToolEnv } from '../actions/api.mjs';
import { DEFAULT_WRITE_TOOLS } from '../actions/mcp.mjs';
import { isCompactTools } from '../actions/tools.mjs';
import { dshSkillDirectories, dshHostHome } from '../dsh-config.mjs';
import { safeError as safe } from '../logger.mjs';
import { PI_SHELL_DEFAULT_S, PI_SHELL_MAX_S } from '../pi-runtime.mjs';
import { ROUTER_SHELL_LIMIT_S } from '../router-tool-budget.mjs';
import { JsonRpcPeer } from '../runtime/jsonrpc-peer.mjs';

const hosts = new Map();
export const DSH_MAX_FRAME_BYTES = 16_000_000;
const START_TIMEOUT_MS = 30_000;
const REGISTER_TIMEOUT_MS = 15_000;
const IDLE_MS = 3_000;
// How long a host that is asked to leave may take to release what it holds.
const RETIRE_MS = 2_000;
const STDERR_LINE_CHARS = 3_000;
const STDERR_TAIL_LINES = 20;
// When the loader settles, DSH prints each plugin entry that did not activate
// as `<id> (<name>): <reason>` on stderr, and before it one that is not for
// this DSH release (`engines.dsh`). Without this one no session can open.
const HOST_LOAD_FAILURE = /^(?:ovsa-host \(.+\): |dsh: disabling profile plugin row "ovsa-host": )\S/;
const HOST_LOAD_FAILURE_CHARS = 800;
const SHELL_LIMITS = Object.freeze({
  routerMs: ROUTER_SHELL_LIMIT_S * 1_000, workerDefaultMs: PI_SHELL_DEFAULT_S * 1_000, workerMaxMs: PI_SHELL_MAX_S * 1_000,
});

function connectSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once('error', reject);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
  });
}

// The one DSH process of an instance (packages/dsh-plugin is what runs in it),
// shared by the router and every worker. It starts with the first session and
// ends when none is left. The daemon tells it over its stdin what a session is;
// the session then connects to the host's socket with a one-use token. No token
// or authority is written to a file, an argument or an environment, and a
// connection never says itself what it may do.
export class DshHost {
  constructor(config, { spawnHost = spawn, logger = null } = {}) {
    this.config = config;
    this.spawnHost = spawnHost;
    this.logger = logger;
    this.clients = new Set();
    // Sessions between asking for a connection and having it.
    this.opening = 0;
    // { child, peer, socketPath, ready, isReady, profileHash, failure }
    this.host = null;
    // The end of the last host that was asked to leave, while it takes.
    this.retiring = null;
    this.idleTimer = null;
    this.closed = false;
  }

  environment() {
    const env = sanitizeDshEnv(process.env, { ...this.config,
      profile: this.config.connectors?.includes('lark') ? this.config.profile : '',
      actions: agentToolEnv(this.config, ''),
      cliBins: agentCliCommands(this.config).map(({ bin }) => bin),
    });
    // No task or router authority may enter the shared process or its shells.
    for (const key of Object.keys(env)) if (/^PERSONAL_AGENT_/i.test(key)) delete env[key];
    return env;
  }

  activeClients(excluding = null) {
    let count = 0;
    for (const socket of this.clients) {
      if (socket !== excluding && !socket.destroyed) count += 1;
    }
    return count;
  }

  canReload(socket = null) {
    return this.opening === 0 && this.activeClients(socket) === 0;
  }

  // A connection for one session, and the token it binds with. `spec` says what
  // the session is: { role, preset, owner, policy, cwd, authority,
  // enforceRouterBudget }.
  async connect(spec, { timeoutMs = this.config.dshStartTimeoutMs || START_TIMEOUT_MS } = {}) {
    if (this.closed) throw new Error('DSH host is stopped');
    // Do not mutate an active host's composition. A new run after a model
    // settings change waits for old sessions to leave rather than killing them.
    if (this.host?.isReady && this.host.profileHash !== dshProfilePatchHash(this.config)) {
      if (this.activeClients() + this.opening === 0) this.retire(new Error('configuration changed'));
    }
    clearTimeout(this.idleTimer);
    this.opening += 1;
    let timer;
    try {
      // Both hosts would use one socket path and one DSH home.
      if (!this.host) await this.retiring;
      if (this.closed) throw new Error('DSH host is stopped');
      const host = this.host ?? this.start();
      await Promise.race([host.ready, new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error('DSH shared host startup timed out');
          // It has had at least this long. Left as it is, the next session
          // would wait for it too, and keep it from going idle.
          if (!host.isReady) this.end(error, host);
          reject(error);
        }, timeoutMs);
        timer.unref();
      })]);
      const token = randomUUID();
      await host.peer.request('host/register', { token, spec: this.sessionSpec(spec) }, REGISTER_TIMEOUT_MS);
      const socket = await connectSocket(host.socketPath);
      // Its owner listens too, but a host lost before it does must not take the
      // daemon with it.
      socket.on('error', () => {});
      if (this.host !== host) {
        socket.destroy();
        throw host.failure;
      }
      this.clients.add(socket);
      socket.once('close', () => { this.clients.delete(socket); this.settle(); });
      return { socket, token, profileHash: host.profileHash };
    } finally {
      clearTimeout(timer);
      this.opening -= 1;
      this.settle();
    }
  }

  sessionSpec(spec) {
    return {
      ...spec,
      skillDirs: dshSkillDirectories({ workspace: spec.cwd, dataDir: this.config.dataDir,
        mode: this.config.dshHomeMode, selected: this.config.dshSkillRoots, homeDir: dshHostHome() }),
      socketPath: this.config.actionSocketPath,
      createTaskCall: isCompactTools(this.config) ? 'task(action="create")' : 'task_create',
      subagentWithheldTools: DEFAULT_WRITE_TOOLS,
    };
  }

  start() {
    const launch = dshCommand({ bin: this.config.dshBin || 'dsh' });
    const env = this.environment();
    const child = this.spawnHost(launch.command, launch.args, {
      cwd: this.config.workspace, env, shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const peer = new JsonRpcPeer({
      label: 'dsh-host', idPrefix: 'host', maxFrameBytes: DSH_MAX_FRAME_BYTES, logger: this.logger,
      write: (text) => child.stdin.write(text),
      onOverflow: (error) => this.end(error, host),
    });
    const host = {
      child, peer, isReady: false, failure: null, stderr: [],
      // Beside actions.sock, and no longer than it: a socket path has a hard
      // limit of about a hundred bytes.
      socketPath: localSocketPath(this.config.dataDir, 'dsh'),
      profileHash: dshProfilePatchHash(this.config),
    };
    this.host = host;
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => peer.read(chunk));
    this.watchStderr(host);
    child.once('error', (error) => this.end(error, host));
    child.once('exit', (code, signal) => this.end(new Error(`DSH host exited (code ${code}, signal ${signal})`), host));
    host.ready = peer.request('host/listen', {
      socketPath: host.socketPath, bindingDir: path.join(this.config.dataDir, 'dsh', 'host', 'sessions'),
      shell: codingShell, shellLimits: SHELL_LIMITS,
    }, Infinity).then(() => {
      // On a fresh home the first start creates the profile.
      host.profileHash = dshProfilePatchHash(this.config);
      host.isReady = true;
    }, (error) => {
      this.end(error, host);
      throw host.failure ?? error;
    });
    // Whoever asked for the start may have given up on it already.
    host.ready.catch(() => {});
    return host;
  }

  // Until the host is ready, the one line that says the plugin did not load is
  // the only reason a start could give; without it every session would wait out
  // its startup budget. stderr is otherwise diagnostics: at debug level as it
  // comes, and its end with the report of a host that is lost.
  watchStderr(host) {
    let partial = '';
    host.child.stderr.setEncoding('utf8');
    host.child.stderr.on('data', (chunk) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop().slice(-STDERR_LINE_CHARS);
      for (const line of lines.map((text) => stripVTControlCharacters(text).trim()).filter(Boolean)) {
        const detail = safe(line.slice(0, 500));
        host.stderr = [...host.stderr, detail].slice(-STDERR_TAIL_LINES);
        this.logger?.debug('dsh_host_stderr', { detail });
        if (!host.isReady && HOST_LOAD_FAILURE.test(line)) {
          this.end(new Error(`DSH did not load the OVSA host plugin: ${line.slice(0, HOST_LOAD_FAILURE_CHARS)} (tested DSH releases: ${DSH_TESTED.join(', ')})`), host);
        }
      }
    });
  }

  // The host is over, with every session on it. Its process group goes too:
  // what a session started must not outlive it.
  end(error, host = this.host) {
    if (!host || this.host !== host) return;
    if (this.clients.size + this.opening > 0) {
      this.logger?.warn('dsh_host_lost', { error: safe(error), sessions: this.clients.size, stderr: host.stderr.join('\n') });
    }
    this.detach(error);
    terminateProcessTree(host.child, 'SIGKILL');
  }

  // The host is not needed any more: it is asked to release its sessions and
  // exit, and killed when it does not. One that never came up is not asked.
  retire(error) {
    const { host } = this;
    if (!host?.isReady) {
      this.end(error);
      return;
    }
    const left = new Promise((resolve) => {
      const grace = setTimeout(resolve, RETIRE_MS);
      host.child.once('exit', () => { clearTimeout(grace); resolve(); });
    });
    host.peer.request('shutdown', {}).catch(() => {});
    this.detach(error);
    const retiring = left.then(() => {
      // The group can outlive its leader.
      terminateProcessTree(host.child, 'SIGKILL');
      if (this.retiring === retiring) this.retiring = null;
    });
    this.retiring = retiring;
  }

  detach(error) {
    const { host } = this;
    this.host = null;
    host.failure = error;
    host.peer.close(error);
    for (const socket of this.clients) socket.destroy(error);
  }

  // With no session left the host goes, a moment later: the next worker turn
  // often follows at once.
  settle() {
    clearTimeout(this.idleTimer);
    if (!this.host || this.activeClients() + this.opening > 0) return;
    if (this.host.isReady && this.host.profileHash !== dshProfilePatchHash(this.config)) {
      this.retire(new Error('configuration changed'));
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.activeClients() + this.opening === 0) this.retire(new Error('idle'));
    }, IDLE_MS);
    this.idleTimer.unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    const { host } = this;
    this.retire(new Error('DSH host is stopped'));
    await this.retiring;
    // Killed, it could not remove its socket itself. A named pipe has no file.
    if (host && !isNamedPipe(host.socketPath)) fs.rmSync(host.socketPath, { force: true });
  }
}

export function dshHost(config, options = {}) {
  const key = path.resolve(config.dataDir);
  if (!hosts.has(key) || hosts.get(key).closed) hosts.set(key, new DshHost(config, options));
  const host = hosts.get(key);
  host.logger ??= options.logger ?? null;
  return host;
}

export async function closeDshHost(config) {
  const key = path.resolve(config.dataDir);
  await hosts.get(key)?.close(); hosts.delete(key);
}
