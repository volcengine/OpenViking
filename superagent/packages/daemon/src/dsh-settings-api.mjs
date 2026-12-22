// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// `ovsa dsh model` reaches the instance's own DSH here when a daemon answers,
// and starts a short-lived DSH only when none does (SPEC §10 D7): a token-checked
// 127.0.0.1 endpoint whose discovery document is 0600; a credential value is
// never logged or echoed.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileAtomic } from './atomic-write.mjs';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_VERSION, DSH_PROTOCOL, bridgeHelloSupports,
} from './dsh-runtime.mjs';
import {
  DSH_ERROR_CODES, DSH_SETTINGS_NS, DSH_SETTINGS_OPERATIONS, DshSettingsFailure, DshSettingsSession,
  dshErrorCode, dshSettingsRequest,
} from './dsh-contract.mjs';
import { parseUniqueJson } from './unique-json.mjs';

export const DSH_SETTINGS_ENDPOINT_FILE = 'dsh-settings.json';
export const DSH_SETTINGS_ENDPOINT_VERSION = 1;
export const DSH_SETTINGS_HEADER = 'x-superagent-dsh-settings';
const DSH_SETTINGS_PATH = '/settings';

const MAX_BODY_BYTES = 512 * 1024;
const CONNECT_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 60_000;
const MODELS_TIMEOUT_MS = 120_000;
const SERVER_TIMEOUTS = Object.freeze({ hello: REQUEST_TIMEOUT_MS, request: REQUEST_TIMEOUT_MS, models: MODELS_TIMEOUT_MS });
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const OPERATIONS = new Set(['set', 'unset']);

export class DshSettingsApiError extends DshSettingsFailure {
  constructor(message, { code = null, data = undefined, unreachable = false, cause } = {}) {
    super(message, { code, data, cause });
    if (unreachable) this.unreachable = true;
  }
}

const unreachableError = (message, cause) => new DshSettingsApiError(message, { unreachable: true, cause });
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (status, message) => ({ status, body: { ok: false, error: { message } } });

function readOperations(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) {
    throw new DshSettingsApiError('settings/mutate needs between 1 and 512 operations');
  }
  return value.map((operation) => {
    if (!isPlainObject(operation) || !OPERATIONS.has(operation.op)
      || !Array.isArray(operation.path) || operation.path.length < 1 || operation.path.length > 16
      || !operation.path.every(part => typeof part === 'string' || (Number.isSafeInteger(part) && part >= 0))) {
      throw new DshSettingsApiError('settings/mutate got an operation that is not {op: set|unset, path: [...]}');
    }
    if (operation.op === 'set' && !('value' in operation)) {
      throw new DshSettingsApiError('a `set` operation needs a value');
    }
    return operation.op === 'unset'
      ? { op: 'unset', path: [...operation.path] }
      : { op: 'set', path: [...operation.path], value: operation.value };
  });
}

function readName(value, label, fallback, max) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !value || value.length > max || /[\r\n\u0000]/.test(value)) throw new DshSettingsApiError(`${label} must be a short name`);
  return value;
}

const readNamespace = value => readName(value, 'the settings namespace', DSH_SETTINGS_NS, 64);
const readReference = value => readName(value, 'a credential reference', undefined, 200);

