// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';

// Both Connector commands and agent shells use the selected credential store.
// The audit directory remains instance-local even in shared-login mode.
export function applyDwsEnv(env, { configDir, authMode, auditDir = configDir && path.join(configDir, 'audit') }) {
  for (const key of Object.keys(env)) {
    if (/^(?:DWS|DINGTALK)_/i.test(key)) delete env[key];
  }
  if (configDir && authMode !== 'shared') {
    env.DWS_CONFIG_DIR = configDir;
    env.DWS_KEYCHAIN_DIR = path.join(configDir, 'keychain');
  }
  if (auditDir) env.DWS_AUDIT_DIR = auditDir;
  env.DWS_NO_UPDATE_CHECK = '1';
  return env;
}
