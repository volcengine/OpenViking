// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import fs from 'node:fs';

// Transport metadata is not part of the server's business result.
export const OV_HTTP_STATUS = Symbol('ov-http-status');

// Only protocol identifiers are safe to pass to tools. Validation messages,
// arbitrary locations and rejected values may contain user data or credentials.
const REQUEST_CODES = new Set(['INVALID_ARGUMENT', 'INVALID_URI', 'UNSUPPORTED_URI', 'UNSUPPORTED_MODE', 'GIT_AUTH_FAILED', 'SKILL_INVALID']);
const REQUEST_FIELDS = new Set(['query', 'limit', 'target_uri', 'context_type', 'search_type', 'score_threshold', 'mode', 'uri',
  'offset', 'recursive', 'to', 'parent', 'url', 'path', 'temp_file_id', 'content', 'session_id']);
const VALIDATION_TYPES = new Set(['missing', 'extra_forbidden', 'literal_error', 'enum', 'string_type', 'int_parsing',
  'greater_than_equal', 'less_than_equal', 'value_error', 'value_error.missing', 'value_error.extra']);

const KEYWORDS_UNAVAILABLE = 'Keyword search is not supported by the configured vector backend, or full-text indexing is not enabled for the content field.';

function validationSummary(data) {
  const parts = [];
  if (REQUEST_CODES.has(data?.error?.code)) parts.push(data.error.code);
  const issues = data?.error?.details?.validation_errors ?? data?.detail;
  if (Array.isArray(issues)) {
    for (const issue of issues.slice(0, 4)) {
      const location = Array.isArray(issue?.loc) ? issue.loc : [];
      const field = (['body', 'query', 'path', 'header'].includes(location[0]) ? location.slice(1) : location)
        .find((name) => REQUEST_FIELDS.has(name));
      const kind = VALIDATION_TYPES.has(issue?.type) ? issue.type : null;
      if (field || kind) parts.push([field, kind].filter(Boolean).join(' / '));
    }
  }
  return [...new Set(parts)].join(', ');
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
      throw Object.assign(new OVUnavailableError(
        `OpenViking request failed${response ? ` (HTTP ${response.status})` : ' or timed out'}`,
        response?.status,
      ), { timedOut: error?.name === 'TimeoutError' });
    }
  }

  async send(route, init, timeoutMs) {
    let response;
    let keywordsUnavailable = false;
    let validation = '';
    try {
      response = await this.fetch(`${this.url}${route}`, {
        ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
      const text = await response.text();
      if (text.length > 8_000_000) throw new Error();
      const data = JSON.parse(text);
      if (!response.ok || data.status !== 'ok') {
        if ([400, 422].includes(response.status)) validation = validationSummary(data);
        keywordsUnavailable = response.status === 400 && route === '/api/v1/search/search'
          && data?.error?.code === 'INVALID_ARGUMENT' && data.error.message === KEYWORDS_UNAVAILABLE;
        throw new Error();
      }
      Object.defineProperty(data, OV_HTTP_STATUS, { value: response.status });
      return data;
    } catch (error) {
      // Never expose credentials, URLs, or response bodies. A request that ran
      // out of time says so: unlike a refused connection, it tells nothing
      // about other requests.
      throw Object.assign(new OVUnavailableError(
        `OpenViking request failed${response ? ` (HTTP ${response.status})` : ' or timed out'}`,
        response?.status,
      ), { timedOut: error?.name === 'TimeoutError', validation, keywordsUnavailable });
    }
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
