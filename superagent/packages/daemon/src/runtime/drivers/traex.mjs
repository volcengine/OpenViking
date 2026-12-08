// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { sanitizeTraexEnv } from '../../codex-runtime.mjs';
import { traexConfigFile } from '../../ov-isolation.mjs';
import { readQuotaSnapshot, TraexQuotaRouter } from '../../traex-quota.mjs';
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
  startHint: 'requires a TraeX with app-server support',
});

export function createTraexDriver(options) {
  const { dataDir, traexQuotaRouting: quota } = options.config;
  if (!quota?.enabled) return createAppServerDriver(traexDialect, options);

  const router = new TraexQuotaRouter(quota);
  const file = path.join(dataDir, 'traex-quota.json');
  let catalogue = [];
  let stop = () => {};
  return createAppServerDriver(traexDialect, options, {
    start(listModels) {
      let active = true;
      let reading = false;
      let listing = false;
      const refresh = () => {
        if (!reading) {
          reading = true;
          void readQuotaSnapshot(file).catch(() => null).then((snapshot) => {
            if (active) router.update(snapshot);
            reading = false;
          });
        }
        if (!listing) {
          listing = true;
          void listModels().catch(() => []).then((models) => {
            if (active) catalogue = models;
            listing = false;
          });
        }
      };
      const timer = setInterval(refresh, quota.pollMs);
      timer.unref();
      stop = () => {
        active = false;
        clearInterval(timer);
        catalogue = [];
        router.update(null);
      };
      refresh();
    },
    stop: () => stop(),
    choose(preferred, initialModel) {
      // After a turn override, explicitly put the native thread back on its
      // initial default rather than letting the previous turn's model linger.
      const original = preferred.model ? preferred : { ...preferred, model: initialModel };
      const selected = router.choose(original, catalogue);
      return selected === preferred ? undefined : selected;
    },
  });
}