// Refuse a body that is not JSON, repeats a key, or is too large.
async function readBody(request) {
  if (!/^application\/json\b/i.test(String(request.headers['content-type'] ?? ''))) {
    throw new DshSettingsApiError('the settings endpoint takes application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new DshSettingsApiError('the settings request is too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = parseUniqueJson(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new DshSettingsApiError(`the settings request is not valid JSON: ${error.message}`);
  }
  if (!isPlainObject(body)) throw new DshSettingsApiError('the settings request must be a JSON object');
  return body;
}

const ENDPOINTS = Object.freeze({
  [DSH_SETTINGS_OPERATIONS.hello.http]: { call: 'hello', timeout: 'hello' },
  [DSH_SETTINGS_OPERATIONS.describe.http]: { call: 'describe', timeout: 'request', args: body => ({ ns: readNamespace(body.ns) }) },
  [DSH_SETTINGS_OPERATIONS.mutate.http]: {
    call: 'mutate', timeout: 'request',
    args: body => ({ ns: readNamespace(body.ns), ops: readOperations(body.ops), expectedRevision: body.expectedRevision }),
  },
  [DSH_SETTINGS_OPERATIONS.credentialsSet.http]: { call: 'credentialsSet', timeout: 'request',
    args: body => ({ ref: readReference(body.ref), value: typeof body.value === 'string' ? body.value : '' }) },
  [DSH_SETTINGS_OPERATIONS.credentialsUnset.http]: { call: 'credentialsUnset', timeout: 'request',
    args: body => ({ ref: readReference(body.ref) }) },
  [DSH_SETTINGS_OPERATIONS.models.http]: { call: 'models', timeout: 'models' },
});

export function createDshSettingsApi({ client, token, logger = null, timeouts = {} } = {}) {
  if (!client || typeof client.request !== 'function') {
    throw new TypeError('the DSH settings endpoint needs a session client with request()');
  }
  if (!Buffer.isBuffer(token) || token.length !== 32) {
    throw new TypeError('the DSH settings endpoint needs a 32-byte token');
  }
  const bounds = { ...SERVER_TIMEOUTS, ...timeouts };

  async function call(name, args, timeoutMs) {
    const { method, params } = dshSettingsRequest(name, args);
    try {
      return { ok: true, result: await client.request(method, params, timeoutMs) };
    } catch (error) {
      // Keep the JSON-RPC numeric code where there is one, and carry the string
      const detail = isPlainObject(error?.data) ? { ...error.data } : {};
      const stringCode = dshErrorCode(error);
      const data = stringCode ? { ...detail, code: stringCode } : error?.data;
      return { ok: false, error: {
        message: String(error?.message ?? error),
        ...(Number.isSafeInteger(error?.code) ? { code: error.code } : {}),
        ...(data === undefined ? {} : { data }),
      } };
    }
  }

  return async function handle(request, url = null) {
    if (request.method !== 'POST') return fail(405, 'the settings endpoint takes POST');
    if (url && url.pathname !== DSH_SETTINGS_PATH) return fail(404, 'not found');
    // No browser page may reach this, even with a token: no origin, loopback only.
    const header = request.headers[DSH_SETTINGS_HEADER];
    if (request.headers.origin !== undefined || !LOOPBACK.has(request.socket?.remoteAddress)
      || typeof header !== 'string' || !TOKEN_PATTERN.test(header)
      || !timingSafeEqual(token, Buffer.from(header, 'hex'))) return fail(403, 'forbidden');
    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      logger?.warn?.('dsh_settings_bad_request', { error: error.message });
      return fail(400, error.message);
    }
    try {
      const operation = ENDPOINTS[body.op];
      if (!operation) return fail(400, `unknown settings operation ${String(body.op)}`);
      const answer = await call(operation.call, operation.args ? operation.args(body) : {}, bounds[operation.timeout]);
      if (body.op === DSH_SETTINGS_OPERATIONS.hello.http && answer.ok
        && !bridgeHelloSupports(answer.result, DSH_BRIDGE_CLI_METHODS)) {
        // The daemon answers, so this is not "no daemon": a fallback would write
        // a document the running one never reads.
        return {
          status: 200,
          body: {
            ok: false,
            error: {
              message: 'this DSH does not expose the superagent bridge configuration methods; '
                + `bridge v${DSH_BRIDGE_VERSION} with protocol ${DSH_PROTOCOL.name}/${DSH_PROTOCOL.version} is required; `
                + 'upgrade DSH or check that the bridge module loads',
              data: { code: DSH_ERROR_CODES.bridgeIncompatible },
            },
          },
        };
      }
      return { status: 200, body: answer };
    } catch (error) {
      logger?.warn?.('dsh_settings_call_failed', { op: String(body.op), error: error.message });
      return fail(400, error.message);
    }
  };
}

export function dshSettingsEndpointPath(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('a data directory is required');
  return path.join(dataDir, DSH_SETTINGS_ENDPOINT_FILE);
}

// A zombie or a pid we may not signal counts as alive; the endpoint decides.
function processIsAlive(pid) {
  try { return Number.isInteger(pid) && pid > 0 && (process.kill(pid, 0), true); } catch (error) { return error?.code === 'EPERM'; }
}

export function readDshSettingsEndpoint({ dataDir } = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(dshSettingsEndpointPath(dataDir), 'utf8'));
    if (!isPlainObject(value) || value.version !== DSH_SETTINGS_ENDPOINT_VERSION
      || !Number.isInteger(value.port) || value.port < 1 || value.port > 65_535
      || typeof value.token !== 'string' || !TOKEN_PATTERN.test(value.token)
      || !processIsAlive(value.pid)) return null;
    return { port: value.port, token: value.token, pid: value.pid };
  } catch {
    return null;
  }
}

function removeEndpoint(file, token) {
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8'))?.token === token) fs.rmSync(file, { force: true });
  } catch {}
}

