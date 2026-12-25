// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnDetached, terminateProcessTree } from '../platform/index.mjs';
import { sanitizeDshEnv, dshProfilePatchHash, dshCommand, DSH_TESTED } from '../dsh-runtime.mjs';
import { agentCliCommands } from '../agent-clis.mjs';
import { agentToolEnv } from '../actions/api.mjs';
import { dshSkillDirectories, dshHostHome } from '../dsh-config.mjs';
import { dshIsolationRows } from '../ov-isolation.mjs';
import { DshBridgeFramer } from '../dsh-bridge/framer.mjs';

const hosts = new Map();
const plugin = fileURLToPath(new URL('./plugin.mjs', import.meta.url));
const channel = fileURLToPath(new URL('./channel.mjs', import.meta.url));
const send = (stream, frame) => { if (!stream.destroyed) stream.write(`${JSON.stringify(frame)}\n`); };
// When the loader settles, DSH prints each plugin entry that did not activate
// as `<id> (<name>): <reason>` on stderr; the plugin itself reports a preset it
// could not register. Without these entries no channel can ever bind.
const HOST_LOAD_FAILURE = /^(?:(?:ovsa-host|ovsa-agent-presets) \(.+\): |OVSA preset activation failed: )\S/;
const HOST_LOAD_FAILURE_CHARS = 800;

