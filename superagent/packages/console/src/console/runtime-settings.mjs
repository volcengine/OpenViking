// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { resolveDeploymentManifestPath } from '../../../../deployment-config.cjs';
import { writeManifest } from '../../../daemon/src/deployment-manifest.mjs';
import { RUNTIME_IDS, resolveRuntimeModelTarget } from '../../../daemon/src/runtime-catalog.mjs';
import { runtimeManifestSelector } from '../../../daemon/src/runtime-preference.mjs';

const revision = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error = (status, code) => Object.assign(new Error(code), { status, code });
function snapshot(id, env) {
  const file = resolveDeploymentManifestPath(env);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  const agent = value.agents.find(item => item.id === id);
  if (!agent) throw error(404, 'instance_not_found');
  return { file, value, agent };
}
export function readRuntimeSettings(id, env) {
  const { value, agent } = snapshot(id, env);
  return { revision: revision(value), runtimes: RUNTIME_IDS,
    runtime: agent.primaryRuntime || value.env?.OV_SUPERAGENT_PRIMARY_RUNTIME || resolveRuntimeModelTarget(agent.model).runtime,
    fallbackRuntime: agent.fallbackRuntime || value.env?.OV_SUPERAGENT_FALLBACK_RUNTIME || 'codex',
    fallbackReturnAfterMs: agent.fallbackReturnAfterMs ?? Number(value.env?.OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS ?? 600000) };
}
export function saveRuntimeSettings(id, body, { env = process.env } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !['revision', 'runtime', 'fallbackRuntime', 'fallbackReturnAfterMs'].includes(key))
    || !RUNTIME_IDS.includes(body.runtime) || !RUNTIME_IDS.includes(body.fallbackRuntime)
    || !Number.isSafeInteger(body.fallbackReturnAfterMs) || body.fallbackReturnAfterMs < 0 || body.fallbackReturnAfterMs > 86400000) {
    throw error(400, 'invalid_runtime_settings');
  }
  const { file, value, agent } = snapshot(id, env);
  if (body.revision !== revision(value)) throw error(409, 'manifest_conflict');
  const next = structuredClone(value);
  const selected = next.agents.find(item => item.id === id);
  selected.primaryRuntime = body.runtime;
  selected.fallbackRuntime = body.fallbackRuntime;
  selected.fallbackReturnAfterMs = body.fallbackReturnAfterMs;
  if (resolveRuntimeModelTarget(agent.model).runtime !== body.runtime) selected.model = runtimeManifestSelector(body.runtime);
  try { writeManifest(file, next, { expected: value }); }
  catch (cause) { if (cause.code === 'manifest_conflict') throw error(409, 'manifest_conflict'); throw cause; }
  return { saved: true, restartRequired: true, revision: revision(next) };
}
