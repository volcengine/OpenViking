/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Interpolant, Quaternion, type KeyframeTrack } from "three";

// 保持 Three.js GLTFLoader 的 CUBICSPLINE 采样语义；函数不能通过 postMessage 传输。
class ModelSplineInterpolant extends Interpolant {
  declare sampleValues: Float32Array;
  declare resultBuffer: Float32Array;
  constructor(
    times: Float32Array,
    values: Float32Array,
    size: number,
    result?: Float32Array,
    private quaternion = false,
  ) {
    super(times, values, size, result);
  }
  copySampleValue_(index: number) {
    const offset = index * this.valueSize * 3 + this.valueSize;
    for (let i = 0; i < this.valueSize; i += 1)
      this.resultBuffer[i] = this.sampleValues[offset + i];
    return this.resultBuffer;
  }
  interpolate_(i1: number, t0: number, t: number, t1: number) {
    const stride = this.valueSize,
      delta = t1 - t0,
      p = (t - t0) / delta;
    const p2 = p * p,
      p3 = p2 * p;
    const offset1 = i1 * stride * 3,
      offset0 = offset1 - stride * 3;
    const s2 = -2 * p3 + 3 * p2,
      s3 = p3 - p2,
      s0 = 1 - s2,
      s1 = s3 - p2 + p;
    for (let i = 0; i < stride; i += 1) {
      this.resultBuffer[i] =
        s0 * this.sampleValues[offset0 + i + stride] +
        s1 * this.sampleValues[offset0 + i + stride * 2] * delta +
        s2 * this.sampleValues[offset1 + i + stride] +
        s3 * this.sampleValues[offset1 + i] * delta;
    }
    if (this.quaternion)
      new Quaternion()
        .fromArray(this.resultBuffer)
        .normalize()
        .toArray(this.resultBuffer);
    return this.resultBuffer;
  }
}

export const hasModelSpline = (track: KeyframeTrack) =>
  Boolean(
    (
      track as KeyframeTrack & {
        createInterpolant?: {
          isInterpolantFactoryMethodGLTFCubicSpline?: boolean;
        };
      }
    ).createInterpolant?.isInterpolantFactoryMethodGLTFCubicSpline,
  );

export const restoreModelSpline = (track: KeyframeTrack) => {
  Object.assign(track, {
    createInterpolant: Object.assign(
      function (this: KeyframeTrack, result?: Float32Array) {
        return new ModelSplineInterpolant(
          this.times,
          this.values as Float32Array,
          this.getValueSize() / 3,
          result,
          this.ValueTypeName === "quaternion",
        );
      },
      { isInterpolantFactoryMethodGLTFCubicSpline: true },
    ),
  });
};
