// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The models TraeX can run, and the provider that serves each.
//
// TraeX's models_cache.json holds only the models its server hands out. The
// ones the owner adds as [[models]] in traecli.toml are listed by the
// app-server's model/list alone, which names each model's provider too
// (measured on traecli 0.225.0).
//
// A model asked for without its provider runs on the `model_provider` of
// traecli.toml, which TraeX's own picker rewrites: with a custom model picked
// there, a model of TraeX's own fails with "Model provider `custom` not found".
import os from 'node:os';
import { sanitizeTraexEnv } from './codex-runtime.mjs';
import { codexIsolationArgs, traexConfigFile } from './ov-isolation.mjs';
import { spawn as spawnProcess, spawnDetached, terminateProcessTree } from './platform/index.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';

const PROBE_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 30_000;
const cache = new Map();

const CUSTOM_PROVIDER = /^custom(\.|$)/;

// The name a model is asked for by, as models_cache.json spells it: a custom
// model's own name (its `model` is what its endpoint is sent), and for
// TraeX's own the `model` (its `id` is another spelling).
function modelName(entry) {
  return CUSTOM_PROVIDER.test(entry.modelProviderId ?? '') ? entry.id : entry.model || entry.id;
}

/** The provider `model/list` names for a model, by any spelling of it, or null. */
export function traexProviderOf(listed, model) {
  if (!model || !Array.isArray(listed)) return null;
  const entry = listed.find((item) => item?.id === model) ?? listed.find((item) => item?.model === model);
  return typeof entry?.modelProviderId === 'string' && entry.modelProviderId ? entry.modelProviderId : null;
}

/** The cached models, then the ones only `model/list` has. */
export function mergeTraexModels(cached, listed) {
  const known = new Set(cached.map((model) => model.id));
  const added = (listed ?? []).filter((entry) => entry && !entry.hidden && typeof entry.id === 'string')
    .map((entry) => ({
      id: modelName(entry),
      defaultEffort: entry.defaultReasoningEffort,
      efforts: (entry.supportedReasoningEfforts ?? []).map((effort) => effort?.reasoningEffort ?? effort)
        .filter((effort) => typeof effort === 'string' && effort),
    }))
    .filter((model) => !known.has(model.id));
  return [...cached, ...added];
}

// One short-lived app-server, asked for its models and ended.
async function probe(config) {
  const child = spawnProcess(config.traexBin, [
    'app-server', '--listen', 'stdio://', ...codexIsolationArgs(traexConfigFile(process.env)),
  ], {
    cwd: os.homedir(), env: sanitizeTraexEnv(process.env, config.profile, null, config),
    windowsHide: true, detached: spawnDetached, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const peer = new JsonRpcPeer({
    write: (text) => child.stdin.write(text),
    label: 'traex',
    defaultTimeoutMs: PROBE_TIMEOUT_MS,
    // The app-server's frames carry no `jsonrpc` member.
    envelope: ({ jsonrpc, ...frame }) => frame,
    onOverflow: (error) => peer.close(error),
  });
  const gone = (error) => peer.close(error instanceof Error ? error : new Error('traex app-server exited'));
  child.once('error', gone);
  child.once('close', gone);
  child.stdin.on('error', gone);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => peer.read(chunk));
  try {
    await peer.request('initialize', {
      clientInfo: { name: 'ov-superagent', version: '1' }, capabilities: { experimentalApi: true },
    });
    peer.notify('initialized', {});
    const { data } = await peer.request('model/list', {});
    return Array.isArray(data) ? data : null;
  } finally {
    peer.close(new Error('traex model probe ended'));
    try { terminateProcessTree(child); } catch { try { child.kill(); } catch { /* already gone */ } }
  }
}

/**
 * What `model/list` says on this machine, or null when it cannot be read.
 * Either answer is kept for 30 seconds, and one probe serves every caller.
 * @param {object} config - the daemon configuration (`traexBin`, `profile`).
 * @returns {Promise<object[]|null>}
 */
export function listTraexModels(config = {}) {
  if (!config.traexBin) return Promise.resolve(null);
  const key = [config.traexBin, traexConfigFile(process.env)].join('\n');
  const previous = cache.get(key);
  if (previous && Date.now() < previous.until) return previous.models;
  // Until it answers, for as long as it may take.
  const entry = { until: Infinity, models: null };
  entry.models = probe(config).catch(() => null).finally(() => { entry.until = Date.now() + CACHE_TTL_MS; });
  cache.set(key, entry);
  return entry.models;
}

/** The provider a worker's model runs on, or null to leave it to TraeX. */
export async function traexModelProvider(config, model) {
  return model ? traexProviderOf(await listTraexModels(config), model) : null;
}
