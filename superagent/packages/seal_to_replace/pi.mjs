// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// The Pi extension (piExtension() in index.mjs).

import { SealToReplace } from './index.mjs';

export default function sealToReplace(pi) {
  const { SEAL_TO_REPLACE_CONFIG: configPath, SEAL_TO_REPLACE_KEEP: keep } = process.env;
  const sealer = new SealToReplace({ configPath });
  const kept = (tool) => Boolean(keep) && tool.includes(keep);

  // Pi runs the tool with this very `input`; its transcript keeps what the model wrote.
  pi.on('tool_call', async ({ toolName, input }) => {
    if (kept(toolName)) return undefined;
    const { deny, replaced, value } = await sealer.unseal(toolName, input);
    if (deny) return { block: true, reason: deny };
    if (replaced) Object.assign(input, value);
    return undefined;
  });

  pi.on('tool_result', async ({ toolName, content, details, structuredContent }) => {
    if (kept(toolName)) return undefined;
    const result = { content, details, structuredContent };
    const sealed = await sealer.seal(result);
    return sealed === result ? undefined : sealed;
  });
}
