// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Discover options without starting a router conversation or a worker task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRuntimeDefinition, modelIdPattern, staticModelEntries } from './runtime-catalog.mjs';
import { loadPiModels, availableChatModels } from './pi-models.mjs';

const execute = promisify(execFile);
const cache = new Map();
// `hidden`: also the models the CLI keeps out of its picker, which it still
// runs when named.
export function cachedFileModels(runtime, directory, { hidden = false } = {}) {
  const { models = [] } = JSON.parse(fs.readFileSync(path.join(directory, 'models_cache.json'), 'utf8'));
  return models.filter((m) => hidden || (!m.hidden && (!m.visibility || m.visibility === 'list'))).map((m) => ({
    id: m.slug || m.id,
    defaultEffort: m.default_reasoning_level,
    efforts: (m.supported_reasoning_levels ?? []).map((e) => e.effort).filter(Boolean),
  })).filter((m) => modelIdPattern(runtime).test(m.id ?? ''));
}

async function discover(runtime, config, { hidden = false } = {}) {
  if (runtime === 'codex') return cachedFileModels(runtime, process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), { hidden });
  if (runtime === 'traex') return cachedFileModels(runtime, path.join(process.env.TRAE_HOME || path.join(os.homedir(), '.trae'), 'cli'), { hidden });
  if (runtime === 'pi') {
    const { models } = await loadPiModels();
    return (await availableChatModels(models)).map((m) => ({
      id: `${m.provider}/${m.id}`, efforts: m.reasoning ? getRuntimeDefinition(runtime).efforts : ['off'],
    }));
  }
  if (runtime === 'opencode' || runtime === 'agy') {
    const bin = runtime === 'opencode' ? config.opencodeBin || 'opencode' : config.agyBin || 'agy';
    const { stdout } = await execute(bin, runtime === 'opencode' ? ['models', '--pure'] : ['models'], {
      timeout: 8000, maxBuffer: 2 * 1024 * 1024, cwd: os.homedir(), windowsHide: true,
    });
    return stdout.split(/\r?\n/).map((line) => line.trim().split(/\t/)[0])
      .filter((id) => modelIdPattern(runtime).test(id) && (runtime !== 'opencode' || id.includes('/')))
      .map((id) => ({ id, efforts: [] }));
  }
  return staticModelEntries(runtime);
}

export async function settingsModels(snapshot, runtimes, config = {}) {
  const catalogs = {};
  await Promise.all([...new Set(runtimes)].filter(Boolean).map(async (runtime) => {
    if (runtime === snapshot.runtime && snapshot.models?.length) {
      catalogs[runtime] = snapshot.models;
      return;
    }
    const key = `${runtime}:${config.opencodeBin || ''}:${config.agyBin || ''}`;
    const previous = cache.get(key);
    if (previous && Date.now() - previous.at < 30000) { catalogs[runtime] = previous.models; return; }
    try {
      const models = await discover(runtime, config);
      const unique = [...new Map(models.filter((m) => modelIdPattern(runtime).test(m.id ?? '')).map((m) => [m.id, m])).values()];
      catalogs[runtime] = unique;
      cache.set(key, { at: Date.now(), models: unique });
    } catch {
      catalogs[runtime] = previous?.models ?? staticModelEntries(runtime);
    }
  }));
  return { ...snapshot, catalogs };
}

// The runtimes whose models this machine lists in full: Codex's and TraeX's
// model cache, Pi's models that have a key, Antigravity's `agy models`.
// Claude Code and the others take ids no list here names.
const FULL_LISTS = new Set(['codex', 'traex', 'pi', 'agy']);

/**
 * The models a task's worker on `runtime` may be asked onto (task_create),
 * hidden ones included, each with the effort levels it lists, or null where
 * there is no full list: a runtime without one, or a list that cannot be read
 * or is empty, proves nothing about a model. Kept for 30 seconds.
 * @param {string} runtime - a worker runtime id.
 * @param {object} [config] - the daemon configuration (`agyBin`).
 * @returns {Promise<Array<{id: string, efforts: string[]}>|null>}
 */
export async function workerModels(runtime, config = {}) {
  if (!FULL_LISTS.has(runtime)) return null;
  const key = `worker:${runtime}:${config.agyBin || ''}`;
  const previous = cache.get(key);
  if (previous && Date.now() - previous.at < 30000) return previous.models;
  let models = null;
  try {
    const found = (await discover(runtime, config, { hidden: true })).filter((m) => modelIdPattern(runtime).test(m.id ?? ''));
    models = found.length ? [...new Map(found.map((m) => [m.id, { id: m.id, efforts: m.efforts ?? [] }])).values()] : null;
  } catch {
    models = null;
  }
  cache.set(key, { at: Date.now(), models });
  return models;
}
