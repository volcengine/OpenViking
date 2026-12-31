// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// An instance as the console reads it: its entry in the deployment manifest,
// its SQLite file (opened read-only, every query a SELECT) and, for what only
// the running daemon knows, its loopback /health. The daemon owns the
// database; nothing here writes to it.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { workerSlotValues } from '../../../daemon/src/worker-slots.mjs';
import { runtimeOverrides } from '../../../daemon/src/runtime-env.mjs';

const require = createRequire(import.meta.url);
const { loadDeploymentManifest, parseDeploymentManifest, resolveDeploymentManifestPath } = require('../../../../deployment-config.cjs');

const HEALTH_TIMEOUT_MS = 2_000;

export function clip(text, chars = 4_000) {
  const value = String(text ?? '');
  return value.length > chars ? `${value.slice(0, chars)}…` : value;
}

export function parseJson(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}

// `?, ?, ?` for an IN (...) list.
export const marks = (values) => values.map(() => '?').join(',');

// Reload live deployments on every call since setup can add or remove
// instances. An offline archive supplies its fixed manifest in memory.
export function listInstances(env = process.env, manifest = null) {
  if (!manifest && !fs.existsSync(resolveDeploymentManifestPath(env))) return [];
  const deployment = manifest ? parseDeploymentManifest(manifest) : loadDeploymentManifest(env);
  const runtimeConfig = runtimeOverrides(env, deployment.env);
  // Match the daemon's intEnv only for defaults. SQLite overrides stay strict.
  const slotDefault = key => Number.parseInt(env[key] ?? deployment.env[key], 10);
  const workerDefaults = workerSlotValues(
    slotDefault('OV_SUPERAGENT_WORKER_SLOTS'),
    slotDefault('OV_SUPERAGENT_WORKER_RESERVED_SLOTS'),
    { slots: 3, reservedSlots: 1 },
  );
  return deployment.agents.map((agent) => ({
    id: agent.id,
    displayName: agent.displayName,
    port: agent.port,
    channel: agent.channel,
    connectors: [...agent.connectors],
    scheduler: agent.scheduler,
    workerProfiles: agent.workerProfiles,
    dataDir: agent.dataDir,
    ovConfig: agent.ovConfig,
    profile: agent.profile ?? null,
    workspace: agent.workspace,
    soulUri: agent.soulUri ?? null,
    emailAccounts: agent.emailAccounts ?? [],
    channelNames: agent.channelNames,
    privacyConsent: agent.privacyConsent ?? null,
    isDefault: agent.id === deployment.defaultInstance,
    runtimeConfig, workerDefaults,
    timerStorage: env.OV_SUPERAGENT_TIMER_STORAGE ?? deployment.env.OV_SUPERAGENT_TIMER_STORAGE ?? 'ov',
    // Where the runtimes keep worker sessions, as the daemon sees it.
    sessionEnv: Object.fromEntries(['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME', 'QODERCN_CONFIG_DIR', 'QODER_CONFIG_DIR', 'OV_SUPERAGENT_QODER_SITE']
      .map((key) => [key, env[key] ?? deployment.env[key]]).filter(([, value]) => typeof value === 'string')),
  }));
}

// What the API says about an instance: no paths, ports or profiles.
export function publicInstance(agent) {
  return {
    id: agent.id,
    displayName: agent.displayName,
    channel: agent.channel,
    connectors: agent.connectors,
    scheduler: agent.scheduler,
    isDefault: agent.isDefault,
  };
}

// The API answers 503 with this code.
export class InstanceUnavailable extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// A frozen archive reuses the same schema and prepared queries for the
// server lifetime. Limit retained statements because IN lists vary by page.
export function createArchiveReader(db) {
  const reader = new Reader(db, 64);
  for (const { name } of reader.all("SELECT name FROM sqlite_temp_master WHERE type='index'")) {
    reader.indexes.set(name, true);
  }
  if (reader.indexes.has('connector_events_catalog')) reader.reviewPrefix = 'temp.review_';
  if (reader.indexes.has('review_activities_inbound')) reader.activityIndex = 'temp.review_activities';
  reader.tables.set('activity_batch_members', true);
  return reader;
}

// Live reads use a fresh connection. Archive reads share a read-only
// connection but each synchronous request owns its own snapshot.
export function withDatabase(agent, read) {
  const file = path.join(agent.dataDir, 'superagent.sqlite3');
  if (!fs.existsSync(file)) throw new InstanceUnavailable('database_missing');
  if (agent.archiveReader) {
    const reader = agent.archiveReader;
    try {
      return read(reader);
    } finally {
      if (reader.db.isTransaction) reader.db.exec('ROLLBACK');
    }
  }
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    // Read-only queries run over databases that can exceed 200 MB; give each
    // connection a 16 MB page cache and in-memory temp B-trees.
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY');
  } catch {
    throw new InstanceUnavailable('database_unreadable');
  }
  try {
    return read(new Reader(db));
  } finally {
    db.close();
  }
}

class Reader {
  constructor(db, statementLimit = Infinity) {
    this.db = db;
    this.tables = new Map();
    this.indexes = new Map();
    this.reviewPrefix = '';
    this.activityIndex = 'activities';
    this.statementLimit = statementLimit;
    this.statements = new Map();
  }

  // Cache compiled SQL only. Every call still reads the requested rows.
  statement(sql) {
    if (!this.statements.has(sql)) {
      if (this.statements.size >= this.statementLimit) this.statements.delete(this.statements.keys().next().value);
      this.statements.set(sql, this.db.prepare(sql));
    }
    return this.statements.get(sql);
  }

  // The daemon creates its core tables when it opens the database. Tasks,
  // timers, the waiting inbox and the OpenViking sync state are created by the
  // feature that first uses them: ask before reading those.
  has(table) {
    if (!this.tables.has(table)) {
      this.tables.set(table, this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table) !== null);
    }
    return this.tables.get(table);
  }

  hasIndex(name) {
    if (!this.indexes.has(name)) {
      this.indexes.set(name, this.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", name) !== null);
    }
    return this.indexes.get(name);
  }

  all(sql, ...params) {
    return this.statement(sql).all(...params);
  }

  get(sql, ...params) {
    return this.statement(sql).get(...params) ?? null;
  }

  meta(key) {
    return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  }

  workerLimits(agent) {
    // Read the pair from a single SQLite snapshot, even during a command edit.
    const row = this.get(`SELECT
      (SELECT value FROM meta WHERE key = 'setting:worker_slots') AS slots,
      (SELECT value FROM meta WHERE key = 'setting:worker_reserved_slots') AS reservedSlots`);
    return workerSlotValues(row.slots, row.reservedSlots, agent.workerDefaults);
  }

  setting(key) {
    return this.meta(`setting:${key}`) || null;
  }
}

// failure says why /health could not be read: the process did not answer
// (network), refused the caller (unauthorized), or answered with something
// that is not a health body (malformed). A 503 with a valid body is not a
// failure: the body says what is wrong.
export async function fetchHealth(agent, fetchImpl) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${agent.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    const httpStatus = response.status;
    if (httpStatus === 401 || httpStatus === 403) return { reachable: true, httpStatus, body: null, failure: 'unauthorized' };
    const body = await response.json().catch(() => null);
    if (typeof body?.status !== 'string') return { reachable: true, httpStatus, body: null, failure: 'malformed' };
    return { reachable: true, httpStatus, body, failure: null };
  } catch {
    return { reachable: false, httpStatus: null, body: null, failure: 'network' };
  }
}
