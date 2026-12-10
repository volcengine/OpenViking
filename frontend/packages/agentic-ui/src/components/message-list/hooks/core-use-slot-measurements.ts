/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useState, type Dispatch, type SetStateAction } from "react";

import { useCoreElementSize } from "./core-use-element-size";

type SlotElement = HTMLDivElement | null;

interface CoreSlotMeasurement {
  ref: Dispatch<SetStateAction<SlotElement>>;
  size: ReturnType<typeof useCoreElementSize>;
}

const useCoreSlotMeasurement = (): CoreSlotMeasurement => {
  const [element, ref] = useState<SlotElement>(null);
  return { ref, size: useCoreElementSize(element) };
};

/** Keeps callback-ref ownership and ResizeObserver measurement together. */
export const useCoreSlotMeasurements = () => ({
  footer: useCoreSlotMeasurement(),
  header: useCoreSlotMeasurement(),
  stickyFooter: useCoreSlotMeasurement(),
  stickyHeader: useCoreSlotMeasurement(),
});
