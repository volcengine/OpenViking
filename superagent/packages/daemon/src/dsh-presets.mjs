// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The role composition lives in `dsh-profile.mjs` now: the `sdk-preset`
// overlay and the pre-switch `--profile sdk` patch are one source, so a role
// cannot be declared two different ways. This module stays only until the
// switch commit, because `dsh-runtime.mjs` still imports `dshRolePatch`; G4
// deletes it together with the private host path.
export { dshRolePatch } from './dsh-profile.mjs';
