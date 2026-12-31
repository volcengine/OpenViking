// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hostPlatformId, spawn, supportsPosixSignals } from '../../../daemon/src/platform/index.mjs';

const SOURCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SSH_HOST = /^[a-z0-9][a-z0-9_.-]{0,252}$/i;
const INSTANCE_ROUTE = /^\/instances(?:\/[a-z][a-z0-9-]{0,31}\/(?:conversation|activity|logs|openviking(?:\/(?:input-memory|soul|archives\/(?:mail|meetings)))?|quality|review-case|review-inbox|review-flow|tasks(?:\/t\d{1,6}(?:\/session)?)?))?$/;
const MAX_BODY = 16 * 1024 * 1024;
const error = (status, code) => ({ status, body: { error: code } });

function sshFailure(detail) {
  if (/host key verification failed|host identification has changed|no .*host key is known/i.test(detail)) return 'remote_host_key';
  if (/permission denied \(gssapi-with-mic\)/i.test(detail)) return 'remote_ssh_kerberos';
  if (/permission denied|unprotected private key|bad permissions/i.test(detail)) return 'remote_ssh_auth';
  if (/connection timed out|operation timed out|connection refused|no route to host|network is unreachable|could not resolve hostname/i.test(detail)) return 'remote_ssh_network';
  if (/administratively prohibited|port forwarding is disabled/i.test(detail)) return 'remote_ssh_forwarding';
  return 'remote_ssh_failed';
}

function readSources(file) {
  try {
    const { sources } = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(sources)) return null;
    const entries = new Map();
    for (const source of sources) {
      const { id, label, sshHost, sshConfigFile, port = 3737, apiKeyEnv } = source;
      if (typeof id !== 'string' || !SOURCE_ID.test(id) || id === 'local' || entries.has(id)
        || typeof label !== 'string' || !label.trim() || label.length > 80
        || typeof sshHost !== 'string' || !SSH_HOST.test(sshHost)
        || !Number.isInteger(port) || port < 1 || port > 65535
        || (sshConfigFile !== undefined && (typeof sshConfigFile !== 'string' || !path.isAbsolute(sshConfigFile)))
        || (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)))) return null;
      entries.set(id, { id, label, sshHost, sshConfigFile, port, apiKeyEnv });
    }
    return entries;
  } catch (err) {
    return err.code === 'ENOENT' ? new Map() : null;
  }
}

