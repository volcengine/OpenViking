// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { binName } from './platform/index.mjs';

export const DWS_CLI_VERSION = '1.0.70';

export function bundledDwsCli() {
  const bin = fileURLToPath(new URL(`../../../bin/dws-cli/${binName('dws')}`, import.meta.url));
  return existsSync(bin) ? bin : null;
}
