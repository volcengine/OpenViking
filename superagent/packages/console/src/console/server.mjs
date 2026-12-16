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
// their secrets and taking one down is not.

import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import { createConsoleApi } from './api.mjs';
import { analysisRoute } from './quality-jobs.mjs';
import { createRemoteSources } from './remote-sources.mjs';

const gzip = promisify(gzipCallback);
const GZIP_MIN_BYTES = 1024;
const ACCEPTS_GZIP = /(?:^|,\s*)gzip(?:\s*;\s*q=(?!0(?:\.0+)?(?:\s*,|$))[\d.]+)?(?:\s*,|$)/i;
const CONVERSATION_API_PATH = /^\/api\/(?:sources\/[a-z][a-z0-9-]{0,31}\/)?instances\/[a-z][a-z0-9-]{0,31}\/conversation$/;

const require = createRequire(import.meta.url);
const { loadSecretsFile, resolveDeploymentManifestPath } = require('../../../../deployment-config.cjs');

// Just below the instances, which count up from 3738.
export const DEFAULT_CONSOLE_PORT = 3737;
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

function isCompressible(type) {
  return type.startsWith('text/') || type.startsWith('application/json') || type === 'image/svg+xml';
}

const normalizeTag = (tag) => tag.trim().replace(/^W\//, '');
// Weak ETag preserves RFC 9110 semantics when responses are dynamically gzipped.
const weakEtag = (body) => `W/"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`;

function matchesEtag(header, etag) {
  if (!header) return false;
  const target = normalizeTag(etag);
  return header.split(',').some((tag) => {
    const clean = normalizeTag(tag);
    return clean === '*' || clean === target;
  });
}

// A path with an extension is a file of the frontend; any other path is one of
// its pages, which index.html routes.
async function readFrontend(publicDir, pathname) {
  const type = FILE_TYPES[path.extname(pathname) || '.html'];
  const file = path.join(publicDir, path.extname(pathname) ? pathname : 'index.html');
  if (!type || !file.startsWith(publicDir)) return null;
  return fs.promises.readFile(file).then((body) => ({
    type,
    body,
    etag: weakEtag(body),
  }), () => null);
}

export async function createConsoleServer({
  port = Number(process.env.OV_SUPERAGENT_CONSOLE_PORT || DEFAULT_CONSOLE_PORT),
  env = process.env,
  apiKey = consoleAccess(env).apiKey,
  host = consoleAccess(env).host,
  // Offline snapshots reuse the web server and API without enabling actions.
  readOnly = false, archiveWindow = null,
  qualityAnalysis = readOnly ? null : {},
  fetchImpl = globalThis.fetch,
  gzipImpl = gzip,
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
  const api = createConsoleApi({ env, archiveWindow, qualityAnalysis, fetchImpl, lark: larkReader, writable: !readOnly && Boolean(apiKey), jobs,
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
    const url = new URL(request.url, 'http://localhost');
    const analysis = analysisRoute.exec(url.pathname);
    const localAnalysis = analysis && qualityAnalysis && LOOPBACK.includes(host === '::1' ? '[::1]' : host);
    if (request.method !== 'GET' && request.method !== 'HEAD' && ((readOnly && !localAnalysis) || request.method !== 'POST')) {
      return { status: 405, body: { error: 'method_not_allowed' } };
    }
    const sourceRoute = url.pathname === '/api/sources' || url.pathname.startsWith('/api/sources/');
    const sourceChange = url.pathname === '/api/sources' || /^\/api\/sources\/[a-z][a-z0-9-]{0,31}\/delete$/.test(url.pathname);
    const post = request.method === 'POST' && (sourceChange || url.pathname.startsWith('/api/setup/') || url.pathname.startsWith('/api/instances/'));
    if (request.method === 'POST' && !post) return { status: 405, body: { error: 'method_not_allowed' } };
    if (url.pathname === '/ready') return { status: 200, body: { status: 'ready' } };
    if (url.pathname.startsWith('/api/')) {
      if (apiKey && !hasKey(request)) return { status: 401, headers: { 'www-authenticate': 'Bearer' }, body: { error: 'unauthorized' } };
      if (sourceRoute || analysis) {
        const peer = request.socket.remoteAddress;
        const forwarded = Object.keys(request.headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-'));
        // A proxy can rewrite Host and omit forwarding headers. A Console
        // configured for shared access must never borrow the local SSH identity.
        if ((sourceRoute && apiKey) || forwarded || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) {
          return { status: 403, body: { error: 'forbidden' } };
        }
      }
      // Analysis can send selected data to an external model. It is never
      // proxied or offered on a shared listener. Only dedicated local actions
      // are allowed to POST in an explicitly enabled read-only archive.
      if (analysis) {
        if (!localAnalysis || !isLocalRequest(request,server.address().port) ||
            (request.method === 'POST' && !request.headers.origin)) return {status:403,body:{error:'forbidden'}};
        if (url.search) return {status:400,body:{error:'invalid_query'}};
        if (request.method !== (analysis[2] ? 'POST' : 'GET')) return {status:405,body:{error:'method_not_allowed'}};
      }
      if (sourceRoute) {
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
        // Local analysis can carry an entire date range of integer message IDs.
        // Keep the ordinary request budget for all other Console routes.
        const limit = analysis && ['counts','preview','start'].includes(analysis[2]) ? 8 * 1024 * 1024 : BODY_LIMIT;
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          chunks.push(chunk);
          size += chunk.length;
          if (size > limit) return { status: 413, body: { error: 'body_too_large' } };
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { status: 400, body: { error: 'invalid_json' } }; }
        return api.handle(url, { method: 'POST', body });
      }
      return api.handle(url);
    }
    const file = await readFrontend(frontendDir, url.pathname);
    if (!file) return { status: 404, body: { error: 'not_found' } };
    // Frontend assets are static and versioned on release upgrades: revalidate
    // with ETag so reloads transfer 0 bytes while upgrades take effect at once.
    const cacheHeaders = {
      'cache-control': 'no-cache',
      etag: file.etag,
      ...(isCompressible(file.type) ? { vary: 'accept-encoding' } : {}),
    };
    if (matchesEtag(request.headers['if-none-match'], file.etag)) {
      return { status: 304, type: file.type, headers: cacheHeaders, body: null };
    }
    return { status: 200, type: file.type, headers: cacheHeaders, body: file.body };
  }

  async function buildResponse(request) {
    const { status, type = JSON_TYPE, headers, body } = await respond(request);
    if (status === 304) {
      return { status: 304, headers: { ...HEADERS, ...headers }, payload: null };
    }
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const responseHeaders = { ...HEADERS, ...headers, 'content-type': type };
    if (status === 200 && (request.method === 'GET' || request.method === 'HEAD')) {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (CONVERSATION_API_PATH.test(pathname)) {
        const etag = weakEtag(raw);
        responseHeaders.etag = etag;
        if (isCompressible(type) && !/(?:^|,\s*)accept-encoding(?:\s*,|$)/i.test(responseHeaders.vary ?? '')) {
          responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, accept-encoding` : 'accept-encoding';
        }
        if (matchesEtag(request.headers['if-none-match'], etag)) {
          delete responseHeaders['content-type'];
          return { status: 304, headers: responseHeaders, payload: null };
        }
      }
    }
    let payload = raw;
    if (isCompressible(type)) {
      if (!/(?:^|,\s*)accept-encoding(?:\s*,|$)/i.test(responseHeaders.vary ?? '')) {
        responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, accept-encoding` : 'accept-encoding';
      }
      if (raw.length >= GZIP_MIN_BYTES && ACCEPTS_GZIP.test(request.headers['accept-encoding'] ?? '')) {
        payload = await gzipImpl(raw);
        responseHeaders['content-encoding'] = 'gzip';
      }
    }
    responseHeaders['content-length'] = payload.length;
    return { status, headers: responseHeaders, payload };
  }

  const server = http.createServer(async (request, response) => {
    const { status, headers, payload } = await buildResponse(request).catch((error) => {
      logger?.error?.('console_request_failed', { path: request.url, error: String(error?.message ?? error) });
      const fallback = Buffer.from(JSON.stringify({ error: 'internal_error' }));
      return {
        status: 500,
        headers: { ...HEADERS, 'content-type': JSON_TYPE, 'content-length': fallback.length },
        payload: fallback,
      };
    });
    response.writeHead(status, headers);
    response.end(status === 304 || request.method === 'HEAD' ? undefined : payload);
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
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await api.close();
    },
  };
}
