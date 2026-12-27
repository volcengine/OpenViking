/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadBounds, CadPoint, CadText } from "./types";

const MAX_SAMPLES = 8192;

/** Worker-only, bounded framing heuristic. Drawing data and full bounds are preserved. */
export function findCadFocusBounds(
  bounds: CadBounds,
  batches: readonly { positions: ArrayLike<number> }[],
  texts: readonly CadText[],
): CadBounds | undefined {
  const count = batches.reduce(
    (sum, batch) => sum + batch.positions.length / 3,
    texts.length,
  );
  if (count < 32) return;
  const stride = Math.max(1, Math.ceil(count / MAX_SAMPLES));
  const axes: number[][] = [[], [], []];
  let cursor = 0;
  let next = 0;
  for (const batch of batches) {
    const end = cursor + batch.positions.length / 3;
    while (next < end) {
      const offset = (next - cursor) * 3;
      for (let axis = 0; axis < 3; axis++)
        axes[axis].push(batch.positions[offset + axis]);
      next += stride;
    }
    cursor = end;
  }
  while (next < count) {
    const position = texts[next - cursor].position;
    for (let axis = 0; axis < 3; axis++) axes[axis].push(position[axis]);
    next += stride;
  }
  const trim = Math.max(1, Math.floor(axes[0].length * 0.01));
  const min: number[] = [],
    max: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const values = axes[axis].sort((a, b) => a - b);
    const low = values[trim],
      high = values[values.length - trim - 1];
    const padding = (high - low) * 0.05;
    min.push(Math.max(bounds.min[axis], low - padding));
    max.push(Math.min(bounds.max[axis], high + padding));
  }
  const fullExtent = Math.max(
    ...bounds.max.map((value, axis) => value - bounds.min[axis]),
  );
  const focusExtent = Math.max(...max.map((value, axis) => value - min[axis]));
  if (focusExtent <= 1e-6 || fullExtent < focusExtent * 4) return;
  return { min: min as unknown as CadPoint, max: max as unknown as CadPoint };
}
