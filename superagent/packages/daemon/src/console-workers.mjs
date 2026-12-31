// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { serializeFileEdit } from './file-replace.mjs';
import { updateManifest } from './deployment-manifest.mjs';
import { isWorkerRuntime } from './worker-settings.mjs';
import { validSlotCount } from './worker-slots.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';
import { modelIdPattern } from './runtime-catalog.mjs';
import { workerModels } from './settings-models.mjs';
import { listedModel, loadWorkerProfiles, profileRevision, validateWorkerProfiles, workerModelProblem } from './worker-profiles.mjs';

const failure = (error, status = 409) => ({ status, body: { error } });
const ok = (body) => ({ status: 200, body });

function defaults(settings, generation) {
  const state = {
    runtime: settings.configuredRuntime() ?? '', router: settings.router(),
    overrides: Object.fromEntries(WORKER_RUNTIMES.map((id) => [id, settings.own(id)])),
    fallback: settings.fallbackValue(), taskChoice: settings.taskChoiceValue(), ...settings.slotOverrides(),
    base: { slots: settings.config.workerSlots, reservedSlots: settings.config.workerReservedSlots,
      taskChoice: settings.defaultTaskChoice(), fallback: settings.defaultFallback() },
  };
  return { ...state, supportsSlotUpdate: true, revision: profileRevision([generation, state]) };
}

// Read the catalog against this Router request's discovery. A slow optional
// catalog must not hold the Router response open. The regular Worker endpoint
// can still join the model provider's existing in-flight lookup.
export async function initialWorker({ config, settings, tasks, generation, local, router, modelsFor = workerModels }) {
  if (!settings || !tasks || config.scheduler !== 'workers') return;
  const target = settings.configuredRuntime() || router.runtime;
  if (!isWorkerRuntime(target)) return;
  let models = [];
  if (local[target]?.available) {
    let timer;
    try {
      const result = await Promise.race([
        modelsFor(target, config),
        new Promise(resolve => { timer = setTimeout(resolve, 50, undefined); }),
      ]);
      if (result === undefined) return;
      models = result ?? [];
      const pattern = modelIdPattern(target);
      if (!Array.isArray(models) || !models.every(m => typeof m?.id === 'string' && pattern.test(m.id)
        && Array.isArray(m.efforts) && m.efforts.every(level => typeof level === 'string'))) return;
    } finally {
      clearTimeout(timer);
    }
  }

  // The catalog depends on the target, not the selected model. Read all
  // defaults and their real write revision once, after the asynchronous work.
  const state = defaults(settings, generation);
  if ((state.runtime || state.router.runtime) !== target || state.router.runtime !== router.runtime) return;
  const selection = r => r.model && r.model !== r.runtime ? r.model : r.resolvedModel || '';
  if (selection(state.router) !== selection(router) || (state.router.effort || '') !== (router.effort || '')) return;
  return { defaults: state, runtime: target, models };
}

async function saveDefaults(settings, tasks, body, generation, modelsFor, slotsOnly) {
  const { runtime, model, effort, fallback, slots, reservedSlots, taskChoice, reset } = body;
  const state = defaults(settings, generation);
  if (state.revision !== body.expected) return failure('router_settings_changed');
  if ((slots !== null && !validSlotCount(slots, 1)) || (reservedSlots !== null && !validSlotCount(reservedSlots, 0))) {
    return failure('invalid_worker_settings', 400);
  }

  function commit(edit) {
    const saved = settings.together(() => {
      // Another writer may have committed while BEGIN IMMEDIATE waited for the lock.
      if (defaults(settings, generation).revision !== state.revision) return null;
      edit?.();
      settings.writeSlots(slots, reservedSlots);
      return defaults(settings, generation);
    });
    if (!saved) return failure('router_settings_changed');
    if (slots !== state.slots || reservedSlots !== state.reservedSlots) tasks.pump();
    return ok(saved);
  }

  // A limits-only edit must not select a model or rewrite unrelated settings.
  if (slotsOnly) return commit();
  const target = runtime || state.router.runtime;
  const supported = isWorkerRuntime(target);
  if ((runtime !== '' && !isWorkerRuntime(runtime)) || (!supported && (model !== '' || effort !== ''))
    || typeof model !== 'string' || (model && workerModelProblem(model, target))
    || (effort !== '' && !settings.efforts(target).includes(effort))
    || !['', 'off', ...WORKER_RUNTIMES].includes(fallback) || !['', 'on', 'off'].includes(taskChoice)) return failure('invalid_worker_settings', 400);
  // A Router change can invalidate an inherited effort. Only revalidate
  // the catalog when changing the selection, not when editing global limits.
  const own = state.overrides[target];
  const changed = reset === true || runtime !== state.runtime || model !== own?.model || effort !== own?.effort;
  const router = target === state.router.runtime ? state.router : null;
  const effectiveModel = model || (router?.model && router.model !== target ? router.model : router?.resolvedModel);
  const effectiveEffort = effort || router?.effort;
  if (changed && (model || effort)) {
    const catalog = await modelsFor(target, settings.config);
    if (defaults(settings, generation).revision !== state.revision) return failure('router_settings_changed');
    const entry = effectiveModel ? listedModel(catalog ?? [], effectiveModel) : catalog?.find((item) => item.isDefault);
    // A Router may use a private model missing from the Worker catalog.
    // Require membership only for explicit IDs, but honor known effort limits for both.
    if (model && catalog?.length && !entry) return failure('invalid_worker_settings', 400);
    if (effectiveEffort && entry?.efforts?.length && !entry.efforts.includes(effectiveEffort)) {
      return failure('invalid_worker_settings', 400);
    }
  }
  return commit(() => {
    if (reset === true) {
      for (const id of WORKER_RUNTIMES) {
        settings.setModel(id, '');
        settings.setEffort(id, '');
      }
    }
    if (state.runtime !== runtime) settings.setRuntime(runtime || null);
    if (state.fallback !== fallback) settings.setFallback(fallback || null);
    if (supported) {
      settings.setModel(target, model);
      settings.setEffort(target, effort);
    }
    settings.setTaskChoice(taskChoice);
  });
}

