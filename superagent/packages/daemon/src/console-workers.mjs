// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { serializeFileEdit } from './file-replace.mjs';
import { updateLiveManifest } from './deployment-manifest.mjs';
import { isWorkerRuntime, MAX_WORKER_SLOTS } from './worker-settings.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';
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
  return { ...state, revision: profileRevision([generation, state]) };
}

async function saveDefaults(settings, tasks, body, generation, modelsFor) {
  const { runtime, model, effort, fallback, slots, reservedSlots, taskChoice, reset } = body;
  const state = defaults(settings, generation);
  if (state.revision !== body.expected) return failure('router_settings_changed');
  const target = runtime || state.router.runtime;
  const supported = isWorkerRuntime(target);
  const validCount = (n, min) => n === null || (Number.isInteger(n) && n >= min && n <= MAX_WORKER_SLOTS);
  if ((runtime !== '' && !isWorkerRuntime(runtime)) || (!supported && (model !== '' || effort !== ''))
    || typeof model !== 'string' || (model && workerModelProblem(model, target))
    || (effort !== '' && !settings.efforts(target).includes(effort))
    || !['', 'off', ...WORKER_RUNTIMES].includes(fallback) || !['', 'on', 'off'].includes(taskChoice)
    || !validCount(slots, 1) || !validCount(reservedSlots, 0)) return failure('invalid_worker_settings', 400);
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
  const saved = settings.together(() => {
    // A different writer may have committed while BEGIN IMMEDIATE waited for the lock.
    if (defaults(settings, generation).revision !== state.revision) return null;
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
    settings.write('slots', slots ?? '');
    settings.write('reserved_slots', reservedSlots ?? '');
    return defaults(settings, generation);
  });
  if (!saved) return failure('router_settings_changed');
  if (slots !== state.slots || reservedSlots !== state.reservedSlots) tasks.pump();
  return ok(saved);
}

export async function saveWorkerProfiles(config, tasks, { profiles, expected }) {
  const refuse = (code, status) => { throw Object.assign(new Error(code), { response: failure(code, status) }); };
  let loaded, removed;
  // A task can start during a Windows replacement retry.
  const verify = () => {
    if (removed.size && tasks.overview({ recent: 0 }).live.some(task => removed.has(task.worker_profile))) {
      refuse('worker_profile_in_use');
    }
  };
  try {
    await updateLiveManifest(config.manifestPath, (value, deployment) => {
      const index = deployment.agents.findIndex((agent) => agent.id === config.instanceId);
      const current = deployment.agents[index];
      if (current?.scheduler !== 'workers' || current.dataDir !== config.dataDir
        || profileRevision(current.workerProfiles) !== expected) refuse('router_settings_changed');
      if (!Array.isArray(profiles)) refuse('invalid_worker_profiles', 400);
      const previous = new Map(current.workerProfiles.map((p) => [p.id, p]));
      try {
        validateWorkerProfiles(profiles);
      } catch {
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
      removed = new Set(current.workerProfiles.map(item => item.id).filter(id => !retained.has(id)));
      try { loaded = loadWorkerProfiles(JSON.stringify(profiles)); } catch { refuse('worker_profile_files', 400); }
      if (profiles.length) value.agents[index].workerProfiles = profiles;
      else delete value.agents[index].workerProfiles;
    }, {
      verify, stagedConflict: 'router_config_not_saved',
      // A task awaiting its model catalog must see the new list as soon as the rename succeeds.
      publish() {
        config.workerProfiles = loaded;
        config.unavailableWorkerProfiles = [];
      },
    });
  } catch (error) {
    if (error.message === 'router_settings_changed') return failure('router_settings_changed');
    if (error.code === 'lock_held') return failure('busy');
    return error.response ?? failure('router_config_not_saved');
  }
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
  const result = body.action === 'profiles'
    ? await serializeFileEdit(config.manifestPath, () => saveWorkerProfiles(config, tasks, body))
    : await saveDefaults(settings, tasks, body, generation, modelsFor);
  if (result.status === 200) {
    changed?.();
    record?.('worker ' + body.action, true);
  }
  return result;
}
