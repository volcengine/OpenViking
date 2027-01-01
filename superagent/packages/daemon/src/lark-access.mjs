// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from './platform/index.mjs';
import { sanitizeNonArkChildEnv } from './process-utils.mjs';

const OWNER_SCOPES = ['search:message', 'im:message.p2p_msg:get_as_user', 'im:message.group_msg:get_as_user'];
export const readsAsOwner = (scopes) => Boolean(scopes?.some((scope) => OWNER_SCOPES.includes(scope)));

// Whose messages a Lark instance reads (config.larkMessageAccess), by what
// Feishu/Lark itself has granted: `owner` when the owner's login in its profile
// may search or read messages, else `bot`. A login whose token is gone (lark-cli
// drops one it could not refresh) still names its owner, who only has to
// authorize again; a bot-only profile names nobody. Nothing of it is kept in the
// manifest. null when lark-cli gives no answer.
export function larkMessageAccess(config, { exec = execFile, timeout = 10_000 } = {}) {
  if (!config.connectors.includes('lark')) return Promise.resolve('owner');
  return new Promise((resolve) => {
    exec(config.larkCliBin, [...(config.profile ? ['--profile', config.profile] : []), 'auth', 'status', '--json'], { timeout, env: sanitizeNonArkChildEnv(process.env) }, (error, stdout) => {
      let identities = null;
      try { identities = JSON.parse(stdout).identities; } catch {}
      if (error || !identities) return resolve(null);
      const { scope, openId } = identities.user ?? {};
      return resolve((scope ? readsAsOwner(scope.split(/\s+/)) : openId) ? 'owner' : 'bot');
    });
  }).catch(() => null);
}

// Asked before the daemon is built, which takes its prompt and its tools from
// the answer: once more after a moment when there is none, then the start goes
// on, for the instance's other channels.
export async function larkMessageAccessAtStart(config, { read = larkMessageAccess, retryMs = 2_000 } = {}) {
  const access = await read(config);
  if (access) return access;
  await new Promise((resolve) => { setTimeout(resolve, retryMs); });
  return read(config, { timeout: 3_000 });
}