function saveSources(file, entries) {
  const parent = path.dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(parent, '.sources-'));
  try {
    const temporary = path.join(dir, 'sources.json');
    writeFileSync(temporary, JSON.stringify({ sources: [...entries.values()] }, null, 2) + '\n', { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const publicSources = (entries) => ({ sources: [...entries.values()].map(({ id, label }) => ({ id, label })) });

function addSource(entries, body) {
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  const sshHost = typeof body?.sshHost === 'string' ? body.sshHost.trim() : '';
  const port = body?.port ?? 3737;
  if (!label || label.length > 80 || !SSH_HOST.test(sshHost) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const base = sshHost.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const name = /^[a-z]/.test(base) ? base.slice(0, 23) : `ssh-${base.slice(0, 19)}`;
  let id = name;
  for (let suffix = 2; entries.has(id) || id === 'local'; suffix += 1) id = `${name}-${suffix}`;
  return { id, label, sshHost, port };
}

async function openTunnel(source, env, spawnSsh, entry) {
  // StreamLocal forwarding avoids claiming a public or shared local TCP port.
  // The shorter temporary path fits OpenSSH's Unix socket length limit on macOS.
  const dir = mkdtempSync(path.join(hostPlatformId.startsWith('darwin-') ? '/tmp' : tmpdir(), 'vika-ssh-'));
  const socket = path.join(dir, 'console');
  const args = [
    ...(source.sshConfigFile ? ['-F', source.sshConfigFile] : []),
    '-nNT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no',
    '-L', `${socket}:127.0.0.1:${source.port}`, source.sshHost,
  ];
  let failed = null;
  let detail = '';
  let closed = false;
  const child = spawnSsh('ssh', args, { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  entry.stop = () => {
    closed = true;
    child.kill();
  };
  child.stderr.on('data', (chunk) => { if (detail.length < 2048) detail += chunk.toString().slice(0, 2048 - detail.length); });
  child.once('error', (err) => { failed = err.code === 'ENOENT' ? 'remote_ssh_missing' : 'remote_ssh_failed'; });
  child.once('close', () => {
    closed = true;
    rmSync(dir, { recursive: true, force: true });
    failed ??= sshFailure(detail);
    entry.dead = true;
  });
  const deadline = Date.now() + 12_000;
  while (!failed && !closed && Date.now() < deadline) {
    if (existsSync(socket)) return socket;
    await delay(50);
  }
  if (!closed) entry.stop();
  throw new Error(failed ?? 'remote_ssh_timeout');
}

function requestRemote(socketPath, source, pathname, search, token) {
  return new Promise((resolve) => {
    const request = http.get({
      socketPath, path: '/api' + pathname + search, agent: false,
      headers: { host: `127.0.0.1:${source.port}`, accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          resolve(error(502, 'remote_response_too_large'));
          request.destroy();
        } else chunks.push(chunk);
      });
      response.on('error', () => resolve(error(502, 'remote_console_unreachable')));
      response.on('end', () => {
        if ([401, 403].includes(response.statusCode)) return resolve(error(502, 'remote_console_auth'));
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
          return resolve(error(502, 'remote_console_invalid'));
        }
        if (/\/review-(?:case|inbox|flow)$/.test(pathname) && response.statusCode === 404 && body?.error === 'not_found') {
          return resolve(error(404, 'remote_review_unavailable'));
        }
        if (!body || typeof body !== 'object' || (pathname === '/instances' && response.statusCode === 200 && !Array.isArray(body.instances))) {
          return resolve(error(502, 'remote_console_invalid'));
        }
        resolve({ status: response.statusCode, body });
      });
    });
    const timeout = setTimeout(() => request.destroy(), 10_000);
    request.once('close', () => clearTimeout(timeout));
    request.once('error', () => resolve(error(502, 'remote_console_unreachable')));
  });
}

async function readLegacyActivity(socket, source, instance, query, token) {
  const params = new URLSearchParams({ instance, limit: '100' });
  const before = query.get('before');
  const after = query.get('after');
  if (query.has('seq') || query.has('input')) return error(404, 'remote_activity_focus_unavailable');
  if ((before && after) || [before, after].some((id) => id !== null && !/^[1-9]\d{0,15}$/.test(id))) {
    return error(400, 'invalid_query');
  }
  if (before) params.set('before', before);
  if (after) params.set('after', after);
  const result = await requestRemote(socket, source, '/activity', `?${params}`, token);
  if (result.status !== 200) return result;
  const { activities, nextCursor } = result.body;
  if (!Array.isArray(activities)) return error(502, 'remote_console_invalid');
  return { status: 200, body: {
    activities: activities.map(({ metadata, createdAtMs, ...row }) => ({ ...row, detail: metadata ?? {}, at: createdAtMs }))
      .sort((a, b) => a.id - b.id),
    nextBefore: after ? null : nextCursor ?? null,
    focus: null,
  } };
}

async function readThroughTunnel(socket, entry, source, pathname, url, token) {
  if (pathname === '/instances') {
    const result = await requestRemote(socket, source, pathname, url.search, token);
    if (result.status === 200 && typeof result.body.defaultInstance === 'string' &&
      result.body.instances.every((instance) => typeof instance?.label === 'string' && !instance.displayName)) {
      entry.activityOnly = true;
      const { defaultInstance, instances } = result.body;
      return { status: 200, body: { activityOnly: true, instances: instances.map(({ id: instance, label }) => ({
        id: instance, displayName: label || instance, isDefault: defaultInstance === instance,
      })) } };
    }
    return result;
  }
  const instance = /^\/instances\/([a-z][a-z0-9-]{0,31})\/activity$/.exec(pathname)?.[1];
  if (entry.activityOnly) {
    if (!instance) return error(404, /\/review-(?:case|inbox|flow)$/.test(pathname) ? 'remote_review_unavailable' : 'remote_activity_only');
    return readLegacyActivity(socket, source, instance, url.searchParams, token);
  }
  const result = await requestRemote(socket, source, pathname, url.search, token);
  if (instance && !url.searchParams.has('seq') && result.status === 404 && result.body.error === 'not_found') {
    // A browser can still be polling when a tunnel is re-established.
    const legacy = await readLegacyActivity(socket, source, instance, url.searchParams, token);
    if (legacy.status !== 404) {
      if (legacy.status === 200) entry.activityOnly = true;
      return legacy;
    }
  }
  if (result.status === 200 && typeof result.body?.writable === 'boolean') {
    result.body.writable = false;
  }
  return result;
}

export function createRemoteSources({ file, env, spawnSsh = spawn, idleTimeoutMs = 5 * 60_000, canTunnel = supportsPosixSignals }) {
  const tunnels = new Map();

  function closeTunnel(id) {
    const entry = tunnels.get(id);
    if (!entry) return;
    tunnels.delete(id);
    clearTimeout(entry.idle);
    entry.stop?.();
  }

  function tunnelFor(source) {
    const identity = JSON.stringify(source);
    const old = tunnels.get(source.id);
    if (old?.identity === identity && !old.dead) return old;
    closeTunnel(source.id);
    const entry = { identity, dead: false, pending: 0 };
    entry.ready = openTunnel(source, env, spawnSsh, entry).catch((err) => {
      if (tunnels.get(source.id) === entry) tunnels.delete(source.id);
      throw err;
    });
    tunnels.set(source.id, entry);
    return entry;
  }

  return {
    async handle(url, { method = 'GET', body } = {}) {
      const entries = readSources(file);
      if (!entries) return error(503, 'remote_config_invalid');
      for (const id of tunnels.keys()) {
        if (!entries.has(id)) closeTunnel(id);
      }
      if (method === 'POST') {
        if (url.pathname === '/api/sources') {
          // A Console that cannot open a local forwarding socket would save a
          // source that fails on every read: refuse it where it is added.
          if (!canTunnel) return error(501, 'remote_ssh_platform');
          const source = addSource(entries, body);
          if (!source) return error(400, 'invalid_remote_source');
          entries.set(source.id, source);
          saveSources(file, entries);
          return { status: 201, body: { id: source.id, ...publicSources(entries) } };
        }
        const id = /^\/api\/sources\/([a-z][a-z0-9-]{0,31})\/delete$/.exec(url.pathname)?.[1];
        if (!id || !entries.delete(id)) return error(404, 'remote_source_not_found');
        saveSources(file, entries);
        closeTunnel(id);
        return { status: 200, body: publicSources(entries) };
      }
      if (url.pathname === '/api/sources') {
        return { status: 200, body: publicSources(entries) };
      }
      const [, id, pathname] = /^\/api\/sources\/([a-z][a-z0-9-]{0,31})(\/.*)$/.exec(url.pathname) ?? [];
      if (!pathname || !INSTANCE_ROUTE.test(pathname)) return error(404, 'not_found');
      const source = entries.get(id);
      if (!source) return error(404, 'remote_source_not_found');
      if (!canTunnel) return error(501, 'remote_ssh_platform');
      const token = source.apiKeyEnv ? env[source.apiKeyEnv] : null;
      if (source.apiKeyEnv && (!token || !/^[!-~]+$/.test(token))) return error(502, 'remote_console_auth');
      const entry = tunnelFor(source);
      clearTimeout(entry.idle);
      entry.pending += 1;
      try {
        let socket;
        try { socket = await entry.ready; } catch (err) {
          return error(502, /^remote_ssh_|^remote_host_key$/.test(err.message) ? err.message : 'remote_ssh_failed');
        }
        if (tunnels.get(id) !== entry) return error(404, 'remote_source_not_found');
        return await readThroughTunnel(socket, entry, source, pathname, url, token);
      } finally {
        entry.pending -= 1;
        if (!entry.pending && tunnels.get(id) === entry) {
          entry.idle = setTimeout(() => closeTunnel(id), idleTimeoutMs).unref();
        }
      }
    },
    close() {
      for (const id of tunnels.keys()) closeTunnel(id);
    },
  };
}
