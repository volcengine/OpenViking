// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// `ovsa dsh model` reaches the instance's own DSH process through this module.
//
// Model routes live in DSH's `llm-pi-ai` settings document, and only DSH's
// settings service may write it. Two processes could do that: a short-lived DSH
// the CLI starts for itself (dsh-control.mjs), or the one the daemon already
// holds for every session (DshSessionClient). The second is the one that is
// right -- one writer per instance, the change visible to the running agent
// without a restart, no second DSH boot on the same home -- and it is what the
// CLI uses whenever the daemon answers. Only a daemon that is not running falls
// back to the short-lived process (SPEC §10 D7), and then the CLI says the
// instance picks the change up on its next start.
//
// The daemon side is a loopback HTTP endpoint, because the CLI is a different
// process. It is not the console's surface: its own ephemeral port bound to
// 127.0.0.1, its own per-process token written to the instance data directory
// with mode 0600, and a discovery document beside it (the same shape
// console-router.mjs uses for the console's router token). The document is
// removed when the endpoint stops, and a document whose daemon is gone is
// treated as absent, which is what lets the CLI fall back instead of hanging on
// a dead port.
//
// What crosses the wire is a bridge method and its params, nothing else: this
// module adds no settings semantics of its own, so `ovsa dsh model` and the
// daemon cannot disagree about what a write means. A credential value does cross
// it (the CLI's `key set`), over loopback, under the token, and it is never
// logged or echoed on either side.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DSH_BRIDGE_CLI_METHODS, bridgeHelloSupports } from './dsh-runtime.mjs';
import { parseUniqueJson } from './unique-json.mjs';

// The discovery document beside the instance's other control files. Its presence
// means "a daemon with a settings endpoint is running on this data directory";
// its contents are only useful to a process that can read a 0600 file.
export const DSH_SETTINGS_ENDPOINT_FILE = 'dsh-settings.json';
export const DSH_SETTINGS_ENDPOINT_VERSION = 1;
export const DSH_SETTINGS_PATH = '/settings';
export const DSH_SETTINGS_HEADER = 'x-superagent-dsh-settings';
export const DSH_SETTINGS_NAMESPACE = 'llm-pi-ai';

// A settings document with every route and every model field is a few hundred
// kilobytes at worst; the bound exists so a broken caller cannot grow the
// daemon's heap, not to fit a real document.
const MAX_BODY_BYTES = 512 * 1024;
// How long the CLI waits for the daemon before deciding it is not there. It
// covers a loaded daemon answering a loopback request, and is short enough that
// `ovsa dsh model` does not look hung while it decides to start its own DSH.
export const DSH_SETTINGS_CONNECT_TIMEOUT_MS = 3_000;
// A settings call is a bridge round trip inside the daemon, not a model turn.
export const DSH_SETTINGS_REQUEST_TIMEOUT_MS = 60_000;
// The bridge bounds each provider round trip at 10s, and `llm/models` asks every
// route, so its answer may legitimately take a multiple of that.
export const DSH_SETTINGS_MODELS_TIMEOUT_MS = 120_000;

