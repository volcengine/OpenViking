// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One-time model-route migration from the 0.2.x host profile (`sdk`) to the
// native one (`sdk-preset`).
//
// DSH stores model configuration per profile. The daemon used to boot
// `--profile sdk`; the native composition boots `--profile sdk-preset`, whose
// document starts empty. Without moving the routes, every instance loses its
// model after the upgrade, so the migration runs once after the handshake and
// before the first lease.
//
// It never edits files. The legacy document is read (and left byte-identical as
// the rollback source); the new document is written through DSH's own settings
// service, `superagent/settings/mutate`, which owns the file and its revision.
// `.credentials.yaml` is home-level, shared by both profiles, so key references
// keep working and are not copied.

import fs from 'node:fs';
import { dshProfilePatchPath, DSH_LEGACY_PROFILE, DSH_PROFILE } from './dsh-runtime.mjs';
import { DSH_HOME_SHARED } from './dsh-config.mjs';

export const DSH_SETTINGS_NS = 'llm-pi-ai';
// R6's command; the daemon only names it in a hint or an error.
export const DSH_SETTINGS_MIGRATE_COMMAND = 'ovsa dsh model migrate';

/** The settings or legacy document could not be read as this profile's routes. */
export class DshSettingsError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DshSettingsError';
    this.code = 'DSH_SETTINGS_UNREADABLE';
  }
}

/**
 * The routes a legacy document defines, without touching it.
 * @param options.dataDir - the instance data directory.
 * @param options.profile - which profile's document to read; defaults to the legacy one.
 * @returns `{ path, exists, providers, routes }`; `providers` is null when the
 *   document has no `llm-pi-ai` entry.
 */
export function readDshRoutes({ dataDir, dshHomeMode = 'isolated', homeDir, profile = DSH_LEGACY_PROFILE } = {}) {
  const file = dshProfilePatchPath({ dataDir, dshHomeMode, homeDir, profile });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { path: file, exists: false, providers: null, routes: [] };
    throw new DshSettingsError(`could not read ${file}: ${error.message}`, { cause: error });
  }
  const rows = parseDshPatch(text, file);
  const entry = Array.isArray(rows) ? rows.find(row => row && typeof row === 'object' && row.id === DSH_SETTINGS_NS) : undefined;
  const providers = entry?.config?.providers;
  if (providers === undefined || providers === null) return { path: file, exists: true, providers: null, routes: [] };
  if (typeof providers !== 'object' || Array.isArray(providers)) {
    throw new DshSettingsError(`${file}: ${DSH_SETTINGS_NS}.config.providers is not a mapping`);
  }
  return { path: file, exists: true, providers, routes: Object.keys(providers) };
}

/**
 * Migrate legacy routes into the active profile through the settings service.
 * Idempotent: a profile that already has any route is left alone.
 *
 * @param options.client - a running `DshSessionClient` (the handshake is done).
 * @param options.config - `{ dataDir, dshHomeMode, homeDir, instanceId }`.
 * @param options.logger - optional; receives one structured line.
 * @returns `{ status, routes, wrote, missing }` where status is one of
 *   `shared` (user home, only a hint), `absent` (nothing to migrate),
 *   `current` (already routed), `migrated`, or `failed` (verification refused).
 */
export async function migrateDshSettings({ client, config, logger = null }) {
  const mode = config?.dshHomeMode;
  if (mode === DSH_HOME_SHARED) {
    const hint = `DSH home is shared (~/.dsh); run \`${DSH_SETTINGS_MIGRATE_COMMAND}\` once to move model routes to profile ${DSH_PROFILE}`;
    logger?.info?.('dsh_settings_migrate_hint', { hint });
    return { status: 'shared', routes: [], wrote: [], missing: [], hint };
  }
  const legacy = readDshRoutes({ dataDir: config.dataDir, dshHomeMode: mode, homeDir: config.homeDir });
  if (legacy.routes.length === 0) {
    return { status: 'absent', routes: [], wrote: [], missing: [], legacyPath: legacy.path };
  }
  const current = await describeRoutes(client);
  const present = new Set(Object.keys(current.value?.providers ?? {}));
  const missing = legacy.routes.filter(route => !present.has(route));
  if (present.size > 0) {
    // Any route at all means this profile was configured after the upgrade (or
    // a previous run migrated it): never merge behind the user's back.
    logger?.info?.('dsh_settings_migrate_current', { routes: [...present], missing });
    return { status: 'current', routes: legacy.routes, wrote: [], missing };
  }

  const ops = legacy.routes.map(route => ({
    op: 'set', path: ['providers', route], value: legacy.providers[route],
  }));
  await mutateWithRetry(client, ops, current.revision);
  await verifyRoutes(client, legacy.routes);
  logger?.info?.('dsh_settings_migrated', { routes: legacy.routes });
  return { status: 'migrated', routes: legacy.routes, wrote: legacy.routes, missing: [], legacyPath: legacy.path };
}

