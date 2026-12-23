// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { redactSensitive } from './logger.mjs';

// Transport metadata is not part of the server's business result.
export const OV_HTTP_STATUS = Symbol('ov-http-status');

const KEYWORDS_UNAVAILABLE = 'Keyword search is not supported by the configured vector backend, or full-text indexing is not enabled for the content field.';

// Keep the upstream diagnostic, without copying response bodies or signed URLs.
function diagnostic(error, apiKey) {
  return [error?.code, error?.message]
    .filter(value => typeof value === 'string' || typeof value === 'number')
    .map(value => {
      const line = String(value).split(/[\r\n]/, 1)[0].replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]');
      return redactSensitive(apiKey ? line.replaceAll(apiKey, '[REDACTED]') : line).trim();
    })
    .filter(Boolean).join(': ').slice(0, 500);
}

// Node's DNS and socket messages include the destination host or address.
function networkReason(cause) {
  if (typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code)) return cause.code;
  // Fetch rejects blocked ports before opening a socket and supplies no code.
  return cause?.message === 'bad port' ? 'bad port' : 'connection failed';
}

// A request that got no answer, or lost it while reading, reports the
// transport cause. Anything else failed after OV answered: null.
function transportFailure(error, response) {
  const timedOut = error?.name === 'TimeoutError';
  if (!timedOut && response && !error?.cause) return null;
  const reason = timedOut ? 'timed out' : networkReason(error?.cause);
  return Object.assign(new OVUnavailableError(`OpenViking request failed (network): ${reason}`, response?.status), { timedOut });
}

export class OVUnavailableError extends Error {
  constructor(message, httpStatus) {
    super(message);
    this.name = 'OVUnavailableError';
    this.httpStatus = httpStatus;
  }
}

export function readOVConfig(filePath) {
  try {
    const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    return config;
  } catch {
    throw new Error('OpenViking configuration is missing or invalid');
  }
}

