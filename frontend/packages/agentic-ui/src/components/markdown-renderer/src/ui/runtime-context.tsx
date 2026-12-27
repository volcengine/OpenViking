/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { createContext, useContext } from "react";

import type {
  MDRendererSlotsWithRequired,
  MDRendererTranslate,
} from "../types";
import { DEFAULT_TRANSLATE } from "../types";

export interface RuntimeContextValue {
  mode: "light" | "dark";
  translate: Required<MDRendererTranslate>;
}

export const RuntimeContext = createContext<RuntimeContextValue>({
  mode: "light",
  translate: DEFAULT_TRANSLATE,
});

export const useRuntimeContext = () => useContext(RuntimeContext);

export const SlotsContext = createContext<MDRendererSlotsWithRequired | null>(
  null,
);