async function describeRoutes(client) {
  const answer = await client.request('superagent/settings/describe', { ns: DSH_SETTINGS_NS });
  const descriptor = answer?.descriptor ?? answer;
  if (!descriptor || typeof descriptor !== 'object') {
    throw new DshSettingsError('DSH settings service returned no llm-pi-ai descriptor');
  }
  return descriptor;
}

// A settings document is versioned: a concurrent writer (the model CLI, setup)
// moves the revision between describe and mutate. One retry re-reads it.
async function mutateWithRetry(client, ops, revision) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.request('superagent/settings/mutate', {
        ns: DSH_SETTINGS_NS, ops, ...(Number.isSafeInteger(revision) ? { expectedRevision: revision } : {}),
      });
      return;
    } catch (error) {
      if (attempt > 0 || error?.data?.code !== 'SETTINGS_CONFLICT') throw error;
      revision = (await describeRoutes(client)).revision;
    }
  }
}

async function verifyRoutes(client, routes) {
  const descriptor = await describeRoutes(client);
  const providers = descriptor.value?.providers ?? {};
  const missing = routes.filter(route => !Object.hasOwn(providers, route));
  if (missing.length > 0) {
    throw migrationRefused(missing, 'the settings service did not keep them');
  }
  let catalogue;
  try {
    catalogue = await client.request('superagent/llm/models', {});
  } catch (error) {
    throw migrationRefused(routes, `the model catalogue could not be read (${error.message})`);
  }
  const listed = new Map((catalogue?.providers ?? []).map(entry => [entry.provider, entry]));
  const unserved = routes.filter(route => {
    const entry = listed.get(route);
    return !entry || entry.error;
  });
  if (unserved.length > 0) {
    throw migrationRefused(unserved, 'no model adapter accepted them');
  }
}

function migrationRefused(routes, reason) {
  return new DshSettingsError(
    `DSH model routes (${routes.join(', ')}) were written to profile ${DSH_PROFILE} but ${reason}; `
    + `fix them with \`${DSH_SETTINGS_MIGRATE_COMMAND}\` and restart`,
  );
}

// ---------------------------------------------------------------------------
// The patch document reader.
//
// The settings service writes YAML: a top-level array of loader patch entries.
// This daemon ships no YAML dependency, so the subset DSH emits is read here:
// block mappings and sequences, plain/quoted scalars, `null`, booleans, numbers
// and empty flow collections. Anything else (anchors, tags, multi-line or
// non-empty flow collections) is refused with its line, which the caller turns
// into "run the repair command" instead of a half-migrated profile.

/**
 * Parse a DSH patch document: JSON is a YAML subset, so it is tried first.
 * @returns the document value (usually an array of patch entries).
 */
export function parseDshPatch(text, source = 'dsh patch') {
  const value = String(text ?? '');
  try { return JSON.parse(value); } catch {}
  return parseYamlSubset(value, source);
}

function yamlError(source, line, message) {
  return new DshSettingsError(`${source}:${line}: ${message}; run \`${DSH_SETTINGS_MIGRATE_COMMAND}\``);
}

function stripComment(line) {
  let quoted = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted === '"') {
      if (char === '\\') index += 1;
      else if (char === '"') quoted = null;
      continue;
    }
    if (quoted === "'") {
      if (char === "'") {
        if (line[index + 1] === "'") index += 1;
        else quoted = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quoted = char; continue; }
    if (char === '#' && (index === 0 || line[index - 1] === ' ' || line[index - 1] === '\t')) {
      return line.slice(0, index);
    }
  }
  return line;
}

function tokenize(text, source) {
  const tokens = [];
  String(text).split(/\r?\n/).forEach((raw, index) => {
    const line = stripComment(raw).replace(/\s+$/, '');
    if (!line.trim()) return;
    if (/^---\s*$/.test(line)) return;
    const lead = /^[ \t]*/.exec(line)[0];
    if (lead.includes('\t')) throw yamlError(source, index + 1, 'tab indentation is not supported');
    tokens.push({ indent: lead.length, text: line.slice(lead.length), line: index + 1 });
  });
  return tokens;
}

