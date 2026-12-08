// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONSOLE_ROUTER_HEADER, CONSOLE_ROUTER_PATH, CONSOLE_ROUTER_TOKEN } from '../../../daemon/src/console-router.mjs';
import { ServiceError } from './service.mjs';

export async function callRouter(agent, fetchImpl, body) {
  let response;
  let result;
  try {
    const token = await fs.readFile(path.join(agent.dataDir, CONSOLE_ROUTER_TOKEN), 'utf8');
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('invalid router token');
    response = await fetchImpl(`http://127.0.0.1:${agent.port}${CONSOLE_ROUTER_PATH}`, {
      headers: {
        [CONSOLE_ROUTER_HEADER]: token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(body === undefined ? 35_000 : 120_000),
    });
    result = await response.json();
  } catch {
    throw new ServiceError(503, body === undefined ? 'router_unavailable' : 'router_result_unknown');
  }
  if (response.ok && result && typeof result === 'object') return result;
  if ([400, 409].includes(response.status)) throw new ServiceError(response.status, result?.error ?? 'invalid_body');
  throw new ServiceError(503, 'router_unavailable');
}