const SERVER_TIMEOUTS = Object.freeze({
  hello: 60_000,
  request: 60_000,
  models: 120_000,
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
   * @param options.data - the bridge's structured `data` (a `code` taxonomy
   *   such as SETTINGS_CONFLICT travels here).
   * @param options.unreachable - no usable daemon answered at all; the caller
   *   may fall back to its own DSH process (D7).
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

/**
 * The operations of one `settings/mutate`, refused as a whole when one of them
 * is not shaped like a path write. Sending a malformed op would leave the
 * document half-edited whenever the bridge applied the earlier ones.
 */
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

/**
 * Read one request body. Refuses a body that is not JSON, repeats a key, or is
 * larger than a settings document can be.
 * @returns {object} the parsed body.
 */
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
 * The request handler of the settings endpoint.
 *
 * It is exported on its own so the daemon can mount it wherever it likes (the
 * console router is mounted the same way) and so tests can drive it without a
 * socket; `startDshSettingsApi` below is the loopback server around it.
 *
 * @param options.client - the running `DshSessionClient` (SPEC §5.3). Only
 *   `request()` is used: settings are not session calls.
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
    // A page in a browser must not be able to reach this, even with a token it
    // should not have: no origin is allowed, and the socket must be loopback.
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
            // The daemon answers, so this is not "no daemon": falling back to a
            // second DSH would write a document the running one never reads.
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

// Whether the process that published an endpoint is still around. A zombie or a
// pid we may not signal counts as alive: the endpoint's own answer decides.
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
 * The endpoint a running daemon published for this instance, or null when none
 * is running. A document that does not parse, or whose daemon is gone, is treated
 * as absent: it can only be a leftover of a daemon that died between writing and
 * removing it.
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
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(endpoint, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

// Removing the document is best effort and never unconditional: a daemon that
// started after this one has already published its own endpoint, and deleting
// that would make the CLI fall back for no reason.
function removeEndpoint(file, token) {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (current?.token !== token) return;
    fs.rmSync(file, { force: true });
  } catch {}
}

/**
 * Start the loopback settings endpoint of one instance.
 *
 * Bound to 127.0.0.1 on an ephemeral port, so it never widens what the instance
 * exposes, and authenticated by a token that only a process able to read the
 * instance data directory can learn.
 *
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
 * Start the settings endpoint for one instance and keep its lifetime tied to the
 * DSH connection that serves it.
 *
 * This is the one call the daemon's composition root needs: while the shared
 * `DshSessionClient` runs, `ovsa dsh model` reaches the same process the agent
 * uses; when that process goes away, the discovery document goes with it, so the
 * CLI falls back (D7) instead of talking to an endpoint whose client is gone.
 *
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
 * The CLI's handle on a running daemon's settings endpoint.
 *
 * It answers the same calls as `DshControlClient` (dsh-control.mjs), so
 * `ovsa dsh model` does not know which of the two it is talking to. `close()`
 * releases nothing on the daemon: the connection is one request per call, and
 * the process it talks to is the instance, not this command's.
 */
export class DshSettingsClient {
  /** @param endpoint - `{ port, token, pid }` from {@link readDshSettingsEndpoint}. */
  constructor(endpoint) {
    this.endpoint = endpoint;
    this.port = endpoint.port;
    this.token = endpoint.token;
    this.pid = endpoint.pid ?? null;
    // Both transports report a DSH that never answered; the CLI prints that
    // text, so keep the shape it reads.
    this.stderr = '';
  }

  /** Settings written here are read by the running process on its next turn. */
  get live() { return true; }

  /**
   * The endpoint of a daemon that is running, or null when none answers.
   *
   * Only "no usable daemon" answers null: an absent or stale document, a
   * refused connection, or no answer in time. A daemon that answers and refuses
   * the call is an error the caller must see -- falling back there would start a
   * second DSH on the same home, and the running process would never read what
   * it wrote.
   * @param options.dataDir - the instance data directory.
   * @param options.timeoutMs - how long to wait for the first answer.
   * @returns {Promise<DshSettingsClient|null>}
   */
  static async connect({ dataDir, timeoutMs = DSH_SETTINGS_CONNECT_TIMEOUT_MS } = {}) {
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

  _call(body, timeoutMs = DSH_SETTINGS_REQUEST_TIMEOUT_MS) {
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
            // Something answered on the port the document names, but it is not
            // this instance's settings endpoint: the document is stale.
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
  async hello({ timeoutMs = DSH_SETTINGS_CONNECT_TIMEOUT_MS } = {}) {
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
    return this._call({ op: 'models' }, DSH_SETTINGS_MODELS_TIMEOUT_MS);
  }

  /** Nothing to shut down: the process is the instance, not this command. */
  close() {}
}