function parseYamlSubset(text, source) {
  const tokens = tokenize(text, source);
  if (tokens.length === 0) return null;
  const { value, index } = parseNode(tokens, 0, tokens[0].indent, source);
  if (index !== tokens.length) throw yamlError(source, tokens[index].line, 'unexpected trailing content');
  return value;
}

function parseNode(tokens, index, indent, source) {
  const token = tokens[index];
  if (token.text === '-' || token.text.startsWith('- ')) return parseSequence(tokens, index, indent, source);
  return parseMapping(tokens, index, indent, source);
}

function parseSequence(tokens, index, indent, source) {
  const items = [];
  let cursor = index;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (token.indent < indent) break;
    if (token.indent > indent) throw yamlError(source, token.line, 'unexpected indentation');
    if (token.text !== '-' && !token.text.startsWith('- ')) break;
    const rest = token.text.slice(1).trimStart();
    if (rest === '') {
      const next = tokens[cursor + 1];
      if (!next || next.indent <= indent) { items.push(null); cursor += 1; continue; }
      const parsed = parseNode(tokens, cursor + 1, next.indent, source);
      items.push(parsed.value);
      cursor = parsed.index;
      continue;
    }
    if (looksLikeKey(rest)) {
      // `- id: x` starts a mapping whose keys align two columns deeper.
      const itemIndent = indent + (token.text.length - rest.length);
      const rewritten = tokens.slice();
      rewritten[cursor] = { indent: itemIndent, text: rest, line: token.line };
      const parsed = parseMapping(rewritten, cursor, itemIndent, source);
      items.push(parsed.value);
      cursor = parsed.index;
      continue;
    }
    items.push(parseScalar(rest, source, token.line));
    cursor += 1;
  }
  return { value: items, index: cursor };
}

function looksLikeKey(text) {
  const { key, rest, found } = splitKey(text);
  return found && key.length > 0 && rest !== undefined;
}

function splitKey(text) {
  let quoted = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted === '"') {
      if (char === '\\') index += 1;
      else if (char === '"') quoted = null;
      continue;
    }
    if (quoted === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") index += 1;
        else quoted = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quoted = char; continue; }
    if (char === ':' && (index + 1 === text.length || text[index + 1] === ' ')) {
      return { key: text.slice(0, index).trim(), rest: text.slice(index + 1).trim(), found: true };
    }
  }
  return { key: '', rest: '', found: false };
}

function parseMapping(tokens, index, indent, source) {
  const value = {};
  let cursor = index;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (token.indent < indent) break;
    if (token.indent > indent) throw yamlError(source, token.line, 'unexpected indentation');
    if (token.text === '-' || token.text.startsWith('- ')) break;
    const { key, rest, found } = splitKey(token.text);
    if (!found || key === '') throw yamlError(source, token.line, 'expected `key: value`');
    if (rest === '') {
      const next = tokens[cursor + 1];
      if (next && next.indent > indent) {
        const parsed = parseNode(tokens, cursor + 1, next.indent, source);
        value[key] = parsed.value;
        cursor = parsed.index;
      } else {
        value[key] = null;
        cursor += 1;
      }
      continue;
    }
    value[key] = parseScalar(rest, source, token.line);
    cursor += 1;
  }
  return { value, index: cursor };
}

function parseScalar(text, source, line) {
  const value = text.trim();
  if (value === '{}') return {};
  if (value === '[]') return [];
  if (value.startsWith('{') || value.startsWith('[')) {
    throw yamlError(source, line, 'non-empty flow collections are not supported');
  }
  if (value.startsWith('&') || value.startsWith('*') || value.startsWith('!') || value.startsWith('|') || value.startsWith('>')) {
    throw yamlError(source, line, `unsupported YAML construct ${JSON.stringify(value.slice(0, 8))}`);
  }
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { throw yamlError(source, line, 'malformed double-quoted string'); }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw yamlError(source, line, 'malformed single-quoted string');
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value === '' || value === '~' || value === 'null' || value === 'Null' || value === 'NULL') return null;
  if (value === 'true' || value === 'True') return true;
  if (value === 'false' || value === 'False') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(value)) return Number(value);
  return value;
}
