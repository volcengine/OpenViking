// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { updateManifest } from './deployment-manifest.mjs';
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
  const validCount = (n, min) => n === null || (Number.isInteger(n) && n >= min && n <= MAX_WORKER_SLOTS);
  if ((runtime !== '' && !isWorkerRuntime(runtime)) || !isWorkerRuntime(target)
    || typeof model !== 'string' || (model && workerModelProblem(model, target))
    || (effort !== '' && !settings.efforts(target).includes(effort))
    || !['', 'off', ...WORKER_RUNTIMES].includes(fallback) || !['', 'on', 'off'].includes(taskChoice)
    || !validCount(slots, 1) || !validCount(reservedSlots, 0)) return failure('invalid_worker_settings', 400);
  // A blank field inherits from the Router only on its own runtime. A full
  // reset must remain possible even when model discovery is unavailable.
  const router = target === state.router.runtime ? state.router : null;
  const effectiveModel = model || (router?.model === target ? '' : router?.model);
  const effectiveEffort = effort || router?.effort;
  if ((model || effort) && effectiveModel && effectiveEffort) {
    const catalog = await modelsFor(target, settings.config);
    if (defaults(settings, generation).revision !== state.revision) return failure('router_settings_changed');
    const levels = listedModel(catalog ?? [], effectiveModel)?.efforts;
    if (levels?.length && !levels.includes(effectiveEffort)) return failure('invalid_worker_settings', 400);
  }
  settings.together(() => {
    if (reset === true) {
      for (const id of WORKER_RUNTIMES) {
        settings.setModel(id, '');
        settings.setEffort(id, '');
      }
    }
    if (state.runtime !== runtime) settings.setRuntime(runtime || null);
    if (state.fallback !== fallback) settings.setFallback(fallback || null);
    settings.setModel(target, model);
    settings.setEffort(target, effort);
    settings.setTaskChoice(taskChoice);
    settings.write('slots', slots ?? '');
    settings.write('reserved_slots', reservedSlots ?? '');
  });
  if (slots !== state.slots || reservedSlots !== state.reservedSlots) tasks.pump();
  return ok(defaults(settings, generation));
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
      try {
        validateWorkerProfiles(profiles);
        validateWorkerProfiles(profiles.map((p) => p.runtime === 'inherit' ? { ...p, runtime: preferred } : p));
      } catch { refuse('invalid_worker_profiles', 400); }
      for (const profile of profiles) {
        const prior = current.workerProfiles.find((item) => item.id === profile.id);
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
    });
  } catch (error) {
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
    if (!isWorkerRuntime(body.runtime) || !available()[body.runtime]?.available) return ok({ models: [] });
    const models = await modelsFor(body.runtime, config);
    return ok({ models: models ?? [] });
  }
  if (!['profiles', 'defaults'].includes(body?.action)) return failure('invalid_body', 400);
  const result = body.action === 'profiles'
    ? saveWorkerProfiles(config, tasks, body, settings.preferred())
    : await saveDefaults(settings, tasks, body, generation, modelsFor);
  if (result.status === 200) {
    changed?.();
    record?.('worker ' + body.action, true);
  }
  return result;
}
