// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { judgeRuntimes, cachedChoices, createPiJudge } from './judge-runtimes.mjs';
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

// Let another group use the second slot even when one chat is very active.
// Keep at most one waiter per group and skip blocked groups in FIFO order.
function judgeQueue(timeoutMs) {
  const running = new Set();
  const waiting = [];
  let outstanding = 0;

  function pump() {
    while (running.size < 2 && outstanding < 4) {
      const index = waiting.findIndex(item => !running.has(item.group));
      if (index < 0) break;
      const [item] = waiting.splice(index, 1);
      clearTimeout(item.timer);
      outstanding++;
      running.add(item.group);
      item.resolve();
    }
  }

  return async (group, work) => {
    if (waiting.length >= 8 || waiting.some(item => item.group === group)) throw new Error('Runtime judge: busy');
    const slot = { group, ...Promise.withResolvers() };
    slot.timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(slot), 1);
      slot.reject(new Error('Runtime judge: busy'));
    }, timeoutMs + 1000);
    waiting.push(slot);
    pump();
    await slot.promise;

    // Bound the entire operation, including discovery. The SDK may ignore
    // abort: allow replacement work but also cap outstanding calls in that case.
    const controller = new AbortController();
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => {
      controller.abort();
      deadline.reject(new Error('Runtime judge: timed out'));
    }, timeoutMs);
    try {
      const result = work(controller.signal).finally(() => { outstanding--; pump(); });
      return await Promise.race([result, deadline.promise]);
    } finally {
      clearTimeout(timer);
      running.delete(group);
      pump();
    }
  };
}

export function activeJudge(host, config, {
  makeJudge = createJudge, loadPi, classify = createPiJudge(loadPi), timeoutMs = 10_000,
} = {}) {
  if (!config) return null;
  if (!config.source) return {
    ask: makeJudge(config), api: config.api, model: config.model, threshold: config.threshold,
  };
  const follow = config.source === 'router';
  const resolve = () => follow ? routerChoice(snapshot(host)) : config;
  const schedule = judgeQueue(timeoutMs);
  return {
    get api() { return (follow ? 'Router · ' : '') + (follow ? resolve().runtime : config.source); },
    threshold: 0.5,
    get model() { return resolve().model || 'unavailable'; },
    async ask(input, group = Symbol()) {
      const target = { ...resolve() };
      if (follow && !target.available) throw new Error('Runtime judge: router unavailable');
      const id = follow ? target.runtime : config.source;
      if (!judgeRuntimes.includes(id)) throw new Error('Runtime judge unavailable');
      const installed = host.config?.listenJudge;
      function assertCurrent() {
        const current = resolve();
        if (host.config?.listenJudge !== installed || (follow && (!current.available || current.runtime !== id))
          || current.model !== target.model || current.effort !== target.effort) throw new Error('Judge changed');
      }
      return schedule(group, async signal => {
        try {
          assertCurrent();
          const answer = await classify(host.config, target, judgeMaterial(input), { signal, assertCurrent });
          assertCurrent();
          return answer;
        } catch {
          // Do not forward provider errors, request details or credentials to activity logs.
          throw new Error(id + ' judge: request failed');
        }
      });
    },
  };
}
