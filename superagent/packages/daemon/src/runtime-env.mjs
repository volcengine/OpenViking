// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { RUNTIME_ALIASES, RUNTIME_IDS } from './runtime-catalog.mjs';
import { refreshWindowsPath } from './platform/runtime-path.mjs';

// Only commands from the runtime catalog can use additional Windows directories.
export function refreshRuntimePath(options) {
  return refreshWindowsPath(RUNTIME_ALIASES, options);
}

// Both the daemon and the console use the same explicit overrides. Only the
// console needs to overlay its process environment on the deployment manifest.
export function runtimeOverrides(env, defaults = {}) {
  const value = key => env[key] ?? defaults[key];
  const config = {};
  for (const id of RUNTIME_IDS) {
    const bin = value(`${id.toUpperCase()}_BIN`);
    if (bin) config[`${id}Bin`] = bin;
  }
  config.traexBin ||= value('TRAECLI_BIN');
  config.qoderBin ||= value('QODERCLI_PATH');
  config.qoderSite = value('OV_SUPERAGENT_QODER_SITE');
  config.deerflowPython = value('DEERFLOW_PYTHON');
  return config;
}
