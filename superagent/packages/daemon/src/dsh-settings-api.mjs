// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// `ovsa dsh model` reaches the instance's own DSH process through this module.
//
// Only DSH's settings service may write the `llm-pi-ai` document, and the
// daemon already holds the one process every session uses. The CLI therefore
// reaches that process over a loopback HTTP endpoint when the daemon answers,
// and starts a short-lived DSH only when no daemon does (SPEC §10 D7).
//
// The endpoint binds an ephemeral 127.0.0.1 port and authenticates with a
// per-process token written 0600 beside a discovery document. What crosses the
// wire is a bridge method and its params unchanged, so the CLI and the daemon
// cannot disagree about a write. A credential value crosses under the token and
// is never logged or echoed.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileAtomic } from './atomic-write.mjs';
import { DSH_BRIDGE_CLI_METHODS, bridgeHelloSupports } from './dsh-runtime.mjs';
import { parseUniqueJson } from './unique-json.mjs';

// Presence means "a daemon with a settings endpoint runs on this data directory";
// the contents still need a 0600 read.
export const DSH_SETTINGS_ENDPOINT_FILE = 'dsh-settings.json';
export const DSH_SETTINGS_ENDPOINT_VERSION = 1;
const DSH_SETTINGS_PATH = '/settings';
export const DSH_SETTINGS_HEADER = 'x-superagent-dsh-settings';
const DSH_SETTINGS_NAMESPACE = 'llm-pi-ai';

// A bound against a broken caller, not a fit for a real document.
const MAX_BODY_BYTES = 512 * 1024;
// Covers a loaded daemon answering a loopback request, without making
// `ovsa dsh model` look hung while it decides to start its own DSH.
const CONNECT_TIMEOUT_MS = 3_000;
// A settings call is a bridge round trip inside the daemon, not a model turn.
const REQUEST_TIMEOUT_MS = 60_000;
// The bridge bounds each provider round trip at 10s, and `llm/models` asks every
// route, so its answer may legitimately take a multiple of that.
const MODELS_TIMEOUT_MS = 120_000;

const SERVER_TIMEOUTS = Object.freeze({
  hello: REQUEST_TIMEOUT_MS,
  request: REQUEST_TIMEOUT_MS,
  models: MODELS_TIMEOUT_MS,
});

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
// A settings operation as the bridge accepts it: `set`/`unset` on a path of keys
// and array indices. The bridge validates the rest (a route's fields, a model's
// shape); this is only the envelope.
const OPERATIONS = new Set(['set', 'unset']);

/** A settings call the daemon answered with a refusal. */
export class DshSettingsApiError extends Error {
  /**
   * @param message - what went wrong, already safe to show a user.
   * @param options.code - the numeric JSON-RPC code, when the bridge sent one.
   * @param options.data - the bridge's structured `data` taxonomy.
   * @param options.unreachable - no usable daemon answered; the caller may fall
   *   back to its own DSH process (D7).
   */
  constructor(message, { code = null, data = undefined, unreachable = false } = {}) {
    super(message);
    this.name = 'DshSettingsApiError';
    if (code !== null) this.code = code;
    if (data !== undefined) this.data = data;
    if (unreachable) this.unreachable = true;
  }
}

