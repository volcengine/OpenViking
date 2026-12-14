// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's web server, next to the upgrade socket in the console
// process: /api/* is the JSON API (api.mjs), /ready the probe, and every other
// path a file of the frontend directory. The frontend is only files: point
// OV_SUPERAGENT_CONSOLE_PUBLIC_DIR at another build to replace it. GET, and
// POST with a JSON body for what the API changes: setup, the instance's
// service actions, and its DSH configuration.
//
// Without an API key the console listens on loopback and answers this machine
// only. With OV_SUPERAGENT_CONSOLE_API_KEY it listens on every interface
// (OV_SUPERAGENT_CONSOLE_HOST picks another address) and /api/* needs
// `Authorization: Bearer <key>`; the frontend's files and /ready stay open, so
// the page can load and ask for the key. Only a console with a key changes
// anything (setup, stopping or upgrading an instance): reading on loopback is
// what every user of the machine could do anyway, creating instances, typing
// their secrets and taking one down is not. The port is 3737 unless
// OV_SUPERAGENT_CONSOLE_PORT says otherwise, in the environment or in
// secrets.env, where `ovsa console auth --port` saves it.

import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleApi } from './api.mjs';
import { createRemoteSources } from './remote-sources.mjs';

const require = createRequire(import.meta.url);
const { DEFAULT_CONSOLE_PORT, consolePort, loadSecretsFile, resolveDeploymentManifestPath } = require('../../../../deployment-config.cjs');

export { DEFAULT_CONSOLE_PORT, consolePort };
const PUBLIC_DIR = fileURLToPath(new URL('../../console/', import.meta.url));

const HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store',
};

const JSON_TYPE = 'application/json; charset=utf-8';
const FILE_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': JSON_TYPE,
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export const API_KEY_ENV = 'OV_SUPERAGENT_CONSOLE_API_KEY';
export const HOST_ENV = 'OV_SUPERAGENT_CONSOLE_HOST';
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

// The key and the listen address: from the environment, else from secrets.env,
// where `ovsa console auth` saves them.
export function consoleAccess(env = process.env) {
  const saved = loadSecretsFile(env, [API_KEY_ENV, HOST_ENV]);
  const apiKey = env[API_KEY_ENV] || saved[API_KEY_ENV] || null;
  return { apiKey, host: env[HOST_ENV] || saved[HOST_ENV] || (apiKey ? '0.0.0.0' : '127.0.0.1') };
}

const digest = (text) => createHash('sha256').update(text).digest();

const BODY_LIMIT = 64 * 1024;

// The JSON body of a POST; undefined when it is not one.
async function readBody(request) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT) return undefined;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { return undefined; }
}

// Without a key the console has no login, so any page the browser has open
// could ask it. A page elsewhere can even point its own name at 127.0.0.1 (DNS
// rebinding) and read this one as same-origin: only requests addressed to a
// loopback name on our port, from our own pages, pass. A Bearer key is never
// sent by the browser on its own, so with one any Host and Origin is fine.
function isLocalRequest(request, port) {
  const host = URL.parse(`http://${request.headers.host}`);
  if (!host || !LOOPBACK.includes(host.hostname) || Number(host.port || 80) !== port) return false;
  const { origin } = request.headers;
  return origin === undefined || origin === `http://${host.host}`;
}

// A path with an extension is a file of the frontend; any other path is one of
// its pages, which index.html routes.
async function readFrontend(publicDir, pathname) {
  const type = FILE_TYPES[path.extname(pathname) || '.html'];
  const file = path.join(publicDir, path.extname(pathname) ? pathname : 'index.html');
  if (!type || !file.startsWith(publicDir)) return null;
  return fs.promises.readFile(file).then((body) => ({ type, body }), () => null);
}

