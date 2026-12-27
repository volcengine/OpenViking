/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
const DEFAULT_VOLC_ASR_WS_ENDPOINT =
  "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
export const DEFAULT_VOLC_ASR_RESOURCE_ID = "volc.seedasr.sauc.duration";

/** Prefer a backend-issued URL over embedding a long-lived credential. */
export function buildVolcAsrWsUrl(
  apiKey: string,
  resourceId = DEFAULT_VOLC_ASR_RESOURCE_ID,
) {
  const normalizedApiKey = apiKey.trim();
  if (!normalizedApiKey) return "";
  const params = new URLSearchParams({
    api_key: normalizedApiKey,
    api_resource_id: resourceId,
  });
  return `${DEFAULT_VOLC_ASR_WS_ENDPOINT}?${params.toString()}`;
}