function unreachableError(message, cause) {
  const error = new DshSettingsApiError(message, { unreachable: true });
  if (cause !== undefined) error.cause = cause;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPath(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 16
    && value.every(part => typeof part === 'string' || (Number.isSafeInteger(part) && part >= 0));
}

// One `settings/mutate`'s operations, refused as a whole unless every one is a
// path write: the bridge would otherwise apply the earlier ones and stop.
function readOperations(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) {
    throw new DshSettingsApiError('settings/mutate needs between 1 and 512 operations');
  }
  return value.map((operation) => {
    if (!isPlainObject(operation) || !OPERATIONS.has(operation.op) || !isPath(operation.path)) {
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

function readNamespace(value) {
  if (value === undefined) return DSH_SETTINGS_NAMESPACE;
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || /[\r\n\u0000]/.test(value)) {
    throw new DshSettingsApiError('the settings namespace must be a short name');
  }
  return value;
}

function readReference(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || /[\r\n\u0000]/.test(value)) {
    throw new DshSettingsApiError('a credential reference must be a short name');
  }
  return value;
}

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

/**
 * The endpoint's request handler, exported so the daemon can mount it and tests
 * can drive it without a socket; `startDshSettingsApi` is the server around it.
 * @param options.client - a running `DshSessionClient`; only `request()` is used.
 * @param options.token - the 32 bytes a request must carry.
 * @param options.logger - receives one line per refused or failed call.
 * @param options.timeouts - per-operation bounds; the defaults match the CLI's.
 * @returns {(request: import('node:http').IncomingMessage, url?: URL|null) => Promise<{status: number, body: object}>}
 */
export function createDshSettingsApi({ client, token, logger = null, timeouts = {} } = {}) {
  if (!client || typeof client.request !== 'function') {
    throw new TypeError('the DSH settings endpoint needs a session client with request()');
  }
  if (!Buffer.isBuffer(token) || token.length !== 32) {
    throw new TypeError('the DSH settings endpoint needs a 32-byte token');
  }
  const bounds = { ...SERVER_TIMEOUTS, ...timeouts };

  async function call(method, params, timeoutMs) {
    try {
      return { ok: true, result: await client.request(method, params, timeoutMs) };
    } catch (error) {
      if (error?.unreachable) throw error;
      return {
        ok: false,
        error: {
          message: String(error?.message ?? error),
          ...(Number.isSafeInteger(error?.code) ? { code: error.code } : {}),
          ...(error?.data === undefined ? {} : { data: error.data }),
        },
      };
    }
  }

  return async function handle(request, url = null) {
    if (request.method !== 'POST') {
      return { status: 405, body: { ok: false, error: { message: 'the settings endpoint takes POST' } } };
    }
    if (url && url.pathname !== DSH_SETTINGS_PATH) {
      return { status: 404, body: { ok: false, error: { message: 'not found' } } };
    }
    // No browser page may reach this, even with a token: no origin, loopback only.
    if (request.headers.origin !== undefined || !LOOPBACK.has(request.socket?.remoteAddress)) {
      return { status: 403, body: { ok: false, error: { message: 'forbidden' } } };
    }
    const header = request.headers[DSH_SETTINGS_HEADER];
    if (typeof header !== 'string' || !TOKEN_PATTERN.test(header) || !timingSafeEqual(token, Buffer.from(header, 'hex'))) {
      return { status: 403, body: { ok: false, error: { message: 'forbidden' } } };
    }

    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      logger?.warn?.('dsh_settings_bad_request', { error: error.message });
      return { status: 400, body: { ok: false, error: { message: error.message } } };
    }

    try {
      switch (body.op) {
        case 'hello': {
          const answer = await call('superagent/hello', {}, bounds.hello);
          if (!answer.ok) return { status: 200, body: answer };
          if (!bridgeHelloSupports(answer.result, DSH_BRIDGE_CLI_METHODS)) {
            // The daemon answers, so this is not "no daemon": a fallback would
            // write a document the running one never reads.
            return {
              status: 200,
              body: {
                ok: false,
                error: {
                  message: 'this DSH does not expose the superagent bridge configuration methods; '
                    + 'upgrade DSH or check that the bridge module loads',
                  data: { code: 'BRIDGE_INCOMPATIBLE' },
                },
              },
            };
          }
          return { status: 200, body: { ok: true, result: answer.result } };
        }
        case 'describe':
          return { status: 200, body: await call('superagent/settings/describe', { ns: readNamespace(body.ns) }, bounds.request) };
        case 'mutate': {
          const params = {
            ns: readNamespace(body.ns),
            ops: readOperations(body.ops),
            ...(Number.isSafeInteger(body.expectedRevision) ? { expectedRevision: body.expectedRevision } : {}),
          };
          return { status: 200, body: await call('superagent/settings/mutate', params, bounds.request) };
        }
        case 'credential/set':
          return {
            status: 200,
            body: await call('superagent/credentials/set',
              { ref: readReference(body.ref), value: typeof body.value === 'string' ? body.value : '' },
              bounds.request),
          };
        case 'credential/unset':
          return {
            status: 200,
            body: await call('superagent/credentials/unset', { ref: readReference(body.ref) }, bounds.request),
          };
        case 'models':
          return { status: 200, body: await call('superagent/llm/models', {}, bounds.models) };
        default:
          return { status: 400, body: { ok: false, error: { message: `unknown settings operation ${String(body.op)}` } } };
      }
    } catch (error) {
      if (error?.unreachable) throw error;
      logger?.warn?.('dsh_settings_call_failed', { op: String(body.op), error: error.message });
      return { status: 400, body: { ok: false, error: { message: error.message } } };
    }
  };
}

/** The discovery document of one instance's settings endpoint. */
export function dshSettingsEndpointPath(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('a data directory is required');
  return path.join(dataDir, DSH_SETTINGS_ENDPOINT_FILE);
}

// A zombie or a pid we may not signal counts as alive; the endpoint decides.
function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * The endpoint a running daemon published for this instance, or null. A
 * malformed document or a dead pid is a leftover and counts as absent.
 * @returns {{port: number, token: string, pid: number|null}|null}
 */
export function readDshSettingsEndpoint({ dataDir } = {}) {
  let text;
  try {
    text = fs.readFileSync(dshSettingsEndpointPath(dataDir), 'utf8');
  } catch {
    return null;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(value) || value.version !== DSH_SETTINGS_ENDPOINT_VERSION) return null;
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65_535) return null;
  if (typeof value.token !== 'string' || !TOKEN_PATTERN.test(value.token)) return null;
  if (!processIsAlive(value.pid)) return null;
  return { port: value.port, token: value.token, pid: value.pid };
}

