// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONSOLE_ROUTER_HEADER, CONSOLE_ROUTER_PATH, CONSOLE_ROUTER_TOKEN, CONSOLE_WORKER_SLOTS_PATH } from '../../../daemon/src/console-router.mjs';
import { ServiceError } from './service.mjs';

async function callDaemonConsole(agent, fetchImpl, routePath, body, { timeoutMs, unavailableCode }) {
  let response;
  let result;
  try {
    const token = await fs.readFile(path.join(agent.dataDir, CONSOLE_ROUTER_TOKEN), 'utf8');
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('invalid router token');
    response = await fetchImpl(`http://127.0.0.1:${agent.port}${routePath}`, {
      headers: {
        [CONSOLE_ROUTER_HEADER]: token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    result = await response.json();
  } catch {
    throw new ServiceError(503, unavailableCode);
  }
  if (response.ok && result && typeof result === 'object') return result;
  if ([400, 404, 409].includes(response.status)) throw new ServiceError(response.status, result?.error ?? 'invalid_body');
  throw new ServiceError(503, 'router_unavailable');
}

export async function callRouter(agent, fetchImpl, body) {
  return callDaemonConsole(agent, fetchImpl, CONSOLE_ROUTER_PATH, body, {
    timeoutMs: body === undefined ? 35_000 : 120_000,
    unavailableCode: body === undefined ? 'router_unavailable' : 'router_result_unknown',
  });
}

export async function stopTask(agent, fetchImpl, taskId, body = {}) {
  return callDaemonConsole(agent, fetchImpl, `/api/console/tasks/${taskId}/stop`, body, {
    timeoutMs: 15_000,
    unavailableCode: 'router_unavailable',
  });
}

// The worker slots in force now (the instance's own override, else its configured counts).
export async function readWorkerSlots(agent, fetchImpl) {
  return callDaemonConsole(agent, fetchImpl, CONSOLE_WORKER_SLOTS_PATH, undefined, {
    timeoutMs: 15_000,
    unavailableCode: 'router_unavailable',
  });
}

// Sets both slot counts, or with { default: true } drops the instance's override.
export async function updateWorkerSlots(agent, fetchImpl, body) {
  return callDaemonConsole(agent, fetchImpl, CONSOLE_WORKER_SLOTS_PATH, body, {
    timeoutMs: 15_000,
    unavailableCode: 'router_unavailable',
  });
}
