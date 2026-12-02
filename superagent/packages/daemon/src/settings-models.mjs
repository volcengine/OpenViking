// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Discover options without starting a router conversation or a worker task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRuntimeDefinition, modelIdPattern, staticModelEntries } from './runtime-catalog.mjs';
import { loadDurableModels, availableChatModels } from './durable-models.mjs';
import { OMP_LAUNCHER } from './omp.mjs';

const execute = promisify(execFile);
const cache = new Map();
export function cachedFileModels(runtime, directory) {
  const { models = [] } = JSON.parse(fs.readFileSync(path.join(directory, 'models_cache.json'), 'utf8'));
  return models.filter((m) => !m.hidden && (!m.visibility || m.visibility === 'list')).map((m) => ({
    id: m.slug || m.id,
    defaultEffort: m.default_reasoning_level,
    efforts: (m.supported_reasoning_levels ?? []).map((e) => e.effort).filter(Boolean),
  })).filter((m) => modelIdPattern(runtime).test(m.id ?? ''));
}

async function discover(runtime, config) {
  if (runtime === 'codex') return cachedFileModels(runtime, process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  if (runtime === 'traex') return cachedFileModels(runtime, path.join(process.env.TRAE_HOME || path.join(os.homedir(), '.trae'), 'cli'));
  if (runtime === 'omp') {
    const bin = config.ompBin || OMP_LAUNCHER;
    const { stdout } = await execute(bin, ['models', '--json', '--no-extensions'], {
      timeout: 20_000, maxBuffer: 8 * 1024 * 1024, cwd: os.homedir(), windowsHide: true,
    });
    const { models } = JSON.parse(stdout);
    return models.filter((model) => model.kind === 'chat' && model.selector).map((model) => ({
      id: model.selector, efforts: model.thinking?.length ? model.thinking : ['off'],
    }));
  }
  if (runtime === 'pi' || runtime === 'durable') {
    const { models } = await loadDurableModels();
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

async function refreshOmpModels(config, key) {
  const models = await discover('omp', config);
  const unique = [...new Map(models.filter((m) => modelIdPattern('omp').test(m.id ?? '')).map((m) => [m.id, m])).values()];
  cache.set(key, { at: Date.now(), models: unique });
}

export async function settingsModels(snapshot, runtimes, config = {}) {
  const catalogs = {};
  await Promise.all([...new Set(runtimes)].filter(Boolean).map(async (runtime) => {
    if (runtime === snapshot.runtime && snapshot.models?.length) {
      catalogs[runtime] = snapshot.models;
      return;
    }
    const key = `${runtime}:${config.piBin || ''}:${config.ompBin || ''}:${config.opencodeBin || ''}:${config.agyBin || ''}`;
    const previous = cache.get(key);
    if (previous && Date.now() - previous.at < 30000) { catalogs[runtime] = previous.models; return; }
    if (runtime === 'omp') {
      // Model discovery can block for its full 20s timeout. Return the last
      // catalogue (or static defaults on a cold cache) without waiting; the
      // background refresh populates the cache for the next card draw.
      catalogs[runtime] = previous?.models ?? staticModelEntries(runtime);
      if (!previous?.pending) {
        const request = { at: previous?.at ?? 0, models: previous?.models ?? catalogs[runtime], pending: null };
        cache.set(key, request);
        request.pending = Promise.resolve().then(() => refreshOmpModels(config, key));
        void request.pending.catch(() => {
          // Keep the previous/static catalogue selectable; retry on the next draw.
          if (cache.get(key) === request) {
            if (request.models === catalogs[runtime]) request.at = 0;
            request.pending = null;
          }
        });
      }
      return;
    }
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
