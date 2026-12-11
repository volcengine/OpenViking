// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The role presets and their tool surface live in `dsh-profile.mjs` now: the
// `sdk-preset` overlay is the single source of both. This module stays only
// until the switch commit, because the pre-switch plugin still imports it; G4
// deletes it with the private host path.
export { ROUTER_TOOLS, WORKER_TOOLS, rolePreset } from '../dsh-profile.mjs';
