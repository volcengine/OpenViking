// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { codingShell } from '../platform/index.mjs';
import { routerShellSpec } from './router-policy.mjs';
const requireDsh = createRequire(fs.realpathSync(process.argv[1]));
const requireSdk = createRequire(requireDsh.resolve('@deepseek-ai/dsh-sdk-app/package.json'));
const { default: SandboxExecutor } = await import(pathToFileURL(requireSdk.resolve(
  codingShell === 'powershell' ? '@deepseek-ai/dsh-pwsh-sandbox' : '@deepseek-ai/dsh-bash-sandbox')));
// Public executor seam, not tool argument mutation. Tool-bash/pwsh can request
// onExpiry:none for background jobs; enforce a real deadline at the last seam.
export default class RouterShell extends SandboxExecutor {
  execute(spec) { return super.execute(routerShellSpec(spec)); }
}
