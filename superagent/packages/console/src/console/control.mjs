// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's side of an instance's control socket (daemon/src/control-api.mjs):
// the few things only the running instance can do. The socket and its token are
// in the instance's data directory, which this account alone can read.

import fs from 'node:fs';
import { controlSocketPath, controlTokenPath, requestControl } from '../../../daemon/src/control-api.mjs';

// Why an instance could not be asked: it does not run, or it runs a release
// from before the control socket (or with OV_SUPERAGENT_CONTROL=off).
export class ControlUnavailable extends Error {
  constructor() {
    super('control_unavailable');
    this.code = 'control_unavailable';
  }
}

// Resolves with the operation's result; rejects with ControlUnavailable, or
// with { status, code } as the instance refused it.
export async function control(agent, route, body, { request = requestControl } = {}) {
  let token;
  try { token = fs.readFileSync(controlTokenPath(agent.dataDir), 'utf8').trim(); } catch { throw new ControlUnavailable(); }
  let response;
  try {
    response = await request({ socketPath: controlSocketPath(agent.dataDir), token }, route, body);
  } catch {
    throw new ControlUnavailable();
  }
  // A token from a run that has ended: the instance restarted, or is down.
  if (response.status === 401) throw new ControlUnavailable();
  if (response.status !== 200 || !response.body?.ok) {
    throw Object.assign(new Error(response.body?.error ?? 'control_failed'), { status: response.status, code: response.body?.error ?? 'control_failed' });
  }
  return response.body.result;
}

export const stopTask = (agent, taskId, options) => control(agent, '/v1/tasks/stop', { task_id: taskId }, options);
export const answerTask = (agent, taskId, text, options) => control(agent, '/v1/tasks/answer', { task_id: taskId, text }, options);
export const settleApproval = (agent, id, verb, text, options) => control(agent, '/v1/approvals/settle',
  { id, verb, ...(typeof text === 'string' ? { text } : {}) }, options);
