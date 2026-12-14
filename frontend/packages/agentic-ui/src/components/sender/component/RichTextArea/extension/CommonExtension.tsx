/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Extension } from "@tiptap/core";

import { ensureTrailingText } from "../utils";

export function CommonExtension() {
  return Extension.create({
    name: "ark-common-extension",
    addProseMirrorPlugins() {
      return [ensureTrailingText(this.editor.schema)];
    },
  });
}