function writeEndpoint(file, endpoint) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(endpoint, null, 2)}\n`);
}

// Best effort and token-checked: a newer daemon may have published its own
// endpoint, and deleting that would make the CLI fall back for no reason.
function removeEndpoint(file, token) {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (current?.token !== token) return;
    fs.rmSync(file, { force: true });
  } catch {}
}

/**
 * Start the loopback settings endpoint of one instance.
 * @param options.client - the running `DshSessionClient`.
 * @param options.config - `{ dataDir }` of the instance.
 * @param options.logger - optional; one line per refused or failed call.
 * @param options.port - 0 (default) asks the kernel for a free port.
 * @param options.host - overridden only by tests that need a specific address.
 * @returns {Promise<{port: number, token: string, url: string, endpointPath: string, handler: Function, close: Function}>}
 */
export async function startDshSettingsApi({
  client, config, logger = null, host = '127.0.0.1', port = 0, timeouts = {},
} = {}) {
  const dataDir = config?.dataDir;
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('the DSH settings endpoint needs the instance data directory');
  }
  const token = randomBytes(32);
  const handler = createDshSettingsApi({ client, token, logger, timeouts });
  const server = http.createServer((request, response) => {
    let url = null;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      url = null;
    }
    handler(request, url).then(({ status, body }) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(payload);
    }).catch((error) => {
      logger?.warn?.('dsh_settings_endpoint_failed', { error: String(error?.message ?? error) });
      if (!response.headersSent) {
        const payload = JSON.stringify({ ok: false, error: { message: 'the daemon could not answer the settings call' } });
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
        response.end(payload);
      } else {
        response.destroy();
      }
    });
  });
  // A CLI that dies mid-request must not hold the endpoint open; the requests
  // are small and the answer is one JSON document.
  server.keepAliveTimeout = 1_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 180_000;
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const actualPort = server.address().port;
  const endpointPath = dshSettingsEndpointPath(dataDir);
  const hex = token.toString('hex');
  try {
    writeEndpoint(endpointPath, {
      version: DSH_SETTINGS_ENDPOINT_VERSION,
      pid: process.pid,
      port: actualPort,
      token: hex,
      startedAt: Date.now(),
    });
  } catch (error) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    throw error;
  }
  let closing = null;
  return {
    port: actualPort,
    token: hex,
    url: `http://${host}:${actualPort}${DSH_SETTINGS_PATH}`,
    endpointPath,
    handler,
    close() {
      closing ??= (async () => {
        removeEndpoint(endpointPath, hex);
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      })();
      return closing;
    },
  };
}

/**
 * Start the endpoint and tie its lifetime to the DSH connection that serves it,
 * so the discovery document goes away with the client.
 * @param options.client - the running, or soon to be started, `DshSessionClient`.
 * @param options.config - `{ dataDir }` of the instance.
 * @returns {Promise<{close: Function, endpointPath: string, port: number}|null>}
 *   null when the client is not running; the caller may attach it again after
 *   the next start.
 */
