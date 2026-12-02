// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';

// Both callers supply their effective credential directory; omission means the
// DWS default store. Audit can remain instance-local independently of credentials.
export function applyDwsEnv(env, { configDir, auditDir = configDir && path.join(configDir, 'audit') }) {
  for (const key of Object.keys(env)) {
    if (/^(?:DWS|DINGTALK)_/i.test(key)) delete env[key];
  }
  if (configDir) {
    env.DWS_CONFIG_DIR = configDir;
    env.DWS_KEYCHAIN_DIR = path.join(configDir, 'keychain');
  }
  if (auditDir) env.DWS_AUDIT_DIR = auditDir;
  env.DWS_NO_UPDATE_CHECK = '1';
  return env;
}