export async function createConsoleServer({
  env = process.env,
  port = consolePort(env),
  apiKey = consoleAccess(env).apiKey,
  host = consoleAccess(env).host,
  fetchImpl = globalThis.fetch,
  publicDir = env.OV_SUPERAGENT_CONSOLE_PUBLIC_DIR || PUBLIC_DIR,
  logger = null,
  larkReader = undefined,
  setup = undefined,
  channelFlows = undefined,
  instanceCreator = undefined,
  // The console's job runner (createUpgradeServer().jobs); without it the
  // pages show an instance's process and logs but cannot start or stop it.
  jobs = null,
  service = undefined,
  remoteSources = createRemoteSources({ env, file: env.OV_SUPERAGENT_CONSOLE_SOURCES_FILE ||
    path.join(path.dirname(resolveDeploymentManifestPath(env)), 'console-sources.json') }),
} = {}) {
  const api = createConsoleApi({ env, fetchImpl, lark: larkReader, writable: Boolean(apiKey), jobs,
    ...(setup ? { setup } : {}), ...(service ? { service } : {}),
    ...(channelFlows ? { channelFlows } : {}), ...(instanceCreator ? { instanceCreator } : {}) });
  const frontendDir = path.join(path.resolve(publicDir), path.sep);
  if (!apiKey && !LOOPBACK.includes(host === '::1' ? '[::1]' : host)) {
    throw new Error(`the console listens beyond this machine (${host}) only with ${API_KEY_ENV} set`);
  }
  const keyDigest = apiKey ? digest(apiKey) : null;
  const hasKey = (request) => {
    const presented = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    return Boolean(presented) && timingSafeEqual(digest(presented), keyDigest);
  };

  async function respond(request) {
    if (!apiKey && !isLocalRequest(request, server.address().port)) return { status: 403, body: { error: 'forbidden' } };
    if (!['GET', 'HEAD', 'POST'].includes(request.method)) return { status: 405, body: { error: 'method_not_allowed' } };
    const url = new URL(request.url, 'http://localhost');
    const sourceRoute = url.pathname === '/api/sources' || url.pathname.startsWith('/api/sources/');
    const sourceChange = url.pathname === '/api/sources' || /^\/api\/sources\/[a-z][a-z0-9-]{0,31}\/delete$/.test(url.pathname);
    const post = request.method === 'POST' && (sourceChange || url.pathname.startsWith('/api/setup/') || url.pathname.startsWith('/api/instances/'));
    if (request.method === 'POST' && !post) return { status: 405, body: { error: 'method_not_allowed' } };
    if (url.pathname === '/ready') return { status: 200, body: { status: 'ready' } };
    if (url.pathname.startsWith('/api/')) {
      if (apiKey && !hasKey(request)) return { status: 401, headers: { 'www-authenticate': 'Bearer' }, body: { error: 'unauthorized' } };
      if (sourceRoute) {
        const peer = request.socket.remoteAddress;
        const forwarded = Object.keys(request.headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-'));
        // A proxy can rewrite Host and omit forwarding headers. A Console
        // configured for shared access must never borrow the local SSH identity.
        if (apiKey || forwarded || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) {
          return { status: 403, body: { error: 'forbidden' } };
        }
        if (request.method === 'GET') return remoteSources.handle(url);
        if (request.method !== 'POST' || !sourceChange) return { status: 405, body: { error: 'method_not_allowed' } };
        const body = await readBody(request);
        return body === undefined ? { status: 400, body: { error: 'invalid_body' } } : remoteSources.handle(url, { method: 'POST', body });
      }
      if (request.method === 'POST' && url.pathname.startsWith('/api/setup/')) {
        const body = await readBody(request);
        return body === undefined ? { status: 400, body: { error: 'invalid_body' } } : api.handle(url, { method: 'POST', body });
      }
      if (request.method === 'POST') {
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) return { status: 415, body: { error: 'json_required' } };
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          chunks.push(chunk);
          size += chunk.length;
          if (size > 65536) return { status: 413, body: { error: 'body_too_large' } };
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { status: 400, body: { error: 'invalid_json' } }; }
        return api.handle(url, { method: 'POST', body });
      }
      return api.handle(url);
    }
    const file = await readFrontend(frontendDir, url.pathname);
    return file ? { status: 200, ...file } : { status: 404, body: { error: 'not_found' } };
  }

  const server = http.createServer(async (request, response) => {
    const { status, type = JSON_TYPE, headers, body } = await respond(request).catch((error) => {
      logger?.error?.('console_request_failed', { path: request.url, error: String(error?.message ?? error) });
      return { status: 500, body: { error: 'internal_error' } };
    });
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    response.writeHead(status, { ...HEADERS, ...headers, 'content-type': type, 'content-length': payload.length });
    response.end(payload);
  });
  server.once('close', () => remoteSources.close());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const boundPort = server.address().port;
  return {
    server,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
