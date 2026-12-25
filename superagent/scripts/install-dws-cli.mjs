// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { fileURLToPath } from 'node:url';
import { hostPlatformId } from '../packages/daemon/src/platform/index.mjs';
import { installDwsCliBinary } from './release/dws.mjs';

const { bin, version } = await installDwsCliBinary({
  root: fileURLToPath(new URL('..', import.meta.url)),
  platformId: hostPlatformId,
});
process.stdout.write(`DWS ${version}: ${bin}\n`);
