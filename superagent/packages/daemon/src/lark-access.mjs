// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';

// Whose messages a Lark instance reads (config.larkMessageAccess), by what
// Feishu/Lark itself has granted: `owner` when the owner's login in its profile
// may search messages, else `bot`. Nothing of it is kept in the manifest. A
// login that cannot be read is no reason to take anything away.
export function larkMessageAccess(config, { exec = execFile } = {}) {
  if (!config.connectors.includes('lark')) return Promise.resolve('owner');
  return new Promise((resolve) => {
    exec(config.larkCliBin, [...(config.profile ? ['--profile', config.profile] : []), 'auth', 'status', '--json'], { timeout: 10_000 }, (error, stdout) => {
      let identities = null;
      try { identities = JSON.parse(stdout).identities; } catch {}
      if (error || !identities) return resolve('owner');
      const scopes = String(identities.user?.scope ?? '').split(/\s+/);
      return resolve(scopes.includes('search:message') ? 'owner' : 'bot');
    });
  });
}
