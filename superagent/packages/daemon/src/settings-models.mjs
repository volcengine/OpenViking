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
import { prepareAgyGeminiDir } from './ov-isolation.mjs';
import { listTraexModels, mergeTraexModels } from './traex-models.mjs';
import { discoverQoderModels, qoderToken } from './qoder-runtime.mjs';
import { spawn as spawnProcess, spawnDetached, terminateProcessTree } from './platform/index.mjs';

const execute = promisify(execFile);
const cache = new Map();
const inflight = new Map();
const SETTINGS_CACHE_TTL_MS = 120_000;
const WORKER_CACHE_TTL_MS = 30_000;
// How long an empty or failed probe is remembered before trying again, so a
// runtime that keeps returning nothing is not re-probed on every card redraw.
const NEGATIVE_CACHE_TTL_MS = 30_000;
const AGY_MODELS_TIMEOUT_MS = 20_000;

// `hidden`: also the models the CLI keeps out of its picker, which it still
// runs when named.
export function cachedFileModels(runtime, directory, { hidden = false } = {}) {
  const { models = [] } = JSON.parse(fs.readFileSync(path.join(directory, 'models_cache.json'), 'utf8'));
  return models.filter((m) => hidden || (!m.hidden && (!m.visibility || m.visibility === 'list'))).map((m) => ({
    id: m.slug || m.id,
    ...(m.isDefault === true || m.is_default === true ? { isDefault: true } : {}),
    defaultEffort: m.default_reasoning_level,
    efforts: (m.supported_reasoning_levels ?? []).map((e) => e.effort).filter(Boolean),
  })).filter((m) => modelIdPattern(runtime).test(m.id ?? ''));
}

export function parseAgyModelsOutput(stdout) {
  return String(stdout ?? '').split(/\r?\n/).map((raw) => {
    const line = raw.trim();
    if (!line) return null;
    const tab = line.indexOf('\t');
    const [id, displayName] = tab >= 0
      ? [line.slice(0, tab).trim(), line.slice(tab + 1).trim()]
      : line.split(/\s{2,}/).map((part) => part.trim());
    if (!modelIdPattern('agy').test(id ?? '')) return null;
    return { id, ...(displayName ? { displayName } : {}), efforts: [] };
  }).filter(Boolean);
}

// `agy models` starts every MCP server in ~/.gemini/config/mcp_config.json and
// takes no --gemini-dir, which leaks OpenViking servers and can push cold runs
// past short timeouts. Point HOME at a filtered copy with no MCP servers,
// falling back to the real environment when login lives outside ~/.gemini.
//
// execFile's timeout only signals the agy leader, leaving the MCP servers it
// spawned running. Run it in its own process group and tear the whole tree down
// on timeout, error or exit so no grandchild outlives the probe.
function runAgyModels(bin, childEnv, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess(bin, ['models'], {
        cwd: os.homedir(), env: childEnv, windowsHide: true, detached: spawnDetached, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) { reject(error); return; }
    let stdout = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { terminateProcessTree(child); } catch { try { child.kill(); } catch { /* already gone */ } }
      if (error) reject(error); else resolve({ stdout });
    };
    const timer = setTimeout(() => {
      const error = new Error(`agy models timed out after ${timeoutMs}ms`);
      error.killed = true;
      finish(error);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 2 * 1024 * 1024) {
        const error = new Error('agy models output exceeded the buffer');
        error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        error.killed = true;
        finish(error);
      }
    });
    child.stderr.on('data', () => { /* drain so a chatty child cannot block on a full pipe */ });
    child.once('error', finish);
    child.once('exit', (code, signal) => {
      if (code === 0) { finish(null); return; }
      const error = new Error(`agy models exited with ${code ?? signal}`);
      error.code = code;
      error.killed = signal != null;
      finish(error);
    });
  });
}

export async function discoverAgyModels(bin, { env = process.env, timeoutMs = AGY_MODELS_TIMEOUT_MS } = {}) {
  const runModels = (childEnv) => runAgyModels(bin, childEnv, timeoutMs);
  let isolated;
  try {
    isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-agy-models-'));
    const gemini = prepareAgyGeminiDir(path.join(isolated, '.gemini'), env);
    fs.writeFileSync(path.join(gemini, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
    const { stdout } = await runModels({ ...env, HOME: isolated, USERPROFILE: isolated });
    const models = parseAgyModelsOutput(stdout);
    if (models.length) return models;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.killed) throw error;
    // Fall through to the real environment for keychain/profile logins.
  } finally {
    if (isolated) fs.rmSync(isolated, { recursive: true, force: true });
  }
  const { stdout } = await runModels(env);
  return parseAgyModelsOutput(stdout);
}

async function discover(runtime, config, { hidden = false } = {}) {
  if (runtime === 'codex') return cachedFileModels(runtime, process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), { hidden });
  if (runtime === 'traex') {
    let cached = [];
    try {
      cached = cachedFileModels(runtime, path.join(process.env.TRAE_HOME || path.join(os.homedir(), '.trae'), 'cli'), { hidden });
    } catch { /* no cache yet: what model/list says is the list */ }
    // The owner's own [[models]] are only in model/list (traex-models.mjs).
    return mergeTraexModels(cached, await listTraexModels(config));
  }
  if (runtime === 'pi') {
    const { models } = await loadPiModels();
    return (await availableChatModels(models)).map((m) => ({
      id: `${m.provider}/${m.id}`, efforts: m.reasoning ? getRuntimeDefinition(runtime).efforts : ['off'],
    }));
  }
  if (runtime === 'opencode') {
    const bin = config.opencodeBin || 'opencode';
    const { stdout } = await execute(bin, ['models', '--pure'], {
      timeout: 8000, maxBuffer: 2 * 1024 * 1024, cwd: os.homedir(), windowsHide: true,
    });
    return stdout.split(/\r?\n/).map((line) => line.trim().split(/\t/)[0])
      .filter((id) => modelIdPattern(runtime).test(id) && id.includes('/'))
      .map((id) => ({ id, efforts: [] }));
  }
  if (runtime === 'agy') return discoverAgyModels(config.agyBin || 'agy');
  if (runtime === 'qoder') return discoverQoderModels(config);
  return staticModelEntries(runtime);
}