// Stage the files under the manifest lock. No await between the atomic rename
// and publishing the replacement list to the scheduler and router.
export function saveWorkerProfiles(config, tasks, { profiles, expected }, preferred) {
  const refuse = (code, status) => { throw Object.assign(new Error(code), { response: failure(code, status) }); };
  let loaded;
  try {
    updateManifest(config.manifestPath, (value, deployment) => {
      const index = deployment.agents.findIndex((agent) => agent.id === config.instanceId);
      const current = deployment.agents[index];
      if (current?.scheduler !== 'workers' || current.dataDir !== config.dataDir
        || profileRevision(current.workerProfiles) !== expected) refuse('router_settings_changed');
      if (!Array.isArray(profiles)) refuse('invalid_worker_profiles', 400);
      const previous = new Map(current.workerProfiles.map((p) => [p.id, p]));
      try {
        validateWorkerProfiles(profiles);
        // Only a profile that already inherited may keep that legacy setting.
        // A stale client cannot add it, even on a disabled profile.
        for (const profile of profiles) {
          if (profile.runtime !== 'inherit') continue;
          const prior = previous.get(profile.id);
          if (prior?.runtime !== 'inherit') refuse('worker_runtime_required', 400);
          if (profile.enabled === false || (prior.enabled !== false
            && prior.model === profile.model && prior.effort === profile.effort)) continue;
          if (!isWorkerRuntime(preferred)) refuse('worker_runtime_unsupported', 400);
          validateWorkerProfiles([{ ...profile, runtime: preferred }]);
        }
      } catch (error) {
        if (error.response) throw error;
        refuse('invalid_worker_profiles', 400);
      }
      for (const profile of profiles) {
        const prior = previous.get(profile.id);
        if ((profile.instructionsFile && profile.instructionsFile !== prior?.instructionsFile)
          || profile.skills?.some((skill) => /[\\/]/.test(skill) && !prior?.skills?.includes(skill))) {
          refuse('local_profile_path', 400);
        }
      }
      const retained = new Set(profiles.map((profile) => profile.id));
      const removed = current.workerProfiles.filter((item) => !retained.has(item.id));
      if (removed.length && tasks.overview({ recent: 0 }).live.some((task) =>
        removed.some((item) => item.id === task.worker_profile))) refuse('worker_profile_in_use');
      try { loaded = loadWorkerProfiles(JSON.stringify(profiles)); } catch { refuse('worker_profile_files', 400); }
      if (profiles.length) value.agents[index].workerProfiles = profiles;
      else delete value.agents[index].workerProfiles;
    }, { retryReplace: true });
  } catch (error) {
    if (error.code === 'manifest_conflict') return failure('router_settings_changed');
    if (error.code === 'lock_held') return failure('busy');
    return error.response ?? failure('router_config_not_saved');
  }
  config.workerProfiles = loaded;
  config.unavailableWorkerProfiles = [];
  return ok({ revision: profileRevision(profiles) });
}

export async function consoleWorkers({ config, settings, tasks, generation, body, available, changed, record, modelsFor = workerModels }) {
  if (!settings || !tasks || config.scheduler !== 'workers') return failure('tasks_disabled');
  if (body === undefined) return ok(defaults(settings, generation));
  if (body?.action === 'models') {
    if (!isWorkerRuntime(body.runtime) || !(await available())[body.runtime]?.available) return ok({ models: [] });
    const models = await modelsFor(body.runtime, config);
    return ok({ models: models ?? [] });
  }
  if (!['profiles', 'defaults'].includes(body?.action)) return failure('invalid_body', 400);
  if (body.action === 'profiles' && !config.manifestPath) return failure('router_config_not_saved');
  // Capacity changes wake the queue, but cannot change which profiles are usable.
  const slotsOnly = body.action === 'defaults'
    && Object.keys(body).every(key => ['action', 'expected', 'slots', 'reservedSlots'].includes(key));
  const result = body.action === 'profiles'
    ? await serializeFileEdit(config.manifestPath, () => saveWorkerProfiles(config, tasks, body, settings.preferred()))
    : await saveDefaults(settings, tasks, body, generation, modelsFor, slotsOnly);
  if (result.status === 200) {
    if (!slotsOnly) changed?.();
    record?.('worker ' + body.action, true);
  }
  return result;
}
