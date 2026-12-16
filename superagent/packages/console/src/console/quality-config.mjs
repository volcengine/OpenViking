// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import { validEp } from '../../console/quality-ark.js';

export const arkEndpoint = 'https://ark.cn-beijing.volces.com/api/v3/responses';

// Result files are scoped to the configured Ark endpoint.
export function studyModel(id) {
  if (typeof id !== 'string') return null;
  const ep = id.slice(17);
  return validEp(ep) && id === studyId(ep) ? ep : null;
}

export function studyId(ep) {
  if (!validEp(ep)) throw new Error('invalid_configuration');
  return createHash('sha256').update(JSON.stringify([arkEndpoint,ep])).digest('hex').slice(0,16)+'-'+ep;
}
