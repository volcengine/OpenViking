/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useMemo } from "react";

import type { EnvCapabilities } from "../../shared";
import type { FileViewerLocale } from "../../types";
import { buildRegistry } from "../router";
import type { Adapter, FileViewerSelection, ResolvedTheme } from "../types";
import { createLogger } from "./helpers";

export const useAdapterRegistry = (
  adapters: readonly Adapter[],
  env: EnvCapabilities,
  locale: FileViewerLocale,
  theme: ResolvedTheme,
  emitSelection: ((selection: FileViewerSelection | null) => void) | undefined,
) => {
  return useMemo(
    () =>
      buildRegistry(
        adapters.map((factory) =>
          factory({
            env,
            emitSelection,
            locale,
            logger: createLogger("FileViewer"),
            theme,
          }),
        ),
      ),
    [adapters, emitSelection, env, locale, theme],
  );
};
