// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One-time model-route migration from the 0.2.x host profile (`sdk`) to the
// native one (`sdk-preset`).
//
// The native profile starts empty, so without moving the routes every instance
// loses its model after the upgrade. The legacy document is only read and stays
// byte-identical as the rollback source; the new one is written through DSH's
// settings service, which owns the file and its revision. Credentials are
// home-level and shared, so key references keep working.

import fs from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { dshProfilePatchPath, DSH_LEGACY_PROFILE, DSH_PROFILE } from './dsh-runtime.mjs';
import { DSH_HOME_SHARED } from './dsh-config.mjs';
import { DSH_SETTINGS_NS, dshSettingsRequest } from './dsh-settings.mjs';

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
 * @returns `{ path, exists, providers, routes }`, with `providers` null when the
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
 * @param options.client - a running `DshSessionClient` (the handshake is done).
 * @param options.config - `{ dataDir, dshHomeMode, homeDir, instanceId }`.
 * @param options.logger - optional; receives one structured line.
 * @returns `{ status, routes, wrote, missing }`; `status` is `shared`, `absent`,
 *   `current` or `migrated`.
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

// One settings bridge call on the client the caller has open.
function bridge(client, name, args) {
  const { method, params } = dshSettingsRequest(name, args);
  return client.request(method, params);
}

async function describeRoutes(client) {
  const answer = await bridge(client, 'describe');
  const descriptor = answer?.descriptor ?? answer;
  if (!descriptor || typeof descriptor !== 'object') {
    throw new DshSettingsError('DSH settings service returned no llm-pi-ai descriptor');
  }
  return descriptor;
}

// A concurrent writer moves the revision between describe and mutate; one retry
// re-reads it.
async function mutateWithRetry(client, ops, revision) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await bridge(client, 'mutate', { ops, expectedRevision: revision });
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
    catalogue = await bridge(client, 'models');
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

// The patch document reader.
//
// DSH writes YAML, and the daemon already ships a parser for it, so only the
// failure shape is ours: a malformed document names its line and the repair
// command instead of surfacing a half-migrated profile.
export function parseDshPatch(text, source = 'dsh patch') {
  const value = String(text ?? '');
  if (value.trim() === '') return null;
  try {
    return parseYaml(value);
  } catch (error) {
    const line = error?.linePos?.[0]?.line;
    const reason = String(error.reason ?? error.message)
      .split('\n')[0]
      .replace(/\s+at line \d+, column \d+:?$/, '');
    throw new DshSettingsError(
      `${source}${line ? `:${line}` : ''}: ${reason}; run \`${DSH_SETTINGS_MIGRATE_COMMAND}\``,
    );
  }
}
