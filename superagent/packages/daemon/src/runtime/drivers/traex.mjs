// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { sanitizeTraexEnv } from '../../codex-runtime.mjs';
import { traexConfigFile } from '../../ov-isolation.mjs';
import { traexProviderOf } from '../../traex-models.mjs';
import { createAppServerDriver } from './app-server.mjs';

// `traecli app-server` as an app-server dialect (app-server.mjs). TraeX
// speaks the protocol Codex does; it stays a runtime of its own so that its
// config, its stored settings and any drift of its protocol do not leak
// through the Codex runtime id.
export const traexDialect = Object.freeze({
  id: 'traex',
  // As before the shared engine, so stored threads keep resuming.
  policyVersion: 'traex-steer-v1',
  bin: 'traexBin',
  // None of Codex's service-tier and feature switches.
  configArgs: Object.freeze([]),
  // TraeCode installs the same OpenViking plugin, in its own config file.
  configFile: traexConfigFile,
  sanitizeEnv: sanitizeTraexEnv,
  // A thread keeps the provider it started on, so every turn names its model's.
  providerOf: traexProviderOf,
  startHint: 'requires a TraeX with app-server support',
});

export const createTraexDriver = (options) => createAppServerDriver(traexDialect, options);
