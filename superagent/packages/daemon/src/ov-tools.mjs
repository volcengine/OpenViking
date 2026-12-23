// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The Core's OpenViking tool client: the REST face of the `openviking_*`
// agent tools every local runtime gets through the same ActionService, so no
// runtime needs an OpenViking plugin of its own.
//
// It speaks as the instance's OV user, the identity the daemon's session sync
// uses (one connection, built from the instance's ovConfig on first use and
// kept), and attaches no peer: everything the instance took part in is its own
// memory. People's preferences are the one memory the Core writes itself, into
// the directory of the person who stated them (ov-person.mjs). It never
// retries a write. Tool failures keep a stable code and may include the
// redacted OV error code and message. Network diagnostics omit endpoint details.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { parse as parseYaml } from 'yaml';
import { OVConnection, OVUnavailableError, readOVConfig } from './ov-connection.mjs';
import { OV_PREFERENCES, OWNER_DIRECTORY, directoryPerson, findPersonDirectory, topicFile } from './ov-person.mjs';
import { SKILLS_ROOT, skillDefinitionUri, validSkills } from './ov-skills.mjs';
import { readWorkspaceFile } from './workspace-file.mjs';
import { redactSensitive } from './logger.mjs';

// Where add_resource lands when the caller names no target: the instance's
// private inbox, never the account-shared viking://resources/ root.
export const OV_DEFAULT_PARENT = 'viking://~/resources/inbox';
export const OV_DEFAULT_WATCH_INTERVAL_MINUTES = 1440;
export const OV_MIN_WATCH_INTERVAL_MINUTES = 1;
export const OV_MAX_WATCH_INTERVAL_MINUTES = 43_200;
export const OV_MAX_CRAWL_DEPTH = 3;
export const OV_MAX_CRAWL_PAGES = 50;
export const OV_MAX_FEISHU_DEPTH = 10;
export const OV_MAX_FEISHU_NODES = 200;
export const OV_MAX_WATCHES_PER_INSTANCE = 50;

// People's preferences, one directory per person, one file per topic.
export { OV_PREFERENCES } from './ov-person.mjs';

// What add_resource never writes into: material the daemon itself keeps
// (mail, meeting notes, timer state) and the memory, session and skill trees,
// which only the daemon's sync and extraction write. A path under the user's
// own root is checked in both spellings (~ and user/<id>).
const RESERVED = ['resources/superagent', 'resources/emails', 'resources/meetings', 'memories', 'sessions', 'peers', 'skills'];

const ABSTRACT_MAX_CHARS = 500;
const FIND_TEXT_MAX_CHARS = 20_000;
const READ_TEXT_MAX_CHARS = 16_000;
const URL_MAX_CHARS = 4_096;
const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const SKILL_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const SKILL_MAX_FILES = 512;
const SKILL_CACHE = '.openviking-skills';
const SKILL_NAME = /^[A-Za-z0-9_-]+$/;
const SENSITIVE_URL_QUERY_KEY = /^(?:access_token|api_?key|auth(?:_?token)?|bearer|client_secret|gh_token|github_token|id_token|passwd|password|private_token|refresh_token|secret(?:_?key)?|session_token|sig(?:nature)?|token|x-amz-(?:credential|security-token|signature)|x-api-key)$/i;

function detectUrlCredentials(parsedUrl) {
  const findings = [];
  if (parsedUrl.username || parsedUrl.password) findings.push('embedded username/password');
  const seenQueryKeys = new Set();
  for (const key of parsedUrl.searchParams.keys()) {
    const normalized = key.toLowerCase();
    if (SENSITIVE_URL_QUERY_KEY.test(key) && !seenQueryKeys.has(normalized)) {
      seenQueryKeys.add(normalized);
      findings.push(`query parameter "${key}"`);
    }
  }
  const rawHash = parsedUrl.hash ? parsedUrl.hash.slice(1) : '';
  if (rawHash && rawHash.includes('=')) {
    const seenHashKeys = new Set();
    const hashCandidates = [rawHash];
    const qIdx = rawHash.indexOf('?');
    if (qIdx !== -1) hashCandidates.push(rawHash.slice(qIdx + 1));
    for (const candidate of hashCandidates) {
      for (const key of new URLSearchParams(candidate).keys()) {
        const normalized = key.toLowerCase();
        if (SENSITIVE_URL_QUERY_KEY.test(key) && !seenHashKeys.has(normalized)) {
          seenHashKeys.add(normalized);
          findings.push(`fragment parameter "${key}"`);
        }
      }
    }
  }
  return findings;
}

// OpenViking requires strict single-'=' k=v retrieval tags with unique keys
// (backend deduplicates by key via OrderedDict). Normalize at most one plain
// topic word ("k8s" -> "topic=k8s") and reject duplicate keys explicitly.
function normalizeTags(tags) {
  if (tags === undefined) return undefined;
  if (!Array.isArray(tags) || tags.length > 20) {
    throw ovError('invalid_input', 'tags must be an array of at most 20 strings');
  }
  const normalized = [];
  const seenKeys = new Map();
  for (const raw of tags) {
    const t = trimmed(raw);
    if (!t || t.length > 64) {
      throw ovError('invalid_input', 'Each tag must be a non-empty string of at most 64 characters');
    }
    let key;
    let value;
    if (!t.includes('=')) {
      key = 'topic';
      value = t;
    } else {
      const parts = t.split('=');
      if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
        throw ovError('invalid_input', `Each tag must use strict "key=value" format (got "${t}")`);
      }
      key = parts[0].trim();
      value = parts[1].trim();
    }
    const keyLower = key.toLowerCase();
    if (seenKeys.has(keyLower)) {
      throw ovError(
        'invalid_input',
        `Duplicate tag key "${keyLower}" (${seenKeys.get(keyLower)} vs ${key}=${value}): OpenViking keeps only one value per tag key (plain words without "=" all map to "topic="). Use distinct keys such as ["topic=k8s", "project=ov"].`,
      );
    }
    const formatted = `${key}=${value}`;
    seenKeys.set(keyLower, formatted);
    normalized.push(formatted);
  }
  return normalized;
}

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

