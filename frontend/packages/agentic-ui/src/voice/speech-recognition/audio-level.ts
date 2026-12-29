/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
const clamp = (value: number, min: number, max: number) => {
  return Math.min(Math.max(value, min), max);
};

export const normalizeVisualLevel = (
  averageLevel: number,
  peakLevel: number,
  floorLevel: number,
  dynamicPeakLevel: number,
  previousLevel: number,
) => {
  // 语音输入在不同麦克风和说话人之间振幅差异很大，这里使用动态噪声底和动态峰值做自适应，
  // 避免整段语音被压成一排等高柱子。
  const mixedLevel = averageLevel * 0.42 + peakLevel * 0.58;
  const normalizedRange = Math.max(42, dynamicPeakLevel - floorLevel);
  const normalizedLevel = clamp((mixedLevel - floorLevel) / (normalizedRange * 1.18), 0, 1);
  const transientBoost = clamp(Math.abs(normalizedLevel - previousLevel) * 0.42, 0, 0.1);

  if (mixedLevel < floorLevel + 1.5) {
    return 0;
  }

  return Number(clamp(normalizedLevel ** 1.45 + transientBoost, 0, 1).toFixed(4));
};

export const resampleToPcm16 = (input: Float32Array, inputRate: number, outputRate: number) => {
  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Uint8Array(outputLength * 2);
  const view = new DataView(output.buffer);

  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const leftIndex = Math.floor(position);
    const rightIndex = Math.min(leftIndex + 1, input.length - 1);
    const interpolation = position - leftIndex;
    const sample = input[leftIndex] * (1 - interpolation) + input[rightIndex] * interpolation;
    const clampedSample = clamp(sample, -1, 1);
    const pcmValue =
      clampedSample < 0 ? Math.round(clampedSample * 0x8000) : Math.round(clampedSample * 0x7fff);
    view.setInt16(index * 2, pcmValue, true);
  }

  return output;
};