export async function attachDshSettingsApi({ client, config, logger = null } = {}) {
  if (!client || typeof client.request !== 'function') return null;
  const api = await startDshSettingsApi({ client, config, logger });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    unsubscribe?.();
    void api.close();
  };
  const unsubscribe = typeof client.onConnectionLost === 'function'
    ? client.onConnectionLost(release)
    : null;
  return {
    port: api.port,
    endpointPath: api.endpointPath,
    close: async () => {
      release();
      await api.close();
    },
  };
}

/**
 * The CLI's handle on a running daemon's settings endpoint. It answers the same
 * calls as `DshControlClient`, so the command does not know which it talks to.
 * `close()` releases nothing on the daemon.
 */
export class DshSettingsClient {
  /** @param endpoint - `{ port, token, pid }` from {@link readDshSettingsEndpoint}. */
  constructor(endpoint) {
    this.endpoint = endpoint;
    this.port = endpoint.port;
    this.token = endpoint.token;
    this.pid = endpoint.pid ?? null;
    // Both transports report a DSH that never answered; the CLI prints this.
    this.stderr = '';
  }

  /** Settings written here are read by the running process on its next turn. */
  get live() { return true; }

  /**
   * The endpoint of a running daemon, or null when none answers. Only "no
   * usable daemon" answers null; a daemon that answers and refuses is an error,
   * because a fallback would write a document the running process never reads.
   * @param options.dataDir - the instance data directory.
   * @param options.timeoutMs - how long to wait for the first answer.
   * @returns {Promise<DshSettingsClient|null>}
   */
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

  _call(body, timeoutMs = REQUEST_TIMEOUT_MS) {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1',
        port: this.port,
        method: 'POST',
        path: DSH_SETTINGS_PATH,
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          [DSH_SETTINGS_HEADER]: this.token,
          connection: 'close',
        },
      }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          let answer;
          try {
            answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new DshSettingsApiError(`the daemon settings endpoint answered ${status} with no JSON`));
            return;
          }
          if (status === 403 || status === 404 || status === 405) {
            // Something else answered on this port: the document is stale.
            reject(unreachableError(`the daemon settings endpoint refused this command (${status})`));
            return;
          }
          if (status !== 200 || !isPlainObject(answer)) {
            reject(new DshSettingsApiError(
              `the daemon settings endpoint answered ${status}${answer?.error?.message ? `: ${answer.error.message}` : ''}`));
            return;
          }
          if (answer.ok) {
            resolve(answer.result);
            return;
          }
          const error = answer.error ?? {};
          reject(new DshSettingsApiError(
            typeof error.message === 'string' ? error.message : 'the daemon refused the settings call',
            {
              code: Number.isSafeInteger(error.code) ? error.code : null,
              data: error.data,
            },
          ));
        });
      });
      request.setTimeout(timeoutMs, () => {
        request.destroy(unreachableError(`the daemon did not answer the settings endpoint within ${timeoutMs}ms`));
      });
      request.once('error', (error) => {
        if (error instanceof DshSettingsApiError) reject(error);
        else reject(unreachableError(`cannot reach the daemon settings endpoint: ${error.message}`, error));
      });
      request.end(payload);
    });
  }

  /** Verify the endpoint runs the bridge surface this command edits through. */
  async hello({ timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    return this._call({ op: 'hello' }, timeoutMs);
  }

  /** Read the `llm-pi-ai` settings document as DSH sees it. */
  async describeSettings() {
    return this._call({ op: 'describe', ns: DSH_SETTINGS_NAMESPACE });
  }

  /** Apply path operations to the `llm-pi-ai` document. */
  async mutateSettings(ops, expectedRevision) {
    if (!Array.isArray(ops) || ops.length === 0) throw new DshSettingsApiError('no settings operations were generated');
    return this._call({
      op: 'mutate',
      ns: DSH_SETTINGS_NAMESPACE,
      ops,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
  }

  /** Store one credential literal under its reference. */
  async setCredential(ref, value) {
    return this._call({ op: 'credential/set', ref, value });
  }

  /** Remove one credential reference. Idempotent in the bridge. */
  async unsetCredential(ref) {
    return this._call({ op: 'credential/unset', ref });
  }

  /** Ask the instance's DSH for its current provider and model catalogue. */
  async listModels() {
    return this._call({ op: 'models' }, MODELS_TIMEOUT_MS);
  }

  /** Nothing to shut down: the process is the instance, not this command. */
  close() {}
}
