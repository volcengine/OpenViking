// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What this plugin uses of DSH, as structural types: DSH's packages are not
// installed beside it, and a release changes more of them than this. Anything
// DSH changes in these shapes is a change in this package only.

export interface TextBlock { type: 'text'; text: string }
export interface SessionEvent { type: string; seq: number; data?: any }

export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }

export interface DshAgent {
  id: string;
  status: string;
  ctx: any;
  session: { seq: number; header: { parentSession?: string; origin?: string; agentPreset?: string } };
  model: { select(selection: ModelSelection): void };
  steer(message: unknown): void;
  cancel(cause: { kind: string }, options: { keepInbox: boolean }): void;
  whenIdle(): Promise<void>;
}
export interface AgentHandle { agent: DshAgent; dispose(): Promise<void> }

export type PresetRole = 'router' | 'worker';

// What the daemon says about one session before anything connects for it. It
// arrives on the private pipe under a one-use token; nothing in it is ever
// taken from the connection that presents the token.
export interface SessionSpec {
  role: 'router' | 'worker';
  // The tools the session gets. A router that hands nothing off (the legacy
  // scheduler) works with the worker's.
  preset: PresetRole;
  owner: string;
  policy: string;
  cwd: string;
  skillDirs: string[];
  // The daemon's action API, and the authority this session calls it with.
  socketPath: string;
  authority: string;
  // The router's own work tools are counted by the daemon.
  enforceRouterBudget: boolean;
  // How this session creates a task, named in what a refused call is told.
  createTaskCall: string;
  // Core tools a subagent of this session does not get.
  subagentWithheldTools: string[];
}

export interface ShellLimits { routerMs: number; workerDefaultMs: number; workerMaxMs: number }
export interface ListenOptions {
  socketPath: string;
  bindingDir: string;
  shell: 'bash' | 'powershell';
  shellLimits: ShellLimits;
}
