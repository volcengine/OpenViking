// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { judgeRuntimes, cachedChoices, askPi } from './judge-runtimes.mjs';
import { resolveRouterModel, modelIdPattern } from './runtime-catalog.mjs';
import { createJudge, judgeMaterial } from './listen-judge.mjs';

function snapshot(host) {
  try { return host.agentRuntime?.snapshot({ catalog: 'cached' }) ?? {}; }
  catch { return {}; }
}

function routerChoice(state) {
  const resolved = resolveRouterModel(state);
  const model = resolved.model || resolved.resolvedModel || '';
  return {
    runtime: state.runtime || '', model, effort: state.effort || resolved.defaultEffort || '',
    available: judgeRuntimes.includes(state.runtime) && !['switching', 'stopping'].includes(state.phase)
      && Boolean(model) && modelIdPattern(state.runtime).test(model),
  };
}

export function judgeChoices(host) {
  return { router: routerChoice(snapshot(host)), runtimes: judgeRuntimes };
}

export function validateChoice(host, input) {
  const { router } = judgeChoices(host);
  if (input.source === 'router') {
    if (!router.available) throw new Error('judge_router_unavailable');
  } else {
    const list = cachedChoices(host, input.source);
    const model = list.find(m => m.id === input.model);
    if (!model || (input.effort && !model.efforts.includes(input.effort))) throw new Error('judge_model_unavailable');
  }
}

export function activeJudge(host, config, { makeJudge = createJudge, classify = askPi } = {}) {
  if (!config) return null;
  if (!config.source) return {
    ask: makeJudge(config), api: config.api, model: config.model, threshold: config.threshold,
  };
  const follow = config.source === 'router';
  const resolve = () => follow ? routerChoice(snapshot(host)) : config;
  let running = 0;
  return {
    get api() { return (follow ? 'Router · ' : '') + (follow ? resolve().runtime : config.source); },
    threshold: 0.5,
    get model() { return resolve().model || 'unavailable'; },
    async ask(input) {
      const target = resolve();
      if (follow && !target.available) throw new Error('Runtime judge: router unavailable');
      const id = follow ? target.runtime : config.source;
      if (!judgeRuntimes.includes(id)) throw new Error('Runtime judge unavailable');
      if (running >= 2) throw new Error('Runtime judge: busy');
      running++;
      try {
        return await classify(host.config, target, judgeMaterial(input));
      } catch {
        // Do not forward provider errors, request details or credentials to activity logs.
        throw new Error(id + ' judge: request failed');
      } finally { running--; }
    },
  };
}