export class OVConnection {
  constructor(config, { fetch: fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
    let url;
    try { url = new URL(config.url); } catch {
      throw new Error('OpenViking URL is missing or invalid');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('OpenViking URL is missing or invalid');
    }
    this.url = String(url).replace(/\/$/, '');
    this.headers = { 'Content-Type': 'application/json' };
    if (config.api_key) this.headers['X-API-Key'] = config.api_key;
    for (const [key, header] of [['account', 'X-OpenViking-Account'], ['user', 'X-OpenViking-User'], ['agent', 'X-OpenViking-Agent']]) {
      if (config[key]) this.headers[header] = config[key];
    }
    // Configured user hint; an API key may authenticate a different user.
    this.user = String(config.user ?? '').trim();
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async json(route, body, { timeoutMs = this.timeoutMs } = {}) {
    return this.send(route, {
      method: body === undefined ? 'GET' : 'POST', headers: this.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, timeoutMs);
  }

  async delete(route, { timeoutMs = this.timeoutMs } = {}) {
    const { 'Content-Type': _json, ...headers } = this.headers;
    return this.send(route, { method: 'DELETE', headers }, timeoutMs);
  }

  // One file as multipart form data, for temp_upload.
  async upload(route, { data, name, type }, { timeoutMs = this.timeoutMs } = {}) {
    const form = new FormData();
    form.append('file', new Blob([data], { type: type || 'application/octet-stream' }), name);
    const { 'Content-Type': _json, ...headers } = this.headers;
    return this.send(route, { method: 'POST', headers, body: form }, timeoutMs);
  }

  async bytes(route, { timeoutMs = this.timeoutMs, maxBytes = 20 * 1024 * 1024 } = {}) {
    let response;
    try {
      const { 'Content-Type': _json, ...headers } = this.headers;
      response = await this.fetch(`${this.url}${route}`, {
        method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
      if (!response.ok) throw new Error();
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body?.getReader();
      if (!reader) return Buffer.alloc(0);
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            await reader.cancel();
            throw new Error();
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, size);
    } catch (error) {
      // A refused status or an oversized file is reported by its status alone.
      throw transportFailure(error, response)
        ?? new OVUnavailableError(`OpenViking request failed (HTTP ${response.status})`, response.status);
    }
  }

  async send(route, init, timeoutMs) {
    let response;
    let data;
    const key = this.headers['X-API-Key'];
    try {
      response = await this.fetch(`${this.url}${route}`, {
        ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
      const text = await response.text();
      if (text.length <= 8_000_000) data = JSON.parse(text);
    } catch (error) {
      // A JSON parser error can quote the response body. Only expose transport causes.
      const failure = transportFailure(error, response);
      if (failure) throw failure;
    }
    if (!response.ok || data?.status !== 'ok') {
      const reason = diagnostic(data?.error, key);
      const message = `OpenViking request failed (HTTP ${response.status})${reason ? ': ' + reason : ''}`;
      const ovCode = typeof data?.error?.code === 'string' ? data.error.code : null;
      const extractPath = (entry) => (Array.isArray(entry) ? (typeof entry[0] === 'string' ? entry[0] : '') : (typeof entry === 'string' ? entry : (typeof entry?.path === 'string' ? entry.path : '')));
      const partialCommitOid = typeof data?.error?.details?.new_commit_oid === 'string'
        ? data.error.details.new_commit_oid
        : (typeof data?.error?.details?.commit_oid === 'string' ? data.error.details.commit_oid : null);
      const ovDetails = ovCode === 'RESTORE_WRITEBACK_PARTIAL' && data?.error?.details && typeof data.error.details === 'object'
        ? {
          written_paths: Array.isArray(data.error.details.written_paths) ? data.error.details.written_paths.map(extractPath).filter(Boolean) : [],
          deleted_paths: Array.isArray(data.error.details.deleted_paths) ? data.error.details.deleted_paths.map(extractPath).filter(Boolean) : [],
          failed_writes: Array.isArray(data.error.details.failed_writes) ? data.error.details.failed_writes.map(extractPath).filter(Boolean) : [],
          failed_deletes: Array.isArray(data.error.details.failed_deletes) ? data.error.details.failed_deletes.map(extractPath).filter(Boolean) : [],
          task_id: typeof data.error.details.task_id === 'string' ? data.error.details.task_id : null,
          new_commit_oid: partialCommitOid,
          commit_oid: partialCommitOid,
        }
        : null;
      const keywordsUnavailable = response.status === 400 && route === '/api/v1/search/search'
        && ovCode === 'INVALID_ARGUMENT' && data.error.message === KEYWORDS_UNAVAILABLE;
      throw Object.assign(new OVUnavailableError(message, response.status), { keywordsUnavailable, ovCode, ovDetails });
    }
    Object.defineProperty(data, OV_HTTP_STATUS, { value: response.status });
    return data;
  }

  // /health is public. The status call goes through the same identity check
  // as the session API, and unlike listing sessions it costs the same however
  // much the user has stored. Resolves with the authenticated user id.
  async authenticate() {
    const { result } = await this.json('/api/v1/system/status');
    if (result?.initialized === false) throw new OVUnavailableError('OpenViking is still starting');
    return result?.user ?? null;
  }

  async check() {
    const health = await this.json('/health');
    await this.authenticate();
    return health;
  }

  // Which memory this connection writes to: the server, and the account and
  // user OV authenticated. An API key overrides configured headers, so a new
  // key for the same user keeps the namespace; a server that does not report
  // the account under a key is bound to the key itself. The daemon binds its
  // session sync to it (ov-session-context.mjs), and `ovsa setup` compares
  // it to tell a switch of OpenViking from a new key.
  async identity() {
    const health = await this.json('/health');
    const user = await this.authenticate() ?? health.user_id ?? (this.user || null);
    const account = health.account_id
      ?? (health.auth_mode === 'api_key' ? this.headers['X-API-Key'] : this.headers['X-OpenViking-Account']) ?? null;
    return { health, namespace: createHash('sha256').update(JSON.stringify([this.url, account, user])).digest('hex') };
  }
}
