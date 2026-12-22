// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Which `dsh` a `check:dsh` run tests: the operator's DSH_BIN, then the managed
// install, then the `dsh` a setup without a managed version runs. A managed
// directory left at another pinned version is reported by the caller and does
// not make the self-check unusable; the version gate still runs on the binary
// this resolves, so a fallback never accepts an unsupported DSH.
import { managedDshBin } from '../../../managed-dsh.cjs';

export function resolveCheckDshBin({ env = process.env, managed = managedDshBin } = {}) {
  if (env.DSH_BIN) return { bin: env.DSH_BIN, skipped: null };
  try {
    return { bin: managed(), skipped: null };
  } catch (error) {
    return { bin: 'dsh', skipped: error?.message ?? String(error) };
  }
}