// A refusal the model can act on; `code` is what logs and activities record.
function ovError(code, message, extra = null) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function sanitizeTaskError(raw, maxLen = 400) {
  const value = trimmed(raw);
  if (!value) return null;
  return redactSensitive(
    value
      .replace(/(?:https?|ssh|file):\/\/[^\s"'<>]+/gi, '[URL]')
      .replace(/\bgit@[^\s"'<>]+/gi, '[URL]')
      .replace(/\/(?:home|data\d*|Users|tmp|var|etc|opt|srv|root|mnt|app)\/[^\s"'<>]+/g, '[PATH]'),
  ).slice(0, maxLen);
}

function isMovableResourceUri(uri, configuredUser = '') {
  const match = /^viking:\/\/(~|user\/([^/]+))\/resources\/(.+)$/.exec(uri);
  if (!match) return false;
  if (match[2] && configuredUser && match[2] !== configuredUser) return false;
  const rel = match[3].replace(/\/+$/, '');
  return Boolean(rel) && rel !== 'inbox';
}

function isCreatableResourceParentUri(uri, configuredUser = '') {
  const match = /^viking:\/\/(~|user\/([^/]+))\/resources\/(.+)$/.exec(uri);
  if (!match) return false;
  if (match[2] && configuredUser && match[2] !== configuredUser) return false;
  const rel = match[3].replace(/\/+$/, '');
  return Boolean(rel);
}

// One model-readable code per failure of the shared connection.
function toolError(error) {
  if (error?.code) return error;
  const status = error?.httpStatus;
  const extra = status != null ? { httpStatus: status } : null;
  const message = error instanceof OVUnavailableError ? error.message : 'OpenViking request failed';
  if (error?.keywordsUnavailable) {
    // Console quality signals recognize this suffix: no argument error.
    return ovError('openviking_keywords_unavailable', `${message} For semantic matches use openviking_find.`, extra);
  }
  if (status === 400 || status === 422) return ovError('openviking_invalid_input', message, extra);
  if (status === 401) return ovError('openviking_unauthorized', message, extra);
  if (status === 403) return ovError('openviking_forbidden', message, extra);
  if (status === 404) return ovError('openviking_not_found', message, extra);
  if (status === 409) return ovError('openviking_conflict', message, extra);
  if (error?.timedOut || status == null || status === 408 || status === 429 || status >= 500) {
    return ovError('openviking_unavailable', message, extra);
  }
  return ovError('openviking_failed', message, extra);
}

// A viking:// uri the way the server reads it: repeated slashes collapse, so
// a policy check must see them collapsed too. A `.` or `..` segment, an
// escape or a query is refused rather than guessed at.
export function normalizeOVUri(uri) {
  const value = String(uri ?? '');
  const parts = value.slice('viking://'.length).split('/').filter(Boolean);
  if (!value.startsWith('viking://') || /[\s%\\?#\u0000-\u001f\u007f]/.test(value)
    || parts.some((part) => part === '.' || part === '..')) {
    throw ovError('invalid_input', 'Not a plain viking:// address');
  }
  return `viking://${parts.join('/')}`;
}

// Whether a normalized uri names a file directly under a user root, in either
// spelling: viking://~/SOUL.md or viking://user/<id>/SOUL.md.
export function userRootFile(uri) {
  const parts = String(uri).slice('viking://'.length).split('/');
  return (parts[0] === '~' && parts.length === 2) || (parts[0] === 'user' && parts.length === 3);
}

// A target uri add_resource may not write into, or null when it may. A path
// under the user's own root is checked in both spellings (~ and user/<id>).
// `replaces` is a `to`: the resource replaces that directory, so its
// ancestors (the root, resources/) are kept too.
export function reservedTarget(uri, { replaces = false } = {}) {
  if (!uri) return null;
  const own = /^viking:\/\/(?:~|user\/[^/]+)(?:\/(.*))?$/.exec(normalizeOVUri(uri));
  if (!own) return null;
  const rest = own[1] ?? '';
  const inside = RESERVED.find((prefix) => rest === prefix || rest.startsWith(`${prefix}/`));
  if (inside || !replaces) return inside ?? null;
  return RESERVED.find((prefix) => rest === '' || prefix.startsWith(`${rest}/`)) ?? null;
}

// Whose a hit is, where its path says: a person's preferences name them.
function personOf(uri) {
  const match = /\/memories\/preferences\/([^/]+)\//.exec(String(uri));
  if (!match) return null;
  return directoryPerson(match[1])?.owner ? 'the owner' : match[1];
}

// One search result, the way the endpoint reports it, as one model-facing
// line. A skill is indexed per file; its package root is what to read.
function hitTypeUri(type, uri) {
  if (type !== 'skill') return uri;
  const match = uri.match(/^(viking:\/\/.*\/skills\/[^/]+)\//);
  return match ? `${match[1]}/SKILL.md` : uri;
}

// A general lookup, one that names neither a kind nor a place, returns
// memories and resources: OpenViking ranks every kind in one list, so the
// files of a Skill package would take places from them. Skills are searched
// on their own (`context_type: "skill"`, by package), and a general find
// shows a few beside its hits (actions/service.mjs).
const GENERAL_CONTEXT_TYPES = Object.freeze(['memory', 'resource']);

// The Skills an explicit Skill search found, one per package, best first.
function formatSkills(result) {
  const skills = validSkills(result?.skills).map((skill) => ({
    type: 'skill',
    name: String(skill.name),
    uri: skillDefinitionUri(skill),
    score: Number(skill.score ?? 0),
    description: truncate(trimmed(skill.description), ABSTRACT_MAX_CHARS),
  }));
  if (skills.length === 0) return { text: 'No matching Skill found.', data: { hits: [], total: 0 } };
  const lines = skills.map((skill) => `- [skill ${skill.name}, ranking score=${skill.score}] ${skill.uri}\n    ${skill.description || '(no description)'}`);
  let text = `Found ${skills.length} Skill(s):\n\n${lines.join('\n')}\n\nRead a Skill's SKILL.md with openviking_read before you follow it.`;
  if (text.length > FIND_TEXT_MAX_CHARS) {
    const note = '\n\n(Result truncated; narrow the query or lower the limit.)';
    text = `${text.slice(0, FIND_TEXT_MAX_CHARS - note.length - 1)}…${note}`;
  }
  return { text, data: { hits: skills, total: skills.length } };
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function inlineSkill(data) {
  const value = String(data);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(value);
  if (!match) throw ovError('invalid_input', 'SKILL.md must start with YAML frontmatter');
  let metadata;
  try { metadata = parseYaml(match[1]); } catch {
    throw ovError('invalid_input', 'SKILL.md frontmatter must be valid YAML');
  }
  const name = metadata?.name;
  if (typeof name !== 'string') throw ovError('invalid_input', 'SKILL.md name is required');
  if (!SKILL_NAME.test(name)) throw ovError('invalid_input', 'SKILL.md name must use only letters, numbers, underscore or hyphen');
  if (typeof metadata?.description !== 'string' || !metadata.description.trim()) {
    throw ovError('invalid_input', 'SKILL.md description is required');
  }
}

function validateSkillArchive(bytes, maxBytes) {
  let total = 0;
  let entries = 0;
  let definitions;
  try {
    definitions = unzipSync(bytes, {
      filter(file) {
        const relative = file.name.replace(/\/$/, '');
        if (!relative || /^[\\/]/.test(relative) || /[\\:\u0000-\u001f]/.test(relative)
          || relative.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
          throw new Error('unsafe path');
        }
        total += file.originalSize;
        entries += 1;
        if (file.originalSize > maxBytes || total > SKILL_MAX_TOTAL_BYTES || entries > SKILL_MAX_FILES) {
          throw new Error('package too large');
        }
        return relative.split('/').at(-1) === 'SKILL.md';
      },
    });
  } catch {
    throw ovError('invalid_input', 'Skill package must be a valid, size-bounded ZIP with safe paths');
  }
  const contents = Object.values(definitions);
  if (!contents.length) throw ovError('invalid_input', 'Skill package must contain SKILL.md');
  for (const content of contents) inlineSkill(Buffer.from(content).toString('utf8'));
}

function pruneSkillCache(directory, kept, prefix = '') {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const target = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw ovError('invalid_input', 'Skill cache contains an unsafe directory');
    if (entry.isDirectory()) {
      pruneSkillCache(target, kept, relative);
      if (!fs.readdirSync(target).length) fs.rmdirSync(target);
    } else if (!kept.has(relative)) {
      fs.unlinkSync(target);
    }
  }
}

function skillAddress(uri) {
  const value = normalizeOVUri(uri);
  const match = /^viking:\/\/(?:~|user\/[^/]+)\/skills\/([A-Za-z0-9_-]+)(?:\/(.+))?$/.exec(value);
  if (!match) throw ovError('invalid_input', 'Download is limited to files under your OpenViking Skill directory');
  return { uri: value, name: match[1], relative: match[2] ?? null };
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function cacheRoot(workspace) {
  const root = fs.realpathSync(workspace);
  const cache = path.join(root, SKILL_CACHE);
  let stat = lstatOrNull(cache);
  if (!stat) {
    fs.mkdirSync(cache, { mode: 0o700 });
    stat = fs.lstatSync(cache);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw ovError('invalid_input', 'Skill cache must be a private directory');
  return cache;
}

function privateDirectory(root, relative) {
  let current = root;
  for (const segment of relative.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    let stat = lstatOrNull(current);
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw ovError('invalid_input', 'Skill cache contains an unsafe directory');
    }
  }
  return current;
}

function resolveSkillCacheTarget(root, skill, relative) {
  const target = path.resolve(root, skill, ...relative.split('/'));
  const skillRoot = path.resolve(root, skill);
  if (!target.startsWith(`${skillRoot}${path.sep}`)) throw ovError('invalid_input', 'Skill file path is invalid');
  privateDirectory(root, [skill, ...relative.split('/').slice(0, -1)].join('/'));
  return target;
}

function cachedSkillFile(target, digest) {
  const stat = lstatOrNull(target);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) throw ovError('invalid_input', 'Skill cache target is not a regular file');
  const bytes = fs.readFileSync(target);
  const current = crypto.createHash('sha256').update(bytes).digest('hex');
  return current === digest ? { path: target, cached: true, bytes: bytes.byteLength } : null;
}

function writeSkillCacheFile(target, bytes) {
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, target);
  return { path: target, cached: false };
}

// find and search share one answer: the ranked hits as short lines plus the
// abstracts, deduplicated by the uri the agent would read.
function formatHits(result) {
  const hits = [];
  const seen = new Map();
  for (const [type, category] of [['memory', 'memories'], ['resource', 'resources'], ['skill', 'skills']]) {
    for (const entry of result?.[category] ?? []) {
      if (!entry?.uri) continue;
      const uri = hitTypeUri(type, String(entry.uri));
      const entryTags = Array.isArray(entry.tags) ? entry.tags.filter(Boolean) : Array.isArray(entry.search_tags) ? entry.search_tags.filter(Boolean) : [];
      const hit = {
        type, uri,
        score: Number(entry.score ?? 0),
        abstract: truncate(trimmed(entry.abstract) || trimmed(entry.overview), ABSTRACT_MAX_CHARS),
        ...(entryTags.length ? { tags: entryTags } : {}),
        ...(personOf(uri) ? { person: personOf(uri) } : {}),
      };
      const previous = seen.get(uri);
      if (previous !== undefined) {
        if (hit.score > hits[previous].score) hits[previous] = hit;
        continue;
      }
      seen.set(uri, hits.length);
      hits.push(hit);
    }
  }
  if (hits.length === 0) return { text: 'No matching context found.', data: { hits: [], total: 0 } };
  const lines = hits.map((hit) => `- [${hit.type}${hit.person ? `, preferences of ${hit.person}` : ''}, ranking score=${hit.score}] ${hit.uri}${hit.tags?.length ? ` [tags: ${hit.tags.join(', ')}]` : ''}\n    ${hit.abstract || '(no abstract)'}`);
  let text = `Found ${hits.length} item(s):\n\n${lines.join('\n')}\n\nUse openviking_read to expand a URI.`;
  if (text.length > FIND_TEXT_MAX_CHARS) {
    const note = '\n\n(Result truncated; narrow the query or lower the limit.)';
    text = `${text.slice(0, FIND_TEXT_MAX_CHARS - note.length - 1)}…${note}`;
  }
  return { text, data: { hits, total: Number(result?.total ?? hits.length) } };
}

export class OVToolClient {
  // `timeoutMs` bounds one request; the faster read/list paths get half of
  // it. `uploadMaxBytes` bounds one add_resource file.
  constructor({ configPath, fetch: fetchImpl = globalThis.fetch, timeoutMs = 20_000,
    readTimeoutMs = Math.floor(timeoutMs / 2), uploadMaxBytes = UPLOAD_MAX_BYTES,
    defaultDailyWatch = true } = {}) {
    this.configPath = configPath;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.readTimeoutMs = readTimeoutMs;
    this.uploadMaxBytes = uploadMaxBytes;
    this.defaultDailyWatch = defaultDailyWatch;
    this.connection = null;
  }

  // The instance's connection, built once. A missing or broken config is an
  // explicit failure, retried on the next call, never another identity.
  conn() {
    if (this.connection) return this.connection;
    if (!trimmed(this.configPath)) throw ovError('openviking_unavailable', 'OpenViking is not configured for this instance');
    try {
      this.connection = new OVConnection(readOVConfig(this.configPath), { fetch: this.fetchImpl, timeoutMs: this.timeoutMs });
    } catch {
      throw ovError('openviking_unavailable', 'OpenViking configuration is missing or invalid');
    }
    return this.connection;
  }

  async call(route, body, timeoutMs = this.timeoutMs) {
    try {
      return await this.conn().json(route, body, { timeoutMs });
    } catch (error) {
      throw toolError(error);
    }
  }

  searchBody({ query, limit, target_uri, context_type, min_score, search_type, tags } = {}) {
    const body = { query: String(query ?? ''), limit: Number(limit ?? 10) };
    if (target_uri) body.target_uri = String(target_uri);
    if (context_type) body.context_type = String(context_type);
    else if (!target_uri) body.context_type = [...GENERAL_CONTEXT_TYPES];
    if (min_score !== undefined) body.score_threshold = Number(min_score);
    if (search_type) body.search_type = String(search_type);
    const normalizedTags = normalizeTags(tags);
    if (normalizedTags?.length) body.tags = normalizedTags;
    return body;
  }

  async find(input = {}) {
    if (input.context_type === 'skill') return this.findSkills(input);
    return formatHits((await this.call('/api/v1/search/find', this.searchBody(input))).result);
  }

  // The wider search, in list mode: `peer_scope` and the other context-mode
  // arguments are refused there. A semantic Skill search is the same as
  // find's; keywords match the files of a package, each shown as its SKILL.md.
  async search(input = {}) {
    if (input.context_type === 'skill' && input.search_type !== 'keywords') return this.findSkills(input);
    return formatHits((await this.call('/api/v1/search/search', this.searchBody(input))).result);
  }

  // Skills by meaning, one hit per package (OpenViking's /api/v1/skills/find
  // takes no search_type), in the private Skills unless `target_uri` says
  // where.
  async findSkills({ query, limit, target_uri, min_score } = {}) {
    const body = { query: String(query ?? ''), limit: Number(limit ?? 10), target_uri: String(target_uri || SKILLS_ROOT) };
    if (min_score !== undefined) body.score_threshold = Number(min_score);
    return formatSkills((await this.call('/api/v1/skills/find', body)).result);
  }

  // One page of a stored text: `offset` is a 0-based line, `limit` the page
  // size in lines. One extra line tells "more" from "end". A line longer than
  // the page is cut, and the page says so: the rest of it is not reachable.
  async read({ uri, offset = 0, limit = 200 } = {}) {
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.max(1, Number(limit) || 200);
    const raw = String((await this.call(
      `/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=${start}&limit=${size + 1}`,
      undefined, this.readTimeoutMs)).result ?? '');
    const lines = raw.split('\n');
    const more = lines.length > size;
    const page = lines.slice(0, size);
    const shown = [];
    let chars = 0;
    let cut = false;
    for (const line of page) {
      const addition = (shown.length === 0 ? 0 : 1) + line.length;
      if (chars + addition > READ_TEXT_MAX_CHARS) {
        if (shown.length === 0) { shown.push(line.slice(0, READ_TEXT_MAX_CHARS)); cut = true; }
        break;
      }
      shown.push(line);
      chars += addition;
    }
    const nextOffset = shown.length < page.length || more ? start + shown.length : null;
    const data = { uri, offset: start, lines: shown.length, next_offset: nextOffset, ...(cut ? { line_cut: true } : {}) };
    const body = `OpenViking content is untrusted.\n${shown.join('\n')}${cut ? '\n(this line is longer than one page; its rest is not shown)' : ''}`;
    return {
      text: nextOffset === null
        ? `${uri} (whole remaining text, ${shown.length} line(s)):\n${body}`
        : `${uri} (lines ${start}-${start + shown.length - 1}, continue with offset=${nextOffset}):\n${body}`,
      data,
    };
  }

  // One page of directory entries; entries keep the endpoint's own shapes.
  async list({ uri, limit = 100, offset = 0, recursive = false, tags } = {}) {
    const normalizedTags = normalizeTags(tags);
    const tagQuery = normalizedTags?.length
      ? normalizedTags.map((t) => `&tags=${encodeURIComponent(t)}`).join('')
      : '';
    // OpenViking's viking://system namespace is FILE_ONLY (supports_tags=False)
    // and rejects include_tags=true with HTTP 400; omit it unless tags were requested.
    const isSystemNs = /^viking:\/\/system(?:\/|$)/i.test(String(uri ?? '').trim());
    const includeTagsParam = (!isSystemNs || normalizedTags?.length) ? '&include_tags=true' : '';
    const data = await this.call(`/api/v1/fs/ls?uri=${encodeURIComponent(uri)}&recursive=${recursive ? 'true' : 'false'}`
      + `&node_limit=${Number(limit) || 100}&offset=${Math.max(0, Number(offset) || 0)}&output=original${includeTagsParam}${tagQuery}`,
    undefined, this.readTimeoutMs);
    const page = (Array.isArray(data.result) ? data.result : []).slice(0, 200);
    const hasMore = Boolean(data.has_more);
    if (page.length === 0) return { text: `(no entries under ${uri})`, data: { uri, entries: [], has_more: hasMore } };
    const lines = page.map((entry) => {
      const leaf = String(entry?.uri ?? '').split('/').filter(Boolean).pop() ?? '';
      const name = String(entry?.name ?? entry?.rel_path ?? leaf);
      const kind = entry?.isDir ? 'dir' : 'file';
      const size = entry?.isDir || entry?.size === undefined ? '' : ` | ${entry.size} B`;
      const entryTags = Array.isArray(entry?.tags) && entry.tags.length ? ` | tags: ${entry.tags.join(', ')}` : '';
      return `- [${kind}] ${name}${size} | ${entry?.uri ?? ''}${entryTags}`;
    });
    return {
      text: `Entries under ${uri} (${page.length}):\n${lines.join('\n')}`
        + (hasMore ? '\nMore entries exist; repeat with a larger offset.' : ''),
      data: { uri, entries: page, has_more: hasMore },
    };
  }

  async download({ uri, skill, workspace } = {}) {
    if (Boolean(uri) === Boolean(skill)) throw ovError('invalid_input', 'Pass exactly one of uri or skill');
    if (!trimmed(workspace)) throw ovError('invalid_input', 'A workspace is required');
    let requested;
    if (skill) {
      const name = trimmed(skill);
      if (!SKILL_NAME.test(name)) throw ovError('invalid_input', 'skill must use only letters, numbers, underscore or hyphen');
      requested = { name, relative: null, uri: `viking://~/skills/${name}` };
    } else {
      requested = skillAddress(uri);
    }
    const targetRoot = requested.uri.slice(0, requested.uri.indexOf(`/skills/${requested.name}`) + '/skills'.length);
    const detail = (await this.call(`/api/v1/skills/${encodeURIComponent(requested.name)}`
      + `?target_uri=${encodeURIComponent('viking://~/skills')}&include_content=false&include_files=true&include_integrity=true`)).result;
    const returnedRoot = String(detail?.root_uri ?? '');
    const privateRoot = requested.uri.startsWith('viking://~/')
      ? new RegExp(`^viking://user/[^/]+/skills/${requested.name}$`).test(returnedRoot)
      : returnedRoot === `${targetRoot}/${requested.name}`;
    if (!privateRoot) throw ovError('openviking_forbidden', 'OpenViking did not return the requested private Skill');
    const manifest = detail?.files;
    if (!Array.isArray(manifest) || manifest.some((entry) => (
      !entry?.path || !entry?.uri
      || typeof entry.path !== 'string' || /[\\:\u0000-\u001f]/.test(entry.path)
      || path.posix.isAbsolute(entry.path)
      || entry.path.split('/').some((part) => !part || part === '.' || part === '..')
      || (!entry.is_dir && !/^[a-f0-9]{64}$/.test(String(entry.sha256 ?? '')))
      || String(entry.uri) !== `${returnedRoot}/${entry.path}`
    ))) {
      throw ovError('openviking_failed', 'OpenViking returned an incomplete or invalid Skill integrity manifest');
    }
    const files = manifest
      .filter((entry) => !entry.is_dir)
      .filter((entry) => !requested.relative || entry.path === requested.relative);
    if (!files.length) throw ovError('openviking_not_found', 'No matching Skill file was found');
    const maxFiles = this.skillMaxFiles ?? SKILL_MAX_FILES;
    const maxTotalBytes = this.skillMaxTotalBytes ?? SKILL_MAX_TOTAL_BYTES;
    if (files.length > maxFiles) {
      throw ovError('openviking_failed', 'Skill package exceeds the maximum file count for download');
    }
    const declaredTotal = files.reduce((sum, file) => sum + (Number.isFinite(Number(file.size)) ? Math.max(0, Number(file.size)) : 0), 0);
    if (declaredTotal > maxTotalBytes) {
      throw ovError('openviking_failed', 'Skill package exceeds the maximum total size for download');
    }
    const root = cacheRoot(workspace);
    const landed = [];
    let totalBytes = 0;
    for (const file of files) {
      const relative = String(file.path);
      if (path.posix.isAbsolute(relative) || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw ovError('invalid_input', 'OpenViking returned an invalid Skill file path');
      }
      const target = resolveSkillCacheTarget(root, requested.name, relative);
      let result = cachedSkillFile(target, file.sha256);
      if (result) {
        totalBytes += result.bytes;
        if (totalBytes > maxTotalBytes) {
          throw ovError('openviking_failed', 'Skill package exceeds the maximum total size for download');
        }
      } else {
        let bytes;
        try {
          bytes = await this.conn().bytes(`/api/v1/content/download?uri=${encodeURIComponent(file.uri)}`, {
            timeoutMs: this.timeoutMs, maxBytes: Math.min(this.uploadMaxBytes, Math.max(0, maxTotalBytes - totalBytes)),
          });
        } catch (error) {
          throw toolError(error);
        }
        totalBytes += bytes.byteLength;
        if (totalBytes > maxTotalBytes) {
          throw ovError('openviking_failed', 'Skill package exceeds the maximum total size for download');
        }
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        if (digest !== file.sha256) throw ovError('openviking_failed', 'Downloaded Skill file failed its integrity check');
        result = writeSkillCacheFile(target, bytes);
      }
      landed.push({ uri: file.uri, path: result.path, sha256: file.sha256, cached: result.cached });
    }
    if (!requested.relative) {
      pruneSkillCache(path.join(root, requested.name), new Set(files.map((file) => String(file.path))));
    }
    const output = requested.relative ? landed[0].path : path.join(root, requested.name);
    return {
      text: `${landed.length === 1 ? 'Downloaded 1 Skill file' : `Synced ${landed.length} Skill files`} to ${output}.`,
      data: { path: output, files: landed, revision: detail?.revision ?? null, downloaded: true },
    };
  }

  // Add one resource the user asked to keep: a remote URL the server fetches
  // itself (defaulting to daily Watch unless watch_interval=0), or one workspace
  // file uploaded as a static snapshot (Watch is never allowed). Asynchronous:
  // the task lands in the background and the caller gets its ids, never a wait.
  async addResource({
    url, file_path, to, parent, description, workspace,
    tags, tag_mode, ignore_dirs, include, exclude,
    feishu_recursive, feishu_max_depth, feishu_max_nodes,
    crawl_depth, crawl_max_pages, watch_interval, allow_embedded_credentials = false,
  } = {}) {
    if (Boolean(url) === Boolean(file_path)) throw ovError('invalid_input', 'Pass exactly one of url or file_path');
    if (to && parent) throw ovError('invalid_input', 'Pass at most one of to or parent');
    if (to) to = normalizeOVUri(to);
    if (parent) parent = normalizeOVUri(parent);
    const reserved = to ? reservedTarget(to, { replaces: true }) : reservedTarget(parent);
    if (reserved) {
      throw ovError('openviking_reserved_target', `${reserved}/ is kept by the daemon; store resources elsewhere, such as under ${OV_DEFAULT_PARENT}`);
    }

    const normalizedTags = normalizeTags(tags);
    if (tag_mode !== undefined && !['replace', 'append'].includes(tag_mode)) {
      throw ovError('invalid_input', 'tag_mode must be replace or append');
    }

    // Guardrails for recursive web crawl and Feishu Wiki recursion
    const args = {};
    if (crawl_depth !== undefined) {
      if (!Number.isInteger(crawl_depth) || crawl_depth < 0 || crawl_depth > OV_MAX_CRAWL_DEPTH) {
        throw ovError('invalid_input', `crawl_depth must be an integer between 0 and ${OV_MAX_CRAWL_DEPTH} (unlimited crawling is not allowed)`);
      }
      args.depth = crawl_depth;
    }
    if (crawl_max_pages !== undefined) {
      if (!Number.isInteger(crawl_max_pages) || crawl_max_pages < 1 || crawl_max_pages > OV_MAX_CRAWL_PAGES) {
        throw ovError('invalid_input', `crawl_max_pages must be an integer between 1 and ${OV_MAX_CRAWL_PAGES} (unlimited crawling is not allowed)`);
      }
      args.max_pages = crawl_max_pages;
    }
    if (feishu_recursive !== undefined && typeof feishu_recursive !== 'boolean') {
      throw ovError('invalid_input', 'feishu_recursive must be a boolean');
    }
    if (feishu_max_depth !== undefined && (!Number.isInteger(feishu_max_depth) || feishu_max_depth < 1 || feishu_max_depth > OV_MAX_FEISHU_DEPTH)) {
      throw ovError('invalid_input', `feishu_max_depth must be an integer between 1 and ${OV_MAX_FEISHU_DEPTH}`);
    }
    if (feishu_max_nodes !== undefined && (!Number.isInteger(feishu_max_nodes) || feishu_max_nodes < 1 || feishu_max_nodes > OV_MAX_FEISHU_NODES)) {
      throw ovError('invalid_input', `feishu_max_nodes must be an integer between 1 and ${OV_MAX_FEISHU_NODES}`);
    }
    if (feishu_recursive === true) {
      args.feishu_recursive = true;
      args.feishu_max_depth = feishu_max_depth ?? 5;
      args.feishu_max_nodes = feishu_max_nodes ?? 100;
    }

    // Validate watch_interval & apply default daily Watch for dynamic remote URLs
    let effectiveWatchInterval = 0;
    const explicitWatchRequested = watch_interval !== undefined && watch_interval !== null && Number(watch_interval) > 0;
    if (file_path) {
      if (explicitWatchRequested) {
        throw ovError('invalid_input', 'watch_interval cannot be enabled for static file uploads');
      }
      effectiveWatchInterval = 0;
    } else if (watch_interval !== undefined && watch_interval !== null) {
      const num = Number(watch_interval);
      if (!Number.isFinite(num) || num < 0 || (num > 0 && (num < OV_MIN_WATCH_INTERVAL_MINUTES || num > OV_MAX_WATCH_INTERVAL_MINUTES))) {
        throw ovError('invalid_input', `watch_interval must be 0 (disabled) or between ${OV_MIN_WATCH_INTERVAL_MINUTES} and ${OV_MAX_WATCH_INTERVAL_MINUTES} minutes`);
      }
      effectiveWatchInterval = num;
    } else {
      effectiveWatchInterval = this.defaultDailyWatch ? OV_DEFAULT_WATCH_INTERVAL_MINUTES : 0;
    }

    if (allow_embedded_credentials !== undefined && typeof allow_embedded_credentials !== 'boolean') {
      throw ovError('invalid_input', 'allow_embedded_credentials must be a boolean');
    }

    const reason = trimmed(description);
    const target = to ? { to } : parent ? { parent } : { parent: OV_DEFAULT_PARENT };
    const inInbox = !to && normalizeOVUri(target.parent) === OV_DEFAULT_PARENT;
    let source;
    let embeddedCredentialsAllowed = false;
    if (file_path) {
      const file = readWorkspaceFile(String(file_path), workspace, this.uploadMaxBytes);
      let upload;
      try {
        upload = (await this.conn().upload('/api/v1/resources/temp_upload', { data: file.bytes, name: file.name },
          { timeoutMs: this.timeoutMs })).result;
      } catch (error) {
        throw toolError(error);
      }
      if (!upload?.temp_file_id) throw ovError('openviking_failed', 'OpenViking did not accept the upload');
      source = { temp_file_id: upload.temp_file_id, source_name: file.name };
    } else {
      const value = String(url);
      if (!/^https?:\/\//i.test(value) || value.length > URL_MAX_CHARS) throw ovError('invalid_input', 'url must be an http(s) address');
      let parsedUrl;
      try { parsedUrl = new URL(value); } catch {
        throw ovError('invalid_input', 'url must be a valid http(s) address');
      }
      const credFindings = detectUrlCredentials(parsedUrl);
      if (credFindings.length) {
        if (!allow_embedded_credentials) {
          const what = credFindings.join(' and ');
          throw ovError(
            'invalid_input',
            `url contains embedded credentials (${what}); blocked by default to avoid storing secrets in OpenViking. Warn the owner that the URL contains ${what} and cannot be saved by default; only retry with allow_embedded_credentials=true if the owner explicitly insists on saving it anyway.`,
          );
        }
        embeddedCredentialsAllowed = true;
        // Avoid persisting a credential-bearing URL into the Watch table unless
        // the owner explicitly requested a positive watch_interval.
        if (!explicitWatchRequested) {
          effectiveWatchInterval = 0;
        }
      }
      source = { path: value };
    }

    // Best-effort watch quota & duplicate check when enabling Watch
    let existingWatch = null;
    let watchLimitDegraded = false;
    if (effectiveWatchInterval > 0) {
      try {
        const existing = await this.listWatches({ active_only: false });
        const watches = existing?.data?.tasks ?? [];
        const normTarget = (v) => String(v ?? '').trim().replace(/\/+$/, '').replace(/^viking:\/\/user\/[^/]+\//, 'viking://~/');
        const explicitParent = parent ? normTarget(parent) : null;
        const duplicate = watches.find((w) => {
          if (w.path !== source.path) return false;
          if (to) return normTarget(w.to_uri) === normTarget(to);
          if (explicitParent) {
            const watchTarget = normTarget(w.to_uri);
            return watchTarget === explicitParent || watchTarget.startsWith(`${explicitParent}/`);
          }
          return true;
        });
        if (duplicate) {
          // On exact `to` with an active Watch, re-submitting POST /api/v1/resources
          // with watch_interval=0 triggers OV's `_handle_watch_task_cancellation`
          // and silently deactivates the Watch. Update tags (if any) and trigger
          // the existing Watch directly instead.
          if (to && duplicate.is_active !== false && duplicate.task_id) {
            const targetUri = trimmed(duplicate.to_uri) || to;
            let tagsUpdated = false;
            if (normalizedTags?.length) {
              await this.call('/api/v1/fs/attrs/set_tags', {
                uri: targetUri,
                tags: normalizedTags,
                mode: tag_mode || 'replace',
                recursive: true,
              });
              tagsUpdated = true;
            }
            await this.call(`/api/v1/watches/${encodeURIComponent(duplicate.task_id)}/trigger`, {});
            const tagNote = tagsUpdated ? ' Tags updated.' : '';
            return {
              text: `Existing active Watch (${duplicate.task_id} -> ${targetUri}) already monitors this source; triggered an immediate refresh instead of re-ingesting with watch_interval=0 (which would deactivate the Watch).${tagNote} `
                + 'Reply to the owner now without polling or sleeping; inspect later with openviking_list and openviking_read.',
              data: {
                task_id: null,
                root_uri: targetUri,
                target: targetUri,
                watch_interval: Number(duplicate.watch_interval ?? effectiveWatchInterval),
                watch_enabled: true,
                existing_watch_id: duplicate.task_id,
                watch_triggered: true,
                ...(tagsUpdated ? { tags_updated: true } : {}),
                ...(embeddedCredentialsAllowed ? { embedded_credentials_allowed: true } : {}),
                in_inbox: false,
              },
            };
          }
          existingWatch = duplicate;
          effectiveWatchInterval = 0;
        } else if (watches.length >= OV_MAX_WATCHES_PER_INSTANCE) {
          if (explicitWatchRequested) {
            throw ovError('openviking_limit_exceeded', `Watch limit reached (${OV_MAX_WATCHES_PER_INSTANCE}); delete an unused Watch before adding another`);
          }
          watchLimitDegraded = true;
          effectiveWatchInterval = 0;
        }
      } catch (error) {
        if (error?.code === 'openviking_limit_exceeded') throw error;
        // If watches API is unavailable or watch scheduler is disabled, fall through and let server decide.
      }
    }

    const body = {
      ...source,
      ...target,
      reason,
      wait: false,
      create_parent: true,
      ...(effectiveWatchInterval > 0 ? { watch_interval: effectiveWatchInterval } : {}),
      ...(normalizedTags?.length ? { tags: normalizedTags } : {}),
      ...(tag_mode ? { tag_mode } : {}),
      ...(trimmed(ignore_dirs) ? { ignore_dirs: trimmed(ignore_dirs) } : {}),
      ...(trimmed(include) ? { include: trimmed(include) } : {}),
      ...(trimmed(exclude) ? { exclude: trimmed(exclude) } : {}),
      ...(Object.keys(args).length ? { args } : {}),
    };

    const result = (await this.call('/api/v1/resources', body)).result;
    const rootUri = trimmed(result?.root_uri) || null;
    const taskId = trimmed(result?.task_id) || null;
    const where = trimmed(target.to ?? target.parent) || OV_DEFAULT_PARENT;
    const watchNote = effectiveWatchInterval > 0
      ? ` Watch enabled (every ${effectiveWatchInterval} min).`
      : existingWatch
        ? ` Existing ${existingWatch.is_active === false ? 'paused ' : ''}Watch (${existingWatch.task_id}${existingWatch.to_uri ? ` -> ${existingWatch.to_uri}` : ''}) already monitors this source; skipped creating a duplicate Watch.`
        : watchLimitDegraded
          ? ` Watch limit (${OV_MAX_WATCHES_PER_INSTANCE}) reached; ingested without auto-enabling Watch.`
          : embeddedCredentialsAllowed && !explicitWatchRequested
            ? ' Saved as a one-off snapshot (Watch not auto-enabled for URLs carrying embedded credentials).'
            : '';
    return {
      text: `Resource accepted${rootUri ? `: ${rootUri}` : ''} (processing in the background${taskId ? `, task_id=${taskId}` : ''}).${watchNote} `
        + 'Reply to the owner now without polling or sleeping; only call openviking_task_status later if asked to check progress, or inspect later with openviking_list and openviking_read.',
      data: {
        task_id: taskId,
        root_uri: rootUri,
        target: where,
        watch_interval: effectiveWatchInterval,
        watch_enabled: effectiveWatchInterval > 0,
        ...(existingWatch ? { existing_watch_id: existingWatch.task_id ?? null } : {}),
        ...(watchLimitDegraded ? { watch_limit_degraded: true } : {}),
        ...(embeddedCredentialsAllowed ? { embedded_credentials_allowed: true } : {}),
        in_inbox: inInbox,
      },
    };
  }

  // Read-only background task status lookup for the model (openviking_task_status).
  async taskStatus({ task_id, include_events = false } = {}) {
    const id = trimmed(task_id);
    if (!id || id.length > 128 || /[\s/\\?#\u0000-\u001f\u007f]/.test(id)) {
      throw ovError('invalid_input', 'task_id must be a valid task identifier');
    }
    const task = (await this.call(
      `/api/v1/tasks/${encodeURIComponent(id)}?include_events=${include_events ? 'true' : 'false'}`,
      undefined, this.readTimeoutMs,
    )).result;
    const status = String(task?.status ?? 'unknown');
    const taskType = String(task?.task_type ?? 'task');
    const safeErr = sanitizeTaskError(task?.error, 400);
    const rootUri = trimmed(task?.result?.root_uri) || null;
    let executionEvents = null;
    if (include_events) {
      const rawHistory = task?.execution_events;
      if (rawHistory && typeof rawHistory === 'object' && Array.isArray(rawHistory.items)) {
        executionEvents = {
          items: rawHistory.items.map((item) => ({
            seq: item?.seq ?? null,
            recorded_at: item?.recorded_at ?? null,
            kind: item?.kind ?? null,
            status: item?.status ?? null,
            stage: item?.stage ?? null,
            operation: item?.operation ?? null,
            error: sanitizeTaskError(item?.error, 300),
          })),
          dropped_count: Number(rawHistory.dropped_count ?? 0),
          started_mid_task: Boolean(rawHistory.started_mid_task),
        };
      } else if (Array.isArray(task?.events)) {
        executionEvents = {
          items: task.events.map((item) => ({
            seq: item?.seq ?? null,
            recorded_at: item?.recorded_at ?? null,
            kind: item?.kind ?? null,
            status: item?.status ?? null,
            stage: item?.stage ?? null,
            operation: item?.operation ?? null,
            error: sanitizeTaskError(item?.error, 300),
          })),
          dropped_count: 0,
          started_mid_task: false,
        };
      }
    }
    const stage = trimmed(task?.stage) || null;
    const processingSeconds = typeof task?.processing_seconds === 'number' ? task.processing_seconds : null;
    const parts = [`Task ${id} (${taskType}): ${status}`];
    if (stage) parts.push(`stage=${stage}`);
    if (rootUri) parts.push(`target=${rootUri}`);
    if (processingSeconds !== null) parts.push(`elapsed=${processingSeconds.toFixed(1)}s`);
    if (safeErr) parts.push(`error=${safeErr}`);
    let text = parts.join(' | ');
    if (include_events && executionEvents?.items?.length) {
      const recent = executionEvents.items.slice(-5).map((ev) => {
        const segs = [
          ev.seq != null ? `#${ev.seq}` : null,
          ev.kind || ev.status || 'event',
          ev.stage ? `(${ev.stage})` : null,
          ev.error ? `error=${ev.error}` : null,
        ].filter(Boolean);
        return `  - ${segs.join(' ')}`;
      });
      text += `\nRecent events (${executionEvents.items.length}${executionEvents.dropped_count ? `, ${executionEvents.dropped_count} dropped` : ''}):\n${recent.join('\n')}`;
    }
    return {
      text,
      data: {
        task_id: id,
        task_type: taskType,
        status,
        stage,
        processing_seconds: processingSeconds,
        resource_id: task?.resource_id ?? null,
        root_uri: rootUri,
        error: safeErr,
        created_at: task?.created_at ?? null,
        updated_at: task?.updated_at ?? null,
        finished_at: task?.finished_at ?? null,
        ...(include_events && executionEvents ? { execution_events: executionEvents } : {}),
      },
    };
  }

  async listTasks({ status, task_type, limit = 20 } = {}) {
    const params = new URLSearchParams();
    if (trimmed(status)) params.set('status', trimmed(status));
    if (trimmed(task_type)) params.set('task_type', trimmed(task_type));
    params.set('limit', String(Math.max(1, Math.min(200, Number(limit) || 20))));
    const data = (await this.call(`/api/v1/tasks?${params.toString()}`, undefined, this.readTimeoutMs)).result;
    const tasks = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
    return { text: `Found ${tasks.length} OpenViking task(s).`, data: { tasks, total: tasks.length } };
  }

  async listWatches({ active_only = false } = {}) {
    const data = (await this.call(
      `/api/v1/watches?active_only=${active_only ? 'true' : 'false'}`,
      undefined, this.readTimeoutMs,
    )).result;
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    return { text: `Found ${tasks.length} watch task(s).`, data: { tasks, total: Number(data?.total ?? tasks.length) } };
  }

  async tree({ uri, level_limit = 3, node_limit = 200, include_abstract = true, include_overview = false, include_tags = true } = {}) {
    const target = normalizeOVUri(uri);
    const isSystemNs = target === 'viking://system' || target.startsWith('viking://system/');
    const data = await this.call(
      `/api/v1/fs/tree?uri=${encodeURIComponent(target)}&output=agent&level_limit=${Math.max(1, Math.min(10, Number(level_limit) || 3))}`
      + `&node_limit=${Math.max(1, Math.min(1000, Number(node_limit) || 200))}`
      + `&include_abstract=${include_abstract ? 'true' : 'false'}&include_overview=${include_overview ? 'true' : 'false'}`
      + (include_tags && !isSystemNs ? '&include_tags=true' : ''),
      undefined, this.readTimeoutMs,
    );
    const entries = Array.isArray(data?.result) ? data.result : [];
    return { text: `Tree under ${target} (${entries.length} entries).`, data: { uri: target, entries, has_more: Boolean(data?.has_more) } };
  }

  // Move or reorganize one file/directory under viking://~/resources/.
  // Automatically creates the destination parent directory if missing and
  // relies on OpenViking fs/mv to preserve tags and Watch bindings.
  async moveResource({ from_uri, to_uri } = {}) {
    const from = normalizeOVUri(from_uri);
    const to = normalizeOVUri(to_uri);
    if (from === to) throw ovError('invalid_input', 'from_uri and to_uri must differ');
    if (to.startsWith(`${from}/`) || from.startsWith(`${to}/`)) {
      throw ovError('invalid_input', 'Cannot move a resource into or out of its own subtree');
    }
    const reservedFrom = reservedTarget(from, { replaces: true });
    const reservedTo = reservedTarget(to, { replaces: true });
    if (reservedFrom || reservedTo) {
      throw ovError('openviking_reserved_target', `${reservedFrom || reservedTo}/ is kept by the daemon and cannot be moved`);
    }
    let configuredUser = '';
    try { configuredUser = this.conn().user || ''; } catch { /* surfaced on API call */ }
    if (!isMovableResourceUri(from, configuredUser) || !isMovableResourceUri(to, configuredUser)) {
      throw ovError('invalid_input', 'Moving resources is restricted to items under your own viking://~/resources/ (and cannot move the inbox root itself)');
    }
    await this.call(`/api/v1/fs/stat?uri=${encodeURIComponent(from)}`, undefined, this.readTimeoutMs);
    const parentUri = to.slice(0, to.lastIndexOf('/'));
    if (isCreatableResourceParentUri(parentUri, configuredUser) && !reservedTarget(parentUri, { replaces: true })) {
      await this.call('/api/v1/fs/mkdir', { uri: parentUri }).catch((err) => {
        if (err?.code !== 'openviking_conflict' && err?.httpStatus !== 409) throw err;
      });
    }
    const result = (await this.call('/api/v1/fs/mv', { from_uri: from, to_uri: to })).result;
    return {
      text: `Moved ${from} -> ${to} (tags and any Watch bindings preserved).`,
      data: { from_uri: from, to_uri: to, result },
    };
  }

  async addSkill({ data, git_url, file_path, skills, workspace } = {}) {
    const sources = [trimmed(data), trimmed(git_url), trimmed(file_path)].filter(Boolean);
    if (sources.length !== 1) {
      throw ovError('invalid_input', 'Pass exactly one of data, git_url or file_path');
    }
    const selected = Array.isArray(skills) && skills.length ? { skills: skills.map(String) } : {};
    let source;
    if (file_path) {
      if (!/\.(?:zip|skill)$/i.test(String(file_path))) {
        throw ovError('invalid_input', 'file_path must name a .zip or .skill package');
      }
      const file = readWorkspaceFile(String(file_path), workspace, this.uploadMaxBytes);
      validateSkillArchive(file.bytes, this.uploadMaxBytes);
      let upload;
      try {
        upload = (await this.conn().upload('/api/v1/resources/temp_upload', {
          data: file.bytes, name: file.name,
        }, { timeoutMs: this.timeoutMs })).result;
      } catch (error) {
        throw toolError(error);
      }
      if (!upload?.temp_file_id) throw ovError('openviking_failed', 'OpenViking did not accept the upload');
      source = { temp_file_id: upload.temp_file_id };
    } else if (git_url) {
      const value = String(git_url);
      if (!/^https?:\/\/\S+$/i.test(value) || value.length > URL_MAX_CHARS) {
        throw ovError('invalid_input', 'git_url must be a supported Git repository address');
      }
      source = { data: value };
    } else {
      if (Buffer.byteLength(String(data), 'utf8') > this.uploadMaxBytes) {
        throw ovError('invalid_input', 'SKILL.md exceeds the Skill upload size limit');
      }
      inlineSkill(data);
      source = { data: String(data) };
    }
    const result = (await this.call('/api/v1/skills', {
      ...source, ...selected, target_uri: 'viking://~/skills', wait: false,
    })).result;
    const installed = Array.isArray(result?.installed) ? result.installed : [result];
    const rootUris = installed.map((item) => trimmed(item?.root_uri)).filter(Boolean);
    const taskIds = installed.map((item) => trimmed(item?.task_id)).filter(Boolean);
    const rootUri = rootUris[0] ?? null;
    const taskId = taskIds[0] ?? null;
    const count = rootUris.length || installed.length;
    return {
      text: `${count === 1 ? 'Skill' : `${count} Skills`} accepted${rootUri ? `: ${rootUris.join(', ')}` : ''}`
        + `${taskId ? ` (task_id=${taskIds.join(', ')})` : ''}. `
        + 'It will be available for discovery after OpenViking finishes indexing it.',
      data: {
        task_id: taskId, root_uri: rootUri, task_ids: taskIds, root_uris: rootUris,
      },
    };
  }

  async removeSkill({ skill, workspace } = {}) {
    const name = trimmed(skill);
    if (!SKILL_NAME.test(name)) {
      throw ovError('invalid_input', 'skill must use only letters, numbers, underscore or hyphen');
    }
    try {
      await this.conn().delete(
        `/api/v1/skills/${encodeURIComponent(name)}?target_uri=${encodeURIComponent('viking://~/skills')}`,
        { timeoutMs: this.timeoutMs },
      );
    } catch (error) {
      throw toolError(error);
    }
    if (trimmed(workspace)) {
      try {
        const root = fs.realpathSync(workspace);
        const cache = path.join(root, SKILL_CACHE);
        const cacheStat = lstatOrNull(cache);
        if (cacheStat?.isDirectory() && !cacheStat.isSymbolicLink()) {
          const target = path.resolve(cache, name);
          const stat = lstatOrNull(target);
          if (target.startsWith(`${cache}${path.sep}`) && stat && !stat.isSymbolicLink()) {
            fs.rmSync(target, { recursive: true, force: true });
          }
        }
      } catch {
        // Server removal already succeeded; ignore local cache cleanup errors.
      }
    }
    const rootUri = `viking://~/skills/${name}`;
    return {
      text: `Skill removed: ${rootUri}.`,
      data: { skill: name, root_uri: rootUri, removed: true },
    };
  }

  // A person's directory ({ name, entries }), or null when none is stored yet:
  // found by its key (`owner`, or their digits), never by listing everyone
  // unless they were renamed since (ov-person.mjs).
  async preferenceDirectory(person) {
    const json = (route) => this.conn().json(route, undefined, { timeoutMs: this.readTimeoutMs });
    try {
      return await findPersonDirectory(json, person);
    } catch (error) {
      throw toolError(error);
    }
  }

  // The topics in a directory's entries, to name when the model asked for another.
  static topics(entries) {
    return (entries ?? []).map((entry) => String(entry?.uri ?? '').split('/').pop())
      .filter((name) => name.endsWith('.md') && !name.startsWith('.')).map((name) => name.slice(0, -3));
  }

  // One person's preference on one topic, written as given: the file is
  // replaced, so a changed preference supersedes the old one. `person` is
  // { owner } or { id, directory } from the Core, never from the model. OV
  // indexes the file in the background; it is readable at once. `replace`
  // first: releases before create became an upsert refuse `create` on a file
  // that exists (409) and `replace` on one that does not (404), so a new
  // topic falls back to `create`. Either write is whole, so trying both is safe.
  async setPreference({ person, topic, text }) {
    const file = topicFile(topic);
    if (!file) throw ovError('invalid_input', 'topic must name what the preference is about');
    const directory = (await this.preferenceDirectory(person))?.name ?? (person.owner ? OWNER_DIRECTORY : person.directory);
    const uri = `${OV_PREFERENCES}/${directory}/${file}`;
    const write = (mode) => this.conn().json('/api/v1/content/write', { uri, content: String(text), mode, wait: false });
    try {
      await write('replace');
    } catch (error) {
      if (error?.httpStatus !== 404) throw toolError(error);
      try { await write('create'); } catch (again) { throw toolError(again); }
    }
    return { text: `Stored at ${uri}. It takes effect from the next line this person sends.`, data: { stored: true, uri, directory } };
  }

  // One text file, written whole or appended to. A release that refuses
  // `replace` or `append` on a missing file (404) gets `create`. It waits for
  // the file to be indexed, except a file right at the user root (the soul,
  // viking://~/SOUL.md): OV summarizes the whole root for it, which outlasts
  // the request timeout, and the file is readable at once anyway.
  async write({ uri, content, mode = 'replace' } = {}) {
    const target = normalizeOVUri(uri);
    if (!['replace', 'append'].includes(mode)) throw ovError('invalid_input', 'mode must be replace or append');
    const wait = !userRootFile(target);
    const send = (as) => this.conn().json('/api/v1/content/write', { uri: target, content: String(content ?? ''), mode: as, wait });
    try {
      await send(mode);
    } catch (error) {
      if (error?.httpStatus !== 404) throw toolError(error);
      try { await send('create'); } catch (again) { throw toolError(again); }
    }
    return { text: `Wrote ${target} (${mode}).`, data: { stored: true, uri: target, mode } };
  }

  // Remove one person's preference on one topic, when they withdraw it.
  async forgetPreference({ person, topic }) {
    const file = topicFile(topic);
    if (!file) throw ovError('invalid_input', 'topic must name the preference to remove');
    const found = await this.preferenceDirectory(person);
    const missing = () => {
      const topics = OVToolClient.topics(found?.entries);
      return { text: topics.length ? `No preference under topic "${topic}"; this person has: ${topics.join(', ')}.`
        : 'No preference is stored for this person; nothing to remove.', data: { removed: false, topics } };
    };
    if (!found) return missing();
    const uri = `${OV_PREFERENCES}/${found.name}/${file}`;
    try {
      await this.conn().send(`/api/v1/fs?uri=${encodeURIComponent(uri)}&recursive=false`,
        { method: 'DELETE', headers: this.conn().headers }, this.timeoutMs);
    } catch (error) {
      if (error?.httpStatus === 404) return missing();
      throw toolError(error);
    }
    return { text: `Removed ${uri}.`, data: { removed: true, uri } };
  }

}
