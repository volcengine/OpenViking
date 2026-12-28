/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
const RTL_REGEX = /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/g;

export const isRTLText = (value: string) => {
  const matches = value.match(RTL_REGEX) ?? [];
  return matches.length > 0;
};
