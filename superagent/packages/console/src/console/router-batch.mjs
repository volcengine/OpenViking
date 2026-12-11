// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Each row keeps one primary seq. Only an explicit array supplies additional input ids.
export const batchMembers = `json_each(CASE WHEN json_valid(a.detail_json) THEN
  CASE WHEN json_type(a.detail_json, '$.inboundSeqs') = 'array' THEN a.detail_json END
  END, '$.inboundSeqs')`;