// Start the loopback settings endpoint of one instance; port 0 asks the kernel.
export async function startDshSettingsApi({ client, config, logger = null, host = '127.0.0.1', port = 0 } = {}) {
  const dataDir = config?.dataDir;
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('the DSH settings endpoint needs the instance data directory');
  }
  const token = randomBytes(32);
  const handler = createDshSettingsApi({ client, token, logger });
  const respond = (response, status, body) => {
    const payload = JSON.stringify(body);
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end(payload);
  };
  // A CLI that dies mid-request must not hold the endpoint open.
  const closeServer = async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
  };
  const server = http.createServer((request, response) => {
    let url = null;
    try { url = new URL(request.url ?? '/', 'http://127.0.0.1'); } catch { url = null; }
    handler(request, url).then(({ status, body }) => respond(response, status, body)).catch((error) => {
      logger?.warn?.('dsh_settings_endpoint_failed', { error: String(error?.message ?? error) });
      if (!response.headersSent) {
        respond(response, 500, { ok: false, error: { message: 'the daemon could not answer the settings call' } });
      } else {
        response.destroy();
      }
    });
  });
  server.keepAliveTimeout = 1_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 180_000;
  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => { server.off('error', onError); resolve(); });
  });
  const actualPort = server.address().port;
  const endpointPath = dshSettingsEndpointPath(dataDir);
  const hex = token.toString('hex');
  try {
    fs.mkdirSync(path.dirname(endpointPath), { recursive: true, mode: 0o700 });
    writeFileAtomic(endpointPath, `${JSON.stringify({
      version: DSH_SETTINGS_ENDPOINT_VERSION, pid: process.pid, port: actualPort, token: hex, startedAt: Date.now(),
    }, null, 2)}\n`);
  } catch (error) {
    await closeServer();
    throw error;
  }
  let closing = null;
  let closed = false;
  const close = () => {
    if (closing) return closing;
    closed = true;
    closing = (async () => { removeEndpoint(endpointPath, hex); await closeServer(); })();
    return closing;
  };
  return {
    client, port: actualPort, token: hex,
    url: `http://${host}:${actualPort}${DSH_SETTINGS_PATH}`,
    endpointPath, handler, close,
    get closed() { return closed; },
  };
}

// One instance has one endpoint: two concurrent ensure calls must not start two
// servers and leak one.
const pendingEndpoints = new Map();

// fall back to a one-off process that writes a document this instance may never
export async function ensureDshSettingsApi({
  current = null, client, config, logger = null, start = startDshSettingsApi,
} = {}) {
  const dataDir = config?.dataDir;
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('the DSH settings endpoint needs the instance data directory');
  }
  const inFlight = pendingEndpoints.get(dataDir);
  if (inFlight) return inFlight;
  const run = (async () => {
    if (current && !current.closed && current.client === client) return current;
    if (current) await current.close();
    return start({ client, config, logger });
  })().finally(() => pendingEndpoints.delete(dataDir));
  pendingEndpoints.set(dataDir, run);
  return run;
}

export class DshSettingsClient extends DshSettingsSession {
  constructor(endpoint) {
    super();
    this.endpoint = endpoint;
    this.port = endpoint.port;
    this.token = endpoint.token;
  }

  get live() { return true; }

  // answers and refuses is an error: a fallback would write behind its back.
  static async connect({ dataDir, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const endpoint = readDshSettingsEndpoint({ dataDir });
    if (!endpoint) return null;
    const client = new DshSettingsClient(endpoint);
    try {
      await client.hello({ timeoutMs });
      return client;
    } catch (error) {
      if (error?.unreachable) return null;
      throw error;
    }
  }

  async _call(body, timeoutMs = REQUEST_TIMEOUT_MS) {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}${DSH_SETTINGS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close', [DSH_SETTINGS_HEADER]: this.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw unreachableError(`the daemon did not answer the settings endpoint within ${timeoutMs}ms`);
      }
      throw unreachableError(`cannot reach the daemon settings endpoint: ${error?.cause?.message ?? error.message}`, error);
    }
    const status = response.status;
    let answer;
    try { answer = await response.json(); } catch {
      throw new DshSettingsApiError(`the daemon settings endpoint answered ${status} with no JSON`);
    }
    if (status === 403 || status === 404 || status === 405) {
      throw unreachableError(`the daemon settings endpoint refused this command (${status})`);
    }
    if (status !== 200 || !isPlainObject(answer)) {
      throw new DshSettingsApiError(
        `the daemon settings endpoint answered ${status}${answer?.error?.message ? `: ${answer.error.message}` : ''}`);
    }
    if (answer.ok) return answer.result;
    const error = answer.error ?? {};
    throw new DshSettingsApiError(
      typeof error.message === 'string' ? error.message : 'the daemon refused the settings call',
      { code: Number.isSafeInteger(error.code) ? error.code : null, data: error.data },
    );
  }

  async hello({ timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    return this._call({ op: DSH_SETTINGS_OPERATIONS.hello.http }, timeoutMs);
  }

  _settings(name, args = {}) {
    const op = DSH_SETTINGS_OPERATIONS[name]?.http;
    const body = name === 'describe' || name === 'mutate' ? { op, ns: DSH_SETTINGS_NS, ...args } : { op, ...args };
    return this._call(body, name === 'models' ? MODELS_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  }

  _settingsError(message) {
    return new DshSettingsApiError(message);
  }

  close() {}
}