// One daemon-owned host per instance. The loopback listener accepts one-use
// capabilities issued by trusted callers, never a model-supplied role/token.
export class DshHost {
  constructor(config, { spawnHost = spawn } = {}) {
    this.config = config;
    this.spawnHost = spawnHost;
    this.offers = new Map();
    this.clients = new Map();
    this.sockets = new Set();
    this.child = null;
    this.closed = false;
    this.server = net.createServer(socket => this.accept(socket));
    this.ready = new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.unref(); resolve(); });
    });
  }
  async prepare() { await this.ready; return this; }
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
  issue(spec, dir, worker = false, startupMs = this.config.dshStartTimeoutMs || 30000) {
    if (this.closed) throw new Error('DSH host is stopped');
    spec = { ...spec, skillDirs: dshSkillDirectories({ workspace: spec.cwd, dataDir: this.config.dataDir,
      mode: this.config.dshHomeMode, selected: this.config.dshSkillRoots, homeDir: dshHostHome() }) };
    const ticket = randomUUID();
    const file = path.join(dir, `dsh-channel-${ticket}.json`);
    const timer = setTimeout(() => { this.offers.delete(ticket); fs.rmSync(file, { force: true }); }, 60_000);
    timer.unref();
    this.offers.set(ticket, { spec, timer, file });
    fs.writeFileSync(file, JSON.stringify({ port: this.server.address().port, ticket, worker, startupMs }), { mode: 0o600 });
    return { command: process.execPath, args: [channel, file], env: this.environment() };
  }
  startHost() {
    if (this.child) return;
    const dir = path.join(this.config.dataDir, 'dsh', 'host');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const patch = path.join(dir, 'patch.json');
    const env = this.environment();
    fs.writeFileSync(patch, JSON.stringify([
      ...dshIsolationRows(env.DSH_HOME),
      { id: 'sdk-jsonrpc-server', disabled: true },
      { id: 'agent-preset-registry', disabled: true },
      { id: 'tool-plugin-manager', disabled: true },
      { id: 'schedule', disabled: true },
      // Alpha skill providers merge across scopes; remove host catalogs so
      // only each channel's explicitly selected roots reach its agent.
      ...['skill-filesystem', 'skill-office', 'creation-recommendations', 'plugin-recommendations'].map(id => ({ id, disabled: true })),
      { insert: [
        { id: 'ovsa-agent-presets', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'ovsa-router' } },
        { id: 'ovsa-host', name: plugin, config: { bindingDir: path.join(dir, 'sessions') } },
      ] },
    ]), { mode: 0o600 });
    this.profileReady = false;
    this.profileHash = dshProfilePatchHash(this.config);
    const launch = dshCommand({ bin: this.config.dshBin || 'dsh', patchPath: patch });
    const child = this.spawnHost(launch.command, launch.args, {
      cwd: this.config.workspace, env,
      shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    // Only the private pipe carries per-session authorities; none is global env.
    child.stdin.on('error', () => {});
    // Never forward plugin diagnostics containing caller data. Before the
    // first bind there is none, and the one line saying the OVSA plugin did
    // not load is the only reason a start could give; without it the channels
    // would wait out their whole startup budget.
    let partial = '';
    child.stderr.setEncoding?.('utf8');
    child.stderr.on('data', chunk => {
      if (this.child !== child || this.profileReady) { partial = ''; return; }
      const lines = (partial + chunk).split('\n');
      partial = lines.pop().slice(-HOST_LOAD_FAILURE_CHARS);
      const failure = lines.map(line => line.trim()).find(line => HOST_LOAD_FAILURE.test(line));
      if (failure) this.failHost(new Error(`DSH did not load the OVSA host plugin: ${failure.slice(0, HOST_LOAD_FAILURE_CHARS)} (tested DSH releases: ${DSH_TESTED.join(', ')})`), child);
    });
    const framer = new DshBridgeFramer({ onFrame: ({ text }) => {
      let message; try { message = JSON.parse(text); } catch { return; }
      const socket = this.clients.get(message.channel);
      if (message.frame?.method === 'host/bound' && !this.profileReady) {
        this.profileHash = dshProfilePatchHash(this.config); this.profileReady = true;
      }
      if (socket) send(socket, message.frame);
    }, onOversized: () => this.failHost(new Error('DSH host frame too large')) });
    child.stdout.on('data', data => framer.push(data));
    child.once('error', error => this.failHost(error, child));
    child.once('exit', (code, signal) => this.failHost(new Error(`DSH host exited (code ${code}, signal ${signal})`), child));
  }
  failHost(error, child = this.child) {
    if (!child || this.child !== child) return;
    this.child = null;
    // Until the first bind every client is still waiting for `host/bound`, and
    // its channel reports an error frame as the reason the start failed.
    const unbound = !this.profileReady;
    terminateProcessTree(child, 'SIGKILL');
    for (const socket of this.clients.values()) {
      if (unbound) { send(socket, { error: { message: error.message } }); socket.end(); } else socket.destroy();
    }
    this.clients.clear();
  }
  accept(socket) {
    this.sockets.add(socket);
    let id = null;
    const timeout = setTimeout(() => socket.destroy(), 5_000);
    const framer = new DshBridgeFramer({ onFrame: ({ text }) => {
      let frame; try { frame = JSON.parse(text); } catch { socket.destroy(); return; }
      if (!id) {
        const offer = this.offers.get(frame.ticket);
        if (!offer) { socket.destroy(); return; }
        clearTimeout(timeout); clearTimeout(offer.timer); this.offers.delete(frame.ticket);
        // Do not mutate an active host's composition. A new run after a model
        // settings change waits for old clients to leave rather than killing them.
        if (this.child && this.profileReady && this.profileHash !== dshProfilePatchHash(this.config)) {
          if (this.clients.size) { send(socket, { error: { message: 'DSH settings changed; finish active sessions before reconnecting' } }); socket.end(); return; }
          this.failHost(new Error('configuration changed'));
        }
        id = randomUUID();
        this.clients.set(id, socket);
        clearTimeout(this.idleTimer);
        try { this.startHost(); } catch { socket.destroy(); return; }
        send(this.child.stdin, { channel: id, method: 'bind', params: offer.spec });
        return;
      }
      if (this.child) send(this.child.stdin, { channel: id, frame });
    }, onOversized: () => socket.destroy() });
    socket.on('data', chunk => framer.push(chunk));
    socket.on('error', () => {});
    socket.once('close', () => {
      clearTimeout(timeout); this.sockets.delete(socket);
      if (!id || !this.clients.delete(id)) return;
      if (this.child) send(this.child.stdin, { channel: id, method: 'release' });
      if (!this.clients.size) {
        this.idleTimer = setTimeout(() => { if (!this.clients.size) this.failHost(new Error('idle')); }, 3_000);
        this.idleTimer.unref();
      }
    });
  }
  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const { timer, file } of this.offers.values()) { clearTimeout(timer); fs.rmSync(file, { force: true }); }
    this.offers.clear();
    this.failHost(new Error('shutdown'));
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }
}
export function dshHost(config, options) {
  const key = path.resolve(config.dataDir);
  if (!hosts.has(key) || hosts.get(key).closed) hosts.set(key, new DshHost(config, options));
  return hosts.get(key);
}
export async function closeDshHost(config) {
  const key = path.resolve(config.dataDir);
  await hosts.get(key)?.close(); hosts.delete(key);
}
