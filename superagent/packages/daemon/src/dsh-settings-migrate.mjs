// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One-time model-route migration from the 0.2.x profile (`sdk`) to the native
// one (`sdk-preset`). The legacy document is only read (it stays the rollback
// source); the new profile is written through DSH's settings service.
//
// The settings service has no dry run: `mutate` writes the profile document,
// and only the catalogue (`llm/models`) says whether an adapter serves the
// routes. A record under the instance's data directory marks routes written
// but not yet verified, so a failure (or a crash before verification) is
// checked again on the next start instead of the written routes being trusted
// as `current`.

import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { writeFileAtomic } from './atomic-write.mjs';
import { dshProfilePatchPath, DSH_LEGACY_PROFILE, DSH_PROFILE } from './dsh-runtime.mjs';
import { DSH_HOME_SHARED } from './dsh-config.mjs';
import {
  DSH_ERROR_CODES, DSH_SETTINGS_NS, DshSettingsFailure, dshSettingsRequest,
} from './dsh-contract.mjs';

// R6's command; the daemon only names it in a hint or an error.
export const DSH_SETTINGS_MIGRATE_COMMAND = 'ovsa dsh model migrate';
export const DSH_MIGRATION_PENDING_FILE = 'settings-migration.json';

export class DshSettingsError extends DshSettingsFailure {
  constructor(message, { cause } = {}) {
    super(message, { code: 'DSH_SETTINGS_UNREADABLE', cause });
  }
}

// The pending-validation record shared by the daemon's automatic migration and
// the manual `ovsa dsh model migrate`: it names the routes a previous start
// wrote but never accepted. Its absence is the normal state.
export function dshMigrationPendingPath({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('a data directory is required');
  return path.join(dataDir, 'dsh', DSH_MIGRATION_PENDING_FILE);
}

export function readDshMigrationPending({ dataDir } = {}) {
  const file = dshMigrationPendingPath({ dataDir });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new DshSettingsError(`could not read ${file}: ${error.message}`, { cause: error });
  }
  let value;
  try { value = JSON.parse(text); } catch (error) {
    throw new DshSettingsError(
      `${file} is not valid JSON (${error.message}); remove or repair the file and restart`,
      { cause: error });
  }
  const routes = Array.isArray(value?.routes)
    ? [...new Set(value.routes.filter(route => typeof route === 'string' && route))] : [];
  if (value?.version !== 1 || value?.profile !== DSH_PROFILE || routes.length === 0) {
    throw new DshSettingsError(`${file} is not a pending migration record; remove or repair the file and restart`);
  }
  return { file, routes };
}

export function writeDshMigrationPending({ dataDir } = {}, routes) {
  const file = dshMigrationPendingPath({ dataDir });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify({ version: 1, profile: DSH_PROFILE, routes, recordedAt: Date.now() }, null, 2)}\n`);
  return file;
}

export function clearDshMigrationPending({ dataDir } = {}) {
  fs.rmSync(dshMigrationPendingPath({ dataDir }), { force: true });
}

export function readDshRoutes({ dataDir, dshHomeMode = 'isolated', homeDir, profile = DSH_LEGACY_PROFILE } = {}) {
  const file = dshProfilePatchPath({ dataDir, dshHomeMode, homeDir, profile });
  const none = exists => ({ path: file, exists, providers: null, routes: [] });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return none(false);
    throw new DshSettingsError(`could not read ${file}: ${error.message}`, { cause: error });
  }
  const rows = parseDshPatch(text, file);
  const providers = (Array.isArray(rows) ? rows : [])
    .find(row => row && typeof row === 'object' && row.id === DSH_SETTINGS_NS)?.config?.providers;
  if (providers === undefined || providers === null) return none(true);
  if (typeof providers !== 'object' || Array.isArray(providers)) {
    throw new DshSettingsError(`${file}: ${DSH_SETTINGS_NS}.config.providers is not a mapping`);
  }
  return { path: file, exists: true, providers, routes: Object.keys(providers) };
}

export async function migrateDshSettings({ client, config, logger = null }) {
  const report = (status, extra = {}) => ({ status, routes: [], wrote: [], missing: [], ...extra });
  const mode = config?.dshHomeMode;
  if (mode === DSH_HOME_SHARED) {
    const hint = `DSH home is shared (~/.dsh); run \`${DSH_SETTINGS_MIGRATE_COMMAND}\` once to move model routes to profile ${DSH_PROFILE}`;
    logger?.info?.('dsh_settings_migrate_hint', { hint });
    return report('shared', { hint });
  }
  const legacy = readDshRoutes({ dataDir: config.dataDir, dshHomeMode: mode, homeDir: config.homeDir });
  const pending = readDshMigrationPending({ dataDir: config.dataDir });
  if (legacy.routes.length === 0 && !pending) {
    return report('absent', { legacyPath: legacy.path });
  }
  const current = await describeRoutes(client);
  const present = new Set(Object.keys(current.value?.providers ?? {}));
  const missing = legacy.routes.filter(route => !present.has(route));

  if (pending) {
    // A previous start wrote these routes and never accepted them (or died
    // before checking). Re-check what is still there rather than trusting the
    // profile because it holds some route.
    const written = pending.routes.filter(route => present.has(route));
    if (written.length > 0) {
      await verifyRoutes(client, written);
      clearDshMigrationPending({ dataDir: config.dataDir });
      logger?.info?.('dsh_settings_migrate_verified', { routes: written });
      return report('verified', {
        routes: legacy.routes.length > 0 ? legacy.routes : written, missing, verified: written,
      });
    }
    // None of the routes the pending record wrote is in the profile: the
    // write never landed, or the routes were removed by hand. Drop the record
    // and carry on with a normal migration (or report the profile as current).
    clearDshMigrationPending({ dataDir: config.dataDir });
    logger?.info?.('dsh_settings_migrate_pending_cleared', { routes: pending.routes });
    if (legacy.routes.length === 0) return report('absent', { legacyPath: legacy.path });
  }

  if (present.size > 0) {
    // a previous run migrated it): never merge behind the user's back.
    logger?.info?.('dsh_settings_migrate_current', { routes: [...present], missing });
    return report('current', { routes: legacy.routes, missing });
  }

  const ops = legacy.routes.map(route => ({
    op: 'set', path: ['providers', route], value: legacy.providers[route],
  }));
  // Written before the mutate: a crash between the write and its verification
  // leaves the record behind, and the next start checks the routes again.
  writeDshMigrationPending({ dataDir: config.dataDir }, legacy.routes);
  await mutateWithRetry(client, ops, current.revision);
  await verifyRoutes(client, legacy.routes);
  clearDshMigrationPending({ dataDir: config.dataDir });
  logger?.info?.('dsh_settings_migrated', { routes: legacy.routes });
  return { status: 'migrated', routes: legacy.routes, wrote: legacy.routes, missing: [], legacyPath: legacy.path };
}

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

async function mutateWithRetry(client, ops, revision) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await bridge(client, 'mutate', { ops, expectedRevision: revision });
      return;
    } catch (error) {
      if (attempt > 0 || error?.data?.code !== DSH_ERROR_CODES.settingsConflict) throw error;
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

// DSH writes YAML and the daemon already ships a parser for it, so only the
export function parseDshPatch(text, source = 'dsh patch') {
  const value = String(text ?? ''); if (!value.trim()) return null;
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