function cacheKey(runtime, config = {}, prefix = '') {
  const head = prefix ? `${prefix}:${runtime}` : runtime;
  if (runtime === 'codex') return `${head}:${process.env.CODEX_HOME || ''}`;
  if (runtime === 'opencode') return `${head}:${config.opencodeBin || ''}`;
  if (runtime === 'agy') return `${head}:${config.agyBin || ''}`;
  if (runtime === 'traex') return `${head}:${config.traexBin || ''}`;
  if (runtime === 'qoder') {
    return `${head}:${config.qoderBin || ''}:${config.qoderSite || ''}:${config.qoderConfigDir || ''}:${config.qoderHome || ''}:${qoderToken(config) ? '1' : '0'}`;
  }
  return head;
}

export async function settingsModels(snapshot, runtimes, config = {}) {
  const catalogs = {};
  await Promise.all([...new Set(runtimes)].filter(Boolean).map(async (runtime) => {
    if (runtime === snapshot.runtime && snapshot.models?.length) {
      catalogs[runtime] = snapshot.models;
      return;
    }
    const key = cacheKey(runtime, config);
    const previous = cache.get(key);
    const now = Date.now();
    if (previous?.models?.length && now - previous.at < SETTINGS_CACHE_TTL_MS) { catalogs[runtime] = previous.models; return; }
    // Remember an empty or failed probe briefly so a runtime that keeps returning
    // nothing is not re-probed on every card redraw; keep the last good list meanwhile.
    if (previous?.emptyAt && now - previous.emptyAt < NEGATIVE_CACHE_TTL_MS) {
      catalogs[runtime] = previous.models ?? staticModelEntries(runtime);
      return;
    }
    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const rememberEmpty = () => {
          cache.set(key, { at: previous?.at ?? 0, models: previous?.models, emptyAt: Date.now() });
          return previous?.models ?? staticModelEntries(runtime);
        };
        try {
          const models = await discover(runtime, config);
          const unique = [...new Map(models.filter((m) => modelIdPattern(runtime).test(m.id ?? '')).map((m) => [m.id, m])).values()];
          if (unique.length) {
            cache.set(key, { at: Date.now(), models: unique });
            return unique;
          }
          return rememberEmpty();
        } catch {
          return rememberEmpty();
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, pending);
    }
    catalogs[runtime] = await pending;
  }));
  return { ...snapshot, catalogs };
}

// The runtimes whose models this machine lists in full: Codex's model cache,
// TraeX's with its model/list, Pi's models that have a key, Antigravity's `agy models`.
// Claude Code and the others take ids no list here names.
const FULL_LISTS = new Set(['codex', 'traex', 'pi', 'agy']);

/**
 * The models a task's worker on `runtime` may be asked onto (task_create),
 * hidden ones included, each with the effort levels it lists, or null where
 * there is no full list: a runtime without one, or a list that cannot be read
 * or is empty, proves nothing about a model. Kept for 30 seconds.
 * @param {string} runtime - a worker runtime id.
 * @param {object} [config] - the daemon configuration (`agyBin`, `traexBin`).
 * @returns {Promise<Array<{id: string, efforts: string[], isDefault?: boolean}>|null>}
 */
export async function workerModels(runtime, config = {}) {
  if (!FULL_LISTS.has(runtime)) return null;
  const key = cacheKey(runtime, config, 'worker');
  const previous = cache.get(key);
  if (previous && Date.now() - previous.at < WORKER_CACHE_TTL_MS) return previous.models;
  let pending = inflight.get(key);
  if (!pending) {
    pending = (async () => {
      let models = null;
      try {
        const found = (await discover(runtime, config, { hidden: true })).filter((m) => modelIdPattern(runtime).test(m.id ?? ''));
        models = found.length ? [...new Map(found.map((m) => [m.id, {
          id: m.id, efforts: m.efforts ?? [], ...(m.isDefault ? { isDefault: true } : {}),
        }])).values()] : null;
      } catch {
        models = null;
      } finally {
        inflight.delete(key);
      }
      cache.set(key, { at: Date.now(), models });
      return models;
    })();
    inflight.set(key, pending);
  }
  return pending;
}
