// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What a router may do itself. The daemon owns the counter (ActionService):
// parallel calls share one budget, a change of the limit counts from the next
// call, and steering more input into a turn never replenishes it.

import type { ActionClient } from './action-client.ts';

const SHELL_TOOLS = new Set(['bash', 'pwsh']);
// The router preset's own work tools. Core tools, skills and background jobs
// stay usable at the cap.
const WORK_TOOLS = new Set([...SHELL_TOOLS, 'read', 'read_image', 'glob', 'grep']);
const WAITS = /(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))(?![\w.-])/i;

/** Why a router may not make this call, or null. */
export async function routerToolDenial(
  { name, arguments: input }: { name: string; arguments: any },
  { actions, createTaskCall }: { actions: Pick<ActionClient, 'checkRouterTool'>; createTaskCall: string },
): Promise<string | null> {
  if (!WORK_TOOLS.has(name)) return null;
  let reason: string | null;
  try {
    reason = await actions.checkRouterTool(name);
  } catch {
    // An unavailable guard must not silently permit unbounded local work.
    return `The router tool budget could not be checked. Use ${createTaskCall} for this work; do not retry your own work tools in this turn.`;
  }
  if (reason) return reason;
  return SHELL_TOOLS.has(name) && WAITS.test(String(input?.command ?? ''))
    ? `Your own shell may not sleep or wait; hand work that waits to a task (${createTaskCall}).` : null;
}
