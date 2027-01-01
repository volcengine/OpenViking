// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking's own estimate (openviking/utils/token_estimation.py), so what
// the daemon sizes here is what OV would count: quarter-token units, 6 for a
// CJK, kana or Hangul character, 8 for any other character outside the BMP,
// 1 for anything else. A Chinese line of 100 characters is 150 tokens; an
// ASCII line of 100 characters, 25.
function units(code) {
  if (code >= 0x4E00 && code <= 0x9FFF) return 6;
  if (code < 0x1100) return 1;
  if (code <= 0x11FF
    || (code >= 0x3000 && code <= 0x30FF)
    || (code >= 0x3130 && code <= 0x318F)
    || (code >= 0x31F0 && code <= 0x31FF)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0xAC00 && code <= 0xD7AF)
    || (code >= 0xF900 && code <= 0xFAFF)
    || (code >= 0xFF00 && code <= 0xFFEF)
    || (code >= 0x20000 && code <= 0x2EBEF)) return 6;
  return code > 0xFFFF ? 8 : 1;
}

export function estimateTokens(text) {
  if (!text) return 0;
  let total = 0;
  for (const char of text) total += units(char.codePointAt(0));
  return Math.floor((total + 3) / 4);
}
